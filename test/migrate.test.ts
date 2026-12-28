import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentStore } from "../src/agents.js";
import { SqliteAuditLog } from "../src/audit.js";
import { openDb } from "../src/db.js";
import { migrateHome } from "../src/migrate.js";
import { trustEntry } from "../src/upstream/trust.js";
import { parseConfig } from "../src/config.js";
import { trustOf } from "../src/upstream/trust.js";

function oldInstall() {
  const home = mkdtempSync(join(tmpdir(), "warden-migrate-old-"));
  writeFileSync(join(home, "config.yaml"), `bind: ["127.0.0.1"]\nport: 7410\nsubject: { name: Alex Example, aliases: [] }\nwhatsapp: { socket_path: ${home}/run/whatsapp.sock }\n`, { mode: 0o600 });
  for (const dir of ["tokens", "granola", "logs", "run"]) mkdirSync(join(home, dir), { mode: 0o700 });
  writeFileSync(join(home, "granola", "credentials.enc"), "fictional", { mode: 0o600 });
  writeFileSync(join(home, "logs", "server.log"), "old log\n", { mode: 0o600 });
  const db = openDb(join(home, "warden.db"));
  const { token } = new AgentStore(db).add("example-agent");
  writeFileSync(join(home, "tokens", "example-agent"), token + "\n", { mode: 0o600 });
  const audit = new SqliteAuditLog(db);
  for (let i = 0; i < 3; i++) {
    audit.append({ ts: new Date(2026, 0, 1 + i).toISOString(), agent: "example-agent", tool: "ask", question: "q", purpose: "p", task_id: null,
      jev: null, items: [], approval_path: "none", weak: false, status: "ok", request_id: null } as never);
  }
  db.close();
  return { home, token };
}

describe("migrateHome", () => {
  it("copies tokens, credentials and the audit log with an intact chain", async () => {
    const { home: from, token } = oldInstall();
    const to = mkdtempSync(join(tmpdir(), "warden-migrate-new-"));
    writeFileSync(join(to, "config.yaml"), "fresh\n", { mode: 0o600 });
    const result = await migrateHome(from, to, new Date("2026-12-15T20:00:00Z"));
    expect(result.chainOk).toBe(true);
    expect(result.auditEntries).toBe(3);
    expect(result.agents).toBe(1);
    expect(result.moved).toMatch(/pre-migrate-2026-12-15T20-00-00/);
    expect(readFileSync(join(result.moved!, "config.yaml"), "utf8")).toBe("fresh\n");
    expect(readFileSync(join(to, "tokens", "example-agent"), "utf8").trim()).toBe(token);
    expect(readFileSync(join(to, "granola", "credentials.enc"), "utf8")).toBe("fictional");
    expect(statSync(join(to, "granola", "credentials.enc")).mode & 0o777).toBe(0o600);
    expect(statSync(join(to, "tokens")).mode & 0o777).toBe(0o700);
    expect(statSync(join(to, "warden.db")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(to, "logs", "server.log"))).toBe(false);
    expect(readFileSync(join(to, "config.yaml"), "utf8")).toContain(`${to}/run/whatsapp.sock`);
    const db = openDb(join(to, "warden.db"));
    expect(new AgentStore(db).verify(token)?.id).toBe("example-agent");
    db.close();
    // the old folder is only read.
    expect(readFileSync(join(from, "config.yaml"), "utf8")).toContain(`${from}/run/whatsapp.sock`);
  });

  it("keeps auto-accept for connectors that auto-accepted in the old install", async () => {
    const { home: from } = oldInstall();
    const db = openDb(join(from, "warden.db"));
    const audit = new SqliteAuditLog(db);
    audit.append(trustEntry({ upstream: "granola", trusted: true, by: "config" }, "2026-01-05T00:00:00.000Z"));
    audit.append(trustEntry({ upstream: "notion", trusted: true, by: "config" }, "2026-01-05T00:00:00.000Z"));
    audit.append(trustEntry({ upstream: "notion", trusted: false, by: "cli" }, "2026-01-06T00:00:00.000Z"));
    db.close();
    const to = mkdtempSync(join(tmpdir(), "warden-migrate-new-"));
    const result = await migrateHome(from, to);
    expect(result.keptAutoAccept).toEqual(["granola"]);
    expect(result.chainOk).toBe(true);
    const trust = trustOf(parseConfig(readFileSync(join(to, "config.yaml"), "utf8")));
    expect(trust).toEqual({ granola: true, notion: false, gmail: false, superlist: false });
  });

  it("refuses a folder without a database, the same folder, and nested folders", async () => {
    const empty = mkdtempSync(join(tmpdir(), "warden-migrate-empty-"));
    const to = mkdtempSync(join(tmpdir(), "warden-migrate-new-"));
    await expect(migrateHome(empty, to)).rejects.toThrow(/no config.yaml and warden.db/);
    const { home } = oldInstall();
    await expect(migrateHome(home, home)).rejects.toThrow(/separate folders/);
    await expect(migrateHome(home, join(home, "inner"))).rejects.toThrow(/separate folders/);
  });

  it("keeps the old file modes on a copy into an empty folder", async () => {
    const { home: from } = oldInstall();
    chmodSync(join(from, "config.yaml"), 0o600);
    const to = join(mkdtempSync(join(tmpdir(), "warden-migrate-parent-")), "warden");
    const result = await migrateHome(from, to);
    expect(result.moved).toBeNull();
    expect(statSync(to).mode & 0o777).toBe(0o700);
    expect(statSync(join(to, "config.yaml")).mode & 0o777).toBe(0o600);
  });
});


describe("migrateHome and the old callback", () => {
  it("drops the old default callback on port 8443 and keeps other email settings", async () => {
    const { home: from } = oldInstall();
    writeFileSync(join(from, "config.yaml"), readFileSync(join(from, "config.yaml"), "utf8")
      + "email:\n  callback_url: https://mac.example.ts.net:8443/oauth/google/callback\n  paste_port: 7412\n", { mode: 0o600 });
    const to = join(mkdtempSync(join(tmpdir(), "warden-migrate-new-")), "home");
    const result = await migrateHome(from, to, new Date("2026-12-16T00:00:00Z"));
    expect(result.droppedCallback).toBe("https://mac.example.ts.net:8443/oauth/google/callback");
    const config = parseConfig(readFileSync(join(to, "config.yaml"), "utf8"));
    expect(config.email.callback_url).toBeUndefined();
    expect(config.email.paste_port).toBe(7412);
    // the old folder keeps its file as it was.
    expect(readFileSync(join(from, "config.yaml"), "utf8")).toContain(":8443/");
  });

  it("keeps a callback on the new port", async () => {
    const { home: from } = oldInstall();
    writeFileSync(join(from, "config.yaml"), readFileSync(join(from, "config.yaml"), "utf8")
      + "email:\n  callback_url: https://mac.example.ts.net:7444/oauth/google/callback\n", { mode: 0o600 });
    const to = join(mkdtempSync(join(tmpdir(), "warden-migrate-new-")), "home");
    const result = await migrateHome(from, to, new Date("2026-12-16T00:00:00Z"));
    expect(result.droppedCallback).toBeNull();
    expect(parseConfig(readFileSync(join(to, "config.yaml"), "utf8")).email.callback_url).toBe("https://mac.example.ts.net:7444/oauth/google/callback");
  });
});
