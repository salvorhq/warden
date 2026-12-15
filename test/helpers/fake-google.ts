import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { GoogleClient } from "../../src/google/oauth.js";

async function form(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}
function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/** A fake Google authorization server on 127.0.0.1. It accepts code "good-code" with verifier "good-verifier" only. */
export async function startFakeOAuth(opts: {
  accessToken?: string; revokeStatus?: number; scope?: string; refreshScope?: string; refreshError?: string; email?: string;
  expiresIn?: number | string; omitRefreshToken?: boolean;
} = {}) {
  const revoked: string[] = [];
  const refreshes: string[] = [];
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const body = req.method === "POST" ? await form(req) : new URLSearchParams();
    if (path === "/token" && body.get("grant_type") === "authorization_code") {
      if (body.get("code") !== "good-code" || body.get("code_verifier") !== "good-verifier") return json(res, 400, { error: "invalid_grant" });
      return json(res, 200, { access_token: opts.accessToken ?? "at-1", ...(opts.omitRefreshToken ? {} : { refresh_token: "rt-1" }), expires_in: opts.expiresIn ?? 3600, token_type: "Bearer",
        scope: opts.scope ?? "https://www.googleapis.com/auth/gmail.readonly" });
    }
    if (path === "/token" && body.get("grant_type") === "refresh_token") {
      refreshes.push(body.get("refresh_token") ?? "");
      if (opts.refreshError) return json(res, 400, { error: opts.refreshError });
      return json(res, 200, { access_token: `at-refreshed-${Date.now()}`, expires_in: 3600, token_type: "Bearer",
        scope: opts.refreshScope ?? "https://www.googleapis.com/auth/gmail.readonly" });
    }
    if (path === "/revoke") { revoked.push(body.get("token") ?? ""); return json(res, opts.revokeStatus ?? 200, {}); }
    if (path === "/gmail/v1/users/me/profile") {
      if (!req.headers.authorization?.startsWith("Bearer at-") && req.headers.authorization !== `Bearer ${opts.accessToken}`) return json(res, 401, { error: "unauthenticated" });
      return json(res, 200, { emailAddress: opts.email ?? "alex@salvor.example", messagesTotal: 0, threadsTotal: 0 });
    }
    json(res, 404, { error: "not_found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client: GoogleClient = { clientId: "cid", clientSecret: "secret", authUrl: `${url}/auth`, tokenUrl: `${url}/token`, revokeUrl: `${url}/revoke` };
  return { url, gmailApi: `${url}/gmail/v1/users/me`, client, revoked, refreshes,
    close: () => new Promise<void>((r) => server.close(() => r())) };
}
