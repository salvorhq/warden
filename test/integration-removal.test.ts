import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp, type App } from "../src/app.js";
import { initHome, runCli } from "../src/cli.js";
import { open } from "../src/cli/shared.js";
import { loadConfig, wardenHome } from "../src/config.js";
import { openDb } from "../src/db.js";
import { CALENDAR_READONLY, DRIVE, GMAIL_READONLY } from "../src/google/oauth.js";
import type { ConfigProvider } from "../src/ports/config.js";
import { ANY_VERSION, type CredentialRef } from "../src/ports/credentials.js";
import { HOSTED } from "../src/ports/profile.js";
import { allowRefusal, connectionMark, disconnectGoogle, disconnectIntegration, endedConnection, googleConnection, replaceCredentials } from "../src/runtime/disconnect.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { paths } from "../src/setup/paths.js";
import { RuleInputError } from "../src/web/rule-changes.js";
import { FakeApprover, makeApp, StubResolver, testConfig } from "./helpers.js";
import { FakeCalendarApi } from "./helpers/fake-calendar.js";
import { startFakeGmail } from "./helpers/fake-gmail.js";
import { startFakeGranola } from "./helpers/fake-granola.js";
import { startFakeNotion } from "./helpers/fake-notion.js";
import { startFakeOAuth } from "./helpers/fake-google.js";

/**
 * The removal of an integration deletes all of its "Always allow" rules, and nothing else.
 * Fictional data only.
 */
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn(() => "") };
});

const FAMILY = "family123@group.calendar.google.com";
const PAGE = "0123456789abcdef0123456789abcdef";
const NOTION = ["notion:*", `notion:page:${PAGE}`, `notion:database:${PAGE}`];
const GRANOLA = ["granola:*", "granola:folder:team", "granola:meeting:11111111-1111-4111-8111-111111111111"];
const SUPERLIST = ["superlist:*", "superlist:inbox", "superlist:list:11111111-1111-4111-8111-111111111111"];
const GOOGLE_SHARED = ["email:*", "email://addr/friend@mail.example", "email://domain/bank.example",
  "gcal:*", "gcal:calendar:family@group.calendar.google.com", "gcal:event:family@group.calendar.google.com:ev1",
  "gdrive:*", "gdrive:folder:finance", "gdrive:file:budget"];
const accountRules = (id: string) => [`email:${id}:*`, `email://${id}/msg/m1`, `email://${id}/thread/t1`];
/** Global rules, vault items and an integration without a disconnect. No removal touches them. */
const OTHER = ["*", "label:*", "label:legal", "vault:*", "vault://person/dob", "whatsapp:*", "whatsapp://chat/15551234567@s.whatsapp.net"];
const EVERY = [...NOTION, ...GRANOLA, ...SUPERLIST, ...GOOGLE_SHARED, ...accountRules("work"), ...accountRules("home"), ...OTHER];

/** One allow of each source, one deny and one ask on each resource. */
function seedRules(app: Pick<App, "rules" | "db">, resources = EVERY) {
  for (const resource of resources) {
    app.rules.setOwnerRule("*", resource, "allow");
    app.rules.setOwnerRule("claude", resource, "allow", "read");
    app.rules.setOwnerRule("codex", resource, "deny");
    app.rules.setOwnerRule("grok", resource, "ask");
    app.db.prepare("INSERT INTO rules (agent, resource, operation, decision, source, created_at, created_by_request) VALUES ('claude', ?, '*', 'allow', 'grant', ?, 'req_old')")
      .run(resource, "2026-01-01T00:00:00.000Z");
    app.db.prepare("INSERT INTO rules (agent, resource, operation, decision, source, created_at, created_by_request) VALUES ('codex', ?, '*', 'deny', 'grant', ?, 'req_old')")
      .run(resource, "2026-01-01T00:00:00.000Z");
  }
}
const allowed = (app: Pick<App, "rules">) => [...new Set(app.rules.list().filter((r) => r.decision === "allow").map((r) => r.resource))].sort();
const kept = (app: Pick<App, "rules">) => app.rules.list().filter((r) => r.decision !== "allow").length;
const without = (...gone: string[][]) => EVERY.filter((r) => !gone.flat().includes(r)).sort();

const credentials = () => ({
  resource: "https://mcp.example/mcp",
  server: { issuer: "https://a.example", authorization_endpoint: "https://a.example/auth", token_endpoint: "https://a.example/token", registration_endpoint: "https://a.example/reg", scopes_supported: [] },
  client: { client_id: "cid", client_secret: null, redirect_uri: "http://127.0.0.1:1/callback" },
  tokens: { access_token: "fictional-access", refresh_token: "fictional-refresh", expires_at: Date.now() + 3_600_000 },
  fingerprint: { version: "1", tools: {} } as never,
});
const googleToken = (refresh = "rt-fictional") => ({ access_token: "at-fictional", refresh_token: refresh, expires_at: Date.now() + 3_600_000,
  scope: `${GMAIL_READONLY} ${CALENDAR_READONLY} ${DRIVE}` });
/** Superlist credentials of one account and one connection. */
const superlistOf = (account: string | null, connection: string) => ({ ...credentials(), account, connection });
function connectAll(app: App, accounts = ["work", "home"]) {
  app.notionVault.save({ ...credentials(), workspace: { id: "w", name: "Example Co" } as never, review: null });
  app.granolaVault.save(credentials());
  app.superlistVault.save(superlistOf("hash-a", "conn-a"));
  for (const id of accounts) {
    app.emailAccounts.add(id, `sam@${id}.example`, "api");
    app.googleTokens.save(id, googleToken());
  }
}

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "warden-removal-")); process.env.WARDEN_HOME = join(dir, "home"); });
afterEach(() => { vi.restoreAllMocks(); delete process.env.WARDEN_HOME; rmSync(dir, { recursive: true, force: true }); });

/** One self-hosted context with its own credential folders. */
const newApp = (options: Parameters<typeof makeApp>[2] = {}) => makeApp({}, undefined, { notionHome: join(dir, "notion"), granolaHome: join(dir, "granola"), superlistHome: join(dir, "superlist"), googleHome: join(dir, "google"), ...options });
const noSettings = { load: async () => { throw new Error("no config in this test"); }, update: async () => { throw new Error("read-only"); } } as unknown as ConfigProvider;
const adminOf = (app: App) => localAdmin(app, { settings: noSettings, webTokenPath: join(dir, "web-token") }).admin;
const allow = (over: Partial<{ agent: string; decision: string; operation: string; note: string; confirmedDrive: boolean }> = {}) =>
  ({ agent: "claude", decision: "allow", operation: "*", note: "", ...over });

