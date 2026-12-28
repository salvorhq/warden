import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app.js";
import { superlistPromptText } from "../src/approvals/elicitation.js";
import type { CallContext } from "../src/core.js";
import { renderApprovalDetail } from "../src/cli/detail-views.js";
import { sweepFinished } from "../src/cli/service.js";
import { plainUi } from "../src/cli/ui.js";
import { connectSuperlist } from "../src/superlist/connect.js";
import { SuperlistVault } from "../src/superlist/credentials.js";
import type { SuperlistRequest } from "../src/superlist/flow.js";
import type { ApprovalPrompt, ApprovalResult } from "../src/types.js";
import { approvalPage, heroCard } from "../src/web/pages/approvals.js";
import { FakeApprover, makeApp } from "./helpers.js";
import { ACME, CLIENTS, HOME, NEW_TASK, ORPHAN, startFakeSuperlist, T_BRIEF, T_BULB, T_INBOX } from "./helpers/fake-superlist.js";

const PURPOSE = "Add the commitments of a fictional meeting";
const list = (id: string) => `superlist:list:${id}`;
const INBOX = "superlist:inbox";
const TITLE = "Send Priya Example the signed offer";
const NOTES = "Agreed in the weekly call.\n- [ ] Attach the PDF\nTitle: a line that looks like a field";
const CREATE: SuperlistRequest = { tool: "superlist_create_task", title: TITLE, notes: NOTES, list_uuid: ACME, due_date: "2027-01-08" };
const allow = (p: ApprovalPrompt): ApprovalResult => ({ kind: "answered", answers: Object.fromEntries(p.items.map((i) => [i.uri, "allow_once" as const])) });
const deny = (p: ApprovalPrompt): ApprovalResult => ({ kind: "answered", answers: Object.fromEntries(p.items.map((i) => [i.uri, "deny" as const])) });

let home: string;
let fake: Awaited<ReturnType<typeof startFakeSuperlist>>;
let app: App;
let clock: number;
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "warden-superlist-"));
  fake = await startFakeSuperlist();
  clock = Date.now();
  const vault = new SuperlistVault(home);
  await connectSuperlist({ mcpUrl: fake.mcpUrl, vault, onNewAccount: () => undefined, out: () => undefined, openUrl: async (url) => { await fake.approve(url); } });
  app = makeApp({}, () => new Date(clock), { superlistHome: home }, `superlist: { mcp_url: "${fake.mcpUrl}" }`);
  fake.calls.length = 0;
});
afterEach(async () => { app.close(); await fake.close(); rmSync(home, { recursive: true, force: true }); });

function agent(id = "bot", o: { mode?: "client" | "owner"; approver?: FakeApprover; chat?: boolean } = {}) {
  const { agent: row, token } = app.agents.add(id, { approvalMode: o.mode ?? "client", chatApproval: o.chat ?? false });
  const approver = o.approver ?? new FakeApprover("elicitation");
  const ctx = { agent: row, approver, isAuthorized: () => app.agents.verify(token)?.id === id } as unknown as CallContext;
  return { ctx, approver, run: (request: SuperlistRequest) => app.superlist.run(ctx, { purpose: PURPOSE }, request) };
}
const upstream = () => fake.calls.map((c) => c.tool);
const audit = () => app.audit.tail(200).map((t) => t.entry);
/** Every stored byte of the pending tables. */
const stored = () => JSON.stringify([app.db.prepare("SELECT * FROM pending_requests").all(), app.db.prepare("SELECT * FROM pending_items").all(), app.db.prepare("SELECT * FROM write_executions").all()]);
const auditText = () => JSON.stringify(audit());
const SECRET_TEXT = [TITLE, "Agreed in the weekly call", "Attach the PDF"];
const holdsText = () => SECRET_TEXT.some((s) => stored().includes(s));

