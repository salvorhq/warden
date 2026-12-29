/**
 * Warden keeps the content of a Gmail request only until the request is finished (PendingStore.clearFinished). These tests read
 * every table and the database file, not only the columns that Warden knows. All data is synthetic.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderApprovalDetail } from "../src/cli/detail-views.js";
import { plainUi } from "../src/cli/ui.js";
import { openDb } from "../src/db.js";
import { clearedOperation, type GmailResponse } from "../src/gmail/flow.js";
import { startHttp } from "../src/http.js";
import { approvalPage, approvalsPage } from "../src/web/pages/approvals.js";
import { auditEntryPage, auditPage } from "../src/web/pages/audit.js";
import { testConfig } from "./helpers.js";
import { mail } from "./helpers/fake-gmail-write.js";
import { askDrafts, question, savedByWarden, setup, TOOLS, type Setup } from "./helpers/gmail-setup.js";
import type { GmailTool } from "../src/gmail/policy.js";

const MARK = "Zanzibar-7731";
const IN = { to: [`to-${MARK}@partner.example`.toLowerCase()], cc: [`cc-${MARK}@partner.example`.toLowerCase()], subject: `Subject ${MARK}`, body: `Body ${MARK}` };
/** The agent can repeat the email in its own words about the task. */
const P = { purpose: `Send Subject ${MARK} to ${IN.to[0]} with Body ${MARK}`, task_id: `task ${MARK}` };
const HEADERS = { From: `Name ${MARK} <kim@partner.example>`, To: "alex@salvor.example", Subject: `Old ${MARK}`, "Message-ID": "<m9@partner.example>" };
const make = (o: Parameters<typeof setup>[0] = {}): Setup => {
  const s = setup(o);
  s.box.messages.set("m9", mail("m9", HEADERS, `Text ${MARK}`, { threadId: "thr9" }));
  s.box.drafts.set("dr1", mail("dm1", { From: "alex@salvor.example", To: IN.to[0]!, Subject: `Draft ${MARK}` }, `Draft text ${MARK}`, { threadId: "thr2", labelIds: ["DRAFT"] }));
  return s;
};
const CALL: Record<GmailTool, (s: Setup) => Promise<GmailResponse>> = {
  gmail_create_draft: (s) => s.gmail.createDraft(s.ctx(), { ...IN, ...P }),
  gmail_update_draft: (s) => s.gmail.updateDraft(s.ctx(), { draftId: "dr1", ...IN, ...P }),
  gmail_delete_draft: (s) => s.gmail.deleteDraft(s.ctx(), { draftId: "dr1", ...P }),
  gmail_send_draft: async (s) => { await savedByWarden(s); return s.gmail.sendDraft(s.ctx(), { draftId: "dr1", ...P }); },
  gmail_send_message: (s) => s.gmail.sendMessage(s.ctx(), { ...IN, ...P }),
  gmail_modify_labels: (s) => s.gmail.modifyLabels(s.ctx(), { messageId: "m9", removeLabels: ["INBOX"], ...P }),
  gmail_trash_message: (s) => s.gmail.trashMessage(s.ctx(), { messageId: "m9", ...P }),
};
const db = (s: Setup) => s.app.db as unknown as Database.Database;
/** Each table with a row that holds the text, in any column. */
function tablesWith(s: Setup, text: string): string[] {
  const names = db(s).prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
  return names.map(({ name }) => name).filter((name) => JSON.stringify(db(s).prepare(`SELECT * FROM "${name}"`).all()).toLowerCase().includes(text.toLowerCase()));
}
const idOf = (r: GmailResponse) => r.pending!.request_id;
const payload = (s: Setup, id: string) => (JSON.parse((db(s).prepare("SELECT operation FROM pending_requests WHERE id = ?").get(id) as { operation: string }).operation) as { payload: Record<string, unknown> }).payload;
const held = (s: Setup, r: GmailResponse) => { expect(tablesWith(s, MARK)).toEqual(["pending_requests"]); expect(question(s, r)).toContain(MARK);
  // Until the end, the owner can read why the agent asks. The audit has no free text of the agent at any time.
  expect(s.app.owner.show(idOf(r))).toMatchObject(P);
};
const NOW = Date.parse("2026-10-15T12:00:00Z");

