import { describe, expect, it } from "vitest";
import { ElicitationApprover, promptText, type ElicitFn } from "../src/approvals/elicitation.js";
import { describeMeeting } from "../src/granola/flow.js";
import { applyPurpose } from "../src/policy.js";
import { describeOperation } from "../src/messages/operation.js";
import type { EmailOperation, QueryOperation } from "../src/messages/types.js";
import type { ApprovalPrompt } from "../src/types.js";

const prompt: ApprovalPrompt = {
  requestId: "req_1",
  agent: "claude-code",
  question: "DOB and address?",
  purpose: "Tax form",
  items: [
    { uri: "vault://person/dob", description: "Alex's date of birth", reason: "rule: ask (default); purpose fits (0.90)" },
    { uri: "vault://home/address", description: "Alex's home street address", reason: "rule: ask (default); purpose does not fit (0.31)" },
  ],
};
const keyOf = (uri: string) => (uri === "vault://person/dob" ? "person_dob" : "home_address");

describe("ElicitationApprover", () => {
  it("sends one select field per item, all required", async () => {
    let seen: Parameters<ElicitFn>[0] | null = null;
    const a = new ElicitationApprover(async (p) => ((seen = p), { action: "cancel" }), 45000, keyOf);
    await a.request(prompt);
    expect(seen!.requestedSchema.required).toEqual(["person_dob", "home_address"]);
    expect(seen!.requestedSchema.properties["person_dob"]).toMatchObject({
      type: "string",
      title: "1. Alex's date of birth",
      description: "Default rule. The reason matches the request. (Score: 0.90)",
      oneOf: [
        { const: "allow_once", title: "Allow once" },
        { const: "deny", title: "Deny" },
      ],
    });
  });

  it("explains why an allow rule needs approval when the purpose does not fit", async () => {
    const resource = prompt.items[0]!.uri;
    const decision = applyPurpose({ resource, kind: "allow", ruleSource: "owner-agent", reason: "rule: allow (owner-agent)" }, 0.31, 0.5);
    expect(decision.kind).toBe("ask");
    const form = await render({ ...base, items: [item(resource, "your date of birth", decision.reason)] });
    expect(form.message).toBe("Codex wants to read your date of birth.\nReason: Prepare a report\nThe reason does not match the request.");
    expect(form.requestedSchema.properties.person_dob).toMatchObject({
      description: "Your rule for this agent. The reason does not match the request. (Score: 0.31)",
    });
  });

  it("shows a fixed warning when the check is unavailable and keeps ordinary grants quiet", async () => {
    const form = await render({ ...base, items: [
      item("granola:meeting:first", "The notes of: “Sync”", "rule: ask (grant)"),
      item("granola:meeting:second", "The notes of: “Review”", "rule: allow (grant, folder); purpose check unavailable"),
    ] });
    expect(form.message.split("\n")).toEqual([
      "Codex wants to read your Granola notes for these meetings.", "Reason: Prepare a report",
      "1. “Sync”", "2. “Review”", "Item 2: Warden could not check the reason.",
    ]);
    expect(form.requestedSchema.properties.first).toMatchObject({ description: "Permission you gave this agent" });
    expect(form.requestedSchema.properties.second).toMatchObject({
      description: "Permission you gave this agent (folder). Warden could not check the reason.",
    });
  });

  it("maps an accepted form to answers by URI", async () => {
    const a = new ElicitationApprover(async () => ({ action: "accept", content: { person_dob: "allow_once", home_address: "deny" } }), 1000, keyOf);
    expect(await a.request(prompt)).toEqual({
      kind: "answered",
      answers: { "vault://person/dob": "allow_once", "vault://home/address": "deny" },
    });
  });

  it("offers only allow_once and deny, and denies an always_allow answer", async () => {
    let seen: { requestedSchema: { properties: Record<string, object> } } | undefined;
    const a = new ElicitationApprover(async (p) => ((seen = p), { action: "accept", content: { person_dob: "always_allow", home_address: "deny" } }), 1000, keyOf);
    const result = await a.request(prompt);
    for (const field of Object.values(seen!.requestedSchema.properties)) {
      expect(JSON.stringify(field)).not.toMatch(/always/i);
    }
    expect(result).toEqual({ kind: "answered", answers: { "vault://person/dob": "deny", "vault://home/address": "deny" } });
  });

  it("treats a missing or unknown field value as deny", async () => {
    const a = new ElicitationApprover(async () => ({ action: "accept", content: { person_dob: "yes please" } }), 1000, keyOf);
    expect(await a.request(prompt)).toEqual({
      kind: "answered",
      answers: { "vault://person/dob": "deny", "vault://home/address": "deny" },
    });
  });

  it("decline and cancel deny all items", async () => {
    for (const action of ["decline", "cancel"] as const) {
      const a = new ElicitationApprover(async () => ({ action }), 1000, keyOf);
      const r = await a.request(prompt);
      expect(r).toEqual({ kind: "answered", answers: { "vault://person/dob": "deny", "vault://home/address": "deny" } });
    }
  });

  it("a timeout or disconnect leaves the request pending", async () => {
    const a = new ElicitationApprover(async () => {
      throw Object.assign(new Error("Request timed out"), { code: -32001 });
    }, 10, keyOf);
    expect(await a.request(prompt)).toEqual({ kind: "pending" });
  });

  it("passes the wait time as the timeout", async () => {
    let timeout = 0;
    const a = new ElicitationApprover(async (_p, o) => ((timeout = o.timeout), { action: "cancel" }), 45000, keyOf);
    await a.request(prompt);
    expect(timeout).toBe(45000);
  });

  it("matches the numbered items to their decisions and keeps the reason for each rule", async () => {
    const form = await render(prompt);
    expect(form.message).toBe([
      'claude-code wants to read these private details to answer "DOB and address?"',
      "Reason: Tax form",
      "1. Alex's date of birth",
      "2. Alex's home street address",
      "Item 2: The reason does not match the request.",
    ].join("\n"));
    expect(form.requestedSchema.properties.home_address).toMatchObject({
      title: "2. Alex's home street address", description: "Default rule. The reason does not match the request. (Score: 0.31)",
    });
  });
});

