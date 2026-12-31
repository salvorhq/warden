import { codexCommand } from "../src/codex-setup.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app.js";
import type { ChainOptions } from "../src/application/audit-chain.js";
import { OwnerDecisionError } from "../src/application/lifecycle.js";
import { createWebFetchHandler } from "../src/handlers/web.js";
import { LOCAL_TENANT, type OwnerAuth } from "../src/ports/auth.js";
import { LocalConfigProvider } from "../src/ports/config.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import { contextFor, itemStates, NOW, openWorld, PURPOSE } from "./golden/worlds.js";
import { MemorySource } from "./helpers/fake-granola.js";
import { ORPHAN, Q4, ROADMAP, TASKS, WIKI } from "./helpers/fake-notion.js";
import { FakeApprover, makeApp } from "./helpers.js";

const HOST = "owner.warden.example";
const CSRF = "c".repeat(43);
const TOKEN = /wdn_[A-Za-z0-9_-]{43}/;
type Fields = Record<string, string> | Array<[string, string]>;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

/** The fetch handler with the real stores and the real local AdminApi. `owner.on` decides if a session exists. */
function open(app: App = makeApp(), chain: ChainOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "warden-option10-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const own = localAdmin(app, { settings: new LocalConfigProvider(join(dir, "config.yaml")), webTokenPath: join(dir, "web-token"), chain });
  cleanups.push(() => own.close());
  const owner = { on: true };
  const ownerAuth: OwnerAuth = { authenticate: async () => owner.on ? { tenant: LOCAL_TENANT, user: "sam", csrf: CSRF } : null };
  const handler = createWebFetchHandler(app, { tenant: LOCAL_TENANT, ownerAuth, admin: own.admin, assets: new DiskAssetManifest(), originPolicy: new WebOriginPolicy(new Set([HOST])) });
  const get = (path: string) => handler(new Request(`https://${HOST}${path}`, { headers: { host: HOST } }));
  const raw = (path: string, fields: Fields, origin = `https://${HOST}`) => handler(new Request(`https://${HOST}${path}`, {
    method: "POST", headers: { host: HOST, origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString(),
  }));
  const post = (path: string, fields: Fields = {}) => raw(path, [["csrf", CSRF], ...(Array.isArray(fields) ? fields : Object.entries(fields))]);
  return { app, admin: own.admin, owner, get, raw, post };
}

const GETS = ["/agents", "/settings", "/settings/audit-export"];
const POSTS: Array<[path: string, fields: Record<string, string>]> = [
  ["/approvals/bulk", { decision: "deny", request: "req_AAAAAAAAAAAA" }],
  ["/agents", { id: "new-agent" }],
  ["/agents/rotate", { agent: "codex" }],
  ["/agents/remove", { agent: "codex" }],
  ["/settings/verify-audit", {}],
];

describe("access to the new owner routes", () => {
  it("no session: every route is refused and nothing changes", async () => {
    const t = open();
    t.app.agents.add("codex");
    t.owner.on = false;
    for (const path of GETS) expect([path, (await t.get(path)).status]).toEqual([path, 401]);
    for (const [path, fields] of POSTS) expect([path, (await t.post(path, fields)).status]).toEqual([path, 401]);
    expect(t.app.agents.list().map((a) => [a.id, a.approval_mode])).toEqual([["codex", "client"]]);
  });

  it("a missing or wrong CSRF token, or a foreign Origin, is refused on every POST and nothing changes", async () => {
    const t = open();
    t.app.agents.add("codex");
    const decide = vi.spyOn(t.admin.approvals, "decide");
    const verify = vi.spyOn(t.admin.audit, "verify");
    for (const [path, fields] of POSTS) {
      expect([path, (await t.raw(path, fields)).status]).toEqual([path, 403]);
      expect([path, (await t.raw(path, { ...fields, csrf: "wrong" })).status]).toEqual([path, 403]);
      expect([path, (await t.raw(path, { ...fields, csrf: CSRF }, "https://evil.example")).status]).toEqual([path, 403]);
    }
    expect(t.app.agents.list().map((a) => [a.id, a.approval_mode])).toEqual([["codex", "client"]]);
    expect(decide).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });
});

describe("POST /approvals/bulk", () => {
  const requests = (...ids: string[]) => ids.map((id): [string, string] => ["request", id]);

  /** `count` real owner requests that wait for an answer. */
  async function waiting(count: number) {
    const world = await openWorld("vault");
    const ctx = contextFor(world, new FakeApprover("none"), "owner");
    const ids: string[] = [];
    for (let n = 0; n < count; n++) ids.push((await world.read(ctx) as { pending: { request_id: string } }).pending.request_id);
    expect(new Set(ids).size).toBe(count);
    return { world, ids, t: open(world.app) };
  }

  it("links each checkbox to the bulk form and each allow rule to the exact request", async () => {
    const { ids, t } = await waiting(2);
    const page = await (await t.get("/approvals")).text();
    expect(page).toContain('id="all" type="checkbox"');
    expect(page).toMatch(/action="\/approvals\/bulk" id="selection"[^>]*hidden>/);
    expect(page).not.toContain('value="allow_always"');
    for (const id of ids) {
      expect(page).toContain(`name="request" form="selection" value="${id}"`);
      expect(page).toContain(`action="/approvals/${id}"`);
    }
    const request = (await t.admin.approvals.list())[0]!;
    const resource = request.items[0]!.resource;
    const link = "/rules?" + new URLSearchParams({ open: "add", agent: request.agent, resource, request: request.id });
    expect(page).toContain(`href="${link.replaceAll("&", "&#38;")}"`);
    const rules = await (await t.get(link)).text();
    expect(rules).toContain(`<option value="${request.agent}" selected>`);
    expect(rules).toContain(`name="target" value="${resource}"`);
    expect(rules).toContain('<option value="allow" data-label="Allow" selected>');
    expect(await t.admin.rules.list()).toHaveLength(0);
  });

  it("answers each request, skips one that was already answered, and records who answered", async () => {
    const { world, ids, t } = await waiting(3);
    await t.admin.approvals.decide(ids[0]!, "deny");
    const r = await t.post("/approvals/bulk", [["decision", "allow_once"], ...requests(...ids, "req_unknown")]);
    expect([r.status, r.headers.get("location")]).toEqual([303, "/approvals?ok=bulk-decided"]);
    expect(ids.map((id) => itemStates(world, id))).toEqual([["denied"], ["approved_once"], ["approved_once"]]);
    const answers = world.app.audit.tail(1000).map((row) => row.entry).filter((e) => e.tool === "owner_decision" && e.approved_by);
    expect(answers.map((e) => [e.request_id, e.approved_by])).toEqual([ids[1], ids[2]].map((id) => [id, { surface: "web", user: "sam" }]));
    expect(await (await t.get("/approvals?ok=bulk-decided")).text()).toContain("already answered or expired did not change");
  });

  it("refuses bulk Allow once for a write, warns on a mixed answer and still accepts Deny", async () => {
    const world = await openWorld("notion");
    const ctx = contextFor(world, new FakeApprover("none"), "owner");
    const write = (await world.write!.request(ctx)).pending!.request_id;
    const t = open(world.app);
    const decide = vi.spyOn(t.admin.approvals, "decide");
    const alone = await t.post("/approvals/bulk", [["decision", "allow_once"], ...requests(write)]);
    expect(alone.status).toBe(409);
    expect(await alone.text()).toContain("Open Details for each request");
    expect(decide).not.toHaveBeenCalled();
    const read = (await world.read(ctx)).pending!.request_id;
    const mixed = await t.post("/approvals/bulk", [["decision", "allow_once"], ...requests(read, write)]);
    expect([mixed.status, mixed.headers.get("location")]).toEqual([303, "/approvals?ok=bulk-partial"]);
    expect(itemStates(world, read)).toEqual(["approved_once"]);
    expect(itemStates(world, write)).toEqual(["pending"]);
    expect((await t.post("/approvals/bulk", { decision: "deny", request: write })).status).toBe(303);
    expect(itemStates(world, write)).toEqual(["denied"]);
  });

  it("denies each request", async () => {
    const { world, ids, t } = await waiting(2);
    expect((await t.post("/approvals/bulk", [["decision", "deny"], ...requests(...ids)])).status).toBe(303);
    expect(ids.map((id) => itemStates(world, id))).toEqual([["denied"], ["denied"]]);
  });

  it("refuses a bad decision, a bad ID, no ID and more than 100 IDs with 400, before any answer", async () => {
    const t = open();
    const decide = vi.spyOn(t.admin.approvals, "decide");
    const many = Array.from({ length: 101 }, (_, n) => `req_${n}`);
    const bad: Array<Array<[string, string]>> = [
      requests("req_a"),
      [["decision", "maybe"], ...requests("req_a")],
      // An owner answer is for one time. The lifecycle has no "allow_always", as on the page of one request.
      [["decision", "allow_always"], ...requests("req_a")],
      [["decision", "deny"]],
      [["decision", "deny"], ...requests("req_a", "../x")],
      [["decision", "deny"], ...requests(`req_${"a".repeat(65)}`)],
      [["decision", "deny"], ...requests(...many)],
    ];
    for (const fields of bad) expect([fields.length, (await t.post("/approvals/bulk", fields)).status]).toEqual([fields.length, 400]);
    expect(decide).not.toHaveBeenCalled();
  });

  it("takes 100 IDs, and answers a repeated ID one time", async () => {
    const t = open();
    const decide = vi.spyOn(t.admin.approvals, "decide").mockRejectedValue(new OwnerDecisionError("answered", "Already answered."));
    const ids = Array.from({ length: 100 }, (_, n) => `req_${n}`);
    expect((await t.post("/approvals/bulk", [["decision", "deny"], ...requests(...ids)])).status).toBe(409);
    expect(decide).toHaveBeenCalledTimes(100);
    decide.mockClear();
    expect((await t.post("/approvals/bulk", [["decision", "deny"], ...requests("req_a", "req_a")])).status).toBe(409);
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it("no request changed: 409 with the reason, and no message of success", async () => {
    const { world, ids, t } = await waiting(1);
    await t.admin.approvals.decide(ids[0]!, "deny");
    const answered = await t.post("/approvals/bulk", [["decision", "allow_once"], ...requests(...ids, "req_unknown")]);
    const body = await answered.text();
    expect([answered.status, answered.headers.get("location")]).toEqual([409, null]);
    expect(body).toMatch(/flash error[^>]*>No request changed\. The selected requests are already answered or expired/);
    expect(body).toContain("<title>Approvals");
    expect(body).not.toContain("flash ok");
    expect(itemStates(world, ids[0]!)).toEqual(["denied"]);
  });

  it("a request that no connector can read: the refusal of an approval shows, and it still waits", async () => {
    const { world, ids, t } = await waiting(2);
    world.app.db.prepare("UPDATE pending_requests SET operation = ? WHERE id = ?").run(JSON.stringify({ kind: "unknown_operation" }), ids[0]!);
    const alone = await t.post("/approvals/bulk", [["decision", "allow_once"], ...requests(ids[0]!)]);
    expect(alone.status).toBe(409);
    expect(await alone.text()).toMatch(/flash error[^>]*>No request changed\. Warden refused this answer\./);
    const mixed = await t.post("/approvals/bulk", [["decision", "allow_once"], ...requests(...ids)]);
    expect([mixed.status, mixed.headers.get("location")]).toEqual([303, "/approvals?ok=bulk-partial"]);
    expect(await (await t.get("/approvals?ok=bulk-partial")).text()).toContain("Warden recorded some answers, but refused others.");
    expect(ids.map((id) => itemStates(world, id))).toEqual([["pending"], ["approved_once"]]);
  });

  it("no request changed and the session ended: no page", async () => {
    const t = open();
    vi.spyOn(t.admin.approvals, "decide").mockImplementation(async () => { t.owner.on = false; throw new OwnerDecisionError("answered", "x"); });
    const r = await t.post("/approvals/bulk", [["decision", "deny"], ...requests("req_a")]);
    expect([r.status, await r.text()]).toEqual([401, "Sign in first."]);
  });

  it("stops when the session ends in the middle", async () => {
    const { ids, t } = await waiting(2);
    const decide = vi.spyOn(t.admin.approvals, "decide").mockImplementation(async () => { t.owner.on = false; return { changed: 1, denied: 0 }; });
    const r = await t.post("/approvals/bulk", [["decision", "allow_once"], ...requests(...ids)]);
    expect([r.status, r.headers.get("location")]).toEqual([401, null]);
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it("does not hide an unexpected failure as a skipped request", async () => {
    const t = open();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(t.admin.approvals, "decide").mockRejectedValue(new Error("disk-detail"));
    const r = await t.post("/approvals/bulk", [["decision", "deny"], ...requests("req_a")]);
    expect([r.status, await r.text()]).toEqual([500, "Internal error."]);
  });
});

describe("the Agents page", () => {
  it("GET /agents lists the agents with no approval mode control, and shows no token", async () => {
    const t = open();
    const { token } = t.app.agents.add("codex", { approvalMode: "owner" });
    const r = await t.get("/agents");
    const body = await r.text();
    expect(r.status).toBe(200);
    expect(body).toContain("<title>Agents");
    expect(body).toContain('name="agent" value="codex"');
    expect(body).not.toMatch(/Approval mode|name="approval_mode"|name="mode"|\/agents\/mode|Reconnect the agent after a change/);
    expect(body).not.toContain(token);
  });

  it("POST /agents shows the token one time, with 200 and no-store, and never in a header", async () => {
    const t = open();
    const r = await t.post("/agents", { id: "claude-code", harness: "claude" });
    const body = await r.text();
    expect([r.status, r.headers.get("cache-control"), r.headers.get("location")]).toEqual([200, "no-store", null]);
    const token = TOKEN.exec(body)![0];
    expect(t.app.agents.verify(token)).toMatchObject({ id: "claude-code", approval_mode: "client", chat_approval: true });
    expect(JSON.stringify([...r.headers])).not.toMatch(TOKEN);
    expect(body).toContain("<code>.mcp.json</code>");
    // The token is in this one answer only.
    for (const path of ["/agents", "/settings", "/audit"]) expect(await (await t.get(path)).text()).not.toMatch(TOKEN);
  });

  it("the Claude Code setup is a .mcp.json file that names the variable, and no shell command", async () => {
    const t = open();
    const body = await (await t.post("/agents", { id: "claude-code", harness: "claude" })).text();
    const setup = /<div class="tab-panel" data-tab="claude">.*?<\/p><\/div>/s.exec(body)![0];
    const code = /<pre><code>([^<]*mcpServers[^<]*)<\/code><\/pre>/.exec(setup)![1]!.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)));
    expect(JSON.parse(code)).toEqual({ mcpServers: { warden: { type: "http", url: "<warden-mcp-url>", headers: { Authorization: "Bearer ${WARDEN_TOKEN}" } } } });
    // A shell expands $WARDEN_TOKEN into the arguments of the command, and other processes can read them.
    expect(setup).not.toMatch(/claude mcp add|--header/);
    expect(setup).toContain("<code>.mcp.json</code>");
    expect(setup).toContain("Set the environment variable <code>WARDEN_TOKEN</code>");
  });

  it("the snippet follows the harness, and an unknown harness gives the general one", async () => {
    const t = open();
    const snippet = async (id: string, harness: string) => (await t.post("/agents", { id, harness })).text();
    expect(await snippet("a1", "codex")).toContain("Bearer &#60;token&#62;");
    expect(await snippet("a2", "vscode")).toContain("&#34;servers&#34;");
    for (const [id, harness] of [["a3", "cursor"], ["a4", "grok"], ["a5", "custom"], ["a6", "<script>"]] as const) {
      const body = await snippet(id, harness);
      expect(body).toContain("&#34;mcpServers&#34;");
      expect(body).not.toContain('"<script>"');
    }
  });

  it("the token is in its own block only, and each setup text has a placeholder", async () => {
    const t = open();
    for (const [harness, placeholder] of [
      ["claude", "Bearer ${WARDEN_TOKEN}"], ["codex", "Bearer &#60;token&#62;"], ["cursor", "Bearer &#60;token&#62;"],
      ["grok", "Bearer &#60;token&#62;"], ["vscode", "Bearer &#60;token&#62;"], ["custom", "Bearer &#60;token&#62;"],
    ] as const) {
      const body = await (await t.post("/agents", { id: `agent-${harness}`, harness })).text();
      const reveal = /<section class="card" id="new-token">.*?<\/section>/s.exec(body)![0];
      const setup = /<section class="card harness" id="new-agent".*?<\/section>/s.exec(body)![0];
      expect(body.match(new RegExp(TOKEN, "g"))).toHaveLength(1);
      expect(reveal).toMatch(TOKEN);
      // One tab for each client. The tab of the chosen client is open.
      expect(/id="tab-(\w+)" checked>/.exec(setup)?.[1]).toBe(harness);
      expect(new RegExp(`data-tab="${harness}">.*?</p></div></div>`, "s").exec(setup)![0]).toContain(placeholder);
      expect(setup).toContain("Set up your client");
      expect(setup).not.toMatch(TOKEN);
    }
  });

  it("Codex has one setup for its CLI and its Desktop app, and Claude Desktop starts with its own connector (review M3)", async () => {
    const t = open();
    const text = (s: string) => s.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)));
    const parts = async (id: string, harness: string) => {
      const body = await (await t.post("/agents", { id, harness })).text();
      const panel = new RegExp(`<div class="tab-panel" data-tab="${harness}">.*?</p></div></div>`, "s").exec(body)![0];
      return [...panel.matchAll(/<strong>([^<]+)<\/strong><div class="copy-box"><pre[^>]*><code>([^<]*)<\/code>/g)].map((m) => [m[1]!, text(m[2]!)] as const);
    };
    const body = await (await t.post("/agents", { id: "codex", harness: "codex" })).text();
    const panel = /<div class="tab-panel" data-tab="codex">.*?<\/p><\/div><\/div>/s.exec(body)![0];
    expect(panel.match(/class="tab-part"/g)).toHaveLength(1);
    const blocks = [...panel.matchAll(/<pre[^>]*><code>([^<]*)<\/code><\/pre>/g)].map((m) => text(m[1]!));
    const command = codexCommand("<warden-mcp-url>");
    expect(blocks).toEqual(['[mcp_servers.warden]\nurl = "<warden-mcp-url>"\nhttp_headers = { Authorization = "Bearer <token>" }', command]);
    const shown = text(panel.replace(/<\/(strong|summary)>/g, "\n").replace(/<[^>]+>/g, ""));
    expect(shown.trim()).toBe([
      "Works in both Codex CLI and Codex Desktop. Add this to ~/.codex/config.toml (keep the file private with chmod 600), or run the setup command below, then restart Codex.",
      blocks[0], "Copy",
      "Run this command to update ~/.codex/config.toml safely:",
      "Setup command", command, "Copy",
      "It asks for your token (hidden from view and shell history), keeps your settings and makes the file private.",
    ].join("\n"));
    expect(shown.replace(command, "")).not.toMatch(/echo STOP|http_headers_helper|backslash|\[table\]|To edit the file by hand|Or use a command/);
    const claude = await parts("desk", "claude-desktop");
    expect(claude.map(([name]) => name)).toEqual(["Custom connector", "Local server"]);
    expect(claude[0]![1]).toBe("Authorization: Bearer <token>");
    // An exact version: npx never gives the token to a release that nobody read.
    expect(JSON.parse(claude[1]![1])).toEqual({ mcpServers: { warden: { command: "npx",
      args: ["-y", "mcp-remote@0.19.1", "<warden-mcp-url>", "--header", "Authorization:${WARDEN_AUTH}"], env: { WARDEN_AUTH: "Bearer <token>" } } } });
    // The preview of the form shows the default part, and no page names the package without its version.
    const form = await (await t.get("/agents")).text();
    expect(form).toContain("http_headers = { Authorization = ");
    expect(form).not.toMatch(/mcp-remote(?!@0\.19\.1)/);
  });

  it("each Codex copy button has its own name, and the keyboard can focus and scroll each text", async () => {
    const body = await (await open().post("/agents", { id: "codex", harness: "codex" })).text();
    const panel = /<div class="tab-panel" data-tab="codex">.*?<\/p><\/div><\/div>/s.exec(body)![0];
    // Copy must remain outside the closed disclosure, in the same copy box as the command.
    expect(panel).toMatch(/<div class="copy-box"><details class="word"><summary>Setup command<\/summary><pre[^>]*><code>[^<]+<\/code><\/pre><\/details>\s*<button type="button" class="ghost" data-copy aria-label="Copy: Codex command">/);
    expect([...panel.matchAll(/<button[^>]* data-copy aria-label="([^"]+)">/g)].map((m) => m[1])).toEqual(["Copy: Codex configuration", "Copy: Codex command"]);
    expect([...panel.matchAll(/<pre tabindex="0" role="group" aria-label="([^"]+)">/g)].map((m) => m[1])).toEqual(["Codex configuration", "Codex command"]);
  });

  it.each(["agents", "rules"] as const)("a failed read of the %s after the agent is added does not lose the token", async (list) => {
    const t = open();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const add = t.admin.agents.add.bind(t.admin.agents);
    vi.spyOn(t.admin.agents, "add").mockImplementationOnce(async (...args) => {
      const result = await add(...args);
      vi.spyOn(t.admin[list], "list").mockRejectedValueOnce(new Error("secret-detail"));
      return result;
    });
    const r = await t.post("/agents", { id: "codex", harness: "codex" });
    const body = await r.text();
    expect([r.status, r.headers.get("cache-control")]).toEqual([200, "no-store"]);
    expect(t.app.agents.verify(TOKEN.exec(body)![0])).toMatchObject({ id: "codex" });
    expect(body).toContain("The agent is added.");
    expect(body).toContain("The list cannot be read now.");
    expect(body).not.toContain("No agent is connected yet.");
    expect(body).not.toContain("secret-detail");
    expect(log.mock.calls).toEqual([["[warden-web] error: Error"]]);
  });

  it("the ID owner is reserved, in every letter case", async () => {
    const t = open();
    for (const id of ["owner", "Owner", "OWNER"]) {
      const r = await t.post("/agents", { id });
      expect([id, r.status, (await r.text()).includes("The agent ID owner is reserved. Choose another ID.")]).toEqual([id, 400, true]);
    }
    expect(t.app.agents.list()).toEqual([]);
    expect((await t.post("/agents", { id: "owner-2" })).status).toBe(200);
  });

  it("an ID that shows as the owner is reserved, and an ID that only starts the same is not", async () => {
    const t = open();
    for (const [id, name] of [["you", "you"], ["You", "you"], ["you-", "you"], ["you__", "you"], ["you-_-", "you"], ["owner-", "owner"], ["owner__", "owner"]] as const) {
      const r = await t.post("/agents", { id });
      expect([id, r.status, (await r.text()).includes(`The agent ID ${name} is reserved. Choose another ID.`)]).toEqual([id, 400, true]);
    }
    expect(t.app.agents.list()).toEqual([]);
    for (const id of ["you-2", "youtube", "owners"]) expect([id, (await t.post("/agents", { id })).status]).toEqual([id, 200]);
  });

  it("a sent approval mode has no effect: the agent gets the default of the store", async () => {
    const t = open();
    expect((await t.post("/agents", { id: "codex", approval_mode: "owner", chat_approval: "1" })).status).toBe(200);
    expect(t.app.agents.get("codex")).toMatchObject({ approval_mode: "client", chat_approval: true });
  });

  it("a bad ID and a second agent with the same ID get 400 with a message", async () => {
    const t = open();
    t.app.agents.add("codex");
    for (const [fields, message] of [
      [{ id: "" }, "Use a-z, 0-9, - and _ for the agent ID."],
      [{ id: "*" }, "Use a-z, 0-9, - and _ for the agent ID."],
      [{ id: "Bad Id" }, "Use a-z, 0-9, - and _ for the agent ID."],
      [{ id: "codex" }, "An agent with this ID exists."],
    ] as Array<[Record<string, string>, string]>) {
      const r = await t.post("/agents", fields);
      expect([r.status, (await r.text()).includes(`<p class="flash error" role="status">${message}</p>`)]).toEqual([400, true]);
    }
    expect(t.app.agents.list().map((a) => a.id)).toEqual(["codex"]);
  });

  it("POST /agents/mode does not exist: 404, and nothing changes", async () => {
    const t = open();
    t.app.agents.add("codex");
    expect((await t.post("/agents/mode", { agent: "codex", mode: "owner" })).status).toBe(404);
    expect(t.app.agents.get("codex")!.approval_mode).toBe("client");
  });

  it("POST /agents/remove removes the agent, and its token stops", async () => {
    const t = open();
    const { token } = t.app.agents.add("codex");
    const r = await t.post("/agents/remove", { agent: "codex", confirmed: "1" });
    expect([r.status, r.headers.get("location")]).toEqual([303, "/agents?ok=agent-removed"]);
    expect(t.app.agents.verify(token)).toBeUndefined();
    const page = await (await t.get("/agents?ok=agent-removed")).text();
    expect(page).toContain("<h1>Agents</h1>");
    expect(page).toContain('role="status" data-toast data-toast-kind="success">The agent is removed.');
    expect(page).toContain('<dialog id="confirmation"');
    const unknown = await (await t.get("/agents?ok=%3Cimg%3E")).text();
    expect(unknown).not.toMatch(/data-toast|<img>/);
  });

  it("a bad value gets 400 and an unknown agent gets 404, for a removal", async () => {
    const t = open();
    t.app.agents.add("codex");
    const status = async (path: string, fields: Record<string, string>) => (await t.post(path, fields)).status;
    expect(await status("/agents/remove", { agent: "" })).toBe(400);
    expect(await status("/agents/remove", { agent: "nobody" })).toBe(404);
    expect(t.app.agents.list().map((a) => [a.id, a.approval_mode])).toEqual([["codex", "client"]]);
  });

  describe("a command that fails", () => {
    /** The refusal class of a hosted AdminApi. It lives outside this repository, so the handler knows it by name. */
    class HostedAdminRefusedError extends Error {}
    const calls = [["add", "/agents", { id: "new-agent" }], ["remove", "/agents/remove", { agent: "codex", confirmed: "1" }]] as const;

    it("refused: 403 with a message. Other failure: 400. The error text never shows", async () => {
      const t = open();
      t.app.agents.add("codex");
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      for (const [command, path, fields] of calls) {
        for (const [error, status] of [[new HostedAdminRefusedError("secret-detail"), 403], [new Error("secret-detail"), 400]] as const) {
          vi.spyOn(t.admin.agents, command).mockRejectedValueOnce(error);
          const r = await t.post(path, fields);
          const body = await r.text();
          expect([path, r.status, body.includes('class="flash error"'), body.includes("secret-detail")]).toEqual([path, status, true, false]);
        }
      }
      // Only an unexpected failure is logged, by its class and never by its message.
      expect(log.mock.calls).toEqual(calls.map(() => ["[warden-web] error: Error"]));
    });

    it("the session ended during the command: no page, only the answer of no session", async () => {
      const t = open();
      t.app.agents.add("codex");
      for (const [command, path, fields] of calls) {
        t.owner.on = true;
        vi.spyOn(t.admin.agents, command).mockImplementationOnce(async () => { t.owner.on = false; throw new HostedAdminRefusedError("x"); });
        const r = await t.post(path, fields);
        expect([path, r.status, await r.text()]).toEqual([path, 401, "Sign in first."]);
      }
    });
  });
});

describe("the Settings page", () => {
  it("GET /settings shows the state of the audit log and the tool change settings", async () => {
    const t = open();
    t.app.audit.append({ ts: "2026-12-01T12:00:00.000Z", agent: "codex", tool: "ask", question: null, purpose: null, task_id: null, jev: null, items: [], approval_path: "none", weak: false, status: "ok", request_id: null });
    const r = await t.get("/settings");
    const body = await r.text();
    expect(r.status).toBe(200);
    expect(body).toContain("<title>Settings");
    expect(body).toContain(t.app.audit.head().hash);
    expect(body).toContain('action="/settings/verify-audit"');
    expect(body).toContain('href="/settings/audit-export"');
  });

  it("GET /settings works when the config cannot be read", async () => {
    const t = open();
    vi.spyOn(t.admin.trust, "modes").mockResolvedValue(undefined);
    const r = await t.get("/settings");
    expect(r.status).toBe(200);
    expect(await r.text()).toMatch(/Tool changes<\/h2>[^]*The settings cannot be read\./);
  });

  it("POST /settings/verify-audit shows a good result and a broken one", async () => {
    const t = open();
    vi.spyOn(t.admin.audit, "verify").mockResolvedValueOnce({ ok: true, lastVerifiedSeq: 41 }).mockResolvedValueOnce({ ok: false, brokenAt: 7, lastVerifiedSeq: 6 });
    const good = await t.post("/settings/verify-audit");
    expect([good.status, good.headers.get("cache-control")]).toEqual([200, "no-store"]);
    expect(await good.text()).toMatch(/flash ok[^>]*>The full check passed\. Last verified entry: 41\./);
    const broken = await t.post("/settings/verify-audit");
    expect(broken.status).toBe(200);
    expect(await broken.text()).toMatch(/flash error[^>]*>The log was changed near entry 7\. Last verified entry: 6\./);
  });

  it("POST /settings/verify-audit shows one state: the live result replaces the kept one", async () => {
    const t = open();
    const chain = vi.spyOn(t.admin.audit, "chain");
    const verify = vi.spyOn(t.admin.audit, "verify");
    chain.mockResolvedValue({ ok: false, brokenAt: 3, head: 9, verifiedThrough: 2, complete: true });
    verify.mockResolvedValueOnce({ ok: true, lastVerifiedSeq: 9 });
    const good = await (await t.post("/settings/verify-audit")).text();
    expect(good).toContain("No change found");
    expect(good).toContain("<dt>Checked through entry</dt><dd>9</dd>");
    expect(good).not.toContain("The log was changed");
    chain.mockResolvedValue({ ok: true, head: 9, verifiedThrough: 9, complete: true });
    for (const [result, message] of [[{ ok: false, brokenAt: 7, lastVerifiedSeq: 6 }, "The log was changed near entry 7."], [{ ok: false, lastVerifiedSeq: 6 }, "The log was changed."]] as const) {
      verify.mockResolvedValueOnce(result);
      const broken = await (await t.post("/settings/verify-audit")).text();
      expect(broken.split(message)).toHaveLength(3);
      expect(broken).not.toContain("No change found");
      expect(broken).not.toContain("undefined");
    }
  });

  it("a reload after a failed full check shows the failure, on a long log with a good kept result", async () => {
    const queue: Array<() => void> = [];
    let clock = 0;
    const t = open(makeApp(), { inlineMax: 10, slice: 8, recheckMs: 1000, now: () => clock, schedule: (run) => queue.push(run) });
    for (let n = 0; n < 50; n++) t.app.audit.append({ ts: "2026-12-01T12:00:00.000Z", agent: "codex", tool: "ask", question: null, purpose: null, task_id: null, jev: null, items: [], approval_path: "none", weak: false, status: "ok", request_id: null });
    const settings = async () => (await t.get("/settings")).text();
    const change = (from: string, to: string) => t.app.db.prepare("UPDATE audit SET entry = replace(entry, ?, ?) WHERE seq = 5").run(from, to);
    // A good full check is kept too.
    expect(await (await t.post("/settings/verify-audit")).text()).toContain("The full check passed.");
    expect(await settings()).toContain("No change found");
    // A background pass is past entry 5 when the entry changes, so that pass cannot find the change.
    clock = 1000;
    await settings();
    queue.shift()!();
    change("codex", "other");
    expect(await (await t.post("/settings/verify-audit")).text()).toContain("The log was changed near entry 5.");
    for (let view = 0; view < 2; view++) {
      const body = await settings();
      expect(body).toContain("The log was changed near entry 5.");
      expect(body).toContain("<dt>Checked through entry</dt><dd>4</dd>");
      expect(body).not.toContain("No change found");
      // The passes that run after the check find the same break.
      while (queue.length) queue.shift()!();
    }
    // A later full check that finds the log whole clears the failure.
    change("other", "codex");
    expect(await (await t.post("/settings/verify-audit")).text()).toContain("The full check passed.");
    expect(await settings()).toContain("No change found");
  });

  it("a check of a part of the log does not replace the kept result", async () => {
    const t = open(makeApp(), { inlineMax: 1, slice: 2, schedule: () => undefined });
    for (let n = 0; n < 9; n++) t.app.audit.append({ ts: "2026-12-01T12:00:00.000Z", agent: "codex", tool: "ask", question: null, purpose: null, task_id: null, jev: null, items: [], approval_path: "none", weak: false, status: "ok", request_id: null });
    t.app.db.prepare("UPDATE audit SET entry = replace(entry, 'codex', 'other') WHERE seq = 5").run();
    expect((await t.admin.audit.verify()).ok).toBe(false);
    expect((await t.admin.audit.verify({ fromSeq: 7 })).ok).toBe(true);
    expect((await t.admin.audit.verify({ toSeq: 3 })).ok).toBe(true);
    expect(await t.admin.audit.chain()).toMatchObject({ ok: false, brokenAt: 5 });
  });

  it("POST /settings/verify-audit runs the real check", async () => {
    const t = open();
    expect(await (await t.post("/settings/verify-audit")).text()).toContain("The full check passed.");
  });

  it("GET /settings/audit-export gives a JSON download with the security headers", async () => {
    const t = open();
    const entry = { ts: "2026-12-01T12:00:00.000Z", agent: "codex", tool: "ask" as const, question: null, purpose: null, task_id: null, jev: null, items: [], approval_path: "none" as const, weak: false, status: "ok", request_id: null };
    for (let n = 0; n < 3; n++) t.app.audit.append(entry);
    const page = vi.spyOn(t.admin.audit, "page");
    const r = await t.get("/settings/audit-export");
    expect(r.status).toBe(200);
    expect(Object.fromEntries(["content-type", "content-disposition", "cache-control", "x-content-type-options"].map((h) => [h, r.headers.get(h)]))).toEqual({
      "content-type": "application/json; charset=utf-8", "content-disposition": 'attachment; filename="warden-audit.json"',
      "cache-control": "no-store", "x-content-type-options": "nosniff",
    });
    expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
    const body = await r.json() as { head: unknown; complete: boolean; entries: Array<{ seq: number }> };
    expect(body.head).toEqual(t.app.audit.head());
    expect([body.complete, body.entries.map((e) => e.seq)]).toEqual([true, [3, 2, 1]]);
    expect(page).toHaveBeenCalledWith({ beforeSeq: 4, limit: 5000 });
    // A log with older entries than the page says so.
    page.mockResolvedValueOnce(t.app.audit.page({ limit: 2 }));
    expect((await (await t.get("/settings/audit-export")).json() as { complete: boolean }).complete).toBe(false);
  });

  it("GET /settings/audit-export has no entry above its head, and an empty log is complete", async () => {
    const t = open();
    const append = () => t.app.audit.append({ ts: "2026-12-01T12:00:00.000Z", agent: "codex", tool: "ask", question: null, purpose: null, task_id: null, jev: null, items: [], approval_path: "none", weak: false, status: "ok", request_id: null });
    const read = async () => (await t.get("/settings/audit-export")).json() as Promise<{ head: { seq: number; hash: string }; complete: boolean; entries: Array<{ seq: number; hash: string }> }>;
    expect(await read()).toMatchObject({ head: { seq: 0 }, complete: true, entries: [] });
    append();
    append();
    // An entry comes after the read of the head.
    const old = t.app.audit.head();
    vi.spyOn(t.admin.audit, "head").mockImplementationOnce(async () => { append(); return old; });
    const file = await read();
    expect([file.head, file.complete, file.entries.map((e) => e.seq)]).toEqual([old, true, [2, 1]]);
    expect(file.entries[0]!.hash).toBe(old.hash);
    // The log has entries, but the read gives none: the file is not complete.
    vi.spyOn(t.admin.audit, "page").mockResolvedValueOnce([]);
    expect((await read()).complete).toBe(false);
  });
});

it("the new pages have no inline script, no inline handler, and no em or en dash", async () => {
  const t = open();
  t.app.agents.add("codex");
  const pages = [await t.get("/"), await t.get("/approvals"), await t.get("/rules"), await t.get("/connections"), await t.get("/audit"),
    await t.get("/agents"), await t.post("/agents", { id: "one", harness: "codex" }), await t.get("/settings"), await t.post("/settings/verify-audit")];
  for (const page of pages) {
    const body = await page.text();
    expect(page.status).toBe(200);
    expect(body).toContain('<nav class="side-nav" aria-label="Main">');
    for (const [form] of body.matchAll(/<form method="post"[^>]*>[\s\S]*?<\/form>/g)) {
      expect(form).toContain(`name="csrf" value="${CSRF}"`);
    }
    expect(body.match(/<script(?![^>]*\ssrc=)/g)).toBeNull();
    expect(body).not.toMatch(/\son[a-z]+=|\sstyle=/);
    expect(body).not.toMatch(/[\u2013\u2014]/);
  }
});

it("offers the eight clients, Drive access and tool change controls", async () => {
  const t = open();
  const agents = await (await t.get("/agents")).text();
  expect(agents).toContain('<dialog id="add-agent"');
  expect([...agents.matchAll(/type="radio" name="harness" value="([^"]+)"/g)].map((m) => m[1]))
    .toEqual(["codex", "claude", "claude-desktop", "chatgpt", "cursor", "grok", "muse", "custom"]);
  expect(agents).toMatch(/class="icon custom"[^>]*stroke="currentColor"/);
  const integrations = await (await t.get("/connections")).text();
  expect(integrations).not.toContain('action="/drive/access/');
  const rules = await (await t.get("/rules")).text();
  for (const path of ["folder", "full"]) expect(rules).toContain(`action="/drive/access/${path}"`);
  vi.spyOn(t.admin.trust, "modes").mockResolvedValue({ auto: false });
  const settings = await (await t.get("/settings")).text();
  expect(settings).toContain('action="/tool-changes"');
  expect(settings).toContain("Verify integrity");
});

it("escapes the rule defaults and never applies them on a GET", async () => {
  const t = open();
  const tag = '"><script>alert(1)</script>';
  const query = new URLSearchParams({ open: "add", resource: tag, agent: tag });
  const page = await (await t.get(`/rules?${query}`)).text();
  expect(page).toContain('name="target" value="&#34;&#62;&#60;script&#62;');
  expect(page).not.toContain(tag);
  expect(await t.admin.rules.list()).toHaveLength(0);
});

it("filters audit items by their rule decision and keeps the selected decision in both views", async () => {
  const t = open();
  const decisions = ["allow", "deny", ...Array<"allow">(50).fill("allow")] as const;
  for (const decision of decisions) {
    t.app.audit.append({ agent: "codex", ts: new Date().toISOString(), tool: "ask", status: "ok", approval_path: "none", weak: false,
      question: null, request_id: null, task_id: null, jev: null, purpose: null,
      items: [{ resource: "vault://pref/flowers", decision, rule: "owner", outcome: decision === "allow" ? "returned" : "denied" }] });
  }
  const page = await (await t.get("/audit?limit=50&decision=deny")).text();
  expect(page).toContain('<option value="deny" selected>');
  expect(page).toContain('href="/audit/2?limit=50&#38;decision=deny"');
  expect(page).not.toContain('href="/audit/1?');
  expect(page.match(/href="\/audit\?[^"]*decision=deny/g)).toHaveLength(2);
});

it("shows the request of every agent in Approvals, and no note about the client", async () => {
  const t = open(makeApp({}, undefined, { granolaSource: new MemorySource() }));
  const add = (mode: "client" | "owner") => {
    const { agent } = t.app.agents.add(mode + "-agent", { approvalMode: mode });
    return t.app.pending.create({ agent: agent.id, approvalMode: mode, question: "Which flowers?", purpose: "Send flowers", taskId: null,
      items: [{ uri: "vault://pref/flowers", description: "Flowers", reason: "ask" }] }, 24).id;
  };
  const client = add("client");
  const page = await (await t.get("/")).text();
  expect(page).toContain('<span class="badge">1<');
  expect(page).toContain(`<a class="details-link" href="/approvals/${client}">Details `);
  expect((await t.get(`/approvals/${client}`)).status).toBe(200);
  expect(page).not.toMatch(/await approval in the client|awaits approval in the client/);

  add("owner");
  const both = await (await t.get("/")).text();
  expect(both).toContain('<span class="badge">2<');
  expect(both).not.toContain("approval in the client");
});

it("skips expired requests on the Dashboard without changing the audit log or the requests", async () => {
  let now = new Date("2026-10-01T12:00:00Z");
  const t = open(makeApp({}, () => now, { granolaSource: new MemorySource() }));
  const requests = (["owner", "client"] as const).map((mode) => {
    const { agent } = t.app.agents.add(mode + "-agent", { approvalMode: mode });
    return t.app.pending.create({ agent: agent.id, approvalMode: mode, question: "Which flowers?", purpose: "Send flowers", taskId: null,
      items: [{ uri: "vault://pref/flowers", description: "Flowers", reason: "ask" }] }, 24);
  });
  const head = await t.admin.audit.head();
  now = new Date("2026-10-02T12:00:00Z");
  const page = await (await t.get("/")).text();
  expect(page).toContain("No pending requests");
  expect(page).not.toContain("approval in the client");
  expect(await t.admin.audit.head()).toEqual(head);
  for (const request of requests) expect(t.app.pending.peek(request.id)).toEqual(request);
});

it("keeps the connector filter in the new rule form, after an error and after a save", async () => {
  const t = open();
  const fields = { connector: "notion", kind: "notion-page", target: `notion:page:${Q4}`, agent: "*", operation: "read", decision: "ask" };
  const error = await t.post("/rules", { ...fields, decision: "invalid" });
  expect(error.status).toBe(400);
  for (const page of [await (await t.get("/rules?connector=notion")).text(), await error.text()]) {
    expect(page).toContain("Only the rules for <strong>Notion</strong>");
    const form = page.split('action="/rules" class="builder"')[1]!.split("</form>")[0]!;
    expect(form).toContain('name="connector" value="notion"');
  }
  const saved = await t.post("/rules", fields);
  expect(saved.headers.get("location")).toBe("/rules?ok=created&connector=notion");
});

it("drops the Notion filter when the new rule belongs to Gmail", async () => {
  const t = open();
  const target = "flowers@example.com";
  const saved = await t.post("/rules", { connector: "notion", kind: "email-address", target, agent: "*", operation: "read", decision: "ask" });
  expect(saved.headers.get("location")).toBe("/rules?ok=created");
  expect(await (await t.get(saved.headers.get("location")!)).text()).toContain(target);
});

it("opens the rule form with the exact Notion write and saves a rule that covers it", async () => {
  const world = await openWorld("notion");
  const ctx = contextFor(world, new FakeApprover("none"), "owner");
  const write = world.write!;
  const id = (await write.request(ctx)).pending!.request_id;
  const t = open(world.app);
  const request = await t.admin.approvals.show(id);
  const resource = request.items[0]!.resource;
  const link = "/rules?" + new URLSearchParams({ open: "add", agent: request.agent, resource, request: request.id, operation: "update" });
  for (const path of ["/approvals", `/approvals/${id}`]) {
    expect(await (await t.get(path)).text()).toContain(`href="${link.replaceAll("&", "&#38;")}">Always allow`);
  }
  const form = await (await t.get(link)).text();
  expect(form).toContain(`name="target" value="${resource}"`);
  expect(form).toContain(`<option value="${request.agent}" selected>`);
  expect(form).toMatch(/value="notion-page"[^>]* selected>/);
  expect(form).toContain('<option value="update" selected>');
  expect(await t.admin.rules.list()).toHaveLength(0);
  expect((await t.post("/rules", { kind: "notion-page", target: resource, agent: request.agent, decision: "allow", operation: "update" })).status).toBe(303);
  expect(write.written(await write.request(ctx))).toBe(true);
});

it.each(["calendar", "drive"] as const)("omits the rule link for a generic %s write target", async (connector) => {
  const world = await openWorld(connector);
  const ctx = contextFor(world, new FakeApprover("none"), "owner");
  const id = (await world.write!.request(ctx)).pending!.request_id;
  const t = open(world.app);
  const page = await (await t.get(`/approvals/${id}`)).text();
  expect(page).toContain("Allow once");
  expect(page).not.toContain("Always allow");
  expect(page).not.toContain("data-options");
});

it("omits a file rule for a Drive write that needs a folder rule", async () => {
  const world = await openWorld("drive");
  const ctx = contextFor(world, new FakeApprover("none"), "owner");
  const reply = await world.app.drive.updateFile(ctx, { file: "docBudget", name: "Budget v2", purpose: PURPOSE });
  const t = open(world.app);
  const page = await (await t.get(`/approvals/${reply.pending!.request_id}`)).text();
  expect(page).toContain("gdrive:file:docBudget");
  expect(page).not.toContain("Always allow");
});

it("omits a Notion rule when the displayed page alone cannot cover the request", async () => {
  const world = await openWorld("notion");
  const ctx = contextFor(world, new FakeApprover("none"), "owner");
  const t = open(world.app);
  for (const call of [
    { tool: "notion_duplicate_page", id: ROADMAP },
    { tool: "notion_move_page", id: Q4, to: { kind: "page", id: WIKI } },
    { tool: "notion_fetch", id: ORPHAN },
  ] as const) {
    const reply = await world.app.notion.run(ctx, { purpose: PURPOSE }, call);
    const page = await (await t.get(`/approvals/${reply.pending!.request_id}`)).text();
    expect(page).toContain("Allow once");
    expect(page).not.toContain("Always allow");
  }
});

describe("the Dashboard and Approvals describe each item before the answers (round 14, M1)", () => {
  const REPLACE = { tool: "notion_update_page", id: ROADMAP, command: "replace_content", properties: null, new_str: "New text.", selection: null } as const;
  const CHANGES = [
    ["an update", REPLACE, "Replace all the text of the page “Roadmap”, in the page “Team wiki” with 9 characters of text"],
    ["a move", { tool: "notion_move_page", id: Q4, to: { kind: "page", id: WIKI } }, "Move the page “Q4 plan”, now in the page “Roadmap”, to a new place: in the page “Team wiki” (at the top level)"],
    ["a deletion", { tool: "notion_delete_page", id: Q4 }, "Delete the page “Q4 plan”, in the page “Roadmap”"],
  ] as const;
  /** The part of a card or a row in front of its answer form. */
  const before = (page: string, id: string) => {
    const end = page.indexOf(`action="/approvals/${id}"`);
    expect(end).toBeGreaterThan(-1);
    return page.slice(page.lastIndexOf("data-request", end), end);
  };
  const request = (app: App, items: Array<{ uri: string; description: string }>) => {
    if (!app.agents.get("codex")) app.agents.add("codex", { approvalMode: "owner" });
    return app.pending.create({ agent: "codex", approvalMode: "owner", question: "Which flowers?", purpose: "Send flowers", taskId: null, items: items.map((item) => ({ ...item, reason: "ask" })) }, 24).id;
  };

  it.each(CHANGES)("%s in Notion: the large card and the table row", async (_, call, text) => {
    const world = await openWorld("notion");
    const ctx = contextFor(world, new FakeApprover("none"), "owner");
    const id = (await world.app.notion.run(ctx, { purpose: PURPOSE }, call)).pending!.request_id;
    const t = open(world.app);
    const shown = `<p class="lines">${text}</p>`;
    for (const path of ["/", "/approvals"]) expect(before(await (await t.get(path)).text(), id), path).toContain(shown);
    // One of the two orders puts the request in the table.
    // The clock of this app stands still, so the second request gets a later time of its own.
    Object.assign(world.app.pending, { now: () => new Date(NOW.getTime() + 60_000) });
    request(world.app, [{ uri: "vault://pref/flowers", description: "Flowers" }]);
    const pages = await Promise.all(["newest", "oldest"].map(async (sort) => (await t.get(`/approvals?sort=${sort}`)).text()));
    const rows = pages.map((page) => page.split("<tbody>")[1]!.split("</tbody>")[0]!)
      .filter((row) => row.includes(`action="/approvals/${id}"`));
    expect(rows).toHaveLength(1);
    for (const page of pages) {
      expect(before(page, id)).toContain(`<p class="lines">${text}`);
      expect(before(page, id)).toContain(`value="${id}" aria-label="Select ${id}" data-deny-only`);
    }
    const [row] = rows;
    expect(row).toContain(`<p class="lines">${text} · ${PURPOSE}</p>`);
    expect(row).toContain(`class="details-link" href="/approvals/${id}`);
    expect(row).not.toContain('value="allow_once"');
    expect(row).toContain('value="deny"');
  });

  it("escapes a description and cuts a very long one with a note", async () => {
    const t = open();
    const id = request(t.app, [{ uri: "vault://pref/a", description: "<script>alert(1)</script>" }, { uri: "vault://pref/b", description: "x".repeat(2100) }]);
    for (const path of ["/", "/approvals"]) {
      const page = await (await t.get(path)).text();
      expect(before(page, id)).toContain('<p class="lines">&#60;script&#62;alert(1)&#60;/script&#62;</p>');
      expect(page).not.toContain("<script>alert(1)");
      expect(before(page, id)).toContain(`${"x".repeat(2000)} [100 more characters not shown]</p>`);
    }
  });

  it("a change that the large card cuts gets no approval on the card, only on its Details page (Codex review 4, M2)", async () => {
    const world = await openWorld("notion");
    const ctx = contextFor(world, new FakeApprover("none"), "owner");
    const columns = (count: number) => Array.from({ length: count }, (_, n) => `${String(n).padStart(2, "0")}${"x".repeat(198)}`);
    const ask = async (names: string[]) => (await world.app.notion.run(ctx, { purpose: PURPOSE },
      { tool: "notion_update_database", id: TASKS, title: null, properties: Object.fromEntries(names.map((name) => [name, null])) })).pending!.request_id;
    const t = open(world.app);
    const card = async (path: string, id: string) => {
      const page = await (await t.get(path)).text();
      const start = page.lastIndexOf("<section", page.indexOf(`action="/approvals/${id}"`));
      return page.slice(start, page.indexOf("</section>", start));
    };
    const names = columns(11);
    const long = await ask(names);
    for (const path of ["/", "/approvals"]) {
      const html = await card(path, long);
      expect(html, path).toContain("more characters not shown]");
      expect(html, path).toContain("This card does not show the whole change. Open Details to read all of it and approve it there.");
      expect(html, path).not.toMatch(/allow_once|Allow once|Always allow/);
      expect(html.match(new RegExp(`href="/approvals/${long}`, "g")), path).toHaveLength(1);
      expect(html, path).toContain('value="deny"');
    }
    const details = await (await t.get(`/approvals/${long}`)).text();
    for (const name of names) expect(details).toContain(`“${name}”`);
    expect(details).toContain("in the database “Tasks”, in the page “Team wiki”");
    expect(details).toContain('value="allow_once"');
    // A change that fits keeps its answer on the card.
    world.app.pending.answer(long, Object.fromEntries(world.app.pending.get(long)!.items.map((item) => [item.resource, "deny" as const])));
    const short = await ask(columns(2));
    for (const path of ["/", "/approvals"]) {
      const html = await card(path, short);
      expect(html, path).toContain('value="allow_once"');
      expect(html, path).not.toContain("does not show the whole change");
    }
  });

  it("shows five items, then how many are missing, and no item that has an answer", async () => {
    const t = open();
    const id = request(t.app, Array.from({ length: 8 }, (_, n) => ({ uri: `vault://pref/item${n}`, description: `Item ${n}.` })));
    const lines = async () => [...before(await (await t.get("/")).text(), id).matchAll(/<p class="lines">([^<]*)<\/p>/g)].map((m) => m[1]);
    expect(await lines()).toEqual(["Item 0.", "Item 1.", "Item 2.", "Item 3.", "Item 4.", "And 3 more items. Open Details to see all of them."]);
    t.app.pending.answer(id, { "vault://pref/item0": "deny", "vault://pref/item1": "deny" });
    expect(await lines()).toEqual(["Item 2.", "Item 3.", "Item 4.", "Item 5.", "Item 6.", "And 1 more item. Open Details to see all of them."]);
  });
});

it("shows the Drive folder name in Integrations, the delete prompt and the suggestions", async () => {
  const world = await openWorld("drive");
  world.app.rules.setOwnerRule("*", "gdrive:folder:fldFinance", "allow", "*");
  const t = open(world.app);
  const page = await (await t.get("/connections")).text();
  expect(page).toContain("Any agent can use the Drive folder “Finance”");
  expect(page).toMatch(/data-confirm="Delete this rule\? [^"]*the Drive folder “Finance”/);
  expect(page).toMatch(/aria-label="Delete rule: [^"]*the Drive folder “Finance”/);
  expect(page).toMatch(/<datalist id="drive-folders">[^]*?<option value="Finance">/);
});
