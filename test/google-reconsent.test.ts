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
import { CALENDAR_EVENTS, CALENDAR_READONLY, GMAIL_MODIFY, GMAIL_READONLY, GOOGLE_KNOWN_SCOPES } from "../src/google/oauth.js";

const UNION = `${GMAIL_READONLY} ${CALENDAR_READONLY} ${CALENDAR_EVENTS}`;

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

async function initWithFake(email = "alex@salvor.example", revokeStatus = 200, scope = UNION) {
  gmail = await startFakeGmail({ profileAddress: email });
  fake = await startFakeOAuth({ email, accessToken: gmail.tokenFor("salvor"), revokeStatus, scope });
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

/** An account that `warden google connect` made before a Gmail-only token. */
function oldAccount() {
  const db = openDb(dbPath(loadConfig()));
  const accounts = new EmailAccountStore(db);
  accounts.add("salvor", "alex@salvor.example", "mcp");
  accounts.setStatus("salvor", "ok");
  db.close();
  new TokenStore(googleHome(), () => { throw new Error("no refresh in this test"); })
    .save("salvor", { access_token: gmail.tokenFor("salvor"), refresh_token: "rt-old", expires_at: Date.now() + 3_600_000, scope: GMAIL_READONLY });
}
const tokenFile = () => JSON.parse(readFileSync(join(wardenHome(), "google", "salvor.json"), "utf8")) as { refresh_token: string; scope: string };

async function reconsent(): Promise<{ run: Promise<number>; url: URL }> {
  const run = cli("google", "reconsent", "salvor", "--paste");
  await vi.waitFor(() => expect(out.some((l) => l.includes("/auth?"))).toBe(true));
  const link = out.find((l) => l.includes(`${fake.url}/auth?`))!;
  const url = new URL(link.slice(link.indexOf("http")));
  const state = url.searchParams.get("state")!;
  forceVerifier(state);
  answers.push(`http://127.0.0.1:7412/oauth/google/callback?state=${state}&code=good-code`);
  return { run, url };
}

describe("warden google reconsent", () => {
  it("asks for the union with include_granted_scopes and stores the new token for the same account", async () => {
    await initWithFake();
    oldAccount();
    const { run, url } = await reconsent();
    // one sign-in asks for the Gmail, Calendar and Drive scopes.
    expect(url.searchParams.get("scope")).toBe(GOOGLE_KNOWN_SCOPES.join(" "));
    expect(url.searchParams.get("include_granted_scopes")).toBe("true");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("login_hint")).toBe("alex@salvor.example");
    expect(await run).toBe(0);
    expect(tokenFile()).toMatchObject({ refresh_token: "rt-1", scope: UNION });
    expect(out.join("\n")).toContain("Scopes: Gmail read, Google Calendar read, Google Calendar events.");
    expect(fake.revoked).toEqual([]);
    out = [];
    await cli("google", "list");
    expect(out.join("\n")).toMatch(/salvor\s+alex@salvor\.example\s+mcp\s+ok.*calendar:on/);
  });

  it("says how to fix a partial grant, and Gmail still works", async () => {
    await initWithFake("alex@salvor.example", 200, GMAIL_READONLY);
    oldAccount();
    const { run } = await reconsent();
    expect(await run).toBe(0);
    expect(err.join("\n")).toContain("Google Calendar is off");
    expect(err.join("\n")).toContain("warden google reconsent salvor");
    expect(tokenFile().scope).toBe(GMAIL_READONLY);
  });

  it("reports a read-only Calendar grant as read only, with the same rule as the MCP tools", async () => {
    await initWithFake("alex@salvor.example", 200, `${GMAIL_READONLY} ${CALENDAR_READONLY}`);
    oldAccount();
    const { run } = await reconsent();
    expect(await run).toBe(0);
    expect(out.join("\n")).toContain("Scopes: Gmail read, Google Calendar read.");
    expect(err.join("\n")).toContain("New Google Calendar events are off");
    expect(err.join("\n")).not.toContain("Google Calendar is off");
    out = [];
    await cli("google", "list");
    expect(out.join("\n")).toMatch(/salvor\s+alex@salvor\.example\s+mcp\s+ok.*calendar:read/);
  });

  it("says that Gmail is read only after an old grant, and names the command without a failure", async () => {
    await initWithFake("alex@salvor.example", 200, UNION);
    oldAccount();
    const { run } = await reconsent();
    expect(await run).toBe(0);
    expect(err.join("\n")).toContain("Changes to Gmail are off. To turn them on, run warden google reconsent salvor and tick the Gmail boxes.");
    out = [];
    await cli("google", "list", "--extended");
    expect(out.join("\n")).toMatch(/\tok.*\tgmail:read$/m);
  });

  it("reports Gmail read and write with gmail.modify; the MCP path stays read only until the API path", async () => {
    await initWithFake("alex@salvor.example", 200, `${UNION} ${GMAIL_MODIFY}`);
    oldAccount();
    const { run } = await reconsent();
    expect(await run).toBe(0);
    expect(out.join("\n")).toContain("Scopes: Gmail read and write, Google Calendar read, Google Calendar events.");
    expect(err.join("\n")).toContain("warden google path salvor api");
    expect(err.join("\n")).not.toContain("Changes to Gmail are off");
    out = [];
    await cli("google", "list", "--extended");
    expect(out.join("\n")).toMatch(/\tgmail:read$/m);
    await cli("google", "path", "salvor", "api");
    out = [];
    await cli("google", "list", "--extended");
    expect(out.join("\n")).toMatch(/\tapi\t.*\tgmail:on$/m);
  });

  it("warden doctor shows a read-only Gmail as ok, with the command, and read and write with the scope", async () => {
    await initWithFake("alex@salvor.example", 200, UNION);
    oldAccount();
    const db = openDb(dbPath(loadConfig()));
    new EmailAccountStore(db).setPath("salvor", "api");
    new EmailAccountStore(db).setStatus("salvor", "ok");
    db.close();
    const gmailRow = async () => {
      out = [];
      await cli("doctor", "google", "--json");
      return (JSON.parse(out.join("\n")) as { checks: Array<{ source: string; status: string; detail: string; fix?: string }> }).checks.find((c) => c.source === "gmail salvor");
    };
    expect(await gmailRow()).toMatchObject({ status: "ok", detail: "alex@salvor.example, path api, read only", fix: "warden google reconsent" });
    new TokenStore(googleHome(), () => { throw new Error("no refresh in this test"); })
      .save("salvor", { access_token: gmail.tokenFor("salvor"), refresh_token: "rt-old", expires_at: Date.now() + 3_600_000, scope: `${GMAIL_READONLY} ${GMAIL_MODIFY}` });
    const row = await gmailRow();
    expect(row).toMatchObject({ status: "ok", detail: "alex@salvor.example, path api, read and write" });
    expect(row?.fix).toBeUndefined();
  });

  it("refuses another signed-in address, revokes only the new grant and keeps the old token", async () => {
    await initWithFake("someone@else.example");
    oldAccount();
    const { run } = await reconsent();
    expect(await run).toBe(1);
    expect(err.join("\n")).toContain("someone@else.example");
    expect(fake.revoked).toEqual(["rt-1"]);
    expect(tokenFile()).toMatchObject({ refresh_token: "rt-old", scope: GMAIL_READONLY });
  });

  it("needs a known account ID", async () => {
    await initWithFake();
    expect(await cli("google", "reconsent", "nope")).toBe(1);
    expect(err.join("\n")).toContain("No Google account");
  });
});
