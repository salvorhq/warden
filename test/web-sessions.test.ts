import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureWebToken, rotateWebToken, SESSION_MS, SessionStore, webSessionPaths } from "../src/web/auth.js";
import { startWeb } from "../src/web/server.js";
import { makeApp } from "./helpers.js";

// owner web sessions persist in the Warden home. All data here is fictional.

let dir: string;
let paths: { key: string; sessions: string };
let token: string;
let clock: number;
const now = () => clock;
const mode = (path: string) => statSync(path).mode & 0o777;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const idOf = (cookie: string) => cookie.slice(0, cookie.indexOf("."));
const fileText = () => readFileSync(paths.sessions, "utf8");
const fileJson = () => JSON.parse(fileText()) as { version: number; sessions: Record<string, Record<string, unknown>>; mac: string };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "warden-sessions-"));
  paths = webSessionPaths(join(dir, "home"));
  token = ensureWebToken(join(dir, "home", "web-token")).token;
  clock = 1_800_000_000_000;
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("session key file", () => {
  it("is created with mode 0600 in a 0700 folder and reused", () => {
    const a = new SessionStore(now, paths);
    expect(mode(paths.key)).toBe(0o600);
    expect(mode(join(dir, "home"))).toBe(0o700);
    const key = readFileSync(paths.key, "utf8");
    expect(Buffer.from(key.trim(), "base64url")).toHaveLength(32);
    const { cookie } = a.create(token);
    new SessionStore(now, paths);
    expect(readFileSync(paths.key, "utf8")).toBe(key);
    expect(new SessionStore(now, paths).get(cookie, token)).toBeDefined();
  });

  it("refuses a loose mode and does not replace the file", () => {
    new SessionStore(now, paths);
    const key = readFileSync(paths.key, "utf8");
    chmodSync(paths.key, 0o644);
    expect(() => new SessionStore(now, paths)).toThrow(/mode 0600/);
    expect(readFileSync(paths.key, "utf8")).toBe(key);
  });

  it.each([["short", Buffer.alloc(16, 7).toString("base64url")], ["long", Buffer.alloc(48, 7).toString("base64url")], ["empty", ""], ["not base64url", "!".repeat(43)]])(
    "refuses a %s key and does not replace it", (_name, text) => {
      writeFileSync(paths.key, text + "\n", { mode: 0o600 });
      chmodSync(paths.key, 0o600);
      expect(() => new SessionStore(now, paths)).toThrow(/invalid/);
      expect(readFileSync(paths.key, "utf8")).toBe(text + "\n");
    });
});

