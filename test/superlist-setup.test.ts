import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp, type App } from "../src/app.js";
import { runCli } from "../src/cli.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db.js";
import { createWebFetchHandler } from "../src/handlers/web.js";
import { buildMcpServer } from "../src/mcp/server.js";
import { LOCAL_TENANT } from "../src/ports/auth.js";
import { LocalConfigProvider } from "../src/ports/config.js";
import { RuleStore } from "../src/rules.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { PendingStore } from "../src/pending.js";
import { connectSuperlist } from "../src/superlist/connect.js";
import { SuperlistSource } from "../src/superlist/source.js";
import { SuperlistVault } from "../src/superlist/credentials.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import { headline } from "../src/web/activity.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import { connectionsPage } from "../src/web/pages.js";
import { RuleChanges, RuleInputError } from "../src/web/rule-changes.js";
import { kindOf, resolveTarget } from "../src/web/targets.js";
import { ruleSentence, targetPhrase } from "../src/web/words.js";
import { makeApp, StubResolver } from "./helpers.js";
import { ACME, CLIENTS, HOME, startFakeSuperlist } from "./helpers/fake-superlist.js";

const list = (id: string) => `superlist:list:${id}`;
const TITLE = "Send Priya Example the signed offer";
let home: string;
let fake: Awaited<ReturnType<typeof startFakeSuperlist>>;
let out: string[];
let err: string[];
const apps: App[] = [];
const cli = (...argv: string[]) => runCli(argv, { out: (s) => out.push(s), err: (s) => err.push(s), openUrl: async (url) => { await fake.approve(url); } });
const file = (name: string) => join(home, "superlist", name);
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "warden-superlist-cli-"));
  process.env.WARDEN_HOME = home;
  out = []; err = [];
  fake = await startFakeSuperlist();
  writeFileSync(join(home, "config.yaml"), `bind: ["127.0.0.1"]\nsubject: { name: "Alex" }\nsuperlist: { mcp_url: "${fake.mcpUrl}" }\n`, { mode: 0o600 });
});
afterEach(async () => { for (const app of apps.splice(0)) app.close(); delete process.env.WARDEN_HOME; await fake.close(); rmSync(home, { recursive: true, force: true }); });

/** The app of this home, as the service opens it. */
function open(): App {
  const app = buildApp(loadConfig(), openDb(join(home, "warden.db")), new StubResolver({}), undefined, { superlistHome: join(home, "superlist"), whatsappEnabled: () => false });
  apps.push(app);
  return app;
}
/** The web app of the owner over this app. */
function pages(app: App, extra: object = {}) {
  const own = localAdmin(app, { settings: new LocalConfigProvider(join(home, "config.yaml")), webTokenPath: join(home, "web-token"), chain: {} });
  const host = "owner.warden.example";
  const handler = createWebFetchHandler(app, { tenant: LOCAL_TENANT, ownerAuth: { authenticate: async () => ({ tenant: LOCAL_TENANT, user: "sam", csrf: "c".repeat(43) }) },
    admin: own.admin, assets: new DiskAssetManifest(), originPolicy: new WebOriginPolicy(new Set([host])), ...extra } as never);
  return { get: (path: string) => handler(new Request(`https://${host}${path}`, { headers: { host } })), close: () => own.close() };
}
const NO_NOTION = { state: "not_connected" as const, workspace: null, tools: 0, hidden: [], changed: [], reviewedAt: null };
const VIEW = { whatsapp: { ok: false as const, cause: "not_configured" as const, detail: "" }, accounts: [], calendar: [], drive: [], notion: NO_NOTION, agents: [] };

