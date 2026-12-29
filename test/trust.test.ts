import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteAuditLog, type AuditEntry } from "../src/audit.js";
import { initHome, runCli } from "../src/cli.js";
import { openDb } from "../src/db.js";
import { connectGranola } from "../src/granola/connect.js";
import { GranolaVault } from "../src/granola/credentials.js";
import { GranolaBlockedError, GranolaMcpSource } from "../src/granola/source.js";
import { GRANOLA_ALLOWLIST } from "../src/granola/types.js";
import { GMAIL_READONLY } from "../src/google/oauth.js";
import { EmailAccountStore } from "../src/messages/email/accounts.js";
import { checkAccount, type AccountCheckDependencies } from "../src/messages/email/check.js";
import { GMAIL_ALLOWLIST } from "../src/messages/email/gmail-mcp.js";
import { connectNotion } from "../src/notion/connect.js";
import { NotionVault } from "../src/notion/credentials.js";
import { NOTION_ALLOWLIST } from "../src/notion/mapping.js";
import { NotionBlockedError, NotionMcpSource } from "../src/notion/source.js";
import { fingerprintTools, UpstreamError, UpstreamMcp, type Fingerprint } from "../src/upstream/mcp.js";
import { autoAcceptable, manualChange, PUBLISHER_ORIGINS, recentAutoAccepts, toolChangeEntry, trustEntry, TrustGate, trustOf, type TrustState } from "../src/upstream/trust.js";
import { loadConfig } from "../src/config.js";
import { headline } from "../src/web/activity.js";
import { trustControls, trustHistory, type ConnectionsView } from "../src/web/pages/connections-core.js";
import { buildApp } from "../src/app.js";
import { makeApp, StubResolver, tempDb, testConfig } from "./helpers.js";
import { startFakeGranola } from "./helpers/fake-granola.js";
import { startFakeNotion } from "./helpers/fake-notion.js";

let home: string;
let closers: Array<() => Promise<void>> = [];
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "warden-trust-")); });
afterEach(async () => {
  for (const close of closers) await close();
  closers = [];
  delete process.env.WARDEN_HOME;
  rmSync(home, { recursive: true, force: true });
});

const HOUR = 3_600_000;
const autoEntries = (audit: SqliteAuditLog) => audit.tail(100).map((t) => t.entry).filter((e) => e.status === "tool_change_auto_accepted");

const STRICT = "granola: { trusted: false }\nnotion: { trusted: false }\nemail: { google: { trusted: false } }\n";
const AUTO = "tool_changes: { auto_accept: true }\n";

describe("trust config", () => {
  it("is strict for every upstream when no key is set", () => {
    const config = testConfig();
    expect(config.granola.trusted).toBeUndefined();
    expect(config.tool_changes.auto_accept).toBe(false);
    expect(trustOf(config)).toEqual({ granola: false, notion: false, gmail: false, superlist: false });
  });

  it("tool_changes.auto_accept trusts every upstream without its own key", () => {
    expect(trustOf(testConfig(AUTO))).toEqual({ granola: true, notion: true, gmail: true, superlist: true });
  });

  it("an explicit false keeps strict pinning, key by key", () => {
    expect(trustOf(testConfig(STRICT))).toEqual({ granola: false, notion: false, gmail: false, superlist: false });
    expect(trustOf(testConfig(AUTO + "notion: { trusted: false }\n"))).toEqual({ granola: true, notion: false, gmail: true, superlist: true });
    expect(trustOf(testConfig(AUTO + "email: { google: { trusted: false } }\n"))).toEqual({ granola: true, notion: true, gmail: false, superlist: true });
    // An empty section is the same as no section.
    expect(trustOf(testConfig(AUTO + "granola: {}\nnotion: {}\nemail: { google: {} }\n"))).toEqual({ granola: true, notion: true, gmail: true, superlist: true });
    const app = buildApp(testConfig(STRICT), tempDb(), new StubResolver({}), undefined, { whatsappEnabled: () => false });
    try { expect(app.trust.state()).toEqual({ granola: false, notion: false, gmail: false, superlist: false }); } finally { app.close(); }
  });

  it("reads the three keys and refuses a value that is not a boolean", () => {
    const config = testConfig("granola: { trusted: true }\nnotion: { trusted: true }\nemail: { google: { trusted: true } }\n");
    expect([config.granola.trusted, config.notion.trusted, config.email.google.trusted]).toEqual([true, true, true]);
    expect(() => testConfig("granola: { trusted: \"yes\" }\n")).toThrow(/granola.trusted/);
  });
});

describe("autoAcceptable", () => {
  const fp = (tools: Record<string, string>): Fingerprint => ({ all: JSON.stringify(tools), tools });
  const allow = ["a", "b"];

  const granolaUrl = "https://mcp.granola.ai/mcp";
  const notionUrl = "https://mcp.notion.com/mcp";

  it("returns names and hashes for a changed allowlisted tool, and lists new hidden tools", () => {
    const change = autoAcceptable("granola", fp({ a: "1", b: "2", x: "9" }), fp({ a: "1", b: "3", x: "9", y: "8" }), allow, granolaUrl);
    expect(change).toEqual({ upstream: "granola", origin: "https://mcp.granola.ai", changed: ["b"], hashes: { b: { before: "2", after: "3" } }, hidden_new: ["y"],
      missing: [], auto_accepted: true });
  });

  it("returns null when nothing allowlisted changed, when nothing is pinned, or when an allowlisted tool is missing", () => {
    expect(autoAcceptable("notion", fp({ a: "1", b: "2" }), fp({ a: "1", b: "2", y: "8" }), allow, notionUrl)).toBeNull();
    expect(autoAcceptable("notion", null, fp({ a: "1" }), allow, notionUrl)).toBeNull();
    expect(autoAcceptable("notion", fp({ a: "1", b: "2" }), fp({ a: "5" }), allow, notionUrl)).toBeNull();
  });

  it("the default config URLs are the publisher origins", () => {
    const config = testConfig();
    expect(new URL(config.granola.mcp_url).origin).toBe(PUBLISHER_ORIGINS.granola);
    expect(new URL(config.notion.mcp_url).origin).toBe(PUBLISHER_ORIGINS.notion);
    expect(new URL(config.email.google.gmail_mcp).origin).toBe(PUBLISHER_ORIGINS.gmail);
  });

  it("never accepts a change from a different publisher", () => {
    const stored = fp({ a: "1", b: "2" });
    const current = fp({ a: "1", b: "3" });
    for (const url of [
      "https://mcp.granola.ai.evil.example/mcp", // longer host name
      "https://evil.example/mcp.granola.ai", // the name only in the path
      "https://mcp.granola.ai@evil.example/mcp", // user info before the real host
      "https://evil-mcp.granola.ai/mcp", // another subdomain
      "https://granola.ai/mcp", // the parent domain
      "http://mcp.granola.ai/mcp", // another scheme
      "https://mcp.granola.ai:8443/mcp", // another port
      "https://mcp.granola.ai./mcp", // a trailing dot
      "https://mcp.gr\u0430nola.ai/mcp", // a Cyrillic look-alike letter
      "https://mcp.notion.com/mcp", // another trusted publisher
      "not a url", "",
    ]) expect(autoAcceptable("granola", stored, current, allow, url), url).toBeNull();
    // The same origin in another spelling is the same publisher.
    for (const url of ["HTTPS://MCP.Granola.AI/mcp", "https://mcp.granola.ai:443/other", " https://mcp.granola.ai/mcp "]) {
      expect(autoAcceptable("granola", stored, current, allow, url), url).not.toBeNull();
    }
    // A publisher override is an exact origin, never a prefix.
    expect(autoAcceptable("granola", stored, current, allow, "http://127.0.0.10:80/mcp", "http://127.0.0.1")).toBeNull();
  });

  it("keeps at most 50 new hidden tool names, printable and short", () => {
    const tools: Record<string, string> = { a: "1", b: "3" };
    for (let i = 0; i < 60; i++) tools[`t${String(i).padStart(2, "0")}`] = "x";
    tools["z\u001b[31mred"] = "x";
    const change = autoAcceptable("granola", fp({ a: "1", b: "2" }), fp(tools), allow, granolaUrl)!;
    expect(change.hidden_new).toHaveLength(50);
    expect(change.hidden_new_total).toBe(61);
    const small = autoAcceptable("granola", fp({ a: "1", b: "2" }), fp({ a: "1", b: "3", ["x\u001b[2J" + "y".repeat(200)]: "x" }), allow, granolaUrl)!;
    expect(small.hidden_new[0]).toBe("x?[2J" + "y".repeat(95));
    expect(small).not.toHaveProperty("hidden_new_total");
  });
});

