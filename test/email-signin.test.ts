import { mkdtempSync, rmSync, existsSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { request as httpRequest } from "node:http";
import { execFileSync } from "node:child_process";
import { UpstreamMcp } from "../src/upstream/mcp.js";
import { TokenStore } from "../src/google/tokens.js";
import { googleHome } from "../src/config.js";
import { initHome, runCli } from "../src/cli.js";
import { dbPath, loadConfig, wardenHome } from "../src/config.js";
import { openDb } from "../src/db.js";
import { EmailAccountStore } from "../src/messages/email/accounts.js";
import { startFakeGmail } from "./helpers/fake-gmail.js";
import { startFakeOAuth } from "./helpers/fake-google.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});
let gmail: Awaited<ReturnType<typeof startFakeGmail>>;
let fake: Awaited<ReturnType<typeof startFakeOAuth>>;
let home: string;
let out: string[];
let err: string[];
let answers: string[];
const io = {
  out: (s: string) => out.push(s), err: (s: string) => err.push(s),
  // Wait until the test supplies the pasted address.
  prompt: async () => { while (!answers.length) await new Promise((r) => setTimeout(r, 10)); return answers.shift()!; },
};
const cli = (...argv: string[]) => runCli(argv, io);

async function initWithFake(email = "alex@salvor.example", revokeStatus = 200) {
  gmail = await startFakeGmail({ profileAddress: email });
  fake = await startFakeOAuth({ email, accessToken: gmail.tokenFor("salvor"), revokeStatus });
  initHome({ name: "Alex", noTailscale: true }, io);
  const cfg = join(wardenHome(), "config.yaml");
  const yaml = readFileSync(cfg, "utf8") + [
    "email:",
    "  callback_url: \"https://mac.example.ts.net:8443/oauth/google/callback\"",
    "  google:",
    `    auth_url: "${fake.url}/auth"`,
    `    token_url: "${fake.url}/token"`,
    `    revoke_url: "${fake.url}/revoke"`,
    `    gmail_api: "${gmail.restBase}"`,
    `    gmail_mcp: "${gmail.mcpUrl}"`,
    "",
  ].join("\n");
  (await import("node:fs")).writeFileSync(cfg, yaml, { mode: 0o600 });
  process.env.GOOGLE_CLIENT_ID = "cid";
  process.env.GOOGLE_CLIENT_SECRET = "secret";
}

beforeEach(() => { vi.mocked(execFileSync).mockReturnValue(""); home = mkdtempSync(join(tmpdir(), "warden-email-signin-")); process.env.WARDEN_HOME = home; out = []; err = []; answers = []; });
afterEach(async () => { vi.restoreAllMocks(); await fake?.close(); await gmail?.close(); delete process.env.WARDEN_HOME; rmSync(home, { recursive: true, force: true }); });

/** The verifier in the session must equal the fake's expected verifier; tests patch it after the URL is printed. */
function forceVerifier(state: string) {
  const db = openDb(dbPath(loadConfig()));
  db.prepare("UPDATE oauth_sessions SET code_verifier = 'good-verifier' WHERE state = ?").run(state);
  db.close();
}
const statusWithHost = (url: string, host: string) => new Promise<number>((resolve, reject) => {
  const req = httpRequest(url, { method: "POST", headers: { Host: host } }, (res) => {
    res.resume(); res.once("end", () => resolve(res.statusCode!));
  });
  req.once("error", reject); req.end();
});
const stateOf = (line: string) => new URL(line.trim()).searchParams.get("state")!;

describe("warden google connect --paste", () => {
  it("signs in with a pasted address and stores a 0600 token", async () => {
    await initWithFake();
    const run = cli("google", "connect", "alex@salvor.example", "--id", "salvor", "--paste");
    await vi.waitFor(() => expect(out.some((l) => l.includes("/auth?"))).toBe(true));
    const link = out.find((l) => l.includes(`${fake.url}/auth?`))!;
    forceVerifier(stateOf(link.slice(link.indexOf("http"))));
    answers.push(`http://127.0.0.1:7412/oauth/google/callback?state=${stateOf(link.slice(link.indexOf("http")))}&code=good-code`);
    expect(await run).toBe(0);
    const tokenFile = join(wardenHome(), "google", "salvor.json");
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(tokenFile, "utf8")).refresh_token).toBe("rt-1");
    out = [];
    await cli("google", "list");
    expect(out.join("\n")).toMatch(/salvor\s+alex@salvor\.example\s+api\s+ok/);
  });

  it("refuses a different signed-in address and revokes the token", async () => {
    await initWithFake("someone@else.example");
    const run = cli("google", "connect", "alex@salvor.example", "--id", "salvor", "--paste");
    await vi.waitFor(() => expect(out.some((l) => l.includes("/auth?"))).toBe(true));
    const link = out.find((l) => l.includes("/auth?"))!;
    const state = stateOf(link.slice(link.indexOf("http")));
    forceVerifier(state);
    answers.push(`http://127.0.0.1:7412/oauth/google/callback?state=${state}&code=good-code`);
    expect(await run).toBe(1);
    expect(err.join("\n")).toContain("someone@else.example");
    expect(fake.revoked).toEqual(["rt-1"]);
  });
});