describe("warden superlist", () => {
  it("connect signs in with PKCE as a public client, and stores the sign-in encrypted in private files", async () => {
    expect(await cli("superlist", "connect")).toBe(0);
    expect(fake.registrations).toHaveLength(1);
    expect(fake.registrations[0]).toMatchObject({ token_endpoint_auth_method: "none" });
    const stored = new SuperlistVault(join(home, "superlist")).load()!;
    expect(stored.resource).toBe(fake.mcpUrl);
    expect(stored.fingerprint?.tools).toHaveProperty("add_task");
    const sealed = readFileSync(file("credentials.enc"), "utf8");
    for (const secret of [stored.tokens.access_token, stored.tokens.refresh_token, stored.client.client_id]) expect(sealed).not.toContain(secret);
    for (const name of ["credentials.enc", "key"]) expect(statSync(file(name)).mode & 0o777).toBe(0o600);
    expect([...out, ...err].join("\n")).not.toMatch(/sat-|srt-|code-/);
    expect(out.join("\n")).toContain("Each new task asks you");
    // Another connector cannot open the file, and it has no secret in plain text.
    expect(await cli("doctor", "superlist")).toBe(0);
    expect(out.at(-1)).toMatch(/superlist.*connected/);
  });

  it("connect is also a choice of warden connect, and an unknown flag changes nothing", async () => {
    expect(await cli("connect", "superlist")).toBe(0);
    expect(existsSync(file("credentials.enc"))).toBe(true);
    expect(await cli("superlist", "connect", "--force")).toBe(1);
    expect(await cli("superlist", "disconnect", "now")).toBe(1);
    expect(existsSync(file("credentials.enc"))).toBe(true);
    expect(await cli("superlist", "nothing")).toBe(1);
  });

  it("check finds a changed tool, and pins it only with --accept", async () => {
    expect(await cli("superlist", "check")).toBe(1); // not connected
    await cli("superlist", "connect");
    expect(await cli("superlist", "check")).toBe(0);
    expect(out.join("\n")).toContain("Not offered to agents: whoami, update_task, complete_task, delete_task, assign_task, share_list");
    fake.state.schema = "v2";
    err = [];
    expect(await cli("superlist", "check")).toBe(1);
    expect(err.join("\n")).toContain("Changed since the pin: search");
    expect(await cli("superlist", "check", "--accept")).toBe(0);
    expect(await cli("superlist", "check")).toBe(0);
    expect(open().audit.tail(5).map((t) => t.entry).find((e) => e.tool_change)).toMatchObject({ tool_change: { upstream: "superlist", changed: ["search"], auto_accepted: false } });
  });

  it("disconnect deletes every Superlist allow rule, keeps deny and ask, clears open requests and deletes the sign-in", async () => {
    await cli("superlist", "connect");
    const app = open();
    const { agent, token } = app.agents.add("bot", { approvalMode: "owner" });
    const ctx = { agent, approver: { path: "elicitation", request: async () => ({ kind: "pending" }) }, isAuthorized: () => app.agents.verify(token) !== null } as never;
    // From the web form, from another agent, and an old grant.
    const changes = new RuleChanges(app.db, app.rules, app.audit);
    changes.create("superlist:inbox", { agent: "bot", decision: "allow", operation: "create", note: "" });
    changes.create("superlist:*", { agent: "*", decision: "allow", operation: "*", note: "" });
    app.rules.setOwnerRule("other", list(ACME), "allow", "read");
    app.db.prepare("INSERT INTO rules (agent, resource, decision, source, created_at, operation) VALUES ('old', ?, 'allow', 'grant', '2026-01-01T00:00:00Z', '*')").run(list(HOME));
    changes.create(list(HOME), { agent: "*", decision: "deny", operation: "*", note: "" });
    changes.create(list(ACME), { agent: "bot", decision: "ask", operation: "read", note: "" });
    changes.create("notion:*", { agent: "bot", decision: "allow", operation: "read", note: "" });
    const create = (title: string) => app.superlist.run(ctx, { purpose: `Add ${TITLE}`, task_id: TITLE }, { tool: "superlist_create_task", title, list_uuid: ACME });
    const waiting = (await create(TITLE)).pending!.request_id;
    const approved = (await create(`${TITLE} again`)).pending!.request_id;
    app.owner.decide(approved, "allow_once");
    out = [];
    expect(await cli("superlist", "disconnect")).toBe(0);
    expect(out[0]).toBe("Superlist credentials deleted. Allow rules removed: 4. Open requests closed: 2. Your Deny and Ask rules stay.");
    expect(existsSync(file("credentials.enc"))).toBe(false);
    expect(app.rules.list().map((r) => [r.agent, r.resource, r.decision]).sort()).toEqual([["*", list(HOME), "deny"], ["bot", list(ACME), "ask"], ["bot", "notion:*", "allow"]].sort());
    expect(app.audit.tail(20).filter((t) => t.entry.rule?.action === "delete").map((t) => t.entry.rule!.before!.resource).sort())
      .toEqual(["superlist:*", "superlist:inbox", list(ACME), list(HOME)].sort());
    expect(JSON.stringify(app.db.prepare("SELECT * FROM pending_requests").all())).not.toContain(TITLE);
    expect(JSON.stringify(app.audit.tail(200))).not.toContain(TITLE);
    for (const id of [waiting, approved]) expect((await app.superlist.resume(ctx, id)).superlist).toBeNull();
    expect(fake.made).toHaveLength(0);
    expect(app.superlistStatus()).toEqual({ state: "not_connected" });
    // A second run, and a run with no sign-in, also succeed.
    expect(await cli("superlist", "disconnect")).toBe(0);
  });

  describe("a second sign-in (review B2)", () => {
    const OTHER = "00000000-0000-4000-8000-0000000000b2";
    /** Account A, an allow and a deny rule, one request that waits and one that the owner approved. */
    async function withAccountA() {
      await cli("superlist", "connect");
      const app = open();
      const { agent, token } = app.agents.add("bot", { approvalMode: "owner" });
      const ctx = { agent, approver: { path: "elicitation", request: async () => ({ kind: "pending" }) }, isAuthorized: () => app.agents.verify(token) !== null } as never;
      const create = () => app.superlist.run(ctx, { purpose: "Add a fictional commitment" }, { tool: "superlist_create_task", title: TITLE });
      const ids = [(await create()).pending!.request_id, (await create()).pending!.request_id];
      app.owner.decide(ids[0]!, "allow_once");
      app.rules.setOwnerRule("bot", "superlist:inbox", "allow", "create");
      app.rules.setOwnerRule("bot", list(HOME), "deny");
      out = [];
      return { app, ctx, create, ids };
    }
    const content = (app: App) => JSON.stringify(app.db.prepare("SELECT * FROM pending_requests").all());

    it("to another account deletes the allow rules and closes the requests, and keeps the deny rules", async () => {
      const { app, ctx, create, ids } = await withAccountA();
      fake.state.account = OTHER;
      expect(await cli("superlist", "connect")).toBe(0);
      expect(out.join("\n")).toContain("Allow rules removed: 1. Open requests closed: 2. Your Deny and Ask rules stay.");
      expect(app.rules.list().map((r) => [r.resource, r.decision])).toEqual([[list(HOME), "deny"]]);
      expect(content(app)).not.toContain(TITLE);
      for (const id of ids) expect((await app.superlist.resume(ctx, id)).superlist).toBeNull();
      expect(fake.made).toHaveLength(0);
      // The new account starts with a question.
      expect((await create()).pending).not.toBeNull();
    });

    it("to the same account keeps the rules and the approvals", async () => {
      const { app, ctx, ids } = await withAccountA();
      expect(await cli("connect", "superlist")).toBe(0);
      expect(out.join("\n")).not.toContain("Allow rules removed");
      expect(app.rules.list()).toHaveLength(2);
      expect((await app.superlist.resume(ctx, ids[0]!)).superlist?.created).toBeTruthy();
    });

    it("counts as another account when Superlist does not say who it is", async () => {
      fake.state.account = null;
      const { app } = await withAccountA();
      expect(await cli("superlist", "connect")).toBe(0);
      expect(app.rules.list().map((r) => r.decision)).toEqual(["deny"]);
      expect(content(app)).not.toContain(TITLE);
    });

    it("stores no sign-in when the cleanup fails", async () => {
      const { app } = await withAccountA();
      const before = new SuperlistVault(join(home, "superlist")).load()!.connection;
      fake.state.account = OTHER;
      const fail = vi.spyOn(PendingStore.prototype, "closeAll").mockImplementation(() => { throw new Error("database is locked"); });
      expect(await cli("superlist", "connect")).toBe(1);
      expect(err.join("\n")).toContain("database is locked");
      fail.mockRestore();
      // The end of the old connection is one transaction, so the old account keeps its sign-in, its rules and its requests.
      expect(new SuperlistVault(join(home, "superlist")).load()!.connection).toBe(before);
      expect(app.rules.list()).toHaveLength(2);
      expect(content(app)).toContain(TITLE);
      // The next sign-in cleans up.
      expect(await cli("superlist", "connect")).toBe(0);
      expect(app.rules.list().map((r) => r.decision)).toEqual(["deny"]);
      expect(content(app)).not.toContain(TITLE);
    });

    it("deletes the rules and the requests that a power loss left without a sign-in", async () => {
      const { app } = await withAccountA();
      new SuperlistVault(join(home, "superlist")).remove();
      expect(await cli("superlist", "connect")).toBe(0);
      expect(out.join("\n")).toContain("Allow rules removed: 1. Open requests closed: 2.");
      expect(app.rules.list().map((r) => r.decision)).toEqual(["deny"]);
      expect(content(app)).not.toContain(TITLE);
      expect(JSON.stringify(app.audit.tail(200))).not.toContain(TITLE);
    });

    it("an approval for one connection never reaches another one, also when no cleanup ran", async () => {
      const { app, ctx, ids } = await withAccountA();
      fake.state.account = OTHER;
      await connectSuperlist({ mcpUrl: fake.mcpUrl, vault: new SuperlistVault(join(home, "superlist")), store: (_credentials, save) => save(), out: () => undefined, openUrl: async (url) => { await fake.approve(url); } });
      const r = await app.superlist.resume(ctx, ids[0]!);
      expect(r.superlist).toBeNull();
      expect(r.message).toContain("connection changed");
      expect(fake.made).toHaveLength(0);
    });

    it("during a call sends no task to the new account, and leaves no text behind", async () => {
      const { app, ctx, ids } = await withAccountA();
      const send = SuperlistSource.prototype.create;
      // The owner connects another account right after Warden claimed the approval.
      const late = vi.spyOn(SuperlistSource.prototype, "create").mockImplementation(async function (this: SuperlistSource, ...args) {
        fake.state.account = OTHER;
        expect(await cli("superlist", "connect")).toBe(0);
        return send.apply(this, args);
      });
      const r = await app.superlist.resume(ctx, ids[0]!);
      late.mockRestore();
      expect(r.superlist).toBeNull();
      expect(fake.madeIn).toEqual([]);
      expect(content(app)).not.toContain(TITLE);
      expect(app.pending.get(ids[0]!)!.items[0]!.state).toBe("denied");
    });

    it("that ends during the first tool check of another sign-in keeps its own tokens and pin (review 4 m1)", async () => {
      const vault = new SuperlistVault(join(home, "superlist"));
      let late = false;
      await expect(connectSuperlist({ mcpUrl: fake.mcpUrl, vault, store: (_credentials, save) => save(), out: () => undefined, openUrl: async (url) => { await fake.approve(url); },
        fetchImpl: async (input, init) => {
          const response = await fetch(input, init);
          if (typeof init?.body === "string" && init.body.includes('"tools/list"')) {
            late = true;
            vault.save({ ...vault.load()!, account: "hash-b", connection: "conn-b" });
          }
          return response;
        } })).rejects.toThrow("The Superlist connection changed.");
      expect(late).toBe(true);
      expect(vault.load()).toMatchObject({ connection: "conn-b", fingerprint: null });
    });

    it("the web pages have no second way to connect: Connect and Reconnect show the same command", async () => {
      const app = open();
      const web = pages(app);
      try { expect(await (await web.get("/connections")).text()).toContain("warden superlist connect"); } finally { web.close(); }
      const broken = connectionsPage({ ...VIEW, superlist: { state: "unreadable" } } as never, Date.now(), "csrf").html;
      expect(broken).toContain("warden superlist connect");
      expect(broken).toContain("For another account, Warden deletes every rule that allows Superlist");
      expect(broken).not.toMatch(/<form[^>]*superlist/);
    });
  });

  it.each(["invalidate", "update", "refresh"] as const)("a disconnect in another process during %s is not undone (review 4 M2)", async (step) => {
    await cli("superlist", "connect");
    const app = open();
    const vault = app.superlistVault;
    if (step === "refresh") vault.update({ tokens: { ...vault.load()!.tokens, expires_at: 0 } });
    // The other process takes the write lock as disconnectIntegration does, and deletes the files before it commits.
    const [go, done] = [join(home, "go"), join(home, "done")];
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import Database from "better-sqlite3";
      import { existsSync, rmSync, writeFileSync } from "node:fs";
      const [db, go, done, ...files] = process.argv.slice(1);
      const open = new Database(db);
      open.pragma("busy_timeout = 10000");
      console.log("ready");
      while (!existsSync(go)) await new Promise((r) => setTimeout(r, 5));
      open.transaction(() => { for (const file of files) rmSync(file); }).immediate();
      writeFileSync(done, "");`, join(home, "warden.db"), go, done, file("credentials.enc"), file("key")], { stdio: ["ignore", "pipe", "inherit"] });
    const exit = once(child, "exit");
    await once(child.stdout!, "data");
    const save = vault.save.bind(vault);
    let early: boolean | undefined;
    // The vault has read the credentials and did not save them yet. The disconnect must wait for the save.
    vi.spyOn(vault, "save").mockImplementationOnce((credentials) => {
      writeFileSync(go, "");
      for (let i = 0; i < 25 && !existsSync(done); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      early = existsSync(done);
      save(credentials);
    });
    if (step === "invalidate") vault.invalidate();
    else if (step === "update") vault.update({ fingerprint: null });
    else await vault.fresh();
    expect(await exit).toEqual([0, null]);
    expect(early).toBe(false);
    expect(vault.exists()).toBe(false);
  });

  it("disconnect closes the approved request of a removed agent, and stops with the error when it cannot (review M3)", async () => {
    await cli("superlist", "connect");
    const app = open();
    const { agent, token } = app.agents.add("bot", { approvalMode: "owner" });
    const ctx = { agent, approver: { path: "elicitation", request: async () => ({ kind: "pending" }) }, isAuthorized: () => app.agents.verify(token) !== null } as never;
    const id = (await app.superlist.run(ctx, { purpose: "Add a fictional commitment" }, { tool: "superlist_create_task", title: TITLE })).pending!.request_id;
    app.owner.decide(id, "allow_once");
    app.rules.setOwnerRule("*", "superlist:inbox", "allow", "create");
    // As a Warden from before version 8 removed an agent: its request stays open. Now the removal ends it (PendingStore.endAgent).
    app.db.prepare("DELETE FROM agents WHERE id = 'bot'").run();
    const fail = vi.spyOn(PendingStore.prototype, "closeAll").mockImplementation(() => { throw new Error("database is locked"); });
    expect(await cli("superlist", "disconnect")).toBe(1);
    expect(err.join("\n")).toContain("database is locked");
    fail.mockRestore();
    expect(existsSync(file("credentials.enc"))).toBe(true);
    expect(app.rules.list()).toHaveLength(1);
    expect(await cli("superlist", "disconnect")).toBe(0);
    expect(out.join("\n")).toContain("Allow rules removed: 1. Open requests closed: 1.");
    expect(JSON.stringify(app.db.prepare("SELECT * FROM pending_requests").all())).not.toContain(TITLE);
  });

  it("a request whose first lookup ends after the disconnect is not stored (review 3 M3)", async () => {
    await cli("superlist", "connect");
    const app = open();
    const { agent, token } = app.agents.add("bot", { approvalMode: "owner" });
    const ctx = { agent, approver: { path: "elicitation", request: async () => ({ kind: "pending" }) }, isAuthorized: () => app.agents.verify(token) !== null } as never;
    for (const request of [{ tool: "superlist_create_task", title: TITLE, list_uuid: ACME }, { tool: "superlist_get_list", list_uuid: ACME }] as const) {
      await cli("superlist", "connect");
      let code: number | undefined;
      fake.state.onCall = async (tool) => { if (tool !== "get_list") return; fake.state.onCall = undefined; code = await cli("superlist", "disconnect"); };
      const r = await app.superlist.run(ctx, { purpose: "Add a fictional commitment" }, request);
      expect(code).toBe(0);
      expect(r).toMatchObject({ status: "not_available", superlist: null, pending: null });
      expect(app.db.prepare("SELECT id FROM pending_requests").all()).toEqual([]);
    }
  });

  /** The owner approves one Inbox task of an agent. */
  async function approvedTask() {
    await cli("superlist", "connect");
    const app = open();
    const { agent, token } = app.agents.add("bot", { approvalMode: "owner" });
    const ctx = { agent, approver: { path: "elicitation", request: async () => ({ kind: "pending" }) }, isAuthorized: () => app.agents.verify(token) !== null } as never;
    const id = (await app.superlist.run(ctx, { purpose: `Add ${TITLE}`, task_id: TITLE }, { tool: "superlist_create_task", title: TITLE, notes: "Fictional notes" })).pending!.request_id;
    app.owner.decide(id, "allow_once");
    return { app, id, resume: () => app.superlist.resume(ctx, id), requests: () => JSON.stringify([app.db.prepare("SELECT * FROM pending_requests").all(), app.db.prepare("SELECT * FROM pending_items").all()]) };
  }

  it.each(["ok", "lost", "refused"] as const)("disconnect clears the text of a task that Warden sends now, and keeps its claim (review 4 M2, %s)", async (mode) => {
    const { app, id, resume, requests } = await approvedTask();
    fake.state.add = mode;
    let during: { code: number; text: string; items: unknown; writes: unknown } | undefined;
    fake.state.onAdd = async () => {
      expect(requests()).toContain(TITLE);
      const code = await cli("superlist", "disconnect");
      during = { code, text: requests(), items: app.pending.get(id)!.items[0]!.state, writes: app.db.prepare("SELECT state FROM write_executions").all() };
    };
    const first = await resume();
    expect(during).toMatchObject({ code: 0, items: "delivered", writes: [{ state: "intent" }] });
    for (const text of [during!.text, requests()]) { expect(text).not.toContain(TITLE); expect(text).not.toContain("Fictional notes"); }
    expect(JSON.stringify(app.audit.tail(200))).not.toContain(TITLE);
    expect(app.db.prepare("SELECT state FROM write_executions").all()).toEqual([{ state: { ok: "succeeded", lost: "outcome_unknown", refused: "failed_before_send" }[mode] }]);
    if (mode === "ok") expect(first.superlist?.created).toBeTruthy();
    else expect(first.superlist).toBeNull();
    // The same request never makes a second task, also after a new sign-in.
    fake.state.onAdd = undefined;
    fake.state.add = "ok";
    await cli("superlist", "connect");
    const again = await resume();
    expect(again.superlist).toBeNull();
    expect(again.message).toMatch({ ok: /already done/, lost: /Do not submit it again/, refused: /did not approve/ }[mode]);
    expect(fake.made).toHaveLength(mode === "refused" ? 0 : 1);
  });

  it("disconnect removes the sign-in and the requests together, or nothing (review 3 M3)", async () => {
    await cli("superlist", "connect");
    const app = open();
    app.rules.setOwnerRule("*", "superlist:inbox", "allow", "create");
    const fail = vi.spyOn(SuperlistVault.prototype, "remove").mockImplementation(() => { throw new Error("read-only folder"); });
    expect(await cli("superlist", "disconnect")).toBe(1);
    fail.mockRestore();
    expect(app.rules.list()).toHaveLength(1);
    expect(existsSync(file("credentials.enc"))).toBe(true);
    // The sign-in goes while the database is locked, so no other process can store a request between the two.
    const remove = SuperlistVault.prototype.remove;
    const locked = vi.spyOn(SuperlistVault.prototype, "remove").mockImplementation(function (this: SuperlistVault) {
      app.db.pragma("busy_timeout = 0");
      expect(() => app.db.exec("BEGIN IMMEDIATE")).toThrow(/locked/);
      remove.call(this);
    });
    expect(await cli("superlist", "disconnect")).toBe(0);
    expect(locked).toHaveBeenCalledTimes(1);
    locked.mockRestore();
  });

  it("a sign-in for one address is never sent to another one", async () => {
    await cli("superlist", "connect");
    const other = await startFakeSuperlist();
    try {
      writeFileSync(join(home, "config.yaml"), `bind: ["127.0.0.1"]\nsubject: { name: "Alex" }\nsuperlist: { mcp_url: "${other.mcpUrl}" }\n`, { mode: 0o600 });
      const seen = vi.spyOn(globalThis, "fetch");
      expect(await cli("superlist", "check")).toBe(1);
      expect(err.at(-1)).toContain("another address");
      const app = open();
      const { agent, token } = app.agents.add("bot");
      const r = await app.superlist.run({ agent, approver: { path: "elicitation", request: async () => ({ kind: "pending" }) }, isAuthorized: () => app.agents.verify(token) !== null } as never, { purpose: "Read" }, { tool: "superlist_inbox" });
      expect(r.superlist).toBeNull();
      expect(seen.mock.calls.filter(([url]) => String(url).startsWith(other.base))).toEqual([]);
      seen.mockRestore();
    } finally { await other.close(); }
  });
});

describe("the MCP tools", () => {
  async function connected(app: App) {
    const { agent } = app.agents.add("bot", { chatApproval: true });
    const server = buildMcpServer(app, loadConfig(), agent);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(b), client.connect(a)]);
    return client;
  }

  it("an open session that asks for an Inbox task right after the disconnect stores nothing and asks nobody (review 4 M1)", async () => {
    await cli("superlist", "connect");
    const app = open();
    const client = await connected(app);
    try {
      expect(await cli("superlist", "disconnect")).toBe(0);
      const run = vi.spyOn(app.superlist, "run");
      const r = await client.callTool({ name: "superlist_create_task", arguments: { purpose: "Add a fictional commitment", title: TITLE, notes: "Fictional notes" } });
      // The session still has the tool, so the call reaches the flow.
      expect(run).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(r)).toContain("not_available");
      expect(app.db.prepare("SELECT id FROM pending_requests").all()).toEqual([]);
      expect(app.owner.list()).toEqual([]);
    } finally { await client.close(); }
  });

  it("an Inbox task whose sign-in goes during the call is not stored (review 4 M1)", async () => {
    await cli("superlist", "connect");
    const app = open();
    const { agent } = app.agents.add("bot");
    const request = vi.fn(async () => ({ kind: "pending" }));
    const ctx = { agent, approver: { path: "elicitation", request } } as never;
    const running = app.superlist.run(ctx, { purpose: "Add a fictional commitment" }, { tool: "superlist_create_task", title: TITLE });
    new SuperlistVault(join(home, "superlist")).remove();
    expect(await running).toMatchObject({ status: "not_available", pending: null, superlist: null });
    expect(request).not.toHaveBeenCalled();
    expect(app.db.prepare("SELECT id FROM pending_requests").all()).toEqual([]);
  });

  it("show only after the connection, and there is no tool to edit, complete, delete, assign or share", async () => {
    const names = async () => {
      const client = await connected(open());
      try { return (await client.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith("superlist_")).sort(); } finally { await client.close(); }
    };
    expect(await names()).toEqual([]);
    await cli("superlist", "connect");
    apps.splice(0).forEach((a) => { a.agents.remove("bot"); a.close(); });
    expect(await names()).toEqual(["superlist_create_task", "superlist_get_list", "superlist_get_task", "superlist_inbox", "superlist_list_lists", "superlist_search"]);
  });

  it("refuse a field that Warden does not offer, and return a valid answer", async () => {
    await cli("superlist", "connect");
    const app = open();
    app.rules.setOwnerRule("bot", "superlist:inbox", "allow", "create");
    const client = await connected(app);
    try {
      const call = (args: Record<string, unknown>) => client.callTool({ name: "superlist_create_task", arguments: { title: TITLE, purpose: "Add a commitment", ...args } });
      for (const extra of [{ assignee: "sam@example.com" }, { reminder: "2027-01-08" }, { status: "done" }]) expect((await call(extra)).isError).toBe(true);
      expect(fake.made).toHaveLength(0);
      const done = await call({});
      expect(done.isError).toBeFalsy();
      expect(done.structuredContent).toMatchObject({ status: "ok", source: "superlist", superlist: { created: {} } });
      const pending = (await client.callTool({ name: "superlist_inbox", arguments: { purpose: "Find duplicates" } })).structuredContent as { pending: { request_id: string } };
      const checked = await client.callTool({ name: "approve_request", arguments: { request_id: pending.pending.request_id, decision: "allow_once" } });
      expect(checked.isError).toBeFalsy();
      expect(checked.structuredContent).toMatchObject({ superlist: { tasks: [{ title: "Call the bank example" }] } });
    } finally { await client.close(); }
  });
});

describe("rules and pages", () => {
  it("a rule target is a list ID, one exact list name, the inbox or all of Superlist", async () => {
    await cli("superlist", "connect");
    const app = open();
    expect(await resolveTarget(app, "superlist-all", "")).toBe("superlist:*");
    expect(await resolveTarget(app, "superlist-inbox", "")).toBe("superlist:inbox");
    for (const form of [ACME, ACME.toUpperCase(), `list:${ACME}`, list(ACME), "acme launch"]) expect(await resolveTarget(app, "superlist-list", form)).toBe(list(ACME));
    await expect(resolveTarget(app, "superlist-list", "Unknown")).rejects.toThrow("No Superlist list has this name.");
    fake.state.titles[HOME] = "Acme launch";
    await expect(resolveTarget(app, "superlist-list", "Acme launch")).rejects.toThrow("Several Superlist lists");
    fake.state.titles[HOME] = "Home";
    fake.state.truncated = true;
    await expect(resolveTarget(app, "superlist-list", "Acme launch")).rejects.toThrow("did not return all your lists");
    expect(["superlist:*", "superlist:inbox", list(ACME)].map(kindOf)).toEqual(["superlist-all", "superlist-inbox", "superlist-list"]);
  });

  it("an allow for new tasks needs one list or the inbox. Superlist has no other change", () => {
    const app = makeApp();
    const changes = new RuleChanges(app.db, app.rules, app.audit);
    const input = (operation: string, decision = "allow") => ({ agent: "*", decision, operation, note: "" });
    expect(() => changes.create("superlist:*", input("create"))).toThrow("choose one Superlist list or the inbox");
    expect(() => changes.create(list("not-a-uuid"), input("create"))).toThrow(RuleInputError);
    for (const op of ["update", "move", "comment", "delete", "digest"]) expect(() => changes.create(list(ACME), input(op, "deny"))).toThrow(RuleInputError);
    expect(changes.create(list(ACME), input("create")).operation).toBe("create");
    expect(changes.create("superlist:inbox", input("create")).operation).toBe("create");
    expect(changes.create("superlist:*", input("create", "deny")).decision).toBe("deny");
    app.close();
  });

  it("removeAllows deletes nothing of another source, and all of it or nothing", () => {
    const app = makeApp();
    app.rules.setOwnerRule("*", "superlist:inbox", "allow", "create");
    app.rules.setOwnerRule("*", "gmail:x", "allow");
    app.rules.setOwnerRule("bot", "superlist:*", "allow");
    const failing = { append: vi.fn().mockImplementationOnce(() => undefined).mockImplementation(() => { throw new Error("disk full"); }) };
    expect(() => new RuleChanges(app.db, app.rules, failing as never).removeAllows((r) => r.startsWith("superlist:"), "test")).toThrow("disk full");
    expect(new RuleStore(app.db).list()).toHaveLength(3);
    expect(new RuleChanges(app.db, app.rules, app.audit).removeAllows((r) => r.startsWith("superlist:"), "test")).toBe(2);
    expect(app.rules.list().map((r) => r.resource)).toEqual(["gmail:x"]);
    app.close();
  });

  it("a deny for new tasks names the lists inside, and an allow does not (review m1)", () => {
    const rule = (decision: "allow" | "deny" | "ask") => ruleSentence({ agent: "bot", resource: list(CLIENTS), operation: "create", decision });
    expect(rule("deny")).toContain("a Superlist list and the lists inside it");
    for (const d of ["allow", "ask"] as const) expect(rule(d)).not.toContain("inside");
    // A Notion change stays exact.
    expect(ruleSentence({ agent: "bot", resource: `notion:page:${"a".repeat(32)}`, operation: "create", decision: "deny" })).not.toContain("inside");
  });

  it("the rule form names the lists inside only for the choices that cover them (review 3 m1)", async () => {
    const app = open();
    const web = pages(app);
    try {
      const phraseOf = async (id: number | string) => /<span class="phrase"([^>]*)>([^<]*)<\/span>/.exec(await (await web.get(`/rules/${id}/edit`)).text())!;
      const allow = app.rules.setOwnerRule("*", list(CLIENTS), "allow", "create");
      const [, data, words] = await phraseOf(allow.id);
      expect(words).toBe("a Superlist list");
      const targets = /data-targets="([^"]*)"/.exec(data!)![1]!.replaceAll("&#34;", '"');
      const phrases = JSON.parse(targets) as Record<string, string>;
      for (const exact of ["allow|create", "ask|create"]) expect(phrases[exact]).toBe("a Superlist list");
      for (const wide of ["deny|create", "allow|*", "allow|read"]) expect(phrases[wide]).toBe("a Superlist list and the lists inside it");
      app.rules.remove(allow.id);
      expect((await phraseOf(app.rules.setOwnerRule("*", list(CLIENTS), "deny", "create").id))[2]).toBe("a Superlist list and the lists inside it");

      // The script changes the words with the form.
      const script = readFileSync(new URL("../web/assets/app.js", import.meta.url), "utf8");
      const fields: Record<string, string> = { decision: "allow", operation: "create" };
      const phrase = { textContent: "", getAttribute: () => targets };
      let change = () => {};
      const form = { elements: { namedItem: (name: string) => (name in fields ? { value: fields[name] } : null) }, addEventListener: (_: string, run: () => void) => { change = run; } };
      const verb = { getAttribute: () => null, hasAttribute: () => false, closest: () => form, textContent: "" };
      const document = { addEventListener: () => {}, getElementById: (id: string) => (id === "verb" ? verb : null), querySelector: (selector: string) => (selector === ".sentence .phrase[data-targets]" ? phrase : null), querySelectorAll: () => [] };
      runInNewContext(script, { document, location: { pathname: "/rules/1/edit" }, window: { addEventListener: () => {} }, fetch: vi.fn() });
      expect(phrase.textContent).toBe("a Superlist list");
      fields.decision = "deny"; change();
      expect(phrase.textContent).toBe("a Superlist list and the lists inside it");
      fields.decision = "allow"; fields.operation = "*"; change();
      expect(phrase.textContent).toBe("a Superlist list and the lists inside it");
    } finally { web.close(); }
  });

  it("uses plain words", () => {
    const names = new Map([[list(ACME), { name: "Acme launch", kind: "superlist" as const }]]);
    expect(ruleSentence({ agent: "bot", resource: list(ACME), operation: "create", decision: "allow" }, names)).toBe("Always allow Bot to add tasks to the Superlist list “Acme launch”");
    expect(ruleSentence({ agent: "*", resource: "superlist:*", operation: "*", decision: "deny" })).toBe("Never let any agent read all of Superlist");
    expect(targetPhrase(list(ACME), names)).toBe("the Superlist list “Acme launch” and the lists inside it");
    expect(targetPhrase("superlist:inbox")).toBe("your Superlist inbox");
    const entry = { ts: "", agent: "bot", tool: "superlist_create_task", source: "superlist", question: null, purpose: null, task_id: null, jev: null, approval_path: "owner", weak: false, status: "ok", request_id: null,
      items: [{ resource: list(ACME), decision: "ask", rule: "approval", outcome: "written" }] };
    expect(headline(entry as never)).toBe("Bot added a task to Superlist");
  });

  it("the Integrations row follows the state, and the disconnect dialog names the rules", () => {
    const page = (superlist?: Parameters<typeof connectionsPage>[0]["superlist"]) => connectionsPage({ ...VIEW, ...(superlist ? { superlist } : {}) }, Date.now()).html;
    const row = (html: string) => /<tr class="svc" id="superlist">[^]*?<\/tr>/.exec(html)?.[0] ?? "";
    const off = row(page({ state: "not_connected" }));
    expect(off).toContain('aria-label="Connect Superlist">Connect</a>');
    expect(off).not.toContain("Not connected");
    expect(page({ state: "not_connected" })).toContain("warden superlist connect");
    const on = page({ state: "ok" });
    expect(row(on)).toMatch(/Healthy[^]*Rules for Superlist[^]*Disconnect/);
    expect(on).toContain("every rule that allows Superlist. Your Deny and Ask rules stay.");
    expect(page({ state: "blocked" })).toContain("Warden paused Superlist because one of its tools changed.");
    // A host without the connector has no row.
    expect(page()).not.toMatch(/superlist/i);
  });

  it("the local pages offer Superlist", async () => {
    await cli("superlist", "connect");
    const app = open();
    app.agents.add("bot");
    app.rules.setOwnerRule("bot", list(ACME), "allow", "create");
    const web = pages(app);
    const text = async (path: string) => (await web.get(path)).text();
    try {
      expect(await text("/connections")).toContain('id="superlist"');
      const rules = await text("/rules?connector=superlist");
      expect(rules).toContain('<optgroup label="Superlist" data-service="superlist">');
      expect(rules).toContain('aria-label="Superlist for Bot"');
      expect(JSON.stringify(JSON.parse(await text("/api/rules/names")))).toContain("Acme launch");
      expect(await text("/settings")).toContain("Tool changes for superlist");
    } finally { web.close(); }
  });

  it("names a list as soon as its first rule exists, also when a page looked for names before that", async () => {
    await cli("superlist", "connect");
    const app = open();
    app.agents.add("bot");
    const web = pages(app);
    try {
      // Activity reads the names while no rule names a list.
      expect((await web.get("/audit")).status).toBe(200);
      app.rules.setOwnerRule("bot", list(ACME), "deny", "read");
      const names = await web.get("/api/rules/names");
      expect(names.status).toBe(200);
      expect(await names.text()).toContain("Acme launch");
    } finally { web.close(); }
  });

  it("the hosted pages do not offer Superlist", async () => {
    const app = open();
    app.agents.add("bot");
    const web = pages(app, { hosted: { enabled: true } });
    try {
      for (const path of ["/connections", "/rules", "/audit", "/settings"]) {
        const page = await web.get(path);
        expect(page.status, path).toBe(200);
        expect((await page.text()).match(/.{0,120}superlist.{0,60}/gi), path).toBeNull();
      }
    } finally { web.close(); }
  });
});
