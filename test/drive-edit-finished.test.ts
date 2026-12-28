import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { PendingStore } from "../src/pending.js";
import { commandIdFor, INTENT_RECONCILE_AGE_MS, WRITE_DONE_MESSAGE, WriteExecutionStore } from "../src/executions.js";
import { DRIVE_REQUEST_ITEM } from "../src/messages/types.js";
import { renderApprovalDetail } from "../src/cli/detail-views.js";
import { createUi } from "../src/cli/ui.js";
import { EDIT_CARD } from "../src/application/connector.js";
import { FakeApprover } from "./helpers.js";
import { allow, CALLS, file$, folder$, json, KIM, setup, status, TOOLS, type Setup } from "./helpers/fake-drive-edit.js";
import { ownerWeb } from "./helpers/owner-web.js";

/** Each text that comes from the file, its folders, its access list, or the change. */
const DETAILS = /Budget|Old plan|Finance|Private|My Drive|Alex|alex@|kim@|content_sha256|displayName|"before"|"places"|"change"/;
const DAY = 86_400_000;
const row = (s: Setup, id: string) => s.app.db.prepare("SELECT * FROM pending_requests WHERE id = ?").get(id) as Record<string, string | null>;
const payload = (s: Setup, id: string) => (JSON.parse(row(s, id).operation!) as { payload: unknown }).payload;
function cleared(s: Setup, id: string, tool: typeof TOOLS[number]): void {
  expect(payload(s, id)).toEqual({ cleared: true, source: "gdrive", tool, account: "work", file: file$(CALLS[tool].file) });
  const items = s.app.db.prepare("SELECT * FROM pending_items WHERE request_id = ?").all(id);
  const executions = s.app.db.prepare("SELECT * FROM write_executions WHERE request_id = ?").all(id);
  expect(JSON.stringify([row(s, id), items, executions])).not.toMatch(DETAILS);
}
const kept = (s: Setup, id: string) => { expect(row(s, id).operation).toContain('"before"'); expect(s.app.owner.show(id)[EDIT_CARD]).toBeDefined(); };
afterEach(() => { vi.restoreAllMocks(); });