/** No content in any table, and every view still shows the request. */
async function cleared(s: Setup, r: GmailResponse, state: string): Promise<void> {
  const id = idOf(r);
  expect(tablesWith(s, MARK)).toEqual([]);
  expect(tablesWith(s, "partner.example")).toEqual([]);
  const left = payload(s, id);
  expect(Object.keys(left).sort()).toEqual(["account", "call", "cleared", "publicArgs", "source", "tool", "version"]);
  expect(Object.keys(left.account as object).sort()).toEqual(["created_at", "id"]);
  expect(Object.keys(left.call as object).filter((key) => !["kind", "draftId", "messageId", "hash"].includes(key))).toEqual([]);
  expect(db(s).prepare("SELECT purpose, task_id FROM pending_requests WHERE id = ?").get(id)).toEqual({ purpose: "", task_id: null });
  for (const entry of s.audits().filter((e) => e.source === "gmail" || e.request_id === id)) expect([entry.purpose, entry.task_id]).toEqual([null, null]);
  const shown = s.app.owner.show(id)!;
  expect(shown.items[0]!.reason).toBe("");
  expect(shown.unreadable).toBeUndefined();
  expect(shown.items[0]!.state).toBe(state);
  expect(shown.question).toMatch(/^[A-Z].*\nContent: Cleared, because this request is finished\.$/s);
  const rows = s.app.audit.tail(100);
  const pages = [approvalPage(shown, "csrf", NOW).html, approvalsPage(s.app.owner.list(), NOW, s.app.owner.approved(), "csrf", 10, "newest", [], false, rows).html,
    auditPage(rows, { kind: "all", agent: "", view: "flat", limit: 100 }, ["claude-code"], { ok: true }, NOW).html, ...rows.map((row) => auditEntryPage(row.seq, row.entry, NOW).html), renderApprovalDetail(plainUi(), shown).join("\n"), JSON.stringify(shown)];
  for (const page of pages) {
    expect(page).not.toMatch(/\bundefined\b|\[object Object\]|\bNaN\b/);
    expect(page.toLowerCase()).not.toContain(MARK.toLowerCase());
  }
  expect(pages[0]).toContain("Cleared, because this request is finished.");
  expect(pages[0]).toContain("No item waits for an answer.");
  for (const page of [pages[0]!, pages.at(-2)!, pages.at(-1)!]) expect(page).not.toContain("Allow this one Gmail change");
  // The agent still gets the result of the request, and nothing runs again.
  const writes = s.box.writes.length;
  expect(await s.check(id)).toMatchObject({ status: "not_available", written: false, pending: null });
  expect(s.box.writes).toHaveLength(writes);
  expect(s.app.audit.verify().ok).toBe(true);
  expect(() => s.app.owner.decide(id, "allow_once")).toThrow();
}

describe.each(TOOLS)("%s", (tool) => {
  it("keeps its content while it waits and after the approval, and clears it after the change", async () => {
    const s = make();
    if (tool === "gmail_create_draft") askDrafts(s);
    const r = await CALL[tool](s);
    held(s, r);
    s.app.owner.decide(idOf(r), "allow_once");
    s.app.pending.sweepFinished();
    held(s, r);
    expect(await s.check(idOf(r))).toMatchObject({ written: true });
    await cleared(s, r, "delivered");
    const [execution] = s.app.executions.forRequest(idOf(r));
    expect(execution).toMatchObject({ state: "succeeded", tool, attempts: 1 });
    expect(s.audits().find((e) => e.write?.phase === "result" && e.request_id === idOf(r))).toMatchObject({ args: { account: "work", written: true, content_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } });
  });
  it("clears its content when the owner denies it", async () => {
    const s = make();
    if (tool === "gmail_create_draft") askDrafts(s);
    const r = await CALL[tool](s);
    s.app.owner.decide(idOf(r), "deny");
    await cleared(s, r, "denied");
  });
});