describe("callback route", () => {
  it("stores the code for a known state through the HTTP server", async () => {
    await initWithFake();
    const { startHttp } = await import("../src/http.js");
    const { buildApp } = await import("../src/app.js");
    const config = loadConfig();
    const db = openDb(dbPath(config));
    const app = buildApp(config, db, { checkPurpose: async () => ({ fit: 1, model: null }), score: async () => [] } as never);
    const http = await startHttp(app, { ...config, bind: ["127.0.0.1"] }, { port: 0 });
    const store = new EmailAccountStore(db);
    store.createSession({ state: "st-1-abcdefghijklmno", account_id: "salvor", address: "alex@salvor.example", path: "mcp", redirect_uri: "x", code_verifier: "v" });
    const base = http.urls[0]!.replace("/mcp", "");
    const ok = await fetch(`${base}/oauth/google/callback?state=st-1-abcdefghijklmno&code=abc`);
    expect(ok.status).toBe(200);
    expect(store.session("st-1-abcdefghijklmno")?.code).toBe("abc");
    expect((await fetch(`${base}/oauth/google/callback?state=st-1-abcdefghijklmno&code=abc`)).status).toBe(400);
    expect(await statusWithHost(`${base}/oauth/google/callback`, "evil.example")).toBe(403);
    expect((await fetch(`${base}/oauth/google/callback`, { method: "POST" })).status).toBe(405);
    expect(await statusWithHost(`${base}/mcp`, "mac.example.ts.net:8443")).toBe(403);
    const unknown = await fetch(`${base}/oauth/google/callback?state=nope-abcdefghijklmno&code=abc`);
    expect(unknown.status).toBe(400);
    const noBearerMcp = await fetch(`${base}/mcp`, { method: "POST" });
    expect(noBearerMcp.status).toBe(401);
    await http.close();
    db.close();
  });
});

describe("serveRoute", () => {
  it("finds the tailnet-only callback route and flags Funnel", async () => {
    const { serveRoute } = await import("../src/cli.js");
    const host = "mac.example.ts.net";
    const web = { Web: { [`${host}:7444`]: { Handlers: { "/oauth/google/callback": { Proxy: "http://127.0.0.1:7410/oauth/google/callback" } } } } };
    expect(serveRoute(web, host)).toEqual({ found: true, funnel: false });
    expect(serveRoute({ ...web, AllowFunnel: { [`${host}:7444`]: true } }, host)).toEqual({ found: true, funnel: true });
    expect(serveRoute(null, host)).toEqual({ found: false, funnel: false });
  });
});

describe("warden google path and disconnect", () => {
  it("changes the path and removes the account", async () => {
    await initWithFake();
    const db = openDb(dbPath(loadConfig()));
    new EmailAccountStore(db).add("salvor", "alex@salvor.example", "mcp");
    db.close();
    expect(await cli("google", "path", "salvor", "api")).toBe(1);
    expect(await cli("google", "path", "salvor", "ftp")).toBe(1);
    expect(await cli("google", "disconnect", "salvor")).toBe(0);
    out = [];
    await cli("google", "list");
    expect(out.join("\n")).not.toContain("salvor");
  });
});

