/**
 * An allow rule covers gmail_update_draft only for a plain-text draft without attachments that the same agent created through
 * Warden and that nobody else changed (ownDraftHash). Each other draft asks the owner. All data is synthetic.
 */
import { describe, expect, it, vi } from "vitest";
import type { GmailResponse } from "../src/gmail/flow.js";
import { FakeApprover } from "./helpers.js";
import { mail } from "./helpers/fake-gmail-write.js";
import { P, setup, type Setup } from "./helpers/gmail-setup.js";

const RULE = "email:work:*";
const BOT = "other-bot";
const TO = ["kim@partner.example"];
/** Every agent has a rule that allows new drafts and changes of drafts. */
function world(): Setup {
  const s = setup();
  s.app.agents.add(BOT, { approvalMode: "owner" });
  for (const op of ["create", "update"] as const) s.rule(RULE, "allow", op, "*");
  return s;
}
const as = (s: Setup, id = "claude-code") => ({ agent: s.app.agents.get(id)!, approver: new FakeApprover("elicitation") });
const create = async (s: Setup, id?: string) => {
  const made = await s.gmail.createDraft(as(s, id), { to: TO, subject: "Plan", body: "First", ...P });
  expect(made).toMatchObject({ written: true, pending: null });
  return made.draft_id!;
};
let count = 0;
const update = (s: Setup, draftId: string, id?: string) => s.gmail.updateDraft(as(s, id), { draftId, to: TO, subject: "Plan", body: `Version ${++count}`, ...P });
const approve = async (s: Setup, r: GmailResponse, id?: string) => {
  s.app.owner.decide(r.pending!.request_id, "allow_once");
  const done = await s.app.warden.checkRequest(as(s, id), r.pending!.request_id);
  expect(done).toMatchObject({ written: true });
};
/** The owner gets a request, and Gmail gets no change. */
const asks = async (s: Setup, draftId: string, id?: string) => {
  const writes = s.box.writes.length;
  const r = await update(s, draftId, id);
  expect(r).toMatchObject({ status: "ok", written: false });
  expect(r.pending).not.toBeNull();
  expect(s.box.writes).toHaveLength(writes);
  return r;
};
const allowed = async (s: Setup, draftId: string, id?: string) => expect(await update(s, draftId, id)).toMatchObject({ written: true, pending: null });
/** An edit in Gmail: the draft gets another message ID and another text. */
const edit = (s: Setup, draftId: string, over: (m: ReturnType<typeof mail>) => void = () => {}) => {
  const old = s.box.drafts.get(draftId)!;
  const next = mail("edited", Object.fromEntries(old.payload.headers.map((h) => [h.name, h.value])), "Edited in Gmail", { threadId: old.threadId, labelIds: ["DRAFT"] });
  over(next);
  s.box.drafts.set(draftId, next);
};
/** Another structure with the hash of the record, so only the plain-text check can find it. */
const recordNow = (s: Setup, draftId: string) => {
  const entry = s.app.audit.tail(50).map((row) => row.entry).filter((e) => e.args?.draft_id === draftId && e.args.stored_sha256).at(-1)!;
  return entry.args!.stored_sha256 as string;
};

