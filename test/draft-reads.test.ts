import { describe, expect, it } from "vitest";
import { MESSAGE_QUERY_ITEM } from "../src/messages/types.js";
import { FakeApprover } from "./helpers.js";
import { mail, parseRaw } from "./helpers/fake-gmail-write.js";
import { P, setup as withAsk, type Setup } from "./helpers/gmail-setup.js";

/**
 * HAR-130. A draft is normal email: the rules and the query apply to its own text and people. A reply or a forward draft has one more
 * check at each read: Warden finds its original email in Gmail, and this agent must be able to read that email now.
 */
const NEW = "new@third.example";
const PARTNER = "email://domain/partner.example";
const COPIED = /fictional numbers|Fictional budget/;
const FORWARD = { forwardMessageId: "msg1", to: [NEW] };
const REPLY = { replyToMessageId: "msg1", to: [NEW] };
const SOURCES: Array<[string, object]> = [["forward", FORWARD], ["reply", REPLY]];
const NOTE = "Some drafts were not checked. Narrow the search.";

/** The agent can read the recipient of the draft and the people of the original message without a question. */
const setup = (o: Parameters<typeof withAsk>[0] = {}) => {
  const s = withAsk({ ...o, draftsAsk: false });
  s.box.drafts.clear();
  s.rule(`email://addr/${NEW}`, "allow", "*");
  s.rule(PARTNER, "allow", "*");
  return s;
};
const save = async (s: Setup, source: object = FORWARD) => {
  const r = await s.gmail.createDraft(s.ctx(), { body: "My words", ...source, ...P });
  expect(r).toMatchObject({ written: true, pending: null });
  return r;
};
const yes = () => new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "allow_once" } }));
type Read = (s: Setup, approver?: FakeApprover) => ReturnType<Setup["app"]["emailMessages"]["read"]>;
const read: Read = (s, a) => s.app.emailMessages.read(s.ctx(a), { chat: NEW, ...P });
const search: Read = (s, a) => s.app.emailMessages.search(s.ctx(a), { query: "numbers", chat: NEW, ...P });
const digest: Read = (s, a) => s.app.emailMessages.digest(s.ctx(a), { window: "7d", ...P });
const around: Read = (s, a) => s.app.emailMessages.read(s.ctx(a), { chat: NEW, around: `email://work/msg/${[...s.box.drafts.values()].at(-1)!.id}`, ...P });
const READS: Array<[string, Read]> = [["read", read], ["read around", around], ["search", search], ["digest", digest]];
const shown = (r: Awaited<ReturnType<Read>>) => r.chats.flatMap((c) => c.messages).filter((m) => m.folder === "drafts");
const hidden = (r: Awaited<ReturnType<Read>>) => { expect(shown(r)).toEqual([]); expect(JSON.stringify(r)).not.toMatch(COPIED); };

describe("a later read of a reply or forward draft", () => {
  it.each(READS)("%s never asks one more question for the held draft: that question is only in hosted Warden (HAR-144)", async (_name, run) => {
    const s = setup();
    s.rule("email:work:*", "allow", "*");
    await save(s);
    s.rule(PARTNER, "ask", "*");
    for (const readIdentity of [undefined, "one", "one"]) {
      const ctx = s.ctx.bind(s);
      hidden(await run({ ...s, ctx: (a) => ({ ...ctx(a), ...(readIdentity ? { readIdentity } : {}) }) } as Setup));
    }
    const [drafts] = [s.app.db.prepare("SELECT operation FROM pending_requests").all() as Array<{ operation: string }>];
    expect(drafts.filter((row) => /"drafts":/.test(row.operation))).toEqual([]);
  });

  it.each(READS)("%s gives the draft while the agent can read the original", async (_name, run) => {
    for (const [, source] of SOURCES) {
      const s = setup();
      s.rule("email:work:*", "allow", "*");
      await save(s, source);
      const r = await run(s);
      expect(r.pending).toBeNull();
      expect(JSON.stringify(shown(r))).toMatch(COPIED);
    }
  });

  it.each(READS)("%s holds the draft back after a new Ask rule for the original, and gives it after the owner approves the read", async (_name, run) => {
    for (const [name, source] of SOURCES) {
      const s = setup();
      s.rule("email:work:*", "allow", "*");
      await save(s, source);
      s.rule(PARTNER, "ask", "*");
      hidden(await run(s));
      // A query for one open person asks for nothing, and leaves out each message with a person who is not open. Now it asks.
      s.rule(`email://addr/${NEW}`, "ask", "*");
      expect(JSON.stringify(shown(await run(s, yes()))), name).toMatch(COPIED);
    }
  });

  it("the default counts too: without a rule for the original, a read of the draft gives nothing", async () => {
    for (const run of [read, search, around]) {
      const s = setup();
      await save(s);
      s.app.rules.remove(s.app.rules.list().find((r) => r.resource === PARTNER)!.id);
      hidden(await run(s));
    }
  });

  it.each(READS)("%s never gives the draft after a new Deny rule for the original, also when the owner approves the read", async (_name, run) => {
    for (const [, source] of SOURCES) for (const target of [PARTNER, "email://addr/sam@partner.example", "label:private"]) {
      const s = setup();
      s.rule("email:work:*", "allow", "*");
      s.rule("label:private", "deny", "*");
      await save(s, source);
      // The rule of a label can start to cover a person without a change of any rule.
      if (target === "label:private") { s.app.rules.remove(s.app.rules.list().find((r) => r.resource === PARTNER)!.id); s.app.labels.add("email://addr/kim@partner.example", "private"); }
      else s.rule(target, "deny", "*");
      hidden(await run(s));
      s.rule(`email://addr/${NEW}`, "ask", "*");
      const approved = await run(s, yes());
      hidden(approved);
      expect(s.audits().at(-1)!.items.some((i) => i.decision === "deny"), target).toBe(true);
    }
  });

  it("a rule for one kind of read counts for that kind only", async () => {
    const s = setup();
    await save(s);
    s.rule(PARTNER, "ask", "search");
    hidden(await search(s));
    expect(JSON.stringify(shown(await read(s)))).toMatch(COPIED);
  });

  it("a rule that comes while the call reads the text counts", async () => {
    for (const decision of ["ask", "deny"] as const) {
      const s = setup();
      const { message_id } = await save(s);
      let reads = 0;
      s.box.before = (call) => { if (call.path === `/messages/${message_id}` && ++reads === 1) s.rule(PARTNER, decision, "*"); };
      hidden(await read(s));
      expect(reads).toBe(1);
    }
  });

  it("the name of a person finds nobody through a draft that is held back", async () => {
    const s = setup();
    s.rule("email:work:*", "allow", "*");
    await save(s);
    s.rule(PARTNER, "deny", "*");
    const r = await s.app.emailMessages.read(s.ctx(), { chat: "third", ...P });
    expect(r.candidates ?? []).toEqual([]);
    hidden(r);
  });

  it("a sent forward has its own rules, and its original does not count", async () => {
    const s = setup();
    s.box.messages.set("deep", mail("deep", { From: "lee@deep.example", To: "alex@salvor.example", Subject: "Deep", "Message-ID": "<deep@deep.example>" }, "Deep words"));
    const sent = await s.approve(await s.gmail.sendMessage(s.ctx(), { forwardMessageId: "deep", to: ["kim@partner.example"], body: "x", ...P }));
    await save(s, { forwardMessageId: sent.message_id!, to: [NEW] });
    expect(JSON.stringify(shown(await read(s)))).toContain("Deep words");
    s.rule(PARTNER, "ask", "*");
    expect(JSON.stringify(shown(await read(s)))).not.toContain("Deep words");
  });

  it("other mail keeps its rules: a draft of the owner, a new email draft and a sent forward", async () => {
    const s = setup();
    s.box.drafts.set("own", mail("own1", { From: "alex@salvor.example", To: NEW, Subject: "Own" }, "Own words", { threadId: "thr-own", labelIds: ["DRAFT"] }));
    await save(s, { to: [NEW], subject: "Fresh" });
    await s.approve(await s.gmail.sendMessage(s.ctx(), { ...FORWARD, body: "Sent words", ...P }));
    s.rule(PARTNER, "ask", "*");
    const r = await read(s);
    expect(shown(r).map((m) => m.subject).sort()).toEqual(["Fresh", "Own"]);
    // The owner approved the send with the whole text, so it stays as before.
    expect(JSON.stringify(r)).toContain("Sent words");
  });
});

