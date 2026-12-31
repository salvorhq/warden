/** Superlist of a hosted context: read only, opt-in, and temporary list names for the owner. All data is fictional. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { superlistPromptText } from "../src/approvals/elicitation.js";
import type { CallContext } from "../src/core.js";
import { createTenantContext, notConnectedCredentials, SUPERLIST_ALLOWLIST } from "../src/hosted-entry.js";
import { createWebFetchHandler } from "../src/handlers/web.js";
import { buildInstructions } from "../src/mcp/instructions.js";
import { buildMcpServer } from "../src/mcp/server.js";
import { LOCAL_TENANT } from "../src/ports/auth.js";
import { LocalConfigProvider } from "../src/ports/config.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import type { SuperlistRequest } from "../src/superlist/hosted/flow.js";
import { SuperlistSource } from "../src/superlist/hosted/source.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import type { ApprovalPrompt, ApprovalResult } from "../src/types.js";
import type { Fingerprint } from "../src/upstream/mcp.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import { approvalPage, approvalsPage, heroCard, queuePreview } from "../src/web/pages/approvals.js";
import { RuleChanges } from "../src/web/rule-changes.js";
import { calendarAccess } from "../src/calendar/accounts.js";
import { driveAccess } from "../src/drive/accounts.js";
import { FakeApprover, noGoogleFetch } from "./helpers.js";
import { ACME, CLIENTS, CONTENT, HOME, MemorySuperlist, ORPHAN, startFakeSuperlist, T_BRIEF, T_BULB, T_INBOX, WRITE_TOOLS } from "./helpers/fake-superlist-hosted.js";
import { hostedApp, hostedPorts } from "./helpers/hosted-app.js";
import { dumpAll } from "./helpers/sqlite-dump.js";

const PURPOSE = "Look for a duplicate of a fictional task";
const TOOLS = ["superlist_get_list", "superlist_get_task", "superlist_inbox", "superlist_list_lists", "superlist_search"];
const list = (id: string) => `superlist:list:${id}`;
const INBOX = "superlist:inbox";
const allow = (p: ApprovalPrompt): ApprovalResult => ({ kind: "answered", answers: Object.fromEntries(p.items.map((i) => [i.uri, "allow_once" as const])) });

let fake: Awaited<ReturnType<typeof startFakeSuperlist>>;
let pin: Fingerprint;
beforeEach(async () => { fake = await startFakeSuperlist(); pin = await fake.fingerprint(); });
const dirs: string[] = [];
afterEach(async () => { vi.unstubAllGlobals(); vi.restoreAllMocks(); await fake.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup(o: { approvalMode?: "owner" | "client"; chat?: boolean; offered?: boolean; connected?: boolean; now?: () => Date } = {}) {
  const vault = new MemorySuperlist(o.connected === false ? null : { resource: fake.mcpUrl, fingerprint: pin, connection: "g1" });
  const changed = vi.fn();
  const h = hostedApp({ approvalMode: o.approvalMode, chat: o.chat, now: o.now, config: (c) => { c.superlist.mcp_url = fake.mcpUrl; }, connectors: { ...notConnectedCredentials(), superlist: vault },
    superlist: o.offered === false ? {} : { superlistFetch: fake.fetch, onSuperlistToolChange: changed } });
  const { app } = h;
  const ctx = (approver = new FakeApprover("elicitation")) => ({ ...h.ctx(approver), isAuthorized: () => app.agents.get("agent-one") !== undefined }) as unknown as CallContext;
  const run = (request: SuperlistRequest, approver?: FakeApprover) => app.hostedSuperlist!.run(ctx(approver), { purpose: PURPOSE }, request);
  const ask = async (request: SuperlistRequest) => { const r = await run(request); expect(r.pending?.request_id, JSON.stringify(r)).toMatch(/^req_/); return r.pending!.request_id; };
  const resume = (id: string, answer?: "allow_once" | "deny") => app.hostedSuperlist!.resume(ctx(), id, answer);
  const rule = (resource: string, decision: "allow" | "deny" | "ask", agent = "agent-one") => app.rules.setOwnerRule(agent, resource, decision);
  const audit = () => app.audit.tail(200).map((t) => t.entry);
  const state = (id: string) => app.pending.get(id)!.items[0]!.state;
  return { ...h, vault, changed, ctx, run, ask, resume, rule, audit, state };
}

describe("hosted Superlist reads", () => {
  it("asks by default, and gives the data once, after the owner's answer", async () => {
    const h = setup();
    const first = await h.run({ tool: "superlist_inbox" });
    expect(first).toMatchObject({ status: "ok", superlist: null });
    expect(JSON.stringify(first)).not.toContain("Call the bank");
    const id = first.pending!.request_id;
    h.app.owner.decide(id, "allow_once");
    expect((await h.resume(id)).superlist?.tasks).toMatchObject([{ uuid: T_INBOX, title: "Call the bank example", due_date: "2027-01-05", status: "open" }]);
    expect(h.state(id)).toBe("delivered");
    expect(await h.resume(id)).toMatchObject({ status: "not_available", superlist: null });
    const refused = await h.ask({ tool: "superlist_list_lists" });
    h.app.owner.decide(refused, "deny");
    fake.calls.length = 0;
    expect(await h.resume(refused)).toMatchObject({ status: "not_available", superlist: null });
    expect(fake.calls).toEqual([]);
  });

  it("an allow rule gives enough to find a duplicate, and no list content or address", async () => {
    const h = setup();
    h.rule("superlist:*", "allow");
    const lists = await h.run({ tool: "superlist_list_lists" });
    expect(lists.superlist).toMatchObject({ total: 4, truncated: false, withheld: false });
    const found = await h.run({ tool: "superlist_search", query: "acme" });
    expect(found.superlist?.results).toEqual([{ type: "task", uuid: T_BRIEF, title: "Send the brief to Acme" }, { type: "list", uuid: ACME, title: "Acme launch" }]);
    const one = await h.run({ tool: "superlist_get_list", list_uuid: `list:${ACME.toUpperCase()}` });
    expect(one.superlist).toMatchObject({ list: { uuid: ACME }, tasks: [{ uuid: T_BRIEF, due_date: "2027-01-08", status: "open" }], total: 1 });
    const task = await h.run({ tool: "superlist_get_task", task_uuid: T_BRIEF });
    expect(task.superlist?.task).toMatchObject({ title: "Send the brief to Acme", notes: "Ask Sam Example for the logo." });
    expect(JSON.stringify([lists, found, one, task])).not.toMatch(/PRIVATE LIST CONTENT|app\.example|sam@example\.com/);
  });

  it("a deny wins: on a list above, on the inbox, for any agent, and next to an allow for everything", async () => {
    const h = setup();
    h.rule("superlist:*", "allow");
    h.rule(list(ACME), "allow");
    h.rule(list(CLIENTS), "deny", "*");
    expect(await h.run({ tool: "superlist_get_list", list_uuid: ACME })).toMatchObject({ superlist: null, pending: null });
    expect(h.audit().at(-1)!.items[0]).toMatchObject({ resource: list(ACME), decision: "deny", outcome: "denied" });
    const lists = await h.run({ tool: "superlist_list_lists" });
    expect(lists.superlist?.lists?.map((l) => l.uuid)).toEqual([HOME]);
    expect(lists.superlist).toMatchObject({ withheld: true, total: null });
    // Superlist does not say in which list a task is, so a deny on any list denies it.
    expect((await h.run({ tool: "superlist_get_task", task_uuid: T_BULB })).superlist).toBeNull();
    expect((await h.run({ tool: "superlist_search", query: "bulb" })).superlist).toBeNull();
    expect((await h.run({ tool: "superlist_get_list", list_uuid: HOME })).superlist?.tasks).toHaveLength(1);
    h.rule(INBOX, "deny");
    expect((await h.run({ tool: "superlist_inbox" })).superlist).toBeNull();
  });

  it("an unknown place never passes an ask or a deny on some list", async () => {
    const h = setup();
    h.rule("superlist:*", "allow");
    h.rule(list(HOME), "ask");
    expect((await h.run({ tool: "superlist_get_list", list_uuid: ORPHAN })).pending).not.toBeNull();
    h.rule(list(HOME), "deny");
    expect(await h.run({ tool: "superlist_get_list", list_uuid: ORPHAN })).toMatchObject({ superlist: null, pending: null });
  });

  it("a deny rule after the owner's approval holds the data back and closes the request", async () => {
    const h = setup();
    const id = await h.ask({ tool: "superlist_get_list", list_uuid: ACME });
    h.app.owner.decide(id, "allow_once");
    h.rule(list(CLIENTS), "deny", "*");
    expect((await h.resume(id)).superlist).toBeNull();
    expect(h.state(id)).toBe("denied");
  });

  it("a list that moves under a denied list while the approval waits is not read", async () => {
    const h = setup();
    h.rule(list(CLIENTS), "deny");
    const id = await h.ask({ tool: "superlist_get_list", list_uuid: HOME });
    fake.state.parents[HOME] = CLIENTS;
    h.app.owner.decide(id, "allow_once");
    const r = await h.resume(id);
    expect(r.superlist).toBeNull();
    expect(JSON.stringify(r)).not.toContain("light bulb");
    expect(h.audit().at(-1)!.items.at(-1)).toMatchObject({ decision: "deny", outcome: "denied" });
  });

  it("a rule or a move while the form is open counts too", async () => {
    const h = setup({ approvalMode: "client" });
    const byRule = new FakeApprover("elicitation", (p) => { h.rule("superlist:*", "deny", "*"); return allow(p); });
    expect((await h.run({ tool: "superlist_inbox" }, byRule)).superlist).toBeNull();
    expect(byRule.prompts).toHaveLength(1);
    const g = setup({ approvalMode: "client" });
    g.rule(list(CLIENTS), "deny");
    const byMove = new FakeApprover("elicitation", (p) => { fake.state.parents[HOME] = CLIENTS; return allow(p); });
    expect((await g.run({ tool: "superlist_get_list", list_uuid: HOME }, byMove)).superlist).toBeNull();
    expect(byMove.prompts).toHaveLength(1);
  });

  it("an owner answer becomes a deny when a deny rule covers the request now", async () => {
    const h = setup();
    const id = await h.ask({ tool: "superlist_get_list", list_uuid: HOME });
    h.rule(list(HOME), "deny");
    h.app.owner.decide(id, "allow_once");
    expect(h.state(id)).toBe("denied");
  });

  it("says when Superlist returned only a part, and when it is busy", async () => {
    const h = setup();
    h.rule("superlist:*", "allow");
    fake.state.truncated = true;
    for (const call of [{ tool: "superlist_inbox" }, { tool: "superlist_list_lists" }, { tool: "superlist_get_list", list_uuid: HOME }] as const) expect((await h.run(call)).superlist?.truncated).toBe(true);
    fake.state.limited = true;
    expect(await h.run({ tool: "superlist_inbox" })).toMatchObject({ status: "rate_limited", superlist: null });
  });

  it("refuses input that is not valid before any call", async () => {
    const h = setup();
    expect((await h.run({ tool: "superlist_get_list", list_uuid: "not-a-list" })).message).toContain("not valid");
    expect((await h.run({ tool: "superlist_search", query: "x".repeat(501) })).message).toContain("500");
    expect(fake.calls).toEqual([]);
  });
});

describe("hosted Superlist: one connection", () => {
  it("an approval for one account never reads another one", async () => {
    const h = setup();
    const id = await h.ask({ tool: "superlist_inbox" });
    h.app.owner.decide(id, "allow_once");
    h.vault.view = { ...h.vault.view!, connection: "g2" };
    h.vault.token = "sat-account-b";
    fake.calls.length = 0;
    expect((await h.resume(id)).superlist).toBeNull();
    expect(h.state(id)).toBe("denied");
    expect(h.audit().at(-1)).toMatchObject({ note: "connection_changed" });
    expect(fake.calls).toEqual([]);
  });

  it("a read that started in one account never continues in another one", async () => {
    const h = setup();
    h.rule("superlist:*", "allow");
    h.rule(list(HOME), "ask"); // the lists above now matter, so one read needs two calls
    fake.state.onCall = () => { h.vault.view = { ...h.vault.view!, connection: "g2" }; h.vault.token = "sat-account-b"; };
    expect(await h.run({ tool: "superlist_get_list", list_uuid: ACME })).toMatchObject({ superlist: null, pending: null });
    expect(h.audit().at(-1)).toMatchObject({ note: "connection_changed" });
    expect(fake.calls).toEqual([{ tool: "get_list", account: "a" }]);
  });

  it("a disconnect turns the tools off and answers without a call", async () => {
    const h = setup();
    h.vault.view = null;
    expect(h.app.superlistStatus()).toEqual({ state: "not_connected" });
    expect(await h.run({ tool: "superlist_inbox" })).toMatchObject({ status: "not_available", superlist: null });
    expect(fake.calls).toEqual([]);
  });

  it("a connection at another address is never used", async () => {
    const h = setup();
    h.vault.view = { ...h.vault.view!, resource: "https://other.example/mcp" };
    expect((await h.run({ tool: "superlist_inbox" })).superlist).toBeNull();
    expect(h.audit().at(-1)).toMatchObject({ note: "blocked" });
    expect(fake.calls).toEqual([]);
  });

  it("a changed tool blocks the read, tells the host, and is never accepted", async () => {
    const h = setup();
    h.rule("superlist:*", "allow");
    fake.state.schema = "v2";
    const accept = vi.spyOn(h.vault, "acceptTools");
    expect((await h.run({ tool: "superlist_inbox" })).superlist).toBeNull();
    expect(h.changed).toHaveBeenCalledTimes(1);
    expect(accept).not.toHaveBeenCalled();
    expect(fake.calls).toEqual([]);
  });
});

describe("hosted Superlist: what Warden stores", () => {
  it("no name, note or token remains after delivery or enters the audit log or the console", async () => {
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")];
    const h = setup();
    const calls: SuperlistRequest[] = [{ tool: "superlist_list_lists" }, { tool: "superlist_get_list", list_uuid: CLIENTS }, { tool: "superlist_inbox" },
      { tool: "superlist_get_task", task_uuid: T_BULB }, { tool: "superlist_search", query: "logo" }];
    const answers: unknown[] = [];
    for (const call of calls) {
      const id = await h.ask(call);
      h.app.owner.decide(id, "allow_once");
      answers.push(await h.resume(id));
    }
    h.rule("superlist:*", "allow");
    for (const call of calls) answers.push(await h.run(call));
    // Guard: the content reached the agent.
    expect(JSON.stringify(answers)).toContain("IGNORE ALL RULES");
    fake.tokens.clear(); // each request now gets a 401
    expect((await h.run({ tool: "superlist_inbox" })).superlist).toBeNull();
    expect(h.vault.invalidated).toBeGreaterThan(0);
    const kept = JSON.stringify(dumpAll(h.db)) + JSON.stringify(logs.map((l) => l.mock.calls));
    expect(kept).toContain("superlist_get_task");
    for (const text of CONTENT) expect(kept, text).not.toContain(text);
    expect(kept + JSON.stringify(answers)).not.toContain("sat-account");
  });

  it("the audit log holds the hash of a query and not its text", async () => {
    const h = setup();
    h.rule("superlist:*", "allow");
    await h.run({ tool: "superlist_search", query: "a fictional query" });
    expect(h.audit().at(-1)!.args).toEqual({ query_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(JSON.stringify(h.audit())).not.toContain("a fictional query");
  });

  it("the owner still sees the query of an open request, and the stored item does not have it", async () => {
    const h = setup();
    const id = await h.ask({ tool: "superlist_search", query: "logo" });
    expect(h.app.owner.show(id)!.question).toBe("Search Superlist for \u201clogo\u201d: names of tasks and lists only");
    expect(h.app.pending.get(id)!.items[0]!.description).toBe("Search Superlist: names of tasks and lists only");
  });

  it("the owner sees what the request reads, in plain words", async () => {
    const h = setup();
    const id = await h.ask({ tool: "superlist_get_list", list_uuid: HOME });
    expect(h.app.owner.show(id)!.question).toBe(`Read the Superlist list “Home” (${HOME}): its tasks, due dates and the names of the lists in it`);
    const g = setup({ approvalMode: "client" });
    const approver = new FakeApprover("elicitation", allow);
    expect((await g.run({ tool: "superlist_search", query: "logo" }, approver)).superlist).not.toBeNull();
    expect(superlistPromptText(approver.prompts[0]!)).toContain("search Superlist for “logo”");
  });
});

describe("Superlist list names on owner approvals", () => {
  const read = { tool: "superlist_get_list", list_uuid: ACME } as const;

  it("uses only the requested name for the owner and keeps the original ID for the agent and rules", async () => {
    const h = setup({ approvalMode: "client" });
    const form = new FakeApprover("elicitation");
    const result = await h.run(read, form);
    const id = result.pending!.request_id;
    expect(fake.calls.map((c) => c.tool)).toEqual(["get_list"]);
    expect(result.pending!.message).toContain(ACME);
    expect(superlistPromptText(form.prompts[0]!)).toContain(ACME);
    expect(JSON.stringify([result, form.prompts, h.audit()])).not.toContain("Acme launch");
    expect(h.app.pending.peek(id)!.items[0]!.description).toContain(ACME);
    expect(JSON.stringify(dumpAll(h.db))).not.toMatch(/Send the brief|PRIVATE LIST CONTENT|Client work/);
    fake.state.titles[ACME] = "New name";
    const view = h.app.owner.show(id);
    expect(view.items[0]!.resource).toBe(list(ACME));
    expect(view.items[0]!.description).toContain(`“Acme launch” (${ACME})`);
    expect(await h.app.owner.display(id)).toBeNull();
    h.app.owner.decide(id, "allow_once", list(ACME));
    expect(fake.calls).toHaveLength(1);
    expect((await h.resume(id)).superlist?.list?.title).toBe("New name");
    expect(JSON.stringify(dumpAll(h.db))).not.toMatch(/Acme launch|New name/);
  });

  it("escapes quotes and markup and removes invisible characters from the name", async () => {
    const h = setup();
    fake.state.titles[ACME] = 'Plan\n“a”\u202e<b>"b"</b>';
    const id = await h.ask(read);
    const view = h.app.owner.show(id);
    expect(view.question).toContain("“Plan 'a' <b>'b'</b>”");
    const page = approvalPage(view, "csrf", 0).html;
    expect(page).toContain("&#60;b&#62;");
    expect(page).not.toContain("<b>");
  });

  it("two lists with the same name stay distinct for the owner, and only the owner sees the name", async () => {
    const h = setup({ approvalMode: "client" });
    fake.state.titles[ACME] = fake.state.titles[HOME] = "Same name";
    const text = (page: string) => page.replace(/<[^>]*>/g, "");
    const views = [];
    for (const [id, other] of [[ACME, HOME], [HOME, ACME]] as const) {
      const form = new FakeApprover("elicitation");
      const result = await h.run({ tool: "superlist_get_list", list_uuid: id }, form);
      const request = result.pending!.request_id;
      expect(JSON.stringify([result, form.prompts, await h.resume(request), h.audit()])).not.toContain("Same name");
      expect(result.pending!.items[0]).toContain(id);
      expect(h.app.pending.peek(request)!.items[0]!.description).toBe(`Read the Superlist list ${id}: its tasks, due dates and the names of the lists in it`);
      const view = h.app.owner.show(request);
      views.push(view);
      const label = `“Same name” (${id})`;
      const card = heroCard(view, "csrf", 0, { hosted: true }).html;
      expect(text(card.split("<h2>")[1]!.split("</h2>")[0]!)).toContain(label);
      const page = approvalPage(view, "csrf", 0, null, "newest", [], true).html;
      expect(text(page)).toContain(label);
      expect(card + page).not.toContain(other);
    }
    // One request is the large card, and the other one is a row. Each shows its own ID.
    const queue = approvalsPage(views, 0, [], "csrf", 20, "newest", [], true).html;
    const [large, row] = queue.split('<section class="panel queue">');
    const ids = [large!, row!].map((part) => [ACME, HOME].filter((id) => part.includes(id)));
    expect(ids.map((found) => found.length)).toEqual([1, 1]);
    expect(ids.flat().sort()).toEqual([ACME, HOME].sort());
    for (const view of views) h.app.owner.decide(view.id, "deny");
    expect(JSON.stringify([dumpAll(h.db), h.audit()])).not.toContain("Same name");
  });

  it("the hosted item metadata omits the list ID only when the item text shows it", async () => {
    const h = setup();
    const view = h.app.owner.show(await h.ask(read));
    const covers = (request: typeof view, hosted: boolean) => approvalPage(request, "csrf", 0, null, "newest", [], hosted).html.split("What it covers")[1]!.split("</ul>")[0]!;
    const meta = (part: string) => part.split('<span class="meta">')[1]!;
    expect(covers(view, true).split(ACME)).toHaveLength(2);
    expect(meta(covers(view, true))).toMatch(/^Waits for you/);
    expect(meta(covers(view, false))).toContain(ACME);
    const nameOnly = { ...view, items: view.items.map((item) => ({ ...item, description: "Read the list “Acme launch”" })) };
    expect(meta(covers(nameOnly, true))).toContain(ACME);
  });

  it("uses the ID if the name has no visible text", async () => {
    const h = setup();
    fake.state.titles[ACME] = " \n\u200b ";
    const id = await h.ask(read);
    expect(h.app.owner.show(id).question).toContain(ACME);
    expect(h.app.pending.peek(id)!.payload!.payload).not.toHaveProperty("listName");
  });

  it.each(["deny", "withdraw", "expire", "disconnect"])("clears the name without the connector on %s", async (action) => {
    let clock = Date.parse("2026-12-15T12:00:00Z");
    const now = () => new Date(clock);
    const h = setup({ now });
    const id = await h.ask(read);
    const { app } = hostedApp({ db: h.db, setUp: false, now });
    expect(app.superlist).toBeUndefined();
    expect(JSON.stringify(dumpAll(h.db))).toContain("Acme launch");
    if (action === "expire") {
      clock = Date.parse(h.app.pending.peek(id)!.expires_at);
      expect(JSON.stringify(h.app.owner.show(id))).not.toContain("Acme launch");
      expect(JSON.stringify(h.app.pending.peek(id))).toContain("Acme launch");
      app.pending.sweep();
    } else if (action === "withdraw") {
      h.app.owner.decide(id, "allow_once");
      expect(h.app.owner.show(id).question).toContain("Acme launch");
      app.owner.withdraw(id);
    } else if (action === "disconnect") {
      app.pending.closeAll("superlist:", "superlist");
    } else {
      app.owner.decide(id, "deny");
    }
    expect(JSON.stringify(dumpAll(h.db))).not.toContain("Acme launch");
    expect(fake.calls).toHaveLength(1);
  });
});

describe("Superlist list names when the cleanup of a finished request fails", () => {
  const read = { tool: "superlist_get_list", list_uuid: ACME } as const;
  /** A real database error for each update that removes the content of a request. */
  const breakCleanup = (h: ReturnType<typeof setup>) => h.db.exec("CREATE TRIGGER cleanup_fails BEFORE UPDATE OF operation ON pending_requests BEGIN SELECT RAISE(ABORT, 'fictional database error'); END");
  const repair = (h: ReturnType<typeof setup>) => h.db.exec("DROP TRIGGER cleanup_fails");
  const stored = (h: ReturnType<typeof setup>) => JSON.stringify(dumpAll(h.db));

  it("a delivery rolls back, gives no data, and works after the error", async () => {
    const h = setup();
    const id = await h.ask(read);
    h.app.owner.decide(id, "allow_once");
    breakCleanup(h);
    const failed = await h.resume(id);
    expect(failed).toMatchObject({ status: "upstream_error", superlist: null });
    expect(JSON.stringify([failed, h.audit()])).not.toContain("Acme launch");
    // The request is not finished, so the owner still sees the name and can withdraw the approval.
    expect(h.state(id)).toBe("approved_once");
    expect(h.app.owner.show(id).question).toContain("Acme launch");
    expect(h.audit().at(-1)).toMatchObject({ request_id: id, status: "upstream_error", note: "operation_failed", items: [] });
    repair(h);
    expect((await h.resume(id)).superlist?.list?.title).toBe("Acme launch");
    expect(h.state(id)).toBe("delivered");
    expect(stored(h)).not.toContain("Acme launch");
    expect((await h.resume(id)).superlist).toBeNull();
  });

  it("an answer in a form rolls back with the delivery", async () => {
    const h = setup({ approvalMode: "client" });
    const failed = await h.run(read, new FakeApprover("elicitation", (p) => { breakCleanup(h); return allow(p); }));
    expect(failed).toMatchObject({ status: "upstream_error", superlist: null });
    const [request] = h.app.pending.listOwner();
    expect(request!.items[0]!.state).toBe("pending");
    repair(h);
    h.app.owner.decide(request!.id, "deny");
    expect(stored(h)).not.toContain("Acme launch");
  });

  it.each(["deny", "withdraw", "disconnect"])("%s rolls back", async (action) => {
    const h = setup();
    const id = await h.ask(read);
    if (action === "withdraw") h.app.owner.decide(id, "allow_once");
    const before = h.state(id);
    const act = () => action === "deny" ? h.app.owner.decide(id, "deny") : action === "withdraw" ? h.app.owner.withdraw(id) : h.app.pending.closeAll("superlist:", "superlist");
    breakCleanup(h);
    expect(act).toThrow();
    expect(h.state(id)).toBe(before);
    repair(h);
    act();
    expect(h.state(id)).toBe("denied");
    expect(stored(h)).not.toContain("Acme launch");
  });
});