describe("the details stay as long as the request needs them", () => {
  it.each(TOOLS)("%s: before the answer, and after an approval until the change", async (tool) => {
    const s = setup();
    const id = s.idOf(await CALLS[tool].run(s));
    kept(s, id);
    s.app.owner.decide(id, "allow_once");
    kept(s, id);
    expect(await s.check(id)).toMatchObject({ changed: true });
    cleared(s, id, tool);
  });
  it("a rate limit gives the approval back, so the request is not finished", async () => {
    const s = setup();
    const id = s.idOf(await CALLS.gdrive_trash_file.run(s));
    s.app.owner.decide(id, "allow_once");
    s.google.nextWrite = [status(429)];
    await s.check(id);
    expect(s.execution()).toEqual(["failed_before_send"]);
    kept(s, id);
    expect(await s.check(id)).toMatchObject({ changed: true });
    cleared(s, id, "gdrive_trash_file");
  });
  it("two rate limits in a row still leave the details for the next try", async () => {
    const s = setup();
    const id = s.idOf(await CALLS.gdrive_trash_file.run(s));
    s.app.owner.decide(id, "allow_once");
    s.google.nextWrite = [status(429), status(429)];
    for (let i = 0; i < 2; i++) { await s.check(id); expect(s.state(id)).toBe("approved_once"); kept(s, id); }
    expect(await s.check(id)).toMatchObject({ changed: true });
    cleared(s, id, "gdrive_trash_file");
  });
  it.each(["read", "sweep"] as const)("a %s in another process cannot clear an approval that comes back at the same time", (how) => {
    const path = join(mkdtempSync(join(tmpdir(), "warden-settle-")), "warden.db");
    const [one, two] = [openDb(path), openDb(path)];
    try {
      const mine = new PendingStore(one);
      const executions = new WriteExecutionStore(one);
      const { id } = mine.create({ agent: "a", question: null, purpose: "P", taskId: null, items: [{ uri: "x:1", description: "D", reason: "R" }], payload: { connector: "c", version: 1, payload: { name: "Keep" } } }, 1);
      mine.answer(id, { "x:1": "allow_once" });
      mine.claimDelivery(id, ["x:1"]);
      executions.begin({ commandId: "cmd", requestId: id, agent: "a", source: "s", tool: "t", resource: "r", intentSeq: 1 });
      // The other process starts when the call is old enough to count as stopped. Right after its first read of the request, this
      // process records the rate limit. The other process must then see the approval that came back.
      let armed = false, ran = 0;
      const giveBack = () => one.transaction(() => { mine.cancelIfUnsent(id, ["x:1"]); executions.finish("cmd", "failed_before_send", 2); }).immediate();
      const spied = new Proxy(two, { get(target, key) {
        const value = Reflect.get(target, key, target) as unknown;
        if (key !== "prepare") return typeof value === "function" ? value.bind(target) : value;
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (!/^SELECT (\*|operation, expires_at) FROM pending_requests WHERE id = \?$/.test(sql)) return stmt;
          const get = stmt.get.bind(stmt);
          stmt.get = ((...args: unknown[]) => { const found = get(...args); if (armed) { armed = false; ran++; giveBack(); } return found; }) as typeof stmt.get;
          return stmt;
        };
      } });
      const other = new PendingStore(spied, () => new Date(Date.now() + INTENT_RECONCILE_AGE_MS + 60_000));
      other.clearWith("c", 1, { clear: () => ({ cleared: true }), agentText: "keep" });
      armed = true;
      if (how === "read") other.get(id); else other.sweepFinished();
      expect(ran).toBe(1);
      expect(mine.get(id)).toMatchObject({ payload: { payload: { name: "Keep" } }, items: [{ state: "approved_once" }] });
      // The store still clears it after the end, also inside another transaction.
      two.transaction(() => { other.deny(id, ["x:1"]); }).immediate();
      expect(mine.get(id)).toMatchObject({ payload: { payload: { cleared: true } }, items: [{ state: "denied" }] });
    } finally { one.close(); two.close(); }
  });
  it("a write that is in progress keeps them", async () => {
    const s = setup();
    const id = s.idOf(await CALLS.gdrive_trash_file.run(s));
    s.app.owner.decide(id, "allow_once");
    s.google.nextWrite = [() => { s.app.pending.get(id); expect(row(s, id).operation).toContain('"before"'); return json(429); }];
    await s.check(id);
    expect(s.state(id)).toBe("approved_once");
    kept(s, id);
  });
});