describe("each end of a request", () => {
  const send = CALL.gmail_send_message;
  it.each(["pending", "approved"])("the expiry of a %s request, by a read", async (state) => {
    for (const read of [(s: Setup, id: string) => { s.app.pending.get(id); }, (s: Setup) => { s.app.owner.list(); s.app.owner.approved(); }, async (s: Setup, id: string) => { await s.check(id); }, (s: Setup) => { s.app.pending.sweepFinished(); }]) {
      const s = make();
      const r = await send(s);
      if (state === "approved") s.app.owner.decide(idOf(r), "allow_once");
      s.clock.now = new Date(NOW + 25 * 3_600_000);
      await read(s, idOf(r));
      expect(tablesWith(s, MARK)).toEqual([]);
      expect(s.audits().filter((e) => e.tool === "request_expired")).toHaveLength(1);
      await cleared(s, r, "expired");
    }
  });
  it("the server clears an expired request at its start and with its timer, when nobody reads it", async () => {
    const s = make();
    const first = await send(s);
    s.clock.now = new Date(NOW + 25 * 3_600_000);
    const http = await startHttp(s.app, testConfig(), { port: 0, sessions: { sweepMs: 20 } });
    try {
      expect(tablesWith(s, MARK)).toEqual([]);
      const second = await send(s);
      held(s, second);
      s.clock.now = new Date(NOW + 50 * 3_600_000);
      await vi.waitFor(() => expect(tablesWith(s, MARK)).toEqual([]));
      expect([s.state(first), s.state(second)]).toEqual(["expired", "expired"]);
    } finally { await http.close(); }
  });
  it("a withdrawal of the approval", async () => {
    const s = make();
    const r = await send(s);
    s.app.owner.decide(idOf(r), "allow_once");
    s.app.owner.withdraw(idOf(r));
    await cleared(s, r, "denied");
  });
  it("a deny of the form in the client", async () => {
    const s = make();
    const { FakeApprover } = await import("./helpers.js");
    const approver = new FakeApprover("elicitation", () => ({ kind: "answered", answers: { "warden://request/gmail": "deny" } }));
    expect(await s.gmail.sendMessage(s.ctx(approver), { ...IN, ...P })).toMatchObject({ written: false, pending: null });
    expect(tablesWith(s, MARK)).toEqual([]);
    expect(s.audits().at(-1)).toMatchObject({ note: "denied" });
  });
  it("a deny rule after the approval", async () => {
    const s = make();
    const r = await send(s);
    s.app.owner.decide(idOf(r), "allow_once");
    s.rule("email:work:*", "deny");
    expect(await s.check(idOf(r))).toMatchObject({ written: false, pending: null });
    await cleared(s, r, "denied");
  });
  it("a draft that changed after the approval", async () => {
    const s = make();
    const r = await CALL.gmail_delete_draft(s);
    s.app.owner.decide(idOf(r), "allow_once");
    s.box.drafts.set("dr1", mail("dm2", { From: "alex@salvor.example", Subject: "x" }, "y", { threadId: "thr2", labelIds: ["DRAFT"] }));
    expect(await s.check(idOf(r))).toMatchObject({ written: false, pending: null, message: expect.stringContaining("The draft changed") });
    await cleared(s, r, "denied");
  });
  it.each([400, 403, 413, 404])("a refusal of Gmail for good (HTTP %s)", async (status) => {
    const s = make();
    const r = await send(s);
    s.box.nextWrite = [status];
    expect(await s.approve(r)).toMatchObject({ written: false, pending: null, message: expect.stringContaining("Do not retry this request") });
    expect(s.app.executions.forRequest(idOf(r))).toMatchObject([{ state: "failed_before_send" }]);
    await cleared(s, r, "denied");
  });
  it("a temporary refusal of Gmail keeps the approval and the content for the next try", async () => {
    const s = make();
    const r = await send(s);
    s.box.nextWrite = [429];
    const failed = await s.approve(r) as GmailResponse;
    expect(failed.pending).not.toBeNull();
    s.app.pending.sweepFinished();
    held(s, r);
    expect(await s.check(idOf(r))).toMatchObject({ written: true });
    expect(s.box.sends).toHaveLength(2);
    await cleared(s, r, "delivered");
  });
  it("a temporary refusal and then the expiry", async () => {
    const s = make();
    const r = await send(s);
    s.box.nextWrite = [429];
    await s.approve(r);
    s.clock.now = new Date(NOW + 25 * 3_600_000);
    s.app.pending.sweepFinished();
    await cleared(s, r, "expired");
  });
  it("an unknown outcome, and no second send", async () => {
    const s = make();
    const r = await send(s);
    s.box.nextWrite = ["lost"];
    expect(await s.approve(r)).toMatchObject({ written: false });
    await cleared(s, r, "outcome_unknown");
    const page = approvalPage(s.app.owner.show(idOf(r)), "csrf", NOW).html;
    expect(page).toContain("Outcome unknown");
    expect(page).not.toContain("Delivered");
    expect(renderApprovalDetail(plainUi(), s.app.owner.show(idOf(r))).join("\n")).toContain("outcome unknown");
    // The approval stays used in the store, so nothing can claim it again.
    expect(s.state(r)).toBe("delivered");
    expect(() => s.app.owner.withdraw(idOf(r))).toThrow("already happened or started");
    expect((await s.check(idOf(r))).message).toContain("check the Sent folder");
    const [execution] = s.app.executions.forRequest(idOf(r));
    expect(execution).toMatchObject({ state: "outcome_unknown", attempts: 1 });
    expect(s.app.executions.reconcile(execution!.command_id, "applied")).toBe(true);
    expect((await s.check(idOf(r))).message).toContain("already done");
    expect(s.box.sends).toHaveLength(1);
  });

  it("a call in progress keeps its content. After a crash, the reconcile command or 10 minutes clear it", async () => {
    for (const end of ["reconcile", "sweep"] as const) {
      const s = make();
      const r = await send(s);
      s.app.owner.decide(idOf(r), "allow_once");
      s.box.before = (call) => call.method === "GET" ? undefined : new Promise(() => {});
      void s.check(idOf(r));
      await vi.waitFor(() => expect(s.box.sends).toHaveLength(1));
      s.app.pending.sweepFinished();
      held(s, r);
      const [execution] = s.app.executions.forRequest(idOf(r));
      if (end === "reconcile") s.app.executions.reconcile(execution!.command_id, "not_applied", { intentOlderThanMs: 0 });
      else {
        s.clock.now = new Date(NOW + 11 * 60_000);
        expect(s.app.pending.sweepFinished()).toBe(1);
      }
      expect(tablesWith(s, MARK)).toEqual([]);
      // A give-back that comes too late cannot open the cleared request again.
      expect(s.app.pending.cancelIfUnsent(idOf(r), ["warden://request/gmail"])).toEqual([]);
      expect(s.state(r)).toBe("delivered");
    }
  });
  it("two calls that wait for one request both get their answer after the first one clears it", async () => {
    const s = make();
    const r = await send(s);
    s.app.owner.decide(idOf(r), "allow_once");
    const answers = await Promise.all([s.check(idOf(r)), s.check(idOf(r))]);
    expect(answers.map((a) => a.written).sort()).toEqual([false, true]);
    expect(answers.find((a) => !a.written)!.message).toContain("already done");
    expect(s.box.sends).toHaveLength(1);
  });
});

