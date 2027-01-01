import { spawn } from "node:child_process";
import { createHmac, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentStore } from "../src/agents.js";
import { SqliteAuditLog } from "../src/audit.js";
import { openDb } from "../src/db.js";
import { PendingStore } from "../src/pending.js";
import { AgentSettingsChangedError, AgentSettingsError } from "../src/ports/admin.js";
import { RequestOutcomes, RETRY_AFTER_MS } from "../src/request-outcomes.js";
import { OutcomeDispatcher, type DispatcherDeps, type DispatcherOptions } from "../src/runtime/outcome-dispatcher.js";
import { classifyAddress, parseWebhookUrl, permitted, resultOf, WebhookUrlError } from "../src/runtime/webhook-target.js";
import { signatureOf, WebhookStore } from "../src/runtime/webhooks.js";
import { receiver, type Answer } from "./helpers/webhook-receiver.js";

/** HAR-144: the webhook settings, the address rules and the delivery. Each receiver is on 127.0.0.1, and each name is fictional. */
const SECRET = "fictional-secret-0123456789-abcdefgh";
const PUBLIC = "93.184.215.14";
const cleanup: Array<() => unknown> = [];
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "warden-hooks-")); });
afterEach(async () => { for (const end of cleanup.splice(0).reverse()) await end(); rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });

function setup(resolve: (host: string) => Promise<string[]> = async () => ["127.0.0.1"]) {
  const path = join(dir, "warden.db");
  const db = openDb(path);
  cleanup.push(() => db.close());
  const clock = { now: new Date("2026-12-31T21:00:00.000Z") };
  const now = () => clock.now;
  const agents = new AgentStore(db, { now });
  if (!agents.get("bot")) agents.add("bot");
  const outcomes = new RequestOutcomes(db, now, () => undefined);
  const lookup = { resolve };
  const webhooks = new WebhookStore({ db, dir: join(dir, "webhooks"), agents, outcomes, now, resolve: (host) => lookup.resolve(host) });
  const audit = new SqliteAuditLog(db);
  const told: unknown[] = [];
  const dispatcher = (options: DispatcherOptions = {}, notify: DispatcherDeps["notify"] = (event) => { told.push([event.agent, event.request_id, event.status]); }) => {
    const made = new OutcomeDispatcher({ outcomes, webhooks, audit, transaction: (work) => db.transaction(work).immediate(), notify, expire: () => undefined },
      { resolve: (host) => lookup.resolve(host), now, ...options });
    cleanup.push(() => made.close());
    return made;
  };
  const record = (id = "req_a", status: "approved" | "denied" | "expired" = "approved", agent = "bot") => {
    const at = now().toISOString();
    // The notification looks for the request, as in the real store.
    db.prepare("INSERT OR IGNORE INTO pending_requests (id, agent, purpose, created_at, expires_at) VALUES (?, ?, 'A fictional purpose', ?, ?)").run(id, agent, at, at);
    outcomes.record({ id, agent, created_at: at }, status, at);
  };
  const rows = () => db.prepare("SELECT webhook_state AS state, attempts, event_id, body, agent FROM request_outcomes ORDER BY seq").all() as Array<{ state: string; attempts: number; event_id: string; body: string; agent: string }>;
  const later = (ms: number) => { clock.now = new Date(clock.now.getTime() + ms); };
  const entries = () => audit.tail(100).map((row) => row.entry).filter((entry) => entry.tool === "webhook_delivery");
  return { path, db, clock, agents, outcomes, webhooks, audit, told, dispatcher, record, rows, later, entries, lookup };
}
async function delivery(answer?: (n: number) => Answer | Promise<Answer>, options: DispatcherOptions = {}) {
  const s = setup();
  const hook = await receiver(answer);
  cleanup.push(() => hook.close());
  await s.webhooks.save("bot", { webhookUrl: hook.url, webhookSecret: SECRET, allowPrivate: true });
  const d = s.dispatcher({ ca: hook.ca, ...options });
  const round = async () => { d.tick(); await d.idle(); };
  return { ...s, hook, d, round };
}

