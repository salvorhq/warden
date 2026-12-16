import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { localPaths } from "../ports/paths.js";
import { checkSecretFile } from "../ports/secret-files.js";
import { privateWrite } from "../token-files.js";

/**
 * the owner access token for the web app. Mode 0600 in the Warden home.
 * Edge only (the CLI): it resolves WARDEN_HOME at the call. Library code uses `paths.web.token`.
 * The same holds for each default path below.
 */
export function webTokenPath(): string {
  return localPaths().web.token;
}

/** Read the token. Create it on first use. Refuse a file with loose permissions. */
export function ensureWebToken(path = webTokenPath()): { token: string; created: boolean } {
  if (!existsSync(path)) {
    privateWrite(path, randomBytes(32).toString("base64url") + "\n");
    return { token: readWebToken(path), created: true };
  }
  return { token: readWebToken(path), created: false };
}

export function readWebToken(path = webTokenPath()): string {
  checkSecretFile(path, { kind: "web_token", onBad: "refuse", message: `The web token file must use mode 0600: ${path}` });
  const token = readFileSync(path, "utf8").trim();
  if (token.length < 32) throw new Error(`The web token file is invalid: ${path}`);
  return token;
}

/** a rotation also removes the sessions file next to the token. A missing file means no sessions. The session key stays. */
export function rotateWebToken(path = webTokenPath()): string {
  privateWrite(path, randomBytes(32).toString("base64url") + "\n");
  rmSync(webSessionPaths(dirname(path)).sessions, { force: true });
  return readWebToken(path);
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/** Constant-time compare. Hash first so that the length does not leak. */
export function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

export interface Session {
  csrf: string;
  expires: number;
  created: number;
  /** HMAC of the token that created the session, with the session key. A rotated token ends the session. */
  token: string;
}

export const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_COOKIE = "warden_session";
export const LOGIN_COOKIE = "warden_login";

/** the session key and the session records live next to the web token, mode 0600. */
export function webSessionPaths(dir = localPaths().home): { key: string; sessions: string } {
  return { key: join(dir, "web-session-key"), sessions: join(dir, "web-sessions.json") };
}

/** Read the session key. Create it on first use. Refuse a loose or invalid file: never replace it silently. */
export function ensureSessionKey(path = webSessionPaths().key): Buffer {
  if (!existsSync(path)) privateWrite(path, randomBytes(32).toString("base64url") + "\n");
  checkSecretFile(path, { kind: "web_session_key", onBad: "refuse", message: `The web session key file must use mode 0600: ${path}` });
  const text = readFileSync(path, "utf8").trim();
  const key = Buffer.from(text, "base64url");
  if (key.length !== 32 || key.toString("base64url") !== text) throw new Error(`The web session key file is invalid: ${path}`);
  return key;
}

const SESSIONS_VERSION = 1;
const HEX64 = /^[0-9a-f]{64}$/;
const CSRF = /^[A-Za-z0-9_-]{43}$/;

/**
 * sessions persist in a file, so a restart or a reboot does not end them.
 * The cookie holds a random ID and an HMAC of that ID with the session key.
 * The file holds only an HMAC of each ID, the CSRF token, the times and an HMAC of the web token.
 * A MAC over all sessions protects the file. A file that fails the check gives no sessions.
 */
export class SessionStore {
  private readonly key: Buffer;
  private readonly sessions = new Map<string, Session>();
  private readonly sessionsPath: string;

  constructor(private readonly now: () => number = Date.now, paths = webSessionPaths()) {
    this.key = ensureSessionKey(paths.key);
    this.sessionsPath = paths.sessions;
    this.load();
  }

  create(token: string): { cookie: string; session: Session } {
    this.sweep(this.fingerprint(token));
    const id = randomBytes(32).toString("base64url");
    const created = this.now();
    const session = { csrf: randomBytes(32).toString("base64url"), expires: created + SESSION_MS, created, token: this.fingerprint(token) };
    this.sessions.set(this.entry(id), session);
    this.save();
    return { cookie: `${id}.${this.sign(id)}`, session };
  }

  /** Returns the session only for a valid signature, a live session and the current token. */
  get(cookie: string | undefined, currentToken: string): Session | undefined {
    const id = this.idOf(cookie);
    if (id === undefined) return undefined;
    const entry = this.entry(id);
    const session = this.sessions.get(entry);
    if (!session) return undefined;
    const current = this.fingerprint(currentToken);
    if (!sameSecret(session.token, current)) {
      // A running process still holds rows from before a rotation. Drop all of them, so the next save does not write them back.
      this.dropOtherTokens(current);
      this.save();
      return undefined;
    }
    if (session.expires <= this.now()) {
      this.sessions.delete(entry);
      this.save();
      return undefined;
    }
    return session;
  }

  destroy(cookie: string | undefined): void {
    const id = this.idOf(cookie);
    if (id !== undefined && this.sessions.delete(this.entry(id))) this.save();
  }

  /** The session ID from a cookie with a valid signature. */
  private idOf(cookie: string | undefined): string | undefined {
    if (!cookie) return undefined;
    const dot = cookie.indexOf(".");
    if (dot < 1) return undefined;
    const id = cookie.slice(0, dot);
    return sameSecret(cookie.slice(dot + 1), this.sign(id)) ? id : undefined;
  }

  private mac(label: string, value: string): Buffer {
    return createHmac("sha256", this.key).update(`${label}\0${value}`).digest();
  }

  private sign(id: string): string {
    return this.mac("cookie", id).toString("base64url");
  }

  /** The file key for a session ID. The file alone cannot make a cookie. */
  private entry(id: string): string {
    return this.mac("entry", id).toString("hex");
  }

  private fingerprint(token: string): string {
    return this.mac("token", token).toString("hex");
  }

  private canonical(sessions: Iterable<[string, Session]>): string {
    const rows = [...sessions].map(([entry, s]) => [entry, s.csrf, s.created, s.expires, s.token] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return JSON.stringify([SESSIONS_VERSION, rows]);
  }

  private load(): void {
    const path = this.sessionsPath;
    if (!existsSync(path)) return;
    checkSecretFile(path, { kind: "web_sessions", onBad: "refuse", message: `The web sessions file must use mode 0600: ${path}` });
    const loaded = this.parse(readFileSync(path, "utf8"));
    if (!loaded) {
      console.warn("[warden-web] The web sessions file failed its check. No session is kept; log in again.");
      return;
    }
    for (const [entry, session] of loaded) this.sessions.set(entry, session);
  }

  /** The sessions from the file text, or undefined when the shape, the version or the MAC is wrong. */
  private parse(text: string): Map<string, Session> | undefined {
    let data: unknown;
    try { data = JSON.parse(text); } catch { return undefined; }
    if (!isPlainObject(data) || !sameKeys(data, ["mac", "sessions", "version"])) return undefined;
    if (data.version !== SESSIONS_VERSION || typeof data.mac !== "string" || !HEX64.test(data.mac) || !isPlainObject(data.sessions)) return undefined;
    const out = new Map<string, Session>();
    for (const [entry, value] of Object.entries(data.sessions)) {
      if (!HEX64.test(entry) || !isPlainObject(value) || !sameKeys(value, ["created", "csrf", "expires", "token"])) return undefined;
      const { csrf, created, expires, token } = value;
      if (typeof csrf !== "string" || !CSRF.test(csrf) || typeof token !== "string" || !HEX64.test(token)
        || !Number.isSafeInteger(created) || !Number.isSafeInteger(expires)) return undefined;
      out.set(entry, { csrf, created: created as number, expires: expires as number, token });
    }
    const expected = this.mac("sessions", this.canonical(out));
    return timingSafeEqual(Buffer.from(data.mac, "hex"), expected) ? out : undefined;
  }

  private save(): void {
    const sessions = Object.fromEntries([...this.sessions].sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([entry, s]) => [entry, { csrf: s.csrf, created: s.created, expires: s.expires, token: s.token }]));
    const mac = this.mac("sessions", this.canonical(this.sessions)).toString("hex");
    privateWrite(this.sessionsPath, JSON.stringify({ version: SESSIONS_VERSION, sessions, mac }, null, 2) + "\n");
  }

  /** Drop the expired rows and the rows of every other token. Save once when a row goes. */
  private sweep(current: string): void {
    const now = this.now();
    let removed = this.dropOtherTokens(current);
    for (const [entry, session] of this.sessions) if (session.expires <= now) removed = this.sessions.delete(entry) || removed;
    if (removed) this.save();
  }

  /** Drop every row whose token fingerprint is not the current one. True when a row goes. */
  private dropOtherTokens(current: string): boolean {
    let removed = false;
    for (const [entry, session] of this.sessions) if (!sameSecret(session.token, current)) removed = this.sessions.delete(entry) || removed;
    return removed;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return JSON.stringify(Object.keys(value).sort()) === JSON.stringify(keys);
}

/**
 * Failed logins: at most 5 per client address and 20 in total in 15 minutes.
 * Loopback failures do not count toward the total, so a tailnet peer cannot lock out the owner on 127.0.0.1.
 */
const LOOPBACK = new Set(["127.0.0.1", "::ffff:127.0.0.1"]);

export class LoginLimiter {
  private readonly failures = new Map<string, number[]>();
  private all: number[] = [];
  constructor(private readonly now: () => number = Date.now, private readonly windowMs = 15 * 60 * 1000,
    private readonly perClient = 5, private readonly total = 20) {}

  /** Seconds to wait, or 0 when a login attempt is permitted. */
  blocked(client: string): number {
    const cutoff = this.now() - this.windowMs;
    this.all = this.all.filter((t) => t > cutoff);
    const mine = (this.failures.get(client) ?? []).filter((t) => t > cutoff);
    if (mine.length) this.failures.set(client, mine);
    else this.failures.delete(client);
    const oldest = mine.length >= this.perClient ? mine[0]! : !LOOPBACK.has(client) && this.all.length >= this.total ? this.all[0]! : null;
    return oldest === null ? 0 : Math.max(1, Math.ceil((oldest + this.windowMs - this.now()) / 1000));
  }

  fail(client: string): void {
    const t = this.now();
    if (!LOOPBACK.has(client)) this.all.push(t);
    this.failures.set(client, [...(this.failures.get(client) ?? []), t]);
  }

  succeed(client: string): void {
    this.failures.delete(client);
  }
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const part of (header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq < 1) continue;
    const name = part.slice(0, eq).trim();
    if (!(name in out)) out[name] = part.slice(eq + 1).trim();
  }
  return out;
}

/** only the session cookie uses SameSite=Lax, so a link from another site arrives logged in. Every other cookie stays Strict. */
export function cookie(name: string, value: string, opts: { secure: boolean; maxAgeS: number; path?: string; sameSite?: "Strict" | "Lax" }): string {
  return [`${name}=${value}`, `Path=${opts.path ?? "/"}`, "HttpOnly", `SameSite=${opts.sameSite ?? "Strict"}`, `Max-Age=${opts.maxAgeS}`,
    ...(opts.secure ? ["Secure"] : [])].join("; ");
}