describe("a finished request has no details of the file", () => {
  const waiting = async (tool: typeof TOOLS[number], approve = false) => {
    const s = setup({ chat: true });
    const id = s.idOf(await CALLS[tool].run(s));
    if (approve) s.app.owner.decide(id, "allow_once");
    return { s, id };
  };
  it.each(TOOLS)("%s: denied by the owner, by the agent, by a form, or by a rule", async (tool) => {
    const a = await waiting(tool);
    a.s.app.owner.decide(a.id, "deny");
    cleared(a.s, a.id, tool);
    const b = await waiting(tool);
    await b.s.app.warden.approveRequest(b.s.ctx(), b.id, "deny");
    cleared(b.s, b.id, tool);
    const c = setup();
    await CALLS[tool].run(c, new FakeApprover("elicitation", (p) => ({ kind: "answered", answers: { [p.items[0]!.uri]: "deny" } })));
    cleared(c, (c.app.db.prepare("SELECT id FROM pending_requests").get() as { id: string }).id, tool);
    const d = await waiting(tool, true);
    d.s.rule("gdrive:*", "deny");
    await d.s.check(d.id);
    cleared(d.s, d.id, tool);
  });
  it.each(TOOLS)("%s: an approval that the owner withdrew", async (tool) => {
    const { s, id } = await waiting(tool, true);
    s.app.lifecycle.ownerWithdraw(id);
    cleared(s, id, tool);
  });
  it.each(TOOLS)("%s: expired, before and after the approval", async (tool) => {
    for (const approve of [false, true]) {
      const { s, id } = await waiting(tool, approve);
      s.clock.now = new Date(s.clock.now.getTime() + 2 * DAY);
      expect(await s.check(id)).toMatchObject({ status: "not_available", changed: false, pending: null });
      expect(s.state(id)).toBe("expired");
      cleared(s, id, tool);
    }
  });
  it.each(TOOLS)("%s: a refusal by Google, and an unknown result", async (tool) => {
    for (const [answer, state] of [[status(403, "insufficientFilePermissions"), "failed_before_send"], [status(500), "outcome_unknown"]] as const) {
      const { s, id } = await waiting(tool, true);
      s.google.nextWrite = [answer];
      await s.check(id);
      expect(s.execution()).toEqual([state]);
      cleared(s, id, tool);
    }
  });
  it("the sweep finds a due request that nobody reads", async () => {
    const { s, id } = await waiting("gdrive_share_file");
    s.app.pending.sweepFinished();
    kept(s, id);
    s.clock.now = new Date(s.clock.now.getTime() + 2 * DAY);
    s.app.pending.sweepFinished();
    cleared(s, id, "gdrive_share_file");
    expect(s.audits().filter((e) => e.tool === "request_expired")).toHaveLength(1);
    s.app.pending.sweepFinished();
    expect(s.audits().filter((e) => e.tool === "request_expired")).toHaveLength(1);
  });
  it("a write that a crash cut off: the details go when the owner reconciles it, after 10 minutes, or when the request is due", async () => {
    for (const how of ["reconcile", "10 minutes", "due"]) {
      const { s, id } = await waiting("gdrive_trash_file", true);
      vi.spyOn(WriteExecutionStore.prototype, "finish").mockImplementationOnce(() => { throw new Error("crash"); });
      await s.check(id);
      expect(s.execution()).toEqual(["intent"]);
      expect(row(s, id).operation).toContain('"before"');
      s.clock.now = new Date(s.clock.now.getTime() + INTENT_RECONCILE_AGE_MS - 60_000);
      s.app.pending.sweepFinished();
      kept(s, id);
      if (how === "10 minutes") {
        s.clock.now = new Date(s.clock.now.getTime() + 2 * 60_000);
        expect(s.app.pending.sweepFinished()).toBe(1);
      } else if (how === "reconcile") {
        s.clock.now = new Date(s.clock.now.getTime() + 2 * INTENT_RECONCILE_AGE_MS);
        expect(s.app.executions.reconcile(commandIdFor(id, DRIVE_REQUEST_ITEM), "applied")).toBe(true);
      } else { s.clock.now = new Date(s.clock.now.getTime() + 2 * DAY); s.app.pending.sweepFinished(); }
      cleared(s, id, "gdrive_trash_file");
      expect(await s.check(id)).toMatchObject({ changed: false, pending: null });
      expect(s.google.writes).toHaveLength(1);
    }
  });
  it("nothing stays of a payload that this Warden cannot read", async () => {
    const { s, id } = await waiting("gdrive_trash_file");
    s.app.db.prepare("UPDATE pending_requests SET operation = json_set(operation, '$.payload.tool', 'gdrive_unknown') WHERE id = ?").run(id);
    s.app.owner.decide(id, "deny");
    expect(payload(s, id)).toEqual({ cleared: true });
  });
  it("the names of blocked items go too", async () => {
    const s = setup();
    s.google.add("salary", "Salary list", ["finance"]);
    s.rule(file$("salary"), "deny");
    const id = s.idOf(await CALLS.gdrive_trash_file.run(s, undefined, "finance"));
    expect(row(s, id).operation).toContain("Salary list");
    s.app.owner.decide(id, "deny");
    expect(JSON.stringify(row(s, id))).not.toMatch(/Salary/);
    expect(payload(s, id)).toMatchObject({ file: folder$("finance") });
  });
  it("a request of another tool keeps its payload", async () => {
    const s = setup();
    const before = s.app.pending.create({ agent: "claude-code", question: "Q", purpose: "P", taskId: null, items: [{ uri: "x:1", description: "D", reason: "R" }], payload: { connector: "other", version: 1, payload: { name: "Keep" } } }, 1);
    s.app.pending.deny(before.id, ["x:1"]);
    expect(payload(s, before.id)).toEqual({ name: "Keep" });
  });
});