describe("sessions file", () => {
  it("keeps a session across a restart with the same csrf", () => {
    const { cookie, session } = new SessionStore(now, paths).create(token);
    const after = new SessionStore(now, paths).get(cookie, token);
    expect(after?.csrf).toBe(session.csrf);
    expect(after?.expires).toBe(clock + SESSION_MS);
  });

  it("uses mode 0600 and holds no token, token hash or session ID", () => {
    const store = new SessionStore(now, paths);
    const { cookie, session } = store.create(token);
    expect(mode(paths.sessions)).toBe(0o600);
    const text = fileText();
    const id = idOf(cookie);
    for (const secret of [token, sha256(token), sha256(token + "\n"), id, sha256(id), cookie, cookie.slice(id.length + 1), readFileSync(paths.key, "utf8").trim()]) {
      expect(text).not.toContain(secret);
    }
    const data = fileJson();
    expect(data.version).toBe(1);
    const entries = Object.values(data.sessions);
    expect(entries).toHaveLength(1);
    expect(Object.keys(entries[0]!).sort()).toEqual(["created", "csrf", "expires", "token"]);
    expect(entries[0]!.csrf).toBe(session.csrf);
  });

  it("refuses a sessions file with a loose mode", () => {
    new SessionStore(now, paths).create(token);
    chmodSync(paths.sessions, 0o644);
    expect(() => new SessionStore(now, paths)).toThrow(/mode 0600/);
  });

  it.each([
    ["an edited expiry", (d: ReturnType<typeof fileJson>) => { const e = Object.values(d.sessions)[0]!; e.expires = (e.expires as number) + SESSION_MS; }],
    ["an edited csrf", (d: ReturnType<typeof fileJson>) => { Object.values(d.sessions)[0]!.csrf = "A".repeat(43); }],
    ["an added entry", (d: ReturnType<typeof fileJson>) => { d.sessions["f".repeat(64)] = { ...Object.values(d.sessions)[0]! }; }],
    ["a removed MAC", (d: ReturnType<typeof fileJson>) => { delete (d as { mac?: string }).mac; }],
    ["a wrong version", (d: ReturnType<typeof fileJson>) => { d.version = 2; }],
    ["an extra field", (d: ReturnType<typeof fileJson>) => { Object.values(d.sessions)[0]!.agent = "fictional"; }],
  ])("accepts no session from a file with %s", (_name, edit) => {
    const { cookie } = new SessionStore(now, paths).create(token);
    const data = fileJson();
    edit(data);
    writeFileSync(paths.sessions, JSON.stringify(data));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = new SessionStore(now, paths);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).not.toContain(Object.keys(data.sessions)[0]!);
    expect(store.get(cookie, token)).toBeUndefined();
    // The next write replaces the bad file with a valid one.
    const next = store.create(token);
    expect(new SessionStore(now, paths).get(next.cookie, token)).toBeDefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("accepts no session from a broken JSON file", () => {
    const { cookie } = new SessionStore(now, paths).create(token);
    writeFileSync(paths.sessions, fileText().slice(0, 40));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(new SessionStore(now, paths).get(cookie, token)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("accepts no session from a file made with another key", () => {
    const { cookie } = new SessionStore(now, paths).create(token);
    const other = webSessionPaths(join(dir, "other"));
    new SessionStore(now, other).create(token);
    writeFileSync(paths.sessions, readFileSync(other.sessions));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(new SessionStore(now, paths).get(cookie, token)).toBeUndefined();
  });

  it("starts empty when the file is missing", () => {
    expect(new SessionStore(now, paths).get("a.b", token)).toBeUndefined();
    expect(existsSync(paths.sessions)).toBe(false);
  });
});

describe("session lifetime and cookies", () => {
  it("lasts 30 days and is removed from the file at expiry", () => {
    expect(SESSION_MS).toBe(30 * 24 * 60 * 60 * 1000);
    const start = clock;
    const { cookie } = new SessionStore(now, paths).create(token);
    clock = start + SESSION_MS - 1;
    expect(new SessionStore(now, paths).get(cookie, token)).toBeDefined();
    clock = start + SESSION_MS;
    expect(new SessionStore(now, paths).get(cookie, token)).toBeUndefined();
    expect(Object.keys(fileJson().sessions)).toEqual([]);
    clock = start + SESSION_MS - 1;
    expect(new SessionStore(now, paths).get(cookie, token)).toBeUndefined();
  });

  it("sweeps expired sessions from the file on create", () => {
    const store = new SessionStore(now, paths);
    store.create(token);
    clock += SESSION_MS;
    store.create(token);
    expect(Object.keys(fileJson().sessions)).toHaveLength(1);
  });

  it("rejects bad cookies", () => {
    const store = new SessionStore(now, paths);
    const { cookie } = store.create(token);
    const id = idOf(cookie);
    const signature = cookie.slice(id.length + 1);
    const fromOtherKey = new SessionStore(now, webSessionPaths(join(dir, "other"))).create(token).cookie;
    // A valid signature for an ID that has no record.
    const unknown = store.create(token).cookie;
    store.destroy(unknown);
    for (const bad of [undefined, "", id, `.${signature}`, `${id}.`, `${id}.${"A".repeat(43)}`, `${id}x.${signature}`, fromOtherKey, `${id}.${idOf(fromOtherKey)}`, unknown]) {
      expect(store.get(bad, token)).toBeUndefined();
    }
    expect(store.get(cookie, token)).toBeDefined();
  });

  it("ends persisted sessions when the token rotates, also after a restart", () => {
    const tokenPath = join(dir, "home", "web-token");
    const a = new SessionStore(now, paths).create(token);
    const b = new SessionStore(now, paths).create(token);
    const fresh = rotateWebToken(tokenPath);
    const store = new SessionStore(now, paths);
    expect(store.get(a.cookie, fresh)).toBeUndefined();
    expect(new SessionStore(now, paths).get(b.cookie, fresh)).toBeUndefined();
    expect(existsSync(paths.sessions)).toBe(false);
    expect(new SessionStore(now, paths).get(b.cookie, token)).toBeUndefined();
  });

  it("removes the sessions file at rotation and keeps the session key", () => {
    const tokenPath = join(dir, "home", "web-token");
    const store = new SessionStore(now, paths);
    const cookies = [store.create(token), store.create(token), store.create(token)].map((s) => s.cookie);
    expect(Object.keys(fileJson().sessions)).toHaveLength(3);
    const key = readFileSync(paths.key, "utf8");
    const fresh = rotateWebToken(tokenPath);
    expect(existsSync(paths.sessions)).toBe(false);
    expect(readFileSync(paths.key, "utf8")).toBe(key);
    const after = new SessionStore(now, paths);
    for (const cookie of cookies) {
      expect(after.get(cookie, fresh)).toBeUndefined();
      expect(after.get(cookie, token)).toBeUndefined();
    }
  });

  it("drops every old-token row in a running store at the first get after rotation", () => {
    const tokenPath = join(dir, "home", "web-token");
    const store = new SessionStore(now, paths);
    const [a, b, c] = [store.create(token), store.create(token), store.create(token)].map((s) => s.cookie);
    const fresh = rotateWebToken(tokenPath);
    expect(store.get(a, fresh)).toBeUndefined();
    expect(Object.keys(fileJson().sessions)).toEqual([]);
    expect(store.get(b, fresh)).toBeUndefined();
    expect(store.get(c, fresh)).toBeUndefined();
    expect(store.get(b, token)).toBeUndefined();
    expect(Object.keys(fileJson().sessions)).toEqual([]);
  });

  it("keeps only the new row when a running store creates a session after rotation", () => {
    const tokenPath = join(dir, "home", "web-token");
    const store = new SessionStore(now, paths);
    const old = [store.create(token), store.create(token)].map((s) => s.cookie);
    const fresh = rotateWebToken(tokenPath);
    const next = store.create(fresh);
    const rows = Object.values(fileJson().sessions);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.csrf).toBe(next.session.csrf);
    expect(rows[0]!.token).toBe(next.session.token);
    const after = new SessionStore(now, paths);
    expect(after.get(next.cookie, fresh)).toBeDefined();
    for (const cookie of old) expect(after.get(cookie, token)).toBeUndefined();
  });

  it("removes the record at logout, so a restart does not revive it", () => {
    const store = new SessionStore(now, paths);
    const { cookie } = store.create(token);
    store.destroy(cookie);
    expect(Object.keys(fileJson().sessions)).toEqual([]);
    expect(new SessionStore(now, paths).get(cookie, token)).toBeUndefined();
  });
});

describe("web server restart", () => {
  type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string };
  let web: Awaited<ReturnType<typeof startWeb>> | undefined;
  afterEach(async () => { await web?.close(); web = undefined; });

  function send(method: string, path: string, opts: { cookie?: string; form?: Record<string, string>; headers?: Record<string, string> } = {}): Promise<Reply> {
    const body = opts.form ? new URLSearchParams(opts.form).toString() : undefined;
    const port = web!.port;
    return new Promise((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: {
        Host: `127.0.0.1:${port}`,
        ...(opts.cookie ? { Cookie: opts.cookie } : {}),
        ...(body !== undefined ? { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": String(Buffer.byteLength(body)) } : {}),
        ...opts.headers,
      } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  }
  const setCookies = (r: Reply) => (r.headers["set-cookie"] as string[] | undefined) ?? [];
  const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
  const tokenPath = () => join(dir, "home", "web-token");
  const start = async () => { await web?.close(); web = await startWeb(makeApp(), { hosts: ["127.0.0.1"], port: 0, tokenPath: tokenPath() }); };

  async function login(): Promise<{ cookie: string; csrf: string }> {
    const form = await send("GET", "/login");
    const loginCookie = setCookies(form).find((c) => c.startsWith("warden_login="))!.split(";")[0]!;
    const done = await send("POST", "/login", { cookie: loginCookie, form: { csrf: csrfOf(form.body), token } });
    expect(done.status).toBe(303);
    const cookie = setCookies(done).find((c) => c.startsWith("warden_session="))!.split(";")[0]!;
    return { cookie, csrf: csrfOf((await send("GET", "/rules", { cookie })).body) };
  }

  it("keeps the owner logged in after a restart and stores the files next to the token", async () => {
    await start();
    const { cookie, csrf } = await login();
    expect(mode(paths.sessions)).toBe(0o600);
    expect(mode(paths.key)).toBe(0o600);
    await start();
    const page = await send("GET", "/connections", { cookie });
    expect(page.status).toBe(200);
    expect(page.body).toContain("<h1>Integrations</h1>");
    expect(csrfOf((await send("GET", "/rules", { cookie })).body)).toBe(csrf);
  });

  it("still refuses a cross-origin POST or a wrong csrf after a restart", async () => {
    await start();
    const { cookie, csrf } = await login();
    await start();
    const rule = { kind: "email-domain", target: "bank.example", agent: "*", decision: "deny", operation: "*", note: "" };
    expect((await send("POST", "/rules", { cookie, form: { ...rule, csrf }, headers: { Origin: "http://evil.example" } })).status).toBe(403);
    expect((await send("POST", "/rules", { cookie, form: { ...rule, csrf }, headers: { "Sec-Fetch-Site": "cross-site" } })).status).toBe(403);
    expect((await send("POST", "/rules", { cookie, form: { ...rule, csrf: "wrong" } })).status).toBe(403);
    expect((await send("POST", "/rules", { cookie, form: rule })).status).toBe(403);
  });

  it("clears a Lax session cookie at logout, and the session does not return after a restart", async () => {
    await start();
    const { cookie, csrf } = await login();
    const out = await send("POST", "/logout", { cookie, form: { csrf } });
    expect(out.status).toBe(303);
    expect(setCookies(out)).toEqual(["warden_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"]);
    await start();
    const page = await send("GET", "/connections", { cookie });
    expect(page.status).toBe(303);
    expect(page.headers.location).toBe("/login");
  });

  it("ends the session after a token rotation and a restart", async () => {
    await start();
    const { cookie } = await login();
    rotateWebToken(tokenPath());
    await start();
    expect((await send("GET", "/connections", { cookie })).headers.location).toBe("/login");
  });
});