describe("the address rules", () => {
  it.each([
    ["127.0.0.1", "private"], ["::1", "private"], ["10.1.2.3", "private"], ["172.31.0.1", "private"], ["192.168.1.1", "private"], ["100.64.0.1", "private"], ["fd00::1", "private"],
    ["::ffff:127.0.0.1", "private"], ["64:ff9b::7f00:1", "private"], ["2002:7f00:1::", "private"],
    ["169.254.169.254", "never"], ["fe80::1", "never"], ["0.0.0.0", "never"], ["::", "never"], ["224.0.0.1", "never"], ["ff02::1", "never"], ["255.255.255.255", "never"], ["203.0.113.7", "never"],
    ["100.100.100.200", "never"], ["fd00:ec2::254", "never"], ["::ffff:169.254.169.254", "never"], ["64:ff9b::a9fe:a9fe", "never"], ["2001:db8::1", "never"], ["no address", "never"],
    [PUBLIC, "public"], ["172.32.0.1", "public"], ["2606:2800:21f:cb07::1", "public"],
  ])("%s is %s", (address, kind) => { expect(classifyAddress(address)).toBe(kind); });

  it("needs every address to be permitted", () => {
    expect(permitted([PUBLIC, "10.0.0.1"], false)).toBe(false);
    expect(permitted([PUBLIC, "10.0.0.1"], true)).toBe(true);
    expect(permitted([PUBLIC, "169.254.169.254"], true)).toBe(false);
    expect(permitted([], true)).toBe(false);
  });

  it.each(["http://hooks.example.test/", "ftp://hooks.example.test/", "https://user:pw@hooks.example.test/", "https://@hooks.example.test/", "https://hooks.example.test/#part", "https://hooks.example.test/\n", "hooks.example.test",
    `https://hooks.example.test/${"a".repeat(2048)}`])("refuses the URL %#", (url) => {
    // A trailing line break is only trimmed.
    if (url.endsWith("\n")) expect(parseWebhookUrl(url).href).toBe("https://hooks.example.test/");
    else expect(() => parseWebhookUrl(url)).toThrow(WebhookUrlError);
  });

  it.each(["127.0.0.1", "[::1]", "2130706433", "0x7f.1", "10.0.0.1", "100.64.0.1", "[fd00::1]", "[::ffff:127.0.0.1]", "[64:ff9b::7f00:1]"])("https://%s needs the permission of the owner", async (host) => {
    const s = setup();
    const error = await s.webhooks.save("bot", { webhookUrl: `https://${host}/x`, webhookSecret: SECRET }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentSettingsError);
    expect(error).toMatchObject({ field: "webhook_url" });
    expect(s.webhooks.settings("bot")!.webhook).toBeNull();
    await s.webhooks.save("bot", { webhookUrl: `https://${host}/x`, webhookSecret: SECRET, allowPrivate: true });
    expect(s.webhooks.settings("bot")!.webhook).toMatchObject({ allowPrivate: true });
  });

  it.each(["169.254.169.254", "[fe80::1]", "0.0.0.0", "224.0.0.1", "100.100.100.200", "[fd00:ec2::254]"])("https://%s stays refused with the permission", async (host) => {
    const s = setup();
    await expect(s.webhooks.save("bot", { webhookUrl: `https://${host}/x`, webhookSecret: SECRET, allowPrivate: true })).rejects.toThrow(AgentSettingsError);
  });

  it("checks the name again at each attempt, and blocks one that changed", async () => {
    const s = await delivery();
    s.lookup.resolve = async () => [PUBLIC];
    await s.webhooks.save("bot", { webhookUrl: s.hook.url, allowPrivate: false });
    s.record();
    s.lookup.resolve = async () => [PUBLIC, "127.0.0.1"];
    await s.round();
    expect(s.hook.got).toEqual([]);
    expect(s.rows()).toMatchObject([{ state: "failed", attempts: 1 }]);
    expect(s.entries()).toMatchObject([{ status: "failed", webhook: { outcome: "blocked_address", attempt: 1 } }]);
  });

  it("a mixed answer of the name server is refused when the owner saves, and an unknown name is only a warning", async () => {
    const mixed = setup(async () => [PUBLIC, "10.0.0.1"]);
    await expect(mixed.webhooks.save("bot", { webhookUrl: "https://hooks.example.test/", webhookSecret: SECRET })).rejects.toThrow(AgentSettingsError);
    mixed.lookup.resolve = async () => { throw new Error("ENOTFOUND"); };
    expect(await mixed.webhooks.save("bot", { webhookUrl: "https://hooks.example.test/", webhookSecret: SECRET })).toEqual({ warning: "host_not_found" });
  });

  it("follows no redirect", async () => {
    const other = await receiver();
    cleanup.push(() => other.close());
    const s = await delivery(() => ({ status: 302, location: `https://127.0.0.1:${other.port}/` }));
    s.record();
    await s.round();
    expect([s.hook.got.length, other.got.length]).toEqual([1, 0]);
    expect(s.entries()).toMatchObject([{ webhook: { outcome: "redirect_refused", http_status: 302 } }]);
    expect(s.rows()).toMatchObject([{ state: "failed" }]);
  });

  it("refuses a certificate that it cannot check, and sends nothing", async () => {
    const s = await delivery(undefined, { ca: undefined as never });
    s.record();
    await s.round();
    expect(s.hook.got).toEqual([]);
    expect(s.entries()).toMatchObject([{ webhook: { outcome: "tls_error" } }]);
    expect(s.rows()).toMatchObject([{ state: "waiting" }]);
  });
});

/** The Stripe rules, apart from the code of Warden: one header with t and v1, the whole secret as the key, and 300 seconds of tolerance. */
function stripeVerify(header: string, body: Buffer, secret: string, now: number): boolean {
  const parts = header.split(",").map((part) => part.split("=", 2) as [string, string]);
  const t = parts.find(([name]) => name === "t")?.[1];
  if (t === undefined || !/^\d+$/.test(t) || Math.abs(now - Number(t)) > 300) return false;
  const want = createHmac("sha256", secret).update(`${t}.`).update(body).digest();
  return parts.filter(([name]) => name === "v1").some(([, hex]) => {
    const got = Buffer.from(hex, "hex");
    return got.length === want.length && timingSafeEqual(got, want);
  });
}

