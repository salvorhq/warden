import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import type { CallContext } from "../src/core.js";
import type { ApprovalResult, PolicyInput } from "../src/types.js";
import { FakeApprover, makeApp, testConfig } from "./helpers.js";
import { legacyGrant } from "./legacy-grant.js";

const DOB = "vault://person/dob";
const WINES = "vault://preferences/wines";
const fits = { relevance: 0.9, purposeFit: 0.9 };
const absent = { status: "not_available", items: [], pending: null, message: null };
const yes = (answer: "allow_once" = "allow_once") => new FakeApprover("elicitation", (prompt) => ({
  kind: "answered", answers: Object.fromEntries(prompt.items.map((item) => [item.uri, answer])),
}));

function context(app: ReturnType<typeof makeApp>, approver = new FakeApprover("elicitation"), chat = false): CallContext {
  return { agent: app.agents.get("codex") ?? app.agents.add("codex", { chatApproval: chat }).agent, approver };
}

async function pending(app: ReturnType<typeof makeApp>, chat = false): Promise<string> {
  const result = await app.warden.ask(context(app, new FakeApprover(chat ? "chat" : "elicitation"), chat), {
    question: "When was Alex born?", purpose: "Complete the tax form", task_id: "tax-42",
  });
  return result.pending!.request_id;
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function delayedRead(app: ReturnType<typeof makeApp>, resource?: string) {
  const entered = deferred();
  const release = deferred();
  const original = app.vault.read.bind(app.vault);
  vi.spyOn(app.vault, "read").mockImplementation(async (uri) => {
    const value = await original(uri);
    if (resource && uri !== resource) return value;
    entered.resolve();
    await release.promise;
    return value;
  });
  return { entered: entered.promise, release: () => release.resolve() };
}

function failAuditOnce(app: ReturnType<typeof makeApp>) {
  const append = app.audit.append.bind(app.audit);
  return vi.spyOn(app.audit, "append").mockImplementationOnce((entry) => {
    append(entry);
    throw new Error("The disk write failed after append");
  });
}

describe("atomic approval and delivery", () => {
  it.each(["check", "approve", "mixed"])("permits one delivery for concurrent %s calls", async (mode) => {
    const app = makeApp({ [DOB]: fits });
    const id = await pending(app, true);
    const delay = delayedRead(app);
    const check = () => app.warden.checkRequest(context(app, yes()), id);
    const approve = () => app.warden.approveRequest(context(app, new FakeApprover("chat")), id, "allow_once");
    const first = mode === "approve" ? approve() : check();
    const second = mode === "check" ? check() : approve();
    await delay.entered;
    expect(app.db.inTransaction).toBe(false);
    delay.release();
    const results = await Promise.all([first, second]);
    expect(results.flatMap((r) => r.items)).toHaveLength(1);
    expect(app.pending.get(id)!.items[0]!.state).toBe("delivered");
    const audits = app.audit.tail(2).map((r) => r.entry);
    expect(audits.flatMap((e) => e.items).filter((i) => i.outcome === "returned")).toHaveLength(1);
    expect(audits.flatMap((e) => e.items).some((i) => i.ignored_answer === "allow_once")).toBe(true);
    expect(app.audit.verify()).toEqual({ ok: true });
  });

  it.each([
    { first: "deny", second: "allow_once" },
    { first: "allow_once", second: "deny" },
  ] as const)("preserves the first $first answer before a later $second answer", async ({ first, second }) => {
    const app = makeApp({ [DOB]: fits, [WINES]: fits });
    let requestId = "";
    const firstApprover = new FakeApprover("elicitation", (prompt) => {
      requestId = prompt.requestId;
      return { kind: "answered", answers: { [DOB]: first } };
    });
    const delay = delayedRead(app, WINES);
    const firstCall = app.warden.ask(context(app, firstApprover), { question: "DOB and wine?", purpose: "Complete the tax form" });
    await delay.entered;
    expect(app.db.inTransaction).toBe(false);
    const secondPrompt = deferred();
    const secondApprover = new FakeApprover("elicitation", () => {
      secondPrompt.resolve();
      return { kind: "answered", answers: { [DOB]: second } };
    });
    const secondCall = app.warden.checkRequest(context(app, secondApprover), requestId);
    await secondPrompt.promise;
    // Let the second call complete if it bypasses the queue. Only the wine read is delayed.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(app.pending.get(requestId)!.items[0]!.state).toBe("pending");
    delay.release();
    const [firstResult, secondResult] = await Promise.all([firstCall, secondCall]);
    expect(firstResult.items.map((i) => i.resource).sort()).toEqual(first === "deny" ? [WINES] : [DOB, WINES].sort());
    expect(secondResult).toEqual(absent);
    expect(app.rules.find("codex", DOB, "grant")).toBeUndefined();
    const audits = app.audit.tail(2).map((r) => r.entry);
    expect(audits[0]!.items.find((i) => i.resource === DOB)).toMatchObject({ approval: first });
    expect(audits[1]!.items.find((i) => i.resource === DOB)).toMatchObject({ ignored_answer: second });
    expect(app.audit.verify()).toEqual({ ok: true });
  });

  it.each(["initial", "resume"])("rolls back an approval after an audit failure on %s", async (mode) => {
    const app = makeApp({ [DOB]: fits });
    const id = mode === "resume" ? await pending(app) : null;
    failAuditOnce(app);
    const result = mode === "resume"
      ? await app.warden.checkRequest(context(app, yes()), id!)
      : await app.warden.ask(context(app, yes()), { question: "DOB?", purpose: "Tax form" });
    expect(result).toEqual(absent);
    const requestId = id ?? app.audit.tail(1)[0]!.entry.request_id!;
    expect(app.rules.find("codex", DOB, "grant")).toBeUndefined();
    expect(app.pending.get(requestId)!.items[0]!.state).toBe("pending");
    expect(app.audit.tail(1)[0]!.entry.items[0]!.approval).toBeUndefined();
    expect(app.audit.verify()).toEqual({ ok: true });
    const retry = await app.warden.checkRequest(context(app, yes()), requestId);
    expect(retry.items).toHaveLength(1);
    expect(app.rules.find("codex", DOB, "grant")).toBeUndefined();
    expect(app.audit.tail(1)[0]!.entry.items[0]).toMatchObject({ approval: "allow_once", outcome: "returned" });
  });

  it("rolls back a chat answer after an audit failure and accepts the retry", async () => {
    const app = makeApp({ [DOB]: fits });
    const id = await pending(app, true);
    failAuditOnce(app);
    const ctx = context(app, new FakeApprover("chat"));
    expect(await app.warden.approveRequest(ctx, id, "allow_once")).toEqual(absent);
    expect(app.pending.get(id)!.items[0]!.state).toBe("pending");
    expect((await app.warden.approveRequest(ctx, id, "allow_once")).items).toHaveLength(1);
    expect(app.audit.tail(1)[0]!.entry).toMatchObject({ approval_path: "chat", weak: true });
  });

  it("expires an approved item at the deadline after an interrupted delivery", async () => {
    let now = new Date("2026-10-12T12:00:00Z");
    const app = makeApp({ [DOB]: fits }, () => now);
    const id = await pending(app);
    app.pending.answer(id, { [DOB]: "allow_once" });
    failAuditOnce(app);
    expect(await app.warden.checkRequest(context(app), id)).toEqual(absent);
    expect(app.pending.get(id)!.items[0]!.state).toBe("approved_once");
    now = new Date(app.pending.get(id)!.expires_at);
    const approver = yes();
    expect(await app.warden.checkRequest(context(app, approver), id)).toEqual(absent);
    expect(app.pending.get(id)!.items[0]!.state).toBe("expired");
    expect(approver.prompts).toHaveLength(0);
    expect(app.audit.tail(1)[0]!.entry.items[0]!.outcome).toBe("expired");
  });

  it("logs a duplicate deny without replacing the first answer", async () => {
    const app = makeApp({ [DOB]: fits });
    const id = await pending(app, true);
    const ctx = context(app, new FakeApprover("chat"));
    await app.warden.approveRequest(ctx, id, "allow_once");
    expect(await app.warden.approveRequest(ctx, id, "deny")).toEqual(absent);
    expect(app.pending.get(id)!.items[0]!.state).toBe("delivered");
    expect(app.audit.tail(1)[0]!.entry.items[0]).toMatchObject({ ignored_answer: "deny", outcome: "already_delivered" });
  });
});

describe("current authority", () => {
  it("blocks an older approval after an owner deny", async () => {
    const app = makeApp({ [DOB]: fits });
    const id = await pending(app);
    app.pending.answer(id, { [DOB]: "allow_once" });
    app.rules.setOwnerRule("codex", DOB, "deny");
    const read = vi.spyOn(app.vault, "read");
    const approver = yes();
    expect(await app.warden.checkRequest(context(app, approver), id)).toEqual(absent);
    expect(read).not.toHaveBeenCalled();
    expect(approver.prompts).toHaveLength(0);
    expect(app.audit.tail(1)[0]!.entry.items[0]).toMatchObject({ decision: "deny", outcome: "denied", rule_source: "owner-agent" });
  });

  it.each(["initial", "resume"])("rechecks a deny after a delayed prompt on %s", async (mode) => {
    const app = makeApp({ [DOB]: fits, [WINES]: fits });
    const id = mode === "resume" ? await pending(app) : null;
    const entered = deferred();
    const result = deferred<ApprovalResult>();
    const approver = new FakeApprover("elicitation", async () => { entered.resolve(); return result.promise; });
    const call = id
      ? app.warden.checkRequest(context(app, approver), id)
      : app.warden.ask(context(app, approver), { question: "DOB and wine", purpose: "Tax form" });
    await entered.promise;
    app.rules.setOwnerRule("codex", DOB, "deny");
    app.rules.setOwnerRule("codex", WINES, "deny");
    result.resolve({ kind: "answered", answers: { [DOB]: "allow_once" } });
    expect(await call).toEqual(absent);
    expect(app.rules.find("codex", DOB, "grant")).toBeUndefined();
    expect(app.audit.tail(1)[0]!.entry.items.find((i) => i.resource === DOB)).toMatchObject({ outcome: "denied", ignored_answer: "allow_once" });
  });

  it.each(["ask", "request_data", "check", "approve"])("rechecks a deny after a delayed source read on %s", async (mode) => {
    const resumed = mode === "check" || mode === "approve";
    const app = makeApp({ [DOB]: fits, [WINES]: fits });
    const id = resumed ? await pending(app, true) : null;
    const delay = delayedRead(app);
    const call = mode === "ask" ? app.warden.ask(context(app), { question: "Wine?", purpose: "Dinner" }) :
      mode === "request_data" ? app.warden.requestData(context(app), { resource: WINES, purpose: "Dinner" }) :
      mode === "check" ? app.warden.checkRequest(context(app, yes()), id!) :
      app.warden.approveRequest(context(app, new FakeApprover("chat")), id!, "allow_once");
    await delay.entered;
    app.rules.setOwnerRule("codex", DOB, "deny");
    app.rules.setOwnerRule("codex", WINES, "deny");
    delay.release();
    expect(await call).toEqual(absent);
    expect(app.audit.tail(1)[0]!.entry.items.every((i) => i.outcome === "denied")).toBe(true);
  });

  it("expires an approval while its source read is open", async () => {
    let now = new Date("2026-10-12T12:00:00Z");
    const app = makeApp({ [DOB]: fits }, () => now);
    const id = await pending(app);
    const delay = delayedRead(app);
    const call = app.warden.checkRequest(context(app, yes()), id);
    await delay.entered;
    now = new Date(app.pending.get(id)!.expires_at);
    delay.release();
    expect(await call).toEqual(absent);
    expect(app.pending.get(id)!.items[0]!.state).toBe("expired");
    expect(app.rules.find("codex", DOB, "grant")).toBeUndefined();
  });

  it("blocks a token revocation during a source read", async () => {
    const app = makeApp({ [WINES]: fits });
    const ctx = context(app);
    let authorized = true;
    ctx.isAuthorized = () => authorized;
    const delay = delayedRead(app);
    const call = app.warden.ask(ctx, { question: "Wine?", purpose: "Dinner" });
    await delay.entered;
    authorized = false;
    delay.release();
    expect(await call).toEqual(absent);
    expect(app.audit.tail(1)[0]!.entry.status).toBe("not_available");
  });

  it("blocks a cancelled approval and records no answer or grant", async () => {
    const app = makeApp({ [DOB]: fits });
    const controller = new AbortController();
    const approver = new FakeApprover("elicitation", (prompt) => {
      controller.abort();
      return { kind: "answered", answers: { [prompt.items[0]!.uri]: "allow_once" } };
    });
    expect(await app.warden.ask({ ...context(app, approver), signal: controller.signal }, { question: "DOB?", purpose: "Tax" })).toEqual(absent);
    expect(app.rules.find("codex", DOB, "grant")).toBeUndefined();
    const id = app.audit.tail(1)[0]!.entry.request_id!;
    expect(app.pending.get(id)!.items[0]!.state).toBe("pending");
  });
});

describe("hidden denial and request context", () => {
  it.each([false, true])("matches denied and absent responses with an allowed borderline match: %s", async (borderline) => {
    const table = { [DOB]: { relevance: 0.5, purposeFit: 0.9 }, ...(borderline ? { [WINES]: { relevance: 0.5, purposeFit: 0.9 } } : {}) };
    const denied = makeApp(table);
    denied.rules.setOwnerRule("codex", DOB, "deny");
    const missing = makeApp(table);
    missing.vault.clear("person_dob");
    const input = { question: "Details?", purpose: "Complete a form" };
    const a = await denied.warden.ask(context(denied), input);
    const b = await missing.warden.ask(context(missing), input);
    expect(a).toEqual(b);
    expect(a.status).toBe(borderline ? "clarify" : "not_available");
    expect(denied.resolver.lastCatalog.some((m) => m.uri === DOB)).toBe(false);
    expect(denied.audit.tail(1)[0]!.entry.items.find((i) => i.resource === DOB)).toMatchObject({ decision: "deny", outcome: "denied" });
  });

  it("omits a borderline resource denied while the resolver call is open", async () => {
    const app = makeApp({ [DOB]: { relevance: 0.5, purposeFit: 0.9 } });
    const entered = deferred();
    const release = deferred();
    const score = app.resolver.score.bind(app.resolver);
    vi.spyOn(app.resolver, "score").mockImplementation(async (input, catalog) => {
      entered.resolve(); await release.promise; return score(input, catalog);
    });
    const call = app.warden.ask(context(app), { question: "Birth details?", purpose: "Tax" });
    await entered.promise;
    app.rules.setOwnerRule("codex", DOB, "deny");
    release.resolve();
    expect(await call).toEqual(absent);
    expect(app.audit.tail(1)[0]!.entry.items.find((i) => i.resource === DOB)).toMatchObject({ decision: "deny", outcome: "denied" });
  });

  it("gives policy the full input and retains context after a restart", async () => {
    const app = makeApp({ [DOB]: fits });
    const inputs: PolicyInput[] = [];
    const decide = app.policy.decide.bind(app.policy);
    vi.spyOn(app.policy, "decide").mockImplementation((input) => { inputs.push(input); return decide(input); });
    const id = await pending(app);
    expect(inputs[0]).toMatchObject({ agent: "codex", question: "When was Alex born?", purpose: "Complete the tax form", taskId: "tax-42" });
    expect(inputs[0]!.resources.length).toBeGreaterThan(1);
    const restarted = buildApp(testConfig(), app.db, app.resolver);
    const resumedInputs: PolicyInput[] = [];
    const resumedDecide = restarted.policy.decide.bind(restarted.policy);
    vi.spyOn(restarted.policy, "decide").mockImplementation((input) => { resumedInputs.push(input); return resumedDecide(input); });
    const result = await restarted.warden.checkRequest(context(app, yes()), id);
    expect(result.items).toHaveLength(1);
    expect(resumedInputs.every((i) => i.question === "When was Alex born?" && i.purpose === "Complete the tax form" && i.taskId === "tax-42")).toBe(true);
    expect(app.audit.tail(1)[0]!.entry).toMatchObject({ question: "When was Alex born?", purpose: "Complete the tax form", task_id: "tax-42" });
  });

  it("does not let a wildcard deny defeat a specific grant", async () => {
    const app = makeApp({ [DOB]: fits });
    legacyGrant(app.rules, "codex", DOB, "req_prior");
    app.rules.setOwnerRule("*", DOB, "deny");
    expect((await app.warden.ask(context(app), { question: "DOB?", purpose: "Tax" })).items).toHaveLength(1);
  });
});

describe("failure paths", () => {
  it("keeps a pending item for the owner when the resumed session has no form", async () => {
    const app = makeApp({ [DOB]: fits });
    const id = await pending(app);
    expect(await app.warden.checkRequest(context(app, new FakeApprover("none")), id)).toMatchObject({ items: [], pending: { request_id: id } });
    expect(app.pending.get(id)!.items[0]!.state).toBe("pending");
    app.owner.decide(id, "allow_once");
    expect((await app.warden.checkRequest(context(app, new FakeApprover("none")), id)).items).toHaveLength(1);
  });

  it.each(["initial", "resume"])("keeps approval state recoverable after a source failure on %s", async (mode) => {
    const app = makeApp({ [DOB]: fits });
    const id = mode === "resume" ? await pending(app) : null;
    vi.spyOn(app.vault, "read").mockRejectedValueOnce(new Error("Private value: 1980-02-29"));
    const result = id ? await app.warden.checkRequest(context(app, yes()), id) :
      await app.warden.ask(context(app, yes()), { question: "DOB?", purpose: "Tax" });
    expect(result).toEqual(absent);
    const requestId = id ?? app.audit.tail(1)[0]!.entry.request_id!;
    expect(app.pending.get(requestId)!.items[0]!.state).toBe("pending");
    expect(app.rules.find("codex", DOB, "grant")).toBeUndefined();
    expect(JSON.stringify(app.audit.tail(10))).not.toContain("1980-02-29");
    expect((await app.warden.checkRequest(context(app, yes()), requestId)).items).toHaveLength(1);
  });

  it("escalates a missing purpose score", async () => {
    const app = makeApp({ [WINES]: { relevance: 0.9, purposeFit: null } });
    const result = await app.warden.ask(context(app), { question: "Wine?", purpose: "Dinner" });
    expect(result.items).toEqual([]);
    expect(result.pending?.items).toEqual(["The wines Alex likes to drink"]);
  });

  it.each([
    { question: "x".repeat(4001), purpose: "Tax" },
    { question: "DOB?", purpose: "x".repeat(2001) },
    { question: "DOB?", purpose: " " },
    { question: "DOB?", purpose: "Tax", task_id: "x".repeat(201) },
  ])("rejects invalid input before the resolver", async (input) => {
    const app = makeApp({ [DOB]: fits });
    expect(await app.warden.ask(context(app), input)).toEqual(absent);
    expect(app.resolver.calls).toBe(0);
  });
});