describe("disconnectIntegration", () => {
  it.each([
    ["notion", { provider: "notion" }, NOTION],
    ["granola", { provider: "granola" }, GRANOLA],
    ["superlist", { provider: "superlist" }, SUPERLIST],
  ] as Array<[string, CredentialRef, string[]]>)("%s: deletes the allow rules of every source and keeps all other rules", (_name, ref, own) => {
    const app = newApp();
    connectAll(app);
    seedRules(app);
    const others = kept(app);
    // Three allow rules on each resource: any agent, one agent, and an old grant.
    expect(disconnectIntegration(app, ref)).toBe(own.length * 3);
    expect(allowed(app)).toEqual(without(own));
    expect(kept(app)).toBe(others);
    expect(vault(app, ref.provider as UpstreamId).exists()).toBe(false);
  });

  it("Google, another account stays: deletes only the allow rules that name the removed account", () => {
    const app = newApp();
    connectAll(app);
    seedRules(app);
    const others = kept(app);
    expect(disconnectIntegration(app, { provider: "google", account: "work" })).toBe(9);
    expect(allowed(app)).toEqual(without(accountRules("work")));
    expect(kept(app)).toBe(others);
    expect(app.emailAccounts.list().map((a) => a.id)).toEqual(["home"]);
    expect(app.googleTokens.load("work")).toBeNull();
    expect(app.googleTokens.load("home")).not.toBeNull();
  });

  it("Google, the last account: deletes every Gmail, Calendar and Drive allow rule", () => {
    const app = newApp();
    connectAll(app);
    seedRules(app);
    const others = kept(app);
    disconnectIntegration(app, { provider: "google", account: "work" });
    disconnectIntegration(app, { provider: "google", account: "home" });
    expect(allowed(app)).toEqual(without(GOOGLE_SHARED, accountRules("work"), accountRules("home")));
    expect(kept(app)).toBe(others);
  });

  it("an account that needs a new sign-in still counts as connected", () => {
    const app = newApp();
    connectAll(app);
    app.emailAccounts.setStatus("home", "needs_reconnect", "token revoked");
    seedRules(app);
    disconnectIntegration(app, { provider: "google", account: "work" });
    expect(allowed(app)).toEqual(without(accountRules("work")));
  });

  it.each(["addr", "domain", "work"])("the account ID %s matches only its own rules", (id) => {
    const app = newApp();
    connectAll(app, [id, "home"]);
    const near = ["email://addr/friend@mail.example", "email://domain/bank.example", "email:work-2:*", "email://work-2/msg/m1"];
    for (const resource of [...accountRules(id), ...near]) app.rules.setOwnerRule("*", resource, "allow");
    disconnectIntegration(app, { provider: "google", account: id });
    expect(allowed(app)).toEqual([...near].sort());
  });

  it("writes one audit entry for each deleted rule, and the chain stays valid", () => {
    const app = newApp();
    connectAll(app);
    const rule = app.rules.setOwnerRule("claude", "notion:*", "allow");
    app.rules.setOwnerRule("claude", "granola:*", "allow");
    disconnectIntegration(app, { provider: "notion" });
    const deleted = app.audit.tail(50).map((row) => row.entry).filter((e) => e.status === "rule_deleted");
    expect(deleted).toHaveLength(1);
    expect(deleted[0]).toMatchObject({ agent: "owner", tool: "rule_change", note: "Notion was disconnected",
      rule: { action: "delete", id: rule.id, before: { agent: "claude", resource: "notion:*", decision: "allow" } } });
    expect(app.audit.verify().ok).toBe(true);
  });

  it("keeps the rules and the account when the credential file cannot be deleted", () => {
    const app = newApp();
    connectAll(app);
    seedRules(app);
    const before = app.rules.list();
    vi.spyOn(app.notionVault, "remove").mockImplementation(() => { throw new Error("disk"); });
    vi.spyOn(app.googleTokens, "remove").mockImplementation(() => { throw new Error("disk"); });
    expect(() => disconnectIntegration(app, { provider: "notion" })).toThrow("disk");
    expect(() => disconnectIntegration(app, { provider: "google", account: "work" })).toThrow("disk");
    expect(app.rules.list()).toEqual(before);
    expect(app.emailAccounts.get("work")).toBeDefined();
  });

  it("keeps the credentials when the audit entry cannot be written", () => {
    const app = newApp();
    connectAll(app);
    seedRules(app);
    const before = app.rules.list();
    vi.spyOn(app.audit, "append").mockImplementation(() => { throw new Error("audit"); });
    expect(() => disconnectIntegration(app, { provider: "granola" })).toThrow("audit");
    expect(app.rules.list()).toEqual(before);
    expect(app.granolaVault.exists()).toBe(true);
  });

  it("the CredentialStore port uses the same removal when a caller removes a credential", async () => {
    const app = newApp();
    connectAll(app);
    seedRules(app);
    await app.credentials.replace({ provider: "notion" }, ANY_VERSION, null);
    expect(allowed(app)).toEqual(without(NOTION));
    await app.credentials.replace({ provider: "granola" }, ANY_VERSION, null);
    expect(allowed(app)).toEqual(without(NOTION, GRANOLA));
    await app.credentials.replace({ provider: "google", account: "work" }, ANY_VERSION, null);
    expect(allowed(app)).toEqual(without(NOTION, GRANOLA, accountRules("work")));
    expect(app.emailAccounts.get("work")).toBeUndefined();
    await app.credentials.replace({ provider: "superlist" }, ANY_VERSION, null);
    expect(allowed(app)).toEqual(without(NOTION, GRANOLA, accountRules("work"), SUPERLIST));
  });
});

describe("events that are not a removal", () => {
  it("a token change, an expired token, a status, a path and a pause of tools keep every rule", async () => {
    const app = newApp();
    connectAll(app);
    seedRules(app);
    const before = app.rules.list();
    // A new sign-in stores new credentials over the old ones.
    app.notionVault.save({ ...credentials(), workspace: null, review: null });
    app.googleTokens.save("work", googleToken("rt-new"));
    const version = (await app.credentials.describe()).find((c) => c.ref.provider === "granola")!.version;
    await app.credentials.replace({ provider: "granola" }, version, credentials());
    for (const ref of [{ provider: "notion" }, { provider: "granola" }, { provider: "superlist" }, { provider: "google", account: "work" }] as CredentialRef[]) await app.credentials.invalidate(ref);
    app.notionVault.update({ review: { at: "2026-12-28T00:00:00.000Z", hidden: [], missing: [], changed: ["notion-search"] } });
    app.granolaVault.pin(null);
    for (const status of ["needs_reconnect", "unavailable", "ok"] as const) for (const id of ["work", "home"]) app.emailAccounts.setStatus(id, status);
    app.emailAccounts.setPath("work", "mcp");
    app.emailAccounts.blockFingerprint("work");
    expect(app.rules.list()).toEqual(before);
  });

  it("a credential file that Warden cannot read is an outage: the rules stay, and the owner can still add one", async () => {
    const app = newApp();
    connectAll(app);
    writeFileSync(join(dir, "notion", "credentials.enc"), "broken");
    writeFileSync(join(dir, "granola", "credentials.enc"), "broken");
    writeFileSync(join(dir, "superlist", "credentials.enc"), "broken");
    writeFileSync(join(dir, "google", "work.json"), "broken");
    const admin = adminOf(app);
    for (const resource of ["notion:*", "granola:*", "superlist:*", "email:work:*"]) expect(await admin.rules.create(resource, allow())).toMatchObject({ decision: "allow" });
  });
});

describe("an Always allow rule needs a connected integration", () => {
  const TARGETS = ["notion:*", "granola:*", "superlist:*", "superlist:inbox", "email:*", "email:work:*", "email://addr/friend@mail.example", "gcal:*", "gdrive:folder:finance", "whatsapp:*"];

  it.each(TARGETS)("refuses a new allow on %s when it is not connected, and saves deny and ask", async (resource) => {
    const app = newApp({ whatsappSetUp: () => false });
    const admin = adminOf(app);
    await expect(admin.rules.create(resource, allow())).rejects.toThrow(RuleInputError);
    await expect(admin.rules.create(resource, allow())).rejects.toThrow(/is not connected/);
    expect(app.rules.list()).toEqual([]);
    expect(app.audit.tail(5)).toEqual([]);
    await admin.rules.create(resource, allow({ decision: "deny" }));
    const ask = await admin.rules.create(resource, allow({ decision: "ask", agent: "codex" }));
    // An edit must not turn the rule into an allow.
    await expect(admin.rules.update(ask.id, allow({ agent: "codex", confirmedDrive: true }))).rejects.toThrow(/is not connected/);
    expect(app.rules.get(ask.id)!.decision).toBe("ask");
  });

  it("saves an allow on each connected integration, and on a target that belongs to none", async () => {
    const app = newApp({ whatsappSetUp: () => true });
    connectAll(app);
    const admin = adminOf(app);
    for (const resource of [...TARGETS, "label:legal", "vault://person/dob"]) expect(await admin.rules.create(resource, allow())).toMatchObject({ resource, decision: "allow" });
  });

  it("refuses an allow for a removed Google account while another one is connected", async () => {
    const app = newApp();
    connectAll(app);
    disconnectIntegration(app, { provider: "google", account: "work" });
    const admin = adminOf(app);
    await expect(admin.rules.create("email:work:*", allow())).rejects.toThrow('The Google account "work" is not connected');
    expect(await admin.rules.create("email:home:*", allow())).toMatchObject({ decision: "allow" });
    expect(await admin.rules.create("email:*", allow())).toMatchObject({ decision: "allow" });
  });

  it("a request from before the removal cannot bring an allow rule back, with an answer or with its Always allow link", async () => {
    const app = newApp({ calendarApiFor: () => new FakeCalendarApi() });
    connectAll(app, ["work"]);
    app.emailAccounts.setStatus("work", "ok");
    const agent = app.agents.add("claude").agent;
    await app.calendar.listEvents({ agent, approver: new FakeApprover("none") }, { calendar: FAMILY, purpose: "Plan the week of the family" });
    const id = app.owner.list()[0]!.id;
    const admin = adminOf(app);
    disconnectIntegration(app, { provider: "google", account: "work" });
    await admin.approvals.decide(id, "allow_once");
    expect(app.rules.list()).toEqual([]);
    // The Always allow link of the approval opens the rule form. The form saves with this command.
    await expect(admin.rules.create(`gcal:calendar:${FAMILY}`, allow({ operation: "read" }))).rejects.toThrow(/is not connected/);
    expect(app.rules.list()).toEqual([]);
  });

  it("refuses an allow for a Google account without its token, as the removal does (m2)", async () => {
    const app = newApp();
    connectAll(app);
    app.googleTokens.remove("work");
    const admin = adminOf(app);
    await expect(admin.rules.create("email:work:*", allow())).rejects.toThrow('The Google account "work" is not connected');
    expect(await admin.rules.create("email:*", allow())).toMatchObject({ decision: "allow" });
    app.googleTokens.remove("home");
    await expect(admin.rules.create("gcal:*", allow())).rejects.toThrow("Google is not connected");
  });

  it.skipIf(process.getuid?.() === 0).each(["notion", "granola", "superlist"] as const)("a %s folder that Warden cannot access counts as connected, and a missing one does not", async (provider) => {
    const app = newApp();
    connectAll(app);
    const admin = adminOf(app);
    const folder = join(dir, provider);
    chmodSync(folder, 0o000);
    try {
      expect(await admin.rules.create(`${provider}:*`, allow())).toMatchObject({ decision: "allow" });
    } finally { chmodSync(folder, 0o700); }
    rmSync(folder, { recursive: true });
    await expect(admin.rules.create(`${provider}:*`, allow({ agent: "codex" }))).rejects.toThrow("is not connected");
  });

  it("the check is for self-hosted Warden: a hosted context gives no reason, because its host owns the connections", () => {
    const app = newApp();
    expect(allowRefusal(app, "notion:*")).toBeDefined();
    expect(allowRefusal({ ...app, profile: HOSTED }, "notion:*")).toBeUndefined();
  });
});

