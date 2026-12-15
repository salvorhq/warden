import { describe, expect, it } from "vitest";
import { ElicitationApprover, promptText, type ElicitFn } from "../src/approvals/elicitation.js";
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
      title: "Alex's date of birth",
      oneOf: [
        { const: "allow_once", title: "Allow once" },
        { const: "deny", title: "Deny" },
      ],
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

  it("prompt text names the agent, purpose and each reason", () => {
    const t = promptText(prompt);
    expect(t).toContain('"claude-code"');
    expect(t).toContain("Purpose: Tax form");
    expect(t).toContain("purpose does not fit (0.31)");
  });
});

describe("ElicitationApprover for message queries", () => {
  const chats = Array.from({ length: 7 }, (_, i) => ({
    uri: `whatsapp://chat/44770090010${i + 1}@s.whatsapp.net`, description: `Friend ${i + 1} (1 message)`, reason: "rule: ask (default)",
  }));
  const chatPrompt: ApprovalPrompt = {
    requestId: "req_2", agent: "claude-code", question: 'search "house"', purpose: "Plan a fictional visit",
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
    expect(seen!.message).toContain("Operation: search");
    expect(seen!.message).toContain('Request: search "house"');
    expect(seen!.message).toContain("Purpose: Plan a fictional visit");
    expect(seen!.message).toContain("no matches");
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
