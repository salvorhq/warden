/**
 * Warden shows no approval form for a change that a rule denies now, or for a draft that changed. The first form comes after the
 * purpose check, and check_request can show the form again (GmailFlow.start and GmailFlow.resume). All data is synthetic.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GmailResponse } from "../src/gmail/flow.js";
import { buildMcpServer } from "../src/mcp/server.js";
import { FakeApprover, testConfig } from "./helpers.js";
import { mail } from "./helpers/fake-gmail-write.js";
import { askDrafts, CALLS, OPTIONAL, P, savedByWarden, setup, type Setup, TOOLS } from "./helpers/gmail-setup.js";

const LATE = "late@bad.example";
const SEND_DIRECT = "The owner can send this draft directly from Gmail.";
const UNREAD_SEND = /^Warden cannot read every address .* The owner can send this draft directly from Gmail\.$/;
type Answer = { status: string; written: boolean; pending: { request_id: string } | null; message: string | null };

describe.each(TOOLS)("%s: a rule that comes during the purpose check", (tool) => {
  /** Runs `change` during the purpose check of the tool, and not during the save of the draft before it. */
  const duringPurpose = async (s: Setup, change: () => void) => {
    if (tool === "gmail_send_draft") await savedByWarden(s);
    vi.spyOn(s.app.resolver, "checkPurpose").mockImplementationOnce(async () => { change(); return { fit: 0.9, model: "stub-model" }; });
  };
  /** The save of the draft is done, so CALLS must not save it again. */
  const call = (s: Setup, approver: FakeApprover) => tool === "gmail_send_draft" ? s.gmail.sendDraft(s.ctx(approver), { draftId: "dr1", ...P }) : CALLS[tool](s, approver);

  it.each(["email:work:*", "email://addr/kim@partner.example"])("a deny of %s refuses the call without a request and without a form", async (resource) => {
    const s = setup();
    const approver = new FakeApprover("elicitation", () => ({ kind: "answered", answers: { "gmail:request": "allow_once" } }));
    await duringPurpose(s, () => s.rule(resource, "deny"));
    const requests = () => (s.app.db.prepare("SELECT count(*) AS n FROM pending_requests").get() as { n: number }).n;
    const before = requests();
    const writes = s.box.writes.length;
    expect(await call(s, approver)).toMatchObject({ status: "not_available", written: false, pending: null, message: null });
    expect(requests()).toBe(before);
    expect(approver.prompts).toEqual([]);
    expect(s.box.writes).toHaveLength(writes);
    const entry = s.audits().at(-1)!;
    expect(entry).toMatchObject({ tool, status: "not_available", note: "denied", request_id: null });
    expect(entry.items).toHaveLength(1);
    expect(entry.items[0]).toMatchObject({ decision: "deny", outcome: "denied" });
  });

  it("an ask still asks, and an allow works only for the tools that can have one", async () => {
    const asks = setup();
    await duringPurpose(asks, () => asks.rule("email:work:*", "ask"));
    expect((await call(asks, new FakeApprover("elicitation"))).pending).not.toBeNull();
    const operation = OPTIONAL.find(([name]) => name === tool)?.[1];
    const allows = setup();
    if (tool === "gmail_update_draft") await savedByWarden(allows);
    await duringPurpose(allows, () => allows.rule("email:work:*", "allow", operation ?? "*"));
    expect((await call(allows, new FakeApprover("elicitation"))).written).toBe(operation !== undefined);
  });
});

