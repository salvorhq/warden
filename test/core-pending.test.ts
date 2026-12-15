import { describe, expect, it } from "vitest";
import { FakeApprover, makeApp } from "./helpers.js";

const DOB = "vault://person/dob";
const fits = { relevance: 0.9, purposeFit: 0.9 };

function ctx(app: ReturnType<typeof makeApp>, id: string, approver: FakeApprover, chat = false) {
  const agent = app.agents.get(id) ?? app.agents.add(id, { chatApproval: chat }).agent;
  return { agent, approver };
}

async function pendingDob(app: ReturnType<typeof makeApp>, id = "claude-code", approver = new FakeApprover("elicitation"), chat = false) {
  const r = await app.warden.ask(ctx(app, id, approver, chat), { question: "DOB?", purpose: "Tax form" });
  return r.pending!.request_id;
}

describe("check_request", () => {
  it("shows the prompt again and returns the value on approval", async () => {
    const app = makeApp({ [DOB]: fits });
    const id = await pendingDob(app);
    const later = new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [DOB]: "allow_once" } }));
    const r = await app.warden.checkRequest(ctx(app, "claude-code", later), id);
    expect(later.prompts).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ resource: DOB, value: "1980-02-29" });
    expect(r.pending).toBeNull();
  });

  it("allow_once value is delivered once", async () => {
    const app = makeApp({ [DOB]: fits });
    const id = await pendingDob(app);
    const yes = new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [DOB]: "allow_once" } }));
    await app.warden.checkRequest(ctx(app, "claude-code", yes), id);
    const again = await app.warden.checkRequest(ctx(app, "claude-code", yes), id);
    expect(again.items).toEqual([]);
    expect(again.status).toBe("not_available");
    expect(yes.prompts).toHaveLength(1);
  });

  it("check_request from another agent returns not_available", async () => {
    const app = makeApp({ [DOB]: fits });
    const id = await pendingDob(app);
    const thief = new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [DOB]: "allow_once" } }));
    const r = await app.warden.checkRequest(ctx(app, "codex", thief), id);
    expect(r).toEqual({ status: "not_available", items: [], pending: null, message: null });
    expect(thief.prompts).toHaveLength(0);
  });

  it("an expired request returns not_available", async () => {
    let now = new Date("2026-10-12T22:00:00Z");
    const app = makeApp({ [DOB]: fits }, () => now);
    const id = await pendingDob(app);
    now = new Date("2026-10-14T00:00:00Z");
    const yes = new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [DOB]: "allow_once" } }));
    const r = await app.warden.checkRequest(ctx(app, "claude-code", yes), id);
    expect(r.status).toBe("not_available");
    expect(yes.prompts).toHaveLength(0);
  });

  it("an unknown id returns not_available", async () => {
    const app = makeApp({});
    const r = await app.warden.checkRequest(ctx(app, "codex", new FakeApprover("elicitation")), "req_nope");
    expect(r.status).toBe("not_available");
  });
});

describe("approve_request (chat path)", () => {
  it("allow_once returns the value and logs a weak approval", async () => {
    const app = makeApp({ [DOB]: fits });
    const chat = new FakeApprover("chat");
    const id = await pendingDob(app, "grok-bot", chat, true);
    const r = await app.warden.approveRequest(ctx(app, "grok-bot", chat, true), id, "allow_once");
    expect(r.items[0]).toMatchObject({ resource: DOB, value: "1980-02-29" });
    expect(app.audit.tail(1)[0]!.entry).toMatchObject({ tool: "approve_request", approval_path: "chat", weak: true });
  });

  it("deny returns not_available", async () => {
    const app = makeApp({ [DOB]: fits });
    const chat = new FakeApprover("chat");
    const id = await pendingDob(app, "grok-bot", chat, true);
    const r = await app.warden.approveRequest(ctx(app, "grok-bot", chat, true), id, "deny");
    expect(r.status).toBe("not_available");
  });

  it("an agent without chat approval cannot approve", async () => {
    const app = makeApp({ [DOB]: fits });
    const id = await pendingDob(app, "codex", new FakeApprover("elicitation"));
    const r = await app.warden.approveRequest(ctx(app, "codex", new FakeApprover("elicitation")), id, "allow_once");
    expect(r.status).toBe("not_available");
  });

  it("an agent cannot approve another agent's request", async () => {
    const app = makeApp({ [DOB]: fits });
    const id = await pendingDob(app, "grok-bot", new FakeApprover("chat"), true);
    app.agents.add("other-bot", { chatApproval: true });
    const r = await app.warden.approveRequest(ctx(app, "other-bot", new FakeApprover("chat"), true), id, "allow_once");
    expect(r.status).toBe("not_available");
  });
});

describe("native approval", () => {
  it("does not let an elicitation approver answer or grant access in native mode", async () => {
    const app = makeApp({ [DOB]: fits });
    const agent = app.agents.add("native-bot", { approvalMode: "native" }).agent;
    const approver = new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [DOB]: "always_allow" as never } }));
    const context = { agent, approver };
    const reply = await app.warden.ask(context, { question: "DOB?", purpose: "Test native approval" });
    expect(reply.items).toEqual([]);
    expect(reply.pending).not.toBeNull();
    expect((await app.warden.checkRequest(context, reply.pending!.request_id)).items).toEqual([]);
    expect(approver.prompts).toEqual([]);
    expect(app.rules.list()).toEqual([]);
    expect(app.audit.tail(1)[0]!.entry).toMatchObject({ approval_path: "chat", weak: true });
  });

  it.each(["deny", "expire"])("rechecks %s before native delivery", async (change) => {
    let now = new Date("2026-10-13T00:00:00Z");
    const app = makeApp({ [DOB]: fits }, () => now);
    const agent = app.agents.add("native-bot", { approvalMode: "native" }).agent;
    const context = { agent, approver: new FakeApprover("chat") };
    const r = await app.warden.ask(context, { question: "DOB?", purpose: "Test native approval" });
    if (change === "deny") app.rules.setOwnerRule(agent.id, DOB, "deny");
    else now = new Date("2026-10-15T00:00:00Z");
    const answer = await app.warden.approveRequest(context, r.pending!.request_id, "allow_once");
    expect(answer.status).toBe("not_available");
    expect(answer.items).toEqual([]);
    expect(app.rules.list().filter((r) => r.source === "grant")).toEqual([]);
  });
});
