import { createECDH, createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app.js";
import { confirmCode, DeviceStore, deviceName, p256Key, verifySignature } from "../src/device-pairing.js";
import { canonicalJson, contentHash, decisionMessage, deviceApi, isoTime, type SelfHostedApproval } from "../src/web/device-api.js";
import { createWebFetchHandler } from "../src/handlers/web.js";
import { LOCAL_TENANT } from "../src/ports/auth.js";
import { LocalConfigProvider } from "../src/ports/config.js";
import { localPaths } from "../src/ports/paths.js";
import { HOSTED } from "../src/ports/profile.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { selfHostedPush } from "../src/runtime/self-hosted-push.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import { ensureWebToken, readWebToken, rotateWebToken } from "../src/web/auth.js";
import { LocalOwnerAuth } from "../src/web/owner-auth.js";
import { startWeb, type WebOptions, type WebServer } from "../src/web/server.js";
import { makeApp } from "./helpers.js";

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; text: string; json: any };
const ORIGIN = "https://box.example.ts.net:7443";

let dir: string, tokenPath: string, clock: number, app: App, web: WebServer, cookie: string, csrf: string, agentToken: string;
/** The transport of the push. No test reaches the network. */
const pushFetch = vi.fn<typeof fetch>();
/** The check of a credential by Warden Cloud, before Warden stores it. */
const verifyFetch = vi.fn<typeof fetch>();
const VERIFY_URL = "https://app.salvorsecurity.com/api/mobile/self-hosted/verify";
const cloudFetch: typeof fetch = (input, init) => (input === VERIFY_URL ? verifyFetch : pushFetch)(input, init);

function send(method: string, path: string, body?: { json?: unknown; form?: Record<string, string>; raw?: string }, headers: Record<string, string> = {}): Promise<Reply> {
  const data = body?.form ? new URLSearchParams(body.form).toString() : body?.raw ?? (body ? JSON.stringify(body.json) : undefined);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: web.port, method, path, headers: { Host: `127.0.0.1:${web.port}`,
      ...(data !== undefined ? { "Content-Type": body!.form ? "application/x-www-form-urlencoded" : "application/json", "Content-Length": String(Buffer.byteLength(data)) } : {}), ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: unknown;
        try { json = JSON.parse(text); } catch { /* A page. */ }
        resolve({ status: res.statusCode!, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    req.end(data);
  });
}
/** Sends the headers and the first byte of the body. finish() sends the rest, so the test decides when the body ends. */
function hold(phone: Phone, path: string, json: unknown): { started: Promise<void>; finish(): void; reply: Promise<Reply> } {
  const data = Buffer.from(JSON.stringify(json));
  let started!: Promise<void>;
  let finish!: () => void;
  const reply = new Promise<Reply>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: web.port, method: "POST", path, headers: { Host: `127.0.0.1:${web.port}`, Authorization: `Bearer ${phone.token}`, "Content-Type": "application/json", "Content-Length": String(data.length) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => { const text = Buffer.concat(chunks).toString("utf8"); resolve({ status: res.statusCode!, headers: res.headers, text, json: JSON.parse(text) }); });
    });
    req.on("error", reject);
    started = new Promise((sent) => req.write(data.subarray(0, 1), () => sent()));
    finish = () => req.end(data.subarray(1));
  });
  return { started, finish, reply };
}
/** Starts every request before one body ends, so each passes the first check of its token. Then all of them end together. */
async function race(calls: Array<{ phone: Phone; path: string; json: unknown }>, between: () => void = () => undefined): Promise<Reply[]> {
  const held = calls.map(({ phone, path, json }) => hold(phone, path, json));
  await Promise.all(held.map((h) => h.started));
  // One answered request on a new connection: the server read the earlier headers.
  for (const { phone } of calls) await call(phone, "GET", "/api/device/me");
  between();
  for (const h of held) h.finish();
  return Promise.all(held.map((h) => h.reply));
}
const get = (path: string) => send("GET", path, undefined, { Cookie: cookie });
const post = (path: string, form: Record<string, string> = {}) => send("POST", path, { form: { csrf, ...form } }, { Cookie: cookie });
const refusal = (reply: Reply) => [reply.status, reply.json?.error];

/** Starts the web app with the token file at tokenPath, and signs the owner in. */
async function serve(token: string): Promise<void> {
  web = await startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath, publicOrigins: [ORIGIN], instanceName: "Test Mac", now: () => clock });
  const form = await send("GET", "/login");
  const login = (form.headers["set-cookie"] as string[])[0]!.split(";")[0]!;
  const done = await send("POST", "/login", { form: { csrf: /name="csrf" value="([^"]+)"/.exec(form.text)![1]!, token } }, { Cookie: login });
  cookie = (done.headers["set-cookie"] as string[])[0]!.split(";")[0]!;
  csrf = /name="csrf" value="([^"]+)"/.exec((await get("/settings")).text)![1]!;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "warden-devices-"));
  tokenPath = join(dir, "web-token");
  const { token } = ensureWebToken(tokenPath);
  clock = Date.parse("2026-12-31T18:00:00.000Z");
  pushFetch.mockReset().mockImplementation(async () => new Response(null, { status: 202 }));
  verifyFetch.mockReset().mockImplementation(async () => Response.json({ valid: true }));
  app = makeApp({}, () => new Date(clock), { pushFetch: cloudFetch, ports: { paths: localPaths({ env: { WARDEN_HOME: dir } }) } });
  agentToken = app.agents.add("claude-code", { label: "Claude Code" }).token;
  await serve(token);
});
afterEach(async () => { await web.close(); rmSync(dir, { recursive: true, force: true }); });

function phoneKey(): { x963: string; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { x963: publicKey.export({ format: "der", type: "spki" }).subarray(-65).toString("base64"), privateKey };
}
async function start() {
  const page = await post("/devices/pair/start");
  expect(page.status).toBe(200);
  const uri = new URL(/<code>(warden:[^<]+)<\/code>/.exec(page.text)![1]!.replaceAll("&#38;", "&"));
  return { page, uri, code: uri.searchParams.get("code")!, session: /data-pairing="\/devices\/pair\/(pair_[^"]+)"/.exec(page.text)![1]! };
}
const register = (code: string, x963: string, name = "Fictional iPhone") => send("POST", "/api/device/pair/register", { json: { code, device_name: name, public_key_x963_b64: x963 } });
const poll = (r: any) => send("POST", "/api/device/pair/status", { json: { session_id: r.session_id, poll_secret: r.poll_secret } });

interface Phone { token: string; id: string; instance: string; privateKey: KeyObject }
async function pair(name?: string): Promise<Phone> {
  const key = phoneKey();
  const { code, session } = await start();
  const registered = (await register(code, key.x963, name)).json;
  expect((await post(`/devices/pair/${session}/confirm`)).headers.location).toBe("/devices?ok=paired");
  const { device_token } = (await poll(registered)).json;
  return { token: device_token, id: registered.device_id, instance: registered.instance_id, privateKey: key.privateKey };
}
const call = (phone: Phone, method: string, path: string, json?: unknown) => send(method, path, json === undefined ? undefined : { json }, { Authorization: `Bearer ${phone.token}` });

const request = (purpose = "Fill in a form") => app.pending.create({ agent: "claude-code", question: "Share the home address", purpose, taskId: null,
  items: [{ uri: app.vault.getMeta("home_address")!.uri, description: "Home address", reason: "Your rule asks first" }] }, 1);