describe("after the details are gone", () => {
  it.each(TOOLS)("%s: a retry reads the first result and never writes again", async (tool) => {
    for (const [answer, message] of [[undefined, WRITE_DONE_MESSAGE], [status(500), "does not know"]] as const) {
      const s = setup();
      const id = s.idOf(await CALLS[tool].run(s));
      s.app.owner.decide(id, "allow_once");
      if (answer) s.google.nextWrite = [answer];
      await s.check(id);
      const calls = s.google.calls.length;
      for (let i = 0; i < 2; i++) expect(await s.check(id, allow())).toMatchObject({ status: "not_available", account: "work", file_uri: file$(CALLS[tool].file), changed: false, pending: null, message: expect.stringContaining(message) });
      expect(s.google.calls).toHaveLength(calls);
      expect(() => s.app.owner.decide(id, "allow_once")).toThrow(/No item awaits a decision/);
      expect(s.app.executions.forRequest(id)).toHaveLength(1);
      expect(s.app.audit.verify().ok).toBe(true);
    }
  });
  it("two calls at the same time make one write, and the second one gets the receipt", async () => {
    const s = setup();
    const id = s.idOf(await CALLS.gdrive_trash_file.run(s));
    s.app.owner.decide(id, "allow_once");
    const done = await Promise.all([s.check(id), s.check(id)]);
    expect(done.map((r) => r.changed).sort()).toEqual([false, true]);
    expect(done.find((r) => !r.changed)!.message).toBe(WRITE_DONE_MESSAGE);
    expect(s.google.writes).toHaveLength(1);
  });
  it("a call that waits in a form ends normally when the owner denies in Warden", async () => {
    const s = setup();
    const approver = new FakeApprover("elicitation", (p) => { s.app.owner.decide(p.requestId!, "deny"); return { kind: "pending" }; });
    expect(await CALLS.gdrive_trash_file.run(s, approver)).toMatchObject({ status: "not_available", changed: false, pending: null });
    expect(s.audits().at(-1)!.note ?? s.audits()[0]!.note).not.toBe("operation_failed");
    expect(s.audits().filter((e) => e.note === "operation_failed")).toHaveLength(0);
  });
  it("another agent gets nothing", async () => {
    const s = setup();
    const id = s.idOf(await CALLS.gdrive_trash_file.run(s));
    s.app.owner.decide(id, "deny");
    const { agent } = s.app.agents.add("other", {});
    expect(JSON.stringify(await s.app.warden.checkRequest({ agent, approver: allow() }, id))).not.toContain("budget");
  });
  it.each(TOOLS)("%s: the approval page, the queue, the Activity page and the CLI show the request", async (tool) => {
    for (const end of ["done", "denied", "expired"]) {
      const s = setup();
      const id = s.idOf(await CALLS[tool].run(s));
      if (end === "expired") s.clock.now = new Date(s.clock.now.getTime() + 2 * DAY);
      else { s.app.owner.decide(id, end === "done" ? "allow_once" : "deny"); await s.check(id); }
      const { get, close } = await ownerWeb(s.app);
      try {
        const page = await get(`/approvals/${id}`);
        expect(page).toContain("Warden removed the details of the file when this request ended.");
        expect(page).toContain("No item waits for an answer.");
        expect(page).toContain({ done: "Delivered", denied: "Denied", expired: "Expired" }[end]);
        expect(page).not.toMatch(/cannot read|undefined|\[object|"finished"/);
        for (const path of ["/approvals", "/audit", "/"]) expect(await get(path)).not.toMatch(/undefined|\[object|"finished"/);
        const verb = { gdrive_trash_file: "move", gdrive_restore_file: "restore", gdrive_copy_file: "copy", gdrive_share_file: "share" }[tool];
        expect((await get("/audit")).toLowerCase()).toContain(verb);
        expect(page).not.toMatch(new RegExp(KIM));
      } finally { close(); }
      const cli = renderApprovalDetail(createUi({ stream: { isTTY: true, write() {} }, columns: 96, env: { NO_COLOR: "1" } }), s.app.owner.show(id)).join(" ").replace(/[\s|│]+/g, " ");
      expect(cli).toContain("Warden removed the details of the file");
      expect(cli).not.toContain("Cannot read");
    }
  });
});

describe("the application log", () => {
  it("has no detail of a file", async () => {
    const said: unknown[] = [];
    for (const how of ["log", "error", "warn", "info"] as const) vi.spyOn(console, how).mockImplementation((...a) => { said.push(a); });
    for (const tool of TOOLS) for (const answer of [undefined, status(500), status(403)]) {
      const s = setup();
      if (answer) s.google.nextWrite = [answer];
      await CALLS[tool].run(s, allow());
    }
    expect(JSON.stringify(said)).not.toMatch(DETAILS);
  });
});