const DAY = 86_400_000;
const NOW = Date.parse("2026-10-15T12:00:00Z");
type Headers = Record<string, string>;
/** A draft as the owner makes it in Gmail. Its text comes from the original email. */
const draft = (s: Setup, id: string, headers: Headers = {}, over: Partial<ReturnType<typeof mail>> = {}) =>
  s.box.drafts.set(id, mail(`m-${id}`, { From: "alex@salvor.example", To: NEW, Subject: `Draft ${id}`, "Message-ID": `<${id}@drafts.example>`, ...headers }, "Copied words", { threadId: `t-${id}`, labelIds: ["DRAFT"], internalDate: String(NOW), ...over }));
/** A received email. */
const email = (s: Setup, id: string, from: string, headers: Headers = {}, over: Partial<ReturnType<typeof mail>> = {}) =>
  s.box.messages.set(id, mail(id, { From: from, To: "alex@salvor.example", Subject: `Email ${id}`, "Message-ID": `<${id}@bank.example>`, ...headers }, "Bank words", { internalDate: String(NOW - DAY), ...over }));
/** The headers of an edited draft: Gmail gives it another message ID, in the same thread. */
const edited = (s: Setup, draftId: string, keepsHeaders: boolean) => {
  const old = s.box.drafts.get(draftId)!;
  const headers = old.payload.headers.filter((h) => keepsHeaders || !["in-reply-to", "references"].includes(h.name.toLowerCase()));
  s.box.drafts.set(draftId, { ...old, id: `edited-${draftId}`, payload: { ...old.payload, headers } });
};
const subjects = (r: Awaited<ReturnType<Read>>) => r.chats.flatMap((c) => c.messages).map((m) => m.subject).sort();
const BANK = "teller@bank.example";
const bank = (s: Setup, decision: "allow" | "ask" | "deny") => s.rule("email://domain/bank.example", decision, "*");
/** Each failed answer of Gmail for the paths that fit. */
const failing = (s: Setup, path: RegExp, answer: () => Response) => { let hits = 0; s.box.before = (call) => { if (call.method === "GET" && path.test(call.path)) { hits++; s.box.nextRead = [answer()]; } }; return () => hits; };
const limited = (reason: string) => Response.json({ error: { code: 403, errors: [{ reason }] } }, { status: 403 });
/** The units of the reads for the check of the drafts: everything except the search and the reads of whole threads and texts. */
const lookups = (s: Setup) => s.box.calls.filter((c) => c.method === "GET" && c.path === "/messages").length;
const asked = (s: Setup) => s.rule(`email://addr/${NEW}`, "ask", "*");

describe("the link to the original email", () => {
  it("a new forward draft has the Message-ID of the original in References, and no In-Reply-To", async () => {
    const s = setup();
    await save(s);
    const { headers } = parseRaw((s.box.writes[0]!.body as { message: { raw: string } }).message.raw);
    expect(headers.References).toBe("<orig-1@partner.example>");
    expect(headers).not.toHaveProperty("In-Reply-To");
  });

  it.each(SOURCES)("an edit in Gmail that keeps the headers keeps the check: %s", async (_name, source) => {
    for (const decision of ["ask", "deny"] as const) {
      const s = setup();
      const { draft_id } = await save(s, source);
      edited(s, draft_id!, true);
      expect(JSON.stringify(shown(await read(s)))).toMatch(COPIED);
      s.rule(PARTNER, decision, "*");
      hidden(await read(s));
    }
  });

  it("an edit that removes the headers: the thread still names the original of a reply, and a lone forward is normal email", async () => {
    const reply = setup();
    edited(reply, (await save(reply, REPLY)).draft_id!, false);
    reply.rule(PARTNER, "ask", "*");
    hidden(await read(reply));
    const forward = setup();
    edited(forward, (await save(forward)).draft_id!, false);
    forward.rule(PARTNER, "deny", "*");
    expect(JSON.stringify(shown(await read(forward)))).toMatch(COPIED);
  });

  it("a forward that Gmail puts in the thread of the original keeps the check without headers", async () => {
    const s = setup();
    const { draft_id } = await save(s);
    s.box.drafts.get(draft_id!)!.threadId = "thr1";
    edited(s, draft_id!, false);
    s.rule(PARTNER, "ask", "*");
    hidden(await read(s));
  });

  it("an update through Warden keeps the link", async () => {
    for (const [, source] of SOURCES) {
      const s = setup();
      const { draft_id } = await save(s, source);
      const r = await s.gmail.updateDraft(s.ctx(), { draftId: draft_id!, to: [NEW], subject: source === FORWARD ? "Fwd: Fictional budget" : "Re: Fictional budget", body: "New words", ...P });
      expect(await s.approve(r)).toMatchObject({ written: true });
      s.rule(PARTNER, "ask", "*");
      hidden(await read(s));
    }
  });

  it("a draft that the owner wrote has the same check, and a draft without an original has none", async () => {
    const s = setup();
    email(s, "b1", BANK);
    draft(s, "reply", { "In-Reply-To": "<b1@bank.example>" });
    draft(s, "plain");
    expect(subjects(await read(s))).toEqual(["Draft plain"]);
    bank(s, "allow");
    expect(subjects(await read(s))).toEqual(["Draft plain", "Draft reply"]);
  });

  it("an old forward draft without a link has only its own people", async () => {
    const s = setup();
    draft(s, "old", { Subject: "Fwd: Fictional budget" });
    s.rule(PARTNER, "deny", "*");
    expect(subjects(await read(s))).toEqual(["Fwd: Fictional budget"]);
  });

  it("the original in Trash or Spam counts", async () => {
    for (const label of ["TRASH", "SPAM"]) {
      const s = setup();
      email(s, "b1", BANK, {}, { labelIds: [label] });
      bank(s, "deny");
      draft(s, "fwd", { References: "<b1@bank.example>" });
      expect(subjects(await read(s))).toEqual([]);
      asked(s);
      expect(subjects(await read(s, yes()))).toEqual([]);
    }
  });

  it.each([["References", { References: "<gone@bank.example>" }], ["In-Reply-To", { "In-Reply-To": "<gone@bank.example>" }], ["a header without a valid ID", { "In-Reply-To": "Your mail of Monday" }]] as Array<[string, Headers]>)("an original that is gone (%s): no read gives the draft, also after an approval", async (_name, headers) => {
    const s = setup();
    draft(s, "fwd", headers);
    // Another draft in the thread is no original.
    draft(s, "other", { To: "kim@partner.example" }, { threadId: "t-fwd" });
    expect(await read(s)).toMatchObject({ status: "ok", chats: [], message: NOTE });
    asked(s);
    expect(await read(s, yes())).toMatchObject({ status: "ok", chats: [], message: NOTE, pending: null });
  });

  const BLANK: Array<[string, Headers]> = ["In-Reply-To", "References"].flatMap((name) => [["an empty", ""], ["a blank", " \t "]].map(([kind, value]): [string, Headers] => [`${kind} ${name}`, { [name!]: value! }]));
  it.each(BLANK)("%s is a link that Warden cannot read: the thread gives the original, and without one the draft stays back", async (_name, headers) => {
    const alone = setup();
    draft(alone, "fwd", headers);
    expect(await read(alone)).toMatchObject({ status: "ok", chats: [], message: NOTE });
    asked(alone);
    expect(await read(alone, yes())).toMatchObject({ status: "ok", chats: [], message: NOTE, pending: null });
    const s = setup();
    email(s, "b1", BANK, {}, { threadId: "t-b" });
    draft(s, "reply", headers, { threadId: "t-b" });
    expect(subjects(await read(s))).toEqual([]);
    bank(s, "allow");
    expect(await read(s)).toMatchObject({ message: null, chats: [{ messages: [{ subject: "Draft reply" }] }] });
  });

  it("a blank header next to a valid ID can name one more original", async () => {
    const s = setup();
    email(s, "b1", BANK);
    bank(s, "allow");
    draft(s, "fwd", { "In-Reply-To": " ", References: "<b1@bank.example>" });
    expect(subjects(await read(s))).toEqual([]);
    asked(s);
    expect(subjects(await read(s, yes()))).toEqual(["Draft fwd"]);
  });

  it("an ID that no email has: the other emails of the thread count, and nothing stays unknown", async () => {
    for (const headers of [{ References: "<gone@bank.example>" }, { "In-Reply-To": "<gone@bank.example>", References: "<gone@bank.example>" }] as Headers[]) {
      const s = setup();
      email(s, "b1", BANK, {}, { threadId: "t-b" });
      draft(s, "reply", headers, { threadId: "t-b" });
      bank(s, "allow");
      const r = await read(s);
      expect(subjects(r)).toEqual(["Draft reply"]);
      expect(r).toMatchObject({ message: null, pending: null });
      bank(s, "ask");
      expect(subjects(await read(s))).toEqual([]);
      asked(s);
      expect(subjects(await read(s, yes()))).toEqual(["Draft reply"]);
      bank(s, "deny");
      expect(subjects(await read(s, yes()))).toEqual([]);
    }
  });

  it("two IDs, and no email has one of them: the email of the other ID does not explain it", async () => {
    const start = () => {
      const s = setup();
      email(s, "b1", BANK, {}, { threadId: "t-b" });
      draft(s, "reply", { "In-Reply-To": "<b1@bank.example>", References: "<gone@bank.example>" }, { threadId: "t-b" });
      bank(s, "allow");
      return s;
    };
    const s = start();
    expect(subjects(await read(s))).toEqual([]);
    asked(s);
    expect(subjects(await read(s, yes()))).toEqual(["Draft reply"]);
    // One more email in the thread can be the missing one, so its rules count.
    const more = start();
    email(more, "p1", "kim@partner.example", {}, { threadId: "t-b" });
    expect(subjects(await read(more))).toEqual(["Draft reply"]);
    more.rule(PARTNER, "ask", "*");
    expect(subjects(await read(more))).toEqual([]);
  });

  it("an original that names nobody: a direct read gives nothing, and an approved read only when no Deny can apply", async () => {
    const start = () => { const s = setup(); email(s, "b1", "", { To: "" }); draft(s, "fwd", { References: "<b1@bank.example>" }); return s; };
    const s = start();
    expect(await read(s)).toMatchObject({ status: "ok", chats: [] });
    asked(s);
    expect(subjects(await read(s, yes()))).toEqual(["Draft fwd"]);
    for (const [scope, op, who] of [["email://addr/else@fourth.example", "*", "*"], ["email://domain/fourth.example", "read", "claude-code"], ["label:private", "*", "*"], ["email:*", "read", "*"], ["email:work:*", "read", "*"]] as const) {
      const denied = start();
      asked(denied);
      denied.rule(scope, "deny", op, who);
      expect(subjects(await read(denied, yes())), scope).toEqual([]);
    }
    // A Deny for another kind of read, another agent or another account cannot apply.
    const other = start();
    asked(other);
    other.rule("email://addr/else@fourth.example", "deny", "search");
    other.rule("email://addr/else@fourth.example", "deny", "*", "other-bot");
    other.rule("email:home:*", "deny", "*");
    expect(subjects(await read(other, yes()))).toEqual(["Draft fwd"]);
  });
});

