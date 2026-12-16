import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initHome, runCli } from "../src/cli.js";
import { dbPath, googleHome, loadConfig, wardenHome } from "../src/config.js";
import { openDb } from "../src/db.js";
import { TokenStore } from "../src/google/tokens.js";
import { EmailAccountStore } from "../src/messages/email/accounts.js";
import { FIXTURE_SUBJECTS, FIXTURE_TEXTS } from "./fixtures/mailbox.js";
import { startFakeGmail } from "./helpers/fake-gmail.js";

let fake: Awaited<ReturnType<typeof startFakeGmail>>;
let home: string;
let out: string[];
let err: string[];
const cli = (...argv: string[]) => runCli(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "warden-email-cli-"));
  process.env.WARDEN_HOME = home;
  out = []; err = [];
  fake = await startFakeGmail();
  initHome({ name: "Alex", noTailscale: true }, { out: (s: string) => out.push(s), err: (s: string) => err.push(s) });
  const cfg = join(wardenHome(), "config.yaml");
  writeFileSync(cfg, readFileSync(cfg, "utf8") + `email:\n  google:\n    gmail_api: "${fake.restBase}"\n    gmail_mcp: "${fake.mcpUrl}"\n`, { mode: 0o600 });
  process.env.GOOGLE_CLIENT_ID = "cid";
  process.env.GOOGLE_CLIENT_SECRET = "secret";
  const db = openDb(dbPath(loadConfig()));
  const accounts = new EmailAccountStore(db);
  accounts.add("salvor", "alex@salvor.example", "mcp");
  accounts.add("personal", "alex@gmail.example", "api");
  db.close();
  const tokens = new TokenStore(googleHome(), () => { throw new Error("no refresh in tests"); });
  for (const id of ["salvor", "personal"] as const) tokens.save(id, { access_token: fake.tokenFor(id), refresh_token: "r", expires_at: Date.now() + 3_600_000, scope: "https://www.googleapis.com/auth/gmail.readonly" });
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-14T00:00:00Z"));
  out = [];
});
afterEach(async () => { vi.restoreAllMocks(); await fake.close(); delete process.env.WARDEN_HOME; rmSync(home, { recursive: true, force: true }); });

describe("warden google check", () => {
  it("pins the tool list, then blocks a changed allowlisted tool until --accept", async () => {
    expect(await cli("google", "check")).toBe(0);
    expect(out.join("\n")).toMatch(/salvor.*ok/);
    const db = openDb(dbPath(loadConfig()));
    const store = new EmailAccountStore(db);
    const fp = JSON.parse(store.get("salvor")!.tool_fingerprint!);
    fp.tools.search_threads = "changed";
    store.setFingerprint("salvor", JSON.stringify(fp));
    db.close();
    out = [];
    expect(await cli("google", "check", "salvor")).toBe(1);
    expect(out.join("\n") + err.join("\n")).toContain("search_threads");
    expect(await cli("google", "check", "salvor", "--accept")).toBe(0);
    const afterDb = openDb(dbPath(loadConfig()));
    const after = new EmailAccountStore(afterDb).get("salvor")!;
    afterDb.close();
    expect(after.status).toBe("ok");
  });
});

describe("warden email recent, label and unlabel", () => {
  it("recent lists correspondents without subjects or text", async () => {
    expect(await cli("email", "recent", "--days", "30")).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("marta@lawfirm.example");
    for (const t of [...FIXTURE_TEXTS, ...FIXTURE_SUBJECTS]) expect(text).not.toContain(t);
  });

  it("labels correspondents and domains", async () => {
    expect(await cli("email", "label", "marta@lawfirm.example", "legal")).toBe(0);
    expect(await cli("email", "label", "@lawfirm.example", "legal")).toBe(0);
    expect(await cli("email", "unlabel", "marta@lawfirm.example", "legal")).toBe(0);
  });
});