describe("the thread and the draft are read again after the purpose check (M62)", () => {
  /** Each change is in a thread, so that a new message of the thread counts. */
  const inThread = (s: Setup, tool: (typeof TOOLS)[number], approver: FakeApprover) => {
    const reply = { replyToMessageId: "msg1", body: "ok", ...P };
    if (tool === "gmail_create_draft") return s.gmail.createDraft(s.ctx(approver), reply);
    if (tool === "gmail_send_message") return s.gmail.sendMessage(s.ctx(approver), reply);
    // The save of the draft is done, so CALLS must not save it again.
    return tool === "gmail_send_draft" ? s.gmail.sendDraft(s.ctx(approver), { draftId: "dr1", ...P }) : CALLS[tool](s, approver);
  };
  const lateJoins = (s: Setup) => {
    for (const threadId of ["thr1", "thr2"]) s.box.messages.set(`late-${threadId}`, mail(`late-${threadId}`, { From: LATE, To: "alex@salvor.example", Subject: "Fictional budget" }, "Text", { threadId }));
  };
  const duringPurpose = (s: Setup, change: () => void | Promise<void>) => {
    vi.spyOn(s.app.resolver, "checkPurpose").mockImplementationOnce(async () => { await change(); return { fit: 0.9, model: "stub-model" }; });
  };
  const requests = (s: Setup) => (s.app.db.prepare("SELECT count(*) AS n FROM pending_requests").get() as { n: number }).n;
  const approving = () => new FakeApprover("elicitation", () => ({ kind: "answered", answers: { "gmail:request": "allow_once" } }));

  it.each(TOOLS)("%s: a denied person who joins the thread then gets no request and no form", async (tool) => {
    const s = setup();
    if (tool === "gmail_send_draft") await savedByWarden(s);
    s.rule(`email://addr/${LATE}`, "deny", "*", "*");
    const joined = vi.fn(() => lateJoins(s));
    duringPurpose(s, joined);
    const approver = approving();
    const before = requests(s);
    const writes = s.box.writes.length;
    expect(await inThread(s, tool, approver)).toMatchObject({ status: "not_available", written: false, pending: null, message: null });
    expect(joined).toHaveBeenCalledTimes(1);
    expect(requests(s)).toBe(before);
    expect(approver.prompts).toEqual([]);
    expect(s.box.writes).toHaveLength(writes);
    expect(s.audits().at(-1)).toMatchObject({ tool, status: "not_available", note: "denied", request_id: null });
  });

  it.each(TOOLS)("%s: a new person without a deny rule still gives a request and a form", async (tool) => {
    const s = setup();
    if (tool === "gmail_send_draft") await savedByWarden(s);
    duringPurpose(s, () => lateJoins(s));
    const approver = new FakeApprover("elicitation");
    expect((await inThread(s, tool, approver)).pending).not.toBeNull();
    expect(approver.prompts).toHaveLength(1);
  });

  it("gmail_send_draft: an update by another agent then gives no request and no form for the old text", async () => {
    const s = setup();
    await savedByWarden(s);
    const other = { agent: s.app.agents.add("codex", { approvalMode: "owner" }).agent, approver: new FakeApprover("elicitation") };
    duringPurpose(s, async () => {
      const update = await s.gmail.updateDraft(other, { draftId: "dr1", to: ["kim@partner.example"], subject: "Draft subject", body: "Newer text", ...P });
      s.app.owner.decide(update.pending!.request_id, "allow_once");
      expect(await s.app.warden.checkRequest(other, update.pending!.request_id)).toMatchObject({ written: true });
    });
    const approver = approving();
    const before = requests(s);
    const r = await inThread(s, "gmail_send_draft", approver);
    expect(r).toMatchObject({ status: "not_available", written: false, pending: null });
    expect(r.message).toContain(SEND_DIRECT);
    // The one new request is the update of the other agent.
    expect(requests(s)).toBe(before + 1);
    expect(s.app.owner.list()).toEqual([]);
    expect(approver.prompts).toEqual([]);
    expect(s.box.sends).toEqual([]);
    expect(s.audits().at(-1)).toMatchObject({ tool: "gmail_send_draft", note: "stale_gmail_request", request_id: null });
  });

  it("gmail_send_draft: other raw bytes, or a newer save without a hash, give no request and no form", async () => {
    const CHANGES: Array<(s: Setup) => void> = [
      (s) => { s.box.rawDrafts.set("dr1", Buffer.from("To: kim@partner.example\r\n\r\nx").toString("base64url")); },
      (s) => {
        const entry = s.audits().find((e) => e.args?.stored_sha256)!;
        const { stored_sha256: _gone, ...args } = entry.args!;
        s.app.audit.append({ ...entry, args });
      },
    ];
    for (const change of CHANGES) {
      const s = setup();
      await savedByWarden(s);
      duringPurpose(s, () => change(s));
      const approver = approving();
      const before = requests(s);
      expect(await inThread(s, "gmail_send_draft", approver)).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringContaining(SEND_DIRECT) });
      expect(requests(s)).toBe(before);
      expect(approver.prompts).toEqual([]);
      expect(s.box.sends).toEqual([]);
    }
  });
});