describe("email without labels (B2)", () => {
  /** The owner archived the email of the bank, and Gmail gives it without labels. The reply draft in its thread has no reply headers. */
  const archived = (labelIds: string[] | undefined = undefined) => {
    const s = setup();
    email(s, "b1", BANK, {}, { threadId: "t-b", labelIds: labelIds as string[] });
    draft(s, "reply", {}, { threadId: "t-b" });
    return s;
  };
  const LISTS: Array<[string, (s: Setup) => void]> = [
    ["a complete list of drafts", () => {}],
    ["a failed list", (s) => { failing(s, /^\/drafts$/, () => Response.json({}, { status: 500 })); }],
    ["a refused list", (s) => { failing(s, /^\/drafts$/, () => limited("insufficientPermissions")); }],
    // The first lookups use the whole budget, so no list fits.
    ["a list over the budget", (s) => { for (let i = 0; i < 21; i++) { email(s, `x${i}`, "x@open.example", { "Message-ID": `<x${i}@open.example>` }); draft(s, `n${i}`, { References: `<x${i}@open.example>` }, { internalDate: String(NOW + 1000 + i) }); } s.rule("email://domain/open.example", "allow", "*"); }],
  ];
  it.each(LISTS)("%s: an archived original still counts as the original", async (_name, prepare) => {
    for (const labels of [undefined, []]) for (const decision of ["ask", "deny"] as const) {
      const s = archived(labels);
      prepare(s);
      bank(s, decision);
      expect(subjects(await read(s))).not.toContain("Draft reply");
      if (decision === "ask") continue;
      asked(s);
      expect(subjects(await read(s, yes()))).not.toContain("Draft reply");
    }
    const open = archived();
    prepare(open);
    bank(open, "allow");
    expect(subjects(await read(open))).toContain("Draft reply");
  });

  it("the archived email itself stays visible, with its own rules", async () => {
    const s = archived();
    bank(s, "allow");
    const r = await s.app.emailMessages.read(s.ctx(), { chat: BANK, ...P });
    expect(subjects(r)).toEqual(["Email b1"]);
  });

  it("a draft without its label is a draft when the list has its exact ID", async () => {
    const s = setup();
    email(s, "b1", BANK);
    draft(s, "fwd", { From: "alias@unknown.example", References: "<b1@bank.example>" }, { labelIds: undefined as unknown as string[] });
    s.rule("email://domain/unknown.example", "allow", "*");
    expect(subjects(await read(s))).toEqual([]);
    bank(s, "allow");
    expect(subjects(await read(s))).toEqual(["Draft fwd"]);
  });

  it("without the exact ID, the owner as the sender, or a listed draft in the thread, makes it a possible draft", async () => {
    const s = setup();
    email(s, "b1", BANK);
    draft(s, "own", { References: "<b1@bank.example>" }, { labelIds: undefined as unknown as string[] });
    s.box.unlisted.add("own");
    expect(subjects(await read(s))).toEqual([]);
    // The edit gave the listed draft another message ID after the search.
    const race = setup();
    email(race, "b1", BANK);
    race.rule("email://domain/unknown.example", "allow", "*");
    race.box.messages.set("before", mail("before", { From: "alias@unknown.example", To: NEW, Subject: "Before the edit", References: "<b1@bank.example>" }, "Copied words", { threadId: "t-race", labelIds: undefined }));
    race.box.before = (call) => { if (call.path === "/drafts") draft(race, "race", { References: "<b1@bank.example>" }, { threadId: "t-race" }); };
    expect(subjects(await read(race))).toEqual([]);
  });

  it("an ordinary archived email has no draft check, and all of them need one list only", async () => {
    const s = setup();
    for (let i = 0; i < 5; i++) email(s, `a${i}`, NEW, { References: "<unknown@list.example>" }, { labelIds: undefined });
    expect(subjects(await read(s))).toHaveLength(5);
    expect(s.box.calls.filter((c) => c.path === "/drafts")).toHaveLength(1);
    expect(lookups(s)).toBe(0);
  });
});