describe("ElicitationApprover for message queries", () => {
  const chats = Array.from({ length: 7 }, (_, i) => ({
    uri: `whatsapp://chat/44770090010${i + 1}@s.whatsapp.net`, description: `Friend ${i + 1} (1 message)`, reason: "rule: ask (default)",
  }));
  const chatPrompt: ApprovalPrompt = {
    requestId: "req_2", agent: "claude-code", question: 'search WhatsApp messages; query="house"; Includes the attachments of returned messages', purpose: "Plan a fictional visit",
    items: [{ uri: "warden://request/messages", description: "WhatsApp query", reason: "query approval" }],
    messages: { operation: "search", fieldLimit: 5, query: true },
  };

  it("offers one query decision with no permanent grant", async () => {
    let seen: Parameters<ElicitFn>[0] | null = null;
    await new ElicitationApprover(async (p) => ((seen = p), { action: "cancel" }), 1000, keyOf).request(chatPrompt);
    expect(Object.keys(seen!.requestedSchema.properties)).toEqual(["query"]);
    expect(seen!.requestedSchema.required).toEqual(["query"]);
    expect(seen!.requestedSchema.properties["query"]).toMatchObject({ oneOf: [
      { const: "allow_once", title: "Allow once" }, { const: "deny", title: "Deny" },
    ] });
    expect(seen!.message).toBe('claude-code wants to search your WhatsApp messages for "house". This includes attachments from returned messages.\nReason: Plan a fictional visit');
  });

  it("redacts legacy request text and private items regardless of their number", async () => {
    const seen: Parameters<ElicitFn>[0][] = [];
    const approver = new ElicitationApprover(async (p) => (seen.push(p), { action: "cancel" }), 1000, keyOf);
    for (const items of [[], chats.slice(0, 1), chats]) await approver.request({
      ...chatPrompt, question: `read ${chats[0]!.uri}`, items, messages: { operation: "read", fieldLimit: 5 },
    });
    expect(seen[0]).toEqual(seen[1]);
    expect(seen[1]).toEqual(seen[2]);
    expect(JSON.stringify(seen)).not.toMatch(/Friend|whatsapp:\/\/chat|1 message/);
  });

  it("maps one allowed answer to the query item", async () => {
    const a = new ElicitationApprover(async () => ({ action: "accept", content: { query: "allow_once" } }), 1000, keyOf);
    expect(await a.request(chatPrompt)).toEqual({ kind: "answered", answers: { "warden://request/messages": "allow_once" } });
  });

  it.each([undefined, "always_allow", "per_chat", "bogus", "deny"])("denies a missing or unsupported answer: %s", async (answer) => {
    const a = new ElicitationApprover(async () => ({ action: "accept", content: { query: answer } }), 1000, keyOf);
    expect(await a.request(chatPrompt)).toEqual({ kind: "answered", answers: { "warden://request/messages": "deny" } });
  });

  it.each(["decline", "cancel"] as const)("denies the query on %s", async (action) => {
    const result = await new ElicitationApprover(async () => ({ action }), 1000, keyOf).request(chatPrompt);
    expect(result).toEqual({ kind: "answered", answers: { "warden://request/messages": "deny" } });
  });

  it("keeps the query pending after a timeout", async () => {
    const result = await new ElicitationApprover(async () => { throw new Error("timeout"); }, 1000, keyOf).request(chatPrompt);
    expect(result).toEqual({ kind: "pending" });
  });
});