describe("check_request over MCP shows the form again only for a change that can still run", () => {
  const open: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => { for (const each of open.splice(0)) await each.close().catch(() => {}); });

  /** The real MCP server, and a client with approval forms. It leaves each form open until `answer` is set. */
  async function connect(s: Setup) {
    const forms: string[] = [];
    const state: { answer?: "allow_once" | "deny" } = {};
    const server = buildMcpServer(s.app, testConfig(), s.app.agents.get("claude-code")!);
    const client = new Client({ name: "t", version: "1" }, { capabilities: { elicitation: { form: {} } } });
    client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
      forms.push(params.message);
      if (!state.answer || params.mode === "url") throw new Error("No answer yet");
      return { action: "accept", content: Object.fromEntries(Object.keys(params.requestedSchema.properties).map((key) => [key, state.answer!])) };
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    open.push(client, server);
    const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })).structuredContent as unknown as Answer;
    return { forms, state, call };
  }
  const itemState = (s: Setup, id: string) => s.app.pending.get(id)!.items[0]!.state;

  /** A saved draft in a thread with one message, and a send request whose first form had no answer. */
  async function waiting() {
    const s = setup();
    s.box.messages.set("m1", mail("m1", { From: "kim@partner.example", To: "alex@salvor.example", Subject: "Draft subject", "Message-ID": "<m1@partner.example>" }, "Text", { threadId: "thr2" }));
    await savedByWarden(s);
    const mcp = await connect(s);
    const first = await mcp.call("gmail_send_draft", { draftId: "dr1", ...P });
    const id = first.pending!.request_id;
    expect(mcp.forms).toHaveLength(1);
    expect(mcp.forms[0]).toContain("Line one of the draft.");
    s.box.calls = [];
    return { s, ...mcp, id, check: () => mcp.call("check_request", { request_id: id }) };
  }
  type Waiting = Awaited<ReturnType<typeof waiting>>;
  /** No second form, no send, and the request is closed for the owner too. */
  async function closed(w: Waiting, note: string, message: unknown) {
    w.state.answer = "allow_once";
    expect(await w.check()).toMatchObject({ status: "not_available", written: false, pending: null, message });
    expect(w.forms).toHaveLength(1);
    expect(w.s.box.sentRaw).toEqual([]);
    expect(itemState(w.s, w.id)).toBe("denied");
    expect(w.s.app.owner.list().map((request) => request.id)).not.toContain(w.id);
    expect(w.s.audits().at(-1)).toMatchObject({ tool: "check_request", note, request_id: w.id, status: "not_available" });
    // The request stays closed, also when the reason is gone.
    await w.check();
    expect(w.forms).toHaveLength(1);
    expect(w.s.box.sends).toEqual([]);
    expect(w.s.app.audit.verify().ok).toBe(true);
  }

  it("shows the form again without a change, and the draft goes out one time", async () => {
    const w = await waiting();
    expect((await w.check()).pending).not.toBeNull();
    expect(w.forms).toHaveLength(2);
    expect(w.forms[1]).toBe(w.forms[0]);
    w.state.answer = "allow_once";
    expect(await w.check()).toMatchObject({ status: "ok", written: true });
    expect((await w.check()).written).toBe(false);
    expect(w.forms).toHaveLength(3);
    expect(w.s.box.sentRaw).toHaveLength(1);
  });

  it("an account deny closes the request, without a request to Gmail", async () => {
    const w = await waiting();
    w.s.rule("email:work:*", "deny");
    await closed(w, "denied", null);
    expect(w.s.box.calls).toEqual([]);
  });

  it("a denied person who joins the thread closes the request", async () => {
    const w = await waiting();
    w.s.rule(`email://addr/${LATE}`, "deny", "*", "*");
    w.s.box.messages.set("m2", mail("m2", { From: LATE, To: "alex@salvor.example", Subject: "Draft subject" }, "Text", { threadId: "thr2" }));
    await closed(w, "denied", null);
  });

  it("a new person without a deny rule keeps the request open, and the form comes again (M64)", async () => {
    const w = await waiting();
    w.s.box.messages.set("m2", mail("m2", { From: LATE, To: "alex@salvor.example", Subject: "Draft subject" }, "Text", { threadId: "thr2" }));
    expect((await w.check()).pending).toMatchObject({ request_id: w.id });
    expect(w.forms).toHaveLength(2);
    expect(itemState(w.s, w.id)).toBe("pending");
  });

  it("an address that Warden cannot read closes the request, and the answer names Gmail (M63)", async () => {
    const w = await waiting();
    w.s.box.messages.set("m2", mail("m2", { From: "kim@partner.example", To: "alex@salvor.example", Subject: "Draft subject", "Reply-To": "kim at partner" }, "Text", { threadId: "thr2" }));
    await closed(w, "stale_gmail_request", expect.stringMatching(UNREAD_SEND));
  });

  it("a deny that comes during the last read closes the request", async () => {
    const w = await waiting();
    w.s.box.before = (call) => { if (call.path === "/threads/thr2") w.s.rule("email:work:*", "deny"); };
    await closed(w, "denied", null);
  });

  it("an update of the draft by Warden closes the request", async () => {
    const w = await waiting();
    const update = await w.s.gmail.updateDraft(w.s.ctx(), { draftId: "dr1", to: ["kim@partner.example"], subject: "Draft subject", body: "Newer text", ...P });
    expect(await w.s.approve(update)).toMatchObject({ written: true });
    await closed(w, "stale_gmail_request", expect.stringContaining(SEND_DIRECT));
    // A new request shows the new text.
    w.state.answer = undefined;
    await w.call("gmail_send_draft", { draftId: "dr1", ...P });
    expect(w.forms).toHaveLength(2);
    expect(w.forms[1]).toContain("Newer text");
  });

  it("other raw bytes, or a newer save without a hash, close the request", async () => {
    const bytes = await waiting();
    bytes.s.box.rawDrafts.set("dr1", Buffer.from("To: kim@partner.example\r\n\r\nx").toString("base64url"));
    await closed(bytes, "stale_gmail_request", expect.stringContaining(SEND_DIRECT));
    const newer = await waiting();
    const entry = newer.s.audits().find((e) => e.args?.stored_sha256)!;
    const { stored_sha256: _gone, ...args } = entry.args!;
    newer.s.app.audit.append({ ...entry, args });
    await closed(newer, "stale_gmail_request", expect.stringContaining(SEND_DIRECT));
  });

  it("a temporary Gmail error shows no form and keeps the request open", async () => {
    const w = await waiting();
    w.s.box.nextRead = [Response.json({}, { status: 429, headers: { "Retry-After": "3600" } })];
    expect(await w.check()).toMatchObject({ written: false, pending: { request_id: w.id }, message: expect.stringContaining("Wait 3600 seconds") });
    expect(w.forms).toHaveLength(1);
    expect(itemState(w.s, w.id)).toBe("pending");
    w.state.answer = "allow_once";
    expect(await w.check()).toMatchObject({ written: true });
  });

  it("an answer of the owner during the check counts, and the change runs one time", async () => {
    const w = await waiting();
    let done = false;
    w.s.box.before = (call) => { if (!done && call.path === "/threads/thr2") { done = true; w.s.app.owner.decide(w.id, "allow_once"); } };
    expect(await w.check()).toMatchObject({ written: true });
    expect(w.forms).toHaveLength(1);
    expect(w.s.box.sentRaw).toHaveLength(1);
  });

  it("a send by another call during the check gives its result, not a refusal", async () => {
    const w = await waiting();
    let done = false;
    w.s.box.before = async (call) => {
      if (done || call.path !== "/drafts/dr1") return;
      done = true;
      w.s.app.owner.decide(w.id, "allow_once");
      expect(await w.s.check(w.id)).toMatchObject({ written: true });
    };
    expect(await w.check()).toMatchObject({ written: false, message: expect.stringContaining("already") });
    expect(w.forms).toHaveLength(1);
    expect(w.s.box.sentRaw).toHaveLength(1);
  });

  it("each of the seven tools checks the rules again", async () => {
    for (const tool of TOOLS) {
      const s = setup();
      if (tool === "gmail_create_draft") askDrafts(s);
      const r = await CALLS[tool](s);
      const { forms, call } = await connect(s);
      expect((await call("check_request", { request_id: r.pending!.request_id })).pending, tool).not.toBeNull();
      expect(forms, tool).toHaveLength(1);
      s.rule("email:work:*", "deny");
      expect(await call("check_request", { request_id: r.pending!.request_id })).toMatchObject({ status: "not_available", written: false, pending: null });
      expect(forms, tool).toHaveLength(1);
      expect(s.state(r), tool).toBe("denied");
    }
  });
});

