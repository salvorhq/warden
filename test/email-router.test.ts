import { describe, expect, it, vi } from "vitest";
import type { CallContext } from "../src/application/context.js";
import { mergeResponses, MessageRouter } from "../src/messages/router.js";
import type { MessageResponse } from "../src/messages/types.js";
import { FakeApprover } from "./helpers.js";

const empty = (source: string, extra: Partial<MessageResponse> = {}): MessageResponse =>
  ({ status: "not_available", source, untrusted: true, chats: [], pending: null, message: null, ...extra });
const pending = (id: string) => ({ request_id: id, expires_at: "2026-10-15T00:00:00Z", items: ["x"], message: "m" });

function fakeFlows() {
  const calls: string[] = [];
  const flow = (source: "whatsapp" | "email") => ({
    search: async (ctx: { approver: { request: (p: never) => Promise<unknown> } }) => {
      calls.push(source);
      await ctx.approver.request({ requestId: source } as never);
      return empty(source, { status: "ok", pending: pending(`req_${source}`) });
    },
    read: async () => empty(source), digest: async () => empty(source),
    resume: async () => empty(source, { status: "ok" }),
  });
  return { calls, whatsapp: flow("whatsapp"), email: flow("email") };
}

describe("MessageRouter", () => {
  it("prompts at most once in a mixed request and returns both pending requests", async () => {
    const f = fakeFlows();
    const router = new MessageRouter({ whatsapp: f.whatsapp as never, email: f.email as never, emailEnabled: () => true, whatsappEnabled: () => true });
    const approver = new FakeApprover("elicitation");
    const r = await router.search({ agent: { id: "a" } as never, approver }, { query: "x", purpose: "p" });
    expect(f.calls).toEqual(["whatsapp", "email"]);
    expect(approver.prompts).toHaveLength(1);
    expect(r).toMatchObject({ source: "mixed", status: "ok", pending: { request_id: "req_whatsapp" }, more_pending: [{ request_id: "req_email" }] });
  });

  it("passes the time limit and the cancel signal of the call to the approver in a mixed request", async () => {
    const options = { signal: new AbortController().signal, timeoutMs: 5 };
    const source = { search: async (ctx: CallContext) => { await ctx.approver.request({} as never, options); return empty("x"); } };
    const router = new MessageRouter({ whatsapp: source as never, email: source as never, emailEnabled: () => true, whatsappEnabled: () => true });
    const approver = new FakeApprover("elicitation");
    const request = vi.spyOn(approver, "request");
    await router.search({ agent: { id: "a" } as never, approver }, { query: "x", purpose: "p" });
    expect(request.mock.calls).toEqual([[{}, options]]);
  });

  it("picks the source from the arguments", async () => {
    const f = fakeFlows();
    const router = new MessageRouter({ whatsapp: f.whatsapp as never, email: f.email as never, emailEnabled: () => true, whatsappEnabled: () => true });
    await router.search({ agent: { id: "a" } as never, approver: new FakeApprover("none") }, { query: "x", chat: "marta@lawfirm.example", purpose: "p" });
    await router.search({ agent: { id: "a" } as never, approver: new FakeApprover("none") }, { query: "x", source: "whatsapp", purpose: "p" });
    expect(f.calls).toEqual(["email", "whatsapp"]);
  });

  it("uses one source when email has no account", async () => {
    const f = fakeFlows();
    const available = vi.fn(() => { throw new Error("Must not read private source metadata"); });
    const router = new MessageRouter({ whatsapp: f.whatsapp as never, email: f.email as never, emailEnabled: () => false, whatsappEnabled: available });
    const r = await router.search({ agent: { id: "a" } as never, approver: new FakeApprover("none") }, { query: "x", purpose: "p" });
    expect(r.source).toBe("whatsapp");
    expect(available).not.toHaveBeenCalled();
  });

  it("uses email alone when WhatsApp is unavailable", async () => {
    const f = fakeFlows();
    const router = new MessageRouter({ whatsapp: f.whatsapp as never, email: f.email as never,
      emailEnabled: () => true, whatsappEnabled: async () => false });
    const result = await router.search({ agent: { id: "a" } as never, approver: new FakeApprover("none") }, { query: "x", purpose: "p" });
    expect(f.calls).toEqual(["email"]);
    expect(result.source).toBe("email");
    await router.search({ agent: { id: "a" } as never, approver: new FakeApprover("none") }, { query: "x", source: "whatsapp", purpose: "p" });
    expect(f.calls).toEqual(["email", "whatsapp"]);
  });

  it("merges chats newest first and tags their source", () => {
    const chat = (c: string, last: string) => ({ chat: c, name: c, kind: "person" as const, count: 1, delivered_count: 1, first_at: last, last_at: last,
      more: false, approved_count: null, new_since_request: null, messages: [] });
    const r = mergeResponses([
      empty("whatsapp", { status: "ok", chats: [chat("w", "2026-10-12T00:00:00Z")] }),
      empty("email", { status: "ok", chats: [{ ...chat("e", "2026-10-13T00:00:00Z"), kind: "email", source: "email" }] }),
    ]);
    expect(r.chats.map((c) => [c.chat, c.source])).toEqual([["e", "email"], ["w", "whatsapp"]]);
    expect(mergeResponses([empty("whatsapp"), empty("email")]).status).toBe("not_available");
  });
});