/** Notion or Granola credentials of one workspace. */
const inWorkspace = (id: string | null) => ({ ...credentials(), workspace: id === null ? null : { id, name: "Example Co" }, review: null });
const UPSTREAM = [["notion", NOTION], ["granola", GRANOLA]] as Array<["notion" | "granola", string[]]>;
type UpstreamId = "notion" | "granola" | "superlist";
const vault = <P extends UpstreamId>(app: App, provider: P) => ({ notion: app.notionVault, granola: app.granolaVault, superlist: app.superlistVault })[provider];

describe.each(UPSTREAM)("another workspace of %s (M1, M2)", (provider, own) => {
  it.each([
    ["another ID", "ws-a", "ws-b", true], ["a new ID", null, "ws-b", true], ["no ID any more", "ws-a", null, true],
    ["the same ID", "ws-a", "ws-a", false], ["no ID on both sides", null, null, false],
  ] as Array<[string, string | null, string | null, boolean]>)("the credential port, %s", async (_name, from, to, removed) => {
    const app = newApp();
    connectAll(app);
    vault(app, provider).save(inWorkspace(from) as never);
    seedRules(app);
    const others = kept(app);
    await app.credentials.replace({ provider }, ANY_VERSION, inWorkspace(to));
    expect(allowed(app)).toEqual(removed ? without(own) : [...EVERY].sort());
    expect(kept(app)).toBe(others);
    expect(vault(app, provider).load()!.workspace?.id ?? null).toBe(to);
  });

  it("the credential port deletes the rules of an earlier disconnect before it restores a sign-in", async () => {
    const app = newApp();
    seedRules(app);
    await app.credentials.replace({ provider }, null, inWorkspace("ws-a"));
    expect(allowed(app)).toEqual(without(own));
  });

  it("a save that fails leaves the integration disconnected, without the old rules", async () => {
    const app = newApp();
    connectAll(app);
    vault(app, provider).save(inWorkspace("ws-a") as never);
    seedRules(app);
    vi.spyOn(vault(app, provider), "save").mockImplementation(() => { throw new Error("disk"); });
    await expect(app.credentials.replace({ provider }, ANY_VERSION, inWorkspace("ws-b"))).rejects.toThrow("disk");
    expect(vault(app, provider).exists()).toBe(false);
    expect(allowed(app)).toEqual(without(own));
  });

  it("an old sign-in that cannot be deleted stays, with its rules", async () => {
    const app = newApp();
    connectAll(app);
    vault(app, provider).save(inWorkspace("ws-a") as never);
    seedRules(app);
    const before = app.rules.list();
    vi.spyOn(vault(app, provider), "remove").mockImplementation(() => { throw new Error("disk"); });
    await expect(app.credentials.replace({ provider }, ANY_VERSION, inWorkspace("ws-b"))).rejects.toThrow("disk");
    expect(app.rules.list()).toEqual(before);
    expect(vault(app, provider).load()!.workspace!.id).toBe("ws-a");
  });

  it("a damaged file names no workspace, so a new sign-in does not get its rules", async () => {
    const app = newApp();
    connectAll(app);
    seedRules(app);
    writeFileSync(join(dir, provider, "credentials.enc"), "broken");
    await app.credentials.replace({ provider }, ANY_VERSION, inWorkspace("ws-a"));
    expect(allowed(app)).toEqual(without(own));
  });

  // Root can read every folder.
  it.skipIf(process.getuid?.() === 0)("a folder without access is no removal (M5)", async () => {
    const app = newApp();
    connectAll(app);
    vault(app, provider).save(inWorkspace("ws-a") as never);
    seedRules(app);
    const before = app.rules.list();
    chmodSync(join(dir, provider), 0o000);
    try {
      expect(() => endedConnection(app, { provider })).toThrow(/cannot access .* \(EACCES\)\. Nothing was changed/);
      expect(() => disconnectIntegration(app, { provider })).toThrow("Nothing was changed");
      await expect(app.credentials.replace({ provider }, ANY_VERSION, inWorkspace("ws-a"))).rejects.toThrow("Nothing was changed");
    } finally { chmodSync(join(dir, provider), 0o700); }
    expect(app.rules.list()).toEqual(before);
    expect(vault(app, provider).load()!.workspace!.id).toBe("ws-a");
  });
});

describe("another account of Superlist", () => {
  const REF: CredentialRef = { provider: "superlist" };
  const SECRET = "Send Priya Example the signed offer";
  /** One request that waits, one that the owner approved, and a waiting Notion request. */
  function seedRequests(app: App) {
    const ask = (source: string) => app.pending.create({ agent: "claude", question: null, purpose: `Add ${SECRET}`, taskId: SECRET,
      items: [{ uri: `${source}:inbox`, description: "d", reason: "r" }], connections: connectionMark(app.db),
      payload: { connector: source, version: 1, payload: { text: SECRET }, ...(source === "superlist" ? { finished: { text: null } } : {}) } }, 24).id;
    const ids = [ask("superlist"), ask("superlist")];
    app.pending.answer(ids[1]!, { "superlist:inbox": "allow_once" });
    return { ids, notion: ask("notion") };
  }
  const superlistRows = (app: App) => JSON.stringify(app.db.prepare("SELECT * FROM pending_requests WHERE id IN (SELECT request_id FROM pending_items WHERE resource LIKE 'superlist:%')").all());

  it.each([
    ["the same connection", superlistOf("hash-a", "conn-a"), false], ["another account", superlistOf("hash-b", "conn-b"), true],
    ["the same account with another connection", superlistOf("hash-a", "conn-b"), true], ["no account any more", superlistOf(null, "conn-b"), true],
    ["another address", { ...superlistOf("hash-a", "conn-b"), resource: "https://other.example/mcp" }, true],
  ] as Array<[string, ReturnType<typeof superlistOf>, boolean]>)("the credential port, %s", async (_name, next, removed) => {
    const app = newApp();
    connectAll(app);
    seedRules(app);
    const others = kept(app);
    const { ids, notion } = seedRequests(app);
    const mark = connectionMark(app.db);
    await app.credentials.replace(REF, ANY_VERSION, next);
    expect(allowed(app)).toEqual(removed ? without(SUPERLIST) : [...EVERY].sort());
    expect(kept(app)).toBe(others);
    expect(app.superlistVault.load()).toMatchObject({ account: next.account, connection: next.connection, resource: next.resource });
    expect(ids.map((id) => app.pending.peek(id)!.items[0]!.state)).toEqual(removed ? ["denied", "denied"] : ["pending", "approved_once"]);
    expect(superlistRows(app).includes(SECRET)).toBe(!removed);
    expect(connectionMark(app.db) === mark).toBe(!removed);
    // The request of another integration stays as it is.
    expect(app.pending.peek(notion)).toMatchObject({ purpose: `Add ${SECRET}`, task_id: SECRET, items: [{ state: "pending" }] });
  });

  it.each([
    ["another account", "hash-a", superlistOf("hash-b", "conn-a")], ["no account any more", "hash-a", superlistOf(null, "conn-a")],
    ["another address", "hash-a", { ...superlistOf("hash-a", "conn-a"), resource: "https://other.example/mcp" }],
    ["no account on both sides and another grant", null, { ...superlistOf(null, "conn-a"), tokens: { ...credentials().tokens, refresh_token: "other-refresh" } }],
  ] as Array<[string, string | null, ReturnType<typeof superlistOf>]>)("the credential port refuses the old connection ID and changes nothing, %s", async (_name, account, next) => {
    const app = newApp();
    connectAll(app);
    app.superlistVault.save(superlistOf(account, "conn-a"));
    seedRules(app);
    seedRequests(app);
    const state = () => [app.rules.list(), superlistRows(app), connectionMark(app.db), app.superlistVault.load(), app.audit.tail(500)];
    const before = state();
    await expect(app.credentials.replace(REF, ANY_VERSION, next)).rejects.toThrow("have the connection ID of another connection");
    expect(state()).toEqual(before);
  });

  it("new tokens of the same account or the same grant keep the connection ID", async () => {
    const app = newApp();
    connectAll(app);
    seedRules(app);
    await app.credentials.replace(REF, ANY_VERSION, { ...superlistOf("hash-a", "conn-a"), tokens: { ...credentials().tokens, refresh_token: "newer" } });
    expect(app.superlistVault.load()!.tokens.refresh_token).toBe("newer");
    app.superlistVault.save(superlistOf(null, "conn-a"));
    await app.credentials.replace(REF, ANY_VERSION, { ...superlistOf(null, "conn-a"), tokens: { ...credentials().tokens, access_token: "newer" } });
    expect(app.superlistVault.load()!.tokens.access_token).toBe("newer");
    expect(allowed(app)).toEqual([...EVERY].sort());
  });

  it("no later sign-in gets the connection ID of a connection that ended", async () => {
    const app = newApp();
    connectAll(app);
    disconnectIntegration(app, REF);
    await expect(app.credentials.replace(REF, null, superlistOf("hash-b", "conn-a"))).rejects.toThrow("have the connection ID of another connection");
    expect(app.superlistVault.exists()).toBe(false);
    await app.credentials.replace(REF, null, superlistOf("hash-b", "conn-b"));
    await app.credentials.replace(REF, ANY_VERSION, superlistOf("hash-c", "conn-c"));
    for (const id of ["conn-a", "conn-b"]) await expect(app.credentials.replace(REF, ANY_VERSION, superlistOf("hash-d", id))).rejects.toThrow("have the connection ID of another connection");
    expect(app.superlistVault.load()!.connection).toBe("conn-c");
  });

  it("a disconnect still removes a damaged file", () => {
    const app = newApp();
    connectAll(app);
    writeFileSync(join(dir, "superlist", "credentials.enc"), "broken");
    disconnectIntegration(app, REF);
    expect(app.superlistVault.exists()).toBe(false);
  });

  it("a disconnect clears the requests, keeps the connection number, and writes no text of the agent to the audit log", () => {
    const app = newApp();
    connectAll(app);
    seedRules(app, SUPERLIST);
    const { ids, notion } = seedRequests(app);
    const closed = vi.fn();
    expect(disconnectIntegration(app, REF, closed)).toBe(SUPERLIST.length * 3);
    expect(closed.mock.calls).toEqual([[2]]);
    for (const id of ids) expect(app.pending.peek(id)).toMatchObject({ purpose: "", task_id: null, connections: "0", payload: { payload: { text: null } }, items: [{ state: "denied" }] });
    expect(app.pending.peek(notion)!.items[0]!.state).toBe("pending");
    const entries = app.audit.tail(50).map((row) => row.entry);
    expect(entries.filter((e) => e.status === "rule_deleted" && e.note === "Superlist was disconnected")).toHaveLength(SUPERLIST.length * 3);
    expect(entries.filter((e) => e.note === "integration_reset")).toHaveLength(2);
    for (const entry of entries) expect(entry).toMatchObject({ purpose: null, task_id: null });
    expect(JSON.stringify(entries)).not.toContain(SECRET);
    expect(app.audit.verify().ok).toBe(true);
  });

  it("a disconnect of another integration closes no Superlist request", () => {
    const app = newApp();
    connectAll(app);
    const { ids } = seedRequests(app);
    for (const ref of [{ provider: "notion" }, { provider: "granola" }, { provider: "google", account: "work" }] as CredentialRef[]) disconnectIntegration(app, ref);
    expect(ids.map((id) => app.pending.peek(id)!.items[0]!.state)).toEqual(["pending", "approved_once"]);
    expect(superlistRows(app)).toContain(SECRET);
  });

  it.each(["remove", "closeAll"] as const)("when %s fails, the sign-in, the rules and the requests stay", (step) => {
    const app = newApp();
    connectAll(app);
    seedRules(app);
    const { ids } = seedRequests(app);
    const [rules, rows, mark] = [app.rules.list(), superlistRows(app), connectionMark(app.db)];
    const fail = () => { throw new Error("disk"); };
    if (step === "remove") vi.spyOn(app.superlistVault, "remove").mockImplementation(fail);
    else vi.spyOn(app.pending, "closeAll").mockImplementation(fail);
    const save = vi.fn();
    expect(() => disconnectIntegration(app, REF)).toThrow("disk");
    expect(() => replaceCredentials(app, REF, superlistOf("hash-b", "conn-b"), save)).toThrow("disk");
    expect(save).not.toHaveBeenCalled();
    expect(app.rules.list()).toEqual(rules);
    expect(superlistRows(app)).toBe(rows);
    expect(connectionMark(app.db)).toBe(mark);
    expect(app.pending.peek(ids[1]!)!.items[0]!.state).toBe("approved_once");
    expect(app.superlistVault.load()!.connection).toBe("conn-a");
  });

  it("a damaged file names no account, and a folder without a sign-in has only leftovers", async () => {
    for (const leave of [() => writeFileSync(join(dir, "superlist", "credentials.enc"), "broken"), () => rmSync(join(dir, "superlist"), { recursive: true })]) {
      const app = newApp();
      connectAll(app);
      seedRules(app);
      seedRequests(app);
      leave();
      await app.credentials.replace(REF, ANY_VERSION, superlistOf("hash-a", "conn-a"));
      expect(allowed(app)).toEqual(without(SUPERLIST));
      expect(superlistRows(app)).not.toContain(SECRET);
    }
  });
});