describe("a refused draft send says that the owner can send the draft from Gmail (M61)", () => {
  const reply = (headers: Record<string, string>) => {
    const s = setup();
    s.box.drafts.set("dr1", mail("dm1", { From: "alex@salvor.example", To: "kim@partner.example", Subject: "Re: Fictional budget", ...headers }, "x", { threadId: "thr1", labelIds: ["DRAFT"] }));
    return s;
  };
  const CASES: Array<[string, () => Setup, string, string]> = [
    ["reply headers that are not valid", () => reply({ "In-Reply-To": "<orig-1@partner.example>", References: "<a@b@c>" }), "unreadable_draft", "reply headers"],
    ["an original message that is gone", () => reply({ "In-Reply-To": "<gone@partner.example>" }), "unknown_original", "cannot find the original message"],
    ["an edit between the two reads", () => {
      const s = setup();
      let reads = 0;
      // The first read of the draft is the full one, and the second one is the raw one.
      s.box.before = (call) => { if (call.path === "/drafts/dr1" && ++reads === 2) s.box.drafts.set("dr1", mail("edited1", { From: "alex@salvor.example", To: "kim@partner.example", Subject: "Edited" }, "x", { threadId: "thr2", labelIds: ["DRAFT"] })); };
      return s;
    }, "stale_gmail_request", "changed while Warden read it"],
  ];
  it.each(CASES)("%s", async (name, make, note, words) => {
    const s = make();
    if (name === "an edit between the two reads") await savedByWarden(s);
    const r = await s.gmail.sendDraft(s.ctx(), { draftId: "dr1", ...P });
    expect(r).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringContaining(words) });
    expect(r.message).toContain(SEND_DIRECT);
    expect(s.audits().at(-1)).toMatchObject({ tool: "gmail_send_draft", note });
    expect(s.box.sends).toEqual([]);
  });

  it("an address that Warden cannot read, in the draft or in its thread (M63)", async () => {
    const inDraft = () => reply({ "Reply-To": "kim at partner" });
    const inThread = () => {
      const s = reply({});
      s.box.messages.get("msg1")!.payload.headers.push({ name: "Reply-To", value: "kim at partner" });
      return s;
    };
    for (const make of [inDraft, inThread]) {
      const s = make();
      const r = await s.gmail.sendDraft(s.ctx(), { draftId: "dr1", ...P });
      expect(r).toMatchObject({ status: "not_available", written: false, pending: null });
      expect(r.message).toMatch(/^Warden cannot read every address .* The owner can send this draft directly from Gmail\.$/);
      expect(s.audits().at(-1)).toMatchObject({ tool: "gmail_send_draft", note: "unreadable_people" });
      expect(s.box.sends).toEqual([]);
      for (const tool of ["gmail_update_draft", "gmail_delete_draft"] as const) {
        expect((await CALLS[tool](make())).message).toMatch(/^Warden cannot read every address .* The owner can make this change in Gmail\.$/);
      }
    }
  });

  it.each(["after the approval", "during the token refresh after HTTP 401"])("an address that Warden cannot read %s closes the request with the same answer (M63)", async (moment) => {
    const s = setup();
    await savedByWarden(s);
    const r = await s.gmail.sendDraft(s.ctx(), { draftId: "dr1", ...P });
    s.app.owner.decide(r.pending!.request_id, "allow_once");
    const change = () => { s.box.messages.set("m2", mail("m2", { From: "kim@partner.example", To: "alex@salvor.example", Subject: "Draft subject", "Reply-To": "kim at partner" }, "Text", { threadId: "thr2" })); };
    const late = moment !== "after the approval";
    if (late) {
      s.box.nextWrite = [401];
      vi.spyOn(s.app.googleTokens, "invalidate").mockImplementation(async () => { change(); });
    } else change();
    expect(await s.check(r.pending!.request_id)).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringMatching(UNREAD_SEND) });
    expect(s.box.sends).toHaveLength(late ? 1 : 0);
    expect(s.box.sentRaw).toEqual([]);
    expect(s.state(r)).toBe("denied");
    expect(s.audits().at(-1)).toMatchObject({ note: "stale_gmail_request" });
  });

  describe("with an unrelated deny rule (M63)", () => {
    const deny = (s: Setup) => s.rule("email://addr/other@unrelated.example", "deny");
    const late = (s: Setup) => { s.box.messages.set("m2", mail("m2", { From: "kim@partner.example", To: "alex@salvor.example", Subject: "Draft subject", "Reply-To": "kim at partner" }, "Text", { threadId: "thr2" })); };
    const ended = (s: Setup, r: GmailResponse, answer: unknown) => {
      expect(answer).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringMatching(UNREAD_SEND) });
      expect(s.box.sentRaw).toEqual([]);
      expect(s.state(r)).toBe("denied");
      const entry = s.audits().at(-1)!;
      expect(entry).toMatchObject({ note: "denied" });
      expect(entry.items[0]).toMatchObject({ decision: "deny", rule: expect.stringContaining("Warden cannot read the people") });
    };
    it.each(["before a repeated form", "after the approval", "during the token refresh after HTTP 401"])("an unreadable address %s keeps the deny and gives the instruction", async (moment) => {
      const s = setup();
      deny(s);
      await savedByWarden(s);
      const r = await s.gmail.sendDraft(s.ctx(new FakeApprover("elicitation")), { draftId: "dr1", ...P });
      if (moment !== "before a repeated form") s.app.owner.decide(r.pending!.request_id, "allow_once");
      if (moment.startsWith("during")) {
        s.box.nextWrite = [401];
        vi.spyOn(s.app.googleTokens, "invalidate").mockImplementation(async () => { late(s); });
      } else late(s);
      ended(s, r, await s.check(r.pending!.request_id));
    });
    it("a new call gets the instruction too", async () => {
      const s = setup();
      deny(s);
      await savedByWarden(s);
      late(s);
      expect(await s.gmail.sendDraft(s.ctx(), { draftId: "dr1", ...P })).toMatchObject({ written: false, pending: null, message: expect.stringMatching(UNREAD_SEND) });
    });
    it("a rule that names a person of the email gives no instruction", async () => {
      const s = setup();
      await savedByWarden(s);
      const r = await s.gmail.sendDraft(s.ctx(), { draftId: "dr1", ...P });
      s.app.owner.decide(r.pending!.request_id, "allow_once");
      late(s);
      s.rule("email://addr/kim@partner.example", "deny");
      expect(await s.check(r.pending!.request_id)).toMatchObject({ written: false, pending: null, message: null });
      expect(s.state(r)).toBe("denied");
    });
  });

  it("the other draft tools keep their message", async () => {
    const s = reply({ "In-Reply-To": "<gone@partner.example>" });
    for (const tool of ["gmail_update_draft", "gmail_delete_draft"] as const) expect((await CALLS[tool](s)).message).not.toContain(SEND_DIRECT);
  });
});