describe("one message", () => {
  it("has exactly the five keys, the headers and a valid signature", async () => {
    const s = await delivery();
    s.record("req_a", "denied");
    await s.round();
    const [sent] = s.hook.got;
    const [row] = s.rows();
    expect(sent!.method).toBe("POST");
    expect(sent!.path).toBe("/warden");
    expect(sent!.body.toString()).toBe(row!.body);
    const body = JSON.parse(sent!.body.toString()) as Record<string, string>;
    expect(Object.keys(body)).toEqual(["event_id", "request_id", "agent_id", "status", "resolved_at"]);
    expect(body).toMatchObject({ event_id: row!.event_id, request_id: "req_a", agent_id: "bot", status: "denied", resolved_at: "2026-12-31T21:00:00.000Z" });
    expect(body.event_id).toMatch(/^evt_[A-Za-z0-9_-]{24}$/);
    const timestamp = String(Date.parse("2026-12-31T21:00:00Z") / 1000);
    expect(sent!.headers).toMatchObject({ "content-type": "application/json", "user-agent": "Warden-Webhook/1", "x-warden-event-id": body.event_id, "x-warden-timestamp": timestamp,
      "x-warden-signature": signatureOf(SECRET, timestamp, sent!.body), host: `hooks.example.test:${s.hook.port}` });
    expect(Object.keys(sent!.headers).sort()).toEqual(["connection", "content-length", "content-type", "host", "user-agent", "x-warden-event-id", "x-warden-signature", "x-warden-signature-stripe", "x-warden-timestamp"]);
    const stripe = sent!.headers["x-warden-signature-stripe"];
    expect(stripe).toBe(`t=${timestamp},${signatureOf(SECRET, timestamp, sent!.body)}`);
    expect(/^t=\d+,v1=([0-9a-f]{64})$/.exec(String(stripe))![1]).toBe(String(sent!.headers["x-warden-signature"]).slice("v1=".length));
    expect(row).toMatchObject({ state: "delivered", attempts: 1 });
    expect(s.entries()).toMatchObject([{ agent: "bot", status: "ok", request_id: "req_a", items: [], question: null, purpose: null, webhook: { event_id: body.event_id, attempt: 1, outcome: "delivered", http_status: 204 } }]);
    expect(JSON.stringify(s.entries())).not.toMatch(/hooks\.example|fictional-secret|FICTIONAL-RECEIVER/);
  });

  it("the signature has a fixed form, and the example in the documentation checks it", async () => {
    const body = Buffer.from('{"event_id":"evt_x"}');
    const want = createHmac("sha256", "whsec_fictional").update('1700000000.{"event_id":"evt_x"}').digest("hex");
    expect(signatureOf("whsec_fictional", "1700000000", body)).toBe(`v1=${want}`);
    expect(want).toMatch(/^[0-9a-f]{64}$/);
    const doc = readFileSync(new URL("../docs/reference.md", import.meta.url), "utf8");
    const code = /```js\n(import \{ createHmac[\s\S]*?)```/.exec(doc)![1]!;
    const { verify } = await import(`data:text/javascript,${encodeURIComponent(code)}`) as { verify: (secret: string, headers: Record<string, string>, body: Buffer) => boolean };
    const at = String(Math.floor(Date.now() / 1000));
    const headers = { "x-warden-timestamp": at, "x-warden-signature": signatureOf(SECRET, at, body) };
    expect(verify(SECRET, headers, body)).toBe(true);
    expect(verify(SECRET, headers, Buffer.from("{}"))).toBe(false);
    expect(verify("another", headers, body)).toBe(false);
    const old = String(Number(at) - 301);
    expect(verify(SECRET, { "x-warden-timestamp": old, "x-warden-signature": signatureOf(SECRET, old, body) }, body)).toBe(false);
    expect(verify(SECRET, {}, body)).toBe(false);
  });

  it("a Stripe-style verifier accepts the one header of each attempt", async () => {
    const secret = "whsec_fictional-0123456789-abcdefghijkl";
    const s = await delivery((n) => n === 0 ? 500 : 200);
    await s.webhooks.save("bot", { webhookSecret: secret });
    s.record();
    await s.round();
    const first = s.clock.now.getTime() / 1000;
    s.later(RETRY_AFTER_MS[0]!);
    await s.round();
    const second = s.clock.now.getTime() / 1000;
    expect(s.hook.got).toHaveLength(2);
    const [a, b] = s.hook.got.map((sent) => ({ header: String(sent.headers["x-warden-signature-stripe"]), body: sent.body }));
    expect(stripeVerify(a!.header, a!.body, secret, first)).toBe(true);
    expect(stripeVerify(b!.header, b!.body, secret, second)).toBe(true);
    expect(stripeVerify(a!.header, Buffer.from("{}"), secret, first)).toBe(false);
    expect(stripeVerify(a!.header, a!.body, secret.slice("whsec_".length), first)).toBe(false);
    expect(stripeVerify(a!.header, a!.body, secret, first + 301)).toBe(false);
    expect(stripeVerify(a!.header.replace(/^t=\d+/, `t=${first + 1}`), a!.body, secret, first)).toBe(false);
  });
});

