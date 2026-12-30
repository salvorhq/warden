import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { createWebFetchHandler } from "../src/handlers/web.js";
import { LOCAL_TENANT, type OwnerAuth } from "../src/ports/auth.js";
import { LocalConfigProvider } from "../src/ports/config.js";
import { JevResolver } from "../src/resolver/jev.js";
import { parsePurposeCheck, PURPOSE_CHECK_WORDS, type PurposeCheckReason, type PurposeCheckResult, type PurposeCheckState } from "../src/resolver/purpose-check.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { purposeCheckFile, purposeCheckRecorder, readPurposeCheck } from "../src/runtime/purpose-check-file.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import { ensureWebToken } from "../src/web/auth.js";
import { startWeb } from "../src/web/server.js";
import { FakeApprover, FICTIONAL, makeApp, seededVault, tempDb, testConfig } from "./helpers.js";

/** Fictional. The provider echoes both in its error, and neither may leave the resolver. */
const KEY = "sk-fictional-000-key";
const MARKER = "provider-private-text";
const WINES = "vault://preferences/wines";
const vault = { question: "Which wine?", purpose: "Book dinner" };
const message = { need: "house", purpose: "Plan the visit" };
const catalog = seededVault(tempDb()).list().slice(0, 2);

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "warden-purpose-"));
  vi.stubEnv("WARDEN_HOME", dir);
  file = purposeCheckFile({ runDir: join(dir, "run") });
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

function resolver(fetchImpl: typeof fetch, onResult?: (r: PurposeCheckResult) => void, timeoutMs = 1000): JevResolver {
  return new JevResolver({ apiKey: KEY, baseUrl: "https://openrouter.test/api/v1", model: "typesafe/jev-1.13", timeoutMs,
    subject: { name: "Alex", aliases: [] }, fetchImpl, retryDelayMs: 1, onResult });
}
const problem = (code: unknown, text: string, metadata: object = {}) =>
  ({ error: { code, message: `${text} ${MARKER} ${KEY}`, metadata: { raw: MARKER, headers: { Authorization: `Bearer ${KEY}` }, ...metadata } } });
const reply = (status: number, body: unknown) => async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "x-echo": MARKER } });
/** The header that OpenRouter sends with HTTP 401 for an expired key. */
const EXPIRED = 'Bearer error="invalid_token", error_description="API key expired"';
const unauthorized = (challenge: string, body: ReadableStream<Uint8Array> | string = "{}") =>
  new Response(body, { status: 401, headers: { "WWW-Authenticate": challenge } });
const noul = (value: unknown = 0.9) => ({ type: "noul", noul: value });
const full = () => Object.fromEntries(catalog.flatMap((m) => [[`r_${m.key}`, noul()], [`f_${m.key}`, noul()]]));
const thrower = (name: string) => async (): Promise<Response> => { throw Object.assign(new Error(`${MARKER} ${KEY}`), { name }); };