describe("the evidence of the thread (M1)", () => {
  it("an original with people that Warden cannot read is unknown, not absent", async () => {
    for (const headers of [{ Cc: "broken <" }, { From: "", To: "" }] as Headers[]) {
      const s = setup();
      email(s, "b1", BANK, headers, { threadId: "t-b" });
      draft(s, "reply", {}, { threadId: "t-b" });
      expect(subjects(await read(s))).toEqual([]);
      asked(s);
      expect(subjects(await read(s, yes()))).toEqual(["Draft reply"]);
      bank(s, "deny");
      expect(subjects(await read(s, yes()))).toEqual([]);
    }
  });

  it("an address in an unusual form is still a person of the original", async () => {
    const s = setup();
    email(s, "b1", '"the teller"@bank.example', {}, { threadId: "t-b" });
    draft(s, "reply", {}, { threadId: "t-b" });
    expect(subjects(await read(s))).toEqual([]);
    bank(s, "allow");
    expect(subjects(await read(s))).toEqual(["Draft reply"]);
  });

  /** The draft names an email in another thread that is a draft too, so Warden must read that thread. */
  const chained = () => { const s = setup(); asked(s); draft(s, "first", { To: "kim@partner.example" }); draft(s, "second", { References: "<first@drafts.example>" }); return s; };
  it.each([["a thread that Gmail does not return", () => Response.json({}, { status: 404 })], ["a thread without messages", () => Response.json({ id: "t-first" })],
    ["a thread without the draft", () => Response.json({ id: "t-first", messages: [{ id: "z", threadId: "t-first", labelIds: ["DRAFT"], payload: { headers: [] } }] })]])("%s is a failed read, never proof of no original", async (_name, answer) => {
    const s = chained();
    let first = true;
    s.box.before = (call) => { if (call.path === "/threads/t-first") { if (first) first = false; else s.box.nextRead = [answer()]; } };
    const failed = await read(s, yes());
    expect(failed).toMatchObject({ status: "not_available", chats: [], pending: { request_id: expect.any(String) } });
    s.box.before = undefined;
    expect(subjects((await s.check(failed.pending!.request_id)) as typeof failed)).toEqual(["Draft second"]);
  });
});

describe("an answer of Gmail without headers (m2)", () => {
  type Payload = { payload?: { headers?: unknown[] } };
  const EMPTY: Array<[string, (m: Payload) => void]> = [["no payload", (m) => { delete m.payload; }], ["no headers", (m) => { m.payload = {}; }], ["an empty list of headers", (m) => { m.payload = { headers: [] }; }]];
  /** Gmail leaves the headers of these messages out of each metadata answer. The answer with the text stays whole. */
  const strip = (s: Setup, ids: string[], cut: (m: Payload) => void) => { s.box.metadata = (m) => { if (ids.includes(m.id)) cut(m); }; };
  const find = (s: Setup, a?: FakeApprover) => s.app.emailMessages.search(s.ctx(a), { query: "words", ...P });

  it.each(EMPTY)("%s: the draft stays back, because it can have a link that Warden does not see", async (_name, cut) => {
    for (const labelIds of [["DRAFT"], undefined as unknown as string[]]) for (const approve of [false, true]) {
      const s = setup();
      s.box.messages.clear();
      email(s, "b1", BANK);
      draft(s, "fwd", { References: "<b1@bank.example>" }, { labelIds });
      s.rule("email:work:*", approve ? "ask" : "allow", "*");
      strip(s, ["m-fwd"], cut);
      const r = await find(s, approve ? yes() : undefined);
      expect(r.message).toBe(NOTE);
      expect(JSON.stringify(r)).not.toContain("Copied words");
      expect(JSON.stringify(r)).toContain("Bank words");
    }
  });

  it("a search result without headers can be one more original, so the draft stays back", async () => {
    const s = setup();
    email(s, "b1", BANK);
    email(s, "twin", "twin@twin.example", { "Message-ID": "<b1@bank.example>" });
    draft(s, "fwd", { References: "<b1@bank.example>" });
    bank(s, "allow");
    strip(s, ["twin"], EMPTY[0]![1]);
    asked(s);
    expect(await read(s, yes())).toMatchObject({ chats: [], message: NOTE });
  });
});