async function signed(phone: Phone, id: string, decision: string, change: Record<string, unknown> = {}, key = phone.privateKey) {
  const shown = (await call(phone, "GET", `/api/device/approvals/${id}`)).json?.approval as SelfHostedApproval | undefined;
  const nonce = (await call(phone, "POST", "/api/device/nonce", { request_id: id })).json;
  const body = { decision, instance_id: phone.instance, request_id: id, content_hash: shown?.content_hash ?? "0".repeat(64), nonce: nonce.nonce, expires_at: nonce.expires_at, ...change };
  return { ...body, signature_b64: sign("sha256", Buffer.from(decisionMessage(body as any)), { key, dsaEncoding: "ieee-p1363" }).toString("base64") };
}
const CREDENTIAL = `warden_shpush_${"Ab3_-".repeat(8)}xyz`;
const DAY = 24 * 3_600_000;
const secret = (kind: "shpush" | "shrev") => `warden_${kind}_${randomBytes(32).toString("base64url")}`;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
interface PushChange { credential?: string; revocation?: string; expires_at?: string; key?: KeyObject; domain?: string; device_id?: string }
/** The signed body of POST push. The text is from the contract (docs/devices.md), not from the code of Warden. */
async function pushBody(phone: Phone, change: PushChange = {}) {
  const { nonce } = (await call(phone, "POST", "/api/device/push/nonce", {})).json ?? {};
  const body = { instance_id: phone.instance, registration_id: digest(change.revocation ?? secret("shrev")), push_credential: change.credential ?? CREDENTIAL,
    expires_at: change.expires_at ?? new Date(clock + 7 * DAY).toISOString(), nonce: nonce ?? "nonce_none" };
  const text = [change.domain ?? "warden-push-install-v1", body.instance_id, change.device_id ?? phone.id, body.registration_id, digest(body.push_credential), body.expires_at, body.nonce].join("\n");
  return { ...body, signature_b64: sign("sha256", Buffer.from(text), { key: change.key ?? phone.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64") };
}
const registerPush = async (phone: Phone, change?: PushChange) => call(phone, "POST", "/api/device/push", await pushBody(phone, change));
/** The device and its credential, in the order of the registration. */
const storedPush = () => app.db.prepare("SELECT device_id, credential FROM device_push_credentials ORDER BY rowid").raw().all();
const pushOf = async (phone: Phone) => { const { push_configured, push_registration_id, push_expires_at } = (await call(phone, "GET", "/api/device/me")).json; return [push_configured, push_registration_id, push_expires_at]; };
const NONE = [false, null, null];
/** The push leaves after the current work. Two rounds pass each step of it. */
const settle = async () => { for (let i = 0; i < 2; i++) await new Promise((done) => setImmediate(done)); };

const decide = (phone: Phone, id: string, body: unknown) => call(phone, "POST", `/api/device/approvals/${id}/decision`, body);
const state = (id: string) => app.pending.peek(id)!.items[0]!.state;

describe("pairing", () => {
  it("shows the QR code and the link, and the owner must confirm before the phone gets its token one time", async () => {
    const { page, uri, code, session } = await start();
    expect(page.text).toContain('<svg class="qr"');
    expect(page.headers["cache-control"]).toBe("no-store");
    expect([uri.protocol, uri.host, uri.searchParams.get("v"), uri.searchParams.get("url")]).toEqual(["warden:", "pair", "1", ORIGIN]);
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const fingerprint = uri.searchParams.get("fp")!;
    const meta = app.db.prepare("SELECT * FROM device_instance_meta").get() as any;
    expect(fingerprint).toBe(createHash("sha256").update(meta.public_key_spki).digest("hex"));
    expect(uri.searchParams.get("id")).toMatch(/^inst_[A-Za-z0-9_-]{24}$/);
    expect((await get(`/devices/pair/${session}`)).text).toContain('data-pairing-state="open"');

    const { x963 } = phoneKey();
    const registered = await register(code, x963);
    expect(registered.status).toBe(200);
    expect(registered.json).toEqual({ session_id: session, device_id: expect.stringMatching(/^dev_/), instance_id: uri.searchParams.get("id"), instance_name: "Test Mac", instance_fingerprint: fingerprint,
      confirm_code: confirmCode(code, x963, fingerprint), poll_secret: expect.any(String), expires_at: "2026-12-31T18:05:00.000Z" });
    const waiting = { status: "pending", device_id: registered.json.device_id, expires_at: "2026-12-31T18:05:00.000Z" };
    expect((await poll(registered.json)).json).toEqual(waiting);
    expect(app.db.prepare("SELECT count(*) FROM paired_devices").pluck().get()).toBe(0);
    for (const path of ["/devices", `/devices/pair/${session}`]) {
      const text = (await get(path)).text;
      expect(text).toContain("Fictional iPhone");
      expect(text).toContain(registered.json.confirm_code);
    }
    // The database never holds the code or the poll secret.
    expect(JSON.stringify(app.db.prepare("SELECT * FROM device_pairing_sessions").all())).not.toMatch(new RegExp(`${code}|${registered.json.poll_secret}`));

    await post(`/devices/pair/${session}/confirm`);
    expect(refusal(await send("POST", "/api/device/pair/status", { json: { session_id: session, poll_secret: "wrong" } }))).toEqual([401, "unauthorized"]);
    const first = (await poll(registered.json)).json;
    expect(first).toMatchObject({ status: "confirmed", device_id: registered.json.device_id, device_token: expect.stringMatching(/^warden_dev_[A-Za-z0-9_-]{43}$/), instance_fingerprint: fingerprint });
    expect((await poll(registered.json)).json).not.toHaveProperty("device_token");
    expect(JSON.stringify([app.db.prepare("SELECT * FROM device_pairing_sessions").all(), app.db.prepare("SELECT * FROM paired_devices").all()])).not.toContain(first.device_token);
    expect((await send("GET", "/api/device/me", undefined, { Authorization: `Bearer ${first.device_token}` })).json).toEqual({ instance_id: first.instance_id, instance_name: "Test Mac", device_id: first.device_id,
      device_name: "Fictional iPhone", paired_at: "2026-12-31T18:00:00.000Z", push_configured: false, push_registration_id: null, push_expires_at: null });
    expect((await get("/devices")).text).toContain("Fictional iPhone");
  });

  it("refuses a used, an expired and an unknown code", async () => {
    const { x963 } = phoneKey();
    const used = await start();
    expect((await register(used.code, x963)).status).toBe(200);
    expect(refusal(await register(used.code, x963))).toEqual([409, "pairing_code_used"]);
    const late = await start();
    clock += 5 * 60_000;
    expect(refusal(await register(late.code, x963))).toEqual([410, "pairing_code_expired"]);
    expect(refusal(await register("no-such-code", x963))).toEqual([404, "pairing_code_invalid"]);
    // The phone that nobody confirmed in time cannot be confirmed later.
    expect((await post(`/devices/pair/${used.session}/confirm`)).status).toBe(409);
  });

  it("an expired code gives 410 after each use of it, before and after a poll", async () => {
    const { x963 } = phoneKey();
    const [waiting, rejected, confirmed] = [await start(), await start(), await start()];
    const registered = (await register(waiting.code, x963)).json;
    await register(rejected.code, x963);
    await post(`/devices/pair/${rejected.session}/reject`);
    await register(confirmed.code, x963);
    clock += 5 * 60_000 - 1;
    // The confirmation gives the token two minutes more. The code gets none of them.
    await post(`/devices/pair/${confirmed.session}/confirm`);
    for (const { code } of [waiting, rejected, confirmed]) expect(refusal(await register(code, x963))).toEqual([409, "pairing_code_used"]);
    clock += 1;
    for (const { code } of [waiting, rejected, confirmed]) expect(refusal(await register(code, x963))).toEqual([410, "pairing_code_expired"]);
    expect((await poll(registered)).json).toEqual({ status: "expired" });
    expect(refusal(await register(waiting.code, x963))).toEqual([410, "pairing_code_expired"]);
  });

  it("two iPhones cannot take one code, and two polls cannot take one token", async () => {
    const { code, session } = await start();
    const taken = await Promise.all([register(code, phoneKey().x963, "One"), register(code, phoneKey().x963, "Two")]);
    expect(taken.map((r) => r.status).sort()).toEqual([200, 409]);
    await post(`/devices/pair/${session}/confirm`);
    const registered = taken.find((r) => r.status === 200)!.json;
    const polls = await Promise.all(Array.from({ length: 5 }, () => poll(registered)));
    expect(polls.filter((r) => r.json.device_token !== undefined)).toHaveLength(1);
  });

  it("a rejected phone gets no token", async () => {
    const { code, session } = await start();
    const registered = (await register(code, phoneKey().x963)).json;
    expect((await post(`/devices/pair/${session}/reject`)).headers.location).toBe("/devices?ok=pairing-ended");
    expect((await poll(registered)).json).toEqual({ status: "rejected" });
    expect((await post(`/devices/pair/${session}/confirm`)).status).toBe(409);
    expect(app.db.prepare("SELECT count(*) FROM paired_devices").pluck().get()).toBe(0);
  });

  it("a token that the phone never collects goes, with its device", async () => {
    const { code, session } = await start();
    const registered = (await register(code, phoneKey().x963)).json;
    clock += 4.9 * 60_000;
    await post(`/devices/pair/${session}/confirm`);
    clock += 60_000;
    expect(app.db.prepare("SELECT pending_token_plaintext_once FROM device_pairing_sessions").pluck().get()).toMatch(/^warden_dev_/);
    clock += 60_000;
    expect((await poll(registered)).json).toEqual({ status: "expired" });
    expect(app.db.prepare("SELECT pending_token_plaintext_once FROM device_pairing_sessions").pluck().get()).toBeNull();
    expect((await get("/devices")).text).toContain("No paired iPhones");
  });

  it("refuses a bad key, a bad name and a body that is no JSON object, and the code stays open", async () => {
    const { code } = await start();
    const { x963 } = phoneKey();
    const point = Buffer.from(x963, "base64");
    const off = Buffer.from(point); off[64]! ^= 1;
    const compressed = Buffer.from(point); compressed[0] = 2;
    for (const bad of [off.toString("base64"), compressed.toString("base64"), point.subarray(0, 64).toString("base64"), `${x963}\n`, "x"]) expect(refusal(await register(code, bad))).toEqual([400, "invalid_public_key"]);
    for (const bad of ["  ", "x".repeat(81), "a\nb", "a\u202eb"]) expect(refusal(await register(code, x963, bad))).toEqual([400, "invalid_device_name"]);
    for (const raw of ["[]", "null", "{", "1"]) expect(refusal(await send("POST", "/api/device/pair/register", { raw }))).toEqual([400, "invalid_request"]);
    expect((await register(code, x963, "<b>Phone</b>")).status).toBe(200);
    expect((await get("/devices")).text).not.toContain("<b>Phone</b>");
  });

  it("has a fixed confirm code, and takes the point of another library", () => {
    expect(confirmCode("code", "key", "fp")).toMatch(/^[A-HJ-NP-Z2-9]{3}-[A-HJ-NP-Z2-9]{3}$/);
    // The rule for the iOS app: 5 bits for each character, from the highest bit of the hash.
    const bits = [...createHash("sha256").update("warden-pair-confirm-v1:code:key:fp").digest()].map((b) => b.toString(2).padStart(8, "0")).join("");
    const text = Array.from({ length: 6 }, (_, i) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[parseInt(bits.slice(i * 5, i * 5 + 5), 2)]).join("");
    expect(confirmCode("code", "key", "fp").replace("-", "")).toBe(text);
    const ecdh = createECDH("prime256v1");
    expect(p256Key(ecdh.generateKeys("base64"))).not.toBeNull();
    expect(deviceName(" Jay\u2019s iPhone ")).toBe("Jay\u2019s iPhone");
  });
});

describe("the address in the QR code", () => {
  /** A second web app on the same database and the same owner session file. */
  async function other(options: Partial<WebOptions>, work: () => Promise<void>): Promise<void> {
    const main = web;
    web = await startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath, instanceName: "Test Mac", now: () => clock, ...options });
    try { await work(); } finally { await web.close(); web = main; }
  }
  const sessions = () => app.db.prepare("SELECT count(*) FROM device_pairing_sessions").pluck().get();

  it("refuses an HTTP address before it makes a session, and tells the owner what to do", async () => {
    for (const options of [{}, { deviceOrigin: "http://100.64.0.1:7420" }]) {
      await other(options, async () => {
        const page = await post("/devices/pair/start");
        expect(page.status).toBe(409);
        expect(page.text).toContain("An iPhone needs an HTTPS address. Set web.public_origins in config.yaml");
        expect(page.text).not.toMatch(/warden:\/\/pair|class="qr"/);
      });
    }
    expect(sessions()).toBe(0);
  });

  it("takes the first HTTPS address: the approval address, then the public addresses", async () => {
    const second = "https://second.example.ts.net";
    for (const [options, expected] of [
      [{ deviceOrigin: `${second}/`, publicOrigins: [ORIGIN, second] }, second],
      [{ deviceOrigin: "http://100.64.0.1:7420", publicOrigins: [ORIGIN, second] }, ORIGIN],
      // The server accepts the name without the last dot.
      [{ publicOrigins: ["https://second.example.ts.net./"] }, second],
    ] as const) await other({ ...options, publicOrigins: [...options.publicOrigins] }, async () => { expect((await start()).uri.searchParams.get("url")).toBe(expected); });
  });

  it("skips an HTTPS approval address that the server does not accept, and the phone can register at the address in the code", async () => {
    // The same name on another port is another host.
    for (const deviceOrigin of ["https://elsewhere.example.ts.net", "https://box.example.ts.net"]) {
      await other({ deviceOrigin, publicOrigins: [ORIGIN] }, async () => {
        const { uri, code } = await start();
        const origin = uri.searchParams.get("url")!;
        expect(origin).toBe(ORIGIN);
        const json = { code, device_name: "Fictional iPhone", public_key_x963_b64: phoneKey().x963 };
        expect((await send("POST", "/api/device/pair/register", { json }, { Host: new URL(deviceOrigin).host })).status).toBe(421);
        expect((await send("POST", "/api/device/pair/register", { json }, { Host: new URL(origin).host })).status).toBe(200);
      });
    }
  });

  it("refuses an HTTPS approval address that the server does not accept when there is no public address", async () => {
    await other({ deviceOrigin: "https://elsewhere.example.ts.net" }, async () => {
      const page = await post("/devices/pair/start");
      expect(page.status).toBe(409);
      expect(page.text).toContain("An iPhone needs an HTTPS address. Set web.public_origins in config.yaml");
      expect(page.text).not.toMatch(/warden:\/\/pair|class="qr"/);
    });
    expect(sessions()).toBe(0);
  });
});

describe("the removal of a token that nobody collects", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }); });
  afterEach(() => { vi.useRealTimers(); });
  const rows = () => app.db.prepare("SELECT status, pending_token_plaintext_once AS token FROM device_pairing_sessions").all();
  const revoked = () => app.db.prepare("SELECT revoked_at FROM paired_devices").pluck().all();
  const uncollected = async () => {
    const { code, session } = await start();
    await register(code, phoneKey().x963);
    await post(`/devices/pair/${session}/confirm`);
    expect(rows()).toEqual([{ status: "confirmed", token: expect.stringMatching(/^warden_dev_/) }]);
  };
  const again = () => startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath, publicOrigins: [ORIGIN], now: () => clock });

  it("the timer removes it at its end, with no request, and the close of the server stops the timer", async () => {
    await uncollected();
    const second = await again();
    try {
      expect(vi.getTimerCount()).toBe(1);
      clock += 5 * 60_000 - 1;
      vi.advanceTimersByTime(5_000);
      expect(rows()).toEqual([{ status: "confirmed", token: expect.any(String) }]);
      clock += 1;
      vi.advanceTimersByTime(5_000);
      expect(rows()).toEqual([{ status: "expired", token: null }]);
      expect(revoked()).toEqual([expect.any(String)]);
    } finally { await second.close(); }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the start of the server removes it", async () => {
    await uncollected();
    clock += 5 * 60_000;
    expect(rows()).toEqual([{ status: "confirmed", token: expect.any(String) }]);
    await (await again()).close();
    expect(rows()).toEqual([{ status: "expired", token: null }]);
    expect(revoked()).toEqual([expect.any(String)]);
  });

  it("a database error does not stop the server or the timer", async () => {
    await uncollected();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    app.db.exec("CREATE TEMP TRIGGER no_sweep BEFORE UPDATE ON device_pairing_sessions BEGIN SELECT RAISE(ABORT, 'fictional'); END");
    clock += 5 * 60_000;
    const second = await again();
    try {
      expect(log).toHaveBeenCalledWith("[warden-web] warning: the ended pairings could not be removed. Warden tries again.");
      vi.advanceTimersByTime(10_000);
      expect(log).toHaveBeenCalledTimes(1);
      app.db.exec("DROP TRIGGER no_sweep");
      vi.advanceTimersByTime(5_000);
      expect(rows()).toEqual([{ status: "expired", token: null }]);
    } finally { log.mockRestore(); await second.close(); }
  });
});

