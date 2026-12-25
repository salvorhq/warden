import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request } from "node:http";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TokenStore } from "../src/google/tokens.js";
import { initHome, runCli } from "../src/cli.js";
import { dbPath, googleHome, loadConfig, wardenHome } from "../src/config.js";
import { openDb } from "../src/db.js";
import { EmailAccountStore } from "../src/messages/email/accounts.js";
import { startFakeGmail } from "./helpers/fake-gmail.js";
import { startFakeOAuth } from "./helpers/fake-google.js";
import { DRIVE, DRIVE_READONLY, GMAIL_READONLY } from "../src/google/oauth.js";

const UNION = `${GMAIL_READONLY} ${DRIVE_READONLY} ${DRIVE}`;
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});
let gmail: Awaited<ReturnType<typeof startFakeGmail>>;
let fake: Awaited<ReturnType<typeof startFakeOAuth>>;
let home: string;
let out: string[];
let err: string[];
let port: number;
let mismatch: boolean;
const io = {
  out: (s: string) => out.push(s), err: (s: string) => err.push(s),
  // A prompt that nobody answers. It stops when the sign-in ends.
  prompt: (_q: string, signal?: AbortSignal) => new Promise<string>((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted")))),
  // Google's answer to the redirect check. Everything else goes to the fakes.
  fetch: (async (url: string | URL, init?: RequestInit) => String(url).includes("state=warden-redirect-check")
    ? new Response(mismatch ? "Error 400: redirect_uri_mismatch" : "Sign in", { status: mismatch ? 400 : 200 }) : fetch(url, init)) as typeof fetch,
};
const cli = (...argv: string[]) => runCli(argv, io);
const get = (url: string) => new Promise<number>((resolve, reject) => {
  request(url, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode!)); }).once("error", reject).end();
});

async function init(extraEmail = "", scope = UNION) {
  gmail = await startFakeGmail({ profileAddress: "alex@salvor.example" });
  fake = await startFakeOAuth({ email: "alex@salvor.example", accessToken: gmail.tokenFor("salvor"), scope });
  initHome({ name: "Alex", noTailscale: true }, io);
  const cfg = join(wardenHome(), "config.yaml");
  writeFileSync(cfg, readFileSync(cfg, "utf8") + ["email:", `  paste_port: ${port}`, extraEmail, "  google:",
    `    auth_url: "${fake.url}/auth"`, `    token_url: "${fake.url}/token"`, `    revoke_url: "${fake.url}/revoke"`,
    `    gmail_api: "${gmail.restBase}"`, `    gmail_mcp: "${gmail.mcpUrl}"`, ""].filter(Boolean).join("\n"), { mode: 0o600 });
  process.env.GOOGLE_CLIENT_ID = "cid";
  process.env.GOOGLE_CLIENT_SECRET = "secret";
}
function account(id: string, scope = GMAIL_READONLY) {
  const db = openDb(dbPath(loadConfig()));
  const accounts = new EmailAccountStore(db);
  accounts.add(id, `alex@${id === "salvor" ? "salvor" : id}.example`, "mcp");
  accounts.setStatus(id, "ok");
  db.close();
  new TokenStore(googleHome(), () => { throw new Error("no refresh in this test"); })
    .save(id, { access_token: gmail.tokenFor("salvor"), refresh_token: "rt-old", expires_at: Date.now() + 3_600_000, scope });
}
function forceVerifier(state: string) {
  const db = openDb(dbPath(loadConfig()));
  db.prepare("UPDATE oauth_sessions SET code_verifier = 'good-verifier' WHERE state = ?").run(state);
  db.close();
}
async function signInLink(): Promise<URL> {
  await vi.waitFor(() => expect(out.some((l) => l.includes("/auth?"))).toBe(true));
  const link = out.find((l) => l.includes(`${fake.url}/auth?`))!;
  return new URL(link.slice(link.indexOf("http")));
}

beforeEach(() => {
  vi.mocked(execFileSync).mockReturnValue("");
  home = mkdtempSync(join(tmpdir(), "warden-connect-")); process.env.WARDEN_HOME = home; out = []; err = []; mismatch = false;
  port = 20000 + Math.floor(Math.random() * 5000);
});
afterEach(async () => { vi.restoreAllMocks(); await fake?.close(); await gmail?.close(); delete process.env.WARDEN_HOME; rmSync(home, { recursive: true, force: true }); });

describe("the order of a loopback sign-in", () => {
  const args = ["google", "connect", "alex@salvor.example", "--id", "salvor"];
  it("listens before the browser opens, and does not wait for a slow browser", async () => {
    await init();
    let status: number | undefined;
    // This browser never returns. The callback arrives while it is still open.
    const openUrl = async (link: string) => {
      const state = new URL(link).searchParams.get("state")!;
      forceVerifier(state);
      status = await get(`http://127.0.0.1:${port}/oauth/google/callback?state=${state}&code=good-code`);
      await new Promise(() => {});
    };
    expect(await runCli(args, { ...io, openUrl })).toBe(0);
    expect(status).toBe(200);
  });

  it("waits only for the browser when nobody can answer", async () => {
    await init();
    const prompt = vi.fn(async () => "");
    const openUrl = (link: string) => { const state = new URL(link).searchParams.get("state")!; forceVerifier(state);
      setTimeout(() => void get(`http://127.0.0.1:${port}/oauth/google/callback?state=${state}&code=good-code`), 100); };
    expect(await runCli(args, { ...io, prompt, openUrl, noInput: true })).toBe(0);
    expect(prompt).not.toHaveBeenCalled();
    expect(out.join("\n")).not.toMatch(/paste/i);
  });

  it("does not end the sign-in for an empty line", async () => {
    await init();
    const openUrl = (link: string) => { const state = new URL(link).searchParams.get("state")!; forceVerifier(state);
      setTimeout(() => void get(`http://127.0.0.1:${port}/oauth/google/callback?state=${state}&code=good-code`), 100); };
    expect(await runCli(args, { ...io, prompt: async () => "", openUrl })).toBe(0);
  });

  it("fails at once when the port is taken and nobody can answer", async () => {
    await init();
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(port, "127.0.0.1", resolve));
    const openUrl = vi.fn();
    try { expect(await runCli(args, { ...io, openUrl, noInput: true })).toBe(1); } finally { await new Promise((resolve) => taken.close(resolve)); }
    expect(openUrl).not.toHaveBeenCalled();
    expect(err.join("\n")).toContain(`could not start on port ${port}`);
  });

  it("never repeats a pasted code in an error", async () => {
    await init();
    expect(await runCli([...args, "--paste"], { ...io, prompt: async () => "4/0Asecret-code" })).toBe(1);
    expect(err.join("\n")).toContain("Paste the full address");
    expect([...out, ...err].join("\n")).not.toContain("secret-code");
  });
});

