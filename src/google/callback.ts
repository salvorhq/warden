import type { IncomingMessage, ServerResponse } from "node:http";
import type { EmailAccountStore } from "../messages/email/accounts.js";

function text(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  res.end(body);
}

/**
 * Google sends the owner's browser here through Tailscale Serve (tailnet only).
 * No bearer token: the unguessable state of an open session (< 10 minutes) is the authority.
 * The route stores the code. The CLI exchanges it with its own PKCE verifier.
 */
export function handleOAuthCallback(store: EmailAccountStore, req: IncomingMessage, res: ServerResponse, hosts: Set<string>): void {
  const host = req.headers.host ?? "";
  if (!hosts.has(host) && !hosts.has(host.replace(/:\d+$/, ""))) return text(res, 403, "Host not allowed.");
  if (req.method !== "GET") return text(res, 405, "Use GET.");
  const params = new URL(req.url ?? "/", "http://localhost").searchParams;
  const state = params.get("state") ?? "";
  const code = params.get("code") ?? undefined;
  const error = params.get("error") ?? undefined;
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(state) || (!code && !error) || (code && error)
    || (code && code.length > 2048) || (error && error.length > 256)
    || ["state", "code", "error"].some((key) => params.getAll(key).length > 1)) {
    return text(res, 400, "Invalid sign-in callback.");
  }
  const result = store.completeSession(state, { code, error });
  if (result !== "ok") return text(res, 400, result === "expired" ? "This sign-in link expired. Run warden gmail connect again." : "Unknown or used sign-in.");
  text(res, 200, error ? "Warden: Google reported an error. Return to the terminal." : "Warden: sign-in received. You can close this page and return to the terminal.");
}