describe("a body that the device API cannot read", () => {
  it("gets JSON for 413 and 415 on every POST route, also for a browser", async () => {
    const phone = await pair();
    const posts = web.routes.filter((r) => r.access === "device" && r.method === "POST");
    expect(posts).toHaveLength(8);
    const large = JSON.stringify({ text: "x".repeat(200_000) });
    for (const route of posts) {
      const path = route.path.replace(":request", "req_AAAAAAAAAAAA");
      for (const headers of [{}, { Accept: "text/html" }] as Array<Record<string, string>>) {
        const auth = { Authorization: `Bearer ${phone.token}`, ...headers };
        const tooLarge = await send("POST", path, { raw: large }, auth);
        expect([route.name, ...refusal(tooLarge)]).toEqual([route.name, 413, "payload_too_large"]);
        const form = await send("POST", path, { form: { a: "b" } }, auth);
        expect([route.name, ...refusal(form)]).toEqual([route.name, 415, "unsupported_media_type"]);
        for (const reply of [tooLarge, form]) expect(reply.headers["content-type"]).toBe("application/json; charset=utf-8");
      }
    }
    // The owner pages keep their plain text.
    expect(await send("POST", "/devices/pair/start", { json: {} }, { Cookie: cookie })).toMatchObject({ status: 415, text: "Send a form." });
  });
});