describe("which email is the original (m4)", () => {
  const parents = (headers: Headers, over: Partial<ReturnType<typeof mail>> = {}) => {
    const s = setup();
    for (const id of ["a", "b", "c", "d"]) email(s, id, `${id}@${id}.example`, { "Message-ID": `<${id}@id.example>` });
    draft(s, "x", headers, over);
    return s;
  };
  const allow = (s: Setup, ids: string) => { for (const id of ids) s.rule(`email://domain/${id}.example`, "allow", "*"); };
  const NAMED: Array<[string, Headers, string]> = [
    ["one In-Reply-To", { "In-Reply-To": "<a@id.example>" }, "a"],
    ["In-Reply-To and the same last reference", { "In-Reply-To": "<a@id.example>", References: "<b@id.example> <a@id.example>" }, "a"],
    ["In-Reply-To and another last reference", { "In-Reply-To": "<a@id.example>", References: "<c@id.example> <b@id.example>" }, "ab"],
    ["several In-Reply-To and another last reference", { "In-Reply-To": "<a@id.example> <b@id.example>", References: "<d@id.example> <c@id.example>" }, "abc"],
    ["only References", { References: "<a@id.example> <b@id.example>" }, "b"],
  ];
  it.each(NAMED)("%s: each named email must pass", async (_name, headers, ids) => {
    const s = parents(headers);
    allow(s, ids);
    expect(subjects(await read(s))).toContain("Draft x");
    for (const id of ids) {
      const held = parents(headers);
      allow(held, ids.replace(id, ""));
      expect(subjects(await read(held)), id).not.toContain("Draft x");
    }
  });

  it("a valid reference to another thread counts next to a header that Warden cannot read", async () => {
    const headers = { "In-Reply-To": "not an id", References: "<a@id.example>" };
    const s = parents(headers, { threadId: "t-b" });
    allow(s, "b");
    expect(subjects(await read(s))).not.toContain("Draft x");
    allow(s, "a");
    expect(subjects(await read(s))).toContain("Draft x");
    // The other emails of the thread count too, because the broken header can name one of them.
    const other = parents(headers, { threadId: "t-b" });
    allow(other, "a");
    expect(subjects(await read(other))).not.toContain("Draft x");
    // Alone in its thread, the broken header can name an email that Warden does not know.
    const alone = parents(headers);
    allow(alone, "a");
    expect(subjects(await read(alone))).not.toContain("Draft x");
    asked(alone);
    expect(subjects(await read(alone, yes()))).toContain("Draft x");
  });

  it("a valid ID inside a broken header counts", async () => {
    const s = parents({ "In-Reply-To": "Your mail of Monday <a@id.example>" }, { threadId: "t-b" });
    allow(s, "b");
    expect(subjects(await read(s))).not.toContain("Draft x");
    allow(s, "a");
    expect(subjects(await read(s))).toContain("Draft x");
  });

  it("a reference to the draft itself names no original, so the emails of the thread count, and without one the draft stays back", async () => {
    const s = parents({ References: "<x@drafts.example>" }, { threadId: "t-a" });
    allow(s, "a");
    expect(subjects(await read(s))).toContain("Draft x");
    const alone = parents({ References: "<x@drafts.example>" });
    asked(alone);
    expect(subjects(await read(alone, yes()))).not.toContain("Draft x");
  });

  it("an ID in a comment of a header is not an original, also in a header that is not valid", async () => {
    for (const references of ["<a@id.example> (<b@id.example>)", "<a@id.example> (see (<c@id.example>) <b@id.example>)", "Mail <a@id.example> (<b@id.example>)", "Mail <a@id.example> (<b@id.example>"]) {
      const s = parents({ References: references }, { threadId: "t-d" });
      allow(s, "bcd");
      s.rule("email://domain/a.example", "deny", "*");
      expect(subjects(await read(s)), references).not.toContain("Draft x");
      const open = parents({ References: references }, { threadId: "t-d" });
      allow(open, "ad");
      expect(subjects(await read(open)), references).toContain("Draft x");
    }
  });

  it("an ID in a comment of a Message-ID does not make the email the original", async () => {
    // In the thread, and as the only result of the search of the account.
    for (const threadId of ["t-b", "t-x"]) {
      const s = parents({ References: "<a@id.example>" }, { threadId });
      s.box.messages.delete("a");
      s.box.messages.get("b")!.payload.headers.find((h) => h.name === "Message-ID")!.value = "<b@id.example> (<a@id.example>)";
      allow(s, "b");
      asked(s);
      const r = await read(s, yes());
      expect(subjects(r)).not.toContain("Draft x");
      expect(r.message).toBe(NOTE);
      expect(lookups(s)).toBe(1);
    }
  });

  it("outside the thread, each email of the account with the same ID must pass, and more than five stay unresolved", async () => {
    const s = parents({ References: "<a@id.example>" });
    email(s, "twin", "twin@twin.example", { "Message-ID": "<a@id.example>" }, { labelIds: ["SPAM"] });
    allow(s, "a");
    expect(subjects(await read(s))).not.toContain("Draft x");
    s.rule("email://domain/twin.example", "allow", "*");
    expect(subjects(await read(s))).toContain("Draft x");
    for (let i = 0; i < 4; i++) email(s, `twin${i}`, "twin@twin.example", { "Message-ID": "<a@id.example>" });
    expect(await read(s)).toMatchObject({ status: "ok", message: NOTE });
    asked(s);
    const r = await read(s, yes());
    expect(subjects(r)).not.toContain("Draft x");
    expect(r.message).toBe(NOTE);
  });

  it("in the thread, each email with the ID must pass, without a search of the account", async () => {
    const s = parents({ "In-Reply-To": "<a@id.example>" }, { threadId: "t-a" });
    email(s, "twin", "twin@twin.example", { "Message-ID": "<a@id.example>" }, { threadId: "t-a" });
    allow(s, "a");
    expect(subjects(await read(s))).not.toContain("Draft x");
    s.rule("email://domain/twin.example", "allow", "*");
    expect(subjects(await read(s))).toContain("Draft x");
    expect(lookups(s)).toBe(0);
    // The limit of the search counts here too: five emails can be the original, and six are not clear.
    for (let i = 0; i < 3; i++) email(s, `twin${i}`, "twin@twin.example", { "Message-ID": "<a@id.example>" }, { threadId: "t-a" });
    expect(subjects(await read(s))).toContain("Draft x");
    email(s, "twin3", "twin@twin.example", { "Message-ID": "<a@id.example>" }, { threadId: "t-a" });
    expect(subjects(await read(s))).not.toContain("Draft x");
    asked(s);
    const r = await read(s, yes());
    expect(subjects(r)).not.toContain("Draft x");
    expect(r.message).toBe(NOTE);
    expect(lookups(s)).toBe(0);
  });

  it("a match in the thread is enough: an email with the same ID in another thread does not count", async () => {
    const s = parents({ "In-Reply-To": "<a@id.example>" }, { threadId: "t-a" });
    email(s, "twin", "twin@twin.example", { "Message-ID": "<a@id.example>" });
    allow(s, "a");
    expect(subjects(await read(s))).toContain("Draft x");
    expect(lookups(s)).toBe(0);
  });

  it("a search result with another Message-ID proves nothing", async () => {
    const s = parents({ References: "<a@id.example>" });
    asked(s);
    failing(s, /^\/messages$/, () => Response.json({ messages: [{ id: "b", threadId: "t-b" }] }));
    const r = await read(s, yes());
    expect(subjects(r)).not.toContain("Draft x");
    expect(r.message).toBe(NOTE);
  });

  it("the original of an original draft counts too", async () => {
    const s = parents({ References: "<first@drafts.example>" });
    draft(s, "first", { To: "kim@partner.example", References: "<a@id.example>" });
    expect(subjects(await read(s))).not.toContain("Draft x");
    allow(s, "a");
    expect(subjects(await read(s))).toContain("Draft x");
    s.rule(PARTNER, "ask", "*");
    expect(subjects(await read(s))).not.toContain("Draft x");
  });

  it("drafts that name each other in a circle: the check ends, all people count, and the original stays unknown", async () => {
    const s = setup();
    draft(s, "one", { References: "<two@drafts.example>" });
    draft(s, "two", { To: "kim@partner.example", References: "<one@drafts.example>" });
    expect(subjects(await read(s))).toEqual([]);
    asked(s);
    expect(subjects(await read(s, yes()))).toEqual(["Draft one"]);
    s.rule(PARTNER, "deny", "*");
    expect(subjects(await read(s, yes()))).toEqual([]);
  });
});

describe("Gmail refuses or limits a lookup (m5)", () => {
  const start = () => { const s = setup(); email(s, "b1", BANK); bank(s, "allow"); draft(s, "fwd", { References: "<b1@bank.example>" }); s.box.messages.set("plain", mail("plain", { From: NEW, To: "alex@salvor.example", Subject: "Plain" }, "x")); return s; };
  it.each(["rateLimitExceeded", "userRateLimitExceeded"])("a 403 with %s keeps the approval for a retry", async (reason) => {
    for (const path of [/^\/messages$/, /^\/messages\/b1$/]) {
      const s = start();
      asked(s);
      failing(s, path, () => limited(reason));
      const failed = await read(s, yes());
      expect(failed).toMatchObject({ status: "not_available", chats: [], pending: { request_id: expect.any(String) } });
      s.box.before = undefined;
      expect(subjects((await s.check(failed.pending!.request_id)) as typeof failed)).toEqual(["Draft fwd", "Plain"]);
    }
  });

  it.each([["a permanent 403", () => limited("forbidden")], ["a 403 without a reason", () => Response.json({}, { status: 403 })], ["a 400", () => Response.json({}, { status: 400 })]])("%s holds only the draft back, and the account stays usable", async (_name, answer) => {
    for (const approve of [false, true]) {
      const s = start();
      if (approve) asked(s);
      failing(s, /^\/messages$/, answer);
      const r = await read(s, approve ? yes() : undefined);
      expect(r).toMatchObject({ status: "ok", message: NOTE, pending: null });
      expect(subjects(r)).toEqual(["Plain"]);
      expect(s.app.emailAccounts.get("work")!.status).toBe("ok");
    }
  });

  it("a temporary limit in a direct read gives the other email", async () => {
    const s = start();
    failing(s, /^\/messages$/, () => limited("rateLimitExceeded"));
    const r = await read(s);
    expect(subjects(r)).toEqual(["Plain"]);
    expect(r).toMatchObject({ status: "ok", message: NOTE });
  });
});