const failures: [string, PurposeCheckReason, () => Promise<Response>][] = [
  ["401 expired", "key_expired", async () => unauthorized(`${EXPIRED}, realm="${MARKER} ${KEY}"`)],
  ["401 invalid", "key_invalid", async () => unauthorized('Bearer error="invalid_token", error_description="Invalid API key"')],
  ["401 with no header", "key_invalid", reply(401, problem(401, "Invalid API key"))],
  ["401 with no JSON", "key_invalid", reply(401, MARKER)],
  ["402", "out_of_credit", reply(402, problem(402, "Insufficient credits"))],
  ["402 with no body", "out_of_credit", async () => new Response(null, { status: 402 })],
  ["200 with error 403 guardrail budget", "out_of_credit", reply(200, problem(403, "Contact your admin.", { limit_source: "openrouter_guardrail_budget" }))],
  ["200 with error 403 workspace budget", "out_of_credit", reply(200, problem(403, "Contact your admin.", { limit_source: "openrouter_workspace_budget" }))],
  ["200 with error 403 key limit", "out_of_credit", reply(200, problem(403, "Contact your admin.", { limit_source: "openrouter_key_limit" }))],
  ["200 with error 403 budget in the message only", "out_of_credit", reply(200, problem(403, "Budget limit exceeded (weekly limit)."))],
  ["403 budget, which only the body tells", "request_refused", reply(403, problem(403, "Budget limit exceeded (weekly limit)."))],
  ["403 permission", "request_refused", reply(403, problem(403, "You do not have permission."))],
  ["403 moderation", "request_refused", reply(403, problem(403, "Your input was flagged", { reasons: ["x"] }))],
  ["200 with error 403 region", "model_unavailable", reply(200, problem(403, "This model is not available in your region."))],
  ["429", "rate_limited", reply(429, problem(429, "Slow down", { limit_source: "openrouter_new_account" }))],
  ["404", "model_unavailable", reply(404, problem(404, "Not found"))],
  ["200 with error 400 unknown model", "model_unavailable", reply(200, problem(400, "typesafe/jev-0 is not a valid model ID"))],
  ["400 other", "request_refused", reply(400, problem(400, "Missing field"))],
  ["413", "request_refused", reply(413, problem(413, "Too large"))],
  ["500", "model_unavailable", reply(500, problem(500, "Server"))],
  ["503", "model_unavailable", reply(503, problem(503, "No provider"))],
  ["408", "timeout", reply(408, problem(408, "Late"))],
  ["504", "timeout", reply(504, problem(504, "Late"))],
  ["TimeoutError", "timeout", thrower("TimeoutError")],
  ["AbortError", "timeout", thrower("AbortError")],
  ["TypeError", "network_error", thrower("TypeError")],
  ["200 with invalid JSON", "bad_response", reply(200, MARKER)],
  ["200 with no answers", "bad_response", reply(200, { answers: {} })],
  ["200 with null", "bad_response", reply(200, "null")],
  ["200 with error 401 expired", "key_expired", reply(200, problem(401, "API key expired"))],
  ["200 with error 402 next to answers", "out_of_credit", reply(200, { ...problem(402, "Credits"), answers: { ...full(), f_messages: noul() } })],
  ["200 with an error and no usable code", "bad_response", reply(200, { ...problem("server_error", "API key expired"), answers: { ...full(), f_messages: noul() } })],
];

// Before the record existed, Warden called cancel() on each error body, and the error of cancel() went to the caller.
const completeBody = (error: Error) => new ReadableStream<Uint8Array>({
  start(c) { c.enqueue(Buffer.from("{}")); c.close(); },
  cancel() { throw error; },
});
const brokenBodies: [string, (error: Error) => ReadableStream<Uint8Array>][] = [
  ["has already failed", (error) => new ReadableStream({ start(c) { c.error(error); } })],
  ["refuses the cancel", (error) => new ReadableStream({
    start(c) { c.enqueue(Buffer.from("{")); },
    cancel() { throw error; },
  })],
  ["is complete and refuses the cancel", completeBody],
];

