import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteAuditLog, type AuditEntry } from "../src/audit.js";
import type { App } from "../src/app.js";
import { PendingStore } from "../src/pending.js";
import { groupActivity, groupTag, resultTag, waitLookup } from "../src/web/activity.js";
import { ensureWebToken } from "../src/web/auth.js";
import { overviewPage } from "../src/web/overview.js";
import { auditEntryPage, auditPage } from "../src/web/pages.js";
import { startWeb } from "../src/web/server.js";
import { makeApp, tempDb } from "./helpers.js";

// an approval that expires with no answer is not "waiting" any more. Fictional data only.

const DAY = 86_400_000;
const DOB = "vault://person/dob";
const items = [{ uri: DOB, description: "Alex's date of birth", reason: "rule: ask (default)" }];
const fits = { relevance: 0.95, purposeFit: 0.95 };

const pendingEntry = (ts: string, request_id: string | null, tool: AuditEntry["tool"] = "ask"): AuditEntry => ({
  ts, agent: "demo-agent", tool, question: "When was Alex born?", purpose: "Fill in a form", task_id: null, jev: null,
  items: [{ resource: DOB, rule: "default", decision: "ask", outcome: "pending" }], approval_path: "owner", weak: false, status: "pending", request_id,
});

describe("PendingStore expiry audit", () => {
  it("writes one request_expired entry when it applies the expiry, and the hash chain holds", () => {
    let now = new Date("2026-11-01T12:00:00Z");
    const db = tempDb();
    const audit = new SqliteAuditLog(db);
    const store = new PendingStore(db, () => now, audit);
    const req = store.create({ agent: "demo-agent", approvalMode: "owner", question: "q", purpose: "Fill in a form", taskId: "form-1", items }, 24);
    expect(store.waitState(req.id)).toBe("waiting");
    expect(store.get(req.id)!.items[0]!.state).toBe("pending");
    expect(audit.tail(10)).toHaveLength(0);
    now = new Date("2026-11-02T12:00:00Z");
    // Read only: waitState sees the expiry but changes nothing.
    expect(store.waitState(req.id)).toBe("expired");
    expect(audit.tail(10)).toHaveLength(0);
    expect(store.get(req.id)!.items[0]!.state).toBe("expired");
    store.get(req.id);
    const rows = audit.tail(10);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.entry).toMatchObject({ tool: "request_expired", agent: "demo-agent", request_id: req.id, task_id: "form-1", status: "expired",
      ts: "2026-11-02T12:00:00.000Z", note: "Expired at 2026-11-02T12:00:00.000Z",
      items: [{ resource: DOB, rule: "approval expiry", decision: "ask", outcome: "expired" }] });
    expect(audit.verify()).toEqual({ ok: true });
    expect(store.waitState(req.id)).toBe("expired");
  });

  it("writes nothing for a request that was answered before it expired", () => {
    let now = new Date("2026-11-01T12:00:00Z");
    const db = tempDb();
    const audit = new SqliteAuditLog(db);
    const store = new PendingStore(db, () => now, audit);
    const req = store.create({ agent: "demo-agent", question: "q", purpose: "p", taskId: null, items }, 24);
    store.answer(req.id, { [DOB]: "deny" });
    now = new Date("2026-11-03T12:00:00Z");
    store.get(req.id);
    expect(audit.tail(10)).toHaveLength(0);
    expect(store.waitState(req.id)).toBe("settled");
  });

  it("fails closed: when the audit append fails, the expiry rolls back and the error goes up", () => {
    let now = new Date("2026-11-01T12:00:00Z");
    const db = tempDb();
    const store = new PendingStore(db, () => now, { append: () => { throw new Error("audit is down"); } });
    const req = store.create({ agent: "demo-agent", question: "q", purpose: "p", taskId: null, items }, 24);
    now = new Date("2026-11-02T12:00:01Z");
    expect(() => store.get(req.id)).toThrow("audit is down");
    expect(() => store.answer(req.id, { [DOB]: "allow_once" })).toThrow("audit is down");
    const state = db.prepare("SELECT state FROM pending_items WHERE request_id = ?").get(req.id) as { state: string };
    expect(state.state).toBe("pending");
    // The read-only view still says expired, so the pages never show it as waiting.
    expect(store.waitState(req.id)).toBe("expired");
  });
});