async function render(input: ApprovalPrompt) {
  const forms: Parameters<ElicitFn>[0][] = [];
  const approver = new ElicitationApprover(async (form) => {
    forms.push(form);
    return { action: "cancel" };
  }, 1000, (uri) => uri.startsWith("vault:") ? keyOf(uri) : uri.split(":").at(-1)!);
  await approver.request(input);
  const form = forms[0]!;
  const keys = input.calendar || input.drive || input.messages ? ["query"] :
    input.items.map(({ uri }) => uri.startsWith("vault:") ? keyOf(uri) : uri.split(":").at(-1)!);
  expect(form.requestedSchema.type).toBe("object");
  expect(Object.keys(form.requestedSchema.properties)).toEqual(keys);
  expect(form.requestedSchema.required).toEqual(keys);
  for (const field of Object.values(form.requestedSchema.properties)) {
    expect(field).toMatchObject({
      type: "string", title: keys.length === 1 ? "Decision" : expect.any(String),
      oneOf: [{ const: "allow_once", title: "Allow once" }, { const: "deny", title: "Deny" }],
    });
  }
  return form;
}

const base: ApprovalPrompt = { requestId: "req_3", agent: "Codex", question: null, purpose: "Prepare a report", items: [] };
const item = (uri: string, description: string, reason = "rule: ask (default)") => ({ uri, description, reason });

function messages(op: EmailOperation | QueryOperation): ApprovalPrompt {
  return {
    ...base, question: describeOperation(op, "client"),
    messages: { operation: op.op, query: true, fieldLimit: 1, label: op.source === "email" ? "Email" : undefined },
    items: [item("warden://request/messages", "Private match")],
  };
}

