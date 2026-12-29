import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Ledger } from "../src/application/lifecycle.js";
import { commandIdFor } from "../src/executions.js";
import { MESSAGE_QUERY_ITEM, type QueryOperation } from "../src/messages/types.js";
import type { ApprovalItem, RuleDecision } from "../src/types.js";
import { NOTES_ITEM, registerNotes, type NotesResponse } from "./fixtures/fake-connector.js";
import { FakeApprover, makeApp } from "./helpers.js";

/**
 * A connector that no file under src/ knows runs a read and an approved write through the shared lifecycle.
 * The same tests prove that the lifecycle fails closed when a connector tries to skip a step.
 */
function setup() {
  const app = makeApp();
  const stored: string[] = ["first note"];
  let sends = 0;
  const decisions: Record<string, RuleDecision> = { notes_read: "allow", notes_add: "ask" };
  const notes = registerNotes(app.lifecycle,
    { list: async () => [...stored], add: async (text, sending) => { sending(); sends++; stored.push(text); } },
    { decide: (_agent, tool) => decisions[tool]! });
  app.agents.add("owner-bot", { approvalMode: "owner" });
  app.agents.add("chat-bot", { chatApproval: true });
  const ctx = (agent: string, path: "none" | "chat" = "none") => ({ agent: app.agents.get(agent)!, approver: new FakeApprover(path) });
  const last = (n = 1) => app.audit.tail(n).map((row) => row.entry);
  return { app, notes, stored, decisions, ctx, last, sends: () => sends };
}
const P = { purpose: "Check the fictional notes" };

describe("a connector outside the center", () => {
  it("runs a read that a rule allows, and writes one audit entry", async () => {
    const s = setup();
    expect(await s.notes.read(s.ctx("owner-bot"), P)).toEqual({ status: "ok", notes: ["first note"], added: false, pending: null, message: null });
    expect(s.last()[0]).toMatchObject({ tool: "notes_read", source: "notes", status: "ok", agent: "owner-bot", purpose: P.purpose,
      items: [{ resource: NOTES_ITEM, decision: "allow", outcome: "returned" }] });
    expect(s.app.audit.verify()).toEqual({ ok: true });
  });

  it("runs a tool by its name through the lifecycle", async () => {
    const s = setup();
    expect(await s.app.lifecycle.call(s.ctx("owner-bot"), "notes", "notes_read", P)).toMatchObject({ status: "ok", notes: ["first note"] });
    expect(() => s.app.lifecycle.call(s.ctx("owner-bot"), "notes", "notes_delete", P)).toThrow(/No connector tool/);
  });

  it("runs an approved write one time: owner queue, claim, intent, provider call, result", async () => {
    const s = setup();
    const first = await s.notes.add(s.ctx("owner-bot"), { ...P, text: "second note" });
    expect(first).toMatchObject({ status: "ok", added: false, pending: { request_id: expect.any(String) } });
    expect(s.sends()).toBe(0);
    const id = first.pending!.request_id;
    expect(s.app.pending.get(id)!.payload).toEqual({ connector: "notes", version: 1, payload: { tool: "notes_add", text: "second note" } });

    // The owner queue finds the connector by the stored payload.
    expect(s.app.owner.list()).toMatchObject([{ id, agent: "owner-bot", question: "notes_add", operation: { op: "notes_add" } }]);
    expect(() => s.app.owner.decide(id, "allow_once", "notes:other")).toThrow("Answer the whole notes request. Omit --resource.");
    expect(s.app.owner.decide(id, "allow_once")).toEqual({ changed: 1, denied: 0 });
    expect(s.last()[0]).toMatchObject({ tool: "owner_decision", source: "notes", request_id: id, items: [{ resource: NOTES_ITEM, approval: "allow_once", outcome: "approved" }] });

    // check_request routes through core to the connector.
    const done = await s.app.warden.checkRequest(s.ctx("owner-bot"), id);
    expect(done).toMatchObject({ status: "ok", added: true, pending: null, items: [] });
    expect(s.stored).toEqual(["first note", "second note"]);
    const [intent, result] = s.last(2);
    expect(intent).toMatchObject({ tool: "check_request", status: "intent", request_id: id, write: { phase: "intent" } });
    expect(result).toMatchObject({ tool: "check_request", status: "ok", write: { phase: "result", outcome: "succeeded", command_id: intent!.write!.command_id },
      items: [{ resource: NOTES_ITEM, outcome: "written" }] });
    expect(s.app.executions.get(commandIdFor(id, NOTES_ITEM))).toMatchObject({ state: "succeeded", source: "notes", tool: "notes_add", request_id: id });
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("delivered");

    // A retry reads the receipt. It does not call the provider again.
    expect(await s.app.warden.checkRequest(s.ctx("owner-bot"), id)).toMatchObject({ status: "not_available", added: false });
    expect(s.last()[0]).toMatchObject({ write: { phase: "receipt", outcome: "succeeded" }, items: [{ outcome: "already_delivered" }] });
    expect(s.sends()).toBe(1);
    expect(s.app.audit.verify()).toEqual({ ok: true });
  });

  it("keeps a failed write as unknown and refuses a second send", async () => {
    const s = setup();
    const notes = registerFailing(s);
    const id = (await notes.add(s.ctx("owner-bot"), { ...P, text: "lost note" })).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    expect(await s.app.warden.checkRequest(s.ctx("owner-bot"), id)).toMatchObject({ status: "not_available", added: false });
    expect(s.last()[0]).toMatchObject({ write: { phase: "result", outcome: "outcome_unknown" } });
    // The claim stays: the provider can have made the change.
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("delivered");
    await s.app.warden.checkRequest(s.ctx("owner-bot"), id);
    expect(notes.sends()).toBe(1);
  });

  it("uses a chat approval for one delivery only", async () => {
    const s = setup();
    s.decisions.notes_read = "ask";
    const first = await s.notes.read(s.ctx("chat-bot", "chat"), P);
    expect(first).toMatchObject({ status: "ok", notes: [], pending: { request_id: expect.any(String) } });
    const id = first.pending!.request_id;
    expect(await s.app.warden.approveRequest(s.ctx("chat-bot", "chat"), id, "allow_once")).toMatchObject({ status: "ok", notes: ["first note"], items: [] });
    expect(s.last()[0]).toMatchObject({ tool: "approve_request", approval_path: "chat", weak: true, items: [{ outcome: "returned" }] });
    expect(await s.app.warden.checkRequest(s.ctx("chat-bot", "chat"), id)).toMatchObject({ status: "not_available", notes: [] });
    expect(s.last()[0]).toMatchObject({ items: [{ outcome: "already_delivered" }] });
  });

  it("reads the rules again at delivery: a new deny rule defeats an approval", async () => {
    const s = setup();
    s.decisions.notes_read = "ask";
    const id = (await s.notes.read(s.ctx("owner-bot"), P)).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    s.decisions.notes_read = "deny";
    expect(await s.app.warden.checkRequest(s.ctx("owner-bot"), id)).toMatchObject({ status: "not_available", notes: [] });
    expect(s.app.pending.get(id)!.items[0]!.state).not.toBe("delivered");
  });

  it("does not let another agent resume the request", async () => {
    const s = setup();
    s.decisions.notes_read = "ask";
    const id = (await s.notes.read(s.ctx("owner-bot"), P)).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    expect(await s.app.warden.checkRequest(s.ctx("chat-bot"), id)).toMatchObject({ status: "not_available", notes: [] });
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("approved_once");
  });
});