describe("an allow rule and gmail_update_draft", () => {
  it("covers a draft of the same agent, also after its own changes", async () => {
    const s = world();
    const id = await create(s);
    for (let i = 0; i < 3; i++) await allowed(s, id);
    expect(s.audits().at(-1)!.items[0]).toMatchObject({ decision: "allow", rule_source: "owner-all-account" });
  });
  it("covers a draft that the owner approved at its creation, and one with an approved own change", async () => {
    const s = setup();
    const r = await s.gmail.createDraft(s.ctx(), { to: TO, subject: "Plan", body: "First", ...P });
    const made = await s.approve(r);
    await approve(s, await asks(s, made.draft_id!));
    s.rule(RULE, "allow", "update");
    await allowed(s, made.draft_id!);
  });

  it("asks for a draft from outside Warden, also after an approved change of it", async () => {
    const s = world();
    await approve(s, await asks(s, "dr1"));
    await approve(s, await asks(s, "dr1"));
    await asks(s, "dr1");
  });
  it("asks for a draft of another agent, also after an approved change of it", async () => {
    const s = world();
    const id = await create(s, BOT);
    await approve(s, await asks(s, id));
    await asks(s, id);
    // The first agent does not get it back either: another agent changed it.
    await asks(s, id, BOT);
  });
  it("asks for an own draft that another agent changed, also after a later approved own change", async () => {
    const s = world();
    const id = await create(s);
    await approve(s, await asks(s, id, BOT), BOT);
    await approve(s, await asks(s, id));
    await asks(s, id);
  });
  it("asks for an own draft that was edited in Gmail, until an approved own change replaces the edit", async () => {
    const s = world();
    const id = await create(s);
    edit(s, id);
    const r = await asks(s, id);
    await asks(s, id);
    await approve(s, r);
    await allowed(s, id);
  });
  it("asks when Warden could not read the draft after its save", async () => {
    const s = world();
    s.box.before = (call) => { if (call.method === "GET" && /^\/drafts\//.test(call.path)) throw new TypeError("fetch failed"); };
    const id = await create(s);
    s.box.before = undefined;
    await asks(s, id);
  });

  it.each([
    ["an attachment", (m) => { m.payload = { partId: "", mimeType: "multipart/mixed", filename: "", headers: m.payload.headers.filter((h) => !/^content-/i.test(h.name)), body: { size: 0 },
      parts: [{ partId: "0", mimeType: "text/plain", filename: "", headers: [], body: m.payload.body }, { partId: "1", mimeType: "application/pdf", filename: "a.pdf", headers: [], body: { size: 10, attachmentId: "att" } }] }; }],
    ["HTML", (m) => { m.payload.mimeType = "text/html"; m.payload.headers = m.payload.headers.map((h) => h.name === "Content-Type" ? { ...h, value: "text/html; charset=UTF-8" } : h); }],
    ["a multipart structure", (m) => { m.payload = { partId: "", mimeType: "multipart/alternative", filename: "", headers: m.payload.headers.filter((h) => !/^content-/i.test(h.name)), body: { size: 0 },
      parts: [{ partId: "0", mimeType: "text/plain", filename: "", headers: [], body: m.payload.body }] }; }],
  ] as Array<[string, (m: ReturnType<typeof mail>) => void]>)("asks for an own draft with %s, also when its bytes are the recorded ones", async (_name, change) => {
    const s = world();
    const id = await create(s);
    const m = s.box.drafts.get(id)!;
    change(m);
    // First only the check of the bytes refuses it. Then the record has these bytes, and the structure alone decides.
    await asks(s, id);
    const real = s.app.gmail as unknown as { deps: { ownDraftHash: (...args: unknown[]) => string | null } };
    const { createHash } = await import("node:crypto");
    const { rawOf } = await import("./helpers/fake-gmail-write.js");
    const hash = createHash("sha256").update(Buffer.from(rawOf(m), "base64url")).digest("hex");
    expect(hash).not.toBe(recordNow(s, id));
    real.deps.ownDraftHash = () => hash;
    await asks(s, id);
  });

  it("never covers another account or another agent with the same ID", async () => {
    const s = world();
    const id = await create(s);
    // The agent is renamed, and a new agent takes its old ID. Neither of them is surely the creator now.
    s.app.agents.rename("claude-code", "renamed");
    await asks(s, id, "renamed");
    await new Promise((resolve) => setTimeout(resolve, 5));
    s.app.agents.add("claude-code", { approvalMode: "owner" });
    await asks(s, id);
  });
  it("asks when a save in the history does not say which agent made it, also with the same ID and time", async () => {
    const s = world();
    const id = await create(s);
    await allowed(s, id);
    const last = s.app.db.prepare("SELECT MAX(seq) AS seq FROM audit WHERE json_extract(entry, '$.args.agent_uid') IS NOT NULL").get() as { seq: number };
    s.app.db.prepare("UPDATE audit SET entry = json_remove(entry, '$.args.agent_uid') WHERE seq < ?").run(last.seq);
    await asks(s, id);
    // Another agent takes the ID in the same millisecond. No save has an identity, as before version 8.
    s.app.db.exec("UPDATE audit SET entry = json_remove(entry, '$.args.agent_uid'); UPDATE agents SET uid = 'agt_another' WHERE id = 'claude-code'");
    await asks(s, id);
  });
  it("a deny and an ask rule keep their effect on an own draft", async () => {
    const s = world();
    const id = await create(s);
    s.rule(`email://addr/${TO[0]}`, "ask", "update");
    await asks(s, id);
    s.rule(`email://addr/${TO[0]}`, "deny", "update");
    expect(await update(s, id)).toMatchObject({ written: false, pending: null });
  });
  it("without a rule, an own draft asks as before", async () => {
    const s = setup();
    s.rule(RULE, "allow", "create");
    await asks(s, await create(s));
  });
});

describe("the check right before the write", () => {
  const PUT = (s: Setup) => s.box.writes.filter((call) => call.method === "PUT").length;
  /** `n`: the change comes right before the read number n of the raw draft. */
  const onRaw = (s: Setup, id: string, n: number, change: () => void) => {
    let reads = 0;
    s.box.before = (call) => { if (call.method === "GET" && call.path === `/drafts/${id}` && ++reads === n) { s.box.before = undefined; change(); } };
  };
  const refused = (s: Setup, r: GmailResponse, note: string, puts = 0) => {
    expect(r).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringContaining("Submit a new request") });
    expect(PUT(s)).toBe(puts);
    expect(s.audits().at(-1)).toMatchObject({ note });
  };

  it("refuses when the draft is edited after the decision", async () => {
    const s = world();
    const id = await create(s);
    // The full and the raw answer for the decision, and then the full one for the write.
    onRaw(s, id, 3, () => edit(s, id));
    refused(s, await update(s, id), "stale_gmail_request");
    await asks(s, id);
  });
  it("refuses when only the raw draft differs before the write", async () => {
    const s = world();
    const id = await create(s);
    onRaw(s, id, 4, () => { s.box.rawDrafts.set(id, Buffer.from("From: alex@salvor.example\r\nTo: kim@partner.example\r\nSubject: Plan\r\nX-Other: 1\r\n\r\nFirst").toString("base64url")); });
    refused(s, await update(s, id), "rules_changed");
    await asks(s, id);
  });
  it("refuses when another agent saves the draft during the last reads", async () => {
    const s = world();
    const id = await create(s);
    const last = s.audits().filter((e) => e.args?.stored_sha256).at(-1)!;
    // The bytes stay the same. Only the record says that another agent changed the draft.
    onRaw(s, id, 4, () => { s.app.audit.append({ ...last, agent: BOT }); });
    refused(s, await update(s, id), "rules_changed");
  });
  it("refuses when the draft changes during the purpose check", async () => {
    const s = world();
    const id = await create(s);
    vi.spyOn(s.app.resolver, "checkPurpose").mockImplementationOnce(async () => { edit(s, id); return { fit: 0.9, model: "stub-model" }; });
    refused(s, await update(s, id), "stale_gmail_request");
  });
  it("asks when another agent saves the draft during the purpose check", async () => {
    const s = world();
    const id = await create(s);
    const last = s.audits().filter((e) => e.args?.stored_sha256).at(-1)!;
    vi.spyOn(s.app.resolver, "checkPurpose").mockImplementationOnce(async () => { s.app.audit.append({ ...last, agent: BOT }); return { fit: 0.9, model: "stub-model" }; });
    await asks(s, id);
  });
  it.each([
    ["an edit in Gmail", "stale_gmail_request", (s: Setup, id: string) => edit(s, id)],
    ["a save of another agent", "rules_changed", (s: Setup) => { s.app.audit.append({ ...s.audits().filter((e) => e.args?.stored_sha256).at(-1)!, agent: BOT }); }],
  ] as const)("refuses the second try after HTTP 401 after %s", async (_name, note, change) => {
    const s = world();
    const id = await create(s);
    s.box.nextWrite = [401];
    vi.spyOn(s.app.googleTokens, "invalidate").mockImplementation(async () => { change(s, id); });
    refused(s, await update(s, id), note, 1);
  });
  it("the second try after HTTP 401 works when nothing changed", async () => {
    const s = world();
    const id = await create(s);
    s.box.nextWrite = [401];
    vi.spyOn(s.app.googleTokens, "invalidate").mockImplementation(async () => {});
    await allowed(s, id);
    expect(PUT(s)).toBe(2);
  });
  it("an approved change does not need an own draft, and it needs the draft that the owner saw", async () => {
    const s = world();
    await approve(s, await asks(s, "dr1"));
    const r = await asks(s, "dr1");
    edit(s, "dr1");
    s.app.owner.decide(r.pending!.request_id, "allow_once");
    refused(s, await s.check(r.pending!.request_id) as GmailResponse, "stale_gmail_request", 1);
  });
});