describe("Superlist reads", () => {
  it("asks once by default, and returns the data only after the owner's answer", async () => {
    const approver = new FakeApprover("elicitation", allow);
    const a = agent("bot", { approver });
    const lists = await a.run({ tool: "superlist_list_lists" });
    expect(lists.superlist?.lists?.map((l) => l.title)).toEqual(["Client work", "Acme launch", "Home", "Shared with me"]);
    expect(lists.superlist).toMatchObject({ total: 4, truncated: false, withheld: false });
    expect(approver.prompts).toHaveLength(1);
    expect(approver.prompts[0]!.superlist).toEqual({ write: false });
    const denied = agent("other", { approver: new FakeApprover("elicitation", deny) });
    expect(await denied.run({ tool: "superlist_inbox" })).toMatchObject({ status: "not_available", superlist: null });
  });

  it("gives enough to find a duplicate: titles, status and due dates, and never the list content or an address", async () => {
    app.rules.setOwnerRule("bot", "superlist:*", "allow");
    const a = agent();
    const found = await a.run({ tool: "superlist_search", query: "acme" });
    expect(found.superlist?.results).toEqual([{ type: "task", uuid: T_BRIEF, title: "Send the brief to Acme" }, { type: "list", uuid: ACME, title: "Acme launch" }]);
    const one = await a.run({ tool: "superlist_get_list", list_uuid: `list:${ACME.toUpperCase()}` });
    expect(one.superlist).toMatchObject({ list: { uuid: ACME }, tasks: [{ uuid: T_BRIEF, due_date: "2027-01-08", status: "open" }], total: 1, truncated: false });
    const inbox = await a.run({ tool: "superlist_inbox" });
    expect(inbox.superlist?.tasks).toMatchObject([{ uuid: T_INBOX, due_date: "2027-01-05" }]);
    const task = await a.run({ tool: "superlist_get_task", task_uuid: T_BRIEF });
    expect(task.superlist?.task).toMatchObject({ title: "Send the brief to Acme", notes: "Ask Sam Example for the logo.", notes_truncated: false });
    expect(JSON.stringify([found, one, inbox, task])).not.toMatch(/PRIVATE LIST CONTENT|app\.example|sam@example\.com/);
    expect(a.approver.prompts).toHaveLength(0);
  });

  it("a deny wins: on a list, above it, on the inbox, for any agent, and next to an allow for everything", async () => {
    app.rules.setOwnerRule("bot", "superlist:*", "allow");
    app.rules.setOwnerRule("bot", list(ACME), "allow");
    app.rules.setOwnerRule("*", list(CLIENTS), "deny");
    const a = agent("bot", { approver: new FakeApprover("elicitation", allow) });
    expect((await a.run({ tool: "superlist_get_list", list_uuid: ACME })).superlist).toBeNull();
    expect(audit().at(-1)!.items[0]).toMatchObject({ resource: list(ACME), decision: "deny", outcome: "denied" });
    // The other lists stay open. The answer says that something is held back.
    const lists = await a.run({ tool: "superlist_list_lists" });
    expect(lists.superlist?.lists?.map((l) => l.uuid)).toEqual([HOME]);
    expect(lists.superlist).toMatchObject({ withheld: true, total: null });
    // Superlist does not say in which list a task is, so a deny on any list denies a task that is read by its ID or found by a search.
    expect((await a.run({ tool: "superlist_get_task", task_uuid: T_BULB })).superlist).toBeNull();
    expect((await a.run({ tool: "superlist_search", query: "bulb" })).superlist).toBeNull();
    expect((await a.run({ tool: "superlist_get_list", list_uuid: HOME })).superlist?.tasks).toHaveLength(1);
    expect(a.approver.prompts).toHaveLength(0);
  });

  it("a deny on the inbox closes no list whose place is known", async () => {
    app.rules.setOwnerRule("bot", "superlist:*", "allow");
    app.rules.setOwnerRule("bot", INBOX, "deny");
    const a = agent();
    expect((await a.run({ tool: "superlist_get_list", list_uuid: HOME })).superlist?.tasks).toHaveLength(1);
    expect((await a.run({ tool: "superlist_list_lists" })).superlist?.lists).toHaveLength(4);
    expect((await a.run({ tool: "superlist_inbox" })).superlist).toBeNull();
    expect((await a.run({ tool: "superlist_get_task", task_uuid: T_BULB })).superlist).toBeNull();
  });

  it("an unknown place never passes an ask or a deny on some list", async () => {
    app.rules.setOwnerRule("bot", "superlist:*", "allow");
    app.rules.setOwnerRule("bot", list(HOME), "ask");
    const a = agent();
    expect((await a.run({ tool: "superlist_get_list", list_uuid: ORPHAN })).pending).not.toBeNull();
    app.rules.setOwnerRule("bot", list(HOME), "deny");
    expect(await a.run({ tool: "superlist_get_list", list_uuid: ORPHAN })).toMatchObject({ superlist: null, pending: null });
  });

  it("an ask on a list inside another list asks before the names inside leave (review M1)", async () => {
    app.rules.setOwnerRule("bot", list(CLIENTS), "allow");
    app.rules.setOwnerRule("bot", list(ACME), "ask");
    const a = agent("bot", { mode: "owner" });
    const r = await a.run({ tool: "superlist_get_list", list_uuid: CLIENTS });
    expect(r.superlist).toBeNull();
    expect(r.pending!.message).toContain("a list inside this one");
    expect(JSON.stringify(r)).not.toMatch(new RegExp(`Acme|${ACME}`));
    app.owner.decide(r.pending!.request_id, "allow_once");
    expect((await app.superlist.resume(a.ctx, r.pending!.request_id)).superlist?.sublists).toEqual([{ uuid: ACME, title: "Acme launch" }]);
    // A deny still holds back only the list inside.
    app.rules.setOwnerRule("bot", list(ACME), "deny");
    expect((await a.run({ tool: "superlist_get_list", list_uuid: CLIENTS })).superlist).toMatchObject({ list: { uuid: CLIENTS }, sublists: [], withheld: true });
  });

  it("a rule that turns to deny while the owner answers holds the data back", async () => {
    const approver = new FakeApprover("elicitation", (p) => { app.rules.setOwnerRule("*", "superlist:*", "deny"); return allow(p); });
    const r = await agent("bot", { approver }).run({ tool: "superlist_inbox" });
    expect(r.superlist).toBeNull();
    expect(JSON.stringify(r)).not.toContain("Call the bank");
  });

  it("says when Superlist returned only a part", async () => {
    fake.state.truncated = true;
    app.rules.setOwnerRule("bot", "superlist:*", "allow");
    const a = agent();
    for (const call of [{ tool: "superlist_inbox" }, { tool: "superlist_list_lists" }, { tool: "superlist_get_list", list_uuid: HOME }] as const) {
      expect((await a.run(call)).superlist?.truncated).toBe(true);
    }
  });

  it("chat can approve a read, but only for an agent with chat approval", async () => {
    const a = agent("bot", { approver: new FakeApprover("chat"), chat: true });
    const r = await a.run({ tool: "superlist_inbox" });
    expect(r.pending?.items[0]).toBe("Read your Superlist inbox: its tasks and due dates");
    const done = await app.superlist.resume(a.ctx, r.pending!.request_id, "allow_once");
    expect(done.superlist?.tasks).toHaveLength(1);
  });
});