describe("the attempts", () => {
  it("500 and then 200: the same event and the same bytes", async () => {
    const s = await delivery((n) => n === 0 ? 500 : 200);
    s.record();
    await s.round();
    expect(s.rows()).toMatchObject([{ state: "waiting", attempts: 1 }]);
    await s.round();
    expect(s.hook.got).toHaveLength(1);
    s.later(RETRY_AFTER_MS[0]!);
    await s.round();
    const [a, b] = s.hook.got;
    expect(b!.body.equals(a!.body)).toBe(true);
    expect(b!.headers["x-warden-event-id"]).toBe(a!.headers["x-warden-event-id"]);
    expect(b!.headers["x-warden-timestamp"]).not.toBe(a!.headers["x-warden-timestamp"]);
    expect(s.rows()).toMatchObject([{ state: "delivered", attempts: 2 }]);
  });

  it("stops after five attempts", async () => {
    const s = await delivery(() => 503);
    s.record();
    for (const wait of [0, ...RETRY_AFTER_MS, 3_600_000]) { s.later(wait); await s.round(); }
    expect(s.hook.got).toHaveLength(5);
    expect(s.rows()).toMatchObject([{ state: "failed", attempts: 5 }]);
    expect(s.entries().map((entry) => entry.webhook!.attempt)).toEqual(expect.arrayContaining([1, 2, 3, 4, 5]));
  });

  it("the status decides about another attempt", () => {
    expect([408, 425, 429, 500, 503].map((status) => resultOf(status).retry)).toEqual([true, true, true, true, true]);
    expect([301, 400, 401, 404, 410].map((status) => resultOf(status).retry)).toEqual([false, false, false, false, false]);
    expect([200, 204].map((status) => resultOf(status).outcome)).toEqual(["delivered", "delivered"]);
  });

  it("a receiver that hangs gives a timeout, and does not stop another agent", async () => {
    const s = await delivery((n) => n === 0 ? "hang" : 200, { attemptMs: 400 });
    s.agents.add("second");
    await s.webhooks.save("second", { webhookUrl: s.hook.url, webhookSecret: SECRET, allowPrivate: true });
    s.record();
    s.d.tick();
    await vi.waitFor(() => expect(s.hook.got).toHaveLength(1));
    s.later(10); // Each agent has its own time of creation.
    s.record("req_b", "approved", "second");
    s.d.tick();
    await vi.waitFor(() => expect(s.rows()[1]!.state).toBe("delivered"));
    await s.d.idle();
    expect(s.entries().map((entry) => entry.webhook!.outcome).sort()).toEqual(["delivered", "timeout"]);
    expect(s.rows()[0]).toMatchObject({ state: "waiting", attempts: 1 });
  });

  it("a stop during an attempt stores it as interrupted, and the next server sends the same event", async () => {
    const s = await delivery((n) => n === 0 ? "hang" : 200);
    s.record();
    s.d.tick();
    await vi.waitFor(() => expect(s.hook.got).toHaveLength(1));
    await s.d.close();
    expect(s.entries()).toMatchObject([{ webhook: { outcome: "interrupted" } }]);
    const next = s.dispatcher({ ca: s.hook.ca });
    next.tick();
    await next.idle();
    expect(s.hook.got[1]!.body.equals(s.hook.got[0]!.body)).toBe(true);
    // The new server sends no old MCP notification.
    expect(s.told).toEqual([["bot", "req_a", "approved"]]);
  });

  it("after a crash, the lease ends and the event goes out again", async () => {
    const s = await delivery();
    s.record();
    expect(s.outcomes.claim(1)).toMatchObject({ attempts: 1 });
    await s.round();
    expect(s.hook.got).toEqual([]);
    s.later(30_000);
    await s.round();
    expect(s.rows()).toMatchObject([{ state: "delivered", attempts: 2 }]);
  });

  it("two dispatchers send one event one time", async () => {
    const s = await delivery();
    const other = s.dispatcher({ ca: s.hook.ca });
    s.record();
    s.d.tick(); other.tick();
    await Promise.all([s.d.idle(), other.idle()]);
    expect(s.hook.got).toHaveLength(1);
  });

  it("two dispatchers never have two open attempts for one agent, or more than four in total", async () => {
    const s = await delivery(() => "hang", { attemptMs: 60_000 });
    const other = s.dispatcher({ ca: s.hook.ca, attemptMs: 60_000 });
    s.record("req_a1"); s.record("req_a2");
    s.d.tick(); other.tick();
    await vi.waitFor(() => expect(s.hook.got).toHaveLength(1));
    expect(s.rows().map((row) => row.attempts)).toEqual([1, 0]);
    for (const id of ["b", "c", "d", "e"]) {
      s.agents.add(id);
      await s.webhooks.save(id, { webhookUrl: s.hook.url, webhookSecret: SECRET, allowPrivate: true });
      s.later(10);
      s.record(`req_${id}`, "approved", id);
    }
    s.d.tick(); other.tick(); s.d.tick(); other.tick();
    await vi.waitFor(() => expect(s.hook.got).toHaveLength(4));
    expect(s.rows().map((row) => row.attempts)).toEqual([1, 0, 1, 1, 1, 0]);
    // The claim itself refuses, also with no dispatcher in between.
    expect([s.outcomes.claim(2), s.outcomes.claim(6)]).toEqual([undefined, undefined]);
  });

  /** One event that failed four times, so the next attempt is the last one. */
  async function lastAttempt() {
    let answer: Answer = 503;
    const s = await delivery(() => answer);
    s.record();
    for (const wait of [0, ...RETRY_AFTER_MS.slice(0, 3)]) { s.later(wait); await s.round(); }
    s.later(RETRY_AFTER_MS[3]!);
    expect(s.rows()).toMatchObject([{ state: "waiting", attempts: 4 }]);
    answer = 200;
    return s;
  }
  /** Holds the lookup of the next attempt until `go`. */
  async function duringLookup(s: Awaited<ReturnType<typeof delivery>>) {
    let go: (() => void) | undefined;
    s.lookup.resolve = () => new Promise((resolve) => { go = () => resolve(["127.0.0.1"]); });
    s.d.tick();
    await vi.waitFor(() => expect(go).toBeDefined());
    s.lookup.resolve = async () => ["127.0.0.1"];
    return go!;
  }

  it("a rename during the lookup of the last attempt: the message still goes out, with the stored body, and the entry names the agent of now", async () => {
    const s = await lastAttempt();
    const go = await duringLookup(s);
    s.agents.rename("bot", "renamed");
    go();
    await s.d.idle();
    expect(s.hook.got).toHaveLength(5);
    expect(s.hook.got[4]!.body.equals(s.hook.got[0]!.body)).toBe(true);
    expect(s.rows()).toMatchObject([{ agent: "renamed", state: "delivered", attempts: 5 }]);
    expect(s.entries().at(-1)).toMatchObject({ agent: "renamed", status: "ok", webhook: { attempt: 5, outcome: "delivered" } });
  });

  it("a stop before the last message leaves gives the claim back, and the next server sends it", async () => {
    const s = await lastAttempt();
    await duringLookup(s);
    await s.d.close();
    expect(s.rows()).toMatchObject([{ state: "waiting", attempts: 4 }]);
    expect(s.entries()).toHaveLength(4);
    const next = s.dispatcher({ ca: s.hook.ca });
    next.tick();
    await next.idle();
    expect(s.rows()).toMatchObject([{ state: "delivered", attempts: 5 }]);
  });

  it("a crash in the last attempt has an entry, and the event ends", async () => {
    const s = await lastAttempt();
    expect(s.outcomes.claim(1)).toMatchObject({ attempts: 5 });
    s.later(30_000);
    await s.round();
    expect(s.hook.got).toHaveLength(4);
    expect(s.rows()).toMatchObject([{ state: "failed", attempts: 5 }]);
    expect(s.entries()).toHaveLength(5);
    expect(s.entries().at(-1)).toMatchObject({ status: "failed", webhook: { attempt: 5, outcome: "abandoned" } });
    await s.round();
    expect(s.entries()).toHaveLength(5);
  });

  const attempts = (s: Awaited<ReturnType<typeof delivery>>) => s.entries().map((entry) => [entry.request_id, entry.webhook!.attempt, entry.webhook!.outcome]);
  /** The owner takes the webhook away, in each way that is possible. */
  const changes = {
    removed: async (s: Awaited<ReturnType<typeof delivery>>) => { s.webhooks.remove("bot", s.webhooks.settings("bot")!.revision); },
    replaced: async (s: Awaited<ReturnType<typeof delivery>>) => { await s.webhooks.save("bot", { webhookUrl: `${s.hook.url}/new` }); },
    "removed with its agent": async (s: Awaited<ReturnType<typeof delivery>>) => { s.agents.remove("bot"); },
  };

  it("a replacement during an open POST: the next message to the agent waits for its end, also in another process", async () => {
    const s = await delivery((n) => n === 0 ? "hang" : 200, { attemptMs: 400 });
    const other = s.dispatcher({ ca: s.hook.ca });
    s.record("req_old");
    s.d.tick();
    await vi.waitFor(() => expect(s.hook.got).toHaveLength(1));
    await changes.replaced(s);
    s.record("req_new");
    other.tick(); await other.idle();
    expect(s.hook.got).toHaveLength(1);
    expect(s.rows()).toMatchObject([{ state: "waiting", attempts: 1 }, { state: "waiting", attempts: 0 }]);
    await s.d.idle(); // The first POST ends with a timeout.
    other.tick(); await other.idle();
    expect(s.hook.got.map((sent) => sent.path)).toEqual(["/warden", "/warden/new"]);
    // The old event never goes to the new webhook.
    s.later(3_600_000);
    s.d.tick(); await s.d.idle();
    expect(s.hook.got).toHaveLength(2);
    expect(s.rows()).toMatchObject([{ state: "cancelled", attempts: 1 }, { state: "delivered", attempts: 1 }]);
    expect(attempts(s).sort()).toEqual([["req_new", 1, "delivered"], ["req_old", 1, "timeout"]]);
  });

  // The change comes at the start of the lease, or at its end.
  it.each((Object.keys(changes) as Array<keyof typeof changes>).flatMap((change) => [[change, 0], [change, 30_000]] as const))("a crashed attempt has one entry, abandoned, when the webhook is %s before the recovery, after %i ms", async (change, wait) => {
    const s = await delivery();
    s.record();
    expect(s.outcomes.claim(1)).toMatchObject({ attempts: 1 });
    s.later(wait);
    await changes[change](s);
    s.later(30_000 - wait);
    await s.round(); await s.round();
    expect(s.hook.got).toEqual([]);
    expect(attempts(s)).toEqual([["req_a", 1, "abandoned"]]);
    expect(s.rows()).toMatchObject([{ state: "cancelled" }]);
  });

  it.each(["before", "after"] as const)("a result that comes after the end of the lease, %s the recovery, is no second outcome", async (when) => {
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    const s = await delivery((n) => n === 0 ? held.then(() => 200) : 200, { attemptMs: 60_000 });
    const other = s.dispatcher({ ca: s.hook.ca });
    s.record();
    s.d.tick();
    await vi.waitFor(() => expect(s.hook.got).toHaveLength(1));
    s.later(30_000);
    const recover = async () => { other.tick(); await other.idle(); };
    if (when === "after") await recover();
    answer();
    await s.d.idle();
    if (when === "before") { expect(s.entries()).toEqual([]); await recover(); }
    expect(attempts(s).sort((a, b) => Number(a[1]) - Number(b[1]))).toEqual([["req_a", 1, "abandoned"], ["req_a", 2, "delivered"]]);
    expect(s.rows()).toMatchObject([{ state: "delivered", attempts: 2 }]);
  });

  it("an event in the backlog survives a restart of the database, and goes out one time with its first bytes", async () => {
    const s = await delivery();
    const pending = new PendingStore(s.db, () => s.clock.now, s.audit, s.outcomes);
    s.db.exec("CREATE TRIGGER broken BEFORE INSERT ON request_outcomes BEGIN SELECT RAISE(ABORT, 'disk'); END");
    const { id } = pending.create({ agent: "bot", question: null, purpose: "A fictional purpose", taskId: null, items: [{ uri: "vault://person/dob", description: "x", reason: "rule: ask" }] }, 24);
    pending.answer(id, { "vault://person/dob": "allow_once" });
    s.db.exec("DROP TRIGGER broken");
    const kept = JSON.parse((s.db.prepare("SELECT outcome_backlog AS b FROM pending_requests WHERE id = ?").get(id) as { b: string }).b) as Array<{ body: string }>;
    await s.d.close();
    s.db.close();
    const next = setup();
    const d = next.dispatcher({ ca: s.hook.ca });
    d.tick(); await d.idle(); d.tick(); await d.idle();
    expect(s.hook.got.map((sent) => sent.body.toString())).toEqual([kept[0]!.body]);
    // An open session of the new server hears of it too.
    expect(next.told).toEqual([["bot", id, "approved"]]);
  });

  it.each([["removed", false], ["removed, and a new agent has its ID", true]] as const)("a second dispatcher tells nobody of an event whose agent is %s, and the open attempt keeps its entry", async (_name, reused) => {
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    const s = await delivery(() => held.then(() => 200));
    const heard: string[] = [];
    const other = s.dispatcher({ ca: s.hook.ca }, (event) => { heard.push(event.request_id); });
    s.record("req_old");
    s.d.tick();
    await vi.waitFor(() => expect(s.hook.got).toHaveLength(1));
    expect(s.told).toEqual([["bot", "req_old", "approved"]]);
    // The clock stands still, so the time of the event cannot tell the agents apart.
    s.agents.remove("bot");
    if (reused) s.agents.add("bot");
    other.tick(); await other.idle();
    expect(heard).toEqual([]);
    expect(s.rows()).toMatchObject([{ state: "waiting", attempts: 1 }]);
    answer();
    await s.d.idle();
    expect(s.rows()).toMatchObject([{ state: "delivered", attempts: 1 }]);
    expect(attempts(s)).toEqual([["req_old", 1, "delivered"]]);
    if (!reused) return;
    // The new agent hears of its own requests.
    s.later(1_000);
    s.record("req_new");
    other.tick(); await other.idle();
    expect(heard).toEqual(["req_new"]);
  });

  it("an error of the notifications does not stop the webhook", async () => {
    const s = await delivery();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(s.told, "push").mockImplementation(() => { throw new Error("broken"); });
    s.record();
    await s.round();
    expect(s.rows()).toMatchObject([{ state: "delivered" }]);
  });
});