describe("the reason of a failed check", () => {
  it.each(failures)("%s gives %s for both checks, and keeps no provider text", async (_name, reason, fetchImpl) => {
    const lines: string[] = [];
    const seen: PurposeCheckResult[] = [];
    const record = purposeCheckRecorder(file, (line) => lines.push(line));
    const r = resolver(fetchImpl, (result) => { seen.push(result); record(result); });
    const thrown: string[] = [];
    for (const run of [() => r.score(vault, catalog), () => r.checkPurpose(message)]) await run().catch((error: Error) => thrown.push(error.message));
    expect(seen).toEqual([{ ok: false, reason }, { ok: false, reason }]);
    const kept = JSON.stringify(seen) + readFileSync(file, "utf8") + lines.join() + thrown.join();
    expect(kept).toContain(reason);
    expect(kept).not.toContain(KEY);
    expect(kept).not.toContain(MARKER);
    expect(readPurposeCheck(file)).toMatchObject({ status: "failing", reason });
  });

  it("covers every reason", () => {
    expect(new Set(failures.map(([, reason]) => reason))).toEqual(new Set(Object.keys(PURPOSE_CHECK_WORDS)));
  });

  it("reports ok one time for a retry that succeeds, and nothing for an empty catalog or nouls()", async () => {
    const seen: PurposeCheckResult[] = [];
    let calls = 0;
    const r = resolver(async () => ++calls === 1 ? new Response("{}", { status: 429 }) : new Response(JSON.stringify({ answers: full() })), (x) => seen.push(x));
    await r.score(vault, catalog);
    expect([calls, seen]).toEqual([2, [{ ok: true }]]);
    await r.score(vault, []);
    await resolver(reply(401, ""), (x) => seen.push(x)).nouls({}, { q: "?" }).catch(() => undefined);
    expect(seen).toHaveLength(1);
  });

  it("counts a vault answer as ok only when each resource has a valid relevance and purpose fit", async () => {
    const seen: PurposeCheckResult[] = [];
    const run = (answers: object) => resolver(reply(200, { answers }), (x) => seen.push(x)).score(vault, catalog);
    const [first, second] = catalog.map((m) => m.key);
    await run(full());
    // The scores for the policy stay as they were: the valid ones, and null for each missing one.
    const partial = await run({ ...full(), [`f_${second}`]: undefined });
    expect(partial.map((s) => s.purposeFit)).toEqual([0.9, null]);
    expect(partial.map((s) => s.relevance)).toEqual([0.9, 0.9]);
    await run({ ...full(), [`r_${first}`]: undefined });
    await run({ ...full(), [`r_${first}`]: noul(1.5) });
    await run({ ...full(), [`r_${first}`]: noul(0), [`f_${first}`]: noul(0) });
    const bad = { ok: false, reason: "bad_response" };
    expect(seen).toEqual([{ ok: true }, bad, bad, bad, { ok: true }]);
  });

  it("keeps the result of the call when the callback throws", async () => {
    const boom = () => { throw new Error("fictional"); };
    expect(await resolver(reply(200, { answers: { f_messages: noul(0.8) } }), boom).checkPurpose(message)).toEqual({ fit: 0.8 });
    await expect(resolver(reply(401, ""), boom).checkPurpose(message)).rejects.toThrow("Jev unavailable: HTTP 401");
  });

  it("cancels an error body and does not read it", async () => {
    const seen: PurposeCheckResult[] = [];
    let cancelled = 0;
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({ pull() { pulls++; }, cancel() { cancelled++; } }, { highWaterMark: 0 });
    await expect(resolver(async () => unauthorized(EXPIRED, body), (x) => seen.push(x)).checkPurpose(message)).rejects.toThrow("Jev unavailable: HTTP 401");
    expect({ seen, cancelled, pulls }).toEqual({ seen: [{ ok: false, reason: "key_expired" }], cancelled: 1, pulls: 0 });
  });

  it.each(brokenBodies.flatMap(([kind, body]) => ([[401, "key_invalid"], [429, "rate_limited"], [503, "model_unavailable"]] as const)
    .map(([status, reason]) => [status, kind, reason, body] as const)))("HTTP %i with a body that %s: records %s, then gives the original error", async (status, _kind, reason, body) => {
    const error = new Error("fictional stream error");
    const run = async (onResult?: (r: PurposeCheckResult) => void) => {
      let calls = 0;
      const r = resolver(async () => { calls++; return new Response(body(error), { status }); }, onResult, 30);
      const thrown: unknown[] = [];
      for (const check of [() => r.score(vault, catalog), () => r.checkPurpose(message)]) await check().catch((e: unknown) => thrown.push(e));
      return { thrown, calls };
    };
    const seen: PurposeCheckResult[] = [];
    const recorded = await run((x) => seen.push(x));
    const plain = await run();
    for (const { thrown, calls } of [recorded, plain]) {
      expect(calls).toBe(2);
      expect(thrown).toHaveLength(2);
      for (const e of thrown) expect(e).toBe(error);
    }
    expect(seen).toEqual([{ ok: false, reason }, { ok: false, reason }]);
  });
});