describe("Superlist: a new task", () => {
  it("asks by default. The form shows the list, the full title, the due date and the notes, and Superlist gets exactly that", async () => {
    const approver = new FakeApprover("elicitation", allow);
    const r = await agent("bot", { approver }).run(CREATE);
    const prompt = approver.prompts[0]!;
    expect(prompt.superlist).toEqual({ write: true });
    const text = superlistPromptText(prompt);
    for (const line of ["bot wants to create a Superlist task.", `List: “Acme launch” (${ACME})`, `Title: ${TITLE}`, "Due: Friday, January 8, 2027",
      "Notes (1 checklist line becomes a subtask):", "| Agreed in the weekly call.", "| - [ ] Attach the PDF", "| Title: a line that looks like a field"]) expect(text).toContain(line);
    expect(r).toMatchObject({ status: "ok", superlist: { created: { task_uuid: NEW_TASK } } });
    expect(fake.made).toEqual([{ title: TITLE, content: NOTES, list_uuid: ACME, due_date: "2027-01-08" }]);
  });

  it("the owner page and the owner queue show the same full text", async () => {
    const a = agent("bot", { mode: "owner" });
    const r = await a.run({ ...CREATE, due_date: "2027-01-08 15:00" });
    expect(r.pending).not.toBeNull();
    // The agent gets no words of the task back, and it must not answer itself.
    expect(JSON.stringify(r)).not.toContain(TITLE);
    const request = app.owner.list()[0]!;
    expect(request.question).toContain("Due: Friday, January 8, 2027 at 3:00 PM (your Superlist time zone, no reminder)");
    for (const page of [approvalPage(request, "csrf", clock).html, heroCard(request, "csrf", clock).html]) {
      expect(page).toContain('class="lines"');
      for (const part of ["Acme launch", TITLE, "3:00 PM", "| - [ ] Attach the PDF"]) expect(page).toContain(part);
    }
    app.owner.decide(request.id, "allow_once");
    const done = await app.superlist.resume(a.ctx, r.pending!.request_id);
    expect(done.superlist?.created?.task_uuid).toBe(NEW_TASK);
    // Superlist adds a reminder to a due time on its own. The approval says that there is none.
    expect(fake.made).toEqual([{ title: TITLE, content: NOTES, list_uuid: ACME, due_date: "2027-01-08 15:00:00", reminder: null }]);
  });

  it("without a list the task goes to the inbox, and only the given fields leave", async () => {
    const approver = new FakeApprover("elicitation", allow);
    await agent("bot", { approver }).run({ tool: "superlist_create_task", title: "  Call the plumber  " });
    expect(superlistPromptText(approver.prompts[0]!)).toMatch(/List: Inbox\n.*Title: Call the plumber\n.*Due: none\n.*Notes: none/);
    expect(fake.made).toEqual([{ title: "Call the plumber" }]);
  });

  it("chat approval cannot approve it, but chat can deny it", async () => {
    const a = agent("bot", { approver: new FakeApprover("chat"), chat: true });
    const r = await a.run(CREATE);
    expect(JSON.stringify(r)).not.toContain(TITLE);
    const id = r.pending!.request_id;
    const refused = await app.superlist.resume(a.ctx, id, "allow_once");
    expect(refused.superlist).toBeNull();
    expect(refused.message).toContain("Chat approval cannot approve it");
    expect(audit().at(-1)).toMatchObject({ note: "write_needs_owner" });
    expect(upstream()).not.toContain("add_task");
    expect(app.owner.list()).toHaveLength(1);
    await app.superlist.resume(a.ctx, id, "deny");
    expect(app.owner.list()).toHaveLength(0);
    expect(holdsText()).toBe(false);
  });

  it("only an exact create rule on the list or the inbox skips the question", async () => {
    const a = agent();
    const asks = async (request: SuperlistRequest = CREATE) => (await a.run(request)).pending !== null;
    for (const [resource, operation] of [["superlist:*", "*"], ["superlist:*", "create"], [list(CLIENTS), "create"], [list(ACME), "*"], [list(ACME), "read"], [list(HOME), "create"], [INBOX, "create"]] as const) {
      const rule = app.rules.setOwnerRule("bot", resource, "allow", operation);
      expect(await asks(), `${resource} ${operation}`).toBe(true);
      app.rules.remove(rule.id);
    }
    expect(fake.made).toHaveLength(0);
    app.rules.setOwnerRule("bot", list(ACME), "allow", "create");
    expect((await a.run(CREATE)).superlist?.created).toEqual({ task_uuid: NEW_TASK });
    app.rules.setOwnerRule("bot", INBOX, "allow", "create");
    expect((await a.run({ tool: "superlist_create_task", title: "Call the plumber" })).superlist?.created).toBeTruthy();
    expect(fake.made).toHaveLength(2);
  });

  it("a deny wins over the exact allow, at any level and also after the approval", async () => {
    app.rules.setOwnerRule("bot", list(ACME), "allow", "create");
    const a = agent("bot", { mode: "owner" });
    for (const [who, resource, operation] of [["*", "superlist:*", "*"], ["*", list(CLIENTS), "create"], ["bot", list(CLIENTS), "*"]] as const) {
      const rule = app.rules.setOwnerRule(who, resource, "deny", operation);
      expect(await a.run(CREATE)).toMatchObject({ superlist: null, pending: null });
      app.rules.remove(rule.id);
    }
    app.rules.setOwnerRule("bot", list(ACME), "ask", "create");
    const r = await a.run(CREATE);
    app.owner.decide(r.pending!.request_id, "allow_once");
    app.rules.setOwnerRule("*", "superlist:*", "deny", "create");
    expect((await app.superlist.resume(a.ctx, r.pending!.request_id)).superlist).toBeNull();
    expect(fake.made).toHaveLength(0);
    expect(holdsText()).toBe(false);
  });

  it("closes the request when the list has another name than the one the owner approved", async () => {
    const a = agent("bot", { mode: "owner" });
    const r = await a.run(CREATE);
    app.owner.decide(r.pending!.request_id, "allow_once");
    fake.state.titles[ACME] = "Public board";
    const done = await app.superlist.resume(a.ctx, r.pending!.request_id);
    expect(done.message).toContain("name of the list changed");
    expect(fake.made).toHaveLength(0);
    expect(holdsText()).toBe(false);
  });

  it("a list that moves under a denied list while the form is open gets no task (review B1)", async () => {
    app.rules.setOwnerRule("*", list(HOME), "deny", "create");
    const approver = new FakeApprover("elicitation", (p) => { fake.state.parents[ACME] = HOME; return allow(p); });
    const r = await agent("bot", { approver }).run(CREATE);
    expect(approver.prompts).toHaveLength(1);
    expect(r).toMatchObject({ status: "not_available", superlist: null, pending: null });
    expect(audit().at(-1)!.items.at(-1)).toMatchObject({ decision: "deny", outcome: "denied" });
    expect(fake.made).toHaveLength(0);
    expect(holdsText()).toBe(false);
  });

  it("a list that gets another name while the form is open gets no task (review B1)", async () => {
    const approver = new FakeApprover("elicitation", (p) => { fake.state.titles[ACME] = "Public board"; return allow(p); });
    const r = await agent("bot", { approver }).run(CREATE);
    expect(r.message).toContain("name of the list changed");
    expect(audit().at(-1)).toMatchObject({ note: "list_changed" });
    expect(fake.made).toHaveLength(0);
    expect(holdsText()).toBe(false);
  });

  it("shows every space of nested notes, on the web and in the terminal (review M4)", async () => {
    const a = agent("bot", { mode: "owner" });
    const notes = "- [ ] Outer\n    - [ ] Four  spaces   in\n\t- [ ] One tab in\n  \tcode\tx";
    await a.run({ ...CREATE, notes });
    const request = app.owner.list()[0]!;
    const lines = ["| - [ ] Outer", "|     - [ ] Four  spaces   in", "|     - [ ] One tab in", "|     code    x"];
    expect(request.question!.split("\n").slice(-4)).toEqual(lines);
    const page = approvalPage(request, "csrf", clock).html;
    expect(page).toContain(lines.join("\n"));
    // The browser must not join the spaces.
    expect(readFileSync(new URL("../web/assets/app.css", import.meta.url), "utf8")).toMatch(/^\.lines \{ white-space: pre-wrap;/m);
    const terminal = renderApprovalDetail(plainUi(), request).join("\n");
    for (const line of lines) expect(terminal).toContain(line);
    app.owner.decide(request.id, "allow_once");
    await app.superlist.resume(a.ctx, request.id);
    expect(fake.made[0]!.content).toBe(notes);
  });

  it("refuses input that the approval cannot show exactly", async () => {
    const a = agent();
    const task = (over: Partial<Extract<SuperlistRequest, { tool: "superlist_create_task" }>>): SuperlistRequest => ({ tool: "superlist_create_task", title: "A task", ...over });
    for (const bad of [task({ title: " " }), task({ title: "x".repeat(501) }), task({ title: "two\nlines" }), task({ title: "abc\u202edef" }), task({ title: "zero\u200bwidth" }),
      task({ notes: "tag \u{e0041}" }), task({ notes: "n".repeat(10_001) }), task({ due_date: "2027-02-30" }), task({ due_date: "tomorrow" }), task({ list_uuid: "not-a-list" })]) {
      const r = await a.run(bad);
      expect(r).toMatchObject({ status: "not_available", pending: null, superlist: null });
      expect(r.message).toMatch(/title|notes|due date|list ID/);
    }
    expect(upstream()).toEqual([]);
  });
});

describe("Superlist: one execution", () => {
  const approved = async () => {
    const a = agent("bot", { mode: "owner" });
    const r = await a.run(CREATE);
    app.owner.decide(r.pending!.request_id, "allow_once");
    return { a, id: r.pending!.request_id };
  };

  it("one approval makes one task, also when two calls race", async () => {
    const { a, id } = await approved();
    const [x, y] = await Promise.all([app.superlist.resume(a.ctx, id), app.superlist.resume(a.ctx, id)]);
    expect([x, y].filter((r) => r.superlist?.created)).toHaveLength(1);
    expect((await app.superlist.resume(a.ctx, id)).superlist).toBeNull();
    expect(fake.made).toHaveLength(1);
  });

  it("a call that waits for a lost create hears that the result is unknown, not to submit again (review M2)", async () => {
    fake.state.add = "lost";
    const { a, id } = await approved();
    const both = await Promise.all([app.superlist.resume(a.ctx, id), app.superlist.resume(a.ctx, id)]);
    for (const r of both) {
      expect(r.superlist).toBeNull();
      expect(r.message).toContain("Do not submit it again");
      expect(r.message).not.toContain("Submit a new request");
    }
    expect(fake.made).toHaveLength(1);
    expect(fake.calls.filter((c) => c.tool === "add_task")).toHaveLength(1);
  });

  it("records the intent before the call and the result after it", async () => {
    let atCall: string[] = [];
    fake.state.onAdd = () => { atCall = (app.db.prepare("SELECT state FROM write_executions").all() as Array<{ state: string }>).map((r) => r.state); };
    const { a, id } = await approved();
    await app.superlist.resume(a.ctx, id);
    expect(atCall).toEqual(["intent"]);
    expect(app.db.prepare("SELECT state FROM write_executions").all()).toEqual([{ state: "succeeded" }]);
    const outcomes = audit().flatMap((e) => e.items.map((i) => i.outcome));
    expect(outcomes.indexOf("intent")).toBeGreaterThan(-1);
    expect(outcomes.indexOf("written")).toBeGreaterThan(outcomes.indexOf("intent"));
  });

  it.each(["lost", "contradiction"] as const)("an unknown result (%s) is never sent again, and the content is cleared", async (mode) => {
    fake.state.add = mode;
    const { a, id } = await approved();
    const r = await app.superlist.resume(a.ctx, id);
    expect(r).toMatchObject({ status: "upstream_error", superlist: null });
    expect(app.db.prepare("SELECT state FROM write_executions").all()).toEqual([{ state: "outcome_unknown" }]);
    fake.state.add = "ok";
    const again = await app.superlist.resume(a.ctx, id);
    expect(again.superlist).toBeNull();
    expect(again.message).toMatch(/not know|unknown/i);
    expect(fake.calls.filter((c) => c.tool === "add_task")).toHaveLength(1);
    expect(holdsText()).toBe(false);
  });

  it("an exact rule does not repeat an unknown result either", async () => {
    app.rules.setOwnerRule("bot", list(ACME), "allow", "create");
    fake.state.add = "lost";
    const r = await agent().run(CREATE);
    expect(r).toMatchObject({ status: "upstream_error", superlist: null });
    expect(fake.calls.filter((c) => c.tool === "add_task")).toHaveLength(1);
  });

  it("a clear refusal gives the approval back, and shows no Superlist text", async () => {
    fake.state.add = "refused";
    const { a, id } = await approved();
    const r = await app.superlist.resume(a.ctx, id);
    expect(r.message).toBe("Superlist did not accept the task. No task was added.");
    expect(JSON.stringify(r) + auditText()).not.toContain("secret upstream text");
    fake.state.add = "ok";
    expect((await app.superlist.resume(a.ctx, id)).superlist?.created).toBeTruthy();
    expect(fake.made).toHaveLength(1);
  });

  it("a changed add_task tool stops the create before it is sent", async () => {
    const { a, id } = await approved();
    fake.state.drop = ["add_task"];
    expect((await app.superlist.resume(a.ctx, id)).superlist).toBeNull();
    expect(app.superlistStatus()).toEqual({ state: "blocked" });
    expect(fake.made).toHaveLength(0);
    fake.state.drop = [];
    expect((await app.superlist.resume(a.ctx, id)).superlist?.created).toBeTruthy();
  });
});

describe("Superlist: stored task text", () => {
  const open = async () => { const a = agent("bot", { mode: "owner" }); return { a, id: (await a.run(CREATE)).pending!.request_id }; };

  it("is there only while the request is open", async () => {
    await open();
    expect(holdsText()).toBe(true);
    // The item and the audit log never have it.
    expect(JSON.stringify(app.db.prepare("SELECT * FROM pending_items").all())).not.toContain(TITLE);
    expect(auditText()).not.toContain(TITLE);
  });

  it("goes after a deny, a withdrawal and a completed create, and the metadata stays", async () => {
    const denied = await open();
    app.owner.decide(denied.id, "deny");
    expect(holdsText()).toBe(false);
    expect(app.pending.get(denied.id)!.payload!.payload).toMatchObject({ source: "superlist", tool: "superlist_create_task", content: null, args: { count: 1 } });
    const a = denied.a;
    const second = (await a.run(CREATE)).pending!.request_id;
    app.owner.decide(second, "allow_once");
    expect(holdsText()).toBe(true);
    app.owner.withdraw(second);
    expect(holdsText()).toBe(false);
    expect((await app.superlist.resume(a.ctx, second)).superlist).toBeNull();
    const third = (await a.run(CREATE)).pending!.request_id;
    app.owner.decide(third, "allow_once");
    await app.superlist.resume(a.ctx, third);
    expect(holdsText()).toBe(false);
    expect(fake.made).toHaveLength(1);
    // A second call still knows that the work is done.
    expect((await app.superlist.resume(a.ctx, third)).message).toMatch(/already|done|made/i);
    expect(auditText()).not.toContain(TITLE);
  });

  it("goes with a removed integration, also for a removed agent, with one audit entry for each request (review M3)", async () => {
    const { a, id } = await open();
    app.owner.decide(id, "allow_once");
    const waits = (await a.run(CREATE)).pending!.request_id;
    app.agents.remove("bot");
    expect(app.owner.list()).toHaveLength(0);
    // When the audit entry fails, nothing changes and the error goes up.
    const append = vi.spyOn(app.audit, "append").mockImplementation(() => { throw new Error("disk full"); });
    expect(() => app.pending.closeAll("superlist:", "superlist")).toThrow("disk full");
    append.mockRestore();
    expect(app.pending.get(id)!.items[0]!.state).toBe("approved_once");
    expect(holdsText()).toBe(true);
    expect(app.pending.closeAll("superlist:", "superlist")).toBe(2);
    expect(holdsText()).toBe(false);
    for (const closed of [id, waits]) expect(audit().filter((e) => e.note === "integration_reset" && e.request_id === closed)).toHaveLength(1);
    expect(app.pending.closeAll("superlist:", "superlist")).toBe(0);
  });

  it("goes when the request expires and no agent comes back", async () => {
    const { a, id } = await open();
    clock += 1000 * 3_600_000;
    app.pending.sweep();
    expect(holdsText()).toBe(false);
    expect((await app.superlist.resume(a.ctx, id)).message).toContain("expired");
    expect(fake.made).toHaveLength(0);
  });

  it("goes within a minute in the running service, and only the service has the timer", async () => {
    await open();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const stop = sweepFinished(app.pending);
      expect(holdsText()).toBe(true);
      clock += 1000 * 3_600_000;
      vi.advanceTimersByTime(60_000);
      expect(holdsText()).toBe(false);
      stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("goes after a crash during the call, when the result can no longer arrive", async () => {
    const { id } = await open();
    app.owner.decide(id, "allow_once");
    app.pending.claimDelivery(id, [list(ACME)]);
    app.executions.begin({ commandId: "0".repeat(64), requestId: id, agent: "bot", source: "superlist", tool: "superlist_create_task", resource: list(ACME), intentSeq: 1 });
    app.pending.sweep();
    expect(holdsText()).toBe(true); // the call can still be in progress
    clock += 3_600_000;
    app.pending.sweep();
    expect(holdsText()).toBe(false);
  });

  it("the query of a search and the names of a read go too", async () => {
    const a = agent("bot", { mode: "owner" });
    const id = (await a.run({ tool: "superlist_search", query: "confidential merger" })).pending!.request_id;
    expect(stored()).toContain("confidential merger");
    app.owner.decide(id, "allow_once");
    await app.superlist.resume(a.ctx, id);
    expect(stored() + auditText()).not.toContain("confidential merger");
  });
});

describe("Superlist credentials", () => {
  it("never reach an answer, the audit log or the console", async () => {
    const log = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")];
    const a = agent("bot", { approver: new FakeApprover("elicitation", allow) });
    fake.expireAccess(); // a 401, then one refresh
    const r = await a.run({ tool: "superlist_inbox" });
    expect(r.status).toBe("ok");
    fake.expireAccess();
    fake.refreshTokens.clear();
    const lost = await a.run({ tool: "superlist_inbox" });
    expect(lost.superlist).toBeNull();
    const seen = JSON.stringify([r, lost]) + auditText() + stored() + JSON.stringify(log.map((l) => l.mock.calls));
    expect(seen).not.toMatch(/sat-|srt-/);
    for (const l of log) l.mockRestore();
  });

  it("calls only the six upstream tools", async () => {
    app.rules.setOwnerRule("bot", "superlist:*", "allow");
    app.rules.setOwnerRule("bot", INBOX, "allow", "create");
    const a = agent();
    await a.run({ tool: "superlist_list_lists" }); await a.run({ tool: "superlist_get_list", list_uuid: HOME }); await a.run({ tool: "superlist_inbox" });
    await a.run({ tool: "superlist_get_task", task_uuid: T_BULB }); await a.run({ tool: "superlist_search", query: "bulb" }); await a.run({ tool: "superlist_create_task", title: "One" });
    expect([...new Set(upstream())].sort()).toEqual(["add_task", "get_list", "get_lists", "get_task", "inbox", "search"]);
  });
});
