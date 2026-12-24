import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ConfigError } from "./config.js";

/** What the sign-in page collects; stands in for the X-Mail-* headers. */
export interface MailCredentials {
  user: string;
  password: string;
  imapHost?: string;
  imapPort?: string;
  smtpHost?: string;
  smtpPort?: string;
  readOnly: boolean;
}

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

interface StoredToken {
  hash: string;
  expires: number;
  /** Set once a refresh token has been exchanged for its successor. */
  usedAt?: number;
}

/** One signed-in mailbox, as written to disk. Only `credentials` is secret, and it is encrypted. */
interface Grant {
  id: string;
  clientHash: string;
  credentials: string;
  access: StoredToken[];
  refresh: StoredToken[];
}

const ACCESS_TTL_MS = 60 * 60 * 1000;
/** Sliding: every refresh starts it again, so only an unused connection expires. */
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** A client that lost the response to a refresh may repeat it within this window. */
const REFRESH_GRACE_MS = 2 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const MAX_TOKENS_KEPT = 20;

const TOKEN = /^mm([ar])_([0-9a-f]{32})\.([A-Za-z0-9_-]{43})$/;

export const sha256 = (value: string): string => createHash("sha256").update(value).digest("base64url");

export function sameText(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Whether a bearer value was issued here, as opposed to one meant for a proxy in front. */
export function isOwnToken(token: string): boolean {
  return token.startsWith("mma_");
}

function parseKey(value: string): Buffer {
  const text = value.trim();
  const key = /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, "hex") : Buffer.from(text, "base64");
  if (key.length !== 32) {
    throw new ConfigError("OAUTH_ENCRYPTION_KEY must be 32 bytes in hex or base64; generate one with `openssl rand -hex 32`.");
  }
  return key;
}

/** AES-256-GCM. `context` is authenticated, so a value cannot be replayed in another place. */
export class Sealer {
  private readonly key: Buffer;

  constructor(secret: string) {
    this.key = Buffer.from(hkdfSync("sha256", parseKey(secret), "", "mail-mcp oauth v1", 32));
  }

  seal(value: unknown, context: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv).setAAD(Buffer.from(context));
    const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
  }

  /** undefined for anything that was not sealed with this key and context. */
  open<T>(sealed: string, context: string): T | undefined {
    try {
      const raw = Buffer.from(sealed, "base64url");
      const decipher = createDecipheriv("aes-256-gcm", this.key, raw.subarray(0, 12), { authTagLength: 16 })
        .setAAD(Buffer.from(context))
        .setAuthTag(raw.subarray(12, 28));
      const body = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
      return JSON.parse(body.toString("utf8")) as T;
    } catch {
      return undefined;
    }
  }
}

/**
 * Signed-in mailboxes, one small file each. Tokens are kept only as hashes and
 * mailbox credentials only encrypted, so a copy of the directory without
 * OAUTH_ENCRYPTION_KEY opens nothing.
 *
 * Updates are serialised in-process: the directory belongs to a single server.
 */
export class GrantStore {
  private readonly directory: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    dataDir: string,
    private readonly sealer: Sealer,
  ) {
    this.directory = join(dataDir, "grants");
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
  }

  startSweeping(log: (message: string) => void): void {
    const sweep = () => void this.sweep().catch((error: Error) => log(`oauth sweep failed: ${error.message}`));
    sweep();
    setInterval(sweep, SWEEP_INTERVAL_MS).unref();
  }

  create(clientId: string, credentials: MailCredentials): Promise<IssuedTokens> {
    return this.exclusive(async () => {
      const id = randomBytes(16).toString("hex");
      const grant: Grant = {
        id,
        clientHash: sha256(clientId),
        credentials: this.sealer.seal(credentials, `grant:${id}`),
        access: [],
        refresh: [],
      };
      return this.issue(grant);
    });
  }

  /** Mailbox behind an access token, or undefined when it is unknown, expired or revoked. */
  async credentialsFor(accessToken: string): Promise<MailCredentials | undefined> {
    const found = await this.find(accessToken, "a");
    if (!found || found.entry.expires <= Date.now()) return undefined;
    return this.sealer.open<MailCredentials>(found.grant.credentials, `grant:${found.grant.id}`);
  }

  /** Rotates a refresh token. A replay after the grace window means it leaked: the grant is dropped. */
  refresh(refreshToken: string, clientId: string): Promise<IssuedTokens | undefined> {
    return this.exclusive(async () => {
      const found = await this.find(refreshToken, "r");
      if (!found) return undefined;
      const { grant, entry } = found;
      const now = Date.now();
      if (grant.clientHash !== sha256(clientId) || entry.expires <= now) return undefined;
      if (entry.usedAt !== undefined && now - entry.usedAt > REFRESH_GRACE_MS) {
        await this.remove(grant.id);
        return undefined;
      }
      // Unreadable after a key change: signing in again is the only way forward.
      if (!this.sealer.open(grant.credentials, `grant:${grant.id}`)) return undefined;
      entry.usedAt ??= now;
      return this.issue(grant);
    });
  }

  /** Forgets the mailbox behind either kind of token. */
  revoke(token: string): Promise<void> {
    return this.exclusive(async () => {
      const found = (await this.find(token, "r")) ?? (await this.find(token, "a"));
      if (found) await this.remove(found.grant.id);
    });
  }

  private async issue(grant: Grant): Promise<IssuedTokens> {
    const now = Date.now();
    const accessToken = `mma_${grant.id}.${randomBytes(32).toString("base64url")}`;
    const refreshToken = `mmr_${grant.id}.${randomBytes(32).toString("base64url")}`;
    const keep = (tokens: StoredToken[], added: StoredToken) =>
      [...tokens.filter((token) => token.expires > now), added].slice(-MAX_TOKENS_KEPT);
    grant.access = keep(grant.access, { hash: sha256(accessToken), expires: now + ACCESS_TTL_MS });
    grant.refresh = keep(grant.refresh, { hash: sha256(refreshToken), expires: now + REFRESH_TTL_MS });
    await this.write(grant);
    return { accessToken, refreshToken, expiresIn: ACCESS_TTL_MS / 1000 };
  }

  private async find(token: string, kind: "a" | "r"): Promise<{ grant: Grant; entry: StoredToken } | undefined> {
    const match = TOKEN.exec(token);
    if (!match || match[1] !== kind) return undefined;
    const grant = await this.read(match[2]);
    const hash = sha256(token);
    const entry = grant?.[kind === "a" ? "access" : "refresh"].find((stored) => sameText(stored.hash, hash));
    return grant && entry ? { grant, entry } : undefined;
  }

  private path(id: string): string {
    return join(this.directory, `${id}.json`);
  }

  private async read(id: string): Promise<Grant | undefined> {
    try {
      return JSON.parse(await readFile(this.path(id), "utf8")) as Grant;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  private async write(grant: Grant): Promise<void> {
    // Renaming is atomic, so a crash never leaves half a file behind.
    const temporary = `${this.path(grant.id)}.tmp`;
    await writeFile(temporary, JSON.stringify(grant), { mode: 0o600 });
    await rename(temporary, this.path(grant.id));
  }

  private async remove(id: string): Promise<void> {
    await rm(this.path(id), { force: true });
  }

  private async sweep(): Promise<void> {
    for (const name of await readdir(this.directory)) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -".json".length);
      await this.exclusive(async () => {
        const grant = await this.read(id);
        if (grant && grant.refresh.every((token) => token.expires <= Date.now())) await this.remove(id);
      });
    }
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => undefined);
    return result;
  }
}
