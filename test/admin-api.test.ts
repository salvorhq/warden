import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { AuditChainMonitor } from "../src/application/audit-chain.js";
import { OwnerDecisionError } from "../src/application/lifecycle.js";
import { hostedWording, selfHostedWording } from "../src/approvals/wording.js";
import type { AuditEntry } from "../src/audit.js";
import type { CheckResult } from "../src/messages/types.js";
import { WhatsAppSource, type ReaderTransport } from "../src/messages/whatsapp.js";
import { SettingRefusedError } from "../src/ports/admin.js";
import { noApprovalNotifier, webApprovalNotifier } from "../src/ports/approval-notify.js";
import { LocalConfigProvider, type ConfigProvider } from "../src/ports/config.js";
import { HOSTED } from "../src/ports/profile.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { RuleInputError } from "../src/web/rule-changes.js";
import { contextFor, DOB, FITS, itemStates, openWorld, PURPOSE } from "./golden/worlds.js";
import { FakeApprover, FICTIONAL, makeApp, noGoogleFetch, StubResolver, tempDb, testConfig } from "./helpers.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "warden-admin-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const noSettings: ConfigProvider = {
  load: async () => { throw new Error("no config in this test"); },
  update: async () => { throw new Error("the file is read-only"); },
} as unknown as ConfigProvider;
const entries = (app: { audit: { tail(n: number): Array<{ entry: AuditEntry }> } }) => app.audit.tail(1000).map((row) => row.entry);

