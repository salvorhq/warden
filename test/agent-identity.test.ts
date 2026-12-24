import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRow } from "../src/agents.js";
import { createWebFetchHandler } from "../src/handlers/web.js";
import { LOCAL_TENANT } from "../src/ports/auth.js";
import { LocalConfigProvider } from "../src/ports/config.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { addAgentIdentity } from "../src/store/sqlite/migrations/004-agent-identity.js";
import { initSchema } from "../src/store/sqlite/migrations/index.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import { approvalPage, requestTitle } from "../src/web/pages/approvals.js";
import { agentIcon } from "../src/web/pages/shared.js";
import { clientOf } from "../src/agent-clients.js";
import { agentName, agentNames } from "../src/web/words.js";
import { AGENT, contextFor, openWorld } from "./golden/worlds.js";
import { FakeApprover, makeApp, tempDb } from "./helpers.js";

/** Task: agent display names, the client type, and the case of the action titles. */
const HOST = "box.example";
const CSRF = "c".repeat(43);
const GENERATED = "ag_e28a7f93-1244-4208-ab47-5930bf215c78";
const GONE = "ag_00000000-1111-4222-8333-444444444444";
/** The title-cased form of a made ID, and the made ID itself in visible text. */
const RAW_NAME = /Ag [0-9A-Fa-f]{8} /;

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); vi.restoreAllMocks(); });

