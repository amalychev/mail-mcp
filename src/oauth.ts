import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ConfigError } from "./config.js";
import { header, publicOrigin, readRaw, sendJson } from "./http-util.js";
import { MailError } from "./mail-client.js";
import { errorPage, signInPage, type SignInPage } from "./oauth-page.js";
import { GrantStore, sameText, Sealer, sha256, type IssuedTokens, type MailCredentials } from "./oauth-store.js";

/**
 * OAuth 2.1 for clients that cannot send custom headers, claude.ai above all.
 *
 * This server is both the protected resource and its authorization server. The
 * "account" is the mailbox itself: the sign-in page takes its credentials,
 * proves them with an IMAP login, and the token issued stands in for the
 * X-Mail-* headers from then on.
 */

export interface OAuthOptions {
  encryptionKey: string;
  dataDir: string;
  /** Fixed public origin; taken from each request when absent. */
  publicUrl?: string;
  /** Redirect URIs accepted on top of Claude's own and loopback addresses. */
  redirectUris: string[];
}

export type VerifyLogin = (credentials: MailCredentials) => Promise<void>;

const SCOPE = "mail";
const MAX_FORM_BYTES = 64 * 1024;
const CODE_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING_CODES = 1000;
const NO_STORE = { "Cache-Control": "no-store" };

/**
 * Registration is open to anyone, so the redirect target is what has to be
 * trusted: a stranger's address here would let them send people to our genuine
 * sign-in page and collect access to their mailboxes.
 */
const CLAUDE_REDIRECTS = ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"];

interface PendingCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  credentials: MailCredentials;
  expires: number;
}

interface AuthorizeRequest {
  clientId: string;
  redirectUri: string;
  state?: string;
  challenge: string;
}

/** Both sign-in routes fail in two ways: to the visitor, or back to the client. */
class AuthorizeError extends Error {
  constructor(
    message: string,
    readonly redirect?: { uri: string; code: string; state?: string },
  ) {
    super(message);
  }
}

export function oauthOptionsFromEnv(env: NodeJS.ProcessEnv): OAuthOptions | undefined {
  const encryptionKey = env.OAUTH_ENCRYPTION_KEY?.trim();
  if (!encryptionKey) return undefined;
  const publicUrl = env.MCP_PUBLIC_URL?.trim();
  return {
    encryptionKey,
    dataDir: env.OAUTH_DATA_DIR?.trim() || "data",
    publicUrl: publicUrl ? new URL(publicUrl).origin : undefined,
    redirectUris: (env.OAUTH_REDIRECT_URIS ?? "").split(/[,\s]+/).filter(Boolean),
  };
}

/** `http://localhost:3118/callback` without its port, or undefined for anything not loopback. */
function loopback(uri: string): string | undefined {
  if (!URL.canParse(uri)) return undefined;
  const url = new URL(uri);
  const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!local || url.username || url.password || url.hash) return undefined;
  url.port = "";
  return url.href;
}

/** Native apps listen on a fresh port every time, so for loopback the port is ignored (RFC 8252). */
function sameRedirect(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  const local = loopback(registered);
  return local !== undefined && local === loopback(requested);
}

function splitServer(value: string | null): { host?: string; port?: string } {
  const match = /^(?:\w+:\/\/)?([^/\s]+?)(?::(\d+))?\/?$/.exec(value?.trim() ?? "");
  return match ? { host: match[1], port: match[2] } : { host: value?.trim() || undefined };
}

export class OAuthServer {
  private readonly sealer: Sealer;
  private readonly grants: GrantStore;
  /** Codes live for minutes and hold a password, so they never touch the disk. */
  private readonly codes = new Map<string, PendingCode>();

  constructor(
    private readonly options: OAuthOptions,
    private readonly verifyLogin: VerifyLogin,
    log: (message: string) => void,
  ) {
    this.sealer = new Sealer(options.encryptionKey);
    this.grants = new GrantStore(options.dataDir, this.sealer);
    this.grants.startSweeping(log);
    setInterval(() => this.dropExpiredCodes(), 60_000).unref();
  }