describe("expiry event time", () => {
  it("keeps ts as the write time and the real expiry time in expired_at, and Activity shows the expiry time", () => {
    let now = new Date("2026-11-01T12:00:00Z");
    const db = tempDb();
    const audit = new SqliteAuditLog(db);
    const store = new PendingStore(db, () => now, audit);
    const req = store.create({ agent: "demo-agent", approvalMode: "owner", question: "q", purpose: "Fill in a form", taskId: null, items }, 24);
    // Nothing reads the request for 5 days after it expired. Then a read applies the expiry.
    now = new Date("2026-11-07T12:00:00Z");
    store.get(req.id);
    const [row] = audit.tail(10);
    expect(row!.entry).toMatchObject({ tool: "request_expired", ts: "2026-11-07T12:00:00.000Z", expired_at: req.expires_at, note: `Expired at ${req.expires_at}` });
    expect(req.expires_at).toBe("2026-11-02T12:00:00.000Z");
    expect(audit.verify()).toEqual({ ok: true });
    const stored = db.prepare("SELECT ts FROM audit WHERE seq = ?").get(row!.seq) as { ts: string };
    expect(stored.ts).toBe("2026-11-07T12:00:00.000Z");

    const at = Date.parse("2026-11-11T12:00:00Z");
    const rows = audit.tail(10).reverse();
    const page = auditPage(rows, { kind: "all", agent: "", limit: 100, view: "flat" }, ["demo-agent"], { ok: true }, at).html;
    // The row shows the expiry time (9 days ago, so a date), not the write time (4 days ago).
    expect(page).toContain('<time datetime="2026-11-02T12:00:00.000Z"');
    expect(page).not.toContain("4 days ago");
    const detail = auditEntryPage(row!.seq, row!.entry, at).html;
    expect(detail).toMatch(/<dt>Expired<\/dt><dd><time datetime="2026-11-02T12:00:00.000Z" data-full>/);
    expect(detail).toMatch(/<dt>Recorded<\/dt><dd><time datetime="2026-11-07T12:00:00.000Z" data-full>/);
    expect(detail).not.toContain("<dt>When</dt>");
    // The raw ISO note is hidden: Expired and Recorded already show the times.
    expect(detail).not.toContain("Expired at 2026-11-02T12:00:00.000Z");
    expect(detail).not.toContain('<p class="muted">');
  });

  it("an older expiry entry without expired_at keeps the write time", () => {
    const at = Date.parse("2026-11-11T12:00:00Z");
    const entry: AuditEntry = { ...pendingEntry("2026-11-07T12:00:00.000Z", "req_old"), tool: "request_expired", status: "expired",
      items: [{ resource: DOB, rule: "approval expiry", decision: "ask", outcome: "expired" }] };
    const detail = auditEntryPage(1, entry, at).html;
    expect(detail).toContain("<dt>When</dt>");
    expect(detail).toContain('<time datetime="2026-11-07T12:00:00.000Z" title=');
  });

  it("hides the raw expiry note when expired_at is shown, and formats it when it is not", () => {
    const at = Date.parse("2026-11-11T12:00:00Z");
    const base: AuditEntry = { ...pendingEntry("2026-11-07T12:00:00.000Z", "req_colour"), tool: "request_expired", status: "expired",
      expired_at: "2026-11-05T16:39:45.643Z", note: "Expired at 2026-11-05T16:39:45.643Z",
      items: [{ resource: DOB, rule: "approval expiry", decision: "ask", outcome: "expired" }] };
    const withTime = auditEntryPage(1, base, at).html;
    expect(withTime).toMatch(/<dt>Expired<\/dt><dd><time datetime="2026-11-05T16:39:45.643Z" data-full>/);
    expect(withTime).toMatch(/<dt>Recorded<\/dt><dd><time datetime="2026-11-07T12:00:00.000Z" data-full>/);
    expect(withTime).not.toContain("Expired at 2026-11-05T16:39:45.643Z");
    expect(withTime).not.toContain('<p class="muted">');

    const without = auditEntryPage(1, { ...base, expired_at: undefined, note: "Expired at 2026-11-07T12:00:00.000Z" }, at).html;
    expect(without).toContain("<dt>When</dt>");
    expect(without).toMatch(/<p class="muted">Expired at <time datetime="2026-11-07T12:00:00.000Z" data-full>/);
    expect(without).not.toMatch(/<p class="muted">Expired at 2026-11-07T12:00:00.000Z/);
    // A note that is not the raw expiry line still shows.
    const other = auditEntryPage(1, { ...base, expired_at: undefined, note: "source_unavailable" }, at).html;
    expect(other).toContain('<p class="muted">source_unavailable</p>');
  });
});

