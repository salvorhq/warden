import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { RedirectPolicy } from "../ports/oauth-flow.js";

/** Google sends the sign-in back to this path, on the tailnet route or on the loopback address. */
export const CALLBACK_PATH = "/oauth/google/callback";
/** The HTTPS port of the tailnet route (tailscale serve, never Funnel). 8443 and 443 are often taken by other software. */
export const TAILNET_CALLBACK_PORT = 7444;

export const tailnetCallbackUrl = (host: string): string => `https://${host}:${TAILNET_CALLBACK_PORT}${CALLBACK_PATH}`;
export const loopbackCallbackUrl = (port: number): string => `http://127.0.0.1:${port}${CALLBACK_PATH}`;

/** The old default route on port 8443 of a ts.net host. Newer installs use TAILNET_CALLBACK_PORT. */
export function staleCallbackUrl(url: string | undefined): boolean {
  if (!url) return false;
  try { const u = new URL(url); return u.hostname.endsWith(".ts.net") && u.port === "8443"; } catch { return false; }
}

/**
 * Asks Google's sign-in page whether the OAuth client lists this redirect URI.
 * true: Google showed no redirect_uri_mismatch. false: it did. null: the check could not run.
 * The request carries only the public client ID. It signs nobody in.
 */
export async function redirectRegistered(authUrl: string, clientId: string, redirectUri: string, fetchImpl: typeof fetch = fetch): Promise<boolean | null> {
  const url = new URL(authUrl);
  url.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope: "openid", state: "warden-redirect-check" }).toString();
  try {
    const res = await fetchImpl(url, { redirect: "follow", signal: AbortSignal.timeout(10_000), headers: { "User-Agent": "Mozilla/5.0 (Macintosh) Warden" } });
    const body = await res.text();
    if (body.includes("redirect_uri_mismatch")) return false;
    return res.status < 500 ? true : null;
  } catch { return null; }
}

const DONE_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Google sign-in · Warden</title>
<style>
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #07080a; color: #f3f3f5; font: 16px/1.5 system-ui,sans-serif }
main { margin: 1rem; max-width: 24rem; padding: clamp(1rem,5vw,2rem); background: #0d0f13; border: 1px solid #ffffff1f; border-radius: 17px }
strong { color: #d6ba82 }
h1 { margin: .5rem 0; font-size: 1.875rem; line-height: 1.25 }
p { margin: 0; color: #ccced6 }
</style></head><body><main><strong>Warden</strong><h1>Warden received the sign-in.</h1>
<p>You can close this tab and go back to the terminal.</p></main></body></html>`;

/**
 * A one-use listener on 127.0.0.1 for the loopback redirect. It resolves with the full callback address
 * when a request with this sign-in's state arrives, then closes. Other requests get 404.
 * onListening runs when the port is open, so the caller can open the browser after that.
 */
export function listenLoopback(port: number, state: string, signal: AbortSignal, onListening: () => void = () => {}): Promise<URL> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      if (req.method !== "GET" || url.pathname !== CALLBACK_PATH || url.searchParams.get("state") !== state) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }).end(DONE_PAGE);
      finish();
      resolve(url);
    });
    const finish = () => { server.close(); server.closeAllConnections(); };
    signal.addEventListener("abort", () => { finish(); reject(new Error("aborted")); }, { once: true });
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      if ((server.address() as AddressInfo).address !== "127.0.0.1") { finish(); reject(new Error("The loopback listener is not on 127.0.0.1.")); return; }
      onListening();
    });
  });
}

/** The local RedirectPolicy: the two callback addresses of a self-hosted Warden. */
export const localRedirects: RedirectPolicy = { loopback: loopbackCallbackUrl, tailnet: tailnetCallbackUrl };