  credentialsFor(accessToken: string): Promise<MailCredentials | undefined> {
    return this.grants.credentialsFor(accessToken);
  }

  /** Value of WWW-Authenticate on a 401: this pointer is how a client finds the sign-in. */
  challenge(req: IncomingMessage, invalidToken: boolean): string {
    return (
      `Bearer ${invalidToken ? 'error="invalid_token", ' : ""}` +
      `resource_metadata="${this.origin(req)}/.well-known/oauth-protected-resource/mcp", scope="${SCOPE}"`
    );
  }

  /** Serves the request if it belongs to OAuth; false leaves it to the caller. */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const reading = req.method === "GET" || req.method === "HEAD";
    switch (url.pathname) {
      case "/.well-known/oauth-protected-resource":
      case "/.well-known/oauth-protected-resource/mcp":
        if (reading) sendJson(res, 200, this.resourceMetadata(req), NO_STORE);
        else this.methodNotAllowed(res, "GET");
        return true;
      case "/.well-known/oauth-authorization-server":
        if (reading) sendJson(res, 200, this.serverMetadata(req), NO_STORE);
        else this.methodNotAllowed(res, "GET");
        return true;
      case "/oauth/authorize":
        if (reading || req.method === "POST") await this.authorize(req, res, url);
        else this.methodNotAllowed(res, "GET, POST");
        return true;
      case "/oauth/register":
      case "/oauth/token":
      case "/oauth/revoke":
        if (req.method !== "POST") this.methodNotAllowed(res, "POST");
        else if (url.pathname === "/oauth/register") await this.register(req, res);
        else if (url.pathname === "/oauth/token") await this.token(req, res);
        else await this.revoke(req, res);
        return true;
      default:
        return false;
    }
  }

  // --- metadata ----------------------------------------------------------------

  private origin(req: IncomingMessage): string {
    return this.options.publicUrl ?? publicOrigin(req);
  }

  private resourceMetadata(req: IncomingMessage) {
    const origin = this.origin(req);
    return {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ["header"],
      resource_name: "Mail MCP",
    };
  }

  private serverMetadata(req: IncomingMessage) {
    const origin = this.origin(req);
    return {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      revocation_endpoint: `${origin}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [SCOPE],
    };
  }

  // --- registration --------------------------------------------------------------

  /**
   * The client id is the registration itself, sealed. Nothing is stored, so an
   * open endpoint cannot be used to fill the disk.
   */
  private async register(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: { redirect_uris?: unknown; client_name?: unknown } | null;
    try {
      body = JSON.parse(await readRaw(req, MAX_FORM_BYTES));
    } catch {
      return this.oauthError(res, "invalid_client_metadata", "The body must be a JSON object.");
    }
    const uris = body?.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10) {
      return this.oauthError(res, "invalid_redirect_uri", "Between 1 and 10 redirect_uris are required.");
    }
    const refused = uris.find((uri) => typeof uri !== "string" || uri.length > 500 || !this.redirectAllowed(uri));
    if (refused !== undefined) {
      return this.oauthError(
        res,
        "invalid_redirect_uri",
        "A redirect URI is not accepted by this deployment; its operator can add it to OAUTH_REDIRECT_URIS.",
      );
    }
    sendJson(
      res,
      201,
      {
        client_id: this.sealer.seal(uris, "client"),
        client_id_issued_at: Math.floor(Date.now() / 1000),
        ...(typeof body?.client_name === "string" ? { client_name: body.client_name.slice(0, 200) } : {}),
        redirect_uris: uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: SCOPE,
      },
      NO_STORE,
    );
  }

  private redirectAllowed(uri: string): boolean {
    return (
      CLAUDE_REDIRECTS.includes(uri) || this.options.redirectUris.includes(uri) || loopback(uri) !== undefined
    );
  }

  // --- sign-in -------------------------------------------------------------------

  private async authorize(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    // Only ever a page to look at; no other site has business reading it.
    res.removeHeader("Access-Control-Allow-Origin");

    let form: URLSearchParams | undefined;
    let request: AuthorizeRequest;
    try {
      if (req.method === "POST") form = new URLSearchParams(await readRaw(req, MAX_FORM_BYTES));
      request = this.parseAuthorize(form ?? url.searchParams, req);
    } catch (error) {
      const target = error instanceof AuthorizeError ? error.redirect : undefined;
      if (target) {
        this.redirect(res, target.uri, {
          error: target.code,
          error_description: (error as Error).message,
          state: target.state,
        });
      } else {
        this.sendPage(res, 400, (nonce) => errorPage((error as Error).message, nonce));
      }
      return;
    }

    const page: Omit<SignInPage, "nonce"> = {
      hidden: {
        response_type: "code",
        client_id: request.clientId,
        redirect_uri: request.redirectUri,
        code_challenge: request.challenge,
        code_challenge_method: "S256",
        ...(request.state !== undefined ? { state: request.state } : {}),
      },
      returnsTo: new URL(request.redirectUri).host || request.redirectUri,
      values: {},
    };
    if (!form) {
      this.sendPage(res, 200, (nonce) => signInPage({ ...page, nonce }));
      return;
    }

    const imap = splitServer(form.get("imap"));
    const smtp = splitServer(form.get("smtp"));
    const credentials: MailCredentials = {
      user: form.get("user")?.trim() ?? "",
      password: form.get("password") ?? "",
      imapHost: imap.host,
      imapPort: imap.port,
      smtpHost: smtp.host,
      smtpPort: smtp.port,
      readOnly: form.get("read_only") === "true",
    };

    try {
      if (!credentials.user || !credentials.password) throw new ConfigError("Enter both the address and the password.");
      await this.verifyLogin(credentials);
    } catch (error) {
      if (!(error instanceof ConfigError) && !(error instanceof MailError)) throw error;
      page.error = error.message;
      page.values = {
        user: credentials.user,
        imap: form.get("imap") ?? "",
        smtp: form.get("smtp") ?? "",
        readOnly: credentials.readOnly,
      };
      this.sendPage(res, 400, (nonce) => signInPage({ ...page, nonce }));
      return;
    }

    this.dropExpiredCodes();
    if (this.codes.size >= MAX_PENDING_CODES) {
      this.redirect(res, request.redirectUri, { error: "temporarily_unavailable", state: request.state });
      return;
    }
    const code = randomBytes(32).toString("base64url");
    this.codes.set(sha256(code), {
      clientId: request.clientId,
      redirectUri: request.redirectUri,
      challenge: request.challenge,
      credentials,
      expires: Date.now() + CODE_TTL_MS,
    });
    this.redirect(res, request.redirectUri, { code, state: request.state });
  }

  private parseAuthorize(params: URLSearchParams, req: IncomingMessage): AuthorizeRequest {
    const clientId = params.get("client_id") ?? "";
    const redirectUri = params.get("redirect_uri") ?? "";
    const registered = this.sealer.open<string[]>(clientId, "client");
    // Until both of these hold, nobody may be redirected anywhere.
    if (!registered) throw new AuthorizeError("This connection request comes from an unknown client.");
    if (!registered.some((uri) => sameRedirect(uri, redirectUri)) || !this.redirectAllowed(redirectUri)) {
      throw new AuthorizeError("The return address does not match the one this client registered.");
    }

    const state = params.get("state") ?? undefined;
    const fail = (code: string, message: string) =>
      new AuthorizeError(message, { uri: redirectUri, code, state });
    if (params.get("response_type") !== "code") {
      throw fail("unsupported_response_type", "Only response_type=code is supported.");
    }
    const challenge = params.get("code_challenge") ?? "";
    if (params.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
      throw fail("invalid_request", "PKCE with code_challenge_method=S256 is required.");
    }
    if (!this.resourceMatches(params, req)) throw fail("invalid_target", "Unknown resource.");
    return { clientId, redirectUri, state, challenge };
  }

  /** `resource` is optional, but a token meant for some other server is not ours to issue. */
  private resourceMatches(params: URLSearchParams, req: IncomingMessage): boolean {
    const resource = params.get("resource")?.replace(/\/$/, "");
    const origin = this.origin(req);
    return !resource || resource === origin || resource === `${origin}/mcp`;
  }

  private dropExpiredCodes(): void {
    for (const [key, pending] of this.codes) {
      if (pending.expires <= Date.now()) this.codes.delete(key);
    }
  }

  // --- tokens --------------------------------------------------------------------

  private async token(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const form = await this.readForm(req, res);
    if (!form) return;
    const clientId = form.get("client_id") ?? "";
    if (!this.sealer.open(clientId, "client")) {
      // 400 rather than 401: the client authenticates with nothing but its id.
      return this.oauthError(res, "invalid_client", "Unknown client_id.");
    }
    if (!this.resourceMatches(form, req)) return this.oauthError(res, "invalid_target", "Unknown resource.");

    let tokens: IssuedTokens | undefined;
    switch (form.get("grant_type")) {
      case "authorization_code": {
        const key = sha256(form.get("code") ?? "");
        const pending = this.codes.get(key);
        // One attempt per code, successful or not.
        this.codes.delete(key);
        if (
          pending &&
          pending.expires > Date.now() &&
          pending.clientId === clientId &&
          pending.redirectUri === form.get("redirect_uri") &&
          sameText(pending.challenge, sha256(form.get("code_verifier") ?? ""))
        ) {
          tokens = await this.grants.create(clientId, pending.credentials);
        }
        break;
      }
      case "refresh_token":
        tokens = await this.grants.refresh(form.get("refresh_token") ?? "", clientId);
        break;
      default:
        return this.oauthError(res, "unsupported_grant_type", "Use authorization_code or refresh_token.");
    }

    if (!tokens) return this.oauthError(res, "invalid_grant", "The code or token is invalid, expired or already used.");
    sendJson(
      res,
      200,
      {
        access_token: tokens.accessToken,
        token_type: "Bearer",
        expires_in: tokens.expiresIn,
        refresh_token: tokens.refreshToken,
        scope: SCOPE,
      },
      NO_STORE,
    );
  }

  /** RFC 7009: always 200, whether or not the token meant anything. */
  private async revoke(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const form = await this.readForm(req, res);
    if (!form) return;
    await this.grants.revoke(form.get("token") ?? "");
    sendJson(res, 200, {}, NO_STORE);
  }

  // --- responses -----------------------------------------------------------------

  private async readForm(req: IncomingMessage, res: ServerResponse): Promise<URLSearchParams | undefined> {
    if (!/^application\/x-www-form-urlencoded\b/i.test(header(req, "content-type") ?? "")) {
      this.oauthError(res, "invalid_request", "Send the parameters as application/x-www-form-urlencoded.");
      return undefined;
    }
    try {
      return new URLSearchParams(await readRaw(req, MAX_FORM_BYTES));
    } catch (error) {
      this.oauthError(res, "invalid_request", (error as Error).message);
      return undefined;
    }
  }

  private oauthError(res: ServerResponse, error: string, description: string): void {
    sendJson(res, 400, { error, error_description: description }, NO_STORE);
  }

  private methodNotAllowed(res: ServerResponse, allow: string): void {
    sendJson(res, 405, { error: "Method not allowed" }, { Allow: allow });
  }

  private redirect(res: ServerResponse, uri: string, params: Record<string, string | undefined>): void {
    const target = new URL(uri);
    for (const [name, value] of Object.entries(params)) {
      if (value !== undefined) target.searchParams.set(name, value);
    }
    // 303 turns the POST into a GET, so the password is never re-posted to the client.
    res.writeHead(303, { Location: target.href, "Referrer-Policy": "no-referrer", ...NO_STORE }).end();
  }

  private sendPage(res: ServerResponse, status: number, render: (nonce: string) => string): void {
    const nonce = randomBytes(16).toString("base64");
    const page = Buffer.from(render(nonce));
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": page.byteLength,
      // No form-action here: browsers apply it to the redirect that follows the
      // form as well, which would block the way back to the client.
      "Content-Security-Policy":
        `default-src 'none'; style-src 'nonce-${nonce}'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'`,
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...NO_STORE,
    });
    res.end(page);
  }
}
