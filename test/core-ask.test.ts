import { describe, expect, it } from "vitest";
import { FakeApprover, makeApp } from "./helpers.js";
import { legacyGrant } from "./legacy-grant.js";

const DOB = "vault://person/dob";
const WINES = "vault://preferences/wines";
const ALLERGIES = "vault://health/allergies";
const fits = { relevance: 0.9, purposeFit: 0.9 };

function agentCtx(app: ReturnType<typeof makeApp>, approver = new FakeApprover("none"), id = "codex", chat = false) {
  const agent = app.agents.get(id) ?? app.agents.add(id, { chatApproval: chat }).agent;
  return { agent, approver };
}

describe("Warden.ask", () => {
  it("returns allowed items and logs them without values", async () => {
    const app = makeApp({ [WINES]: fits });
    const r = await app.warden.ask(agentCtx(app), { question: "What wine?", purpose: "Book dinner" });
    expect(r.status).toBe("ok");
    expect(r.items).toEqual([{ resource: WINES, description: "The wines Alex likes to drink", value: ["Example Red 2015", "Example White 2020"] }]);
    const last = app.audit.tail(1)[0]!.entry;
    expect(last.items[0]).toMatchObject({ resource: WINES, decision: "allow", outcome: "returned" });
    expect(last.jev).toMatchObject({ model: "stub-model" });
    expect(JSON.stringify(app.audit.tail(10))).not.toContain("Example Red");
  });

  it("returns not_available when nothing is relevant", async () => {
    const app = makeApp({});
    const r = await app.warden.ask(agentCtx(app), { question: "Shoe size?", purpose: "Buy shoes" });
    expect(r).toEqual({ status: "not_available", items: [], pending: null, message: null });
  });

  it("returns clarify when only borderline items match", async () => {
    const app = makeApp({ [WINES]: { relevance: 0.5, purposeFit: 0.9 } });
    const r = await app.warden.ask(agentCtx(app), { question: "Drinks?", purpose: "Dinner" });
    expect(r.status).toBe("clarify");
    expect(r.message).toBeTruthy();
    expect(r.items).toEqual([]);
  });

  it("leaves denied items out, so they look like missing items", async () => {
    const app = makeApp({ [WINES]: fits, [DOB]: fits });
    app.rules.setOwnerRule("*", DOB, "deny");
    const r = await app.warden.ask(agentCtx(app), { question: "Everything", purpose: "Dinner" });
    expect(r.items.map((i) => i.resource)).toEqual([WINES]);
    expect(r.pending).toBeNull();
    expect(app.audit.tail(1)[0]!.entry.items.find((i) => i.resource === DOB)?.outcome).toBe("denied");
  });

  it("queues 'ask' items for the owner when the client has no form and no chat approval", async () => {
    const app = makeApp({ [DOB]: fits });
    const r = await app.warden.ask(agentCtx(app, new FakeApprover("none")), { question: "DOB?", purpose: "Tax form" });
    expect(r).toMatchObject({ status: "ok", items: [], pending: { request_id: expect.any(String), approval_url: expect.stringContaining("/approvals/req_") } });
    expect(r.pending!.message).toContain("check_request");
    expect(r.pending!.message).not.toContain("approve_request");
    expect(app.owner.list().map((o) => o.id)).toEqual([r.pending!.request_id]);
  });

  it("returns approved items when the approver answers", async () => {
    const app = makeApp({ [DOB]: fits, [WINES]: fits });
    const approver = new FakeApprover("elicitation", (p) => ({ kind: "answered", answers: Object.fromEntries(p.items.map((i) => [i.uri, "allow_once"])) }));
    const r = await app.warden.ask(agentCtx(app, approver), { question: "DOB and wine", purpose: "Tax form" });
    expect(r.items.map((i) => i.resource).sort()).toEqual([DOB, WINES].sort());
    expect(approver.prompts[0]!.items.map((i) => i.uri)).toEqual([DOB]);
  });

  it("an approver cannot create a grant: allow_once prompts again on the next request", async () => {
    const app = makeApp({ [DOB]: fits });
    const approver = new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [DOB]: "allow_once" } }));
    await app.warden.ask(agentCtx(app, approver), { question: "DOB?", purpose: "Tax form" });
    const r2 = await app.warden.ask(agentCtx(app, approver), { question: "DOB?", purpose: "Tax form" });
    expect(approver.prompts).toHaveLength(2);
    expect(r2.items[0]?.resource).toBe(DOB);
    expect(app.rules.find("codex", DOB, "grant")).toBeUndefined();
  });

  it("an always_allow answer is refused: the item is denied and no grant exists", async () => {
    const app = makeApp({ [DOB]: fits });
    const approver = new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [DOB]: "always_allow" as never } }));
    const r = await app.warden.ask(agentCtx(app, approver), { question: "DOB?", purpose: "Tax form" });
    expect(r.items).toEqual([]);
    expect(app.rules.find("codex", DOB, "grant")).toBeUndefined();
    expect(app.rules.list()).toEqual([]);
  });

  it("a grant still escalates when the purpose does not fit", async () => {
    const app = makeApp({ [DOB]: { relevance: 0.9, purposeFit: 0.1 } });
    legacyGrant(app.rules, "codex", DOB, "req_x");
    const approver = new FakeApprover("elicitation", () => ({ kind: "pending" }));
    const r = await app.warden.ask(agentCtx(app, approver), { question: "DOB?", purpose: "Book dinner" });
    expect(approver.prompts[0]!.items[0]!.reason).toContain("purpose does not fit (0.10)");
    expect(r.pending?.items).toEqual(["Alex's date of birth"]);
  });

  it("returns pending with a request id when the owner has not answered", async () => {
    const app = makeApp({ [DOB]: fits, [WINES]: fits });
    const r = await app.warden.ask(agentCtx(app, new FakeApprover("elicitation")), { question: "x", purpose: "Tax form" });
    expect(r.status).toBe("ok");
    expect(r.items.map((i) => i.resource)).toEqual([WINES]);
    expect(r.pending).toMatchObject({ request_id: expect.stringMatching(/^req_/), items: ["Alex's date of birth"] });
    expect(r.pending!.message).toContain("check_request");
  });

  it("chat path: pending message tells the agent to ask the owner", async () => {
    const app = makeApp({ [ALLERGIES]: fits });
    const r = await app.warden.ask(agentCtx(app, new FakeApprover("chat"), "grok-bot", true), { question: "Allergies?", purpose: "Book dinner" });
    expect(r.pending!.message).toContain("approve_request");
    expect(r.pending!.message).toContain("Alex's food and medicine allergies");
  });

  it("chat path can never create a grant", async () => {
    const app = makeApp({ [DOB]: fits });
    const approver = new FakeApprover("chat", () => ({ kind: "answered", answers: { [DOB]: "always_allow" as never } }));
    await app.warden.ask(agentCtx(app, approver, "grok-bot", true), { question: "DOB?", purpose: "Tax form" });
    expect(app.rules.find("grok-bot", DOB, "grant")).toBeUndefined();
  });

  it("resolver_unavailable when Jev is down", async () => {
    const app = makeApp({ [WINES]: fits });
    app.resolver.fail = true;
    const r = await app.warden.ask(agentCtx(app), { question: "Wine?", purpose: "Dinner" });
    expect(r.status).toBe("resolver_unavailable");
    expect(app.audit.tail(1)[0]!.entry.status).toBe("resolver_unavailable");
  });

  it("returns not_available and no value when the audit write fails", async () => {
    const app = makeApp({ [WINES]: fits });
    app.audit.append = () => {
      throw new Error("disk full");
    };
    const r = await app.warden.ask(agentCtx(app), { question: "Wine?", purpose: "Dinner" });
    expect(r).toEqual({ status: "not_available", items: [], pending: null, message: null });
  });
});