describe("the settings", () => {
  it("a new URL is a new webhook: the events that wait never go to it", async () => {
    const s = await delivery(() => 500);
    s.record();
    await s.round();
    const other = await receiver();
    cleanup.push(() => other.close());
    await s.webhooks.save("bot", { webhookUrl: other.url });
    expect(s.rows()).toMatchObject([{ state: "cancelled" }]);
    s.later(3_600_000);
    await s.round();
    expect([s.hook.got.length, other.got.length]).toEqual([1, 0]);
    // The secret stays.
    s.record("req_b");
    await s.round();
    const [sent] = other.got;
    expect(sent!.headers["x-warden-signature"]).toBe(signatureOf(SECRET, String(sent!.headers["x-warden-timestamp"]), sent!.body));
  });

  it("a change during the lookup of an attempt sends nothing to the old URL", async () => {
    const s = await delivery();
    s.record();
    let go!: () => void;
    s.lookup.resolve = () => new Promise((resolve) => { go = () => resolve(["127.0.0.1"]); });
    s.d.tick();
    await vi.waitFor(() => expect(go).toBeDefined());
    s.webhooks.remove("bot", s.webhooks.settings("bot")!.revision);
    go();
    await s.d.idle();
    expect(s.hook.got).toEqual([]);
    expect(s.entries()).toEqual([]);
  });

  it("a new secret with the same URL signs the next attempt", async () => {
    const s = await delivery((n) => n === 0 ? 500 : 200);
    s.record();
    await s.round();
    const { generatedSecret } = await s.webhooks.save("bot", { newSecret: true });
    expect(generatedSecret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    s.later(5_000);
    await s.round();
    const sent = s.hook.got[1]!;
    expect(sent.headers["x-warden-signature"]).toBe(signatureOf(generatedSecret!, String(sent.headers["x-warden-timestamp"]), sent.body));
  });

  it("a rename keeps the webhook and the bytes, and a removal deletes both", async () => {
    const s = await delivery();
    s.record();
    s.agents.rename("bot", "renamed");
    await s.round();
    expect(JSON.parse(s.hook.got[0]!.body.toString())).toMatchObject({ agent_id: "bot" });
    expect(s.rows()).toMatchObject([{ agent: "renamed", state: "delivered" }]);
    s.record("req_b", "approved", "renamed");
    s.agents.remove("renamed");
    s.agents.add("renamed");
    await s.round();
    expect(s.hook.got).toHaveLength(1);
    expect(s.rows()).toEqual([]);
    expect(s.webhooks.settings("renamed")!.webhook).toBeNull();
  });

  it("keeps the URL and the secret out of the database file, and the key at mode 0600", async () => {
    const s = await delivery();
    s.db.pragma("wal_checkpoint(TRUNCATE)");
    const raw = readFileSync(s.path).toString("latin1");
    expect(raw).not.toContain(SECRET);
    expect(raw).not.toContain("hooks.example.test");
    expect(statSync(join(dir, "webhooks", "key")).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "webhooks")).mode & 0o777).toBe(0o700);
    expect(JSON.stringify(s.webhooks.settings("bot"))).not.toContain(SECRET);
    expect(JSON.stringify(s.agents.list())).not.toMatch(/hooks\.example|webhook/);
  });

  it("a missing key ends the event, and the owner can set the webhook again", async () => {
    const s = await delivery();
    s.record();
    rmSync(join(dir, "webhooks", "key"));
    await s.round();
    expect(s.entries()).toMatchObject([{ webhook: { outcome: "config_unreadable" } }]);
    expect(s.webhooks.settings("bot")!.webhook).toEqual({ url: null, allowPrivate: true, readable: false });
    expect((await s.webhooks.save("bot", { webhookUrl: s.hook.url })).generatedSecret).toMatch(/^whsec_/);
    expect(s.webhooks.settings("bot")!.webhook).toMatchObject({ url: s.hook.url, readable: true });
  });

  it("a damaged key is not replaced, and the owner reads how to restore it", async () => {
    const s = await delivery();
    writeFileSync(join(dir, "webhooks", "key"), "damaged\n", { mode: 0o600 });
    for (const input of [{ webhookUrl: s.hook.url }, { newSecret: true }]) {
      const error = await s.webhooks.save("bot", input).catch((e: Error) => e) as Error;
      expect(error).toBeInstanceOf(AgentSettingsError);
      expect(error.message).toMatch(/damaged.*Keep the file webhooks\/key.*restore it from a backup/);
      expect(error.message).not.toMatch(/delete|remove/i);
    }
    expect(readFileSync(join(dir, "webhooks", "key"), "utf8")).toBe("damaged\n");
  });

  it.each([["the mode of the file", "key", 0o644, 0o600], ["no access to the file", "key", 0o000, 0o600], ["no access to the folder", "", 0o000, 0o700]] as const)(
    "a problem with %s keeps the good key, and the webhook works again after the repair", async (_name, part, wrong, right) => {
      const s = await delivery();
      const [path, key] = [join(dir, "webhooks", part), join(dir, "webhooks", "key")];
      const bytes = readFileSync(key);
      chmodSync(path, wrong);
      try {
        for (const input of [{ webhookUrl: s.hook.url }, { newSecret: true }]) {
          const error = await s.webhooks.save("bot", input).catch((e: Error) => e) as Error;
          expect(error).toBeInstanceOf(AgentSettingsError);
          expect(error.message).toMatch(/can still be good, so do not delete it.*mode 700.*mode 600/);
        }
      } finally { chmodSync(path, right); }
      expect(readFileSync(key).equals(bytes)).toBe(true);
      s.record();
      await s.round();
      const [sent] = s.hook.got;
      expect(sent!.headers["x-warden-signature"]).toBe(signatureOf(SECRET, String(sent!.headers["x-warden-timestamp"]), sent!.body));
    });

  it.each(["another agent with the same ID", "a removed webhook", "a new webhook", "a new secret"] as const)("a save that is older than %s changes nothing, before and during its lookup", async (change) => {
    const s = await delivery();
    const revision = s.webhooks.settings("bot")!.revision;
    const apply = async () => {
      if (change === "another agent with the same ID") { s.agents.remove("bot"); s.agents.add("bot"); }
      else if (change === "a removed webhook") s.webhooks.remove("bot", s.webhooks.settings("bot")!.revision);
      else await s.webhooks.save("bot", change === "a new secret" ? { newSecret: true } : { webhookUrl: `${s.hook.url}/new` });
    };
    let after: unknown;
    const state = () => [s.webhooks.settings("bot"), s.db.prepare("SELECT * FROM agent_webhooks").all()];
    const stale = { hold: 3, webhookUrl: s.hook.url, webhookSecret: SECRET, allowPrivate: true };
    // The clock stands still, so a time cannot tell the two states apart.
    await expect(s.webhooks.save("bot", stale, async () => { await apply(); after = state(); })).rejects.toThrow(AgentSettingsChangedError);
    expect(state()).toEqual(after);
    await expect(s.webhooks.save("bot", { ...stale, revision })).rejects.toThrow(AgentSettingsChangedError);
    if (s.webhooks.settings("bot")!.webhook) expect(() => s.webhooks.remove("bot", revision)).toThrow(AgentSettingsChangedError);
    else expect(s.webhooks.remove("bot", revision)).toBe(false);
    expect(state()).toEqual(after);
  });

  it("without a webhook and with a clock that stands still, an old save never changes a new agent with the same ID", async () => {
    const s = setup();
    const { created_at } = s.agents.get("bot")!;
    const { revision } = s.webhooks.settings("bot")!;
    s.agents.remove("bot");
    s.agents.add("bot");
    expect(s.agents.get("bot")!.created_at).toBe(created_at);
    await expect(s.webhooks.save("bot", { hold: 3, revision })).rejects.toThrow(AgentSettingsChangedError);
    expect(s.webhooks.settings("bot")!.hold).toBeNull();
  });

  it("when another process replaces the agent between two reads of the settings, a save with that revision never changes the new agent", async () => {
    const s = setup();
    const second = openDb(s.path);
    cleanup.push(() => second.close());
    const others = new AgentStore(second, { now: () => s.clock.now });
    let replace = false;
    // The replacement comes directly after the first read that finds the agent.
    const db = new Proxy(s.db, { get: (target, key) => {
      if (key === "prepare") return (sql: string) => {
        const made = target.prepare(sql);
        return new Proxy(made, { get: (stmt, name) => {
          const value = Reflect.get(stmt, name, stmt) as unknown;
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            const result = (value as (...a: unknown[]) => unknown).apply(stmt, args);
            if (replace && name === "get") { replace = false; others.remove("bot"); others.add("bot"); }
            return result;
          };
        } });
      };
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" ? value.bind(target) as unknown : value;
    } });
    const webhooks = new WebhookStore({ db, dir: join(dir, "webhooks"), agents: new AgentStore(db, { now: () => s.clock.now }), outcomes: s.outcomes });
    const before = webhooks.settings("bot")!.revision;
    replace = true;
    const { revision } = webhooks.settings("bot")!;
    expect(replace).toBe(false);
    expect(revision).toBe(before);
    expect(webhooks.settings("bot")!.revision).not.toBe(before);
    await expect(webhooks.save("bot", { hold: 3, revision })).rejects.toThrow(AgentSettingsChangedError);
    expect(webhooks.settings("bot")!.hold).toBeNull();
  });

  it.each(["short", "x".repeat(257), `${"x".repeat(32)} y`, `${"x".repeat(32)}\n`, `${"x".repeat(32)}é`])("refuses the secret %#", async (webhookSecret) => {
    const s = setup();
    await expect(s.webhooks.save("bot", { webhookUrl: "https://hooks.example.test/", webhookSecret, allowPrivate: true })).rejects.toMatchObject({ field: "webhook_secret" });
  });

  it("stores all or nothing, and an ended owner session changes nothing", async () => {
    const s = setup();
    await expect(s.webhooks.save("bot", { hold: 56, webhookUrl: "https://hooks.example.test/", allowPrivate: true })).rejects.toMatchObject({ field: "approval_hold" });
    await expect(s.webhooks.save("bot", { hold: 5, webhookUrl: "https://hooks.example.test/", allowPrivate: true }, () => { throw new Error("ended"); })).rejects.toThrow("ended");
    expect(s.webhooks.settings("bot")).toEqual({ agent: s.agents.get("bot"), hold: null, holdInUse: 10, maxHold: 55, webhook: null, revision: expect.any(String) });
    expect(existsSync(join(dir, "webhooks"))).toBe(false);
  });

  it("two processes that make the key together use the same one", async () => {
    const s = setup();
    s.agents.add("second");
    const script = `
      import { openDb } from ${JSON.stringify(new URL("../src/db.ts", import.meta.url).href)};
      import { AgentStore } from ${JSON.stringify(new URL("../src/agents.ts", import.meta.url).href)};
      import { RequestOutcomes } from ${JSON.stringify(new URL("../src/request-outcomes.ts", import.meta.url).href)};
      import { WebhookStore } from ${JSON.stringify(new URL("../src/runtime/webhooks.ts", import.meta.url).href)};
      const db = openDb(process.argv[2]);
      const store = new WebhookStore({ db, dir: process.argv[3], agents: new AgentStore(db), outcomes: new RequestOutcomes(db), resolve: async () => ["127.0.0.1"] });
      console.log("ready");
      process.stdin.once("data", async () => {
        await store.save(process.argv[4], { webhookUrl: "https://hooks.example.test/" + process.argv[4], webhookSecret: ${JSON.stringify(SECRET)}, allowPrivate: true });
        process.exit(0);
      });`;
    const file = join(dir, "save.mts");
    writeFileSync(file, script);
    const children = ["bot", "second"].map((agent) => spawn(process.execPath, ["--import", import.meta.resolve("tsx"), file, s.path, join(dir, "webhooks"), agent], { stdio: ["pipe", "pipe", "inherit"] }));
    await Promise.all(children.map((child) => new Promise((resolve) => child.stdout.once("data", resolve))));
    const ended = children.map((child) => new Promise((resolve) => child.once("exit", resolve)));
    for (const child of children) child.stdin.write("go\n");
    expect(await Promise.all(ended)).toEqual([0, 0]);
    expect(["bot", "second"].map((agent) => s.webhooks.settings(agent)!.webhook!.url)).toEqual(["https://hooks.example.test/bot", "https://hooks.example.test/second"]);
  }, 30_000);
});