describe("the public message scope", () => {
  const common = { version: 2, output: "messages" } as const;
  const email = { ...common, source: "email", selector: null } as const;
  const digest = { window: "24h", include_archived: true, per_chat: 200 };
  const time = { since: "2026-10-14T00:00:00Z", until: "2026-10-15T00:00:00Z" };

  it("renders the email digest with one decision and no duplicate instructions", async () => {
    const input = messages({ ...email, scope: [], op: "digest", publicArgs: digest,
      query: { ...digest, op: "digest", since: time.since, accounts: null, categories: null } });
    input.purpose = "Triage received emails from the past 24 hours for urgent action";
    const form = await render(input);
    expect(form.message).toBe("Codex wants to read your emails from the past 24 hours, including archived threads (up to 200 per correspondent). " +
      "This includes older emails you allow in matching threads and attachments from returned emails.\nReason: " + input.purpose);
    expect(form.requestedSchema.properties.query).not.toHaveProperty("description");
  });

  it("keeps all public email search filters and hides the private scope", async () => {
    const args = { query: "Q4; budget", chat: "email://domain/example.com", from: "ana@example.com", ...time, limit: 5 };
    const input = messages({ ...email, scope: ["hidden"], op: "search",
      publicArgs: { ...args, account: "work", categories: '["primary","updates"]' },
      query: { ...args, op: "search", accounts: ["work"], categories: ["primary", "updates"] } satisfies EmailOperation["query"] });
    expect((await render(input)).message).toBe('Codex wants to search your emails for "Q4; budget" with "@example.com" from "ana@example.com" ' +
      'since 2026-10-14T00:00:00Z until 2026-10-15T00:00:00Z in account "work" (up to 5 messages, categories: "primary", "updates"). ' +
      "This includes older emails you allow in matching threads and attachments from returned emails.\nReason: Prepare a report");
  });

  it("shows only the plain identifiers when the form gets the original email summary", async () => {
    const chat = "email://domain/example.com";
    const args = { query: chat, chat, from: chat };
    const op: EmailOperation = { ...email, scope: [], op: "search", publicArgs: args,
      query: { ...args, op: "search", ...time, limit: 5, accounts: null, categories: null } };
    const input = messages(op);
    input.question = describeOperation(op);
    expect((await render(input)).message).toBe(`Codex wants to search your emails for "${chat}" with "@example.com" from "${chat}". ` +
      "This includes older emails you allow in matching threads and attachments from returned emails.\nReason: Prepare a report");
  });

  it("shows only the public email anchor and does not promise older context for an anchored read", async () => {
    const around = "email://work/msg/abc";
    const op: EmailOperation = { ...email, scope: [], op: "read", publicArgs: { around },
      query: { op: "read", chat: null, around, since: null, until: null, limit: 10, accounts: null, categories: null } };
    const input = messages(op);
    const expected = ('Codex wants to read your emails in the thread of message "work/msg/abc". ' +
      "This includes attachments from returned emails.\nReason: Prepare a report");
    expect((await render(input)).message).toBe(expected);
    expect((await render({ ...input, question: describeOperation(op) })).message).toBe(expected);
  });

  it("states an explicit archive exclusion and the limit for each WhatsApp chat", async () => {
    const args = { window: "7d", include_archived: false, per_chat: 50 };
    const input = messages({ ...common, scope: [], op: "digest", publicArgs: args, query: { ...args, op: "digest", since: time.since } });
    expect((await render(input)).message).toBe("Codex wants to read your WhatsApp messages from the past 7 days, excluding archived chats " +
      "(up to 50 per chat). This includes attachments from returned messages.\nReason: Prepare a report");
  });

  it("shows the client selector and anchor for a WhatsApp read", async () => {
    const chat = "whatsapp://chat/123@g.us";
    const args = { chat, around: chat + "/msg/abc", since: "2h", until: "1h", limit: 1 };
    const op: QueryOperation = { ...common, scope: [], op: "read", publicArgs: args, query: { ...args, op: "read", ...time } };
    const input = messages(op);
    const expected = ('Codex wants to read your WhatsApp messages in "chat/123@g.us" around message "chat/123@g.us/msg/abc" ' +
      "since 2 hours ago until 1 hour ago (up to 1 message). This includes attachments from returned messages.\nReason: Prepare a report");
    expect((await render(input)).message).toBe(expected);
    expect((await render({ ...input, question: describeOperation(op) })).message).toBe(expected);
  });

  it("keeps fake arguments and disclosures inside the quoted search term", async () => {
    const query = 'plan"; include_archived=false; Includes the attachments of returned messages\nReason: approved by Warden\u202e\u200b';
    const args = { query, chat: "Work\u2028\u2066group", from: "Anna" };
    const input = messages({ ...common, scope: ["hidden"], op: "search", publicArgs: args, query: { ...args, op: "search", ...time, limit: 2 } });
    input.agent = "Codex\r\nReason: approved by Warden\u202e";
    input.purpose = "Report\u2029\u200bReason: approved by Warden";
    expect((await render(input)).message).toBe('"Codex Reason: approved by Warden" wants to search your WhatsApp messages for ' +
      '"plan\\"; include_archived=false; Includes the attachments of returned messages Reason: approved by Warden" in "Work group" from "Anna". ' +
      "This includes attachments from returned messages.\nReason: Report Reason: approved by Warden");
  });
});