describe("a signed decision", () => {
  it.each([["approve", "approved_once", "approved", "allow_once"], ["deny", "denied", "denied", "deny"]])("%s works, and the audit log names the iPhone", async (decision, after, status, answer) => {
    const phone = await pair();
    const { id } = request();
    const list = (await call(phone, "GET", "/api/device/approvals")).json;
    expect(list).toMatchObject({ instance_id: phone.instance, instance_name: "Test Mac", approvals: [{ id, agent: "Claude Code", agent_id: "claude-code", integration: "vault", summary: "Share the home address", purpose: "Fill in a form" }] });
    const [shown] = list.approvals;
    expect(shown.content_hash).toBe(contentHash(shown));
    const reply = await decide(phone, id, await signed(phone, id, decision));
    expect([reply.status, reply.json]).toEqual([200, { id, decision, status }]);
    expect(state(id)).toBe(after);
    expect(app.audit.tail(1)[0]!.entry).toMatchObject({ tool: "owner_decision", request_id: id, approved_by: { surface: "device", user: phone.id, device_name: "Fictional iPhone" }, items: [{ approval: answer }] });
    expect((await call(phone, "GET", "/api/device/approvals")).json.approvals).toEqual([]);
    expect((await call(phone, "GET", `/api/device/approvals/${id}`)).status).toBe(404);
  });

  it("refuses the signature of another key, and a signature over other values", async () => {
    const phone = await pair();
    const { id } = request();
    expect(refusal(await decide(phone, id, await signed(phone, id, "approve", {}, phoneKey().privateKey)))).toEqual([401, "invalid_signature"]);
    expect(refusal(await decide(phone, id, { ...await signed(phone, id, "deny"), decision: "approve" }))).toEqual([401, "invalid_signature"]);
    const body = await signed(phone, id, "approve");
    expect(refusal(await decide(phone, id, { ...body, signature_b64: "AAAA" }))).toEqual([401, "invalid_signature"]);
    // The bad signature used the nonce.
    expect(refusal(await decide(phone, id, body))).toEqual([409, "nonce_replayed"]);
    expect(state(id)).toBe("pending");
  });

  it("a nonce works one time, for its own request and its own iPhone, for 120 seconds", async () => {
    const phone = await pair();
    const other = await pair("Second iPhone");
    const [a, b] = [request(), request("Another purpose")];
    const body = await signed(phone, a.id, "deny");
    expect(refusal(await decide(phone, b.id, await signed(phone, b.id, "deny", { nonce: body.nonce })))).toEqual([409, "nonce_invalid"]);
    expect(refusal(await decide(other, a.id, await signed(other, a.id, "deny", { nonce: body.nonce })))).toEqual([409, "nonce_invalid"]);
    expect((await decide(phone, a.id, body)).status).toBe(200);
    expect(refusal(await decide(phone, a.id, body))).toEqual([409, "nonce_replayed"]);
    const late = await signed(phone, b.id, "deny");
    clock += 121_000;
    expect(refusal(await decide(phone, b.id, late))).toEqual([400, "decision_expired"]);
    expect(state(b.id)).toBe("pending");
  });

  it("refuses a wrong end time, and a decision for another request or instance", async () => {
    const phone = await pair();
    const { id } = request();
    for (const [change, status, error] of [
      [{ expires_at: "2026-12-31T17:59:59.000Z" }, 400, "decision_expired"], [{ expires_at: "2026-12-31T19:00:00.000Z" }, 400, "invalid_expires_at"], [{ expires_at: "tomorrow" }, 400, "invalid_expires_at"],
      [{ request_id: "req_AAAAAAAAAAAA" }, 400, "request_mismatch"], [{ instance_id: "inst_AAAA" }, 400, "instance_mismatch"], [{ decision: "allow_always" }, 400, "invalid_decision"],
    ] as const) expect(refusal(await decide(phone, id, await signed(phone, id, "approve", change)))).toEqual([status, error]);
    expect(state(id)).toBe("pending");
  });

  it("refuses a date and a time that do not exist, and keeps the nonce", async () => {
    const phone = await pair();
    const { id } = request();
    const bad = ["2026-13-01T00:00:00Z", "2026-12-40T00:00:00Z", "2026-02-30T00:00:00Z", "2027-02-29T00:00:00Z", "2027-04-31T00:00:00Z", "2026-00-10T00:00:00Z", "2026-12-00T00:00:00Z", "2026-12-31T25:00:00Z",
      "2026-12-31T24:00:00Z", "2026-12-31T18:60:00Z", "2026-12-31T18:01:60Z", "2026-12-31T18:01:00+24:00", "2026-12-31T18:01:00+01:60", "2026-12-31T18:01:00", "2026-12-31", "2026-12-31 18:01:00Z", " 2026-12-31T18:01:00Z"];
    for (const expires_at of bad) {
      expect([expires_at, isoTime(expires_at)]).toEqual([expires_at, NaN]);
      expect([expires_at, ...refusal(await decide(phone, id, await signed(phone, id, "approve", { expires_at })))]).toEqual([expires_at, 400, "invalid_expires_at"]);
    }
    expect(app.db.prepare("SELECT count(*) FROM device_nonces WHERE used_at IS NOT NULL").pluck().get()).toBe(0);
    expect(isoTime("2028-02-29T23:59:59.123Z")).toBe(Date.UTC(2028, 1, 29, 23, 59, 59, 123));
    // The local date of an offset can be another day than the UTC date.
    expect(isoTime("2027-01-01T00:01:00+06:00")).toBe(Date.UTC(2026, 11, 31, 18, 1));
    expect((await decide(phone, id, await signed(phone, id, "approve", { expires_at: "2027-01-01T00:01:00+06:00" }))).status).toBe(200);
  });

  it("a nonce ends at 120 seconds, and a decision cannot end after its nonce", async () => {
    const phone = await pair();
    const [a, b] = [request(), request("Another purpose")];
    const first = await signed(phone, a.id, "deny");
    expect(first.expires_at).toBe("2026-12-31T18:02:00.000Z");
    // A decision with a later end is refused, and it does not use the nonce.
    const nonce = { nonce: first.nonce };
    expect(refusal(await decide(phone, a.id, await signed(phone, a.id, "deny", { ...nonce, expires_at: "2026-12-31T18:02:00.001Z" })))).toEqual([400, "invalid_expires_at"]);
    const late = await signed(phone, b.id, "deny");
    clock += 119_999;
    expect((await decide(phone, a.id, first)).status).toBe(200);
    clock += 1;
    // At its end exactly: the decision is still in time, and the nonce is not.
    expect(refusal(await decide(phone, b.id, late))).toEqual([409, "nonce_expired"]);
    clock += 1;
    expect(refusal(await decide(phone, b.id, late))).toEqual([400, "decision_expired"]);
    expect(refusal(await decide(phone, b.id, await signed(phone, b.id, "deny", { nonce: late.nonce })))).toEqual([409, "nonce_expired"]);
    expect(state(b.id)).toBe("pending");
    expect((await decide(phone, b.id, await signed(phone, b.id, "deny"))).status).toBe(200);
  });

  it("five copies of one decision at the same time give one decision", async () => {
    const phone = await pair();
    const { id } = request();
    const json = await signed(phone, id, "approve");
    const replies = await race(Array.from({ length: 5 }, () => ({ phone, path: `/api/device/approvals/${id}/decision`, json })));
    expect(replies.map((r) => r.json.error ?? r.status).sort()).toEqual([200, ...Array(4).fill("nonce_replayed")]);
    expect(state(id)).toBe("approved_once");
    expect(app.audit.tail(20).filter(({ entry }) => entry.tool === "owner_decision")).toHaveLength(1);
  });

  it("an approval and a denial of two iPhones at the same time give one decision", async () => {
    const [one, two] = [await pair("One"), await pair("Two")];
    const { id } = request();
    const path = `/api/device/approvals/${id}/decision`;
    const replies = await race([{ phone: one, path, json: await signed(one, id, "approve") }, { phone: two, path, json: await signed(two, id, "deny") }]);
    expect(replies.map((r) => r.json.error ?? r.status).sort()).toEqual([200, "not_pending"]);
    const won = replies.find((r) => r.status === 200)!.json;
    expect(state(id)).toBe(won.decision === "approve" ? "approved_once" : "denied");
    expect(app.audit.tail(20).filter(({ entry }) => entry.tool === "owner_decision")).toHaveLength(1);
  });

  it("refuses a request whose content changed after the phone showed it", async () => {
    const phone = await pair();
    const { id } = request();
    const body = await signed(phone, id, "approve");
    app.db.prepare("UPDATE pending_items SET description = 'Bank account' WHERE request_id = ?").run(id);
    expect(refusal(await decide(phone, id, body))).toEqual([409, "content_hash_mismatch"]);
    expect(state(id)).toBe("pending");
  });

  it("refuses a request that has an answer or expired", async () => {
    const phone = await pair();
    const { id } = request();
    const body = await signed(phone, id, "approve");
    app.owner.decide(id, "deny");
    expect(refusal(await decide(phone, id, body))).toEqual([409, "not_pending"]);
    expect(state(id)).toBe("denied");
    expect(refusal(await call(phone, "POST", "/api/device/nonce", { request_id: id }))).toEqual([409, "not_pending"]);
    expect(refusal(await call(phone, "POST", "/api/device/nonce", { request_id: "req_AAAAAAAAAAAA" }))).toEqual([404, "not_found"]);
    const due = request("Later");
    clock += 3_600_000;
    expect((await call(phone, "GET", `/api/device/approvals/${due.id}`)).status).toBe(404);
  });

  it("a deny rule of the owner defeats an approval", async () => {
    const phone = await pair();
    const { id } = request();
    const body = await signed(phone, id, "approve");
    app.rules.setOwnerRule("*", app.vault.getMeta("home_address")!.uri, "deny");
    expect((await decide(phone, id, body)).json).toEqual({ id, decision: "approve", status: "denied" });
    expect(state(id)).toBe("denied");
  });

  // Apple CryptoKit made the key, the hash and the signature. No code of Warden made a value of this fixture.
  const FIXTURE = {
    key: "BLmfXJkx292J28jpQINKPtqpA7YX136wLdZM8TiCqi1SPE3CDtTamMgqYaiXgybLdAsH1G4x4U1CzKRPgYpsCKA=",
    hash: "5de572d44327778f0a5614ab54c40d261190f8de7dfeb667f0bea647cbb1d358",
    signature: "ghPWox4TVH4dNns8gMWrA9XVafr6cr6/TRCyna+4ZY+Bpsc8gTPAbGcG2pAdQZLaXZPr9P+xVMWAYfH7tbWsFQ==",
    message: "warden-decision-v1\ninst_AAAAAAAAAAAAAAAAAAAAAAAA\nreq_fixture00001\n5de572d44327778f0a5614ab54c40d261190f8de7dfeb667f0bea647cbb1d358\napprove\nnonce_fixture\n2026-12-31T18:02:00.000Z",
  };

  it("agrees with CryptoKit on the hash, the message and the signature", () => {
    // The keys are not in the sorted order here.
    const hash = contentHash({ tool: "request_data", summary: 'Share the home address\nand "more"', risk_level: "medium", purpose: null, integration: "vault", id: "req_fixture00001", agent_id: "claude-code", agent: "Claude Code",
      args: { limit: 5, approval_items: [{ resource: "vault://address/home", reason: "Your rule asks first", description: "Café / address", count: 1 }] } });
    expect(hash).toBe(FIXTURE.hash);
    const fields = { instance_id: "inst_AAAAAAAAAAAAAAAAAAAAAAAA", request_id: "req_fixture00001", content_hash: hash, decision: "approve", nonce: "nonce_fixture", expires_at: "2026-12-31T18:02:00.000Z" };
    expect(decisionMessage(fields)).toBe(FIXTURE.message);
    expect(verifySignature(FIXTURE.key, FIXTURE.message, FIXTURE.signature)).toBe(true);
    // The signature covers each field.
    for (const [name, value] of Object.entries({ instance_id: "inst_B", request_id: "req_B", content_hash: "0".repeat(64), decision: "deny", nonce: "nonce_B", expires_at: "2026-12-31T18:02:00.001Z" })) {
      expect([name, verifySignature(FIXTURE.key, decisionMessage({ ...fields, [name]: value }), FIXTURE.signature)]).toEqual([name, false]);
    }
    const changed = Buffer.from(FIXTURE.signature, "base64"); changed[63]! ^= 1;
    expect(verifySignature(FIXTURE.key, FIXTURE.message, changed.toString("base64"))).toBe(false);
    expect(verifySignature(phoneKey().x963, FIXTURE.message, FIXTURE.signature)).toBe(false);
  });

  it("takes a decision that WebCrypto signed over a message from the contract, not from the helper of Warden", async () => {
    const pairOf = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const x963 = Buffer.from(await crypto.subtle.exportKey("raw", pairOf.publicKey)).toString("base64");
    const { code, session } = await start();
    const registered = (await register(code, x963)).json;
    await post(`/devices/pair/${session}/confirm`);
    const phone = { token: (await poll(registered)).json.device_token } as Phone;
    const { id } = request();
    const { content_hash } = (await call(phone, "GET", `/api/device/approvals/${id}`)).json.approval;
    const { nonce, expires_at, instance_id } = (await call(phone, "POST", "/api/device/nonce", { request_id: id })).json;
    const message = `warden-decision-v1\n${instance_id}\n${id}\n${content_hash}\napprove\n${nonce}\n${expires_at}`;
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pairOf.privateKey, Buffer.from(message));
    const reply = await decide(phone, id, { decision: "approve", instance_id, request_id: id, content_hash, nonce, expires_at, signature_b64: Buffer.from(signature).toString("base64") });
    expect([reply.status, reply.json]).toEqual([200, { id, decision: "approve", status: "approved" }]);
  });

  it("hashes sorted JSON with no spaces", () => {
    expect(canonicalJson({ b: [1, { d: null, c: "é" }], a: true })).toBe('{"a":true,"b":[1,{"c":"é","d":null}]}');
  });
});