describe("the Bcc of a draft", () => {
  const hiddenPerson = "quiet@hidden.example";
  it("a denied or unknown person in Bcc holds the draft back, and the answer never shows Bcc", async () => {
    const s = setup();
    draft(s, "b", { Bcc: `Quiet Person <${hiddenPerson}>` });
    expect(subjects(await read(s))).toEqual([]);
    s.rule(`email://addr/${hiddenPerson}`, "allow", "*");
    const r = await read(s);
    expect(subjects(r)).toEqual(["Draft b"]);
    expect(JSON.stringify(r)).not.toMatch(/quiet|bcc/i);
    asked(s);
    s.rule(`email://addr/${hiddenPerson}`, "deny", "*");
    const denied = await read(s, yes());
    expect(subjects(denied)).toEqual([]);
    expect(denied.message).toBeNull();
  });

  it("a filter on an address or a domain finds a draft with only Bcc, under the owner", async () => {
    const s = setup();
    draft(s, "b", { To: "", Bcc: hiddenPerson });
    s.rule("email://domain/hidden.example", "allow", "*");
    for (const chat of [hiddenPerson, "@hidden.example"]) {
      const r = await s.app.emailMessages.read(s.ctx(), { chat, ...P });
      expect(subjects(r)).toEqual(["Draft b"]);
      expect(r.chats[0]).toMatchObject({ chat: "email://addr/alex@salvor.example", name: "me" });
    }
  });

  it("a name that only Bcc has finds the person", async () => {
    const s = setup();
    draft(s, "b", { To: "", Bcc: `Quiet Person <${hiddenPerson}>` });
    s.rule("email:work:*", "allow", "*");
    expect(subjects(await s.app.emailMessages.read(s.ctx(), { chat: "Quiet Person", ...P }))).toEqual(["Draft b"]);
    s.rule(`email://addr/${hiddenPerson}`, "deny", "*");
    const r = await s.app.emailMessages.read(s.ctx(), { chat: "Quiet Person", ...P });
    expect(r).toMatchObject({ chats: [] });
    expect(r.candidates).toBeUndefined();
  });

  it("a Bcc that Warden cannot read holds the draft back, also after an approval. An absent Bcc does not", async () => {
    const s = setup();
    draft(s, "bad", { Bcc: "broken <" });
    draft(s, "none");
    draft(s, "empty", { Bcc: "" });
    expect(await read(s)).toMatchObject({ message: NOTE });
    expect(subjects(await read(s))).toEqual(["Draft empty", "Draft none"]);
    asked(s);
    expect(subjects(await read(s, yes()))).toEqual(["Draft empty", "Draft none"]);
  });

  it("the Bcc of a sent email does not count", async () => {
    const s = setup();
    s.box.messages.set("sent", mail("sent", { From: "alex@salvor.example", To: NEW, Bcc: hiddenPerson, Subject: "Sent" }, "x", { labelIds: ["SENT"] }));
    s.rule(`email://addr/${hiddenPerson}`, "deny", "*");
    expect(subjects(await read(s))).toEqual(["Sent"]);
  });

  const LABELS: Array<[string, string[] | undefined]> = [["with INBOX", ["INBOX"]], ["with no labels", []], ["without the field for labels", undefined]];
  it.each(LABELS)("the Bcc of an ordinary email never counts: %s", async (_name, labelIds) => {
    const s = setup();
    email(s, "b1", BANK, { Bcc: `Quiet Person <${hiddenPerson}>` }, { labelIds: labelIds as string[] });
    s.rule("email:work:*", "allow", "*");
    for (const chat of [hiddenPerson, "@hidden.example", "Quiet Person"]) {
      const r = await s.app.emailMessages.read(s.ctx(), { chat, ...P });
      expect(subjects(r), chat).toEqual([]);
      expect(r.candidates, chat).toBeUndefined();
    }
    s.rule(`email://addr/${hiddenPerson}`, "deny", "*");
    for (const approve of [false, true]) {
      if (approve) bank(s, "ask");
      const r = await s.app.emailMessages.read(s.ctx(approve ? yes() : undefined), { chat: BANK, ...P });
      expect(subjects(r)).toEqual(["Email b1"]);
      expect(JSON.stringify(r)).not.toMatch(/quiet|bcc/i);
    }
    s.box.messages.get("b1")!.payload.headers.find((h) => h.name === "Bcc")!.value = "broken <";
    bank(s, "allow");
    expect(subjects(await s.app.emailMessages.read(s.ctx(), { chat: BANK, ...P }))).toEqual(["Email b1"]);
  });

  it.each(LABELS)("the Bcc of an ordinary original never counts: %s", async (_name, labelIds) => {
    for (const value of [hiddenPerson, "broken <"]) for (const threadId of ["t-b", "t-reply"]) {
      const s = setup();
      email(s, "b1", BANK, { Bcc: value }, { labelIds: labelIds as string[], threadId });
      bank(s, "allow");
      s.rule(`email://addr/${hiddenPerson}`, "deny", "*");
      draft(s, "reply", { "In-Reply-To": "<b1@bank.example>" });
      expect(subjects(await read(s))).toEqual(["Draft reply"]);
    }
  });

  it("the Bcc counts for a draft without labels, also when the list does not have it", async () => {
    for (const listed of [true, false]) {
      const s = setup();
      draft(s, "b", { Bcc: hiddenPerson }, { labelIds: undefined as unknown as string[] });
      if (!listed) s.box.unlisted.add("b");
      s.rule("email:work:*", "allow", "*");
      expect(subjects(await s.app.emailMessages.read(s.ctx(), { chat: hiddenPerson, ...P }))).toEqual(["Draft b"]);
      s.rule(`email://addr/${hiddenPerson}`, "deny", "*");
      expect(subjects(await read(s))).toEqual([]);
      asked(s);
      expect(subjects(await read(s, yes()))).toEqual([]);
    }
  });

  it.each([["on the list of drafts", true], ["absent from the list", false]] as const)(
    "a draft without labels with its only allowed recipient in Bcc arrives, also under the default account rule (%s)", async (_name, listed) => {
      for (const [resource, chat] of [[`email://addr/${hiddenPerson}`, hiddenPerson], ["email://domain/hidden.example", "@hidden.example"]] as const) {
        const s = setup();
        draft(s, "b", { To: "", Bcc: hiddenPerson }, { labelIds: undefined as unknown as string[] });
        if (!listed) s.box.unlisted.add("b");
        s.rule(resource, "allow", "*");
        expect(subjects(await s.app.emailMessages.read(s.ctx(), { chat, ...P }))).toEqual(["Draft b"]);
        s.rule(resource, "deny", "*");
        expect(subjects(await s.app.emailMessages.read(s.ctx(yes()), { chat, ...P }))).toEqual([]);
      }
    });

  it("the Bcc of an original that is a draft counts, with and without labels", async () => {
    for (const labelIds of [["DRAFT"], undefined as unknown as string[]]) {
      const s = setup();
      s.rule("email:work:*", "allow", "*");
      draft(s, "first", { To: "kim@partner.example", Bcc: hiddenPerson }, { labelIds });
      draft(s, "second", { References: "<first@drafts.example>" });
      expect(subjects(await read(s))).toEqual(["Draft second"]);
      s.rule(`email://addr/${hiddenPerson}`, "deny", "*");
      expect(subjects(await read(s))).toEqual([]);
    }
  });

  it("the Gmail search looks in Bcc for the person, and never leaves out email because of its Bcc", async () => {
    const s = setup();
    s.rule("email://addr/no@fourth.example", "deny", "*");
    await read(s);
    const { queries } = JSON.parse(JSON.stringify(s.audits().at(-1)!.args)) as { queries: string };
    expect(queries).toContain(`bcc:${NEW}`);
    expect(queries).not.toContain("-bcc:");
  });
});