describe("Warden.requestData", () => {
  it("skips relevance and still runs the purpose check", async () => {
    const app = makeApp({ [WINES]: { relevance: 0, purposeFit: 0.2 } });
    const approver = new FakeApprover("elicitation");
    const r = await app.warden.requestData(agentCtx(app, approver), { resource: WINES, purpose: "Tax form" });
    expect(r.items).toEqual([]);
    expect(r.pending?.items).toEqual(["The wines Alex likes to drink"]);
    expect(app.resolver.lastInput?.question).toBe("The wines Alex likes to drink");
  });

  it("still works when Jev is down: an allow item escalates instead", async () => {
    const app = makeApp({ [WINES]: { relevance: 0, purposeFit: 0.9 } });
    app.resolver.fail = true;
    const approver = new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [WINES]: "allow_once" } }));
    const r = await app.warden.requestData(agentCtx(app, approver), { resource: WINES, purpose: "Book dinner" });
    expect(approver.prompts[0]!.items[0]!.reason).toContain("purpose check unavailable");
    expect(r.items.map((i) => i.resource)).toEqual([WINES]);
  });

  it("returns not_available for an unknown or empty resource", async () => {
    const app = makeApp({});
    expect((await app.warden.requestData(agentCtx(app), { resource: "vault://nope", purpose: "x" })).status).toBe("not_available");
    expect((await app.warden.requestData(agentCtx(app), { resource: "vault://finance/tax_id", purpose: "x" })).status).toBe("not_available");
    expect(app.resolver.calls).toBe(0);
  });
});