describe("a retry that also fails", () => {
  it.each([429, 503])("HTTP %i: gives the cancel error of the second response, with the record on or off", async (status) => {
    const error = new Error("fictional stream error");
    const seen: PurposeCheckResult[] = [];
    for (const onResult of [(x: PurposeCheckResult) => { seen.push(x); }, undefined]) {
      let calls = 0;
      const r = resolver(async () => new Response(++calls === 1 ? "{}" : completeBody(error), { status }), onResult);
      await expect(r.checkPurpose(message)).rejects.toBe(error);
      expect(calls).toBe(2);
    }
    expect(seen).toEqual([{ ok: false, reason: status === 429 ? "rate_limited" : "model_unavailable" }]);
  });
});

describe("the recorded state", () => {
  let clock: number;
  const T0 = Date.parse("2026-11-14T08:12:00.000Z");
  const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
  const lines: string[] = [];
  const recorder = () => purposeCheckRecorder(file, (line) => lines.push(line), () => new Date(clock));
  const failing = (reason: PurposeCheckReason): PurposeCheckResult => ({ ok: false, reason });
  beforeEach(() => { clock = T0; lines.length = 0; });

  it("keeps the first failure time over repeats, a new reason and a restart, and clears it after a success", () => {
    expect(readPurposeCheck(file)).toBe("none");
    let record = recorder();
    const step = (minutes: number, result: PurposeCheckResult) => { clock = T0 + minutes * 60_000; record(result); return readPurposeCheck(file); };
    expect(step(0, { ok: true })).toEqual({ version: 1, status: "ok", checked_at: at(0) });
    expect(step(1, failing("key_expired"))).toEqual({ version: 1, status: "failing", reason: "key_expired", checked_at: at(1), failing_since: at(1) });
    expect(step(2, failing("key_expired"))).toMatchObject({ checked_at: at(2), failing_since: at(1) });
    record = recorder();
    expect(step(3, failing("key_expired"))).toMatchObject({ checked_at: at(3), failing_since: at(1) });
    expect(step(4, failing("timeout"))).toMatchObject({ reason: "timeout", failing_since: at(1) });
    expect(step(5, { ok: true })).toEqual({ version: 1, status: "ok", checked_at: at(5) });
    expect(step(6, failing("timeout"))).toMatchObject({ failing_since: at(6) });
    expect(lines).toEqual([
      "The purpose check is failing: the OpenRouter API key expired.",
      "The purpose check is failing: the checker did not answer in time.",
      "The purpose check works again.",
      "The purpose check is failing: the checker did not answer in time.",
    ]);
  });

  it("writes a private file and leaves no temporary file", () => {
    recorder()(failing("key_expired"));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "run")).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(dir, "run"))).toEqual(["purpose-check.json"]);
  });

  it("continues after a write that fails, with one log line", () => {
    writeFileSync(join(dir, "run"), "not a folder");
    const record = recorder();
    record({ ok: true });
    record({ ok: true });
    expect(lines).toEqual(["Warden could not save the state of the purpose check."]);
  });

  it("writes the state of both transitions when the logger throws", () => {
    const record = purposeCheckRecorder(file, () => { throw new Error("fictional log error"); }, () => new Date(clock));
    record({ ok: true });
    expect(() => record(failing("key_expired"))).not.toThrow();
    expect(readPurposeCheck(file)).toMatchObject({ status: "failing", reason: "key_expired" });
    expect(() => record({ ok: true })).not.toThrow();
    expect(readPurposeCheck(file)).toMatchObject({ status: "ok" });
  });

  const good = { version: 1, status: "failing", reason: "timeout", checked_at: "2026-11-14T08:12:00.000Z", failing_since: "2026-11-14T08:12:00.000Z" };
  it.each<[string, unknown]>([
    ["an unknown reason", { ...good, reason: "other" }], ["an inherited name", { ...good, reason: "toString" }], ["an extra field", { ...good, body: "x" }],
    ["another version", { ...good, version: 2 }], ["a bad time", { ...good, failing_since: "yesterday" }], ["no start time", { ...good, failing_since: undefined }],
    ["an ok state with a reason", { ...good, status: "ok" }], ["a list", []], ["null", null],
  ])("refuses %s", (_name, value) => {
    expect(parsePurposeCheck(good)).toEqual(good);
    expect(parsePurposeCheck(value)).toBeNull();
    mkdirSync(join(dir, "run"));
    writeFileSync(file, JSON.stringify(value));
    expect(readPurposeCheck(file)).toBe("unreadable");
    recorder()({ ok: true });
    expect(readPurposeCheck(file)).toMatchObject({ status: "ok" });
  });

  it("reports a corrupt or locked file as unreadable", () => {
    recorder()({ ok: true });
    writeFileSync(file, "{");
    expect(readPurposeCheck(file)).toBe("unreadable");
    chmodSync(file, 0);
    expect(readPurposeCheck(file)).toBe("unreadable");
  });
});

