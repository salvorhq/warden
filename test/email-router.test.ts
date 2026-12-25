import { describe, expect, it, vi } from "vitest";
import type { CallContext } from "../src/application/context.js";
import { mergeResponses, MessageRouter } from "../src/messages/router.js";
import type { MessageResponse } from "../src/messages/types.js";
import { buildWhatsAppFixture } from "./fixtures/whatsapp.js";
import { FakeApprover, makeApp } from "./helpers.js";
import { startTestReader } from "./helpers/reader.js";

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

  it.each(["none", "elicitation"] as const)("keeps a mixed WhatsApp and email call inside one sync_wait_seconds (approver: %s)", async (path) => {
    const reader = await startTestReader(buildWhatsAppFixture().path);
    const app = makeApp({}, undefined, { messageSource: reader.source }, "sync_wait_seconds: 1\nprompt_wait_seconds: 20");
    app.emailAccounts.add("work", "alex@salvor.example", "api");
    app.emailAccounts.setStatus("work", "ok");
    const agent = app.agents.add("codex").agent;
    // The form stays open until its time limit, as a form that nobody answers.
    const limits: Array<number | undefined> = [];
    const approver = { path, request: async (_prompt: unknown, options?: { timeoutMs?: number }) => {
      limits.push(options?.timeoutMs);
      await new Promise((resolve) => setTimeout(resolve, options?.timeoutMs ?? 20_000));
      return { kind: "pending" as const };
    } };
    const started = Date.now();
    const reply = await app.messages.search({ agent, approver, signal: new AbortController().signal }, { query: "house", purpose: "Plan a fictional visit" });
    const elapsed = Date.now() - started;
    expect(reply).toMatchObject({ source: "mixed", pending: { request_id: expect.any(String) }, more_pending: [{ request_id: expect.any(String) }] });
    expect(app.owner.list()).toHaveLength(2);
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(1_800);
    expect(limits).toHaveLength(path === "elicitation" ? 1 : 0);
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