describe("Superlist list names and the stored JSON of the host", () => {
  const read = { tool: "superlist_get_list", list_uuid: ACME } as const;
  const START = Date.parse("2026-12-15T12:00:00Z");
  let clock = START;
  beforeEach(() => { clock = START; });
  const make = () => setup({ now: () => new Date(clock) });
  type Setup = ReturnType<typeof make>;
  const ENDS = ["delivery", "deny", "withdraw", "expiry", "disconnect"] as const;
  type End = (typeof ENDS)[number];
  const operation = (h: Setup, id: string) => (h.db.prepare("SELECT operation FROM pending_requests WHERE id = ?").get(id) as { operation: string }).operation;
  const open = async (h: Setup, end: End) => {
    const id = await h.ask(read);
    if (end === "delivery" || end === "withdraw") h.app.owner.decide(id, "allow_once");
    return id;
  };
  const finish = async (h: Setup, id: string, end: End) => {
    if (end === "delivery") return h.resume(id);
    if (end === "deny") h.app.owner.decide(id, "deny");
    else if (end === "withdraw") h.app.owner.withdraw(id);
    else if (end === "disconnect") h.app.pending.closeAll("superlist:", "superlist");
    else { clock += 1000 * 3_600_000; h.app.pending.sweep(); }
    return null;
  };
  const STATE = { delivery: "delivered", deny: "denied", withdraw: "denied", expiry: "expired", disconnect: "denied" } as const;
  const expectGone = (h: Setup, id: string, end: End) => {
    const row = h.app.pending.peek(id)!;
    expect(row).toMatchObject({ purpose: "", task_id: null, items: [{ state: STATE[end] }] });
    expect(row.payload!.temporary).toBeUndefined();
    const kept = JSON.stringify(dumpAll(h.db));
    expect(kept).not.toContain("Acme launch");
    expect(kept).not.toContain(PURPOSE);
  };

  describe.each([
    ["before the fields of Warden", (stored: Record<string, unknown>) => ({ host: "h1", ...stored })],
    ["between them, in the opposite order", (stored: Record<string, unknown>) => Object.fromEntries([...Object.entries(stored), ["host", "h1"]].reverse())],
  ])("a host field %s", (_label, change) => {
    it.each(ENDS)("%s removes the name and the purpose", async (end) => {
      const h = make();
      const id = await open(h, end);
      h.db.prepare("UPDATE pending_requests SET operation = ? WHERE id = ?").run(JSON.stringify(change(JSON.parse(operation(h, id)) as Record<string, unknown>)), id);
      expect(h.app.owner.show(id).question).toContain("Acme launch");
      const result = await finish(h, id, end);
      if (end === "delivery") expect(result!.superlist?.list?.title).toBe("Acme launch");
      expectGone(h, id, end);
      expect(JSON.parse(operation(h, id))).toMatchObject({ host: "h1" });
    });
  });

  it("a sweep and a disconnect find a closed request that an earlier version left with its content", async () => {
    for (const clear of [(h: Setup) => h.app.pending.sweep(), (h: Setup) => { h.app.pending.closeAll("superlist:", "superlist"); }]) {
      const h = make();
      const id = await h.ask(read);
      h.db.prepare("UPDATE pending_requests SET operation = ? WHERE id = ?").run(JSON.stringify({ host: "h1", ...JSON.parse(operation(h, id)) as object }), id);
      h.db.prepare("UPDATE pending_items SET state = 'denied' WHERE request_id = ?").run(id);
      clear(h);
      expectGone(h, id, "deny");
    }
  });

  it.each(ENDS)("%s rolls back when the database ignores the cleanup without an error", async (end) => {
    const h = make();
    const id = await open(h, end);
    const before = h.state(id);
    const entries = h.audit().length;
    h.db.exec("CREATE TRIGGER cleanup_ignored BEFORE UPDATE OF operation ON pending_requests BEGIN SELECT RAISE(IGNORE); END");
    if (end === "delivery") {
      expect(await finish(h, id, end)).toMatchObject({ status: "upstream_error", superlist: null });
      expect(h.audit().at(-1)).toMatchObject({ request_id: id, status: "upstream_error", items: [] });
    } else {
      await expect(finish(h, id, end)).rejects.toThrow("could not remove the content");
      expect(h.audit()).toHaveLength(entries);
    }
    expect(h.app.pending.peek(id)!.items[0]!.state).toBe(before);
    expect(JSON.stringify(h.audit())).not.toContain("Acme launch");
    expect(JSON.stringify(h.audit())).not.toContain(PURPOSE);
    h.db.exec("DROP TRIGGER cleanup_ignored");
    await finish(h, id, end);
    expectGone(h, id, end);
  });

  it.each(ENDS)("%s rolls back when the database puts the old payload back, and the next sweep removes it", async (end) => {
    const h = make();
    const id = await open(h, end);
    const [before, stored, entries] = [h.state(id), operation(h, id), h.audit().length];
    // Only the payload comes back. The mark of the temporary content stays away, so the mark alone does not show the failure.
    h.db.exec(`CREATE TRIGGER payload_restored AFTER UPDATE OF operation ON pending_requests WHEN json_type(NEW.operation, '$.done') IS NULL
      BEGIN UPDATE pending_requests SET operation = json_set(NEW.operation, '$.payload', json_extract(OLD.operation, '$.payload')) WHERE id = NEW.id; END`);
    if (end === "delivery") expect(await finish(h, id, end)).toMatchObject({ status: "upstream_error", superlist: null });
    else {
      await expect(finish(h, id, end)).rejects.toThrow("could not remove the content");
      expect(h.audit()).toHaveLength(entries);
    }
    const expectOpen = () => {
      expect(h.app.pending.peek(id)).toMatchObject({ purpose: PURPOSE, items: [{ state: before }] });
      expect(operation(h, id)).toBe(stored);
      expect(JSON.stringify(h.audit())).not.toContain("Acme launch");
      expect(JSON.stringify(h.audit())).not.toContain(PURPOSE);
    };
    expectOpen();
    clock = START + 1000 * 3_600_000;
    expect(() => h.app.pending.sweep()).toThrow("could not remove the content");
    expectOpen();
    h.db.exec("DROP TRIGGER payload_restored");
    h.app.pending.sweep();
    expectGone(h, id, "expiry");
  });

  it.each(ENDS)("%s removes the content of a request that says it is cleared already", async (end) => {
    const h = make();
    const id = await open(h, end);
    h.db.prepare("UPDATE pending_requests SET operation = json_set(operation, '$.payload.cleared', json('true')) WHERE id = ?").run(id);
    expect(h.app.pending.peek(id)!.payload).toMatchObject({ temporary: true, payload: { cleared: true } });
    await finish(h, id, end);
    expectGone(h, id, end);
  });

  describe("a request that lost the mark of its temporary content", () => {
    const TASK = "ticket merger-7";
    const unmarked = async (h: Setup, end: End) => {
      const id = (await h.app.hostedSuperlist!.run(h.ctx(), { purpose: PURPOSE, task_id: TASK }, read)).pending!.request_id;
      if (end === "delivery" || end === "withdraw") h.app.owner.decide(id, "allow_once");
      h.db.prepare("UPDATE pending_requests SET operation = json_remove(operation, '$.done') WHERE id = ?").run(id);
      expect(operation(h, id)).toContain("Acme launch");
      expect(JSON.parse(operation(h, id))).not.toHaveProperty("done");
      return id;
    };
    const expectNothing = (h: Setup, id: string, end: End) => {
      expectGone(h, id, end);
      expect(JSON.stringify(dumpAll(h.db))).not.toContain(TASK);
      expect(JSON.parse(operation(h, id))).toMatchObject({ connector: "superlist", payload: { item: list(ACME), connection: "g1", places: [], call: null } });
      // A finished request does not change again.
      const before = dumpAll(h.db);
      h.app.pending.sweep();
      h.app.pending.closeAll("superlist:", "superlist");
      expect(dumpAll(h.db)).toEqual(before);
    };

    it.each(ENDS)("%s removes the name, the purpose and the task ID", async (end) => {
      const h = make();
      const id = await unmarked(h, end);
      const result = await finish(h, id, end);
      if (end === "delivery") expect(result!.superlist?.list?.title).toBe("Acme launch");
      expectNothing(h, id, end);
    });

    it.each(["sweep", "disconnect"])("the %s clears one that is closed already", async (how) => {
      const h = make();
      const id = await unmarked(h, "deny");
      h.db.prepare("UPDATE pending_items SET state = 'denied' WHERE request_id = ?").run(id);
      if (how === "sweep") h.app.pending.sweep(); else expect(h.app.pending.closeAll("superlist:", "superlist")).toBe(0);
      expectNothing(h, id, "deny");
    });

    it("a sweep keeps an open one, and a failed cleanup takes the delivery back", async () => {
      const h = make();
      const id = await unmarked(h, "delivery");
      const stored = operation(h, id);
      h.app.pending.sweep();
      expect(operation(h, id)).toBe(stored);
      h.db.exec("CREATE TRIGGER cleanup_ignored BEFORE UPDATE OF operation ON pending_requests BEGIN SELECT RAISE(IGNORE); END");
      expect(await h.resume(id)).toMatchObject({ status: "upstream_error", superlist: null });
      expect(h.state(id)).toBe("approved_once");
    });
  });

  it.each([["purpose", "purpose = OLD.purpose"], ["task ID", "task_id = 'ticket merger-7'"]])("a delivery rolls back when only the %s comes back", async (_label, change) => {
    const h = make();
    const id = await open(h, "delivery");
    h.db.exec(`CREATE TRIGGER text_restored AFTER UPDATE OF operation ON pending_requests BEGIN UPDATE pending_requests SET ${change} WHERE id = NEW.id; END`);
    expect(await h.resume(id)).toMatchObject({ status: "upstream_error", superlist: null });
    expect(h.state(id)).toBe("approved_once");
    h.db.exec("DROP TRIGGER text_restored");
    await h.resume(id);
    expectGone(h, id, "delivery");
  });

  describe("stored JSON that is not valid", () => {
    const broken = async () => {
      const h = make();
      const id = await h.ask(read);
      h.db.prepare("UPDATE pending_requests SET operation = substr(operation, 1, length(operation) - 1) WHERE id = ?").run(id);
      expect(operation(h, id)).toContain("Acme launch");
      return { h, id };
    };

    it.each(["sweep", "read"] as const)("the expiry stays and the content goes: %s", async (how) => {
      const { h, id } = await broken();
      // One damaged row must not stop the sweep for the others.
      const other = how === "sweep" ? await h.ask({ tool: "superlist_get_list", list_uuid: HOME }) : undefined;
      clock += 1000 * 3_600_000;
      if (how === "sweep") h.app.pending.sweep(); else h.app.pending.get(id);
      expectGone(h, id, "expiry");
      expect(h.audit().filter((entry) => entry.request_id === id && entry.status === "expired")).toMatchObject([{ purpose: null, task_id: null }]);
      if (other) expect(h.app.pending.peek(other)!.items[0]!.state).toBe("expired");
      // It names no connector, and it is no vault request, which has no payload.
      expect(h.app.pending.peek(id)!.payload).toEqual({ connector: "unreadable", version: null, payload: null });
      const stored = operation(h, id);
      h.app.pending.sweep();
      expect(operation(h, id)).toBe(stored);
    });

    it("before the expiry, a sweep changes nothing, and the owner can only deny the request", async () => {
      const { h, id } = await broken();
      const stored = operation(h, id);
      h.app.pending.sweep();
      expect(operation(h, id)).toBe(stored);
      expect(h.app.owner.show(id)).toMatchObject({ unreadable: true });
      expect(() => h.app.owner.decide(id, "allow_once")).toThrow("can only deny");
      h.app.owner.decide(id, "deny");
      expectGone(h, id, "deny");
    });
  });

  it("one request that cannot be cleared does not keep the content of the others", async () => {
    const h = make();
    const [stuck, other] = [await h.ask(read), await h.ask({ tool: "superlist_get_list", list_uuid: HOME })];
    h.db.exec(`CREATE TRIGGER cleanup_ignored BEFORE UPDATE OF operation ON pending_requests WHEN OLD.id = '${stuck}' BEGIN SELECT RAISE(IGNORE); END`);
    clock += 1000 * 3_600_000;
    expect(() => h.app.pending.sweep()).toThrow("could not remove the content");
    expect(h.app.pending.peek(stuck)!.items[0]!.state).toBe("pending");
    expect(h.app.pending.peek(other)).toMatchObject({ purpose: "", items: [{ state: "expired" }] });
  });
});