describe("the wire instructions", () => {
  /** The email of the bank and the reply draft of the owner. The accountant gets a copy of the reply. */
  const wire = (bcc?: string) => {
    const s = withAsk({ draftsAsk: false });
    s.box.drafts.clear(); s.box.messages.clear();
    email(s, "wire", BANK, { Subject: "Wire instructions" }, { threadId: "t-wire" });
    draft(s, "reply", { To: `${BANK}`, Cc: NEW, Subject: "Re: Wire instructions", "In-Reply-To": "<wire@bank.example>", References: "<wire@bank.example>", ...(bcc ? { Bcc: bcc } : {}) }, { threadId: "t-wire" });
    return s;
  };
  const find = (s: Setup, a?: FakeApprover) => s.app.emailMessages.search(s.ctx(a), { query: "wire instructions", ...P });
  const BOTH = ["Re: Wire instructions", "Wire instructions"];

  it("default Ask and the owner approves: both", async () => { expect(subjects(await find(wire(), yes()))).toEqual(BOTH); });
  it("both allowed: both, without a question", async () => {
    const s = wire();
    s.rule("email:work:*", "allow", "*");
    const r = await find(s);
    expect(r.pending).toBeNull();
    expect(subjects(r)).toEqual(BOTH);
  });
  it("the bank on Deny: neither", async () => { const s = wire(); bank(s, "deny"); expect(subjects(await find(s, yes()))).toEqual([]); });
  it("the bank on Ask and a direct read: the draft to another person is held back", async () => {
    const s = wire();
    s.box.drafts.get("reply")!.payload.headers.find((h) => h.name === "To")!.value = NEW;
    s.rule(`email://addr/${NEW}`, "allow", "*");
    bank(s, "ask");
    expect(subjects(await read(s))).toEqual([]);
  });
  it("a denied person in the Bcc of the draft: only the email of the bank", async () => {
    const s = wire("quiet@hidden.example");
    s.rule("email://addr/quiet@hidden.example", "deny", "*");
    expect(subjects(await find(s, yes()))).toEqual(["Wire instructions"]);
  });
});

describe("the budget of the lookups", () => {
  /** Forward drafts with an original each. A lookup costs 25 of the 500 units. A higher number is newer. */
  const many = (count: number, o: Parameters<typeof withAsk>[0] = {}) => {
    const s = setup(o);
    s.rule("email://domain/bank.example", "allow", "*");
    for (let i = 0; i < count; i++) {
      const n = String(i).padStart(2, "0");
      email(s, `o${n}`, BANK);
      draft(s, `f${n}`, { References: `<o${n}@bank.example>` }, { internalDate: String(NOW + i * 1000) });
    }
    return s;
  };
  const names = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `Draft f${String(from + i).padStart(2, "0")}`);

  it("checks the newest drafts first, says that some were not checked, and records a fixed word", async () => {
    for (const approve of [false, true]) {
      const s = many(25);
      if (approve) asked(s);
      s.box.messages.set("plain", mail("plain", { From: NEW, To: "alex@salvor.example", Subject: "Plain" }, "x", { internalDate: String(NOW - 9 * DAY) }));
      const r = await read(s, approve ? yes() : undefined);
      expect(subjects(r)).toEqual([...names(5, 25), "Plain"]);
      expect(r).toMatchObject({ status: "ok", message: NOTE, pending: null });
      expect(r.chats[0]!.count).toBe(21);
      expect(s.audits().at(-1)!.args).toMatchObject({ draft_checks: "budget_reached" });
      expect(lookups(s)).toBe(20);
    }
  });

  it("without the cap there is no note and no word", async () => {
    const s = many(20);
    const r = await read(s);
    expect(r.message).toBeNull();
    expect(subjects(r)).toHaveLength(20);
    expect(s.audits().at(-1)!.args).not.toHaveProperty("draft_checks");
  });

  it("a draft that Warden can check without a request still passes at the cap", async () => {
    const s = many(21);
    draft(s, "free", {}, { internalDate: String(NOW - DAY) });
    expect(subjects(await read(s))).toContain("Draft free");
  });

  it("the same original costs one lookup", async () => {
    const s = many(1);
    for (let i = 0; i < 25; i++) draft(s, `same${i}`, { References: "<o00@bank.example>" });
    expect(subjects(await read(s))).toHaveLength(26);
    expect(lookups(s)).toBe(1);
  });

  it("all accounts share the budget", async () => {
    const s = many(15);
    s.app.emailAccounts.add("home", "home@salvor.example", "api");
    s.app.emailAccounts.setStatus("home", "ok");
    s.app.googleTokens.save("home", s.app.googleTokens.load("work")!);
    const r = await read(s);
    expect(r.chats.flatMap((c) => c.messages).filter((m) => m.folder === "drafts")).toHaveLength(20);
    expect(lookups(s)).toBe(20);
    expect(r.message).toBe(NOTE);
  });

  it("a retry costs units too", async () => {
    const s = many(20);
    let once = true;
    s.box.before = (call) => { if (once && call.path === "/messages") { once = false; s.box.nextRead = [Response.json({}, { status: 429, headers: { "retry-after": "0" } })]; } };
    const r = await read(s);
    expect(subjects(r)).toEqual(names(1, 20));
    expect(r.message).toBe(NOTE);
  });

  it("the search for a name uses at most half, and the answer keeps the other half", async () => {
    const s = many(25);
    s.rule("email:work:*", "allow", "*");
    const r = await s.app.emailMessages.read(s.ctx(), { chat: "third", ...P });
    expect(lookups(s)).toBe(20);
    expect(subjects(r)).toEqual(names(5, 25));
  });

  it("an unchecked draft that alone names another person: Warden does not choose, and gives the checked people", async () => {
    const s = many(11);
    s.rule("email:work:*", "allow", "*");
    s.box.drafts.get("f00")!.payload.headers.find((h) => h.name === "To")!.value = "Third Other <other@fourth.example>";
    const r = await s.app.emailMessages.read(s.ctx(), { chat: "third", ...P });
    expect(r).toMatchObject({ status: "clarify", chats: [], candidates: [{ chat: `email://addr/${NEW}` }] });
    expect(r.message).toContain(NOTE);
    expect(JSON.stringify(r)).not.toContain("fourth.example");
  });

  it("the target of around goes first", async () => {
    const s = many(25);
    s.rule("email:work:*", "allow", "*");
    const target = `email://work/msg/${s.box.drafts.get("f00")!.id}`;
    const r = await s.app.emailMessages.read(s.ctx(), { chat: "third", around: target, ...P });
    expect(subjects(r)).toEqual(["Draft f00"]);
    expect(s.box.searches[0]).toBe("rfc822msgid:o00@bank.example");
  });

  it("a target that Warden could not check gives no email", async () => {
    const s = many(1);
    failing(s, /^\/messages$/, () => limited("forbidden"));
    const r = await s.app.emailMessages.read(s.ctx(), { around: `email://work/msg/${s.box.drafts.get("f00")!.id}`, chat: NEW, ...P });
    expect(r).toMatchObject({ status: "ok", chats: [], message: NOTE });
  });
});

describe("a rule that changes after the lookup", () => {
  it("counts for the original at the delivery", async () => {
    for (const decision of ["ask", "deny"] as const) {
      const s = setup();
      const { message_id } = await save(s);
      s.box.before = (call) => { if (call.path === `/messages/${message_id}`) s.rule(PARTNER, decision, "*"); };
      hidden(await read(s));
    }
  });
});

describe("an approved read of two accounts", () => {
  it("one failed lookup holds back its own account only", async () => {
    const s = setup();
    asked(s);
    email(s, "b1", BANK);
    draft(s, "fwd", { References: "<b1@bank.example>" });
    s.app.emailAccounts.add("home", "home@salvor.example", "api");
    s.app.emailAccounts.setStatus("home", "ok");
    s.app.googleTokens.save("home", s.app.googleTokens.load("work")!);
    let first = true;
    s.box.before = (call) => { if (call.path === "/messages" && first) { first = false; s.box.nextRead = [Response.json({}, { status: 500 })]; } };
    const r = await read(s, yes());
    expect(r).toMatchObject({ status: "ok", pending: null });
    expect(r.chats.flatMap((c) => c.messages).map((m) => m.subject)).toEqual(["Draft fwd"]);
    expect(JSON.parse(String(s.audits().at(-1)!.args!.failed_accounts))).toEqual({ [r.chats[0]!.messages[0]!.account === "work" ? "home" : "work"]: ["transient"] });
  });
});

