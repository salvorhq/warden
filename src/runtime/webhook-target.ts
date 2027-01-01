import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import type { TLSSocket } from "node:tls";
import type { WebhookOutcome } from "../audit.js";

/**
 * Where a webhook may go, and the one request to it (HAR-144). The owner gives the URL, but a name can point to another address at each
 * moment. So Warden resolves the name at each attempt, checks every address, and connects only to an address that it checked.
 */

/** Message for the owner. It never repeats the URL, because a URL can hold a token. */
export class WebhookUrlError extends Error {}

const MAX_URL = 2048;

/** The checked URL. It says nothing about the addresses of its host. */
export function parseWebhookUrl(text: string): URL {
  const value = text.trim();
  if (value.length > MAX_URL) throw new WebhookUrlError(`Use a webhook URL with ${MAX_URL} characters or less.`);
  let url: URL;
  try { url = new URL(value); } catch { throw new WebhookUrlError("Use a full webhook URL that starts with https://."); }
  if (url.protocol !== "https:" || !url.hostname) throw new WebhookUrlError("Use a full webhook URL that starts with https://.");
  if (/[\s\\\x00-\x1f\x7f]/.test(value)) throw new WebhookUrlError("The webhook URL has a character that is not valid.");
  if (url.username || url.password || /^https:\/\/[^/?#]*@/i.test(value)) throw new WebhookUrlError("Remove the user name and the password from the webhook URL.");
  if (value.includes("#")) throw new WebhookUrlError("Remove the part after # from the webhook URL.");
  if (url.href.length > MAX_URL) throw new WebhookUrlError(`Use a webhook URL with ${MAX_URL} characters or less.`);
  return url;
}

/** private: only with the owner's permission. never: no setting allows it. */
export type AddressClass = "public" | "private" | "never";

const v4 = (text: string): number => text.split(".").reduce((sum, part) => sum * 256 + Number(part), 0);
const inV4 = (address: number, range: string): boolean => {
  const [base, bits] = range.split("/") as [string, string];
  const size = 2 ** (32 - Number(bits));
  return Math.floor(address / size) === Math.floor(v4(base) / size);
};
/** Loopback, RFC 1918 and the shared range of RFC 6598, which Tailscale uses. */
const PRIVATE_V4 = ["127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"];
/** Unspecified, link-local with the metadata address, protocol assignments, documentation, 6to4 relay, benchmarks, multicast, reserved and broadcast. The first one is a metadata address in the shared range. */
const NEVER_V4 = ["100.100.100.200/32", "0.0.0.0/8", "169.254.0.0/16", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4"];
function classV4(address: number): AddressClass {
  if (NEVER_V4.some((range) => inV4(address, range))) return "never";
  return PRIVATE_V4.some((range) => inV4(address, range)) ? "private" : "public";
}

/** The eight groups of a valid IPv6 address. A zone ID is not part of it. */
function groupsOf(text: string): number[] {
  const address = text.replace(/%.*$/, "").replace(/(\d+\.\d+\.\d+\.\d+)$/, (ip) => { const n = v4(ip); return `${Math.floor(n / 65536).toString(16)}:${(n % 65536).toString(16)}`; });
  const [head = "", tail] = address.split("::");
  const parse = (part: string) => part === "" ? [] : part.split(":").map((group) => parseInt(group, 16));
  const [left, right] = [parse(head), tail === undefined ? [] : parse(tail)];
  return [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
}
function classV6(text: string): AddressClass {
  const g = groupsOf(text) as [number, number, number, number, number, number, number, number];
  const embedded = (high: number, low: number) => classV4(high * 65536 + low);
  const zeros = (from: number, to: number) => g.slice(from, to).every((group) => group === 0);
  if (zeros(0, 7) && g[7] === 1) return "private";
  // IPv4-mapped (::ffff:0:0/96) and NAT64 (64:ff9b::/96) carry an IPv4 address at the end, 6to4 (2002::/16) after its prefix.
  if (zeros(0, 5) && g[5] === 0xffff) return embedded(g[6], g[7]);
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return embedded(g[6], g[7]);
  if (g[0] === 0x2002) return embedded(g[1], g[2]);
  // The metadata address of a cloud provider, in the unique local range.
  if (g[0] === 0xfd00 && g[1] === 0xec2 && zeros(2, 7) && g[7] === 0x254) return "never";
  if ((g[0] & 0xfe00) === 0xfc00) return "private";
  // Only the global unicast range is public. Its ranges for protocols (Teredo too) and for documentation are not.
  if ((g[0] & 0xe000) !== 0x2000) return "never";
  if (g[0] === 0x2001 && g[1] < 0x200 || g[0] === 0x2001 && g[1] === 0xdb8 || g[0] === 0x3fff && g[1] < 0x1000) return "never";
  return "public";
}
/** A text that is no IP address is "never". */
export function classifyAddress(address: string): AddressClass {
  const family = isIP(address);
  return family === 4 ? classV4(v4(address)) : family === 6 ? classV6(address) : "never";
}

/** True when every address may get a request. No address at all is not permitted. */
export const permitted = (addresses: readonly string[], allowPrivate: boolean): boolean =>
  addresses.length > 0 && addresses.every((address) => { const kind = classifyAddress(address); return kind === "public" || kind === "private" && allowPrivate; });

/** Gives each address of a name. It throws when the name has none. Only a test gives another one. */
export type ResolveHost = (host: string) => Promise<string[]>;
const resolveHost: ResolveHost = async (host) => (await lookup(host, { all: true, verbatim: true })).map(({ address }) => address);

const hostOf = (url: URL): string => url.hostname.replace(/^\[(.*)\]$/, "$1");
/** The addresses of the URL now, IPv4 first. An IP address in the URL needs no lookup. */
export async function addressesOf(url: URL, resolve: ResolveHost = resolveHost): Promise<string[]> {
  const host = hostOf(url);
  if (isIP(host)) return [host];
  return [...await resolve(host)].sort((a, b) => isIP(a) - isIP(b));
}

const sameAddress = (a: string, b: string): boolean => {
  const bytes = (text: string) => {
    if (isIP(text) === 4) return `4:${v4(text)}`;
    if (isIP(text.replace(/%.*$/, "")) !== 6) return text;
    const g = groupsOf(text);
    return g.slice(0, 5).every((group) => group === 0) && g[5] === 0xffff ? `4:${g[6]! * 65536 + g[7]!}` : g.join(":");
  };
  return bytes(a) === bytes(b);
};

/** `unsent`: the attempt ended before the message left. */
export interface PostResult { outcome: WebhookOutcome; http_status?: number; retry: boolean; unsent?: true }
const TLS_ERROR = /^(ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_|HOSTNAME_MISMATCH|INVALID_CA|EPROTO)/;
/** The result of an HTTP status. A redirect never leads to another request. */
export function resultOf(status: number): PostResult {
  if (status >= 200 && status < 300) return { outcome: "delivered", http_status: status, retry: false };
  if (status >= 300 && status < 400) return { outcome: "redirect_refused", http_status: status, retry: false };
  return { outcome: "http_error", http_status: status, retry: status === 408 || status === 425 || status === 429 || status >= 500 };
}

/**
 * One POST to a checked address. The name of the URL stays in the TLS check and in the Host header. No proxy, no redirect, no shared
 * connection, and no byte of the answer body. It never throws an error with the URL in it: the result is a fixed word.
 * `ca`: only a test gives it.
 */
export function postOnce(url: URL, address: string, body: Buffer, headers: Record<string, string>, options: { signal: AbortSignal; ca?: string | undefined }): Promise<PostResult> {
  return new Promise((resolve) => {
    const host = hostOf(url);
    const family = isIP(address);
    let done = false;
    let sent = false;
    const end = (result: PostResult) => { if (done) return; done = true; resolve(result); req.destroy(); };
    const req = request({
      protocol: "https:", host, port: url.port || 443, path: `${url.pathname}${url.search}`, method: "POST", agent: false, signal: options.signal,
      headers: { ...headers, Host: url.host, "Content-Length": String(body.length), Connection: "close" },
      ...(isIP(host) ? {} : { servername: host }), rejectUnauthorized: true, ...(options.ca !== undefined ? { ca: options.ca } : {}),
      // It goes to the socket (net.connect). The request types do not name it.
      ...({ autoSelectFamily: false } as object),
      lookup: (_name, opts, callback) => {
        if (opts.all) (callback as unknown as (error: null, all: Array<{ address: string; family: number }>) => void)(null, [{ address, family }]);
        else callback(null, address, family);
      },
    });
    req.on("error", (error) => {
      const code = String((error as NodeJS.ErrnoException).code ?? "");
      end({ outcome: options.signal.aborted ? "timeout" : TLS_ERROR.test(code) ? "tls_error" : "network_error", retry: true, ...(sent ? {} : { unsent: true as const }) });
    });
    req.on("response", (response) => { const result = resultOf(response.statusCode ?? 0); response.destroy(); end(result); });
    // Nothing leaves before the TLS check and the comparison of the address.
    req.on("socket", (socket) => (socket as TLSSocket).once("secureConnect", () => {
      if (!sameAddress(socket.remoteAddress ?? "", address)) return end({ outcome: "blocked_address", retry: false });
      sent = true;
      req.end(body);
    }));
  });
}