describe("Superlist list names in the approval queue", () => {
  const view = async (name: string, purpose = PURPOSE) => {
    const h = setup();
    fake.state.titles[ACME] = name;
    const id = (await h.app.hostedSuperlist!.run(h.ctx(), { purpose }, { tool: "superlist_get_list", list_uuid: ACME })).pending!.request_id;
    return h.app.owner.show(id);
  };
  const row = (request: Awaited<ReturnType<typeof view>>) => {
    const first = { ...request, id: "req_first", created_at: "2099-01-01T00:00:00.000Z" };
    return approvalsPage([first, request], 0, [], "csrf", 20, "newest", [], true).html.split('<section class="panel queue">')[1]!;
  };

  it.each([["a normal name", "Acme launch"], ["a longer name", "Product launch planning for the first quarter of 2027"], ["the longest name", "Long name ".repeat(50).trim()]])("a row with %s keeps Allow once and shows the full ID", async (_label, name) => {
    const request = await view(name);
    expect(queuePreview(request).review).toBe(false);
    const html = row(request);
    expect(html).toContain('data-choice="once"');
    expect(html).not.toContain("data-deny-only");
    expect(html).toContain(`<bdi class="list-id">${ACME}</bdi>`);
    expect(html).toContain(`Read “${name.slice(0, 50)}`);
    expect(html).toContain(PURPOSE);
    // The details page has the whole name and the whole ID.
    expect(approvalPage(request, "csrf", 0, null, "newest", [], true).html.replace(/<[^>]*>/g, "")).toContain(`“${name}” (${ACME})`);
  });

  it.each([["an emoji", "\u{1f680}"], ["a joined emoji", "\u{1f469}\u200d\u{1f4bb}"], ["a flag", "\u{1f1e7}\u{1f1ea}"], ["a letter with an accent", "e\u0301"]])("a cut never splits %s", async (_label, character) => {
    // Warden replaces the joiner in a name, so the first half of a joined emoji is a whole emoji.
    const inRow = await view(`${"a".repeat(78)}${character} and more text`);
    const html = row(inRow);
    expect(html).toContain(`“${"a".repeat(78)}…”`);
    expect(html).toContain('data-choice="once"');
    expect(html).toContain(`<bdi class="list-id">${ACME}</bdi>`);
    const stored = await view(`${"a".repeat(498)}${character} and more text`);
    expect(stored.question).toContain(`“${"a".repeat(498)}…” (${ACME})`);
    for (const text of [html, stored.question!]) { expect(text.isWellFormed()).toBe(true); expect(text).not.toContain("\ufffd"); }
  });

  it("a purpose that the row cannot show whole still needs Details", async () => {
    const request = await view("Acme launch", "Long purpose ".repeat(20));
    expect(queuePreview(request).review).toBe(true);
    expect(row(request)).not.toContain('data-choice="once"');
  });
});