function open(app = makeApp(), wrap: (admin: ReturnType<typeof localAdmin>["admin"]) => ReturnType<typeof localAdmin>["admin"] = (admin) => admin, signedIn = () => true, hosted = false) {
  const dir = mkdtempSync(join(tmpdir(), "warden-identity-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const own = localAdmin(app, { settings: new LocalConfigProvider(join(dir, "config.yaml")), webTokenPath: join(dir, "web-token") });
  cleanups.push(() => own.close());
  const handler = createWebFetchHandler(app, { tenant: LOCAL_TENANT, admin: wrap(own.admin), hosted: { enabled: hosted }, assets: new DiskAssetManifest(), originPolicy: new WebOriginPolicy(new Set([HOST])),
    ownerAuth: { authenticate: async () => (signedIn() ? { tenant: LOCAL_TENANT, user: "sam", csrf: CSRF } : null) } });
  const get = async (path: string) => (await handler(new Request(`https://${HOST}${path}`, { headers: { host: HOST } }))).text();
  const post = (path: string, fields: Record<string, string>) => handler(new Request(`https://${HOST}${path}`, {
    method: "POST", headers: { host: HOST, origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: CSRF, ...fields }).toString(),
  }));
  return { app, get, post };
}

describe("the names of agents", () => {
  it("a label is the name. A made ID is never a name", () => {
    const nameOf = agentNames([{ id: GENERATED, label: "Codex on Mac" }, GONE, "claude-code"]);
    expect([nameOf(GENERATED), nameOf(GONE), nameOf("claude-code"), agentName(GONE)]).toEqual(["Codex on Mac", "Unnamed agent", "Claude Code", "Unnamed agent"]);
  });

  it("two agents with one name get their readable ID, or the start of a made ID", () => {
    const nameOf = agentNames([{ id: "work-bot", label: "Helper" }, { id: "home-bot", label: "helper" }, { id: GENERATED, label: "Codex" }, { id: GONE, label: "Codex" }]);
    expect([nameOf("work-bot"), nameOf("home-bot")]).toEqual(["Helper (work-bot)", "helper (home-bot)"]);
    expect([nameOf(GENERATED), nameOf(GONE)]).toEqual(["Codex (e28a7f93)", "Codex (00000000)"]);
  });

  it("no two agents have one name, in every order of the list (review M2)", () => {
    const near = "ag_e28a7f93-ffff-4208-ab47-5930bf215c78";
    const lists: Array<Array<string | { id: string; label?: string }>> = [
      [GENERATED, GONE],
      [{ id: "a", label: "Desk" }, { id: "b", label: "Desk" }, { id: "c", label: "Desk (a)" }],
      [{ id: GENERATED, label: "Codex" }, { id: near, label: "codex " }, { id: GONE, label: "Codex (e28a7f93)" }],
      ["work-bot", "work_bot", { id: "x", label: "Work Bot (work-bot)" }, { id: "y", label: "Ｗork  Bot" }],
      [{ id: "x", label: "You" }, { id: "any-agent" }, "owner", "*"],
    ];
    for (const list of lists) {
      const ids = list.map((a) => (typeof a === "string" ? a : a.id));
      const nameOf = agentNames(list);
      const names = ids.map(nameOf);
      expect([names, new Set(names.map((n) => n.normalize("NFKC").toLowerCase())).size]).toEqual([names, ids.length]);
      const reversed = agentNames([...list].reverse());
      expect(ids.map(reversed)).toEqual(names);
    }
    expect([GENERATED, GONE].map(agentNames([GENERATED, GONE]))).toEqual(["Unnamed agent (e28a7f93)", "Unnamed agent (00000000)"]);
    expect(["x", "any-agent", "owner", "*"].map(agentNames(lists[4]!))).toEqual(["You (x)", "Any Agent (any-agent)", "You", "any agent"]);
    // An agent that is not in the list does not get a name of the list.
    expect(agentNames([{ id: "work-bot", label: "Codex" }])("codex")).toBe("Codex (codex)");
  });

  it("only self-hosted Warden lists inactive agents when the current list is empty", async () => {
    const known = [{ id: "desk", label: "Desk helper" }, { id: "home", label: "Home helper" }, { id: "work", label: "Work helper" }];
    const page = (hosted: boolean) => open(makeApp(), (admin) => ({ ...admin, agents: { ...admin.agents,
      list: async () => [], known: async () => known } }), undefined, hosted).get("/agents");

    const hosted = await page(true);
    const local = await page(false);
    expect(hosted).toContain("Connected agents");
    for (const text of ["Expired and revoked", "Inactive", ...known.map((a) => a.label)]) {
      expect(hosted).not.toContain(text);
      expect(local).toContain(text);
    }
  });

  it("a host with made IDs shows the labels on every page, also of a removed agent", async () => {
    const world = await openWorld("granola");
    await world.read(contextFor(world, new FakeApprover("none"), "owner", GENERATED));
    await world.read(contextFor(world, new FakeApprover("none"), "owner", GONE));
    // A completed decision puts the active agent on the Dashboard even when the newest request still waits.
    world.app.audit.append({ ...world.app.audit.tail(1)[0]!.entry, agent: GENERATED, tool: "owner_decision", status: "decision_recorded",
      items: [{ resource: "granola:*", rule: "default", decision: "ask", approval: "allow_once", outcome: "approved" }] });
    world.app.rules.createOwnerRule(GENERATED, "granola:*", "ask", "*", "");
    world.app.rules.createOwnerRule(GONE, "granola:*", "ask", "read", "");
    const label = (a: AgentRow): AgentRow => ({ ...a, label: a.id === GENERATED ? "Codex on Mac" : "Old Cursor", client: a.id === GENERATED ? "codex" : "cursor" });
    const { get } = open(world.app, (admin) => ({ ...admin, agents: { ...admin.agents,
      list: async () => (await admin.agents.list()).filter((a) => a.id === GENERATED).map(label),
      known: async () => (await admin.agents.list()).map(label) } }));
    for (const path of ["/", "/approvals", "/audit", "/audit?view=flat", "/rules", "/agents"]) {
      const body = await get(path);
      expect([path, RAW_NAME.test(body), body.includes("Codex on Mac"), body.includes("Unnamed agent")]).toEqual([path, false, true, false]);
      expect([path, body.includes('data-harness="codex"')]).toEqual([path, true]);
      expect([path, new RegExp(`>[^<]*${GENERATED}[^<]*</(?!span|dd)`).test(body)]).toEqual([path, false]);
    }
    expect(await get("/agents")).toContain("Old Cursor");
    expect(await get("/approvals")).toContain("Old Cursor");
    expect(await get("/audit")).toContain("Old Cursor");
    expect(await get("/rules")).toContain("Old Cursor");
    // The preview of the rule form shows the client of the chosen agent.
    const clients = /<template id="agent-icons" data-clients="([^"]*)">/.exec(await get("/rules"))![1]!.replaceAll("&#34;", '"');
    expect(JSON.parse(clients)).toEqual({ [GENERATED]: "codex" });
    // A removed agent is not a choice for a new rule.
    expect(await get("/rules")).not.toMatch(new RegExp(`<option[^>]* value="${GONE}"`));
  });
});