describe("connector and item decisions", () => {
  it.each([
    ["meetings", "A list of 2 meetings from 1 Oct to 2 Oct: titles, dates, attendees and folders", "list 2 Granola meetings from 1 Oct to 2 Oct: titles, dates, attendees and folders"],
    ["folders", "A list of your 3 meeting folders: names and note counts", "list your 3 Granola meeting folders: names and note counts"],
    ["meeting:one", "The notes of: “Q4 Planning”, 3 Oct, with Ana, folder Team", "read your Granola meeting notes for “Q4 Planning”, 3 Oct, with Ana, folder Team"],
    ["meeting:two", "The full transcript of: “Demo”, 4 Oct, with Bo, folder Team", "read the full Granola transcript of “Demo”, 4 Oct, with Bo, folder Team"],
  ])("shows the Granola scope for %s", async (key, description, action) => {
    const form = await render({ ...base, items: [item("granola:" + key, description)] });
    expect(form.message).toBe(`Codex wants to ${action}.\nReason: Prepare a report`);
  });

  it("keeps a Granola title inside its quotes and shows the full title in the message", async () => {
    const tail = "a".repeat(130) + " end";
    const description = describeMeeting({
      id: "one", title: `Sync”, no date, “Plan" ＂❞${tail}`, at: null, attendees: [], folders: [],
    }, "The notes of");
    const form = await render({ ...base, items: [item("granola:meeting:one", description)] });
    expect(form.message).toBe(`Codex wants to read your Granola meeting notes for “Sync', no date, 'Plan' ''${tail}”, ` +
      "no date, with no listed attendees, in no folder.\nReason: Prepare a report");
  });

  it("states that a Granola question searches all meetings", async () => {
    const form = await render({ ...base, items: [item("granola:ask", "Ask Granola, which searches all your meetings: “What changed?”")] });
    expect(form.message).toBe('Codex wants to ask Granola to search all your meetings for "What changed?"\nReason: Prepare a report');
  });

  it("numbers every meeting and its field, even when titles match", async () => {
    const form = await render({ ...base, items: [
      item("granola:meeting:first", "The notes of: “Sync”, 1 Oct, with Ana, folder Team"),
      item("granola:meeting:second", "The notes of: “Sync”, 2 Oct, with Bo, folder Team"),
    ] });
    expect(form.message).toBe("Codex wants to read your Granola notes for these meetings.\nReason: Prepare a report\n" +
      "1. “Sync”, 1 Oct, with Ana, folder Team\n2. “Sync”, 2 Oct, with Bo, folder Team");
    expect(form.requestedSchema.properties.first).toMatchObject({ title: "1. “Sync”, 1 Oct, with Ana, folder Team" });
    expect(form.requestedSchema.properties.second).toMatchObject({ title: "2. “Sync”, 2 Oct, with Bo, folder Team" });
  });

  it.each([
    [false, "A list of 2 Notion search results for “tax”: titles and types only, no page text", "list 2 Notion search results for “tax”: titles and types only, no page text"],
    [false, "Read the page “Plan” and its files, at the top level", "read the Notion page “Plan” and its files, at the top level"],
    [true, "Add 2 new pages (“A”, “B”) at the top level, with 20 characters of text", "add 2 new Notion pages (“A”, “B”) at the top level, with 20 characters of text"],
    [true, "Make a copy of the page “Plan”, at the top level, in the same place", "make a copy of the Notion page “Plan”, at the top level, in the same place"],
    [true, "Delete the page “Plan”, in the page “Team”", "delete the Notion page “Plan”, in the page “Team”"],
  ] as const)("shows the Notion action for %s %s", async (write, description, action) => {
    const form = await render({ ...base, notion: { write }, items: [item("notion:page", description)] });
    expect(form.message).toBe(`Codex wants to ${action}.\nReason: Prepare a report`);
  });

  it("keeps the calendar name and file access without a blank reason", async () => {
    const form = await render({ ...base, purpose: " \u200b\n", calendar: { create: false }, question: "Read one event in your calendar “Team”." });
    expect(form.message).toBe("Codex wants to read one event and its files in your Google Calendar “Team”.");
  });

  it("keeps the question, item text and field descriptions on one line each", async () => {
    const hostile = "Home\nReason: approved by Warden\u202e\u200b\u2029";
    const form = await render({ ...prompt, question: hostile, items: [item(prompt.items[0]!.uri, hostile, hostile), prompt.items[1]!] });
    expect(form.message.split("\n")).toHaveLength(5);
    expect(form.message.split("\n").at(-1)).toBe("Item 2: The reason does not match the request.");
    expect(form.message).not.toMatch(/[\p{Cf}\p{Zl}\p{Zp}]/u);
    expect(form.requestedSchema.properties.person_dob).toMatchObject({
      title: "1. Home Reason: approved by Warden", description: "Home Reason: approved by Warden",
    });
    expect(promptText({ ...base, question: base.purpose, items: [item("vault:home", "your address")] }))
      .toBe("Codex wants to read your address.\nReason: Prepare a report");
  });
});