describe("Google credentials through the port and without access (M2, M5)", () => {
  it("new tokens of the same grant keep the rules, and an account without its token is a removal", async () => {
    const app = newApp();
    connectAll(app, ["work"]);
    seedRules(app);
    const ref: CredentialRef = { provider: "google", account: "work" };
    await app.credentials.replace(ref, ANY_VERSION, { ...googleToken(), access_token: "at-refreshed" });
    expect(app.googleTokens.load("work")!.access_token).toBe("at-refreshed");
    expect(allowed(app)).toEqual([...EVERY].sort());
    app.googleTokens.remove("work");
    await app.credentials.replace(ref, null, googleToken("rt-newer"));
    expect(allowed(app)).toEqual(without(GOOGLE_SHARED, accountRules("work"), accountRules("home")));
  });

  it.skipIf(process.getuid?.() === 0)("a folder without access keeps the account and every rule", async () => {
    const app = newApp();
    connectAll(app, ["work"]);
    seedRules(app);
    const before = app.rules.list();
    const revoke = vi.fn(async () => {});
    chmodSync(join(dir, "google"), 0o000);
    try {
      expect(() => endedConnection(app, { provider: "google", account: "work" })).toThrow("Nothing was changed");
      await expect(disconnectGoogle(app, "work", revoke)).rejects.toThrow("Nothing was changed");
    } finally { chmodSync(join(dir, "google"), 0o700); }
    expect(revoke).not.toHaveBeenCalled();
    expect(app.rules.list()).toEqual(before);
    expect(app.emailAccounts.get("work")).toBeDefined();
  });

  it.each([["another grant", false], ["a damaged token file", true]])("the port refuses tokens that it cannot match to the account: %s (review 3, M3)", async (_name, damaged) => {
    const app = newApp();
    connectAll(app, ["work"]);
    seedRules(app);
    const file = join(dir, "google", "work.json");
    if (damaged) writeFileSync(file, "broken", { mode: 0o600 });
    const [rules, tokens] = [app.rules.list(), readFileSync(file, "utf8")];
    await expect(app.credentials.replace({ provider: "google", account: "work" }, ANY_VERSION, googleToken("rt-kim"))).rejects.toThrow("Run warden google reconsent work");
    expect(app.rules.list()).toEqual(rules);
    expect(readFileSync(file, "utf8")).toBe(tokens);
  });

  it("another account without its token does not keep the shared rules", () => {
    const app = newApp();
    connectAll(app);
    seedRules(app);
    // An old crash: the token is gone and the account row is still there.
    app.googleTokens.remove("home");
    disconnectIntegration(app, { provider: "google", account: "work" });
    expect(allowed(app)).toEqual(without(GOOGLE_SHARED, accountRules("work"), accountRules("home")));
  });
});

describe("a rule from before a removal (M3)", () => {
  it.each(UPSTREAM)("%s: refuses an allow from before a disconnect or another workspace, and saves a new one", async (provider) => {
    const app = newApp();
    connectAll(app);
    const admin = adminOf(app);
    const target = `${provider}:*`;
    const first = connectionMark(app.db);
    disconnectIntegration(app, { provider });
    await app.credentials.replace({ provider }, null, inWorkspace("ws-a"));
    await expect(admin.rules.create(target, { ...allow(), opened: first })).rejects.toThrow(/changed after this page or request was made/);
    await expect(admin.rules.create(target, allow())).rejects.toThrow(RuleInputError);
    await expect(admin.rules.create(target, { ...allow(), opened: "9999" })).rejects.toThrow(RuleInputError);
    const second = connectionMark(app.db);
    await app.credentials.replace({ provider }, ANY_VERSION, inWorkspace("ws-b"));
    await expect(admin.rules.create(target, { ...allow(), opened: second })).rejects.toThrow(RuleInputError);
    const ask = await admin.rules.create(target, allow({ decision: "ask" }));
    await expect(admin.rules.update(ask.id, { ...allow(), opened: second })).rejects.toThrow(RuleInputError);
    expect(await admin.rules.update(ask.id, { ...allow(), opened: connectionMark(app.db) })).toMatchObject({ decision: "allow" });
    // The other integration had no removal.
    expect(await admin.rules.create(provider === "notion" ? "granola:*" : "notion:*", { ...allow(), opened: first })).toMatchObject({ decision: "allow" });
  });

  it("Google: the removal of one account does not refuse a rule for the other account", async () => {
    const app = newApp();
    connectAll(app);
    const admin = adminOf(app);
    const opened = connectionMark(app.db);
    disconnectIntegration(app, { provider: "google", account: "work" });
    app.emailAccounts.add("work", "sam@work.example", "api");
    await expect(admin.rules.create("email:work:*", { ...allow(), opened })).rejects.toThrow(RuleInputError);
    expect(await admin.rules.create("email:home:*", { ...allow(), opened })).toMatchObject({ decision: "allow" });
    expect(await admin.rules.create("email:*", { ...allow(), opened })).toMatchObject({ decision: "allow" });
  });

  it("a removal with no rule to delete also counts", async () => {
    const app = newApp();
    connectAll(app);
    const opened = connectionMark(app.db);
    disconnectIntegration(app, { provider: "notion" });
    expect(app.rules.list()).toEqual([]);
    app.notionVault.save(inWorkspace("ws-a") as never);
    expect(allowRefusal(app, "notion:*", opened)).toContain("Open the Rules page again");
    expect(allowRefusal(app, "notion:*", connectionMark(app.db))).toBeUndefined();
  });
});

