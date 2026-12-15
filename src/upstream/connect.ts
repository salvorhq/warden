import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { UpstreamMcp } from "./mcp.js";
import { authorizationUrl, discoverServer, exchangeUpstreamCode, newState, pkcePair, registerUpstreamClient, type UpstreamProvider, type WorkspaceInfo } from "./oauth.js";
import type { UpstreamCredentials, UpstreamVault } from "./vault.js";

export interface ConnectDeps {
  mcpUrl: string;
  fetchImpl?: typeof fetch;
  /** Open the sign-in page. The CLI opens the browser. A test drives the page itself. */
  openUrl: (url: string) => void | Promise<void>;
  out: (line: string) => void;
  timeoutMs?: number;
  now?: () => number;
  /** sign in from another computer. No listener starts. The owner pastes the redirect address or the code. */
  paste?: boolean;
  /** The fixed redirect URI for paste mode, such as http://127.0.0.1:7412/callback. Nothing listens on it. */
  pasteRedirectUri?: string;
  prompt?: (question: string, signal?: AbortSignal) => Promise<string>;
  /** How long the paste prompt waits. The default is 10 minutes. */
  pasteTimeoutMs?: number;
}

const page = (res: ServerResponse, status: number, body: string) => {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  res.end(body);
};

/** Wait for one sign-in redirect on 127.0.0.1. Only the request with the right state counts. */
function listen(label: string, state: string): { server: Server; redirectUri: Promise<string>; code: Promise<string> } {
  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;
  const code = new Promise<string>((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
  code.catch(() => undefined);
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method !== "GET" || url.pathname !== "/callback") return page(res, 404, "Not found.");
    const get = (key: string) => (url.searchParams.getAll(key).length === 1 ? url.searchParams.get(key) : null);
    if (get("state") !== state) return page(res, 400, "This sign-in belongs to another request.");
    const error = get("error");
    const authCode = get("code");
    if (error) { page(res, 400, `${label} refused the sign-in. Return to the terminal.`); return rejectCode(new Error(`${label} refused the sign-in.`)); }
    if (!authCode || authCode.length > 2048) return page(res, 400, "Invalid sign-in callback.");
    page(res, 200, "Warden: sign-in received. You can close this page and return to the terminal.");
    resolveCode(authCode);
  });
  const redirectUri = new Promise<string>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`));
  });
  return { server, redirectUri, code };
}

/** the paste prompt stops after `ms`, also when the prompt ignores the signal. */
function promptWithTimeout(prompt: NonNullable<ConnectDeps["prompt"]>, question: string, ms: number): Promise<string> {
  const minutes = Math.round(ms / 60_000);
  const timeout = () => new Error(`Timed out after ${minutes} minute${minutes === 1 ? "" : "s"} waiting for the pasted redirect URL or code; run the command again.`);
  const signal = AbortSignal.timeout(ms);
  return new Promise<string>((resolve, reject) => {
    const onAbort = () => reject(timeout());
    signal.addEventListener("abort", onAbort, { once: true });
    prompt(question, signal)
      .then(resolve, (error: unknown) => reject(signal.aborted ? timeout() : error))
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

const CODE_PATTERN = /^[A-Za-z0-9._~+\/=-]+$/;

/**
 * read the text that the owner pasted. It is a full redirect address, a query string, or a bare code.
 * A bare code has no state to check. This is safe: the PKCE verifier of this session binds the code, and the token request fails for any other code.
 * For this reason Warden accepts a bare code only when the server lists S256 (`allowBareCode`).
 */
export function parsePasted(label: string, input: string, redirectUri: string, state: string, allowBareCode = true): string {
  const text = input.trim();
  if (!text) throw new Error("Nothing was pasted.");
  let params: URLSearchParams | null = null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text)) {
    let url: URL;
    try { url = new URL(text); } catch { throw new Error("The pasted text is not a valid address."); }
    const selected = new URL(redirectUri);
    if (url.origin !== selected.origin || url.pathname !== selected.pathname || url.username || url.password || url.hash)
      throw new Error("The pasted address does not match the redirect address.");
    params = url.searchParams;
  } else if (/^\?|^(?:code|state|error)=/.test(text)) {
    params = new URLSearchParams(text.replace(/^\?/, ""));
  }
  if (!params) {
    if (!allowBareCode) throw new Error(`${label} does not list PKCE S256. Paste the full address from the address bar, not only the code.`);
    if (text.length > 2048 || !CODE_PATTERN.test(text)) throw new Error("The pasted text is not a sign-in code.");
    return text;
  }
  if (["state", "code", "error"].some((key) => params.getAll(key).length > 1)) throw new Error("Invalid sign-in callback.");
  if (params.get("state") !== state) throw new Error("The pasted address belongs to another sign-in (state does not match).");
  if (params.get("error")) throw new Error(`${label} refused the sign-in.`);
  const code = params.get("code");
  if (!code) throw new Error("The pasted address has no sign-in code.");
  if (code.length > 2048) throw new Error("Invalid sign-in callback.");
  return code;
}

/**
 * discover, register, sign in with PKCE, store the tokens encrypted, pin the tool list.
 * `extra` adds source fields to the stored credentials (Notion keeps the workspace name).
 */
export async function connectUpstream<C extends UpstreamCredentials>(
  p: UpstreamProvider, vault: UpstreamVault<C>, allowlist: readonly string[], d: ConnectDeps,
  extra: (workspace: WorkspaceInfo | null) => Omit<C, keyof UpstreamCredentials> = () => ({}) as Omit<C, keyof UpstreamCredentials>,
): Promise<void> {
  const fetchImpl = d.fetchImpl ?? fetch;
  const state = newState();
  const { verifier, challenge } = pkcePair();
  if (d.paste && !d.pasteRedirectUri) throw new Error("A paste sign-in needs a redirect address.");
  const listener = d.paste ? null : listen(p.label, state);
  let timer: NodeJS.Timeout | undefined;
  try {
    const redirect = listener ? await listener.redirectUri : d.pasteRedirectUri!;
    const auth = await discoverServer(p, d.mcpUrl, fetchImpl);
    const client = await registerUpstreamClient(p, auth, redirect, fetchImpl);
    const url = authorizationUrl(auth, client, { state, challenge, resource: d.mcpUrl });
    d.out(`Open this link and sign in to ${p.label}:`);
    d.out(url);
    let authCode: string;
    if (listener) {
      await d.openUrl(url);
      d.out("Waiting for the sign-in (5 minutes)...");
      authCode = await Promise.race([listener.code, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`No sign-in arrived in time. Run ${p.connectCommand} again.`)), d.timeoutMs ?? 300_000);
      })]);
    } else {
      // paste mode opens no browser. The owner signs in on another computer.
      const bare = auth.s256_listed === true;
      d.out("Sign in with any browser. At the end, the browser shows a page that fails to load at 127.0.0.1.");
      d.out(bare ? "Copy the full address from the address bar, or only the code, and paste it here." : "Copy the full address from the address bar and paste it here.");
      d.out("The code works only once. If the sign-in fails, run the command again.");
      if (!d.prompt) throw new Error("Paste mode needs a prompt.");
      const pasted = await promptWithTimeout(d.prompt, bare ? "Paste the address or the code: " : "Paste the address: ", d.pasteTimeoutMs ?? 600_000);
      authCode = parsePasted(p.label, pasted, redirect, state, bare);
    }
    const { tokens, workspace } = await exchangeUpstreamCode(p, auth, client, { code: authCode, verifier, resource: d.mcpUrl }, fetchImpl, d.now);
    vault.save({ resource: d.mcpUrl, server: auth, client, tokens, fingerprint: null, ...extra(workspace) } as C);
    // Trust on first use: pin the tools that the server offers right now. Later changes need `check --accept`.
    const upstream = new UpstreamMcp({ url: d.mcpUrl, allowlist, textResult: true, fetchImpl,
      bearer: () => vault.fresh(), refresh: async () => vault.invalidate() });
    vault.pin(await upstream.fingerprint());
  } finally {
    if (timer) clearTimeout(timer);
    if (listener) await new Promise<void>((resolve) => { listener.server.close(() => resolve()); listener.server.closeAllConnections(); });
  }
}