describe("the client of an agent", () => {
  it("comes from the stored client, else from the name, else from the ID", () => {
    expect(clientOf({ id: "work-bot", client: "cursor" })).toBe("cursor");
    expect(clientOf({ id: GENERATED, label: "Claude Desktop" })).toBe("claude-desktop");
    expect(clientOf({ id: GENERATED, label: "ChatGPT" })).toBe("chatgpt");
    expect(clientOf({ id: "claude-code" })).toBe("claude");
    expect(clientOf({ id: GENERATED })).toBeUndefined();
    expect(clientOf({ id: "work-bot", client: "constructor" })).toBeUndefined();
  });

  it("each client has a real icon, and only an unknown client has the code glyph", () => {
    for (const client of ["codex", "claude", "claude-desktop", "chatgpt", "cursor", "grok", "muse"] as const) {
      expect([client, agentIcon("work-bot", client).html.includes("icon custom")]).toEqual([client, false]);
    }
    expect(agentIcon("work-bot").html).toContain("icon custom");
    const css = readFileSync(new URL("../web/assets/app.css", import.meta.url), "utf8");
    for (const client of ["codex", "claude", "claude-desktop", "chatgpt", "grok"]) expect([client, css.includes(`.tile[data-harness=${client}]`)]).toEqual([client, true]);
  });

  it("the migration keeps a column that exists, in every spelling (review m1)", () => {
    for (const [own, added] of [['"label" TEXT', "client"], ["label text", "client"], ["CLIENT TEXT", "label"], ["label TEXT, client TEXT", null]] as const) {
      const db = new Database(":memory:");
      db.exec(`CREATE TABLE agents (id TEXT PRIMARY KEY, ${own})`);
      const before = own.includes(",") ? 3 : 2;
      expect(() => addAgentIdentity(db)).not.toThrow();
      const columns = (db.pragma("table_info(agents)") as Array<{ name: string }>).map((c) => c.name.toLowerCase());
      expect([own, columns.length, [...columns].sort()]).toEqual([own, before + (added ? 1 : 0), ["client", "id", "label"]]);
      expect(() => addAgentIdentity(db)).not.toThrow();
      db.close();
    }
  });

  it("the store keeps the label and the client, and an old row has none", () => {
    const db = tempDb();
    const app = makeApp();
    expect(app.agents.add("work-bot", { label: "Work Bot 1", client: "cursor" }).agent).toMatchObject({ label: "Work Bot 1", client: "cursor" });
    expect(app.agents.list()[0]).toMatchObject({ label: "Work Bot 1", client: "cursor" });
    const plain = app.agents.add("codex").agent;
    expect(plain).not.toHaveProperty("label");
    expect(plain).not.toHaveProperty("client");
    // Version 3 to 4: the rows stay.
    db.exec("INSERT INTO agents (id, token_hash, approval_mode, native_approval, chat_approval, prompt_wait_s, created_at) VALUES ('old', 'x', 'owner', 0, 0, NULL, '2026-01-01'); ALTER TABLE agents DROP COLUMN label; ALTER TABLE agents DROP COLUMN client; UPDATE schema_version SET version = 3");
    initSchema(db);
    expect(db.prepare("SELECT id, label, client FROM agents").all()).toEqual([{ id: "old", label: null, client: null }]);
  });
});