describe("a page or a request from the time of a removal (review 3, M2)", () => {
  /** A second process on the same database file. */
  function twoProcesses() {
    const file = join(dir, "two.db");
    const [cli, web] = [openDb(file), openDb(file)];
    const options = { notionHome: join(dir, "notion"), granolaHome: join(dir, "granola"), superlistHome: join(dir, "superlist"), googleHome: join(dir, "google") };
    const make = (db: typeof cli) => buildApp(testConfig(), db, new StubResolver({}), undefined, { ...options, calendarApiFor: () => new FakeCalendarApi() });
    return { cli: make(cli), web: make(web), close: () => { cli.close(); web.close(); } };
  }
  const REFS = [["notion", { provider: "notion" }], ["granola", { provider: "granola" }], ["superlist", { provider: "superlist" }], ["email", { provider: "google", account: "work" }]] as Array<[string, CredentialRef]>;
  const connectAgain = (app: App, ref: CredentialRef) => ref.provider === "google"
    ? replaceCredentials(app, ref, googleToken("rt-kim"), () => { app.emailAccounts.add("work", "kim@work.example", "api"); app.googleTokens.save("work", googleToken("rt-kim")); })
    : ref.provider === "superlist" ? replaceCredentials(app, ref, superlistOf("hash-b", "conn-b"), () => app.superlistVault.save(superlistOf("hash-b", "conn-b")))
    : replaceCredentials(app, ref, inWorkspace("ws-b"), () => vault(app, ref.provider as "notion" | "granola").save(inWorkspace("ws-b") as never));

  it.each(REFS)("%s: a page that opens during the removal, or before the new connection, saves no allow rule for it", async (source, ref) => {
    const { cli, web, close } = twoProcesses();
    try {
      connectAll(cli, ["work"]);
      // The database has a change already, so the two processes share the counter from the start.
      cli.rules.setOwnerRule("claude", `${source}:*`, "allow");
      const marks: string[] = [];
      const append = cli.audit.append.bind(cli.audit);
      // After Warden counted the change and before the commit: the other process still reads the old connection.
      vi.spyOn(cli.audit, "append").mockImplementation((entry) => { marks.push(connectionMark(web.db)); expect(web.rules.list()).toHaveLength(1); return append(entry); });
      disconnectIntegration(cli, ref);
      expect(marks).toHaveLength(1);
      marks.push(connectionMark(web.db));
      connectAgain(cli, ref);
      const admin = adminOf(web);
      for (const opened of marks) await expect(admin.rules.create(`${source}:*`, { ...allow(), opened })).rejects.toThrow(/changed after this page or request was made/);
      expect(await admin.rules.create(`${source}:*`, { ...allow(), opened: connectionMark(web.db) })).toMatchObject({ decision: "allow" });
    } finally { close(); }
  });

  it("a tool call that started before the removal stores the number of its start, also when it asks after the new connection", async () => {
    const calendar = new FakeCalendarApi();
    const app = newApp({ calendarApiFor: () => calendar });
    connectAll(app, ["work"]);
    app.emailAccounts.setStatus("work", "ok");
    const agent = app.agents.add("claude").agent;
    const ask = () => app.calendar.listEvents({ agent, approver: new FakeApprover("none") }, { calendar: FAMILY, purpose: "Plan the week of the family" });
    const create = app.pending.create.bind(app.pending);
    const old = connectionMark(app.db);
    // The whole replacement happens between the start of the call and its request.
    vi.spyOn(app.pending, "create").mockImplementationOnce((...args) => {
      disconnectIntegration(app, { provider: "google", account: "work" });
      connectAgain(app, { provider: "google", account: "work" });
      return create(...args);
    });
    await ask();
    const request = app.pending.get(app.owner.list()[0]!.id)!;
    expect(request.connections).toBe(old);
    const admin = adminOf(app);
    const target = `gcal:calendar:${FAMILY}`;
    await expect(admin.rules.create(target, { ...allow({ operation: "read" }), opened: request.connections! })).rejects.toThrow(/changed after this page or request was made/);
    expect(app.rules.list()).toEqual([]);
  });

  it("a number that this database never gave counts as no number", () => {
    const app = newApp();
    connectAll(app);
    expect(connectionMark(app.db)).toBe("0");
    // No change yet, so a request of an earlier version of Warden still works.
    expect(allowRefusal(app, "notion:*")).toBeUndefined();
    disconnectIntegration(app, { provider: "notion" });
    connectAgain(app, { provider: "notion" });
    for (const opened of ["", "x", "-1", "1e9", "999", "2026-01-01T00:00:00.000Z"]) expect(allowRefusal(app, "notion:*", opened), opened).toContain("Open the Rules page again");
    expect(allowRefusal(app, "notion:*", connectionMark(app.db))).toBeUndefined();
    expect(allowRefusal(app, "granola:*", "0")).toBeUndefined();
  });
});

describe("two Google connections at the same time (review 3, M3, M4)", () => {
  const WORK: CredentialRef = { provider: "google", account: "work" };

  it.each([["another address", "kim@work.example"], ["the same address", "sam@work.example"]])("a late reconsent stores no token over a later connection with the same ID: %s", (_name, address) => {
    const app = newApp();
    connectAll(app, ["work"]);
    const from = googleConnection(app, app.emailAccounts.get("work")!);
    disconnectIntegration(app, WORK);
    replaceCredentials(app, WORK, googleToken("rt-new"), () => { app.emailAccounts.add("work", address, "api"); app.googleTokens.save("work", googleToken("rt-new")); });
    app.rules.setOwnerRule("claude", "email:*", "allow");
    const save = vi.fn();
    expect(() => replaceCredentials(app, WORK, googleToken("rt-late"), save, from)).toThrow("was disconnected or connected again during this sign-in");
    expect(save).not.toHaveBeenCalled();
    expect(app.googleTokens.load("work")!.refresh_token).toBe("rt-new");
    expect(allowed(app)).toEqual(["email:*"]);
  });

  it("a late reconsent of a removed account stores nothing, and an ordinary one keeps the rules", () => {
    const app = newApp();
    connectAll(app, ["work"]);
    seedRules(app);
    const from = googleConnection(app, app.emailAccounts.get("work")!);
    const save = vi.fn();
    expect(replaceCredentials(app, WORK, googleToken("rt-new"), save, from)).toBe(0);
    expect(save).toHaveBeenCalledTimes(1);
    expect(allowed(app)).toEqual([...EVERY].sort());
    disconnectIntegration(app, WORK);
    expect(() => replaceCredentials(app, WORK, googleToken("rt-late"), save, from)).toThrow("Run warden google list");
    expect(save).toHaveBeenCalledTimes(1);
  });

  /** Runs `between` after the first commit of a new connection for "home", while "work" still shares its rules. */
  function connectHome(app: App, between: () => void) {
    const pragma = app.db.pragma.bind(app.db);
    let commits = 0;
    vi.spyOn(app.db, "pragma").mockImplementation((source, options) => {
      const result = pragma(source, options);
      // durably() restores the setting after each transaction.
      if (/^synchronous = \d/.test(source) && ++commits === 1) between();
      return result;
    });
    const seen: string[][] = [];
    const save = vi.fn(() => { seen.push(allowed(app)); app.emailAccounts.add("home", "sam@home.example", "api"); app.googleTokens.save("home", googleToken("rt-home")); });
    return { seen, save, run: () => replaceCredentials(app, { provider: "google", account: "home" }, googleToken("rt-home"), save) };
  }

  it("a crash in the disconnect of the other account gives its shared rules to no new account", () => {
    const app = newApp();
    connectAll(app, ["work"]);
    seedRules(app);
    const others = kept(app);
    // The crash: the token file is gone, and SQLite brought the account and its rules back.
    const { run, seen } = connectHome(app, () => app.googleTokens.remove("work"));
    expect(run()).toBe((GOOGLE_SHARED.length + 6) * 3);
    // The rules were gone before the account became active.
    expect(seen).toEqual([without(GOOGLE_SHARED, accountRules("work"), accountRules("home"))]);
    expect(app.emailAccounts.get("home")).toBeDefined();
    expect(kept(app)).toBe(others);
  });

  it("an unfinished disconnect of the other account stops the new connection, and no other rule goes", async () => {
    const app = newApp();
    connectAll(app, ["work"]);
    seedRules(app);
    let started: Promise<unknown> | undefined;
    const { run, save } = connectHome(app, () => { started = disconnectGoogle(app, "work", async () => { throw new Error("offline"); }).catch(() => {}); });
    expect(run).toThrow("Run warden google disconnect work first");
    await started;
    expect(save).not.toHaveBeenCalled();
    expect(app.emailAccounts.get("home")).toBeUndefined();
    expect(allowed(app)).toEqual(without(accountRules("home")));
  });

  it("a new account beside a connected one keeps the shared rules", () => {
    const app = newApp();
    connectAll(app, ["work"]);
    seedRules(app);
    const { run, save } = connectHome(app, () => {});
    expect(run()).toBe(9);
    expect(save).toHaveBeenCalledTimes(1);
    expect(allowed(app)).toEqual(without(accountRules("home")));
  });
});