/** A second fake provider whose write fails after the send. */
function registerFailing(s: ReturnType<typeof setup>) {
  const app = makeApp();
  let sends = 0;
  const notes = registerNotes(app.lifecycle, { list: async () => [], add: async (_text, sending) => { sending(); sends++; throw new Error("timeout"); } },
    { decide: () => "ask" });
  app.agents.add("owner-bot", { approvalMode: "owner" });
  // The test continues on this second app.
  Object.assign(s, { app, last: (n = 1) => app.audit.tail(n).map((row) => row.entry), ctx: (agent: string) => ({ agent: app.agents.get(agent)!, approver: new FakeApprover("none") }) });
  return { ...notes, sends: () => sends };
}

describe("the lifecycle fails closed", () => {
  it("returns no data from a handler that ends without an audit entry", async () => {
    const s = setup();
    const answer = await s.app.lifecycle.run(s.ctx("owner-bot"), s.notes.connector, { tool: "notes_read", purpose: P.purpose, taskId: null },
      { work: async () => ({ secret: "private data" as string | null }), failure: () => ({ secret: "private data" }), unavailable: () => ({ secret: null }) });
    expect(answer).toEqual({ secret: null });
    expect(s.last()[0]).toMatchObject({ tool: "notes_read", status: "not_available", note: "operation_failed", items: [] });
  });

  it("rolls the claim back and returns no data when the audit entry cannot be written", async () => {
    const s = setup();
    s.decisions.notes_read = "ask";
    const id = (await s.notes.read(s.ctx("owner-bot"), P)).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    const append = s.app.audit.append.bind(s.app.audit);
    s.app.audit.append = () => { throw new Error("The audit log is not available."); };
    let answer: NotesResponse;
    try { answer = await s.app.warden.checkRequest(s.ctx("owner-bot"), id) as unknown as NotesResponse; }
    finally { s.app.audit.append = append; }
    expect(answer).toMatchObject({ status: "not_available", notes: [] });
    // No claim without an audit entry: the approval is still usable.
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("approved_once");
    expect(await s.app.warden.checkRequest(s.ctx("owner-bot"), id)).toMatchObject({ status: "ok", notes: ["first note"] });
  });

  it("does not call the provider when the write intent cannot be recorded", async () => {
    const s = setup();
    const id = (await s.notes.add(s.ctx("owner-bot"), { ...P, text: "second note" })).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    const append = s.app.audit.append.bind(s.app.audit);
    s.app.audit.append = () => { throw new Error("The audit log is not available."); };
    try { expect(await s.app.warden.checkRequest(s.ctx("owner-bot"), id)).toMatchObject({ status: "not_available", added: false }); }
    finally { s.app.audit.append = append; }
    expect(s.sends()).toBe(0);
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("approved_once");
    expect(s.app.executions.get(commandIdFor(id, NOTES_ITEM))).toBeUndefined();
  });

  it("gives the ledger to a connector only inside the transaction", async () => {
    const s = setup();
    let kept: Ledger | undefined;
    await s.app.lifecycle.run(s.ctx("owner-bot"), s.notes.connector, { tool: "notes_read", purpose: P.purpose, taskId: null },
      { work: async (call) => call.commit(() => undefined, (ledger) => { kept = ledger; call.entry.status = "not_available"; return null; }), failure: () => null, unavailable: () => null });
    expect(() => kept!.claim([NOTES_ITEM])).toThrow(/outside its transaction/);
    expect(() => kept!.request()).toThrow(/outside its transaction/);
  });

  it("refuses the purpose check for a connector that has none, and a provider write without an intent", async () => {
    const s = setup();
    const errors: string[] = [];
    await s.app.lifecycle.run(s.ctx("owner-bot"), s.notes.connector, { tool: "notes_add", purpose: P.purpose, taskId: null }, {
      work: async (call) => {
        await call.purpose("a need").catch((error: Error) => errors.push(error.message));
        await call.send(async () => "sent", () => false).catch((error: Error) => errors.push(error.message));
        return call.fail(null);
      }, failure: () => null, unavailable: () => null });
    expect(errors).toEqual(["The notes connector has no purpose check.", "A provider write needs a committed intent."]);
  });

  const chat = "whatsapp://chat/447700900001@s.whatsapp.net";
  const generic = { uri: MESSAGE_QUERY_ITEM, description: "WhatsApp query", reason: "Approval required." };
  const operation: QueryOperation = { version: 2, op: "search",
    query: { op: "search", query: "house", chat: null, from: null, since: null, until: null, limit: 20 },
    publicArgs: { query: "house", limit: 20 }, scope: [chat], output: "messages" };
  it.each([
    ["no item", []],
    ["two items", [generic, { ...generic, uri: chat }]],
    ["a chat item", [{ ...generic, uri: chat }]],
    ["a source wildcard", [{ ...generic, uri: "whatsapp:*" }]],
    ["a zero count", [{ ...generic, count: 0 }]],
    ["a positive count", [{ ...generic, count: 9 }]],
  ] satisfies Array<[string, ApprovalItem[]]>)("rejects a query approval with %s before it creates a request", async (_name, items) => {
    const s = setup();
    const result = await s.app.lifecycle.run(s.ctx("owner-bot"), s.app.whatsappMessages.connector, { tool: "search_messages", purpose: P.purpose, taskId: null }, {
      work: async (call) => { call.ask({ question: "search", items, payload: operation }); return "stored"; },
      failure: (call, error) => { call.fail(null); return (error as Error).message; }, unavailable: () => "none" });
    expect(result).toMatch(/one generic item without a count/);
    expect(s.app.db.prepare("SELECT id FROM pending_requests").all()).toEqual([]);
    expect(s.app.db.prepare("SELECT resource FROM pending_items").all()).toEqual([]);
  });
});

describe("the center names no connector", () => {
  const src = join(import.meta.dirname, "..", "src");
  const center = ["core.ts", "owner-queue.ts", "pending.ts", "audit.ts", "finalization.ts", "executions.ts",
    ...readdirSync(join(src, "application")).map((name) => join("application", name))];
  it.each(center)("%s imports no connector module", (file) => {
    const text = readFileSync(join(src, file), "utf8");
    expect(text).not.toMatch(/from "(\.\.?\/)+(messages|calendar|drive|notion|granola|superlist|google|upstream|memory)\//);
    expect(text).not.toMatch(/from "(\.\.?\/)+(vault-flow|vault)\.js"/);
  });

  it("has every built-in connector in the registry, by id", () => {
    const { app } = setup();
    expect(app.lifecycle.connectors().map((connector) => connector.id).sort())
      .toEqual(["beeper", "email", "gcal", "gcal_edit", "gdrive", "gdrive_edit", "gmail", "granola", "notes", "notion", "superlist", "vault", "whatsapp"]);
  });
});