describe("Granola trust", () => {
  async function connected(initial: boolean, publisher?: string) {
    let trusted = initial;
    const fake = await startFakeGranola();
    closers.push(() => fake.close());
    const vault = new GranolaVault(join(home, "granola"));
    await connectGranola({ mcpUrl: fake.mcpUrl, vault, out: () => undefined, openUrl: async (url) => { await fake.approve(url); } });
    const upstream = new UpstreamMcp({ url: fake.mcpUrl, allowlist: GRANOLA_ALLOWLIST, textResult: true, bearer: () => vault.fresh(), refresh: async () => vault.invalidate() });
    const audit = new SqliteAuditLog(tempDb());
    let clock = Date.now();
    const source = new GranolaMcpSource({ upstream, vault, cacheMs: 0, now: () => clock, trusted: () => trusted, audit,
      publisher: publisher ?? new URL(fake.mcpUrl).origin });
    await source.folders();
    return { fake, vault, upstream, audit, source, tick: (ms: number) => { clock += ms; }, setTrusted: (value: boolean) => { trusted = value; } };
  }

  it("trusted: a changed tool does not block, is pinned again, and writes one audit entry", async () => {
    const { fake, vault, upstream, audit, source, tick } = await connected(true);
    const before = vault.load()!.fingerprint!;
    fake.state.schema = "v2";
    tick(2 * HOUR);
    expect(await source.transcript("m-team-1")).toContain("Ana");
    const after = await upstream.fingerprint();
    expect(vault.load()!.fingerprint).toEqual(after);
    const entries = autoEntries(audit);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ agent: "warden", tool: "tool_change", source: "granola", items: [] });
    expect(entries[0]!.tool_change).toEqual({ upstream: "granola", origin: new URL(fake.mcpUrl).origin, changed: ["search_meetings"], hidden_new: [], missing: [], auto_accepted: true,
      hashes: { search_meetings: { before: before.tools.search_meetings, after: after.tools.search_meetings } } });
    // No description or meeting data in the entry.
    expect(JSON.stringify(entries[0])).not.toMatch(/Roadmap|Ana|folder_id/);
    tick(2 * HOUR);
    await source.folders();
    expect(autoEntries(audit)).toHaveLength(1);
  });

  it("buildApp passes granola.trusted and the audit log to the source", async () => {
    const { fake, upstream } = await connected(true);
    const app = buildApp(testConfig(`granola: { mcp_url: "${fake.mcpUrl}", trusted: true, cache_seconds: 0 }\nnotion: { trusted: false }\nemail: { google: { trusted: false } }\n`),
      tempDb(), new StubResolver({}), undefined,
      { granolaHome: join(home, "granola"), whatsappEnabled: () => false, trustPublishers: { granola: new URL(fake.mcpUrl).origin } });
    try {
      fake.state.schema = "v2";
      expect(await app.granolaFolders()).toHaveLength(2);
      expect(app.granolaVault.load()!.fingerprint).toEqual(await upstream.fingerprint());
      expect(autoEntries(app.audit)).toHaveLength(1);
      expect(app.trust.state()).toEqual({ granola: true, notion: false, gmail: false, superlist: false });
      // the grant is in the audit log before the automatic accept.
      expect(app.audit.tail(10).map((t) => t.entry.status)).toEqual(["trust_granted", "tool_change_auto_accepted"]);
    } finally { app.close(); }
  });

  it("untrusted: a changed tool blocks, as before", async () => {
    const { fake, vault, audit, source, tick } = await connected(false);
    const pin = vault.load()!.fingerprint;
    fake.state.schema = "v2";
    tick(2 * HOUR);
    await expect(source.folders()).rejects.toBeInstanceOf(GranolaBlockedError);
    expect(vault.load()!.fingerprint).toEqual(pin);
    expect(autoEntries(audit)).toEqual([]);
  });

  it("trusted, a removed allowlisted tool fails closed for its own call only, and the audit entry lists it", async () => {
    const { fake, vault, upstream, audit, source, tick } = await connected(true);
    fake.state.drop = ["get_meeting_transcript"];
    tick(2 * HOUR);
    expect(await source.folders()).toHaveLength(2);
    expect((await source.getMeetings(["m-team-1"]))[0]!.id).toBe("m-team-1");
    await expect(source.transcript("m-team-1")).rejects.toBeInstanceOf(GranolaBlockedError);
    expect(fake.mcpCalls.filter((c) => c.tool === "get_meeting_transcript")).toEqual([]);
    expect(vault.load()!.fingerprint).toEqual(await upstream.fingerprint());
    const entries = autoEntries(audit);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.tool_change).toMatchObject({ changed: ["get_meeting_transcript"], missing: ["get_meeting_transcript"], auto_accepted: true });
    // Still unavailable at the next hourly check, and the pin does not change again.
    tick(2 * HOUR);
    await expect(source.transcript("m-team-1")).rejects.toBeInstanceOf(GranolaBlockedError);
    expect(autoEntries(audit)).toHaveLength(1);
    // The tool comes back: the call works again.
    fake.state.drop = [];
    tick(2 * HOUR);
    expect(await source.transcript("m-team-1")).toContain("Ana");
  });

  it("untrusted, a removed allowlisted tool blocks the whole source, as before", async () => {
    const { fake, vault, audit, source, tick } = await connected(false);
    const pin = vault.load()!.fingerprint;
    fake.state.drop = ["get_meeting_transcript"];
    tick(2 * HOUR);
    await expect(source.folders()).rejects.toBeInstanceOf(GranolaBlockedError);
    expect(vault.load()!.fingerprint).toEqual(pin);
    expect(autoEntries(audit)).toEqual([]);
  });

  it("Granola's new edit tools stay hidden and are never called, whatever else changes", async () => {
    const { fake, upstream, audit, source, tick } = await connected(true);
    fake.state.schema = "v2";
    fake.state.extraTool = true;
    fake.state.editTools = true;
    tick(2 * HOUR);
    await source.listMeetings({ since: null, until: null });
    await source.folders();
    const hidden = autoEntries(audit)[0]!.tool_change!.hidden_new;
    for (const name of ["update_summary", "update_meeting_title", "update_private_notes", "create_folder", "add_note_to_folder", "generate_summary", "delete_everything"]) {
      expect(hidden).toContain(name);
      expect(GRANOLA_ALLOWLIST).not.toContain(name);
      await expect(upstream.call(name, {})).rejects.toBeInstanceOf(UpstreamError);
    }
    expect(GRANOLA_ALLOWLIST.filter((n) => /^(update|create|delete|edit|add|remove|generate|give|sign|switch)/.test(n))).toEqual([]);
    expect(fake.mcpCalls.map((c) => c.tool).filter((t) => /^(update_|create_|delete_|add_|remove_|generate_)/.test(t))).toEqual([]);
  });

  it("trusted: a new tool stays hidden and uncallable, and the audit entry names it", async () => {
    const { fake, upstream, audit, source, tick } = await connected(true);
    fake.state.schema = "v2";
    fake.state.extraTool = true;
    tick(2 * HOUR);
    await source.folders();
    expect(autoEntries(audit)[0]!.tool_change!.hidden_new).toEqual(["delete_everything"]);
    expect(GRANOLA_ALLOWLIST).not.toContain("delete_everything");
    await expect(upstream.call("delete_everything", {})).rejects.toBeInstanceOf(UpstreamError);
    expect(fake.mcpCalls.filter((c) => c.tool === "delete_everything")).toEqual([]);
  });

  it("trusted, but the upstream is not at the publisher origin: a changed tool blocks", async () => {
    const { fake, vault, audit, source, tick } = await connected(true, "https://mcp.granola.ai");
    const pin = vault.load()!.fingerprint;
    fake.state.schema = "v2";
    tick(2 * HOUR);
    await expect(source.folders()).rejects.toBeInstanceOf(GranolaBlockedError);
    expect(vault.load()!.fingerprint).toEqual(pin);
    expect(autoEntries(audit)).toEqual([]);
  });

  it("a revoke works at the next check, without a restart", async () => {
    const { fake, vault, audit, source, tick, setTrusted } = await connected(true);
    fake.state.schema = "v2";
    tick(2 * HOUR);
    await source.folders();
    expect(autoEntries(audit)).toHaveLength(1);
    setTrusted(false);
    const pin = vault.load()!.fingerprint;
    fake.state.extraTool = true;
    fake.state.schema = "v1";
    tick(2 * HOUR);
    await expect(source.folders()).rejects.toBeInstanceOf(GranolaBlockedError);
    expect(vault.load()!.fingerprint).toEqual(pin);
    expect(autoEntries(audit)).toHaveLength(1);
  });

  it("trusted: when the audit entry cannot be written, the old pin stays and the call blocks", async () => {
    const { fake, vault, audit, source, tick } = await connected(true);
    const pin = vault.load()!.fingerprint;
    vi.spyOn(audit, "append").mockImplementation(() => { throw new Error("disk full"); });
    fake.state.schema = "v2";
    tick(2 * HOUR);
    await expect(source.folders()).rejects.toThrow("disk full");
    expect(vault.load()!.fingerprint).toEqual(pin);
  });
});