describe("a Reply-To that a read of the original does not show", () => {
  const HIDDEN = "hidden@fourth.example";
  const start = (headers: Record<string, string>) => {
    const s = setup();
    s.box.messages.set("re", mail("re", { From: "Kim Sample <kim@partner.example>", To: "alex@salvor.example", Subject: "Plan", "Message-ID": "<re@partner.example>", ...headers }, "Text", { threadId: "thr-re" }));
    return s;
  };
  const to = (s: Setup) => parseRaw((s.box.writes.at(-1)!.body as { message: { raw: string } }).message.raw).headers.To;

  it("is not in a reply draft, and no later read gives it", async () => {
    for (const replyTo of [HIDDEN, `kim@partner.example, ${HIDDEN}`]) for (const source of [{ replyToMessageId: "re" }, { threadId: "thr-re" }]) {
      const s = start({ "Reply-To": replyTo });
      const r = await save(s, source);
      expect(to(s)).toBe("kim@partner.example");
      const back = await s.app.emailMessages.read(s.ctx(), { chat: "kim@partner.example", ...P });
      expect(shown(back)).toHaveLength(1);
      expect(JSON.stringify([r, back])).not.toContain(HIDDEN);
    }
  });

  it("still counts when From, To or Cc shows it, and the agent can always name the recipient", async () => {
    const shownInCc = start({ "Reply-To": "Team <TEAM@partner.example>", Cc: "team@partner.example" });
    await save(shownInCc, { replyToMessageId: "re" });
    expect(to(shownInCc)).toBe("team@partner.example");
    const named = start({ "Reply-To": HIDDEN });
    await save(named, { replyToMessageId: "re", to: [NEW] });
    expect(to(named)).toBe(NEW);
  });

  it("in a message of the owner, the reply draft goes to the people of that message", async () => {
    const s = start({ From: "alex@salvor.example", To: "sam@partner.example", "Reply-To": HIDDEN });
    await save(s, { replyToMessageId: "re" });
    expect(to(s)).toBe("sam@partner.example");
  });

  it("is the recipient of a reply that goes out, because the owner sees it before the approval", async () => {
    const s = start({ "Reply-To": HIDDEN });
    const r = await s.gmail.sendMessage(s.ctx(), { replyToMessageId: "re", body: "x", ...P });
    expect(s.box.sends).toEqual([]);
    expect(s.app.owner.show(r.pending!.request_id)!.question).toContain(`To: ${HIDDEN}`);
  });

  it("a Deny rule on it still blocks the draft", async () => {
    const s = start({ "Reply-To": HIDDEN });
    s.rule(`email://addr/${HIDDEN}`, "deny", "create");
    expect(await s.gmail.createDraft(s.ctx(), { replyToMessageId: "re", body: "x", ...P })).toMatchObject({ status: "not_available", written: false, pending: null });
    expect(s.box.writes).toEqual([]);
  });
});

describe("a draft whose original cannot be read", () => {
  /** An older forward draft and a newer ordinary email of the same person. Gmail refuses the original of the draft. */
  const mixed = async (draftAt = NOW - DAY) => {
    const s = setup();
    s.rule("email:work:*", "allow", "*");
    await save(s);
    for (const draft of s.box.drafts.values()) draft.internalDate = String(draftAt);
    s.box.messages.get("msg1")!.internalDate = String(NOW - 5 * DAY);
    s.box.messages.set("plain", mail("plain", { From: NEW, To: "alex@salvor.example", Subject: "Plain" }, "Plain numbers", { internalDate: String(NOW) }));
    let tries = 0;
    const fail = () => {
      // The search for the Message-ID fails. The mailbox does not show the original either, so each answer has only the other messages.
      const real = s.box.messages.get("msg1")!;
      s.box.messages.delete("msg1");
      s.box.before = (call) => { if (call.path === "/messages") { tries++; s.box.nextRead = [Response.json({}, { status: 500 })]; } };
      return () => { s.box.before = undefined; s.box.messages.set("msg1", real); };
    };
    return { s, fail, tries: () => tries };
  };
  const all = (r: Awaited<ReturnType<Read>>) => r.chats.flatMap((c) => c.messages).map((m) => m.subject);

  it("a limit of one gives the newer email, and Warden never asks for the original of the older draft", async () => {
    const { s, fail, tries } = await mixed();
    fail();
    for (const r of [await s.app.emailMessages.read(s.ctx(), { chat: NEW, limit: 1, ...P }), await s.app.emailMessages.search(s.ctx(), { query: "numbers", chat: NEW, limit: 1, ...P })]) {
      expect(r.status).toBe("ok");
      expect(all(r)).toEqual(["Plain"]);
      hidden(r);
    }
    expect(tries()).toBe(0);
  });

  it("a digest without archived messages does not ask for the original of a draft that it leaves out", async () => {
    const { s, fail, tries } = await mixed();
    fail();
    const r = await s.app.emailMessages.digest(s.ctx(), { window: "7d", include_archived: false, ...P });
    expect(r.status).toBe("ok");
    expect(all(r)).toEqual(["Plain"]);
    expect(tries()).toBe(0);
  });

  it.each([["read", read], ["search", search], ["digest", digest]] as Array<[string, Read]>)("%s gives the other messages without the draft, and the draft again later", async (_name, run) => {
    const { s, fail } = await mixed();
    const repair = fail();
    const r = await run(s);
    expect(r.status).toBe("ok");
    expect(all(r)).toEqual(["Plain"]);
    hidden(r);
    expect(s.audits().at(-1)!.args!.failed_accounts).toContain("work");
    repair();
    expect(JSON.stringify(shown(await run(s)))).toMatch(COPIED);
  });

  it("a newer draft that fails gives its place to the next message", async () => {
    const { s, fail } = await mixed(NOW + 1000);
    fail();
    const r = await s.app.emailMessages.read(s.ctx(), { chat: NEW, limit: 1, ...P });
    expect(all(r)).toEqual(["Plain"]);
    hidden(r);
  });

  it("without another message the answer is not available, not empty", async () => {
    const { s, fail } = await mixed();
    s.box.messages.delete("plain");
    fail();
    const r = await read(s);
    expect(r.status).toBe("not_available");
    hidden(r);
  });

  it("an approved request keeps its approval when a draft of its answer fails, and a limit that leaves the draft out completes it", async () => {
    const { s, fail } = await mixed();
    s.rule(`email://addr/${NEW}`, "ask", "*");
    const repair = fail();
    const failed = await read(s, yes());
    expect(failed.status).toBe("not_available");
    expect(all(failed)).toEqual([]);
    const one = await s.app.emailMessages.read(s.ctx(yes()), { chat: NEW, limit: 1, ...P });
    expect(one.status).toBe("ok");
    expect(all(one)).toEqual(["Plain"]);
    repair();
    const retried = (await s.check(failed.pending!.request_id)) as typeof failed;
    expect(all(retried).sort()).toEqual(["Fwd: Fictional budget", "Plain"]);
  });

  it("a name still finds the person when another message names the same address", async () => {
    const { s, fail } = await mixed();
    fail();
    const byName = () => s.app.emailMessages.read(s.ctx(), { chat: "third", ...P });
    const r = await byName();
    expect(all(r)).toEqual(["Plain"]);
    hidden(r);
    // Only the draft names this person now, so an empty answer would be wrong.
    s.box.messages.delete("plain");
    expect((await byName()).status).toBe("not_available");
  });
});