describe("the free text of the agent", () => {
  it("a change that a rule allows, a refused call and a request that Warden cannot read leave none in the audit", async () => {
    const s = make();
    s.rule("email:work:*", "allow", "create");
    expect(await CALL.gmail_create_draft(s)).toMatchObject({ written: true });
    await s.gmail.sendMessage(s.ctx(), { ...IN, ...P, to: ["not an address"] });
    await s.gmail.sendMessage(s.ctx(), { ...IN, ...P, purpose: `${MARK} `.repeat(500) });
    expect(tablesWith(s, MARK)).toEqual([]);
    for (const end of ["deny", "expire"] as const) {
      const r = await CALL.gmail_send_message(s);
      db(s).prepare("UPDATE pending_requests SET operation = json_set(operation, '$.version', 99) WHERE id = ?").run(idOf(r));
      if (end === "deny") s.app.owner.decide(idOf(r), "deny"); else { s.clock.now = new Date(NOW + 25 * 3_600_000); s.app.pending.get(idOf(r)); }
      expect(tablesWith(s, MARK)).toEqual([]);
    }
    expect(s.app.audit.verify().ok).toBe(true);
  });
  it("the purpose check and the form of the client still get the purpose", async () => {
    const s = make();
    const { FakeApprover } = await import("./helpers.js");
    const approver = new FakeApprover("elicitation");
    const check = vi.spyOn(s.app.resolver, "checkPurpose");
    await s.gmail.sendMessage(s.ctx(approver), { ...IN, ...P });
    expect(check.mock.calls[0]![0]).toMatchObject({ purpose: P.purpose });
    expect(approver.prompts[0]).toMatchObject({ purpose: P.purpose });
  });
  it("an earlier audit entry stays as it is, and a request of another source keeps its purpose", () => {
    const s = make();
    const old = { ts: "2026-10-01T00:00:00.000Z", agent: "claude-code", tool: "gmail_send_message" as const, source: "gmail", question: null, ...P, jev: null, items: [], approval_path: "none" as const, weak: false, status: "ok", request_id: null };
    const { seq, hash } = s.app.audit.append(old);
    const other = s.app.pending.create({ agent: "claude-code", question: "Q", purpose: "Other purpose", taskId: "t1", items: [{ uri: "x:1", description: "d", reason: "r" }], payload: { connector: "gdrive", version: 1, payload: {} } }, 1);
    s.clock.now = new Date(NOW + 2 * 3_600_000);
    s.app.pending.sweepFinished();
    expect(s.app.pending.get(other.id)).toMatchObject({ purpose: "Other purpose", task_id: "t1" });
    expect(s.audits().at(-1)).toMatchObject({ tool: "request_expired", purpose: "Other purpose", task_id: "t1" });
    expect(s.app.audit.get(seq)).toMatchObject({ hash, entry: { purpose: P.purpose } });
    expect(s.app.audit.verify().ok).toBe(true);
  });
});

