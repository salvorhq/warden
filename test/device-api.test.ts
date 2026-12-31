import { createECDH, createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { App } from "../src/app.js";
import { confirmCode, deviceName, p256Key } from "../src/device-pairing.js";
import { canonicalJson, contentHash, decisionMessage, type SelfHostedApproval } from "../src/web/device-api.js";
import { ensureWebToken, rotateWebToken } from "../src/web/auth.js";
import { startWeb, type WebServer } from "../src/web/server.js";
import { makeApp } from "./helpers.js";

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; text: string; json: any };
const ORIGIN = "https://box.example.ts.net:7443";

let dir: string, tokenPath: string, clock: number, app: App, web: WebServer, cookie: string, csrf: string, agentToken: string;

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
const get = (path: string) => send("GET", path, undefined, { Cookie: cookie });
const post = (path: string, form: Record<string, string> = {}) => send("POST", path, { form: { csrf, ...form } }, { Cookie: cookie });
const refusal = (reply: Reply) => [reply.status, reply.json?.error];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "warden-devices-"));
  tokenPath = join(dir, "web-token");
  const { token } = ensureWebToken(tokenPath);
  clock = Date.parse("2026-12-31T18:00:00.000Z");
  app = makeApp({}, () => new Date(clock));
  agentToken = app.agents.add("claude-code", { label: "Claude Code" }).token;
  web = await startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath, publicOrigins: [ORIGIN], instanceName: "Test Mac", now: () => clock });
  const form = await send("GET", "/login");
  const login = (form.headers["set-cookie"] as string[])[0]!.split(";")[0]!;
  const done = await send("POST", "/login", { form: { csrf: /name="csrf" value="([^"]+)"/.exec(form.text)![1]!, token } }, { Cookie: login });
  cookie = (done.headers["set-cookie"] as string[])[0]!.split(";")[0]!;
  csrf = /name="csrf" value="([^"]+)"/.exec((await get("/settings")).text)![1]!;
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
      device_name: "Fictional iPhone", paired_at: "2026-12-31T18:00:00.000Z", push_configured: false });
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

  it("an owner cookie and an agent token give nothing on the device API, and a device token gives no owner page", async () => {
    const phone = await pair();
    const { id } = request();
    const device = web.routes.filter((r) => r.access === "device" && !r.name.startsWith("device.pair."));
    expect(device).toHaveLength(5);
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