describe("strict pasted callbacks", () => {
  it.each(["origin", "path", "state", "duplicate", "expired"])("refuses a callback with invalid %s", async (kind) => {
    await initWithFake();
    const run = cli("google", "connect", "alex@salvor.example", "--id", "salvor", "--paste");
    await vi.waitFor(() => expect(out.some((l) => l.includes("/auth?"))).toBe(true));
    const state = stateOf(out.find((l) => l.includes("/auth?"))!);
    forceVerifier(state);
    if (kind === "expired") {
      const db = openDb(dbPath(loadConfig()));
      db.prepare("UPDATE oauth_sessions SET created_at = ? WHERE state = ?").run(new Date(Date.now() - 600_000).toISOString(), state);
      db.close();
    }
    const url = new URL(`http://127.0.0.1:7412/oauth/google/callback?state=${state}&code=good-code`);
    if (kind === "origin") url.port = "7413";
    if (kind === "path") url.pathname = "/elsewhere";
    if (kind === "state") url.searchParams.set("state", "another-state-12345");
    if (kind === "duplicate") url.searchParams.append("code", "other-code");
    answers.push(url.toString());
    expect(await run).toBe(1);
    expect(existsSync(join(googleHome(), "salvor.json"))).toBe(false);
    const db = openDb(dbPath(loadConfig()));
    expect(new EmailAccountStore(db).get("salvor")).toBeUndefined();
    db.close();
  });

  it("publishes a new account as unavailable until its real MCP check completes", async () => {
    await initWithFake();
    let enter!: () => void; let release!: () => void;
    const entered = new Promise<void>((r) => { enter = r; });
    const released = new Promise<void>((r) => { release = r; });
    const fingerprint = UpstreamMcp.prototype.fingerprint;
    vi.spyOn(UpstreamMcp.prototype, "fingerprint").mockImplementation(async function(this: UpstreamMcp) {
      enter(); await released; return fingerprint.call(this);
    });
    const run = cli("google", "connect", "alex@salvor.example", "--id", "salvor", "--path", "mcp", "--paste");
    await vi.waitFor(() => expect(out.some((l) => l.includes("/auth?"))).toBe(true));
    const state = stateOf(out.find((l) => l.includes("/auth?"))!); forceVerifier(state);
    answers.push(`http://127.0.0.1:7412/oauth/google/callback?state=${state}&code=good-code`);
    await entered;
    const db = openDb(dbPath(loadConfig()));
    const accounts = new EmailAccountStore(db);
    expect(accounts.get("salvor")).toMatchObject({ status: "unavailable", status_detail: "check_required" });
    expect(accounts.session(state)).toMatchObject({ used: 1, code: null, code_verifier: "" });
    release();
    expect(await run).toBe(0);
    expect(accounts.get("salvor")).toMatchObject({ path: "mcp", status: "ok" });
    db.close();
  });

  it("keeps local account and token when disconnect revocation fails", async () => {
    await initWithFake("alex@salvor.example", 503);
    const db = openDb(dbPath(loadConfig()));
    new EmailAccountStore(db).add("salvor", "alex@salvor.example", "api");
    const tokens = new TokenStore(googleHome(), () => fake.client);
    tokens.save("salvor", { access_token: gmail.tokenFor("salvor"), refresh_token: "rt-1", expires_at: Date.now() + 3_600_000,
      scope: "https://www.googleapis.com/auth/gmail.readonly" });
    expect(await cli("google", "disconnect", "salvor")).toBe(1);
    expect(new EmailAccountStore(db).get("salvor")).toBeDefined();
    expect(tokens.load("salvor")!.refresh_token).toBe("rt-1");
    expect(err.join("\n")).toContain("revocation");
    db.close();
  });
});

describe("Gmail setup route checks", () => {
  it("returns failure when the route exists but credentials are absent", async () => {
    await initWithFake();
    delete process.env.GOOGLE_CLIENT_ID; delete process.env.GOOGLE_CLIENT_SECRET;
    vi.mocked(execFileSync).mockReturnValue(JSON.stringify({ Web: { "mac.example.ts.net:8443": { Handlers: {
      "/oauth/google/callback": { Proxy: "http://127.0.0.1:7410/oauth/google/callback" },
    } } } }));
    expect(await cli("google", "setup", "--host", "mac.example.ts.net", "--write-config")).toBe(1);
    expect(out.join("\n")).toContain("a listener on this computer");
    expect([...out, ...err].join("\n")).not.toContain("this Mac");
    expect(err.join("\n")).toContain("GOOGLE_CLIENT_ID");
    expect(loadConfig().email.callback_url).toBe("https://mac.example.ts.net:7444/oauth/google/callback");
  });
  it.each(["https://mac.example.ts.net", "mac.example.ts.net/path", "example.com", "mac.example.ts.net:8443"])("refuses host %s", async (host) => {
    await initWithFake();
    expect(await cli("google", "setup", "--host", host)).toBe(1);
    expect(err.join("\n")).toContain("Tailscale DNS host");
  });
  it.each(["target", "port", "path", "tls"])("refuses an invalid route %s", async (kind) => {
    const { serveRoute } = await import("../src/cli.js");
    const host = "mac.example.ts.net";
    const proxy = kind === "target" ? "http://100.70.1.2:7410/oauth/google/callback" :
      kind === "port" ? "http://127.0.0.1:7411/oauth/google/callback" :
      kind === "path" ? "http://127.0.0.1:7410/mcp" : "http://127.0.0.1:7410/oauth/google/callback";
    expect(serveRoute({ Web: { [`${host}:8443`]: { Handlers: { "/oauth/google/callback": { Proxy: proxy } } } },
      ...(kind === "tls" ? { TCP: { "7444": { HTTPS: false } } } : {}) }, host).found).toBe(false);
  });
});
