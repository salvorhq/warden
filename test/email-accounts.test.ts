import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { EmailAccountStore, SESSION_MS } from "../src/messages/email/accounts.js";
import { tempDb } from "./helpers.js";

describe("EmailAccountStore", () => {
  it("adds, lists and changes accounts", () => {
    const store = new EmailAccountStore(tempDb());
    store.add("salvor", "Alex@Salvor.example", "mcp");
    store.add("personal", "alex@gmail.example", "api");
    expect(store.list().map((a) => a.id)).toEqual(["personal", "salvor"]);
    expect(store.get("salvor")).toMatchObject({ address: "alex@salvor.example", path: "mcp", status: "ok" });
    store.setPath("salvor", "api");
    store.setStatus("salvor", "needs_reconnect", "invalid_grant");
    expect(store.get("salvor")).toMatchObject({ path: "api", status: "needs_reconnect", status_detail: "invalid_grant" });
    expect(store.addresses().sort()).toEqual(["alex@gmail.example", "alex@salvor.example"]);
    expect(() => store.add("Bad_ID", "x@y.example", "mcp")).toThrow();
    expect(() => store.add("other", "alex@salvor.example", "mcp")).toThrow();
  });

  it("sign-in sessions accept one callback within 10 minutes", () => {
    let now = Date.parse("2026-10-14T10:00:00Z");
    const store = new EmailAccountStore(tempDb(), () => now);
    store.createSession({ state: "s1", account_id: "salvor", address: "alex@salvor.example", path: "mcp", redirect_uri: "https://h/cb", code_verifier: "v" });
    expect(store.completeSession("nope", { code: "c" })).toBe("unknown");
    expect(store.completeSession("s1", { code: "c1" })).toBe("ok");
    expect(store.completeSession("s1", { code: "c2" })).toBe("used");
    expect(store.session("s1")?.code).toBe("c1");
    store.createSession({ state: "s2", account_id: "salvor", address: "alex@salvor.example", path: "mcp", redirect_uri: "https://h/cb", code_verifier: "v" });
    now += SESSION_MS + 1;
    expect(store.completeSession("s2", { code: "c" })).toBe("expired");
  });

  it("keeps a schema block across path changes until explicit acceptance", () => {
    const store = new EmailAccountStore(tempDb());
    store.add("salvor", "alex@salvor.example", "mcp");
    store.setFingerprint("salvor", "old");
    store.blockFingerprint("salvor", "changed input");
    expect(store.get("salvor")).toMatchObject({ tool_blocked: 1, tool_fingerprint: "old", status: "unavailable" });
    store.setPath("salvor", "api");
    expect(store.get("salvor")).toMatchObject({ status: "unavailable", status_detail: "check_required" });
    store.setStatus("salvor", "ok");
    store.setPath("salvor", "mcp");
    expect(store.get("salvor")).toMatchObject({ tool_blocked: 1, tool_fingerprint: "old", status: "unavailable" });
    store.acceptFingerprint("salvor", "new");
    expect(store.get("salvor")).toMatchObject({ tool_blocked: 0, tool_fingerprint: "new", status: "unavailable" });
  });

  it("rejects expired consumption and clears all sign-in secrets on use", () => {
    let now = Date.parse("2026-10-14T10:00:00Z");
    const store = new EmailAccountStore(tempDb(), () => now);
    const input = { account_id: "salvor", address: "alex@salvor.example", path: "mcp" as const, redirect_uri: "https://h/cb", code_verifier: "secret" };
    store.createSession({ ...input, state: "used" });
    store.completeSession("used", { code: "secret-code" });
    store.consumeSession("used");
    expect(store.session("used")).toMatchObject({ used: 1, code_verifier: "", code: null });
    expect(() => store.consumeSession("used")).toThrow(/used/);
    store.createSession({ ...input, state: "expired" });
    now += SESSION_MS;
    expect(store.completeSession("expired", { code: "c" })).toBe("expired");
    expect(() => store.consumeSession("expired")).toThrow(/expired/);
  });

  it("migrates the persistent schema block and retains it after reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-email-migrate-"));
    const path = join(dir, "warden.db");
    const old = new Database(path);
    old.exec(`CREATE TABLE email_accounts (id TEXT PRIMARY KEY, address TEXT NOT NULL UNIQUE, path TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ok', status_detail TEXT, tool_fingerprint TEXT, created_at TEXT NOT NULL, checked_at TEXT);
      INSERT INTO email_accounts (id,address,path,created_at) VALUES ('salvor','alex@salvor.example','mcp','2026-10-14');`);
    old.close();
    let db = openDb(path);
    try {
      expect(new EmailAccountStore(db).get("salvor")?.tool_blocked).toBe(0);
      new EmailAccountStore(db).blockFingerprint("salvor");
      db.close();
      db = openDb(path);
      expect(new EmailAccountStore(db).get("salvor")?.tool_blocked).toBe(1);
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