describe("waiting count and tags", () => {
  const now = Date.parse("2026-11-11T12:00:00Z");
  function setup() {
    let clock = new Date(now - 9 * DAY);
    const db = tempDb();
    const audit = new SqliteAuditLog(db);
    const store = new PendingStore(db, () => clock, audit);
    // still open after 9 days (a 14-day TTL).
    const open = store.create({ agent: "demo-agent", approvalMode: "owner", question: "q", purpose: "p", taskId: null, items }, 14 * 24);
    clock = new Date(now - 10 * DAY);
    // Expired 9 days ago (a 24-hour TTL). No expiry entry in the log yet: nothing read it since.
    const gone = store.create({ agent: "demo-agent", approvalMode: "owner", question: "q", purpose: "p", taskId: null, items }, 24);
    const audit2: Array<{ seq: number; entry: AuditEntry }> = [
      { seq: 1, entry: pendingEntry(new Date(now - 10 * DAY).toISOString(), gone.id) },
      { seq: 2, entry: pendingEntry(new Date(now - 9 * DAY).toISOString(), open.id) },
      // An older entry with no request on file: the TTL decides. 24 hours old or more is expired.
      { seq: 3, entry: pendingEntry(new Date(now - 3 * DAY).toISOString(), null) },
      { seq: 4, entry: pendingEntry(new Date(now - 60_000).toISOString(), null) },
    ];
    clock = new Date(now);
    return { store, open, gone, audit: audit2, wait: waitLookup(store, 24, now) };
  }
  const overview = (audit: Array<{ seq: number; entry: AuditEntry }>, wait: ReturnType<typeof waitLookup>, approvals: ReturnType<PendingStore["listOwner"]> = []) => overviewPage({
    connectors: (["gmail", "google-calendar", "google-drive", "notion", "granola", "whatsapp"] as const).map((id) => ({ id, state: "off" as const })),
    attention: { google: [], other: 0 }, audit, wait, approvals, clientPending: 0, rules: 0, agents: 1,
  }, now).html;

  it("counts a still-open request older than 7 days, and never an expired one", () => {
    const { store, audit, wait, open } = setup();
    const approvals = store.listOwner({ readOnly: true });
    const body = overview(audit, wait, approvals);
    // The recent audit entry with no request ID cannot be answered.
    expect(body).toContain("1 request waits for you.</span>");
    expect(body).toMatch(/<strong>1<\/strong><span class="stat-label">Pending approvals<\/span>/);
    expect(body).toContain(`href="/approvals/${open.id}">Review request`);
    expect(overview([], wait, approvals)).toContain("1 request waits for you.</span>");
  });

  it("an expired request alone says Nothing waits", () => {
    const { audit, wait } = setup();
    const body = overview([audit[0]!], wait);
    expect(body).toContain("Nothing waits for you.");
    expect(body).toMatch(/<strong>0<\/strong><span class="stat-label">Pending approvals<\/span>/);
  });

  it("tags an expired request Expired, also in a group with later entries", () => {
    const { audit, wait, gone, open } = setup();
    expect(resultTag(audit[0]!.entry, wait)).toEqual({ text: "Expired", tone: "" });
    expect(resultTag(audit[1]!.entry, wait)).toEqual({ text: "Waiting for you", tone: "ask" });
    expect(resultTag(audit[2]!.entry, wait)).toEqual({ text: "Expired", tone: "" });
    // A later check_request that still said "pending" does not make the group wait again.
    const later = pendingEntry(new Date(now - 10 * DAY + 3_600_000).toISOString(), gone.id, "check_request");
    const groups = groupActivity([{ seq: 5, entry: later }, ...[...audit].reverse()]);
    const goneGroup = groups.find((g) => g[0]!.entry.request_id === gone.id)!;
    expect(goneGroup).toHaveLength(2);
    expect(groupTag(goneGroup.map((r) => r.entry), wait)?.text).toBe("Expired");
    const openGroup = groups.find((g) => g[0]!.entry.request_id === open.id)!;
    expect(groupTag(openGroup.map((r) => r.entry), wait)?.text).toBe("Waiting for you");
    // The expiry entry itself is tagged Expired, and leads its group.
    const expiry: AuditEntry = { ...later, tool: "request_expired", status: "expired", items: [{ resource: DOB, rule: "approval expiry", decision: "ask", outcome: "expired" }] };
    expect(groupTag([expiry, later, audit[0]!.entry], wait)?.text).toBe("Expired");
    expect(groupTag([expiry, later, audit[0]!.entry])?.text).toBe("Expired");
  });

  it("an answered request is not waiting, and its entry has no stale tag", () => {
    const { store, open, audit, wait } = setup();
    store.answer(open.id, { [DOB]: "allow_once" });
    expect(resultTag(audit[1]!.entry, waitLookup(store, 24, now))).toBeNull();
    expect(wait).toBeTypeOf("function");
  });
});