describe("the store", () => {
  const folders: string[] = [];
  afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

  it("the database file has no copy of the content in its free pages", async () => {
    const folder = mkdtempSync(join(tmpdir(), "warden-gmail-clear-"));
    folders.push(folder);
    const file = join(folder, "warden.db");
    const s = make({ db: openDb(file) });
    const body = `Body ${MARK} ${"long text ".repeat(5_000)}`;
    const r = await s.gmail.sendMessage(s.ctx(), { ...IN, body, ...P });
    const bytes = () => { db(s).pragma("wal_checkpoint(TRUNCATE)"); return readFileSync(file).toString("latin1"); };
    expect(bytes()).toContain(MARK);
    s.app.owner.decide(idOf(r), "deny");
    const after = bytes();
    expect(after).not.toContain(MARK);
    expect(after).not.toContain("long text long text");
    s.app.close();
  });
  it("clears a finished row from before this rule, and leaves a request of another source as it is", async () => {
    const s = make();
    const r = await CALL.gmail_send_message(s);
    const { operation } = db(s).prepare("SELECT operation FROM pending_requests WHERE id = ?").get(idOf(r)) as { operation: string };
    s.app.owner.decide(idOf(r), "deny");
    db(s).prepare("UPDATE pending_requests SET operation = ? WHERE id = ?").run(operation, idOf(r));
    const other = s.app.pending.create({ agent: "claude-code", question: "Q", purpose: "P", taskId: null, items: [{ uri: "x:1", description: "d", reason: "r" }], payload: { connector: "gdrive", version: 1, payload: { kept: true } } }, 24);
    s.app.pending.answer(other.id, { "x:1": "deny" });
    expect(s.app.pending.sweepFinished()).toBe(1);
    expect(s.app.pending.sweepFinished()).toBe(0);
    expect(s.app.pending.get(other.id)!.payload!.payload).toEqual({ kept: true });
    await cleared(s, r, "denied");
  });
  it("a payload that Warden cannot read keeps nothing, and the clear can run again", async () => {
    for (const value of [null, "x", 1, [], { version: 9, body: MARK }, { version: 1, source: "gmail", tool: "gmail_send_message", call: {}, body: MARK }]) expect(clearedOperation(value)).toEqual({ cleared: true });
    const s = make();
    const r = await CALL.gmail_send_message(s);
    s.app.owner.decide(idOf(r), "deny");
    const once = payload(s, idOf(r));
    expect(clearedOperation(once)).toEqual(once);
  });
  it("the record of a draft stays: its reply, its hash and its agent", async () => {
    const s = make();
    const r = await s.gmail.createDraft(s.ctx(), { replyToMessageId: "m9", body: `Body ${MARK}`, ...P });
    const made = await s.approve(r);
    expect(tablesWith(s, MARK)).toEqual([]);
    const entry = s.audits().find((e) => e.args?.stored_sha256)!;
    expect(entry).toMatchObject({ agent: "claude-code", args: { draft_id: made.draft_id, message_id: made.message_id, thread_id: "thr9", reply_to_message_id: "m9", stored_sha256: expect.stringMatching(/^[0-9a-f]{64}$/), agent_added_at: s.app.agents.get("claude-code")!.created_at } });
    // The draft can still go out, and a rule can still cover a change of it.
    s.rule("email:work:*", "allow", "update");
    const changed = await s.gmail.updateDraft(s.ctx(), { draftId: made.draft_id!, to: ["kim@partner.example"], subject: `Re: Old ${MARK}`, body: "x", ...P });
    expect(changed).toMatchObject({ written: true, pending: null });
    expect(await s.approve(await s.gmail.sendDraft(s.ctx(), { draftId: made.draft_id!, ...P }))).toMatchObject({ written: true });
  });
});