describe("the purpose check item in Needs attention on the Dashboard", () => {
  const WARNING = "<strong>Purpose check</strong>";
  const PANEL = '<section class="panel needs-attention"';
  const panelOf = (page: string) => page.split(PANEL)[1]?.split("</section>")[0] ?? "";
  const owner: OwnerAuth = { authenticate: async () => ({ tenant: LOCAL_TENANT, user: "Owner", csrf: "c".repeat(43) }) };

  it("shows the reason, the start and how it clears while the check fails, and goes away after a success with no restart", async () => {
    const web = await startWeb(makeApp(), { hosts: ["127.0.0.1"], port: 0, tokenPath: join(dir, "web-token"), ownerAuth: owner });
    try {
      const page = async (path = "") => (await fetch(web.urls[0]! + path)).text();
      expect(await page()).not.toContain(PANEL);
      const record = purposeCheckRecorder(file, () => undefined, () => new Date("2026-11-14T08:12:00.000Z"));
      record({ ok: false, reason: "key_expired" });
      const failing = await page();
      // It is the only item, so the panel shows for it alone, with no link and no banner.
      const panel = panelOf(failing);
      expect(panel.match(/<li>/g)).toHaveLength(1);
      expect(panel).toContain('class="icon alert"');
      expect(panel).toMatch(/<strong>Purpose check<\/strong><p>Failing since <time datetime="2026-11-14T08:12:00\.000Z" data-full>Sat, 14 Nov 2026, [^<]* [AP]M<\/time>: the OpenRouter API key expired\. Clears after the next successful check\.<\/p>/);
      expect(panel).not.toMatch(/<a |<button|role="alert"/);
      expect(failing.split(WARNING)).toHaveLength(2);
      expect(failing).not.toContain("flash warn");
      expect(failing).not.toMatch(/[\u2013\u2014]/);
      expect(await page("approvals/pending")).not.toContain(WARNING);
      writeFileSync(file, "{");
      expect(await page()).not.toContain(WARNING);
      record({ ok: false, reason: "key_expired" });
      expect(await page()).toContain(WARNING);
      record({ ok: true });
      const recovered = await page();
      expect(recovered).not.toContain(WARNING);
      expect(recovered).not.toContain(PANEL);
    } finally { await web.close(); }
  });

  it("shows next to a broken account, and leaves only the account after a success", async () => {
    const app = makeApp();
    app.emailAccounts.add("demo", "demo@example.com", "api");
    const web = await startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath: join(dir, "web-token"), ownerAuth: owner });
    try {
      const panel = async () => panelOf(await (await fetch(web.urls[0]!)).text());
      const before = await panel();
      expect(before).toContain("demo@example.com");
      const record = purposeCheckRecorder(file, () => undefined);
      record({ ok: false, reason: "timeout" });
      const both = await panel();
      expect(both.match(/<li>/g)).toHaveLength(2);
      expect(both).toContain(WARNING);
      expect(both).toContain("demo@example.com");
      expect(both.match(/<a /g)).toHaveLength(1);
      record({ ok: true });
      expect(await panel()).toBe(before);
    } finally { await web.close(); }
  });

  it("does not show the item without an owner session or on a hosted page", async () => {
    purposeCheckRecorder(file, () => undefined)({ ok: false, reason: "timeout" });
    const app = makeApp();
    ensureWebToken(join(dir, "web-token"));
    const web = await startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath: join(dir, "web-token") });
    try {
      const form = await (await fetch(web.urls[0]! + "login")).text();
      expect(form).toContain('name="token"');
      expect(form).not.toContain(WARNING);
    } finally { await web.close(); }

    const own = localAdmin(app, { settings: new LocalConfigProvider(join(dir, "config.yaml")), webTokenPath: join(dir, "web-token"), now: Date.now });
    try {
      const page = async (extra: object) => (await createWebFetchHandler(app, { tenant: LOCAL_TENANT, ownerAuth: owner, admin: own.admin, assets: new DiskAssetManifest(),
        originPolicy: new WebOriginPolicy(new Set(["owner.example"])), purposeCheck: () => readPurposeCheck(file) as PurposeCheckState, ...extra,
      })(new Request("https://owner.example/", { headers: { host: "owner.example" } }))).text();
      expect(await page({})).toContain(WARNING);
      const hosted = await page({ hosted: { enabled: true } });
      expect(hosted).toContain("Dashboard");
      expect(hosted).not.toContain(WARNING);
    } finally { own.close(); }
  });
});