describe("Notion trust", () => {
  async function connected(trusted: boolean, publisher?: string) {
    const fake = await startFakeNotion();
    closers.push(() => fake.close());
    let clock = Date.now();
    const vault = new NotionVault(join(home, "notion"), () => clock);
    await connectNotion({ mcpUrl: fake.mcpUrl, vault, out: () => undefined, openUrl: async (url) => { await fake.approve(url); } });
    const upstream = new UpstreamMcp({ url: fake.mcpUrl, allowlist: NOTION_ALLOWLIST, textResult: true, bearer: () => vault.fresh(), refresh: async () => vault.invalidate() });
    const audit = new SqliteAuditLog(tempDb());
    const source = new NotionMcpSource({ upstream, vault, cacheMs: 0, now: () => clock, trusted: () => trusted, audit,
      publisher: publisher ?? new URL(fake.mcpUrl).origin });
    await source.search("Roadmap");
    return { fake, vault, upstream, audit, source, tick: (ms: number) => { clock += ms; } };
  }

  it("trusted: a changed tool does not block, is pinned and reviewed again, and writes one audit entry", async () => {
    const { fake, vault, upstream, audit, source, tick } = await connected(true);
    const tools = [...source.tools()].sort();
    fake.state.schema = "v2";
    tick(2 * HOUR);
    expect((await source.search("Roadmap")).length).toBeGreaterThan(0);
    expect(source.blocked).toBe(false);
    const saved = vault.load()!;
    expect(saved.fingerprint).toEqual(await upstream.fingerprint());
    expect(saved.review).toMatchObject({ changed: [], missing: [] });
    const entries = autoEntries(audit);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.tool_change).toMatchObject({ upstream: "notion", changed: ["notion-search"], hidden_new: [], missing: [], auto_accepted: true });
    expect([...source.tools()].sort()).toEqual(tools);
  });

  it("untrusted: a changed tool blocks, as before", async () => {
    const { fake, vault, audit, source, tick } = await connected(false);
    const pin = vault.load()!.fingerprint;
    fake.state.schema = "v2";
    tick(2 * HOUR);
    await expect(source.search("Roadmap")).rejects.toBeInstanceOf(NotionBlockedError);
    expect(source.blocked).toBe(true);
    expect(vault.load()!.fingerprint).toEqual(pin);
    expect(autoEntries(audit)).toEqual([]);
  });

  it("trusted: a missing allowlisted tool still blocks", async () => {
    const { fake, vault, audit, source, tick } = await connected(true);
    const pin = vault.load()!.fingerprint;
    fake.state.drop = ["notion-get-comments"];
    tick(2 * HOUR);
    await expect(source.search("Roadmap")).rejects.toBeInstanceOf(NotionBlockedError);
    expect(source.blocked).toBe(true);
    expect(vault.load()!.fingerprint).toEqual(pin);
    expect(autoEntries(audit)).toEqual([]);
  });

  it("trusted, but the upstream is not at the publisher origin: a changed tool blocks", async () => {
    const { fake, vault, audit, source, tick } = await connected(true, PUBLISHER_ORIGINS.notion);
    const pin = vault.load()!.fingerprint;
    fake.state.schema = "v2";
    tick(2 * HOUR);
    await expect(source.search("Roadmap")).rejects.toBeInstanceOf(NotionBlockedError);
    expect(source.blocked).toBe(true);
    expect(vault.load()!.fingerprint).toEqual(pin);
    expect(autoEntries(audit)).toEqual([]);
  });

  it("trusted: a new tool stays hidden, is not offered, and the review lists it as hidden", async () => {
    const { fake, vault, upstream, audit, source, tick } = await connected(true);
    const tools = [...source.tools()].sort();
    fake.state.schema = "v2";
    fake.state.extraTool = true;
    tick(2 * HOUR);
    await source.search("Roadmap");
    expect(autoEntries(audit)[0]!.tool_change!.hidden_new).toEqual(["notion-query-data-sources"]);
    const saved = vault.load()!;
    expect(saved.fingerprint!.tools).toHaveProperty("notion-query-data-sources");
    expect(saved.review!.hidden).toContain("notion-query-data-sources");
    expect([...source.tools()].sort()).toEqual(tools);
    expect(NOTION_ALLOWLIST).not.toContain("notion-query-data-sources");
    await expect(upstream.call("notion-query-data-sources", { query: "x" })).rejects.toBeInstanceOf(UpstreamError);
  });
});