describe("the end of a pair, and the separation of the credentials", () => {
  it("a revoked iPhone stops at once", async () => {
    const phone = await pair();
    const { id } = request();
    const body = await signed(phone, id, "approve");
    expect((await post(`/devices/${phone.id}/revoke`)).text).toContain("Revoke Fictional iPhone?");
    expect((await call(phone, "GET", "/api/device/me")).status).toBe(200);
    expect((await post(`/devices/${phone.id}/revoke`, { confirmed: "1" })).headers.location).toBe("/devices?ok=revoked");
    expect(refusal(await decide(phone, id, body))).toEqual([401, "device_revoked"]);
    expect(refusal(await call(phone, "GET", "/api/device/approvals"))).toEqual([401, "device_revoked"]);
    expect(state(id)).toBe("pending");
  });

  it("a changed owner token file ends each pair and each open pairing, with no change of the database", async () => {
    const phone = await pair();
    const open = await start();
    const waiting = await start();
    const registered = (await register(waiting.code, phoneKey().x963)).json;
    rotateWebToken(tokenPath);
    expect(refusal(await call(phone, "GET", "/api/device/me"))).toEqual([401, "device_revoked"]);
    expect(refusal(await register(open.code, phoneKey().x963))).toEqual([410, "pairing_code_expired"]);
    expect((await poll(registered)).json).toEqual({ status: "expired" });
    expect(app.db.prepare("SELECT revoked_at FROM paired_devices").pluck().all()).toEqual([null]);
  });

  it("a new owner token stops the iPhone on every protected route, and a new pair works", async () => {
    const phone = await pair();
    const { id } = request();
    const body = await signed(phone, id, "approve");
    const device = web.routes.filter((r) => r.access === "device" && !r.name.startsWith("device.pair.") && r.name !== "device.push.revoke");
    expect(device.map((r) => r.name).sort()).toEqual(["device.approvals", "device.approvals.show", "device.decide", "device.me", "device.nonce", "device.push", "device.push.nonce", "device.push.remove"]);
    const answers = async (of: Phone, sent: unknown) => {
      const out: unknown[] = [];
      for (const route of device) out.push([route.name, ...refusal(await call(of, route.method, route.path.replace(":request", id), route.method === "GET" ? undefined
        : route.name === "device.nonce" ? { request_id: id } : route.name === "device.push" ? await pushBody(of) : route.name === "device.push.nonce" ? {}
        : route.name === "device.push.remove" ? { registration_id: "0".repeat(64) } : sent))]);
      return out;
    };
    rotateWebToken(tokenPath);
    expect(await answers(phone, body)).toEqual(device.map((r) => [r.name, 401, "device_revoked"]));
    // The refused calls changed nothing.
    expect(state(id)).toBe("pending");
    expect(app.db.prepare("SELECT used_at FROM device_nonces").pluck().all()).toEqual([null]);

    // The old owner session ended too. Sign in with the new token, then pair again.
    const form = await send("GET", "/login");
    const done = await send("POST", "/login", { form: { csrf: /name="csrf" value="([^"]+)"/.exec(form.text)![1]!, token: ensureWebToken(tokenPath).token } }, { Cookie: (form.headers["set-cookie"] as string[])[0]!.split(";")[0]! });
    cookie = (done.headers["set-cookie"] as string[])[0]!.split(";")[0]!;
    csrf = /name="csrf" value="([^"]+)"/.exec((await get("/settings")).text)![1]!;
    const fresh = await pair();
    expect(await answers(fresh, await signed(fresh, id, "deny"))).toEqual(device.map((r) => [r.name, 200, undefined]));
    expect(await answers(phone, body)).toEqual(device.map((r) => [r.name, 401, "device_revoked"]));
  });

  it("a new owner token during the upload of a body stops the request", async () => {
    const phone = await pair();
    const { id } = request();
    const json = await signed(phone, id, "approve");
    const replies = await race([{ phone, path: `/api/device/approvals/${id}/decision`, json }, { phone, path: "/api/device/nonce", json: { request_id: id } }], () => { rotateWebToken(tokenPath); });
    expect(replies.map(refusal)).toEqual([[401, "device_revoked"], [401, "device_revoked"]]);
    expect(state(id)).toBe("pending");
    expect(app.db.prepare("SELECT count(*) FROM device_nonces").pluck().get()).toBe(1);
  });

  it("an owner cookie and an agent token give nothing on the device API, and a device token gives no owner page", async () => {
    const phone = await pair();
    const { id } = request();
    const device = web.routes.filter((r) => r.access === "device" && !r.name.startsWith("device.pair.") && r.name !== "device.push.revoke");
    expect(device).toHaveLength(8);
    for (const route of device) {
      const path = route.path.replace(":request", id);
      const body = route.method === "POST" ? { json: { request_id: id } } : undefined;
      for (const headers of [{}, { Cookie: cookie }, { Authorization: `Bearer ${agentToken}` }, { Cookie: `warden_session=${phone.token}` }, { Cookie: cookie, Authorization: "Bearer warden_dev_x" }] as Array<Record<string, string>>) {
        expect([route.name, ...refusal(await send(route.method, path, body, headers))]).toEqual([route.name, 401, "unauthorized"]);
      }
    }
    for (const path of ["/", "/approvals", "/devices", "/settings"]) {
      for (const headers of [{ Authorization: `Bearer ${phone.token}` }, { Cookie: `warden_session=${phone.token}` }] as Array<Record<string, string>>) expect((await send("GET", path, undefined, headers)).headers.location).toBe("/login");
    }
    expect((await call(phone, "GET", "/api/audit")).status).toBe(401);
    expect(refusal(await call(phone, "GET", "/api/device/nothing"))).toEqual([404, "not_found"]);
    // A page of another site cannot use the API.
    expect((await send("POST", "/api/device/pair/status", { json: {} }, { Origin: "https://evil.example" })).status).toBe(403);
  });
});