describe("the decision of a request", () => {
  it.each([401, 200])("stays the same with the record on: HTTP %i turns an allow into an ask", async (status) => {
    const run = async (onResult?: (r: PurposeCheckResult) => void) => {
      const app = buildApp(testConfig(), tempDb(), resolver(reply(status, status === 200 ? { answers: {} } : problem(401, "API key expired")), onResult));
      for (const [key, value] of Object.entries(FICTIONAL)) app.vault.set(key, value);
      app.rules.setOwnerRule("*", WINES, "allow");
      const approver = new FakeApprover("elicitation");
      const answer = await app.warden.requestData({ agent: app.agents.add("codex", {}).agent, approver }, { resource: WINES, purpose: "Book dinner" });
      const { entry } = app.audit.tail(1)[0]!;
      const kept = JSON.stringify(app.audit.tail(10));
      app.close();
      return { answer: { ...answer, pending: answer.pending?.items }, prompt: approver.prompts[0]!.items, items: entry.items, jev: entry.jev, fields: Object.keys(entry), kept };
    };
    const { kept, ...recorded } = await run(purposeCheckRecorder(file, () => undefined));
    const { kept: _before, ...plain } = await run();
    expect(recorded).toEqual(plain);
    expect(recorded.prompt[0]!.reason).toContain("purpose check unavailable");
    expect(recorded.answer.items).toEqual([]);
    expect(kept).not.toContain(MARKER);
    expect(kept).not.toContain(KEY);
    expect(existsSync(file)).toBe(true);
  });

  it.each(brokenBodies.flatMap(([kind, body]) => [401, 429, 503].map((status) => [status, kind, body] as const)))("stays the same with the record on: HTTP %i with a body that %s gives no data and asks nothing", async (status, _kind, body) => {
    const run = async (onResult?: (r: PurposeCheckResult) => void) => {
      const broken = async () => new Response(body(new Error("fictional stream error")), { status });
      const app = buildApp(testConfig(), tempDb(), resolver(broken, onResult));
      for (const [key, value] of Object.entries(FICTIONAL)) app.vault.set(key, value);
      app.rules.setOwnerRule("*", WINES, "allow");
      const approver = new FakeApprover("elicitation");
      const outcome = await app.warden.requestData({ agent: app.agents.add("codex", {}).agent, approver }, { resource: WINES, purpose: "Book dinner" })
        .then((answer) => ({ items: answer.items, status: answer.status }), (error: Error) => ({ error: `${error.name}: ${error.message}` }));
      app.close();
      return { outcome, prompts: approver.prompts.length };
    };
    const recorded = await run(purposeCheckRecorder(file, () => undefined));
    expect(recorded).toEqual(await run());
    expect(recorded.prompts).toBe(0);
    expect(readPurposeCheck(file)).toMatchObject({ status: "failing" });
  });
});