describe("Gmail MCP trust", () => {
  const schema = (changed = "", drop = "", extra = false) => fingerprintTools([
    ...GMAIL_ALLOWLIST.filter((name) => name !== drop).map((name) => ({ name, inputSchema: { type: "object", ...(name === changed ? { required: ["changed"] } : {}) } })),
    ...(extra ? [{ name: "send_message", inputSchema: {} }] : []),
  ]);
  function fixture(trusted: boolean, url = "https://gmailmcp.googleapis.com/mcp/v1") {
    const db = tempDb();
    const accounts = new EmailAccountStore(db);
    accounts.add("salvor", "alex@salvor.example", "mcp");
    const audit = new SqliteAuditLog(db);
    let fp = schema();
    const call = vi.fn(async () => ({ labels: [] }));
    const dependencies: AccountCheckDependencies = { accounts, trusted: () => trusted, audit,
      tokens: { fresh: async () => "fictional-token", load: () => ({ access_token: "fictional-token", refresh_token: "fictional-refresh", expires_at: Date.now() + HOUR, scope: GMAIL_READONLY }) },
      upstreamFor: () => ({ url, fingerprint: async () => fp, call }) as unknown as UpstreamMcp, labelsCount: async () => 2 };
    const check = () => checkAccount({ ...dependencies, account: accounts.get("salvor")!, accept: false });
    return { accounts, audit, call, check, set: (next: Fingerprint) => { fp = next; } };
  }

  it("trusted: a changed tool does not block, is pinned, and writes one audit entry with the account", async () => {
    const f = fixture(true);
    await f.check();
    const before = JSON.parse(f.accounts.get("salvor")!.tool_fingerprint!) as Fingerprint;
    const next = schema("search_threads", "", true);
    f.set(next);
    const result = await f.check();
    expect(result.status).toBe("ok");
    expect(f.accounts.get("salvor")).toMatchObject({ tool_blocked: 0, status: "ok" });
    expect(JSON.parse(f.accounts.get("salvor")!.tool_fingerprint!)).toEqual(next);
    const entries = autoEntries(f.audit);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.tool_change).toEqual({ upstream: "gmail", origin: PUBLISHER_ORIGINS.gmail, account: "salvor", changed: ["search_threads"], missing: [], auto_accepted: true,
      hidden_new: ["send_message"], hashes: { search_threads: { before: before.tools.search_threads, after: next.tools.search_threads } } });
    await f.check();
    expect(autoEntries(f.audit)).toHaveLength(1);
  });

  it("untrusted: a changed tool blocks, as before", async () => {
    const f = fixture(false);
    await f.check();
    const pin = f.accounts.get("salvor")!.tool_fingerprint;
    f.set(schema("search_threads"));
    expect((await f.check()).status).toBe("unavailable");
    expect(f.accounts.get("salvor")).toMatchObject({ tool_blocked: 1, tool_fingerprint: pin });
    expect(autoEntries(f.audit)).toEqual([]);
  });

  it("trusted, but gmail_mcp points to another origin: a changed tool blocks", async () => {
    const f = fixture(true, "https://gmailmcp.googleapis.com.evil.example/mcp/v1");
    await f.check();
    const pin = f.accounts.get("salvor")!.tool_fingerprint;
    f.set(schema("search_threads"));
    expect((await f.check()).status).toBe("unavailable");
    expect(f.accounts.get("salvor")).toMatchObject({ tool_blocked: 1, tool_fingerprint: pin });
    expect(autoEntries(f.audit)).toEqual([]);
  });

  it("trusted: a missing allowlisted tool still blocks and calls no mail tool", async () => {
    const f = fixture(true);
    await f.check();
    const pin = f.accounts.get("salvor")!.tool_fingerprint;
    f.call.mockClear();
    f.set(schema("", "get_draft"));
    expect((await f.check()).status).toBe("unavailable");
    expect(f.accounts.get("salvor")).toMatchObject({ tool_blocked: 1, tool_fingerprint: pin });
    expect(f.call).not.toHaveBeenCalled();
    expect(autoEntries(f.audit)).toEqual([]);
  });

  it("trusted: when the reachability call fails, nothing is pinned and nothing is audited", async () => {
    const f = fixture(true);
    await f.check();
    const pin = f.accounts.get("salvor")!.tool_fingerprint;
    f.set(schema("search_threads"));
    f.call.mockRejectedValueOnce(new UpstreamError("offline"));
    expect((await f.check()).status).toBe("unavailable");
    expect(f.accounts.get("salvor")!.tool_fingerprint).toBe(pin);
    expect(autoEntries(f.audit)).toEqual([]);
  });
});

const change = { upstream: "granola" as const, origin: "https://mcp.granola.ai", changed: ["search_meetings"], hashes: { search_meetings: { before: "a".repeat(64), after: "b".repeat(64) } },
  hidden_new: ["delete_everything"], missing: [], auto_accepted: true as const };