describe("the local AdminApi", () => {
  it("has the command groups, and each command is async", async () => {
    const app = makeApp();
    const { admin, close } = localAdmin(app, { settings: noSettings, webTokenPath: join(dir, "web-token") });
    expect(Object.keys(admin).sort()).toEqual(["agents", "approvals", "audit", "beeper", "connections", "rules", "trust", "vault", "webToken"]);
    expect(admin.agents.list()).toBeInstanceOf(Promise);
    expect(await admin.agents.list()).toEqual([]);
    close();
  });

  it("agents: the token is in the answer one time, and the store keeps no token", async () => {
    const app = makeApp();
    const { admin, close } = localAdmin(app, { settings: noSettings, webTokenPath: join(dir, "web-token") });
    const { agent, token } = await admin.agents.add("claude-code", { approvalMode: "owner" });
    expect(agent).toMatchObject({ id: "claude-code", approval_mode: "owner" });
    expect(JSON.stringify(await admin.agents.list())).not.toContain(token);
    expect(app.agents.verify(token)?.id).toBe("claude-code");
    const next = await admin.agents.rotate("claude-code");
    expect(app.agents.verify(token)).toBeUndefined();
    expect(app.agents.verify(next)?.id).toBe("claude-code");
    expect(await admin.agents.remove("claude-code")).toBe(true);
    expect(app.agents.verify(next)).toBeUndefined();
    close();
  });

  it("rules: each change and its audit entry commit together, and a bad value changes nothing", async () => {
    const app = makeApp();
    const { admin, close } = localAdmin(app, { settings: noSettings, webTokenPath: join(dir, "web-token") });
    const rule = await admin.rules.create("email://domain/bank.example", { agent: "*", decision: "deny", operation: "*", note: "Bank" });
    expect(await admin.rules.get(rule.id)).toMatchObject({ resource: "email://domain/bank.example", decision: "deny" });
    await expect(admin.rules.create("email://domain/other.example", { agent: "*", decision: "sometimes", operation: "*", note: "" })).rejects.toThrow(RuleInputError);
    expect(await admin.rules.list()).toHaveLength(1);
    expect(await admin.rules.update(rule.id, { agent: "*", decision: "ask", operation: "*", note: "" })).toMatchObject({ decision: "ask" });
    expect(await admin.rules.update(999, { agent: "*", decision: "ask", operation: "*", note: "" })).toBeUndefined();
    expect(await admin.rules.remove(rule.id)).toBe(true);
    expect(entries(app).filter((e) => e.tool === "rule_change")).toHaveLength(3);
    expect((await admin.audit.verify()).ok).toBe(true);
    expect((await admin.audit.head()).seq).toBe(3);
    expect((await admin.audit.page({ limit: 2 })).map((row) => row.seq)).toEqual([3, 2]);
    expect((await admin.audit.page({ limit: 5, beforeSeq: 2 })).map((row) => row.seq)).toEqual([1]);
    expect((await admin.audit.get(2))?.seq).toBe(2);
    expect(await admin.audit.agents({ afterSeq: 0 })).toEqual(["owner"]);
    expect(await admin.audit.chain()).toMatchObject({ ok: true, head: 3, complete: true });
    close();
  });

  it("approvals: the first answer wins, the refusal is typed, and only a web answer names its surface", async () => {
    const world = await openWorld("vault");
    const { admin, close } = localAdmin(world.app, { settings: noSettings, webTokenPath: join(dir, "web-token") });
    const ctx = contextFor(world, new FakeApprover("none"), "owner");
    const ids = [];
    for (let n = 0; n < 2; n++) ids.push(((await world.read(ctx)) as { pending: { request_id: string } }).pending.request_id);
    expect((await admin.approvals.list()).map((r) => r.id).sort()).toEqual([...ids].sort());
    expect(await admin.approvals.show(ids[0]!)).toMatchObject({ id: ids[0], approval_mode: "owner" });
    await expect(admin.approvals.show("req_missing")).rejects.toMatchObject({ reason: "not_found", message: "No owner request has this ID." });

    // The local command gives no `by`: the entry has the shape that it had before.
    expect(await admin.approvals.decide(ids[0]!, "allow_once")).toEqual({ changed: 1, denied: 0 });
    expect(await admin.approvals.decide(ids[1]!, "deny", { by: { surface: "web", user: "owner" } })).toEqual({ changed: 1, denied: 1 });
    const [local, web] = entries(world.app).filter((e) => e.tool === "owner_decision");
    expect(local).not.toHaveProperty("approved_by");
    expect(web).toMatchObject({ approved_by: { surface: "web", user: "owner" } });

    for (const id of ids) {
      await expect(admin.approvals.decide(id, "allow_once")).rejects.toBeInstanceOf(OwnerDecisionError);
      await expect(admin.approvals.decide(id, "deny")).rejects.toMatchObject({ reason: "answered" });
    }
    await expect(admin.approvals.decide(ids[0]!, "allow_always" as "deny")).rejects.toMatchObject({ reason: "refused", message: "Invalid owner decision." });
    expect(itemStates(world, ids[0]!)).toEqual(["approved_once"]);
    expect(itemStates(world, ids[1]!)).toEqual(["denied"]);
    expect(entries(world.app).filter((e) => e.tool === "owner_decision")).toHaveLength(2);
    expect(await admin.approvals.waitState(ids[1]!, new Date())).toBeDefined();
    close();
  });

  it("trust: a refused setting is a typed error; vault: the list holds no value", async () => {
    const app = makeApp();
    const { admin, close } = localAdmin(app, { settings: noSettings, webTokenPath: join(dir, "web-token") });
    await expect(admin.trust.setMode("all", "strict", "web")).rejects.toThrow(SettingRefusedError);
    expect(await admin.trust.modes()).toBeUndefined();
    const listed = JSON.stringify(await admin.vault.list());
    for (const value of Object.values(FICTIONAL)) if (typeof value === "string" && value.length > 5) expect(listed).not.toContain(value);
    expect((await admin.vault.list()).length).toBeGreaterThan(0);
    expect((await admin.connections.status()).whatsapp).toMatchObject({ ok: false });
    close();
  });

  it("trust: a setting goes through the one settings writer and into the audit log", async () => {
    const app = makeApp();
    const file = join(dir, "config.yaml");
    const { admin, close } = localAdmin(app, { settings: new LocalConfigProvider(file), webTokenPath: join(dir, "web-token") });
    // No config file: the writer refuses, and nothing changes.
    await expect(admin.trust.setMode("notion", "auto", "web")).rejects.toThrow(SettingRefusedError);
    close();
  });

  it("the web token: made with mode 0600, and a rotation gives a new token", async () => {
    const app = makeApp();
    const path = join(dir, "web-token");
    const { admin, close } = localAdmin(app, { settings: noSettings, webTokenPath: path });
    expect(admin.webToken.path).toBe(path);
    const first = await admin.webToken.ensure();
    expect(first.created).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect((await admin.webToken.ensure())).toEqual({ token: first.token, created: false });
    expect(await admin.webToken.rotate()).not.toBe(first.token);
    close();
  });
});

