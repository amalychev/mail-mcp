import type { IncomingMessage, ServerResponse } from "node:http";

/** Small request/response helpers shared by the MCP endpoint and the OAuth routes. */

export function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Public origin of this deployment, as seen by the visitor. Taken from the
 * request rather than configuration so that a self-hosted copy advertises its
 * own address in robots.txt and sitemap.xml instead of the reference one.
 */
export function publicOrigin(req: IncomingMessage): string {
  const forwarded = header(req, "x-forwarded-proto")?.split(",")[0].trim();
  const host = header(req, "x-forwarded-host") ?? header(req, "host") ?? "localhost";
  const protocol = forwarded ?? (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
  return `${protocol}://${host}`;
}

export async function readRaw(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new Error("Request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}