describe("inner tags in a decided request", () => {
  const now = Date.parse("2026-11-11T12:00:00Z");
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  const answered = (ts: string, request_id: string, tool: AuditEntry["tool"], outcome: string, approval?: "allow_once"): AuditEntry => ({
    ...pendingEntry(ts, request_id, tool), status: "ok", items: [{ resource: DOB, rule: "default", decision: "ask", outcome, ...(approval ? { approval } : {}) }],
  });
  // No pending row for any of these requests: the store was cleaned, or the request came from an old database.
  const store = { waitState: () => undefined };
  const rows = (entries: AuditEntry[]) => entries.map((entry, n) => ({ seq: n + 1, entry }));
  const overview = (audit: Array<{ seq: number; entry: AuditEntry }>, wait: ReturnType<typeof waitLookup>) => overviewPage({
    connectors: [], attention: { google: [], other: 0 }, audit, wait, approvals: [], clientPending: 0, rules: 0, agents: 1,
  }, now).html;

  it("an approved request: the early pending entries are not tagged Waiting for you", () => {
    const history = rows([
      pendingEntry(at(46), "req_approved"),
      pendingEntry(at(45), "req_approved", "check_request"),
      answered(at(41), "req_approved", "owner_decision", "approved", "allow_once"),
      answered(at(40), "req_approved", "check_request", "returned"),
    ]);
    // The TTL alone says the early entries still wait: that was the bug.
    const ttlOnly = waitLookup(store, 24, now);
    expect(resultTag(history[0]!.entry, ttlOnly)?.text).toBe("Waiting for you");
    const wait = waitLookup(store, 24, now, history);
    expect(resultTag(history[0]!.entry, wait)).toBeNull();
    expect(resultTag(history[1]!.entry, wait)).toBeNull();
    expect(resultTag(history[2]!.entry, wait)?.text).toBe("Approved");
    const group = groupActivity([...history].reverse());
    expect(group).toHaveLength(1);
    expect(groupTag(group[0]!.map((r) => r.entry), wait)?.text).toBe("Approved");
    expect(overview(history, wait)).toContain("Nothing waits for you.");
    // The rows of the opened group carry no "Waiting for you" tag.
    const page = auditPage([...history].reverse(), { kind: "all", agent: "", limit: 100, view: "grouped" }, ["demo-agent"], { ok: true }, now, undefined, wait).html;
    expect(page).not.toContain("Waiting for you");
    expect(page).toContain('<span class="tag allow">Approved</span>');
  });

  it("an expired request: the early pending entries say Expired, also inside the TTL", () => {
    // The request had a short TTL. The TTL now in the config is 14 days, so the TTL alone says it still waits.
    const history = rows([
      pendingEntry(at(3 * 24 * 60), "req_gone"),
      pendingEntry(at(3 * 24 * 60 - 30), "req_gone", "check_request"),
      { ...answered(at(60), "req_gone", "request_expired", "expired"), status: "expired", expired_at: at(2 * 24 * 60) },
    ]);
    expect(resultTag(history[0]!.entry, waitLookup(store, 14 * 24, now))?.text).toBe("Waiting for you");
    const wait = waitLookup(store, 14 * 24, now, history);
    expect(resultTag(history[0]!.entry, wait)?.text).toBe("Expired");
    expect(resultTag(history[1]!.entry, wait)?.text).toBe("Expired");
    expect(groupTag([...history].reverse().map((r) => r.entry), wait)?.text).toBe("Expired");
    expect(overview(history, wait)).toContain("Nothing waits for you.");
  });

  it("a genuinely open request with no pending row still waits by the TTL, and the pending store comes first", () => {
    const open = rows([pendingEntry(at(9 * 24 * 60), "req_open"), pendingEntry(at(9 * 24 * 60 - 5), "req_open", "check_request")]);
    const wait = waitLookup(store, 14 * 24, now, open);
    expect(resultTag(open[0]!.entry, wait)?.text).toBe("Waiting for you");
    expect(overview(open, wait)).not.toContain("Review request");
    // A pending row that still waits beats a later answer in the history.
    const decided = rows([pendingEntry(at(10), "req_open"), answered(at(5), "req_open", "owner_decision", "approved", "allow_once")]);
    expect(resultTag(decided[0]!.entry, waitLookup({ waitState: () => "waiting" }, 24, now, decided))?.text).toBe("Waiting for you");
    // An error entry tells nothing: the TTL decides.
    const failed = rows([pendingEntry(at(10), "req_err"), { ...pendingEntry(at(5), "req_err", "check_request"), status: "operation_failed", items: [] }]);
    expect(resultTag(failed[0]!.entry, waitLookup(store, 24, now, failed))?.text).toBe("Waiting for you");
  });
});