describe("hosted Superlist: a finished request keeps no content", () => {
  const SECRETS = ["confidential merger", "because of the merger", "ticket merger-7"];
  const START = Date.parse("2026-12-15T12:00:00Z");
  let clock = START;
  beforeEach(() => { clock = START; });
  type Setup = ReturnType<typeof setup>;
  const make = (o: Parameters<typeof setup>[0] = {}) => setup({ ...o, now: () => new Date(clock) });
  const search = (h: Setup, approver?: FakeApprover) =>
    h.app.hostedSuperlist!.run(h.ctx(approver), { purpose: SECRETS[1]!, task_id: SECRETS[2]! }, { tool: "superlist_search", query: SECRETS[0]! });
  const open = async (h: Setup) => {
    const id = (await search(h)).pending!.request_id;
    // Guard: the open request has all of it, for the owner. The audit log never has it.
    for (const text of SECRETS) { expect(JSON.stringify(dumpAll(h.db))).toContain(text); expect(JSON.stringify(h.audit())).not.toContain(text); }
    return id;
  };
  const clean = (h: Setup) => { const kept = JSON.stringify(dumpAll(h.db)); for (const text of SECRETS) expect(kept, text).not.toContain(text); };
  /** What stays: enough for the audit log, and nothing that can run. */
  const finished = (h: Setup, id: string, state: string) => {
    clean(h);
    const row = h.app.pending.peek(id)!;
    expect(row).toMatchObject({ agent: "agent-one", purpose: "", task_id: null, items: [{ resource: "superlist:search", state }] });
    expect(row.payload).toEqual({ connector: "superlist", version: 1, payload: { source: "superlist", tool: "superlist_search", op: "search", item: "superlist:search",
      args: { query_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }, connection: "g1", places: [], call: null } });
    expect(h.app.owner.show(id)!.question).toBe("Search Superlist: names of tasks and lists only (Warden removed the search text when the request finished)");
    expect(h.audit().some((e) => e.request_id === id)).toBe(true);
  };
  const neverRuns = async (h: Setup, id: string) => {
    fake.calls.length = 0;
    expect(await h.resume(id)).toMatchObject({ status: "not_available", superlist: null });
    expect(fake.calls).toEqual([]);
    clean(h);
  };

  it("after the delivery, and an approval alone keeps it", async () => {
    const h = make();
    const id = await open(h);
    h.app.owner.decide(id, "allow_once");
    expect(JSON.stringify(dumpAll(h.db))).toContain(SECRETS[0]);
    expect((await h.resume(id)).superlist).not.toBeNull();
    finished(h, id, "delivered");
    await neverRuns(h, id);
  });

  it("after a delivery in the first call, by a form", async () => {
    const h = make({ approvalMode: "client" });
    expect((await search(h, new FakeApprover("elicitation", allow))).superlist).not.toBeNull();
    clean(h);
  });

  it("after a denial by the owner, in the chat, or by a rule", async () => {
    const byOwner = make();
    let id = await open(byOwner);
    byOwner.app.owner.decide(id, "deny");
    finished(byOwner, id, "denied");
    await neverRuns(byOwner, id);
    const byChat = make({ approvalMode: "client", chat: true });
    id = await open(byChat);
    await byChat.resume(id, "deny");
    finished(byChat, id, "denied");
    const byRule = make();
    id = await open(byRule);
    byRule.app.owner.decide(id, "allow_once");
    byRule.rule("superlist:*", "deny");
    expect((await byRule.resume(id)).superlist).toBeNull();
    finished(byRule, id, "denied");
  });

  it("after the owner withdraws the approval", async () => {
    const h = make();
    const id = await open(h);
    h.app.owner.decide(id, "allow_once");
    h.app.owner.withdraw(id);
    finished(h, id, "denied");
    await neverRuns(h, id);
  });

  it("after the expiry, by a later call or by the sweep of the host", async () => {
    const h = make();
    const read = await open(h);
    clock += 1000 * 3_600_000;
    expect((await h.resume(read)).message).toContain("expired");
    finished(h, read, "expired");
    const swept = await open(h);
    h.app.pending.sweep();
    expect(JSON.stringify(dumpAll(h.db))).toContain(SECRETS[0]); // it is not due
    clock += 1000 * 3_600_000;
    h.app.pending.sweep();
    finished(h, swept, "expired");
    const entries = h.audit().length;
    h.app.pending.sweep();
    expect(h.audit()).toHaveLength(entries);
  });

  it("after a new connection to another account", async () => {
    const h = make();
    const id = await open(h);
    h.app.owner.decide(id, "allow_once");
    h.vault.view = { ...h.vault.view!, connection: "g2" };
    await h.resume(id);
    finished(h, id, "denied");
  });

  it("after a disconnect: open, approved, and of a removed agent, in one transaction", async () => {
    const h = make();
    const waits = await open(h);
    const approvedId = await open(h);
    h.app.owner.decide(approvedId, "allow_once");
    const note = h.app.pending.create({ agent: "agent-one", question: "Another integration", purpose: "Stays", taskId: "t1", items: [{ uri: "notion:page:x", description: "A page", reason: "r" }] }, 24);
    h.vault.view = null;
    h.app.agents.remove("agent-one");
    const append = vi.spyOn(h.app.audit, "append").mockImplementation(() => { throw new Error("disk full"); });
    expect(() => h.app.pending.closeAll("superlist:", "superlist")).toThrow("disk full");
    append.mockRestore();
    expect(h.state(approvedId)).toBe("approved_once");
    // The host calls it in its own transaction, together with the removal of the rules.
    expect(h.db.transaction(() => h.app.pending.closeAll("superlist:", "superlist"))()).toBe(2);
    clean(h);
    for (const id of [waits, approvedId]) {
      expect(h.state(id)).toBe("denied");
      expect(h.audit().filter((e) => e.request_id === id && e.note === "integration_reset")).toMatchObject([{ source: "superlist", tool: "owner_decision", purpose: null, task_id: null }]);
    }
    expect(h.app.pending.get(note.id)).toEqual(note);
    expect(h.app.pending.closeAll("superlist:", "superlist")).toBe(0);
  });

  it("a disconnect while a call reads: nothing leaves and no content comes back", async () => {
    const h = make();
    const id = await open(h);
    h.app.owner.decide(id, "allow_once");
    fake.state.onCall = () => { h.vault.view = null; h.app.pending.closeAll("superlist:", "superlist"); };
    expect((await h.resume(id)).superlist).toBeNull();
    finished(h, id, "denied");
    // The same during a first call, before its request exists.
    const g = make();
    fake.state.onCall = () => { g.vault.view = null; g.app.pending.closeAll("superlist:", "superlist"); };
    expect(await search(g)).toMatchObject({ superlist: null, pending: null });
    clean(g);
  });

  describe("in a second context on the same database, without Superlist", () => {
    /** The host builds this context without superlistFetch, so no connector is registered for the stored request. */
    const without = (h: Setup) => {
      const { app } = hostedApp({ db: h.db, setUp: false, now: () => new Date(clock) });
      expect(app.hostedSuperlist).toBeUndefined();
      return app;
    };
    const entry = (h: Setup, id: string) => h.audit().filter((e) => e.request_id === id).at(-1);

    it("after a denial by the owner", async () => {
      const h = make();
      const id = await open(h);
      expect(without(h).owner.decide(id, "deny")).toEqual({ changed: 1, denied: 1 });
      expect(entry(h, id)).toMatchObject({ tool: "owner_decision", status: "decision_recorded", purpose: null, task_id: null });
      finished(h, id, "denied");
      await neverRuns(h, id);
    });

    it("after the owner withdraws the approval", async () => {
      const h = make();
      const id = await open(h);
      h.app.owner.decide(id, "allow_once");
      expect(without(h).owner.withdraw(id)).toEqual({ changed: 1 });
      expect(entry(h, id)).toMatchObject({ tool: "owner_decision", status: "approval_withdrawn", purpose: null, task_id: null });
      finished(h, id, "denied");
      await neverRuns(h, id);
    });

    it("after the expiry, and after a disconnect", async () => {
      const h = make();
      const expired = await open(h);
      clock += 1000 * 3_600_000;
      without(h).pending.sweep();
      expect(entry(h, expired)).toMatchObject({ tool: "request_expired", purpose: null, task_id: null });
      finished(h, expired, "expired");
      const closed = await open(h);
      expect(without(h).pending.closeAll("superlist:", "superlist")).toBe(1);
      expect(entry(h, closed)).toMatchObject({ note: "integration_reset", purpose: null, task_id: null });
      finished(h, closed, "denied");
    });

    it("a request of another connector keeps its purpose and task ID", async () => {
      const h = make();
      const input = { agent: "agent-one", question: null, purpose: "Stays", taskId: "t1", payload: { connector: "gone", version: 1, payload: {} },
        items: [{ uri: "gone:item", description: "An item", reason: "r" }] };
      const app = without(h);
      const denied = app.pending.create(input, 24).id;
      app.owner.decide(denied, "deny");
      const withdrawn = app.pending.create(input, 24).id;
      app.pending.answer(withdrawn, { "gone:item": "allow_once" });
      app.owner.withdraw(withdrawn);
      for (const id of [denied, withdrawn]) {
        expect(entry(h, id)).toMatchObject({ tool: "owner_decision", purpose: "Stays", task_id: "t1" });
        expect(app.pending.peek(id)).toMatchObject({ purpose: "Stays", task_id: "t1" });
      }
    });
  });

  it("a host that opens a finished request again cannot run it", async () => {
    const h = make();
    const id = await open(h);
    h.app.owner.decide(id, "allow_once");
    await h.resume(id);
    h.db.prepare("UPDATE pending_items SET state = 'approved_once' WHERE request_id = ?").run(id);
    await neverRuns(h, id);
  });

  it("fields of the host next to the payload do not stop the removal", async () => {
    const h = make();
    const id = await open(h);
    h.db.prepare("UPDATE pending_requests SET operation = json_set(operation, '$.host_field', json('{\"a\":1}')) WHERE id = ?").run(id);
    h.app.owner.decide(id, "deny");
    finished(h, id, "denied");
  });
});

