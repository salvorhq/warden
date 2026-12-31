/**
 * The owner cannot approve a Gmail change that a rule denies now (M67). A check that finds a deny ends the request, and each
 * surface of the owner reads the rules in the transaction that records the answer. All data is synthetic.
 */
import { describe, expect, it } from "vitest";
import { NoApprover } from "../src/approvals/chat.js";
import { approval } from "../src/cli/approval.js";
import type { GmailResponse } from "../src/gmail/flow.js";
import { GMAIL_REQUEST_ITEM } from "../src/messages/types.js";
import { itemDecisionText } from "../src/web/activity.js";
import { FakeApprover } from "./helpers.js";
import { askDrafts, CALLS, setup, type Setup, TOOLS } from "./helpers/gmail-setup.js";

const RULES = ["email:work:*", "email://addr/kim@partner.example"];
const idOf = (r: GmailResponse) => r.pending!.request_id;
const removeRules = (s: Setup) => { for (const row of s.app.rules.list()) s.app.rules.remove(row.id); };
/** The request is closed for good: no surface can approve it, and no write runs after the deny rule is gone. */
async function closed(s: Setup, r: GmailResponse, writes: number) {
  expect(s.state(r)).toBe("denied");
  removeRules(s);
  expect(() => s.app.owner.decide(idOf(r), "allow_once")).toThrow();
  expect(await s.check(idOf(r))).toMatchObject({ status: "not_available", written: false, pending: null });
  expect(s.box.writes).toHaveLength(writes);
  expect(s.app.executions.forRequest(idOf(r))).toEqual([]);
  expect(s.app.audit.verify().ok).toBe(true);
}

describe.each(TOOLS)("%s", (tool) => {
  /** A new draft makes a request only when a rule asks for it. */
  const asking = () => { const s = setup(); if (tool === "gmail_create_draft") askDrafts(s); return s; };
  it.each(RULES)("check_request without approval forms closes the request when a rule denies %s", async (resource) => {
    const s = asking();
    const r = await CALLS[tool](s);
    const writes = s.box.writes.length;
    s.rule(resource, "deny", "read");
    const answer = await s.app.warden.checkRequest({ ...s.ctx(), approver: new NoApprover() }, idOf(r));
    expect(answer).toMatchObject({ status: "not_available", written: false, pending: null });
    const entry = s.audits().at(-1)!;
    expect(entry).toMatchObject({ tool: "check_request", status: "not_available", note: "denied", request_id: idOf(r) });
    expect(entry.items).toMatchObject([{ decision: "deny", outcome: "denied" }, { resource: GMAIL_REQUEST_ITEM, outcome: "denied" }]);
    expect(s.app.owner.list()).toEqual([]);
    await closed(s, r, writes);
  });

  it.each(RULES)("an allow of the owner in Warden is a denial when a rule denies %s", async (resource) => {
    const s = asking();
    const r = await CALLS[tool](s);
    const writes = s.box.writes.length;
    s.rule(resource, "deny");
    expect(s.app.owner.decide(idOf(r), "allow_once", undefined, { surface: "web", user: "owner" })).toEqual({ changed: 1, denied: 1 });
    const entry = s.audits().at(-1)!;
    expect(entry).toMatchObject({ tool: "owner_decision", approved_by: { surface: "web" }, items: [{ decision: "deny", approval: "deny", ignored_answer: "allow_once", outcome: "denied" }] });
    expect(itemDecisionText(entry.items[0]!)).toBe("Your rules block it");
    await closed(s, r, writes);
  });

  it("an allow in the form of the client is a denial when a deny comes while the form is open", async () => {
    const s = asking();
    let writes = 0;
    const approver = new FakeApprover("elicitation", () => { writes = s.box.writes.length; s.rule("email:work:*", "deny"); return { kind: "answered", answers: { [GMAIL_REQUEST_ITEM]: "allow_once" } }; });
    expect(await CALLS[tool](s, approver)).toMatchObject({ status: "not_available", written: false, pending: null });
    expect(approver.prompts).toHaveLength(1);
    const entry = s.audits().at(-1)!;
    expect(entry).toMatchObject({ tool, note: "denied", approval_path: "elicitation" });
    expect(entry.items[1]).toMatchObject({ decision: "deny", outcome: "denied", ignored_answer: "allow_once" });
    expect(entry.items[1]!.approval).toBeUndefined();
    const [row] = s.app.db.prepare("SELECT id FROM pending_requests ORDER BY rowid DESC LIMIT 1").all() as Array<{ id: string }>;
    await closed(s, { pending: { request_id: row!.id } } as GmailResponse, writes);
  });

  it("a deny that is gone before the answer, or on another address, does not stop the approval", async () => {
    const s = asking();
    const r = await CALLS[tool](s);
    s.rule("email:work:*", "deny");
    removeRules(s);
    s.rule("email://addr/nobody@other.example", "deny");
    expect((await s.app.warden.checkRequest({ ...s.ctx(), approver: new NoApprover() }, idOf(r))).pending).not.toBeNull();
    expect(s.app.owner.decide(idOf(r), "allow_once")).toEqual({ changed: 1, denied: 0 });
    expect(await s.check(idOf(r))).toMatchObject({ written: true });
  });
});

it("warden approval allow says that the request is denied", async () => {
  const s = setup();
  const r = await CALLS.gmail_send_message(s);
  s.rule("email:work:*", "deny");
  const lines: string[] = [];
  const run = (sub: string, id: string) => approval(sub, [id], { io: { out: (line: string) => { lines.push(line); } }, openManaged: () => ({ app: s.app }) } as unknown as Parameters<typeof approval>[2]);
  expect(await run("allow", idOf(r))).toBe(0);
  expect(lines.join("\n")).toContain("Denied: 1");
  // A finished request has no instruction to answer it.
  expect(await run("show", idOf(r))).toBe(0);
  expect(lines.join("\n")).not.toContain("Use allow or deny");
  await closed(s, r, 0);
});

it("approve_request also closes a denied request, and it never says that the request stays open", async () => {
  const s = setup({ chat: true });
  const r = await CALLS.gmail_send_message(s);
  s.rule("email:work:*", "deny");
  const answer = await s.app.warden.approveRequest(s.ctx(), idOf(r), "allow_once");
  expect(answer).toMatchObject({ status: "not_available", pending: null, message: null });
  await closed(s, r, 0);
});

it("a deny after a temporary refusal of Gmail ends the approval at once", async () => {
  const s = setup();
  const r = await CALLS.gmail_send_message(s);
  s.box.nextWrite = [429];
  expect((await s.approve(r) as GmailResponse).pending).not.toBeNull();
  s.rule("email:work:*", "deny");
  expect(await s.check(idOf(r))).toMatchObject({ written: false, pending: null });
  expect(s.state(r)).toBe("denied");
  expect(s.box.sends).toHaveLength(1);
});