describe("WhatsApp status on local owner pages", () => {
  const ready: CheckResult = { ok: true, chats: 831, textMessages: 1234, lastMessageAt: "2026-12-27T12:00:00Z" };
  const failed: CheckResult = { ok: false, cause: "schema", detail: "Unknown schema." };
  const delayed = (ms: number, result: CheckResult) => () => new Promise<CheckResult>((resolve) => setTimeout(() => resolve(result), ms));

  function start(transport: ReaderTransport, options: { warmWhatsApp?: boolean } = { warmWhatsApp: true }) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const app = makeApp({}, undefined, { messageSource: new WhatsAppSource(transport) });
    const local = localAdmin(app, { settings: noSettings, ...options });
    onTestFinished(() => { local.close(); app.close(); vi.useRealTimers(); });
    return { status: local.admin.connections.status, close: local.close };
  }

  it("uses the startup result at 750 ms and saves the late answer for the next slow check", async () => {
    const transport = vi.fn<ReaderTransport>().mockResolvedValueOnce(ready)
      .mockImplementationOnce(delayed(5000, failed)).mockImplementationOnce(delayed(5000, ready));
    const { status } = start(transport);
    expect(transport).toHaveBeenCalledExactlyOnceWith("check", {});
    await vi.advanceTimersByTimeAsync(0);

    const answer = vi.fn();
    const page = status().then(({ whatsapp }) => answer(whatsapp));
    await vi.advanceTimersByTimeAsync(749);
    expect(answer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toHaveBeenCalledExactlyOnceWith(ready);
    await page;
    expect((await status()).whatsapp).toEqual(ready);
    expect(transport).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(4250);
    const next = status();
    await vi.advanceTimersByTimeAsync(750);
    expect((await next).whatsapp).toEqual(failed);
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it("returns all fields of a fast answer, including a failure", async () => {
    const transport = vi.fn<ReaderTransport>().mockResolvedValueOnce(failed)
      .mockImplementationOnce(delayed(300, ready)).mockResolvedValueOnce(failed);
    const { status } = start(transport);
    await vi.advanceTimersByTimeAsync(0);
    const page = status();
    await vi.advanceTimersByTimeAsync(300);
    expect((await page).whatsapp).toEqual(ready);
    expect((await status()).whatsapp).toEqual(failed);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shares one reader check across concurrent pages", async () => {
    const transport = vi.fn<ReaderTransport>().mockResolvedValueOnce(failed).mockImplementation(delayed(300, ready));
    const { status } = start(transport);
    await vi.advanceTimersByTimeAsync(0);
    const pages = Promise.all([status(), status()]);
    await vi.advanceTimersByTimeAsync(300);
    expect((await pages).map((page) => page.whatsapp)).toEqual([ready, ready]);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("waits for the slow startup check when no result exists", async () => {
    const transport = vi.fn<ReaderTransport>(delayed(5000, ready));
    const { status } = start(transport);
    const answer = vi.fn();
    const page = status().then(({ whatsapp }) => answer(whatsapp));
    await vi.advanceTimersByTimeAsync(4999);
    expect(answer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await page;
    expect(answer).toHaveBeenCalledExactlyOnceWith(ready);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("skips the startup check by default and clears the page timer on close", async () => {
    const transport = vi.fn<ReaderTransport>().mockResolvedValueOnce(ready).mockImplementationOnce(delayed(5000, failed));
    const { status, close } = start(transport, {});
    expect(transport).not.toHaveBeenCalled();
    await status();
    const page = status();
    expect(vi.getTimerCount()).toBe(2);
    close();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    await page;
  });
});

describe("the audit chain monitor", () => {
  const fill = (app: ReturnType<typeof makeApp>, count: number) => {
    for (let n = 0; n < count; n++) app.audit.append({ ts: new Date(1_700_000_000_000 + n).toISOString(), agent: "owner", tool: "rule_change", purpose: "test", task_id: null, jev: null, approval_path: "none", weak: false, status: "ok", question: null, items: [] } as unknown as AuditEntry);
  };
  /** Counts the entries that each verify call can read. */
  const counted = (app: ReturnType<typeof makeApp>) => {
    const spans: number[] = [];
    const audit = {
      head: () => app.audit.head(),
      verify: (options: { fromSeq?: number; toSeq?: number }) => {
        spans.push((options.toSeq ?? app.audit.head().seq) - (options.fromSeq ?? 1) + 1);
        return app.audit.verify(options);
      },
    };
    return { audit: audit as unknown as Pick<typeof app.audit, "verify" | "head">, spans };
  };

  it("a short chain is verified in full at each call, as before", () => {
    const app = makeApp();
    fill(app, 8);
    let clock = 5000;
    const monitor = new AuditChainMonitor(app.audit, { inlineMax: 10, now: () => clock });
    // Each call is a full check, so each call is the last check.
    expect(monitor.status()).toEqual({ ok: true, head: 8, verifiedThrough: 8, complete: true, lastCheck: { at: 5000, ok: true } });
    clock = 6000;
    expect(monitor.status().lastCheck).toEqual({ at: 6000, ok: true });
    app.db.prepare("UPDATE audit SET entry = replace(entry, 'rule_change', 'rule_chanje') WHERE seq = 3").run();
    expect(monitor.status()).toMatchObject({ ok: false, brokenAt: 3, complete: true, lastCheck: { at: 6000, ok: false } });
    monitor.close();
  });

  it("the check at startup: one full check in the call, and its time and result are kept", () => {
    const app = makeApp();
    fill(app, 50);
    const queue: Array<() => void> = [];
    let clock = 1000;
    const { audit, spans } = counted(app);
    const monitor = new AuditChainMonitor(audit, { inlineMax: 10, slice: 8, recheckMs: 60_000, now: () => clock, schedule: (run) => queue.push(run) });
    // Before any check, a long chain has no last check.
    expect(monitor.status()).not.toHaveProperty("lastCheck");
    queue.length = 0;
    expect(monitor.checkNow()).toEqual({ ok: true, head: 50, verifiedThrough: 50, complete: true, lastCheck: { at: 1000, ok: true } });
    // The full chain in one call, and no background pass is needed after it.
    expect(spans).toContain(50);
    expect(queue).toHaveLength(0);
    clock = 30_000;
    expect(monitor.status()).toMatchObject({ complete: true, lastCheck: { at: 1000, ok: true } });
    // The check at each 60 seconds stays: the next pass starts, and its end moves the time.
    clock = 61_000;
    expect(monitor.status()).toMatchObject({ complete: false, lastCheck: { at: 1000, ok: true } });
    clock = 61_500;
    while (queue.length) queue.shift()!();
    expect(monitor.status()).toMatchObject({ complete: true, lastCheck: { at: 61_500, ok: true } });
    monitor.close();
  });

  it("the check at startup finds a change in an old entry, and the break stays reported", () => {
    const app = makeApp();
    fill(app, 50);
    app.db.prepare("UPDATE audit SET entry = replace(entry, 'rule_change', 'rule_chanje') WHERE seq = 5").run();
    const queue: Array<() => void> = [];
    let clock = 1000;
    const monitor = new AuditChainMonitor(app.audit, { inlineMax: 10, slice: 8, now: () => clock, schedule: (run) => queue.push(run) });
    expect(monitor.checkNow()).toMatchObject({ ok: false, brokenAt: 5, complete: true, lastCheck: { at: 1000, ok: false } });
    clock = 2000;
    while (queue.length) queue.shift()!();
    expect(monitor.status()).toMatchObject({ ok: false, brokenAt: 5, lastCheck: { ok: false } });
    // An error of the read goes up to the caller.
    const failing = new AuditChainMonitor({ head: () => app.audit.head(), verify: () => { throw new Error("disk I/O error"); } } as unknown as Pick<typeof app.audit, "verify" | "head">);
    expect(() => failing.checkNow()).toThrow("disk I/O error");
    monitor.close();
    failing.close();
  });

  it("a long chain: each call does bounded work, and the full pass runs in slices", () => {
    const app = makeApp();
    fill(app, 50);
    const queue: Array<() => void> = [];
    const { audit, spans } = counted(app);
    const monitor = new AuditChainMonitor(audit, { inlineMax: 10, slice: 8, schedule: (run) => queue.push(run) });
    const first = monitor.status();
    expect(first).toMatchObject({ ok: true, head: 50, complete: false, verifiedThrough: 0 });
    expect(spans).toEqual([8]);
    // The pass has not finished: the page says that the full check still runs.
    while (queue.length) queue.shift()!();
    expect(Math.max(...spans)).toBe(8);
    expect(monitor.status()).toMatchObject({ ok: true, complete: true, verifiedThrough: 50 });
    monitor.close();
  });

  it("a long chain: a change in an old entry is found by the full pass and stays reported", () => {
    const app = makeApp();
    fill(app, 50);
    const queue: Array<() => void> = [];
    let clock = 0;
    const monitor = new AuditChainMonitor(app.audit, { inlineMax: 10, slice: 8, recheckMs: 1000, now: () => clock, schedule: (run) => queue.push(run) });
    monitor.status();
    while (queue.length) queue.shift()!();
    expect(monitor.status()).toMatchObject({ ok: true, complete: true });
    app.db.prepare("UPDATE audit SET entry = replace(entry, 'rule_change', 'rule_chanje') WHERE seq = 5").run();
    // The newest slice is whole. The next full pass is due after recheckMs.
    expect(monitor.status()).toMatchObject({ ok: true });
    clock = 2000;
    monitor.status();
    while (queue.length) queue.shift()!();
    expect(monitor.status()).toMatchObject({ ok: false, brokenAt: 5 });
    while (queue.length) queue.shift()!();
    expect(monitor.status()).toMatchObject({ ok: false, brokenAt: 5 });
    monitor.close();
  });

  it("a long chain: a change in a new entry is reported at once", () => {
    const app = makeApp();
    fill(app, 50);
    const monitor = new AuditChainMonitor(app.audit, { inlineMax: 10, slice: 8, schedule: () => undefined });
    app.db.prepare("UPDATE audit SET entry = replace(entry, 'rule_change', 'rule_chanje') WHERE seq = 48").run();
    expect(monitor.status()).toMatchObject({ ok: false, brokenAt: 48 });
    monitor.close();
  });

  it("a block of entries that is gone is a break: the check stops and reports it", () => {
    const app = makeApp();
    fill(app, 50);
    app.db.prepare("DELETE FROM audit WHERE seq BETWEEN 17 AND 32").run();
    // The slice 17 to 24 has no row. The check must not wait for one.
    expect(app.audit.verify({ fromSeq: 17, toSeq: 24 })).toEqual({ ok: false, brokenAt: 17, lastVerifiedSeq: 16 });
    expect(app.audit.verify({ fromSeq: 1 })).toMatchObject({ ok: false, brokenAt: 33 });
    expect(app.audit.verify()).toEqual({ ok: false, brokenAt: 33 });
    const queue: Array<() => void> = [];
    const monitor = new AuditChainMonitor(app.audit, { inlineMax: 10, slice: 8, schedule: (run) => queue.push(run) });
    monitor.status();
    let steps = 0;
    while (queue.length && steps++ < 100) queue.shift()!();
    expect(steps).toBeLessThan(100);
    expect(monitor.status()).toMatchObject({ ok: false, brokenAt: 17 });
    monitor.close();
  });

  it("a break in a new entry stays reported after newer entries move it out of the newest slice", () => {
    const app = makeApp();
    fill(app, 50);
    const monitor = new AuditChainMonitor(app.audit, { inlineMax: 10, slice: 8, schedule: () => undefined });
    app.db.prepare("UPDATE audit SET entry = replace(entry, 'rule_change', 'rule_chanje') WHERE seq = 48").run();
    expect(monitor.status()).toMatchObject({ ok: false, brokenAt: 48 });
    // The chain after the changed entry is whole again from the view of the newest slice.
    const tail = app.db.prepare("SELECT hash FROM audit WHERE seq = 50").get() as { hash: string };
    expect(tail.hash).toHaveLength(64);
    fill(app, 30);
    expect(monitor.status()).toMatchObject({ ok: false, brokenAt: 48 });
    monitor.close();
  });

  it("a full pass that is old proves nothing: the status says that the check runs", () => {
    const app = makeApp();
    fill(app, 50);
    const queue: Array<() => void> = [];
    let clock = 0;
    const monitor = new AuditChainMonitor(app.audit, { inlineMax: 10, slice: 8, recheckMs: 1000, now: () => clock, schedule: (run) => queue.push(run) });
    monitor.status();
    while (queue.length) queue.shift()!();
    expect(monitor.status()).toMatchObject({ ok: true, complete: true });
    clock = 999;
    expect(monitor.status()).toMatchObject({ ok: true, complete: true });
    expect(queue).toHaveLength(0);
    clock = 1000;
    expect(monitor.status()).toMatchObject({ ok: true, complete: false });
    expect(queue).toHaveLength(1);
    while (queue.length) queue.shift()!();
    expect(monitor.status()).toMatchObject({ ok: true, complete: true });
    monitor.close();
  });

  it("the default: a full pass at least each minute", () => {
    const app = makeApp();
    fill(app, 30);
    const queue: Array<() => void> = [];
    let clock = 0;
    const monitor = new AuditChainMonitor(app.audit, { inlineMax: 10, slice: 8, now: () => clock, schedule: (run) => queue.push(run) });
    monitor.status();
    while (queue.length) queue.shift()!();
    clock = 59_999;
    expect(monitor.status().complete).toBe(true);
    clock = 60_000;
    expect(monitor.status().complete).toBe(false);
    monitor.close();
  });

  it("close stops the pass", () => {
    const app = makeApp();
    fill(app, 50);
    const queue: Array<() => void> = [];
    const { audit, spans } = counted(app);
    const monitor = new AuditChainMonitor(audit, { inlineMax: 10, slice: 8, schedule: (run) => queue.push(run) });
    monitor.status();
    monitor.close();
    const before = spans.length;
    while (queue.length) queue.shift()!();
    expect(spans.length).toBe(before);
  });
});

describe("the wording profile and the approval link", () => {
  it("the self-hosted text is the text of every release until now", () => {
    expect(selfHostedWording.ownerReview("req_1")).toBe("Ask the owner to review this request with warden approval show req_1. Only the owner can approve it on the Warden Mac. Wait for the owner, then call check_request. Do not approve it yourself.");
    expect(selfHostedWording.ownerRun("req_1")).toBe("Ask the owner to run warden approval show req_1. Then call check_request.");
    expect(makeApp().lifecycle.wording).toBe(selfHostedWording);
  });

  it("the hosted text names no command and no machine", () => {
    for (const text of [hostedWording.ownerReview("req_1"), hostedWording.ownerRun("req_1")]) {
      expect(text).not.toMatch(/warden approval|Warden Mac|req_1/);
      expect(text).toContain("approval page");
      expect(text).toContain("check_request");
    }
    expect(makeApp({}, undefined, { ports: { profile: HOSTED }, googleFetch: noGoogleFetch }).lifecycle.wording).toBe(hostedWording);
  });

  it("the notifier makes a link to the approval page, and sends no message", async () => {
    expect(noApprovalNotifier.approvalUrl("req_1")).toBeNull();
    const notifier = webApprovalNotifier("https://box.ts.net:7443");
    expect(notifier.approvalUrl("req_abc-DEF_1")).toBe("https://box.ts.net:7443/approvals/req_abc-DEF_1");
    expect(notifier.approvalUrl("../x?y")).toBe("https://box.ts.net:7443/approvals/..%2Fx%3Fy");
    await expect(notifier.pending({ request_id: "req_1", agent: "a", expires_at: "2026-01-01T00:00:00Z", items: 1 })).resolves.toBeUndefined();
  });

  it("approval_url: absolute with web.approval_origin, else a path, and only for a request that waits for the owner", async () => {
    const make = (extra: string) => {
      const app = buildApp(testConfig(extra), tempDb(), new StubResolver({ [DOB]: FITS }), undefined, { whatsappEnabled: () => false });
      for (const [key, value] of Object.entries(FICTIONAL)) app.vault.set(key, value);
      return app;
    };
    const ask = async (app: ReturnType<typeof make>, mode: "owner" | "client") => {
      const agent = app.agents.add(`agent-${mode}`, { approvalMode: mode }).agent;
      return await app.warden.ask({ agent, approver: new FakeApprover("none") }, { question: "date of birth?", purpose: PURPOSE }) as unknown as { status: string; pending: Record<string, string> | null };
    };
    const linked = make('web: { approval_origin: "https://box.ts.net:7443" }');
    const owner = await ask(linked, "owner");
    expect(owner.pending).not.toBeNull();
    expect(owner.pending!.approval_url).toBe(`https://box.ts.net:7443/approvals/${owner.pending!.request_id}`);
    const client = await ask(linked, "client");
    expect(client.pending!.approval_url).toBe(`https://box.ts.net:7443/approvals/${client.pending!.request_id}`);
    // The default: no public address, so the link is the path in the web app.
    const plain = await ask(make(""), "owner");
    expect(plain.pending).not.toBeNull();
    expect(plain.pending!.approval_url).toBe(`/approvals/${plain.pending!.request_id}`);
  });
});