describe("the Add agent form", () => {
  const CLIENTS = [["codex", "Codex"], ["claude", "Claude Code"], ["claude-desktop", "Claude Desktop"], ["chatgpt", "ChatGPT"], ["cursor", "Cursor"], ["grok", "Grok Bot"], ["muse", "Muse Code"], ["custom", "Custom"]] as const;

  it("offers the clients in order, each with a name to start from", async () => {
    const body = await open().get("/agents");
    const found = [...body.matchAll(/name="harness" value="([^"]+)" data-suggestion="([^"]*)" data-name="([^"]*)"/g)].map((m) => [m[1], m[3]]);
    expect(found).toEqual(CLIENTS.map(([key, name]) => [key, key === "custom" ? "" : name]));
    expect(body).toMatch(/<input name="name"[^>]*maxlength="64"/);
  });

  it("stores the name and the client, selects the setup tab, and shows both on the pages", async () => {
    for (const [client] of CLIENTS) {
      const t = open();
      const r = await t.post("/agents", { id: "work-bot", name: "Desk helper", harness: client });
      const body = await r.text();
      expect([client, r.status]).toEqual([client, 200]);
      expect(body).toMatch(new RegExp(`id="tab-${client}" checked`));
      expect(body).toContain("Token for Desk helper");
      expect(t.app.agents.get("work-bot")).toMatchObject({ label: "Desk helper", client });
      expect(await t.get("/agents")).toMatch(new RegExp(`data-harness="${client}">.{0,400}Desk helper`, "s"));
    }
  });

  it("a name that is only the ID in words is not stored, so a rename of the ID still changes the name", async () => {
    const t = open();
    await t.post("/agents", { id: "claude-code", name: "Claude Code", harness: "claude" });
    expect(t.app.agents.get("claude-code")).not.toHaveProperty("label");
    t.app.agents.rename("claude-code", "laptop");
    expect(await t.get("/agents")).toContain("Laptop");
  });

  it("refuses a name of the owner and a name with other characters, and keeps the form", async () => {
    const t = open();
    for (const name of ["You", " owner ", "Any agent", "<b>x</b>", "a\u202eb", "x".repeat(65)]) {
      const r = await t.post("/agents", { id: "work-bot", name, harness: "cursor" });
      expect([name, r.status]).toEqual([name, 400]);
      expect(await r.text()).toMatch(/value="cursor"[^>]*checked/);
    }
    expect(t.app.agents.list()).toEqual([]);
  });
});

describe("a new token for an agent (review M1)", () => {
  it("a session that ends during the read of the agent makes no new token, and the old one works", async () => {
    const app = makeApp();
    const { token } = app.agents.add("work-bot", { label: "Desk" });
    let ended = false;
    const rotate = vi.fn();
    const { post } = open(app, (admin) => ({ ...admin, agents: { ...admin.agents,
      list: () => admin.agents.list(), known: undefined,
      get: async (id: string) => { ended = true; return admin.agents.get(id); },
      rotate: async (id: string) => { rotate(); return admin.agents.rotate(id); } } }), () => !ended);
    expect((await post("/agents/rotate", { agent: "work-bot", harness: "codex" })).status).toBe(401);
    expect([ended, rotate.mock.calls.length]).toEqual([true, 0]);
    expect(app.agents.verify(token)).toMatchObject({ id: "work-bot" });
  });
});

describe("the action titles", () => {
  it("the page of a request keeps the question of the agent as it is", () => {
    const summary = { id: "req_1", agent: AGENT, approval_mode: "owner", question: "search Granola meetings", purpose: "test", task_id: null, created_at: "2026-10-14T00:00:00Z", expires_at: "2026-10-15T00:00:00Z", operation: null, items: [], unreadable: false } as unknown as Parameters<typeof approvalPage>[0];
    expect(approvalPage(summary, CSRF, Date.now()).html).toContain("<dt>Question</dt><dd>search Granola meetings</dd>");
  });

  it("start with a capital letter on the cards", async () => {
    const request = { question: "search Granola meetings", operation: null, agent: AGENT };
    expect(requestTitle(request)).toBe("Search Granola meetings");
    expect(requestTitle({ ...request, question: "éditer" })).toBe("Éditer");
    const world = await openWorld("granola");
    for (let n = 0; n < 2; n++) await world.read(contextFor(world, new FakeApprover("none"), "owner"));
    const t = open(world.app);
    for (const path of ["/", "/approvals"]) {
      const body = await t.get(path);
      expect(body).toMatch(/<h2>[A-Z][a-z_]+ Granola meetings<\/h2>/);
      expect(body).not.toMatch(/(?:<h2>|class="subject"[^>]*>)[a-z]/);
    }
  });
});