describe("warden google reconsent", () => {
  it("finds the only account and finishes through the loopback listener, without a paste", async () => {
    await init();
    account("salvor");
    const run = cli("google", "reconsent");
    const url = await signInLink();
    expect(url.searchParams.get("redirect_uri")).toBe(`http://127.0.0.1:${port}/oauth/google/callback`);
    const state = url.searchParams.get("state")!;
    forceVerifier(state);
    expect(await get(`http://127.0.0.1:${port}/oauth/google/callback?state=${state}&code=good-code`)).toBe(200);
    expect(await run).toBe(0);
    expect(JSON.parse(readFileSync(join(googleHome(), "salvor.json"), "utf8")).scope).toBe(UNION);
    expect(err.join("\n")).not.toContain("Note:");
    expect(out.join("\n")).toContain("Signed in again as alex@salvor.example");
  });

  it("falls back to the loopback address when Google does not list the tailnet callback", async () => {
    await init("  callback_url: https://mac.example.ts.net:7444/oauth/google/callback");
    account("salvor");
    mismatch = true;
    const run = cli("google", "reconsent", "salvor");
    const url = await signInLink();
    expect(out.join("\n")).toContain("does not list https://mac.example.ts.net:7444/oauth/google/callback");
    expect(url.searchParams.get("redirect_uri")).toBe(`http://127.0.0.1:${port}/oauth/google/callback`);
    const state = url.searchParams.get("state")!;
    forceVerifier(state);
    await get(`http://127.0.0.1:${port}/oauth/google/callback?state=${state}&code=good-code`);
    expect(await run).toBe(0);
  });

  it("uses the tailnet callback when Google lists it", async () => {
    await init("  callback_url: https://mac.example.ts.net:7444/oauth/google/callback");
    account("salvor");
    const run = cli("google", "reconsent");
    const url = await signInLink();
    expect(url.searchParams.get("redirect_uri")).toBe("https://mac.example.ts.net:7444/oauth/google/callback");
    expect(out.join("\n")).toContain("Waiting for the sign-in");
    // end the waiting sign-in: Google sends an error to the callback.
    const db = openDb(dbPath(loadConfig()));
    db.prepare("UPDATE oauth_sessions SET error = 'access_denied' WHERE state = ?").run(url.searchParams.get("state"));
    db.close();
    await expect(run.then(() => err.join("\n"))).resolves.toContain("Google refused the sign-in.");
  });

  it("asks which account when there are several, and says when there is none", async () => {
    await init();
    expect(await cli("google", "reconsent")).toBe(1);
    expect(err.join("\n")).toContain("No Google account yet. Run warden google connect <address> --id <id>.");
    account("salvor");
    account("work");
    err = [];
    expect(await cli("google", "reconsent")).toBe(1);
    expect(err.join("\n")).toContain("Several Google accounts. Give one: salvor, work.");
    err = [];
    expect(await cli("google", "reconsent", "nobody")).toBe(1);
    expect(err.join("\n")).toContain('No Google account "nobody"');
  });

  it("google connect needs --id and prints no deprecation note", async () => {
    await init();
    expect(await cli("google", "connect", "alex@salvor.example")).toBe(1);
    expect(err.join("\n")).toContain("Usage: warden google connect <address> --id <id> [--path api|mcp] [--paste]");
    expect(err.join("\n")).not.toContain("Note:");
  });
});

describe("warden doctor", () => {
  it("names the scope that is off and the one command that turns it on", async () => {
    await init("  callback_url: https://mac.example.ts.net:8443/oauth/google/callback");
    account("salvor", GMAIL_READONLY);
    await cli("doctor", "google");
    const text = out.join("\n");
    expect(text).toMatch(/ok\s+gmail salvor\s+alex@salvor\.example, path mcp/);
    expect(text).toMatch(/warn\s+calendar salvor\s+off\n\s+fix: warden google reconsent/);
    expect(text).toMatch(/warn\s+drive salvor\s+off/);
    expect(text).toMatch(/google sign-in\s+email.callback_url uses the old port 8443/);
    expect(text).toContain("fix: warden google setup --write-config");
  });

  it("names the new commands in the WhatsApp and Granola fixes", async () => {
    await init();
    await cli("doctor", "whatsapp");
    expect(out.join("\n")).toMatch(/warn\s+whatsapp\s+not set up\n\s+fix: npm run build:reader, then npm run setup/);
    out = [];
    await cli("doctor", "granola");
    expect(out.join("\n")).toMatch(/warn\s+granola\s+not connected\n\s+fix: warden granola connect/);
  });
});
