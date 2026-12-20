import type { IncomingMessage, ServerResponse } from "node:http";
import type { EmailAccountStore } from "../messages/email/accounts.js";

const HEADERS = { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } as const;

function text(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, HEADERS);
  res.end(body);
}

/**
 * The answer of the callback route: the checks and the store write, with no HTTP object. The Node route and the
 * Web Standard route below give the same status and the same text.
 */
function callbackAnswer(store: Pick<EmailAccountStore, "completeSession">, method: string | undefined, url: string | undefined,
  host: string, hosts: ReadonlySet<string>): { status: number; body: string } {
  if (!hosts.has(host) && !hosts.has(host.replace(/:\d+$/, ""))) return { status: 403, body: "Host not allowed." };
  if (method !== "GET") return { status: 405, body: "Use GET." };
  const params = new URL(url ?? "/", "http://localhost").searchParams;
  const state = params.get("state") ?? "";
  const code = params.get("code") ?? undefined;
  const error = params.get("error") ?? undefined;
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(state) || (!code && !error) || (code && error)
    || (code && code.length > 2048) || (error && error.length > 256)
    || ["state", "code", "error"].some((key) => params.getAll(key).length > 1)) {
    return { status: 400, body: "Invalid sign-in callback." };
  }
  const result = store.completeSession(state, { code, error });
  if (result !== "ok") return { status: 400, body: result === "expired" ? "This sign-in link expired. Start the Google sign-in again." : "Unknown or used sign-in." };
  return { status: 200, body: error ? "Warden: Google reported an error. Return to the terminal." : "Warden: sign-in received. You can close this page and return to the terminal." };
}

/**
 * Google sends the owner's browser here through Tailscale Serve (tailnet only).
 * No bearer token: the unguessable state of an open session (< 10 minutes) is the authority.
 * The route stores the code. The CLI exchanges it with its own PKCE verifier.
 */
export function handleOAuthCallback(store: EmailAccountStore, req: IncomingMessage, res: ServerResponse, hosts: Set<string>): void {
  const answer = callbackAnswer(store, req.method, req.url, req.headers.host ?? "", hosts);
  text(res, answer.status, answer.body);
}

/** The same route over a Web Standard Request (hosted plan v3, item S4). The path and the query come from the URL. */
export function oauthCallbackResponse(store: Pick<EmailAccountStore, "completeSession">, request: Request, hosts: ReadonlySet<string>): Response {
  const url = new URL(request.url);
  const answer = callbackAnswer(store, request.method, `${url.pathname}${url.search}`, request.headers.get("host") ?? "", hosts);
  return new Response(answer.body, { status: answer.status, headers: HEADERS });
}