describe("the registration of the push", () => {
  it("stores the credential of the calling iPhone, never returns it, and takes a new one", async () => {
    const phone = await pair();
    expect(await pushOf(phone)).toEqual(NONE);
    const [body, until] = [await pushBody(phone), new Date(clock + 7 * DAY).toISOString()];
    const reply = await call(phone, "POST", "/api/device/push", body);
    const state = { push_configured: true, push_registration_id: body.registration_id, push_expires_at: until };
    expect([reply.status, reply.json]).toEqual([200, state]);
    expect(storedPush()).toEqual([[phone.id, CREDENTIAL]]);
    const me = await call(phone, "GET", "/api/device/me");
    expect(me.json).toMatchObject(state);
    expect(me.text).not.toContain("warden_shpush_");
    const next = secret("shpush");
    expect((await registerPush(phone, { credential: next })).json.push_configured).toBe(true);
    expect(storedPush()).toEqual([[phone.id, next]]);
  });

  it("two iPhones have separate credentials, and neither one can replace, remove or see the other", async () => {
    const [one, two] = [await pair("One"), await pair("Two")];
    const [first, second, revocation] = [secret("shpush"), secret("shpush"), secret("shrev")];
    await registerPush(one, { credential: first, revocation });
    expect(await pushOf(two)).toEqual(NONE);
    await registerPush(two, { credential: second });
    const both = [[one.id, first], [two.id, second]];
    expect(storedPush()).toEqual(both);
    expect((await pushOf(one))[1]).toBe(digest(revocation));

    // Two signs for One, and Two gives the body of One under its own token.
    const forged = await pushBody(one, { key: two.privateKey });
    expect(refusal(await call(one, "POST", "/api/device/push", forged))).toEqual([401, "invalid_signature"]);
    expect(refusal(await call(two, "POST", "/api/device/push", await pushBody(one)))).toEqual([409, "nonce_invalid"]);
    expect(refusal(await registerPush(two, { device_id: one.id }))).toEqual([401, "invalid_signature"]);
    // Two takes the credential or the registration of One.
    expect(refusal(await registerPush(two, { credential: first }))).toEqual([409, "push_credential_in_use"]);
    expect(refusal(await registerPush(two, { credential: secret("shpush"), revocation }))).toEqual([409, "push_credential_in_use"]);
    expect((await call(two, "POST", "/api/device/push/remove", { registration_id: digest(revocation) })).json.push_configured).toBe(true);
    expect(storedPush()).toEqual(both);

    const removed = await call(two, "POST", "/api/device/push/remove", { registration_id: (await pushOf(two))[1] });
    expect([removed.status, removed.json]).toEqual([200, { push_configured: false, push_registration_id: null, push_expires_at: null }]);
    expect(storedPush()).toEqual([[one.id, first]]);
  });

  it("refuses a wrong key, another domain, a changed field, and a second use of a signature", async () => {
    const phone = await pair();
    const good = await pushBody(phone);
    for (const bad of [await pushBody(phone, { key: phoneKey().privateKey }), await pushBody(phone, { domain: "warden-decision-v1" }), await pushBody(phone, { domain: "warden-push-register-v1" }),
      { ...(await pushBody(phone)), registration_id: "0".repeat(64) }, { ...(await pushBody(phone)), push_credential: secret("shpush") }, { ...(await pushBody(phone)), expires_at: new Date(clock + 7 * DAY + 1).toISOString() }]) {
      expect(refusal(await call(phone, "POST", "/api/device/push", bad))).toEqual([401, "invalid_signature"]);
      // The refusal used the nonce.
      expect(refusal(await call(phone, "POST", "/api/device/push", bad))).toEqual([409, "nonce_replayed"]);
    }
    expect(storedPush()).toEqual([]);
    expect((await call(phone, "POST", "/api/device/push", good)).status).toBe(200);
    const next = secret("shpush");
    await registerPush(phone, { credential: next });
    // A replay does not bring back the old credential.
    expect(refusal(await call(phone, "POST", "/api/device/push", good))).toEqual([409, "nonce_replayed"]);
    expect(storedPush()).toEqual([[phone.id, next]]);
    const late = await pushBody(phone);
    clock += 120_000;
    expect(refusal(await call(phone, "POST", "/api/device/push", late))).toEqual([409, "nonce_expired"]);
  });

  it("a nonce of the push signs no decision, and a nonce of a decision registers no push", async () => {
    const phone = await pair();
    const { id } = request();
    const { nonce, expires_at } = (await call(phone, "POST", "/api/device/push/nonce", {})).json;
    expect(refusal(await decide(phone, id, await signed(phone, id, "approve", { nonce, expires_at })))).toEqual([409, "nonce_invalid"]);
    const other = (await call(phone, "POST", "/api/device/nonce", { request_id: id })).json.nonce;
    expect(refusal(await call(phone, "POST", "/api/device/push", { ...(await pushBody(phone)), nonce: other }))).toEqual([409, "nonce_invalid"]);
    expect([state(id), storedPush()]).toEqual(["pending", []]);
  });

  it("refuses another instance, a bad value and an unknown field, and stores nothing", async () => {
    const phone = await pair();
    const sent = async (change: Record<string, unknown>) => refusal(await call(phone, "POST", "/api/device/push", { ...(await pushBody(phone)), ...change }));
    expect(await sent({ instance_id: `inst_${"A".repeat(24)}` })).toEqual([400, "instance_mismatch"]);
    for (const bad of ["warden_shpush_", CREDENTIAL.slice(0, -1), `${CREDENTIAL}x`, `${CREDENTIAL}\n`, ` ${CREDENTIAL}`, CREDENTIAL.replace("shpush", "dev"), `${CREDENTIAL.slice(0, -1)}+`]) {
      expect([bad, ...await sent({ push_credential: bad })]).toEqual([bad, 400, "invalid_push_credential"]);
    }
    expect(await sent({ registration_id: "x" })).toEqual([400, "invalid_registration_id"]);
    for (const bad of ["soon", new Date(clock).toISOString(), new Date(clock - 1).toISOString(), new Date(clock + 8 * DAY + 1).toISOString(), "2027-01-07T18:00:00Z", "9999-01-01T00:00:00.000Z"]) {
      expect([bad, ...refusal(await registerPush(phone, { expires_at: bad }))]).toEqual([bad, 400, "invalid_expires_at"]);
    }
    for (const change of [{ push_credential: undefined }, { instance_id: undefined }, { nonce: undefined }, { signature_b64: undefined }, { push_credential: 1 }, { push_relay_url: "https://evil.example" }, { extra: null }]) {
      expect(await sent(change)).toEqual([400, "invalid_request"]);
    }
    // The body of the draft with one shared credential.
    expect(refusal(await call(phone, "POST", "/api/device/push", { instance_id: phone.instance, push_credential: CREDENTIAL }))).toEqual([400, "invalid_request"]);
    expect(storedPush()).toEqual([]);
  });

  it("a shared credential of the draft in device_instance_meta sends nothing and shows nothing", async () => {
    const phone = await pair();
    app.db.prepare("UPDATE device_instance_meta SET push_relay_url = 'https://app.salvorsecurity.com', push_instance_id = instance_id, push_credential = ?").run(CREDENTIAL);
    expect(await pushOf(phone)).toEqual(NONE);
    request();
    await settle();
    expect(pushFetch).not.toHaveBeenCalled();
  });

  it("refuses a call with no device token and a revoked iPhone", async () => {
    const [phone, other] = [await pair("One"), await pair("Two")];
    await registerPush(other);
    const body = await pushBody(phone, { credential: secret("shpush") });
    await post(`/devices/${phone.id}/revoke`, { confirmed: "1" });
    for (const [path, json] of [["/api/device/push", body], ["/api/device/push/nonce", {}], ["/api/device/push/remove", { registration_id: "0".repeat(64) }]] as const) {
      expect(refusal(await send("POST", path, { json }))).toEqual([401, "unauthorized"]);
      expect(refusal(await call(phone, "POST", path, json))).toEqual([401, "device_revoked"]);
    }
    expect(storedPush()).toEqual([[other.id, CREDENTIAL]]);
  });

  it("an iPhone that the owner revokes during the upload of the body stores nothing", async () => {
    const phone = await pair();
    const [reply] = await race([{ phone, path: "/api/device/push", json: await pushBody(phone) }], () => {
      app.db.prepare("UPDATE paired_devices SET revoked_at = ?").run(new Date(clock).toISOString());
    });
    expect(refusal(reply!)).toEqual([401, "device_revoked"]);
    expect(storedPush()).toEqual([]);
  });

  it("a late removal of an old registration leaves the new one", async () => {
    const phone = await pair();
    const [old, next] = [secret("shrev"), secret("shpush")];
    await registerPush(phone, { revocation: old });
    await registerPush(phone, { credential: next });
    expect((await call(phone, "POST", "/api/device/push/remove", { registration_id: digest(old) })).json.push_configured).toBe(true);
    expect(refusal(await send("POST", "/api/device/push/revoke", { json: { revocation_token: old } }))).toEqual([404, "registration_not_found"]);
    expect(storedPush()).toEqual([[phone.id, next]]);
    for (const json of [{}, { all: true }, { registration_id: digest(old), all: true }]) expect(refusal(await call(phone, "POST", "/api/device/push/remove", json))).toEqual([400, "invalid_request"]);
  });

  it("the revocation token works with no device token and ends its own registration only", async () => {
    const [one, two] = [await pair("One"), await pair("Two")];
    const revocation = secret("shrev");
    await registerPush(one, { credential: secret("shpush"), revocation });
    await registerPush(two);
    const revoke = (json: unknown) => send("POST", "/api/device/push/revoke", { json });
    for (const bad of [{}, { revocation_token: digest(revocation) }, { revocation_token: CREDENTIAL }, { revocation_token: one.token }, { revocation_token: revocation, all: true }]) expect(refusal(await revoke(bad))).toEqual([400, "invalid_request"]);
    // The iPhone takes only this exact answer as the end, so the whole body counts.
    const notFound = { status: 404, json: { error: "registration_not_found" } };
    const answer = async (token: string) => { const { status, json } = await revoke({ revocation_token: token }); return { status, json }; };
    expect(await answer(secret("shrev"))).toEqual(notFound);
    expect(storedPush()).toHaveLength(2);
    expect(await answer(revocation)).toEqual({ status: 200, json: { revoked: true } });
    expect(await answer(revocation)).toEqual(notFound);
    expect(storedPush()).toEqual([[two.id, CREDENTIAL]]);
  });

  it("an optional body: no body, no bytes and {} are the same for a Fetch request with no length headers", async () => {
    const phone = await pair();
    const policy = new WebOriginPolicy(new Set(["127.0.0.1"]));
    const { admin, close } = localAdmin(app, { settings: new LocalConfigProvider(join(dir, "config.yaml")), webTokenPath: tokenPath, now: () => clock });
    try {
      const store = new DeviceStore(app.db, () => readWebToken(tokenPath), () => clock);
      const handler = createWebFetchHandler(app, { tenant: LOCAL_TENANT, ownerAuth: new LocalOwnerAuth(tokenPath, () => clock), admin, assets: new DiskAssetManifest(),
        originPolicy: policy, httpsHosts: new Set(), now: () => clock, devices: { store, api: deviceApi(app, store, "Test Mac", () => clock) } });
      const nonce = async (body?: string, type = "application/json") => {
        const sent = new Request("http://127.0.0.1/api/device/push/nonce", { method: "POST", ...(body === undefined ? {} : { body }),
          headers: { Host: "127.0.0.1", Authorization: `Bearer ${phone.token}`, ...(type ? { "Content-Type": type } : {}) } });
        expect([sent.headers.get("content-length"), sent.headers.get("transfer-encoding")]).toEqual([null, null]);
        const reply = await handler(sent);
        return [reply.status, await reply.json()];
      };
      for (const [body, type, status, error] of [['{"all":true}', "application/json", 400, "invalid_request"], ["{", "application/json", 400, "invalid_request"],
        ["[]", "application/json", 400, "invalid_request"], ["{}", "text/plain", 415, "unsupported_media_type"]] as const) {
        expect([body, ...await nonce(body, type)]).toEqual([body, status, { error }]);
      }
      expect(app.db.prepare("SELECT count(*) FROM device_nonces").pluck().get()).toBe(0);
      for (const [body, type] of [[undefined, ""], ["", "application/json"], ["{}", "application/json"]] as const) {
        expect(await nonce(body, type)).toEqual([200, { nonce: expect.stringMatching(/^nonce_/), expires_at: new Date(clock + 120_000).toISOString(), instance_id: phone.instance }]);
      }
    } finally { close(); }
  });

  it("goes with its iPhone, and the other iPhone keeps its own", async () => {
    const [one, two] = [await pair("One"), await pair("Two")];
    await registerPush(one, { credential: secret("shpush") });
    await registerPush(two);
    await post(`/devices/${one.id}/revoke`, { confirmed: "1" });
    expect(storedPush()).toEqual([[two.id, CREDENTIAL]]);
    await post(`/devices/${two.id}/revoke`, { confirmed: "1" });
    expect(storedPush()).toEqual([]);
  });

  it("ends by itself after the lease, and the cleanup removes the row", async () => {
    const phone = await pair();
    await registerPush(phone);
    clock += 7 * DAY - 1;
    expect((await pushOf(phone))[0]).toBe(true);
    request("Before the end");
    await settle();
    expect(pushFetch).toHaveBeenCalledTimes(1);
    clock += 1;
    expect(await pushOf(phone)).toEqual(NONE);
    request("After the end");
    await settle();
    expect(pushFetch).toHaveBeenCalledTimes(1);
    new DeviceStore(app.db, () => readWebToken(tokenPath), () => clock).sweep();
    expect(storedPush()).toEqual([]);
    expect((await registerPush(phone)).status).toBe(200);
    expect((await pushOf(phone))[0]).toBe(true);
  });

  it("a row that changed in the database alone counts for nothing", async () => {
    const [one, two] = [await pair("One"), await pair("Two")];
    for (const change of ["expires_at = '2027-01-08T00:00:00.000Z'", `credential = '${secret("shpush")}'`, `device_id = '${two.id}'`, "registration_id = 'x'"]) {
      app.db.exec("DELETE FROM device_push_credentials");
      await registerPush(one);
      app.db.exec(`UPDATE device_push_credentials SET ${change}`);
      expect([change, await pushOf(one), await pushOf(two)]).toEqual([change, NONE, NONE]);
    }
    request();
    await settle();
    expect(pushFetch).not.toHaveBeenCalled();
  });

  it("goes with the rotation of the owner token", async () => {
    await registerPush(await pair("One"));
    await registerPush(await pair("Two"), { credential: secret("shpush") });
    expect(storedPush()).toHaveLength(2);
    const { admin, close } = localAdmin(app, { settings: new LocalConfigProvider(join(dir, "config.yaml")), webTokenPath: tokenPath, now: () => clock });
    try { await admin.webToken.rotate(); } finally { close(); }
    expect(storedPush()).toEqual([]);
  });

  it("a pair under a changed owner token file removes the credentials of the old pairs", async () => {
    const phone = await pair();
    expect((await registerPush(phone)).status).toBe(200);
    const { code, session_id } = (() => { rotateWebToken(tokenPath); return new DeviceStore(app.db, () => readWebToken(tokenPath), () => clock).start(); })();
    await register(code, phoneKey().x963);
    expect(new DeviceStore(app.db, () => readWebToken(tokenPath), () => clock).confirm(session_id)).toBe(true);
    expect(storedPush()).toEqual([]);
  });
});