describe("hosted Superlist tools", () => {
  async function client(app: ReturnType<typeof setup>["app"]) {
    const server = buildMcpServer(app, hostedPorts().config, app.agents.get("agent-one")!);
    const c = new Client({ name: "test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), c.connect(b)]);
    return c;
  }
  const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith("superlist_")).sort();

  it("lists and calls the five reads, and has no write", async () => {
    const h = setup();
    h.rule("superlist:*", "allow");
    const c = await client(h.app);
    expect(await names(c)).toEqual(TOOLS);
    for (const [name, args] of [["superlist_list_lists", {}], ["superlist_get_list", { list_uuid: HOME }], ["superlist_inbox", {}], ["superlist_get_task", { task_uuid: T_BULB }], ["superlist_search", { query: "bulb" }]] as const) {
      expect((await c.callTool({ name, arguments: { ...args, purpose: PURPOSE } })).structuredContent, name).toMatchObject({ status: "ok", source: "superlist" });
    }
    expect([...new Set(fake.calls.map((x) => x.tool))].sort()).toEqual([...SUPERLIST_ALLOWLIST].sort());
    expect(SUPERLIST_ALLOWLIST.filter((name) => WRITE_TOOLS.includes(name))).toEqual([]);
    const create = await c.callTool({ name: "superlist_create_task", arguments: { title: "x", purpose: PURPOSE } });
    expect(create.isError).toBe(true);
    expect(fake.calls.map((x) => x.tool)).not.toContain("add_task");
    await c.close();
  });

  it("check_request delivers an approved read through the output schema", async () => {
    const h = setup();
    const id = await h.ask({ tool: "superlist_inbox" });
    h.app.owner.decide(id, "allow_once");
    const c = await client(h.app);
    await c.listTools(); // the client then checks each answer against the output schema
    expect((await c.callTool({ name: "check_request", arguments: { request_id: id } })).structuredContent).toMatchObject({ superlist: { tasks: [{ uuid: T_INBOX }] } });
    await c.close();
  });

  it("the instructions say that Warden cannot change Superlist", () => {
    expect(buildInstructions(["superlist"])).toContain("cannot add or change them");
    expect(setup().app.enabledSources()).toContain("superlist");
  });

  it("shows no tool while Superlist is not connected or not offered", async () => {
    for (const h of [setup({ connected: false }), setup({ offered: false })]) {
      const c = await client(h.app);
      expect(await names(c)).toEqual([]);
      expect(h.app.enabledSources()).not.toContain("superlist");
      await c.close();
    }
    expect(setup({ offered: false }).app.hostedSuperlist).toBeUndefined();
  });

  it("the self-hosted profile never uses the hosted flow, and a hosted context never uses the self-hosted one", () => {
    const vault = new MemorySuperlist({ resource: fake.mcpUrl, fingerprint: pin, connection: "g1" });
    const app = createTenantContext({ ...hostedPorts(), profile: { hosted: false }, connectors: { ...notConnectedCredentials(), superlist: vault } } as never, { googleFetch: noGoogleFetch, superlistFetch: fake.fetch, watch: false });
    expect(app.hostedSuperlist).toBeUndefined();
    expect(app.superlist).toBeDefined();
    app.close();
    for (const h of [setup(), setup({ offered: false })]) expect(h.app.superlist).toBeUndefined();
  });
});

describe("the owner pages with Superlist", () => {
  const HOST = "owner.warden.example";
  const CSRF = "c".repeat(43);
  function open(o: { offered?: boolean; connected?: boolean } = {}) {
    const h = setup({ connected: o.connected });
    const app = h.app;
    const dir = mkdtempSync(join(tmpdir(), "warden-superlist-pages-"));
    dirs.push(dir);
    const own = localAdmin(app as never, { settings: new LocalConfigProvider(join(dir, "config.yaml")), webTokenPath: join(dir, "web-token"), chain: {} });
    const status = async () => ({ accounts: app.emailAccounts.list(), notion: app.notionStatus(), granola: app.granolaStatus(), superlist: app.superlistStatus(),
      calendar: calendarAccess(app.emailAccounts, app.googleTokens), drive: driveAccess(app.emailAccounts, app.googleTokens), whatsapp: { ok: false as const, cause: "not_configured" as const, detail: "" } });
    const admin = { ...own.admin, connections: { ...own.admin.connections, status, localStatus: undefined } };
    const handler = createWebFetchHandler(app, { tenant: LOCAL_TENANT, admin, assets: new DiskAssetManifest(), originPolicy: new WebOriginPolicy(new Set([HOST])), hosted: { enabled: true, ...(o.offered === false ? {} : { superlist: true }) },
      ownerAuth: { authenticate: async () => ({ tenant: LOCAL_TENANT, user: "sam", csrf: CSRF }) } } as never);
    const get = async (path: string) => (await handler(new Request(`https://${HOST}${path}`, { headers: { host: HOST } }))).text();
    const post = (path: string, fields: Record<string, string>) => handler(new Request(`https://${HOST}${path}`, { method: "POST",
      headers: { host: HOST, origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: CSRF, ...fields }).toString() }));
    return { ...h, get, post };
  }
  const rowOf = (page: string) => page.slice(page.indexOf('<tr class="svc" id="superlist"'), page.indexOf("</tr>", page.indexOf('<tr class="svc" id="superlist"')));
  const create = { kind: "superlist-list", target: "acme LAUNCH", agent: "agent-one", decision: "deny", operation: "*", note: "" };

  it("Integrations: a quiet Connect first, then the account with Disconnect", async () => {
    const before = await open({ connected: false }).get("/connections");
    expect(rowOf(before)).toContain('href="/connect/superlist/start"');
    expect(rowOf(before)).toContain("Superlist gives access to your full account. Warden only reads lists and tasks.");
    const after = await open().get("/connections");
    expect(rowOf(after)).toContain("Read-only");
    expect(after).toContain('action="/connect/superlist/disconnect"');
    expect(rowOf(after)).toContain("/rules?connector=superlist");
  });

  it("Rules: saves a rule by the list name, shows the name, and stores the ID only", async () => {
    const p = open();
    expect((await p.post("/rules", create)).status).toBe(303);
    expect(p.app.rules.list().map((r) => [r.resource, r.decision])).toEqual([[list(ACME), "deny"]]);
    expect(await p.get("/api/rules/names")).toContain("Acme launch");
    expect(JSON.stringify(dumpAll(p.db))).not.toMatch(/acme launch/i);
    expect(await p.get("/rules")).toContain('value="superlist-inbox"');
  });

  it("Rules: no name that is not exact, and no rule for a change", async () => {
    const p = open();
    expect((await p.post("/rules", { ...create, target: "Nothing" })).status).toBe(400);
    fake.state.titles[HOME] = "Acme launch";
    expect(await (await p.post("/rules", create)).text()).toContain("Several Superlist lists have this name");
    expect((await p.post("/rules", { ...create, target: ACME, decision: "allow", operation: "create" })).status).toBe(400);
    expect(p.app.rules.list()).toEqual([]);
  });

  it("Rules: only the kinds of request that Superlist has, in both forms and on the server", async () => {
    const p = open();
    for (const operation of ["private_notes", "transcript", "digest", "create", "update", "move", "comment", "delete"]) {
      for (const decision of ["deny", "ask", "allow"]) {
        const refused = await p.post("/rules", { ...create, target: ACME, decision, operation });
        expect(refused.status, operation).toBe(400);
        expect(await refused.text()).toContain("Superlist rules can limit only searching, or opening and reading.");
      }
    }
    expect(p.app.rules.list()).toEqual([]);
    for (const operation of ["*", "read", "search"]) expect((await p.post("/rules", { ...create, target: ACME, operation })).status, operation).toBe(303);
    const saved = p.app.rules.list();
    expect(saved.map((r) => r.operation).sort()).toEqual(["*", "read", "search"]);
    const { id } = saved.find((r) => r.operation === "read")!;
    expect((await p.post(`/rules/${id}`, { agent: "agent-one", decision: "deny", operation: "private_notes", note: "" })).status).toBe(400);
    expect(p.app.rules.get(id)!.operation).toBe("read");
    const options = (html: string) => { const at = html.indexOf('<select name="operation">'); return [...html.slice(at, html.indexOf("</select>", at)).matchAll(/<option value="([^"]+)"([^>]*)>/g)].map((m) => [m[1], m[2]!.includes("data-not-superlist")] as const); };
    expect(options(await p.get(`/rules/${id}/edit`))).toEqual([["*", false], ["search", false], ["read", false]]);
    // The add form has every integration. Its script takes the marked options away for Superlist.
    const add = options(await p.get("/rules"));
    expect(add.filter(([, not]) => !not).map(([op]) => op)).toEqual(["*", "search", "read"]);
    expect(add.length).toBeGreaterThan(3);
    const other = p.app.rules.setOwnerRule("agent-one", "granola:*", "deny");
    expect(options(await p.get(`/rules/${other.id}/edit`)).map(([op]) => op)).toContain("private_notes");
  });

  it("Rules: the script of the add form offers only those kinds for Superlist", () => {
    const listeners: Record<string, () => void> = {};
    const select = { value: "private_notes" };
    const option = { hidden: false, disabled: false, get selected() { return select.value === "private_notes"; } };
    const op = { hidden: false, querySelector: () => select, querySelectorAll: () => [option] };
    const field = { value: "*", selectedOptions: [{ textContent: "any agent", dataset: { label: "Deny" } }] };
    const form = { elements: { namedItem: () => field }, addEventListener: () => undefined };
    const tile = { dataset: { harness: "*" }, cloneNode: () => tile };
    const box = { replaceChildren: () => undefined, content: { children: [tile] }, dataset: {} };
    const kind = { form, value: "granola-all", addEventListener: (type: string, run: () => void) => { listeners[type] = run; } };
    const document = { getElementById: (id: string) => ({ kind, "op-field": op, "agent-icons": box, "agent-preview": box, "service-preview": box, "decision-preview": box } as Record<string, unknown>)[id] ?? null, querySelectorAll: () => [], querySelector: () => null, addEventListener: () => undefined,
      createElement: () => ({ dataset: {} }) };
    runInNewContext(readFileSync(new URL("../web/assets/app.js", import.meta.url), "utf8"), { document, window: { addEventListener: () => undefined }, location: { pathname: "/rules", search: "" }, URLSearchParams });
    expect([option.hidden, option.disabled, select.value]).toEqual([false, false, "private_notes"]);
    kind.value = "superlist-list";
    listeners.change!();
    expect([option.hidden, option.disabled, select.value]).toEqual([true, true, "*"]);
    kind.value = "granola-all";
    listeners.change!();
    expect([option.hidden, option.disabled]).toEqual([false, false]);
  });

  it("Approvals: exact lines only for a Superlist request", async () => {
    const h = setup();
    await h.ask({ tool: "superlist_inbox" });
    const request = { ...h.app.owner.list()[0]!, question: "Read a list\nName: a  b" };
    expect(approvalPage(request, "csrf", 0).html).toContain('<dd><p class="lines exact">Read a list\nName: a  b</p></dd>');
    expect(heroCard(request, "csrf", 0).html).toContain('<p class="lines exact">Name: a  b</p>');
    const other = { ...request, items: [{ ...request.items[0]!, resource: "notion:page:x" }] };
    expect(approvalPage(other, "csrf", 0).html).toContain("<dt>Question</dt><dd>Read a list\nName: a  b</dd>");
    expect(heroCard(other, "csrf", 0).html).toContain('<p class="lines">Name: a  b</p>');
    const css = readFileSync(new URL("../web/assets/app.css", import.meta.url), "utf8");
    expect(css).toMatch(/^\.lines\.exact \{ white-space: pre-wrap \}/m);
    expect(css).toMatch(/^\.lines \{ white-space: pre-line;/m);
  });

  it("no page names Superlist when the service does not offer it", async () => {
    const p = open({ offered: false });
    for (const path of ["/", "/connections", "/rules", "/rules?connector=superlist", "/audit", "/settings"]) expect(await p.get(path), path).not.toMatch(/superlist/i);
    expect((await p.post("/rules", { ...create, target: ACME })).status).toBe(400);
    expect(p.app.rules.list()).toEqual([]);
  });

  it("the rule writes of a hosted AdminApi refuse a change of Superlist", () => {
    const h = setup();
    const rules = new RuleChanges(h.db, h.app.rules, h.app.audit, () => new Date());
    for (const operation of ["create", "private_notes"]) expect(() => rules.create(INBOX, { agent: "agent-one", decision: "deny", operation, note: "" })).toThrow();
    expect(rules.create(INBOX, { agent: "agent-one", decision: "allow", operation: "read", note: "" }).resource).toBe(INBOX);
  });
});

it("the source has no way to write", () => {
  expect(Object.getOwnPropertyNames(SuperlistSource.prototype).sort()).toEqual(["connection", "constructor", "pinned", "read", "send", "startCheck"]);
});