describe("expired requests in the web app and the owner queue", () => {
  type Reply = { status: number; body: string; headers: Record<string, string | string[] | undefined> };
  let dir: string;
  let tokenPath: string;
  let token: string;
  let web: Awaited<ReturnType<typeof startWeb>> | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "warden-expiry-web-"));
    tokenPath = join(dir, "web-token");
    token = ensureWebToken(tokenPath).token;
  });
  afterEach(async () => {
    await web?.close();
    web = undefined;
    rmSync(dir, { recursive: true, force: true });
  });
  const send = (port: number, method: string, path: string, opts: { cookie?: string; form?: Record<string, string> } = {}): Promise<Reply> => {
    const body = opts.form ? new URLSearchParams(opts.form).toString() : undefined;
    return new Promise((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: {
        Host: `127.0.0.1:${port}`, ...(opts.cookie ? { Cookie: opts.cookie } : {}),
        ...(body !== undefined ? { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": String(Buffer.byteLength(body)), Origin: `http://127.0.0.1:${port}` } : {}),
      } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  };
  const cookieOf = (r: Reply, name: string) => ((r.headers["set-cookie"] as string[] | undefined) ?? []).find((c) => c.startsWith(`${name}=`))?.split(";")[0];
  async function login(app: App): Promise<{ port: number; cookie: string }> {
    web = await startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath });
    const port = web.port;
    const form = await send(port, "GET", "/login");
    const done = await send(port, "POST", "/login", { cookie: cookieOf(form, "warden_login")!, form: { csrf: /name="csrf" value="([^"]+)"/.exec(form.body)![1]!, token } });
    return { port, cookie: cookieOf(done, "warden_session")! };
  }

  it("a real owner request that expires: not waiting on Overview, Expired in Activity, and the owner cannot answer it", async () => {
    let clock = new Date(Date.now() - 10 * DAY);
    const app = makeApp({ [DOB]: fits }, () => clock);
    const { agent, token: agentToken } = app.agents.add("demo-agent", { approvalMode: "owner" });
    const ctx = { agent, approver: { kind: "none" } as never, isAuthorized: () => app.agents.verify(agentToken)?.id === agent.id };
    const reply = await app.warden.ask(ctx as never, { question: "When was Alex born?", purpose: "Fill in a fictional form" });
    const id = reply.pending!.request_id;
    expect(app.audit.tail(20).some(({ entry }) => entry.request_id === id && entry.items.some((i) => i.outcome === "pending"))).toBe(true);
    // A request: still open after 9 days.
    clock = new Date(Date.now() - 9 * DAY);
    const old = app.pending.create({ agent: "demo-agent", approvalMode: "owner", question: "Which flowers?", purpose: "Send flowers", taskId: null,
      items: [{ uri: "vault://pref/flowers", description: "Alex's favourite flowers", reason: "rule: ask (default)" }] }, 14 * 24);
    app.audit.append({ ...pendingEntry(clock.toISOString(), old.id), question: "Which flowers?", items: [{ resource: "vault://pref/flowers", rule: "default", decision: "ask", outcome: "pending" }] });
    clock = new Date();

    const { port, cookie } = await login(app);
    let home = await send(port, "GET", "/", { cookie });
    expect(home.body).toContain("1 request waits for you.</span>");
    expect(home.body).toMatch(/<strong>1<\/strong><span class="stat-label">Pending approvals<\/span>/);
    // The pages are read only: no expiry entry yet.
    expect(app.audit.tail(50).some(({ entry }) => entry.tool === "request_expired")).toBe(false);
    let activity = await send(port, "GET", "/audit", { cookie });
    expect(activity.body).toContain('<span class="tag ">Expired</span>');
    expect((activity.body.match(/Waiting for you<\/span>/g) ?? []).length).toBe(1);

    // The owner cannot answer it. The expiry entry is written and stays.
    expect(() => app.owner.decide(id, "allow_once")).toThrow(/No item awaits a decision/);
    expect(app.owner.list().map((r) => r.id)).toEqual([old.id]);
    const expired = app.audit.tail(50).filter(({ entry }) => entry.tool === "request_expired");
    expect(expired).toHaveLength(1);
    expect(expired[0]!.entry).toMatchObject({ request_id: id, agent: "demo-agent", status: "expired" });
    expect(app.audit.verify()).toEqual({ ok: true });

    home = await send(port, "GET", "/", { cookie });
    expect(home.body).toContain("1 request waits for you.</span>");
    activity = await send(port, "GET", "/audit", { cookie });
    expect(activity.body).toContain("A request from");
    expect(activity.body).toContain("expired with no answer");
    expect((activity.body.match(/Waiting for you<\/span>/g) ?? []).length).toBe(1);
    // The Requests count leaves the expiry entry out: it is not an agent request.
    expect(home.body).toMatch(/<strong>0<\/strong><span class="stat-label">Requests<\/span>/);
  });

  it("an approved request with no pending row: no inner Waiting for you tag in Activity or on the entry page", async () => {
    const app = makeApp({});
    const ts = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    const add = (minutesAgo: number, tool: AuditEntry["tool"], outcome: string, approval?: "allow_once") => app.audit.append({
      ...pendingEntry(ts(minutesAgo), "req_demo_0001", tool), status: outcome === "pending" ? "pending" : "ok",
      items: [{ resource: DOB, rule: "default", decision: "ask", outcome, ...(approval ? { approval } : {}) }] });
    const first = add(46, "ask", "pending");
    add(45, "check_request", "pending");
    add(41, "owner_decision", "approved", "allow_once");
    add(40, "check_request", "returned");
    const { port, cookie } = await login(app);
    const activity = await send(port, "GET", "/audit", { cookie });
    expect(activity.body).toContain('<span class="tag allow">Approved</span>');
    expect(activity.body).not.toContain("Waiting for you</span>");
    const entry = await send(port, "GET", `/audit/${first.seq}`, { cookie });
    expect(entry.status).toBe(200);
    expect(entry.body).not.toContain("Waiting for you</span>");
    const home = await send(port, "GET", "/", { cookie });
    expect(home.body).toContain("Nothing waits for you.");
    // Read only: the pages wrote no request entry and no expiry entry.
    expect(app.audit.tail(50).map((r) => r.entry.tool).filter((t) => t !== "trust")).toEqual(["ask", "check_request", "owner_decision", "check_request"]);
  });
});