describe("the check of a push credential by Warden Cloud", () => {
  const install = (phone: Phone, body: unknown) => call(phone, "POST", "/api/device/push", body);
  /** Warden Cloud answers when the test calls answer(). */
  function holdCheck() {
    let answer!: () => void;
    const held = new Promise<void>((done) => { answer = done; });
    verifyFetch.mockImplementationOnce(async () => { await held; return Response.json({ valid: true }); });
    return () => { answer(); };
  }
  const asked = (times: number) => vi.waitFor(() => { expect(verifyFetch).toHaveBeenCalledTimes(times); });

  it("asks the one fixed address with the credential and the key of the pairing, and with no other secret", async () => {
    const phone = await pair();
    const body = await pushBody(phone);
    expect((await install(phone, body)).status).toBe(200);
    const key = app.db.prepare("SELECT public_key_x963_b64 FROM paired_devices WHERE device_id = ?").pluck().get(phone.id) as string;
    expect(verifyFetch.mock.calls).toEqual([[VERIFY_URL, {
      method: "POST", redirect: "manual", signal: expect.any(AbortSignal),
      headers: { Authorization: `Bearer ${CREDENTIAL}`, "Content-Type": "application/json" },
      body: JSON.stringify({ instance_id: phone.instance, registration_id: body.registration_id, device_key_sha256: digest(key), expires_at: body.expires_at }),
    }]]);
    expect(pushFetch).not.toHaveBeenCalled();
  });

  it("refuses a credential that Warden Cloud gave to another iPhone, and keeps the one that it had", async () => {
    const [one, two] = [await pair("One"), await pair("Two")];
    const [first, second] = [secret("shpush"), secret("shpush")];
    const keyOf = (phone: Phone) => digest(app.db.prepare("SELECT public_key_x963_b64 FROM paired_devices WHERE device_id = ?").pluck().get(phone.id) as string);
    // What Warden Cloud knows: each credential and the key that got it.
    const issued = new Map([[first, keyOf(one)], [second, keyOf(two)]]);
    verifyFetch.mockImplementation(async (_url, init) => {
      const credential = (init!.headers as Record<string, string>).Authorization!.slice("Bearer ".length);
      return issued.get(credential) === JSON.parse(init!.body as string).device_key_sha256 ? Response.json({ valid: true }) : Response.json({ error: "unauthorized" }, { status: 401 });
    });
    expect((await registerPush(two, { credential: second })).status).toBe(200);
    // Two has the credential of One, and signs it with its own good key. One did not give it to this Warden yet.
    expect(refusal(await registerPush(two, { credential: first }))).toEqual([409, "push_credential_refused"]);
    expect(refusal(await registerPush(two, { credential: secret("shpush") }))).toEqual([409, "push_credential_refused"]);
    expect(storedPush()).toEqual([[two.id, second]]);
    expect((await registerPush(one, { credential: first })).status).toBe(200);
    expect(storedPush()).toEqual([[two.id, second], [one.id, first]]);
  });

  it("stores nothing without a clear yes, logs nothing, and the next try works", async () => {
    const phone = await pair();
    const logs = (["error", "warn", "log"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => undefined));
    try {
      for (const answer of [
        async () => { throw new TypeError(`fetch failed ${CREDENTIAL}`); },
        async () => new Response("no JSON"), async () => Response.json(null), async () => Response.json({ valid: "true" }), async () => new Response(null, { status: 204 }),
        ...[302, 400, 403, 404, 429, 500, 503].map((status) => async () => new Response("{}", { status, headers: { Location: "https://evil.example/" } })),
      ]) {
        verifyFetch.mockReset().mockImplementation(answer);
        expect(refusal(await registerPush(phone))).toEqual([503, "push_check_unavailable"]);
        expect(verifyFetch).toHaveBeenCalledTimes(1);
        expect(storedPush()).toEqual([]);
      }
      for (const log of logs) expect(log).not.toHaveBeenCalled();
    } finally { for (const log of logs) log.mockRestore(); }
    verifyFetch.mockImplementation(async () => Response.json({ valid: true }));
    expect((await registerPush(phone)).status).toBe(200);
  });

  it("makes no call for a body that fails a check of this Warden, and one call for one nonce", async () => {
    const phone = await pair();
    const good = await pushBody(phone);
    await install(phone, { ...good, signature_b64: Buffer.alloc(64, 1).toString("base64") });
    await install(phone, good);
    await registerPush(phone, { expires_at: new Date(clock + 9 * DAY).toISOString() });
    await send("POST", "/api/device/push", { json: await pushBody(phone) });
    expect(verifyFetch).not.toHaveBeenCalled();
    const body = await pushBody(phone);
    const both = await Promise.all([install(phone, body), install(phone, body)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(verifyFetch).toHaveBeenCalledTimes(1);
  });

  it("an end or a revocation of the iPhone during the check stores nothing", async () => {
    const phone = await pair();
    const revocation = secret("shrev");
    const ends = [
      () => send("POST", "/api/device/push/revoke", { json: { revocation_token: revocation } }),
      () => call(phone, "POST", "/api/device/push/remove", { registration_id: digest(revocation) }),
    ];
    for (const [i, end] of ends.entries()) {
      const answer = holdCheck();
      const reply = registerPush(phone, { revocation });
      await asked(i + 1);
      expect((await end()).status).toBe(200);
      answer();
      expect(refusal(await reply)).toEqual([409, "push_registration_ended"]);
      expect(storedPush()).toEqual([]);
    }
    const answer = holdCheck();
    const reply = registerPush(phone);
    await asked(3);
    await post(`/devices/${phone.id}/revoke`, { confirmed: "1" });
    answer();
    expect(refusal(await reply)).toEqual([401, "device_revoked"]);
    expect(storedPush()).toEqual([]);
  });

  it("a late revocation of an old registration does not end the newer one that waits for the check", async () => {
    const phone = await pair();
    const [old, next] = [secret("shrev"), secret("shpush")];
    await registerPush(phone, { revocation: old });
    const answer = holdCheck();
    const reply = registerPush(phone, { credential: next });
    await asked(2);
    const revoke = () => send("POST", "/api/device/push/revoke", { json: { revocation_token: old } });
    expect((await revoke()).json).toEqual({ revoked: true });
    expect(refusal(await revoke())).toEqual([404, "registration_not_found"]);
    answer();
    expect((await reply).status).toBe(200);
    expect(storedPush()).toEqual([[phone.id, next]]);
  });

  it("a late answer for an old registration does not replace the newer one, and another iPhone changes nothing", async () => {
    const [phone, other] = [await pair("One"), await pair("Two")];
    const answer = holdCheck();
    const old = registerPush(phone);
    await asked(1);
    const next = secret("shpush");
    expect((await registerPush(other, { credential: secret("shpush") })).status).toBe(200);
    expect((await registerPush(phone, { credential: next })).status).toBe(200);
    answer();
    expect(refusal(await old)).toEqual([409, "push_registration_ended"]);
    expect(storedPush()).toContainEqual([phone.id, next]);
    expect(storedPush()).toHaveLength(2);
  });
});

describe("the push for a new request", () => {
  it("does nothing without a credential", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await pair();
      const { id } = request();
      await settle();
      expect(state(id)).toBe("pending");
      expect(pushFetch).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    } finally { log.mockRestore(); }
  });

  it("sends the two IDs, and nothing else, one time for each request", async () => {
    const phone = await pair();
    await registerPush(phone);
    const { id } = request();
    // Not in the call that makes the request.
    expect(pushFetch).not.toHaveBeenCalled();
    await settle();
    expect(pushFetch.mock.calls).toEqual([["https://app.salvorsecurity.com/api/mobile/self-hosted/notify", {
      method: "POST", redirect: "manual", signal: expect.any(AbortSignal),
      headers: { Authorization: `Bearer ${CREDENTIAL}`, "Content-Type": "application/json" },
      body: JSON.stringify({ instance_id: phone.instance, event_id: id }),
    }]]);
    expect(id).toMatch(/^req_[A-Za-z0-9_-]{1,64}$/);
    app.owner.decide(id, "deny");
    await settle();
    expect(pushFetch).toHaveBeenCalledTimes(1);
  });

  it("sends one call for each iPhone with its own credential, and a removal stops that iPhone only", async () => {
    const [one, two] = [await pair("One"), await pair("Two")];
    const [first, second] = [secret("shpush"), secret("shpush")];
    await registerPush(one, { credential: first });
    await registerPush(two, { credential: second });
    await pair("No push");
    const sent = () => pushFetch.mock.calls.map(([, init]) => (init!.headers as Record<string, string>).Authorization);
    request();
    await settle();
    expect(sent()).toEqual([`Bearer ${first}`, `Bearer ${second}`]);
    await call(one, "POST", "/api/device/push/remove", { registration_id: (await pushOf(one))[1] });
    pushFetch.mockClear();
    request("Another form");
    await settle();
    expect(sent()).toEqual([`Bearer ${second}`]);
  });

  it("a 401 removes that credential only, and not one that came in the meantime", async () => {
    const [one, two] = [await pair("One"), await pair("Two")];
    const [first, second, next] = [secret("shpush"), secret("shpush"), secret("shpush")];
    await registerPush(one, { credential: first });
    await registerPush(two, { credential: second });
    let refuse!: () => void;
    const held = new Promise<void>((done) => { refuse = done; });
    const answer = async (_url: unknown, init?: RequestInit) => {
      const ended = (init!.headers as Record<string, string>).Authorization === `Bearer ${first}`;
      if (ended) await held;
      return new Response(null, { status: ended ? 401 : 200 });
    };
    pushFetch.mockImplementation(answer as typeof fetch);
    request();
    await settle();
    await registerPush(one, { credential: next });
    refuse();
    await settle();
    expect(new Map(storedPush() as Array<[string, string]>)).toEqual(new Map([[one.id, next], [two.id, second]]));

    await registerPush(one, { credential: first });
    request("Another form");
    await settle();
    expect(storedPush()).toEqual([[two.id, second]]);
    expect([(await pushOf(one))[0], (await pushOf(two))[0]]).toEqual([false, true]);
    expect((await registerPush(one, { credential: next })).status).toBe(200);
  });

  it("waits for the commit, and sends nothing after a rollback", async () => {
    await registerPush(await pair());
    expect(() => app.db.transaction(() => { request(); throw new Error("fictional"); })()).toThrow("fictional");
    await settle();
    expect(pushFetch).not.toHaveBeenCalled();
    const { id } = app.db.transaction(() => request())();
    await settle();
    expect(pushFetch.mock.calls.map(([, init]) => JSON.parse(init!.body as string).event_id)).toEqual([id]);
  });

  it("a failed push changes nothing, is not tried again and logs nothing", async () => {
    const phone = await pair();
    await registerPush(phone);
    const logs = (["error", "warn", "log"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => undefined));
    const answers: Array<() => Promise<Response>> = [
      async () => { throw new TypeError(`fetch failed ${CREDENTIAL}`); },
      () => { throw new Error("no promise"); },
      () => new Promise<Response>(() => undefined),
      ...[302, 404, 429, 500, 503].map((status) => async () => new Response("no", { status, headers: { Location: "https://evil.example/", "Retry-After": "0" } })),
    ];
    try {
      for (const answer of answers) {
        pushFetch.mockReset().mockImplementation(answer);
        const { id } = request();
        await settle();
        expect(state(id)).toBe("pending");
        expect(pushFetch).toHaveBeenCalledTimes(1);
        expect(storedPush()).toEqual([[phone.id, CREDENTIAL]]);
      }
      for (const log of logs) expect(log).not.toHaveBeenCalled();
    } finally { for (const log of logs) log.mockRestore(); }
  });

  it("sends nothing when no iPhone is active", async () => {
    await registerPush(await pair());
    rotateWebToken(tokenPath);
    request();
    await settle();
    // The file alone stops the iPhones. The credential is still in the database.
    expect(storedPush()).toHaveLength(1);
    expect(pushFetch).not.toHaveBeenCalled();
    rmSync(tokenPath);
    request("No token file");
    await settle();
    expect(pushFetch).not.toHaveBeenCalled();
  });

  it("reads the token file that the web app uses, also at a custom path", async () => {
    await web.close();
    const before = tokenPath;
    tokenPath = join(dir, "custom-token");
    const { token } = ensureWebToken(tokenPath);
    rmSync(before);
    await serve(token);
    const phone = await pair();
    await registerPush(phone);
    request();
    await settle();
    expect(pushFetch).toHaveBeenCalledTimes(1);
    rotateWebToken(tokenPath);
    request("After a new token");
    await settle();
    expect(pushFetch).toHaveBeenCalledTimes(1);
  });

  it("skips an ID that Warden Cloud refuses", async () => {
    await registerPush(await pair());
    const { id } = request();
    app.db.pragma("foreign_keys = OFF");
    const push = selfHostedPush({ db: app.db, ownerToken: () => readWebToken(tokenPath), fetchImpl: pushFetch, now: () => clock });
    await settle();
    pushFetch.mockClear();
    for (const bad of ["req_", "req_a b", `req_${"a".repeat(65)}`, `${id}\n`]) {
      app.db.prepare("UPDATE pending_items SET request_id = ?").run(bad);
      push(bad);
      await settle();
    }
    expect(pushFetch).not.toHaveBeenCalled();
  });

  it("hosted Warden sends nothing, also with a credential in its database", async () => {
    await registerPush(await pair());
    const item = { uri: app.vault.getMeta("home_address")!.uri, description: "Home address", reason: "Your rule asks first" };
    const make = (profile: { hosted: boolean }) => makeApp({}, () => new Date(clock), { pushFetch, googleFetch: async () => { throw new Error("no network"); },
      ports: { profile, paths: app.paths } }, "", app.db).pending.create({ agent: "claude-code", question: null, purpose: "Fill in a form", taskId: null, items: [item] }, 1);
    make(HOSTED);
    await settle();
    expect(pushFetch).not.toHaveBeenCalled();
    // The same database in self-hosted Warden sends it.
    make({ hosted: false });
    await settle();
    expect(pushFetch).toHaveBeenCalledTimes(1);
  });
});