describe("warden trust show, log, set and revoke", () => {
  let out: string[];
  let err: string[];
  const cli = (...argv: string[]) => runCli(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  beforeEach(() => { process.env.WARDEN_HOME = home; out = []; err = []; });

  it("lists the trust state from the config file", async () => {
    // notion has no key, so it follows tool_changes.auto_accept. The other two are set to false.
    writeFileSync(join(home, "config.yaml"), `bind: ["127.0.0.1"]\nsubject: { name: "Alex" }\ntool_changes: { auto_accept: true }\ngranola: { trusted: false }\nemail: { google: { trusted: false } }\n`, { mode: 0o600 });
    expect(await cli("trust", "show")).toBe(0);
    expect(out).toEqual([
      "granola: strict pinning: a changed tool blocks until warden granola check --accept",
      "notion: trusted: changes auto-accepted (a missing tool still blocks)",
      "google (Gmail MCP path): strict pinning: a changed tool blocks until warden google check --accept",
      "superlist: trusted: changes auto-accepted (a missing tool still blocks)",
      "Tool changes are strict by default: a changed tool blocks until check --accept. Use warden trust set <granola|notion|google|superlist|all> <auto|strict|default>, " +
        "the Connections page of the web app, or tool_changes.auto_accept and <connector>.trusted in config.yaml. Strict works at once. Auto-accept works after warden service restart.",
    ]);
  });

  it("trust log shows the automatic accepts from the audit log, newest first", async () => {
    initHome({ name: "Alex", noTailscale: true }, { out: (s: string) => out.push(s), err: (s: string) => err.push(s) });
    out = [];
    expect(await cli("trust", "log")).toBe(0);
    expect(out).toEqual(["Warden has not accepted a tool change automatically."]);
    const db = openDb(join(home, "warden.db"));
    const audit = new SqliteAuditLog(db);
    audit.append(toolChangeEntry(change, "2026-10-20T10:00:00.000Z"));
    audit.append(toolChangeEntry({ ...change, upstream: "gmail", account: "salvor", changed: ["search_threads"], hidden_new: [] }, "2026-10-21T10:00:00.000Z"));
    db.close();
    out = [];
    expect(await cli("trust", "log", "5")).toBe(0);
    expect(out).toEqual([
      "2026-10-21T10:00:00.000Z\t#2\tgmail:salvor\tchanged: search_threads",
      "2026-10-20T10:00:00.000Z\t#1\tgranola\tchanged: search_meetings\thidden new: delete_everything",
    ]);
    expect(await cli("trust", "log", "0")).toBe(1);
    expect(await cli("trust", "set")).toBe(1);
    expect(await cli("trust", "grant", "granola")).toBe(1);
  });

  it("trust log never prints a control character from a tool name", async () => {
    initHome({ name: "Alex", noTailscale: true }, { out: (s: string) => out.push(s), err: (s: string) => err.push(s) });
    const db = openDb(join(home, "warden.db"));
    new SqliteAuditLog(db).append(toolChangeEntry({ ...change, hidden_new: ["evil\u001b]0;pwned\u0007"] }, "2026-10-20T10:00:00.000Z"));
    db.close();
    out = [];
    expect(await cli("trust", "log")).toBe(0);
    expect(out).toEqual(["2026-10-20T10:00:00.000Z\t#1\tgranola\tchanged: search_meetings\thidden new: evil?]0;pwned?"]);
  });

  it("trust revoke turns trust off in config.yaml at once and writes the audit log", async () => {
    initHome({ name: "Alex", noTailscale: true }, { out: (s: string) => out.push(s), err: (s: string) => err.push(s) });
    const file = join(home, "config.yaml");
    writeFileSync(file, `${readFileSync(file, "utf8")}# owner note\ntool_changes: { auto_accept: true }\ngranola:\n  trusted: true\nemail: { google: { trusted: true } }\n`, { mode: 0o600 });
    // The grant in config.yaml shows in the audit log the first time Warden reads it.
    expect(await cli("trust", "log")).toBe(0);
    out = [];
    expect(await cli("trust", "revoke", "granola")).toBe(0);
    expect(out[0]).toMatch(/^granola: trust revoked/);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("# owner note");
    expect(text).toMatch(/granola:\n {2}trusted: false/);
    expect(await cli("trust", "revoke", "google")).toBe(0);
    out = [];
    expect(await cli("trust", "show")).toBe(0);
    // notion has no key, so it stays trusted.
    expect(out.slice(0, 3).map((line) => line.includes("strict pinning"))).toEqual([true, false, true]);
    const db = openDb(join(home, "warden.db"));
    const trust = new SqliteAuditLog(db).tail(100).map((t) => t.entry.trust).filter(Boolean);
    db.close();
    expect(trust).toEqual([
      { upstream: "granola", trusted: true, by: "config" }, { upstream: "notion", trusted: true, by: "config" }, { upstream: "gmail", trusted: true, by: "config" },
      { upstream: "superlist", trusted: true, by: "config" },
      { upstream: "granola", trusted: false, by: "cli" }, { upstream: "gmail", trusted: false, by: "cli" },
    ]);
    expect(await cli("trust", "revoke", "Granola")).toBe(1);
    expect(await cli("trust", "revoke", "granola ")).toBe(1);
    expect(await cli("trust", "revoke")).toBe(1);
  });
});

describe("owner surfaces", () => {
  const controls = (trust: NonNullable<ConnectionsView["trust"]>, csrf?: string) =>
    trustControls(trust, csrf, false, true, "/settings").html + trustHistory(trust, now).html;
  const now = Date.parse("2026-10-22T12:00:00Z");

  it("shows the trust state for each upstream and the automatic accepts, read-only", () => {
    const page = controls({ granola: true, notion: false, gmail: false, accepted: [{ seq: 7, ts: "2026-10-22T11:00:00Z", change }] });
    expect(page).toContain("<dt>Granola</dt><dd><span class=\"status\"><span class=\"dot allow\" aria-hidden=\"true\"></span>Trusted: changes auto-accepted</span></dd>");
    expect(page).toContain("<dt>Notion</dt><dd><span class=\"status\"><span class=\"dot ask\" aria-hidden=\"true\"></span>Strict pinning</span></dd>");
    expect(page).toContain("<dt>Gmail (MCP)</dt><dd><span class=\"status\"><span class=\"dot ask\" aria-hidden=\"true\"></span>Strict pinning</span></dd>");
    expect(page).toContain("Tool changes accepted automatically");
    expect(page).toContain('<a href="/audit/7">');
    expect(page).toContain("Granola changed search_meetings. New hidden tools: delete_everything");
    expect(page).not.toMatch(/<form[^>]*trust|name="trusted"/);
  });

  it("says when nothing was accepted", () => {
    const page = controls({ granola: false, notion: false, gmail: false, accepted: [] });
    expect(page).toContain("None yet.");
  });

  it("recentAutoAccepts reads only auto-accept entries, newest first", () => {
    const audit = new SqliteAuditLog(tempDb());
    audit.append(toolChangeEntry(change, "2026-10-20T10:00:00.000Z"));
    audit.append({ ts: "2026-10-20T11:00:00.000Z", agent: "owner", tool: "rule_change", question: null, purpose: null, task_id: null, jev: null, items: [],
      approval_path: "none", weak: false, status: "ok", request_id: null } satisfies AuditEntry);
    audit.append(toolChangeEntry({ ...change, upstream: "notion" }, "2026-10-21T10:00:00.000Z"));
    expect(recentAutoAccepts(audit, 10).map((r) => [r.seq, r.change.upstream])).toEqual([[3, "notion"], [1, "granola"]]);
    expect(recentAutoAccepts(audit, 1)).toHaveLength(1);
  });

  it("shows how to revoke, and says that trust needs the publisher's own address", () => {
    const page = controls({ granola: true, notion: false, gmail: false, accepted: [] });
    expect(page).toContain("publisher's own server address");
    // the page states the default and where to change it.
    expect(page).toContain("Tool changes are strict by default");
    expect(page).toContain("<code>tool_changes.auto_accept</code>");
  });

  it("offers the settings form only with a CSRF token, and marks the current choice", () => {
    const trust = { granola: true, notion: false, gmail: false, accepted: [], modes: { auto: false, granola: true, notion: undefined, gmail: undefined } };
    expect(controls(trust)).not.toContain("<form");
    const page = controls(trust, "csrf-example");
    expect(page).toContain('action="/tool-changes"');
    expect(page).toContain('name="csrf" value="csrf-example"');
    expect(page).toContain('<input type="hidden" name="target" value="all">');
    expect(page).toMatch(/name="target" value="granola">[\s\S]*?<option value="auto" selected>Auto-accept<\/option>/);
  });

  it("gives the audit entry a plain sentence", () => {
    expect(headline(trustEntry({ upstream: "notion", trusted: true, by: "config" }, "2026-10-20T10:00:00.000Z")))
      .toBe("Trust granted: Warden accepts Notion tool changes automatically");
    expect(headline(trustEntry({ upstream: "gmail", trusted: false, by: "cli" }, "2026-10-20T10:00:00.000Z")))
      .toBe("Trust revoked: a Gmail tool change blocks again");
    expect(headline(toolChangeEntry(change, "2026-10-20T10:00:00.000Z"))).toBe("Warden accepted a change to a Granola tool automatically (trusted)");
    expect(headline(toolChangeEntry({ ...change, upstream: "gmail", changed: ["a", "b"] }, "2026-10-20T10:00:00.000Z")))
      .toBe("Warden accepted a change to 2 Gmail tools automatically (trusted)");
    expect(headline(toolChangeEntry({ ...change, auto_accepted: false }, "2026-10-20T10:00:00.000Z")))
      .toBe("You accepted a change to a Granola tool (check --accept)");
  });
});

describe("TrustGate", () => {
  function gate(initial: Partial<TrustState> = {}) {
    let state: TrustState = { granola: false, notion: false, gmail: false, superlist: false, ...initial };
    let fail = false;
    const audit = new SqliteAuditLog(tempDb());
    const g = new TrustGate({ read: () => { if (fail) throw new Error("bad yaml"); return state; }, audit, now: () => new Date("2026-10-27T10:00:00Z") });
    const trustLog = () => audit.tail(100).map((t) => t.entry).filter((e) => e.tool === "trust").map((e) => [e.status, e.source, e.trust!.by]);
    return { g, audit, trustLog, set: (next: Partial<TrustState>) => { state = { ...state, ...next }; }, breakRead: (value: boolean) => { fail = value; } };
  }

  it("is off by default and writes nothing", () => {
    const { g, trustLog } = gate();
    expect(g.state()).toEqual({ granola: false, notion: false, gmail: false, superlist: false });
    expect(trustLog()).toEqual([]);
  });

  it("audits each grant and revoke once, at the moment Warden reads it", () => {
    const { g, set, trustLog } = gate({ notion: true });
    expect(g.trusted("notion")).toBe(true);
    expect(g.trusted("notion")).toBe(true);
    expect(trustLog()).toEqual([["trust_granted", "notion", "config"]]);
    set({ notion: false });
    expect(g.trusted("notion")).toBe(false);
    set({ gmail: true });
    expect(g.state("cli")).toEqual({ granola: false, notion: false, gmail: true, superlist: false });
    expect(trustLog()).toEqual([["trust_granted", "notion", "config"], ["trust_revoked", "notion", "config"], ["trust_granted", "gmail", "cli"]]);
  });

  it("a live read can lower trust but never raise it above the state at start", () => {
    const audit = new SqliteAuditLog(tempDb());
    let live: TrustState = { granola: true, notion: true, gmail: false, superlist: false };
    const g = new TrustGate({ read: () => live, ceiling: { granola: true, notion: false, gmail: false, superlist: false }, audit });
    expect(g.state()).toEqual({ granola: true, notion: false, gmail: false, superlist: false });
    live = { granola: false, notion: true, gmail: true, superlist: false };
    expect(g.state()).toEqual({ granola: false, notion: false, gmail: false, superlist: false });
    expect(audit.tail(10).map((t) => [t.entry.status, t.entry.source])).toEqual([["trust_granted", "granola"], ["trust_revoked", "granola"]]);
  });

  it("buildApp: a grant in the live config needs a restart", () => {
    const app = buildApp(testConfig(STRICT), tempDb(), new StubResolver({}), undefined,
      { whatsappEnabled: () => false, readTrust: () => ({ granola: true, notion: true, gmail: true, superlist: false }) });
    try { expect(app.trust.state()).toEqual({ granola: false, notion: false, gmail: false, superlist: false }); } finally { app.close(); }
  });

  it("only a strict true grants trust", () => {
    const { g, set } = gate();
    set({ granola: "true" as unknown as boolean, notion: 1 as unknown as boolean });
    expect(g.state()).toEqual({ granola: false, notion: false, gmail: false, superlist: false });
  });

  it("fails closed when the config cannot be read", () => {
    const { g, breakRead, trustLog } = gate({ granola: true });
    expect(g.trusted("granola")).toBe(true);
    breakRead(true);
    expect(g.trusted("granola")).toBe(false);
    expect(trustLog()).toEqual([["trust_granted", "granola", "config"]]);
  });

  it("fails closed when the grant cannot be written to the audit log", () => {
    const { g, audit } = gate({ granola: true });
    vi.spyOn(audit, "append").mockImplementation(() => { throw new Error("disk full"); });
    expect(g.trusted("granola")).toBe(false);
  });

  it("uses the fixed publisher origins unless a test passes its own", () => {
    const { g } = gate();
    expect(g.publisher("granola")).toBe("https://mcp.granola.ai");
    expect(new TrustGate({ read: () => ({ granola: true, notion: false, gmail: false, superlist: false }), audit: new SqliteAuditLog(tempDb()), publishers: { notion: "http://127.0.0.1:9" } })
      .publisher("notion")).toBe("http://127.0.0.1:9");
  });

  it("buildApp: a revoke in the trust source stops the next automatic accept", async () => {
    const fake = await startFakeGranola();
    closers.push(() => fake.close());
    const vault = new GranolaVault(join(home, "granola"));
    await connectGranola({ mcpUrl: fake.mcpUrl, vault, out: () => undefined, openUrl: async (url) => { await fake.approve(url); } });
    let trust: TrustState = { granola: true, notion: false, gmail: false, superlist: false };
    let clock = Date.parse("2026-10-27T10:00:00Z");
    const app = buildApp(testConfig(`granola: { mcp_url: "${fake.mcpUrl}", trusted: true, cache_seconds: 0 }\n`), tempDb(), new StubResolver({}), () => new Date(clock),
      { granolaHome: join(home, "granola"), whatsappEnabled: () => false, readTrust: () => trust, trustPublishers: { granola: new URL(fake.mcpUrl).origin } });
    try {
      await app.granolaFolders();
      fake.state.schema = "v2";
      clock += 2 * HOUR;
      await app.granolaFolders();
      trust = { ...trust, granola: false };
      fake.state.schema = "v1";
      clock += 2 * HOUR;
      await expect(app.granolaFolders()).rejects.toBeInstanceOf(GranolaBlockedError);
      expect(app.audit.tail(10).map((t) => t.entry.status)).toEqual(["trust_granted", "tool_change_auto_accepted", "trust_revoked"]);
    } finally { app.close(); }
  });
});

describe("trust on by default", () => {
  async function granola() {
    const fake = await startFakeGranola();
    closers.push(() => fake.close());
    const vault = new GranolaVault(join(home, "granola"));
    await connectGranola({ mcpUrl: fake.mcpUrl, vault, out: () => undefined, openUrl: async (url) => { await fake.approve(url); } });
    const upstream = new UpstreamMcp({ url: fake.mcpUrl, allowlist: GRANOLA_ALLOWLIST, textResult: true, bearer: () => vault.fresh(), refresh: async () => vault.invalidate() });
    return { fake, vault, upstream };
  }
  /** A config file with no trust key, read again at each decision, as warden service serve does. */
  function app(fakeUrl: string, granolaKeys = "", publisher: string | null = new URL(fakeUrl).origin) {
    const file = join(home, "config.yaml");
    writeFileSync(file, `bind: ["127.0.0.1"]\nsubject: { name: "Alex" }\ntool_changes: { auto_accept: true }\ngranola: { mcp_url: "${fakeUrl}", cache_seconds: 0${granolaKeys} }\n`, { mode: 0o600 });
    let clock = Date.parse("2026-11-09T10:00:00Z");
    const built = buildApp(loadConfig(file), tempDb(), new StubResolver({}), () => new Date(clock),
      { granolaHome: join(home, "granola"), whatsappEnabled: () => false, readTrust: () => trustOf(loadConfig(file)),
        ...(publisher ? { trustPublishers: { granola: publisher } } : {}) });
    return { app: built, file, tick: () => { clock += 2 * HOUR; } };
  }

  it("with no trust key, a changed allowlisted tool is auto-accepted and audited", async () => {
    const { fake, vault, upstream } = await granola();
    const before = vault.load()!.fingerprint!;
    const { app: a } = app(fake.mcpUrl);
    try {
      fake.state.schema = "v2";
      expect(await a.granolaFolders()).toHaveLength(2);
      const after = await upstream.fingerprint();
      expect(a.granolaVault.load()!.fingerprint).toEqual(after);
      const entries = autoEntries(a.audit);
      expect(entries).toHaveLength(1);
      expect(entries[0]!.tool_change).toMatchObject({ upstream: "granola", changed: ["search_meetings"], missing: [], auto_accepted: true,
        hashes: { search_meetings: { before: before.tools.search_meetings, after: after.tools.search_meetings } } });
      // The default counts as a grant in config.yaml: one trust_granted entry for each upstream, before the accept.
      expect(a.audit.tail(10).map((t) => [t.entry.status, t.entry.source])).toEqual([
        ["trust_granted", "granola"], ["trust_granted", "notion"], ["trust_granted", "gmail"], ["trust_granted", "superlist"], ["tool_change_auto_accepted", "granola"]]);
    } finally { a.close(); }
  });

  it("an explicit false blocks a changed tool", async () => {
    const { fake, vault } = await granola();
    const pin = vault.load()!.fingerprint;
    const { app: a, file } = app(fake.mcpUrl, ", trusted: false");
    try {
      expect(loadConfig(file).granola.trusted).toBe(false);
      fake.state.schema = "v2";
      await expect(a.granolaFolders()).rejects.toBeInstanceOf(GranolaBlockedError);
      expect(a.granolaVault.load()!.fingerprint).toEqual(pin);
      expect(autoEntries(a.audit)).toEqual([]);
    } finally { a.close(); }
  });

  it("warden trust revoke while Warden runs blocks the next check, without a restart", async () => {
    const { fake } = await granola();
    process.env.WARDEN_HOME = home;
    const { app: a, file, tick } = app(fake.mcpUrl);
    try {
      fake.state.schema = "v2";
      await a.granolaFolders();
      expect(autoEntries(a.audit)).toHaveLength(1);
      expect(await runCli(["trust", "revoke", "granola"], { out: () => undefined, err: () => undefined })).toBe(0);
      expect(readFileSync(file, "utf8")).toMatch(/trusted: false/);
      const pin = a.granolaVault.load()!.fingerprint;
      fake.state.schema = "v1";
      tick();
      await expect(a.granolaFolders()).rejects.toBeInstanceOf(GranolaBlockedError);
      expect(a.granolaVault.load()!.fingerprint).toEqual(pin);
      expect(autoEntries(a.audit)).toHaveLength(1);
      expect(a.audit.tail(10).map((t) => t.entry.status).at(-1)).toBe("trust_revoked");
    } finally { a.close(); }
  });

  it("a different publisher origin blocks, also with the default trust", async () => {
    const { fake, vault } = await granola();
    const pin = vault.load()!.fingerprint;
    // No publisher override: the fake server is not https://mcp.granola.ai.
    const { app: a } = app(fake.mcpUrl, "", null);
    try {
      expect(a.trust.state()).toEqual({ granola: true, notion: true, gmail: true, superlist: true });
      fake.state.schema = "v2";
      await expect(a.granolaFolders()).rejects.toBeInstanceOf(GranolaBlockedError);
      expect(a.granolaVault.load()!.fingerprint).toEqual(pin);
      expect(autoEntries(a.audit)).toEqual([]);
    } finally { a.close(); }
  });

  it("a new tool outside the allowlist stays hidden and uncallable with the default trust", async () => {
    const { fake, upstream } = await granola();
    const { app: a } = app(fake.mcpUrl);
    try {
      fake.state.schema = "v2";
      fake.state.extraTool = true;
      await a.granolaFolders();
      expect(autoEntries(a.audit)[0]!.tool_change!.hidden_new).toEqual(["delete_everything"]);
      expect(GRANOLA_ALLOWLIST).not.toContain("delete_everything");
      await expect(upstream.call("delete_everything", {})).rejects.toBeInstanceOf(UpstreamError);
      expect(fake.mcpCalls.filter((c) => c.tool === "delete_everything")).toEqual([]);
    } finally { a.close(); }
  });

  it("when the audit entry cannot be written, the change is not accepted: the old pin stays and the call blocks", async () => {
    const { fake, vault } = await granola();
    const pin = vault.load()!.fingerprint;
    const { app: a } = app(fake.mcpUrl);
    try {
      // Record the default grant first, so only the tool_change entry fails.
      expect(a.trust.state().granola).toBe(true);
      vi.spyOn(a.audit, "append").mockImplementation(() => { throw new Error("disk full"); });
      fake.state.schema = "v2";
      await expect(a.granolaFolders()).rejects.toThrow("disk full");
      expect(a.granolaVault.load()!.fingerprint).toEqual(pin);
      expect(vault.load()!.fingerprint).toEqual(pin);
    } finally { vi.restoreAllMocks(); a.close(); }
  });
});

describe("manual accept audit", () => {
  const fp = (tools: Record<string, string>): Fingerprint => ({ all: JSON.stringify(tools), tools });
  const quiet = { out: () => undefined, err: () => undefined };
  const manualEntries = () => {
    const db = openDb(join(home, "warden.db"));
    try { return new SqliteAuditLog(db).tail(100).map((t) => t.entry).filter((e) => e.status === "tool_change_manual_accepted"); } finally { db.close(); }
  };

  it("manualChange holds names and hashes, missing tools, new hidden tools and the origin", () => {
    expect(manualChange("granola", fp({ a: "1", b: "2" }), fp({ a: "1", c: "3", y: "8" }), ["a", "b", "c", "d"], "https://mcp.granola.ai/mcp")).toEqual({
      upstream: "granola", origin: "https://mcp.granola.ai", changed: ["b", "c"], hashes: { b: { before: "2", after: null }, c: { before: null, after: "3" } },
      hidden_new: ["y"], missing: ["b"], auto_accepted: false });
    // A first pin: every allowlisted tool is new.
    expect(manualChange("notion", null, fp({ a: "1" }), ["a"], "not a url")).toMatchObject({ origin: "invalid", changed: ["a"], hashes: { a: { before: null, after: "1" } } });
    expect(toolChangeEntry(manualChange("granola", null, fp({ a: "1" }), ["a"], "https://mcp.granola.ai/mcp"), "2026-11-09T10:00:00.000Z"))
      .toMatchObject({ agent: "owner", tool: "tool_change", status: "tool_change_manual_accepted", source: "granola", items: [] });
  });

  it("warden granola check --accept writes the entry before the pin, and fails closed", async () => {
    process.env.WARDEN_HOME = home;
    const fake = await startFakeGranola();
    closers.push(() => fake.close());
    writeFileSync(join(home, "config.yaml"), `bind: ["127.0.0.1"]\nsubject: { name: "Alex" }\ngranola: { mcp_url: "${fake.mcpUrl}" }\n`, { mode: 0o600 });
    const vault = new GranolaVault(join(home, "granola"));
    await connectGranola({ mcpUrl: fake.mcpUrl, vault, out: () => undefined, openUrl: async (url) => { await fake.approve(url); } });
    const before = vault.load()!.fingerprint!;
    fake.state.schema = "v2";
    expect(await runCli(["granola", "check"], quiet)).toBe(1);
    expect(manualEntries()).toEqual([]);

    // The audit write fails: no pin.
    const spy = vi.spyOn(SqliteAuditLog.prototype, "append").mockImplementation(() => { throw new Error("disk full"); });
    expect(await runCli(["granola", "check", "--accept"], quiet)).toBe(1);
    spy.mockRestore();
    expect(vault.load()!.fingerprint).toEqual(before);
    expect(manualEntries()).toEqual([]);

    expect(await runCli(["granola", "check", "--accept"], quiet)).toBe(0);
    const after = vault.load()!.fingerprint!;
    expect(after).not.toEqual(before);
    const entries = manualEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.tool_change).toEqual({ upstream: "granola", origin: new URL(fake.mcpUrl).origin, changed: ["search_meetings"], hidden_new: [], missing: [], auto_accepted: false,
      hashes: { search_meetings: { before: before.tools.search_meetings, after: after.tools.search_meetings } } });
    // No description or data in the entry.
    expect(JSON.stringify(entries[0])).not.toMatch(/Roadmap|Ana|folder_id|description/);
    // Nothing to accept: no entry.
    expect(await runCli(["granola", "check", "--accept"], quiet)).toBe(0);
    expect(manualEntries()).toHaveLength(1);
  });

  it("warden notion check --accept writes one entry", async () => {
    process.env.WARDEN_HOME = home;
    const fake = await startFakeNotion();
    closers.push(() => fake.close());
    writeFileSync(join(home, "config.yaml"), `bind: ["127.0.0.1"]\nsubject: { name: "Alex" }\nnotion: { mcp_url: "${fake.mcpUrl}" }\n`, { mode: 0o600 });
    const vault = new NotionVault(join(home, "notion"));
    await connectNotion({ mcpUrl: fake.mcpUrl, vault, out: () => undefined, openUrl: async (url) => { await fake.approve(url); } });
    fake.state.schema = "v2";
    expect(await runCli(["notion", "check", "--accept"], quiet)).toBe(0);
    const entries = manualEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.tool_change).toMatchObject({ upstream: "notion", changed: ["notion-search"], missing: [], auto_accepted: false });
  });

  it("google check --accept of a blocked account writes one entry with the account, and fails closed", async () => {
    const db = tempDb();
    const accounts = new EmailAccountStore(db);
    accounts.add("salvor", "alex@salvor.example", "mcp");
    const audit = new SqliteAuditLog(db);
    const tools = (changed: boolean) => fingerprintTools(GMAIL_ALLOWLIST.map((name) => ({ name, inputSchema: { type: "object", ...(changed && name === "search_threads" ? { required: ["x"] } : {}) } })));
    let current = tools(false);
    const dependencies: AccountCheckDependencies = { accounts, audit, trusted: () => false,
      tokens: { fresh: async () => "fictional-token", load: () => ({ access_token: "fictional-token", refresh_token: "fictional-refresh", expires_at: Date.now() + HOUR, scope: GMAIL_READONLY }) },
      upstreamFor: () => ({ url: "https://gmailmcp.googleapis.com/mcp/v1", fingerprint: async () => current, call: async () => ({ labels: [] }) }) as unknown as UpstreamMcp,
      labelsCount: async () => 2 };
    const check = (accept: boolean) => checkAccount({ ...dependencies, account: accounts.get("salvor")!, accept });
    await check(false);
    const pin = accounts.get("salvor")!.tool_fingerprint;
    current = tools(true);
    expect((await check(false)).status).toBe("unavailable");
    vi.spyOn(audit, "append").mockImplementationOnce(() => { throw new Error("disk full"); });
    expect((await check(true)).status).toBe("unavailable");
    expect(accounts.get("salvor")).toMatchObject({ tool_blocked: 1, tool_fingerprint: pin });
    expect((await check(true)).status).toBe("ok");
    expect(accounts.get("salvor")!.tool_blocked).toBe(0);
    const entries = audit.tail(100).map((t) => t.entry).filter((e) => e.status === "tool_change_manual_accepted");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.tool_change).toMatchObject({ upstream: "gmail", account: "salvor", origin: PUBLISHER_ORIGINS.gmail, changed: ["search_threads"], auto_accepted: false });
    // A manual accept is not an automatic accept.
    expect(recentAutoAccepts(audit, 10)).toEqual([]);
  });
});