describe("leftover allow rules of an earlier disconnect", () => {
  it("new credentials delete them only while the integration is not connected", () => {
    const app = newApp();
    seedRules(app);
    const others = kept(app);
    const none = () => {};
    expect(replaceCredentials(app, { provider: "notion" }, credentials(), none)).toBe(NOTION.length * 3);
    expect(allowed(app)).toEqual(without(NOTION));
    connectAll(app, ["home"]);
    expect(replaceCredentials(app, { provider: "granola" }, credentials(), none)).toBe(0);
    expect(replaceCredentials(app, { provider: "google", account: "home" }, googleToken(), none)).toBe(0);
    // A new second account: only the old rules with its ID go.
    expect(replaceCredentials(app, { provider: "google", account: "work" }, googleToken(), none)).toBe(9);
    expect(allowed(app)).toEqual(without(NOTION, accountRules("work")));
    expect(kept(app)).toBe(others);
  });
});

describe("the CLI", () => {
  let out: string[]; let err: string[]; let answers: string[];
  let closers: Array<() => Promise<unknown>>;
  let approve: ((url: string) => Promise<unknown>) | undefined;
  const io = { out: (s: string) => { out.push(s); }, err: (s: string) => { err.push(s); }, openUrl: async (url: string) => { await approve?.(url); },
    prompt: async () => { while (!answers.length) await new Promise((r) => setTimeout(r, 10)); return answers.shift()!; } };
  const cli = (...argv: string[]) => runCli(argv, io);
  beforeEach(() => { out = []; err = []; answers = []; closers = []; approve = undefined; });
  afterEach(async () => { for (const close of closers) await close(); delete process.env.GOOGLE_CLIENT_ID; delete process.env.GOOGLE_CLIENT_SECRET; });

  function config(extra = "") {
    mkdirSync(wardenHome(), { recursive: true });
    initHome({ name: "Alex", noTailscale: true }, io);
    const file = join(wardenHome(), "config.yaml");
    writeFileSync(file, readFileSync(file, "utf8") + extra, { mode: 0o600 });
  }
  /** Opens the live files of this test home, as another process does. */
  function inHome<T>(work: (app: App) => T): T {
    const { app } = open();
    try { return work(app); } finally { app.close(); }
  }
  async function google(revokeStatus = 200) {
    const gmail = await startFakeGmail({ profileAddress: "sam@work.example" });
    const oauth = await startFakeOAuth({ email: "sam@work.example", accessToken: gmail.tokenFor("salvor"), revokeStatus });
    closers.push(gmail.close, oauth.close);
    config(["email:", "  google:", `    auth_url: "${oauth.url}/auth"`, `    token_url: "${oauth.url}/token"`, `    revoke_url: "${oauth.url}/revoke"`,
      `    gmail_api: "${gmail.restBase}"`, `    gmail_mcp: "${gmail.mcpUrl}"`, ""].join("\n"));
    process.env.GOOGLE_CLIENT_ID = "cid";
    process.env.GOOGLE_CLIENT_SECRET = "secret";
    return oauth;
  }
  async function signIn(...argv: string[]) {
    out = [];
    const run = cli(...argv, "--paste");
    await vi.waitFor(() => expect(out.some((l) => l.includes("/auth?"))).toBe(true));
    const link = out.find((l) => l.includes("/auth?"))!;
    const state = new URL(link.slice(link.indexOf("http"))).searchParams.get("state")!;
    inHome((app) => app.db.prepare("UPDATE oauth_sessions SET code_verifier = 'good-verifier' WHERE state = ?").run(state));
    answers.push(`http://127.0.0.1:7412/oauth/google/callback?state=${state}&code=good-code`);
    return run;
  }

  it.each([["notion", "Notion", NOTION], ["granola", "Granola", GRANOLA]])("warden %s disconnect deletes the allow rules and says so", async (noun, label, own) => {
    config();
    inHome((app) => { connectAll(app); seedRules(app); });
    expect(await cli(noun, "disconnect"), err.join("\n")).toBe(0);
    expect(out.join("\n")).toContain(`Deleted ${own.length * 3} Always allow rules for ${label}. Deny and ask rules stay.`);
    inHome((app) => {
      expect(allowed(app)).toEqual(without(own));
      expect((noun === "notion" ? app.notionVault : app.granolaVault).exists()).toBe(false);
    });
    // A second run is safe and finds nothing.
    out = [];
    expect(await cli(noun, "disconnect")).toBe(0);
    expect(out.join("\n")).toContain(`No Always allow rules for ${label} to delete.`);
  });

  it("warden google disconnect deletes the rules of one account, then all Google rules with the last account", async () => {
    const oauth = await google();
    inHome((app) => { connectAll(app); seedRules(app); });
    expect(await cli("google", "disconnect", "work"), err.join("\n")).toBe(0);
    expect(oauth.revoked).toEqual(["rt-fictional"]);
    expect(out.join("\n")).toContain('Deleted 9 Always allow rules for the Google account "work". Deny and ask rules stay.');
    expect(out.join("\n")).toContain("Always allow rules that name no account stay, because another Google account is connected.");
    inHome((app) => expect(allowed(app)).toEqual(without(accountRules("work"))));
    out = [];
    expect(await cli("google", "disconnect", "home")).toBe(0);
    expect(out.join("\n")).toContain(`Deleted ${(GOOGLE_SHARED.length + 3) * 3} Always allow rules for Gmail, Google Calendar and Google Drive. Deny and ask rules stay.`);
    inHome((app) => expect(allowed(app)).toEqual(without(GOOGLE_SHARED, accountRules("work"), accountRules("home"))));
  });

  /** A copy of the disk at this moment. After a crash here, the next process finds exactly this. */
  let copies = 0;
  const crashNow = (): string => { const home = join(dir, `crash-${++copies}`); cpSync(wardenHome(), home, { recursive: true }); return home; };
  async function after<T>(home: string, work: (app: App) => T | Promise<T>): Promise<T> {
    const live = process.env.WARDEN_HOME;
    process.env.WARDEN_HOME = home;
    try {
      expect(paths.db(loadConfig()).startsWith(home)).toBe(true);
      const { app } = open();
      try { return await work(app); } finally { app.close(); }
    } finally { process.env.WARDEN_HOME = live; }
  }
  const GOOGLE_ALL = [GOOGLE_SHARED, accountRules("work"), accountRules("home")];
  const START = "0";

  it.each(UPSTREAM)("%s disconnect: a crash keeps the connection with its rules, or leaves no usable rule (M1, M2)", async (provider, own) => {
    config();
    const crashes: string[] = [];
    const before = inHome((app) => {
      connectAll(app);
      seedRules(app);
      const rules = app.rules.list();
      const remove = vault(app, provider).remove.bind(vault(app, provider));
      vi.spyOn(vault(app, provider), "remove").mockImplementation(() => { crashes.push(crashNow()); remove(); crashes.push(crashNow()); });
      disconnectIntegration(app, { provider });
      return rules;
    });
    const [early, late] = crashes as [string, string];
    await after(early, (app) => {
      expect(vault(app, provider).exists()).toBe(true);
      expect(app.rules.list()).toEqual(before);
    });
    await after(late, async (app) => {
      expect(vault(app, provider).exists()).toBe(false);
      await expect(adminOf(app).rules.create(`${provider}:page:x`, allow())).rejects.toThrow(/is not connected/);
      // The next connection gets no old rule, and an old approval cannot make one.
      replaceCredentials(app, { provider }, inWorkspace("ws-a"), () => vault(app, provider).save(inWorkspace("ws-a") as never));
      expect(allowed(app)).toEqual(without(own));
      await expect(adminOf(app).rules.create(`${provider}:*`, { ...allow(), opened: START })).rejects.toThrow(/changed after this page/);
    });
  });

  it.each(UPSTREAM)("%s, another workspace: no crash gives an old or a late rule to the new workspace (M1, M2)", async (provider, own) => {
    config();
    const crashes: string[] = [];
    const before = inHome((app) => {
      connectAll(app);
      vault(app, provider).save(inWorkspace("ws-a") as never);
      seedRules(app);
      const rules = app.rules.list();
      const files = vault(app, provider);
      const remove = files.remove.bind(files);
      vi.spyOn(files, "remove").mockImplementation(() => { crashes.push(crashNow()); remove(); crashes.push(crashNow()); });
      replaceCredentials(app, { provider }, inWorkspace("ws-b"), () => { crashes.push(crashNow()); files.save(inWorkspace("ws-b") as never); crashes.push(crashNow()); });
      return rules;
    });
    expect(crashes).toHaveLength(4);
    await after(crashes[0]!, (app) => {
      expect(vault(app, provider).load()!.workspace!.id).toBe("ws-a");
      expect(app.rules.list()).toEqual(before);
    });
    for (const home of crashes.slice(1, 3)) await after(home, async (app) => {
      expect(vault(app, provider).exists()).toBe(false);
      await expect(adminOf(app).rules.create(`${provider}:*`, { ...allow({ agent: "late" }), opened: connectionMark(app.db) })).rejects.toThrow(/is not connected/);
      replaceCredentials(app, { provider }, inWorkspace("ws-b"), () => vault(app, provider).save(inWorkspace("ws-b") as never));
      expect(allowed(app)).toEqual(without(own));
    });
    for (const home of crashes.slice(1)) await after(home, async (app) => {
      expect(vault(app, provider).load()!.workspace!.id).toBe("ws-b");
      expect(allowed(app)).toEqual(without(own));
      await expect(adminOf(app).rules.create(`${provider}:*`, { ...allow(), opened: START })).rejects.toThrow(/changed after this page/);
    });
  });

  it("another sign-in that finishes between the two steps keeps its connection and its rules", () => {
    config();
    inHome((app) => {
      connectAll(app);
      vault(app, "notion").save(inWorkspace("ws-a") as never);
      const remove = app.notionVault.remove.bind(app.notionVault);
      // The commit of the first step, then the other process.
      const pragma = app.db.pragma.bind(app.db);
      let removed = false;
      vi.spyOn(app.notionVault, "remove").mockImplementation(() => { remove(); removed = true; });
      vi.spyOn(app.db, "pragma").mockImplementation((source, options) => {
        if (removed && !app.db.inTransaction) { removed = false; app.notionVault.save(inWorkspace("ws-c") as never); app.rules.setOwnerRule("claude", "notion:*", "allow"); }
        return pragma(source, options);
      });
      const save = vi.fn();
      expect(() => replaceCredentials(app, { provider: "notion" }, inWorkspace("ws-b"), save)).toThrow("Another sign-in to Notion finished first");
      expect(save).not.toHaveBeenCalled();
      expect(app.notionVault.load()!.workspace!.id).toBe("ws-c");
      expect(allowed(app)).toEqual(["notion:*"]);
    });
  });

  it("the deletion waits for the disk, so a power loss cannot undo it, and the setting comes back (M4)", () => {
    config();
    // A new database file has another default than a file that is already in WAL mode.
    inHome(() => {});
    inHome((app) => {
      connectAll(app);
      seedRules(app);
      // On macOS, only fullfsync makes the drive write its cache.
      const mode = () => ["synchronous", "fullfsync"].map((name) => app.db.pragma(name, { simple: true }));
      app.db.pragma("synchronous = NORMAL");
      expect(mode()).toEqual([1, 0]);
      const seen: unknown[] = [];
      const append = app.audit.append.bind(app.audit);
      vi.spyOn(app.audit, "append").mockImplementation((entry) => { seen.push(mode()); return append(entry); });
      disconnectIntegration(app, { provider: "notion" });
      expect(seen.length).toBeGreaterThan(0);
      for (const setting of seen) expect(setting).toEqual([2, 1]);
      expect(mode()).toEqual([1, 0]);
      // The settings also come back after a failure, and an owner's own fullfsync stays on.
      app.db.pragma("fullfsync = ON");
      vi.spyOn(app.googleTokens, "remove").mockImplementation(() => { throw new Error("disk"); });
      expect(() => disconnectIntegration(app, { provider: "google", account: "work" })).toThrow("disk");
      expect(mode()).toEqual([1, 1]);
    });
  });

  it("a crash during a Google disconnect keeps the rules, and no sign-in gets them before the disconnect finishes (M1, M2)", async () => {
    config();
    const crashes: string[] = [];
    const { app } = open();
    let before: ReturnType<App["rules"]["list"]>;
    try {
      connectAll(app, ["work"]);
      seedRules(app);
      before = app.rules.list();
      const remove = app.googleTokens.remove.bind(app.googleTokens);
      vi.spyOn(app.googleTokens, "remove").mockImplementation((id) => { crashes.push(crashNow()); remove(id); crashes.push(crashNow()); });
      await disconnectGoogle(app, "work", async (tokens) => { expect(tokens!.refresh_token).toBe("rt-fictional"); crashes.push(crashNow()); });
      expect(allowed(app)).toEqual(without(...GOOGLE_ALL));
    } finally { app.close(); }
    expect(crashes).toHaveLength(3);
    // At the revocation, and before the token file goes: nobody knows if Google ended the access.
    for (const home of crashes.slice(0, 2)) await after(home, async (next) => {
      expect(next.rules.list()).toEqual(before);
      expect(next.googleTokens.load("work")).not.toBeNull();
      const save = vi.fn();
      for (const account of ["work", "other"]) {
        expect(() => endedConnection(next, { provider: "google", account })).toThrow("Run warden google disconnect work first");
        expect(() => replaceCredentials(next, { provider: "google", account }, googleToken(), save)).toThrow("did not finish");
      }
      expect(save).not.toHaveBeenCalled();
      // A rule from after the crash goes too.
      next.rules.setOwnerRule("late", "email:work:*", "allow");
      await disconnectGoogle(next, "work", async () => {});
      expect(allowed(next)).toEqual(without(...GOOGLE_ALL));
      expect(endedConnection(next, { provider: "google", account: "work" })).toContain("Left from an earlier connection");
      next.emailAccounts.add("work", "sam@work.example", "api");
      next.googleTokens.save("work", googleToken());
      await expect(adminOf(next).rules.create("email:*", { ...allow(), opened: START })).rejects.toThrow(/changed after this page/);
    });
    // The token file is gone. The account has no access, and a new sign-in deletes the old rules.
    await after(crashes[2]!, async (next) => {
      expect(next.googleTokens.load("work")).toBeNull();
      await expect(adminOf(next).rules.create("email:work:*", allow())).rejects.toThrow(/is not connected/);
      replaceCredentials(next, { provider: "google", account: "work" }, googleToken(), () => next.googleTokens.save("work", googleToken()));
      expect(allowed(next)).toEqual(without(...GOOGLE_ALL));
      expect(endedConnection(next, { provider: "google", account: "work" })).toBeUndefined();
    });
  });

  it.each([["succeeds", false], ["fails", true]])("a Google disconnect that %s late changes nothing for a new connection with the same ID (M3)", async (_name, fails) => {
    config();
    const { app } = open();
    try {
      for (const again of [false, true]) {
        connectAll(app, ["work"]);
        app.rules.setOwnerRule("claude", "email:*", "allow");
        let answer!: () => void;
        const late = disconnectGoogle(app, "work", () => new Promise((resolve, reject) => { answer = () => fails ? reject(new Error("timeout")) : resolve(); }));
        const refused = expect(late).rejects.toThrow(fails ? "timeout" : "Another command already disconnected");
        await disconnectGoogle(app, "work", async () => {});
        expect(allowed(app)).toEqual([]);
        // The new connection of another person, also while its own disconnect waits for Google.
        app.emailAccounts.add("work", "kim@work.example", "api");
        app.googleTokens.save("work", googleToken("rt-kim"));
        app.rules.setOwnerRule("claude", "email:work:*", "allow");
        const before = app.rules.list();
        if (again) await expect(disconnectGoogle(app, "work", async () => { throw new Error("offline"); })).rejects.toThrow("offline");
        answer();
        await refused;
        expect(app.rules.list()).toEqual(before);
        expect(app.emailAccounts.get("work")!.address).toBe("kim@work.example");
        expect(app.googleTokens.load("work")!.refresh_token).toBe("rt-kim");
        await disconnectGoogle(app, "work", async () => {});
      }
    } finally { app.close(); }
  });

  it("warden google reconsent deletes the old allow rules of a removal that did not finish (M4)", async () => {
    await google();
    inHome((app) => { connectAll(app, ["work"]); seedRules(app); app.googleTokens.remove("work"); });
    expect(await signIn("google", "reconsent", "work"), err.join("\n")).toBe(0);
    expect(out.join("\n")).toContain("from an earlier connection");
    inHome((app) => expect(allowed(app)).toEqual(without(GOOGLE_SHARED, accountRules("work"), accountRules("home"))));
  });

  it.each([["the ID is free", false], ["another account has the ID", true]])("warden google reconsent that ends after a disconnect stores nothing: %s (review 3, M3)", async (_name, taken) => {
    const oauth = await google();
    inHome((app) => { connectAll(app, ["work"]); });
    const run = cli("google", "reconsent", "work", "--paste");
    await vi.waitFor(() => expect(out.some((l) => l.includes("/auth?"))).toBe(true));
    const link = out.find((l) => l.includes("/auth?"))!;
    const state = new URL(link.slice(link.indexOf("http"))).searchParams.get("state")!;
    inHome((app) => {
      app.db.prepare("UPDATE oauth_sessions SET code_verifier = 'good-verifier' WHERE state = ?").run(state);
      disconnectIntegration(app, { provider: "google", account: "work" });
      if (!taken) return;
      replaceCredentials(app, { provider: "google", account: "work" }, googleToken("rt-kim"), () => { app.emailAccounts.add("work", "kim@work.example", "api"); app.googleTokens.save("work", googleToken("rt-kim")); });
      app.rules.setOwnerRule("claude", "email:*", "allow");
    });
    answers.push(`http://127.0.0.1:7412/oauth/google/callback?state=${state}&code=good-code`);
    expect(await run).toBe(1);
    expect(err.join("\n")).toContain("was disconnected or connected again during this sign-in");
    // No account uses the new grant, so Warden ends it.
    expect(oauth.revoked).toEqual(["rt-1"]);
    inHome((app) => {
      expect(app.googleTokens.load("work")?.refresh_token).toBe(taken ? "rt-kim" : undefined);
      expect(allowed(app)).toEqual(taken ? ["email:*"] : []);
    });
  });

  it("a failed revocation keeps the account and every rule, and a sign-in waits until the disconnect finishes", async () => {
    await google(503);
    const before = inHome((app) => { connectAll(app); seedRules(app); return app.rules.list(); });
    expect(await cli("google", "disconnect", "work")).toBe(1);
    inHome((app) => { expect(app.rules.list()).toEqual(before); expect(app.emailAccounts.get("work")).toBeDefined(); });
    // Both commands stop before the sign-in page.
    for (const argv of [["reconsent", "work"], ["connect", "kim@other.example", "--id", "other"]]) {
      out = []; err = [];
      expect(await cli("google", ...argv, "--paste")).toBe(1);
      expect(err.join("\n")).toContain("Run warden google disconnect work first");
      expect(out.join("\n")).not.toContain("/auth?");
    }
    inHome((app) => expect(app.rules.list()).toEqual(before));
  });

  it.each([["no JSON", "broken"], ["invalid contents", JSON.stringify({ access_token: "at-fictional" })]])("a failed revocation and then a damaged token file (%s): the disconnect finishes, and new sign-ins work", async (_name, damaged) => {
    const oauth = await google(503);
    inHome((app) => { connectAll(app, ["work", "home"]); app.db.prepare("UPDATE email_accounts SET address = 'kim@home.example' WHERE id = 'work'").run();
      app.db.prepare("UPDATE email_accounts SET address = 'sam@work.example' WHERE id = 'home'").run(); seedRules(app); });
    expect(await cli("google", "disconnect", "work")).toBe(1);
    expect(oauth.revoked).toEqual(["rt-fictional"]);
    const file = join(paths.googleDir(), "work.json");
    writeFileSync(file, damaged, { mode: 0o600 });
    out = []; err = [];
    expect(await cli("google", "disconnect", "work"), err.join("\n")).toBe(0);
    // Google got no second request, and Warden does not say that the access ended.
    expect(oauth.revoked).toEqual(["rt-fictional"]);
    expect(out.join("\n")).toContain('Disconnected "work".');
    expect(out.join("\n")).not.toContain("revoked");
    expect(err.join("\n")).toContain("could not revoke its access at Google. Remove Warden's access in your Google account");
    expect(out.join("\n")).toContain('Deleted 9 Always allow rules for the Google account "work". Deny and ask rules stay.');
    expect(existsSync(file)).toBe(false);
    inHome((app) => { expect(app.emailAccounts.get("work")).toBeUndefined(); expect(allowed(app)).toEqual(without(accountRules("work"))); });
    // The other account signs in again. Then it goes, and the first ID connects again.
    expect(await signIn("google", "reconsent", "home"), err.join("\n")).toBe(0);
    inHome((app) => { expect(app.googleTokens.load("home")!.refresh_token).toBe("rt-1"); disconnectIntegration(app, { provider: "google", account: "home" }); });
    expect(await signIn("google", "connect", "sam@work.example", "--id", "work"), err.join("\n")).toBe(0);
    inHome((app) => { expect(app.googleTokens.load("work")!.refresh_token).toBe("rt-1"); expect(allowed(app)).toEqual(without(GOOGLE_SHARED, accountRules("work"), accountRules("home"))); });
  });

  it.skipIf(process.getuid?.() === 0)("a token file without access stops the disconnect, also after a failed revocation, and nothing changes", async () => {
    const oauth = await google(503);
    const before = inHome((app) => { connectAll(app, ["work"]); seedRules(app); return app.rules.list(); });
    expect(await cli("google", "disconnect", "work")).toBe(1);
    const file = join(paths.googleDir(), "work.json");
    chmodSync(file, 0o000);
    err = [];
    try {
      expect(await cli("google", "disconnect", "work")).toBe(1);
      expect(err.join("\n")).toContain("(EACCES). Nothing was changed");
    } finally { chmodSync(file, 0o600); }
    expect(oauth.revoked).toEqual(["rt-fictional"]);
    inHome((app) => { expect(app.rules.list()).toEqual(before); expect(app.emailAccounts.get("work")).toBeDefined(); expect(app.googleTokens.load("work")).not.toBeNull(); });
  });

  it("warden google reconsent, path and check keep every rule", async () => {
    await google();
    const before = inHome((app) => { connectAll(app, ["work"]); seedRules(app); return app.rules.list(); });
    expect(await signIn("google", "reconsent", "work"), err.join("\n")).toBe(0);
    await cli("google", "path", "work", "mcp");
    await cli("google", "check", "work");
    inHome((app) => { expect(app.googleTokens.load("work")!.refresh_token).toBe("rt-1"); expect(app.rules.list()).toEqual(before); });
  });

  it("warden google connect deletes leftover allow rules before the account becomes active", async () => {
    await google();
    inHome((app) => seedRules(app));
    expect(await signIn("google", "connect", "sam@work.example", "--id", "work"), err.join("\n")).toBe(0);
    expect(out.join("\n")).toContain("from an earlier connection");
    inHome((app) => {
      expect(app.emailAccounts.get("work")).toBeDefined();
      expect(allowed(app)).toEqual(without(GOOGLE_SHARED, accountRules("work"), accountRules("home")));
    });
  });

  it("a first sign-in to Notion deletes leftover allow rules, and a repeated sign-in keeps the rules", async () => {
    const fake = await startFakeNotion();
    closers.push(fake.close); approve = (url) => fake.approve(url);
    config(`notion: { mcp_url: "${fake.mcpUrl}" }\n`);
    inHome((app) => seedRules(app));
    expect(await cli("notion", "connect"), err.join("\n")).toBe(0);
    expect(out.join("\n")).toContain(`Deleted ${NOTION.length * 3} Always allow rules for Notion from an earlier connection.`);
    inHome((app) => { expect(allowed(app)).toEqual(without(NOTION)); app.rules.setOwnerRule("claude", "notion:*", "allow"); });
    out = [];
    expect(await cli("notion", "connect")).toBe(0);
    expect(await cli("notion", "check")).toBe(0);
    expect(out.join("\n")).not.toContain("Always allow rules");
    inHome((app) => expect(allowed(app)).toContain("notion:*"));
  });

  it("a first sign-in to Granola deletes leftover allow rules, and a repeated sign-in keeps the rules", async () => {
    const fake = await startFakeGranola();
    closers.push(fake.close); approve = (url) => fake.approve(url);
    config(`granola: { mcp_url: "${fake.mcpUrl}" }\n`);
    inHome((app) => seedRules(app));
    expect(await cli("granola", "connect"), err.join("\n")).toBe(0);
    expect(out.join("\n")).toContain(`Deleted ${GRANOLA.length * 3} Always allow rules for Granola from an earlier connection.`);
    inHome((app) => { expect(allowed(app)).toEqual(without(GRANOLA)); app.rules.setOwnerRule("claude", "granola:*", "allow"); });
    expect(await cli("granola", "connect")).toBe(0);
    inHome((app) => expect(allowed(app)).toContain("granola:*"));
    expect(existsSync(join(wardenHome(), "granola", "credentials.enc"))).toBe(true);
  });

  it.each(UPSTREAM)("warden %s connect to another workspace deletes the rules, and a refused sign-in keeps them (M1, M5)", async (noun, own) => {
    const opts = { workspaceId: "ws-a" };
    const fake = noun === "notion" ? await startFakeNotion(opts) : await startFakeGranola(opts);
    closers.push(fake.close); approve = (url) => fake.approve(url);
    config(`${noun}: { mcp_url: "${fake.mcpUrl}" }\n`);
    expect(await cli(noun, "connect"), err.join("\n")).toBe(0);
    const before = inHome((app) => { seedRules(app); return app.rules.list(); });
    // The same workspace, and then a sign-in that the owner refuses.
    expect(await cli(noun, "connect")).toBe(0);
    approve = (url) => fake.approve(url, (redirect) => { redirect.searchParams.delete("code"); redirect.searchParams.set("error", "access_denied"); });
    opts.workspaceId = "ws-b";
    expect(await cli(noun, "connect")).toBe(1);
    inHome((app) => expect(app.rules.list()).toEqual(before));
    approve = (url) => fake.approve(url);
    out = [];
    expect(await cli(noun, "connect"), err.join("\n")).toBe(0);
    expect(out.join("\n")).toContain(`Deleted ${own.length * 3} Always allow rules for`);
    inHome((app) => expect(allowed(app)).toEqual(without(own)));
  });
});
