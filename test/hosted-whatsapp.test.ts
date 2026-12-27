/**
 * WhatsApp of a hosted context through the bridge port: the composition, the binding of each request and each handle to
 * one device, the fixed texts, the limits and the MCP answers. All chats and files are fictional.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTenantContext, createMcpFetchHandler, HOSTED_OPERATION_FORMAT, HOSTED_WHATSAPP_LOCATOR_KEYS, HOSTED_WHATSAPP_TYPE, hostedWhatsAppLocator, McpOriginPolicy } from "../src/hosted-entry.js";
import { BRIDGE_LIMITS, BridgeError, type BridgeErrorCode } from "../src/bridge/protocol.js";
import { MESSAGE_QUERY_ITEM, SourceUnavailableError, type MessageResponse } from "../src/messages/types.js";
import { AttachmentStore, safeWhatsAppName, type AttachmentHandleStore } from "../src/attachments.js";
import { messageReplyBytes } from "../src/mcp/reply.js";
import { whatsappReplyLimit } from "../src/mcp/reply-limit.js";
import { SELF_HOSTED } from "../src/ports/profile.js";
import { localPaths } from "../src/ports/paths.js";
import { notConnectedCredentials } from "../src/ports/connector-credentials.js";
import type { SqlDatabase } from "../src/ports/sql.js";
import { MCP_MAX_BODY } from "../src/handlers/mcp.js";
import { createWebFetchHandler } from "../src/handlers/web.js";
import { LOCAL_TENANT } from "../src/ports/auth.js";
import { LocalConfigProvider } from "../src/ports/config.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import { calendarAccess } from "../src/calendar/accounts.js";
import { driveAccess } from "../src/drive/accounts.js";
import { FakeApprover, makeApp, noGoogleFetch } from "./helpers.js";
import { fakeGoogle } from "./helpers/fake-google-fetch.js";
import { hostedApp, hostedPorts, NOW } from "./helpers/hosted-app.js";
import { CHAT, DEVICE, FakeBridge, MARKERS, OTHER_CHAT, OTHER_DEVICE, PDF } from "./helpers/whatsapp-bridge.js";

const dirs: string[] = [];
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const purpose = "Plan a fictional house visit";
const UNAVAILABLE = "WhatsApp is unavailable. Try again when the bridge is online.";
const TOO_LARGE = "The result is too large. Use a smaller time range or limit.";

/** Google has no account here, so WhatsApp is the only message source. */
function setup(o: Omit<Parameters<typeof hostedApp>[0] & object, "whatsappBridge"> & { bridge?: FakeBridge } = {}) {
  const { bridge = new FakeBridge(), ...rest } = o;
  const h = hostedApp({ ...rest, whatsappBridge: bridge });
  // As the MCP handler: the authority of the agent is read again at each step.
  const ctx = () => ({ ...h.ctx(), isAuthorized: () => h.app.agents.get("agent-one") !== undefined });
  const read = (chat = CHAT) => h.app.messages.read(ctx(), { chat, source: "whatsapp", purpose });
  const ask = async (chat = CHAT) => {
    const id = (await read(chat)).pending?.request_id;
    expect(id).toMatch(/^req_/);
    return id!;
  };
  const resume = (id: string) => h.app.lifecycle.resume(ctx(), id) as Promise<MessageResponse>;
  const approve = async (chat = CHAT) => { const id = await ask(chat); h.app.owner.decide(id, "allow_once"); return id; };
  const allow = (resource = CHAT, operation: "*" | "read" = "*") => h.app.rules.setOwnerRule("*", resource, "allow", operation);
  const fileOf = (r: MessageResponse) => r.chats[0]!.messages[0]!.attachments![0]!.id!;
  const last = () => h.app.audit.tail(1)[0]!.entry;
  return { ...h, ctx, bridge, read, ask, resume, approve, allow, fileOf, last };
}
const state = (db: SqlDatabase, id: string) => (db.prepare("SELECT state FROM pending_items WHERE request_id = ?").all(id) as Array<{ state: string }>).map((r) => r.state);
const operation = (db: SqlDatabase, id: string) => JSON.parse((db.prepare("SELECT operation FROM pending_requests WHERE id = ?").get(id) as { operation: string }).operation) as { payload: Record<string, unknown> };
const change = (db: SqlDatabase, id: string, edit: (payload: Record<string, unknown>) => void) => {
  const stored = operation(db, id);
  edit(stored.payload);
  db.prepare("UPDATE pending_requests SET operation = ? WHERE id = ?").run(JSON.stringify(stored), id);
};

describe("composition", () => {
  it("is on for a paired Mac, also while it is offline, and off when the device goes", () => {
    const { app, bridge } = setup();
    expect(app.enabledSources()).toContain("whatsapp");
    expect(app.whatsappSetUp()).toBe(true);
    bridge.failure = new SourceUnavailableError("offline");
    expect(app.enabledSources()).toContain("whatsapp");
    bridge.isPaired = false;
    expect(app.enabledSources()).not.toContain("whatsapp");
    expect(app.whatsappSetUp()).toBe(false);
    expect(bridge.calls).toEqual([]);
  });

  it("is off without a bridge, and the self-hosted profile ignores a bridge", () => {
    expect(hostedApp().app.enabledSources()).not.toContain("whatsapp");
    const bridge = new FakeBridge();
    const paths = localPaths({ env: { WARDEN_HOME: "/nonexistent-fictional" } });
    const app = createTenantContext({ ...hostedPorts(), profile: SELF_HOSTED, paths, connectors: notConnectedCredentials(), whatsappBridge: bridge }, { watch: false });
    expect(app.enabledSources()).not.toContain("whatsapp");
    expect(app.whatsappSetUp()).toBe(false);
  });

  it("never uses a local source in a hosted context, also for an explicit WhatsApp request", async () => {
    const local = new FakeBridge();
    const app = createTenantContext({ ...hostedPorts(), whatsapp: local.source }, { googleFetch: noGoogleFetch, watch: false, messageSource: local.source, whatsappEnabled: () => true });
    app.agents.add("agent-one");
    app.rules.setOwnerRule("*", CHAT, "allow");
    const ctx = { agent: app.agents.get("agent-one")!, approver: new FakeApprover("none") };
    for (const r of [await app.messages.read(ctx, { chat: CHAT, source: "whatsapp", purpose }), await app.messages.search(ctx, { query: "tree", source: "whatsapp", purpose }),
      await app.messages.digest(ctx, { window: "24h", source: "whatsapp", purpose }), await app.messages.read(ctx, { chat: CHAT, purpose })]) {
      expect(r).toMatchObject({ status: "not_available", chats: [] });
    }
    expect(local.calls).toEqual([]);
    expect(app.enabledSources()).not.toContain("whatsapp");
  });

  it("a self-hosted context keeps the port and then the option", async () => {
    const paths = localPaths({ env: { WARDEN_HOME: "/nonexistent-fictional" } });
    const [port, option] = [new FakeBridge(), new FakeBridge()];
    for (const [ports, used] of [[{ whatsapp: port.source }, port], [{}, option]] as const) {
      const app = createTenantContext({ ...hostedPorts(), profile: SELF_HOSTED, paths, connectors: notConnectedCredentials(), ...ports }, { watch: false, messageSource: option.source });
      app.agents.add("agent-one");
      app.rules.setOwnerRule("*", CHAT, "allow");
      expect((await app.messages.read({ agent: app.agents.get("agent-one")!, approver: new FakeApprover("none") }, { chat: CHAT, source: "whatsapp", purpose })).chats).toHaveLength(1);
      expect(used.dataCalls).toHaveLength(1);
    }
  });

  it("refuses a bridge without a valid device ID", () => {
    const bridge = new FakeBridge();
    bridge.deviceId = "not-a-device";
    expect(() => setup({ bridge })).toThrow("device ID");
  });
});

it("two contexts never share the list of a pending answer", async () => {
  const [one, two] = [setup(), setup()];
  const [a, b] = [(await one.read()).pending!, (await two.read()).pending!];
  expect(a.items).not.toBe(b.items);
  a.items.push("changed by a caller");
  expect(b.items).toEqual(["WhatsApp query"]);
  expect((await two.read()).pending!.items).toEqual(["WhatsApp query"]);
  expect((await one.read()).pending!.items).toEqual(["WhatsApp query"]);
});

it.each([
  ["WhatsApp", "WhatsApp query", (s: ReturnType<typeof setup>, ctx: ReturnType<ReturnType<typeof setup>["ctx"]>) => s.app.messages.read(ctx, { chat: CHAT, source: "whatsapp", purpose })],
  ["Gmail", "Email query", (s: ReturnType<typeof setup>, ctx: ReturnType<ReturnType<typeof setup>["ctx"]>) => s.app.messages.search(ctx, { query: "tree", source: "email", purpose })],
  ["Google Calendar", "Google Calendar request", (s: ReturnType<typeof setup>, ctx: ReturnType<ReturnType<typeof setup>["ctx"]>) => s.app.calendar.listCalendars(ctx, { purpose })],
] as const)("two contexts never share the %s item of a request or a prompt", async (_source, description, call) => {
  const [one, two] = [setup(), setup()];
  // The approver of the first tenant changes every field that it gets.
  const changing = new FakeApprover("elicitation", (p) => { for (const item of p.items) Object.assign(item, { uri: "changed", description: "changed", reason: "changed" }); return { kind: "pending" }; });
  const seen: unknown[] = [];
  const reading = new FakeApprover("elicitation", (p) => { seen.push(structuredClone(p.items)); return { kind: "pending" }; });
  const stored = (s: typeof one) => (s.db.prepare("SELECT description, reason FROM pending_items").all() as unknown[]);
  await call(one, { ...one.ctx(), agent: { ...one.ctx().agent, approval_mode: "client" }, approver: changing });
  expect(changing.prompts).toHaveLength(1);
  await call(two, { ...two.ctx(), agent: { ...two.ctx().agent, approval_mode: "client" }, approver: reading });
  await call(one, { ...one.ctx(), agent: { ...one.ctx().agent, approval_mode: "client" }, approver: reading });
  expect(seen).toMatchObject([[{ description, reason: "Approval required." }], [{ description, reason: "Approval required." }]]);
  expect(stored(two)).toEqual([{ description, reason: "Approval required." }]);
  expect(stored(one)).toEqual([{ description, reason: "Approval required." }, { description, reason: "Approval required." }]);
});

describe("approval", () => {
  it("stores the hosted format and the device, asks before any message read, and delivers after the approval", async () => {
    const s = setup();
    const id = await s.ask();
    expect(s.bridge.dataCalls).toEqual([]);
    expect(operation(s.db, id).payload).toMatchObject({ version: 2, op: "read", format: HOSTED_OPERATION_FORMAT, bridge_device_id: DEVICE });
    expect(s.app.pending.get(id)!.items.map((i) => i.resource)).toEqual([MESSAGE_QUERY_ITEM]);
    s.app.owner.decide(id, "allow_once");
    const r = await s.resume(id);
    expect(r).toMatchObject({ status: "ok", chats: [{ messages: [{ text: MARKERS.text }] }] });
    expect(s.bridge.dataCalls).toEqual([`read ${CHAT}`]);
    // One use.
    expect((await s.resume(id)).chats ?? []).toEqual([]);
    expect(s.bridge.dataCalls).toHaveLength(1);
  });

  it("an exact deny makes no request to the Mac for messages, and the answer names no cause", async () => {
    const s = setup();
    s.app.rules.setOwnerRule("*", CHAT, "deny");
    const r = await s.read();
    expect(r).toMatchObject({ status: "not_available", chats: [], pending: null, message: null });
    expect(s.bridge.dataCalls).toEqual([]);
  });

  it.each([["alone", {}], ["beside the name of the chat", { chat: MARKERS.chat }], ["beside another name", { chat: MARKERS.other }], ["beside its exact chat", { chat: CHAT }], ["beside another exact chat", { chat: OTHER_CHAT }]])(
    "a denied message ID %s makes no request to the Mac and no approval", async (_case, chat) => {
      const s = setup();
      s.app.rules.setOwnerRule("*", CHAT, "deny");
      const r = await s.app.messages.read(s.ctx(), { ...chat, around: `${CHAT}/msg/M1`, source: "whatsapp", purpose });
      expect(r).toMatchObject({ status: "not_available", chats: [], pending: null, message: null });
      expect(s.bridge.calls).toEqual([]);
      expect(s.db.prepare("SELECT id FROM pending_requests").all()).toEqual([]);
      expect(JSON.stringify(s.last())).not.toContain("/msg/M1");
    });

  it("two exact chats that differ make no request to the Mac, also when a rule allows both", async () => {
    const s = setup();
    for (const chat of [CHAT, OTHER_CHAT]) s.allow(chat);
    const read = (chat: string) => s.app.messages.read(s.ctx(), { chat, around: `${CHAT}/msg/M1`, source: "whatsapp", purpose });
    expect(await read(OTHER_CHAT)).toMatchObject({ status: "not_available", chats: [], pending: null });
    expect(s.last().note).toBe("invalid_input");
    expect(s.bridge.calls).toEqual([]);
    expect((await read(CHAT)).chats).toHaveLength(1);
  });

  it("a deny that the owner adds during the purpose check, or after the approval, stops the chat list too", async () => {
    const s = setup();
    const around = `${CHAT}/msg/M1`;
    const read = () => s.app.messages.read(s.ctx(), { chat: MARKERS.chat, around, source: "whatsapp", purpose });
    const id = (await read()).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    s.app.rules.setOwnerRule("*", CHAT, "deny");
    s.bridge.calls = [];
    expect(await s.resume(id)).toMatchObject({ status: "not_available", chats: [], pending: null, message: null });
    expect(s.bridge.calls).toEqual([]);
    expect(state(s.db, id)).toEqual(["denied"]);

    const t = setup();
    const check = t.app.lifecycle["deps"].resolver;
    const original = check.checkPurpose.bind(check);
    vi.spyOn(check, "checkPurpose").mockImplementation(async (input) => { t.app.rules.setOwnerRule("*", CHAT, "deny"); return original(input); });
    expect(await t.app.messages.read(t.ctx(), { chat: MARKERS.chat, around, source: "whatsapp", purpose })).toMatchObject({ status: "not_available", pending: null });
    expect(t.bridge.calls).toEqual([]);
  });

  it("a deny after the approval blocks the delivery with no read", async () => {
    const s = setup();
    const id = await s.approve();
    s.app.rules.setOwnerRule("*", CHAT, "deny");
    s.bridge.calls = [];
    expect(await s.resume(id)).toMatchObject({ status: "not_available", chats: [], pending: null, message: null });
    expect(s.bridge.calls).toEqual([]);
    expectDenied(s, id, [CHAT]);
    // The refusal is final, also when the owner removes the rule.
    s.app.rules.setOwnerRule("*", CHAT, "ask");
    expect(await s.resume(id)).toMatchObject({ status: "not_available", chats: [], pending: null });
    expect(s.bridge.calls).toEqual([]);
  });

  /** The refusal of an approved request: nothing counts as returned, and the entry names each denied chat. */
  const expectDenied = (s: ReturnType<typeof setup>, id: string, chats: string[]) => {
    expect(state(s.db, id)).toEqual(["denied"]);
    expect(s.last()).toMatchObject({ status: "not_available", request_id: id });
    const { items } = s.last();
    expect(items.find((i) => i.resource === MESSAGE_QUERY_ITEM)).toMatchObject({ outcome: "denied", delivered_count: 0 });
    for (const chat of chats) expect(items.find((i) => i.resource === chat)).toMatchObject({ decision: "deny", outcome: "denied", delivered_count: 0 });
    expect(items.every((i) => i.outcome === "denied")).toBe(true);
    expect(s.app.audit.verify()).toMatchObject({ ok: true });
  };
  type Ask = (s: ReturnType<typeof setup>, ctx?: ReturnType<ReturnType<typeof setup>["ctx"]>) => Promise<MessageResponse>;
  const asks: Array<[string, Ask, string[]]> = [
    ["an exact chat", (s, ctx = s.ctx()) => s.app.messages.read(ctx, { chat: CHAT, source: "whatsapp", purpose }), [CHAT]],
    ["a message ID beside a name", (s, ctx = s.ctx()) => s.app.messages.read(ctx, { chat: MARKERS.chat, around: `${CHAT}/msg/M1`, source: "whatsapp", purpose }), [CHAT]],
    ["a name", (s, ctx = s.ctx()) => s.app.messages.read(ctx, { chat: MARKERS.chat, source: "whatsapp", purpose }), [CHAT]],
    ["a search", (s, ctx = s.ctx()) => s.app.messages.search(ctx, { query: "tree", source: "whatsapp", purpose }), [CHAT, OTHER_CHAT]],
    ["a digest", (s, ctx = s.ctx()) => s.app.messages.digest(ctx, { window: "24h", source: "whatsapp", purpose }), [CHAT, OTHER_CHAT]],
  ];
  const denyAll = (s: ReturnType<typeof setup>, chats: string[]) => { for (const chat of chats) s.app.rules.setOwnerRule("*", chat, "deny"); };

  it.each(asks)("a deny after the approval of %s gives not_available", async (_name, ask, chats) => {
    const s = setup();
    const id = (await ask(s)).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    denyAll(s, chats);
    expect(await s.resume(id)).toMatchObject({ status: "not_available", chats: [], pending: null, message: null });
    expect(s.bridge.dataCalls).toEqual([]);
    expectDenied(s, id, chats);
  });

  it.each(asks)("a deny during the read of %s gives not_available, for a stored approval, a form and an Allow rule", async (_name, ask, chats) => {
    for (const path of ["stored", "form", "rule"] as const) {
      const s = setup();
      if (path === "rule") s.allow("whatsapp:*");
      const id = path === "stored" ? (await ask(s)).pending!.request_id : undefined;
      if (id) s.app.owner.decide(id, "allow_once");
      s.bridge.during = (call) => { if (/^(read|search|since)/.test(call)) denyAll(s, chats); };
      const form = new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "allow_once" } }));
      const r = id ? await s.resume(id) : await ask(s, { ...s.ctx(), ...(path === "form" ? { approver: form } : {}) });
      expect(r, path).toMatchObject({ status: "not_available", chats: [], pending: null, message: null });
      expect(JSON.stringify(r)).not.toContain(MARKERS.text);
      if (path === "rule") { expect(s.last()).toMatchObject({ status: "not_available" }); continue; }
      expectDenied(s, s.last().request_id!, chats);
      if (path === "form") expect(s.last().items.find((i) => i.resource === MESSAGE_QUERY_ITEM)).toMatchObject({ approval: "allow_once" });
    }
  });

  it("a request that still waits ends when a rule denies the chat that it names, and one with a name says nothing", async () => {
    const s = setup();
    const id = await s.ask();
    denyAll(s, [CHAT]);
    expect(await s.resume(id)).toMatchObject({ status: "not_available", chats: [], pending: null });
    expectDenied(s, id, [CHAT]);
    // Without an approval, the answer must not tell that the name fits a chat.
    const t = setup();
    const named = (await asks[2]![1](t)).pending!.request_id;
    denyAll(t, [CHAT]);
    expect(await t.resume(named)).toMatchObject({ status: "ok", chats: [], pending: { request_id: named } });
    expect(state(t.db, named)).toEqual(["pending"]);
  });

  it("a deny of one chat leaves the other chats, and an empty query without a deny still uses its approval", async () => {
    const s = setup();
    const id = (await asks[4]![1](s)).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    denyAll(s, [CHAT]);
    expect(await s.resume(id)).toMatchObject({ status: "ok", chats: [{ chat: OTHER_CHAT }] });
    expect(state(s.db, id)).toEqual(["delivered"]);
    for (const deny of [false, true]) {
      const empty = setup();
      vi.spyOn(empty.bridge.source, "since").mockResolvedValue([]);
      const waiting = (await asks[4]![1](empty)).pending!.request_id;
      empty.app.owner.decide(waiting, "allow_once");
      if (deny) denyAll(empty, [CHAT]);
      expect(await empty.resume(waiting)).toMatchObject({ status: "ok", chats: [], pending: null });
      expect(state(empty.db, waiting)).toEqual(["delivered"]);
      expect(await empty.resume(waiting)).toMatchObject({ status: "not_available", chats: [] });
    }
  });

  it("a denied WhatsApp approval beside Gmail keeps the Gmail part", async () => {
    const s = setup();
    s.app.rules.setOwnerRule("*", "email:*", "allow");
    s.bridge.during = (call) => { if (call === "since") denyAll(s, [CHAT, OTHER_CHAT]); };
    const form = new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "allow_once" } }));
    const r = await s.app.messages.digest({ ...s.ctx(), approver: form }, { window: "24h", purpose });
    expect(r).toMatchObject({ status: "ok", pending: null });
    expect(r.chats.map((c) => c.source)).toEqual(["email"]);
    expect(s.app.audit.tail(5).map((row) => row.entry).find((e) => e.source === "whatsapp" && e.tool === "message_digest")).toMatchObject({ status: "not_available" });
  });

  it("an Allow rule delivers directly, and it asks when the purpose check has no score", async () => {
    const s = setup();
    s.allow();
    expect((await s.read()).chats).toHaveLength(1);
    const unscored = setup({ purposeFit: null });
    unscored.allow();
    const r = await unscored.read();
    expect(r.chats).toEqual([]);
    expect(r.pending?.request_id).toMatch(/^req_/);
    expect(unscored.bridge.dataCalls).toEqual([]);
  });

  it("two checks of one approval at the same time deliver one time", async () => {
    const s = setup();
    const id = await s.approve();
    const both = await Promise.all([s.resume(id), s.resume(id)]);
    expect(both.filter((r) => r.chats?.length)).toHaveLength(1);
  });

  it("an agent that is removed during the read gets nothing", async () => {
    const s = setup();
    const id = await s.approve();
    s.bridge.during = (call) => { if (call.startsWith("read")) s.app.agents.remove("agent-one"); };
    const r = await s.resume(id).catch((error: unknown) => error);
    expect(JSON.stringify(r) ?? "").not.toContain(MARKERS.text);
    expect((r as MessageResponse).chats ?? []).toEqual([]);
    expect(state(s.db, id)).toEqual(["approved_once"]);
  });

  it.each<[string, (s: ReturnType<typeof setup>) => void]>([
    ["a removed agent", (s) => { s.app.agents.remove("agent-one"); }],
    ["a revoked device", (s) => { s.bridge.isCurrent = false; }],
  ])("%s during the read causes no second read of the chat list", async (_name, act) => {
    for (const path of ["approval", "rule"]) {
      const s = setup();
      const id = path === "approval" ? await s.approve() : undefined;
      if (!id) s.allow();
      s.bridge.calls = [];
      s.bridge.during = (call) => { if (call.startsWith("read")) act(s); };
      await (id ? s.resume(id) : s.read()).catch(() => undefined);
      // A direct read makes one list for the scope and one for the query.
      expect(s.bridge.calls, path).toEqual([...(id ? [] : ["listChats"]), "listChats", `read ${CHAT}`]);
    }
  });
});

describe("a stored operation that is not consistent", () => {
  type Payload = Record<string, unknown> & { query: Record<string, unknown>; publicArgs: Record<string, unknown> };
  const asks = {
    exact: (s: ReturnType<typeof setup>) => s.read(),
    around: (s: ReturnType<typeof setup>) => s.app.messages.read(s.ctx(), { chat: MARKERS.chat, around: `${CHAT}/msg/M1`, source: "whatsapp", purpose }),
    named: (s: ReturnType<typeof setup>) => s.app.messages.read(s.ctx(), { chat: MARKERS.chat, since: "24h", source: "whatsapp", purpose }),
    search: (s: ReturnType<typeof setup>) => s.app.messages.search(s.ctx(), { query: "tree", chat: CHAT, source: "whatsapp", purpose }),
    digest: (s: ReturnType<typeof setup>) => s.app.messages.digest(s.ctx(), { window: "24h", source: "whatsapp", purpose }),
  };
  const cases: Array<[string, keyof typeof asks, (p: Payload) => void]> = [
    ["the scope of an exact chat names another chat", "exact", (p) => { p["scope"] = [OTHER_CHAT]; }],
    ["the scope of an exact chat has one more chat", "exact", (p) => { p["scope"] = [CHAT, OTHER_CHAT]; }],
    ["the query names another chat than the prompt", "exact", (p) => { p.query["chat"] = OTHER_CHAT; p["scope"] = [OTHER_CHAT]; }],
    ["the scope has a chat two times", "digest", (p) => { p["scope"] = [CHAT, CHAT]; }],
    ["the scope has no chat ID", "digest", (p) => { p["scope"] = ["whatsapp:*"]; }],
    ["the scope of a message ID names another chat", "around", (p) => { p["scope"] = [OTHER_CHAT]; }],
    ["the message ID is of another chat than the prompt", "around", (p) => { p.query["around"] = `${OTHER_CHAT}/msg/M1`; p["scope"] = [OTHER_CHAT]; }],
    ["a name has two chats and no clarification", "named", (p) => { p["scope"] = [CHAT, OTHER_CHAT]; }],
    ["the start is earlier than in the prompt", "named", (p) => { p.query["since"] = "2020-01-01T00:00:00.000Z"; }],
    ["the scope of a search names another chat", "search", (p) => { p["scope"] = [OTHER_CHAT]; }],
    ["the search text is not the one of the prompt", "search", (p) => { p.query["query"] = "bank"; }],
    ["the limit is not the one of the prompt", "search", (p) => { p.query["limit"] = 50; }],
    ["the limit is over the largest one", "search", (p) => { p.query["limit"] = 51; p.publicArgs["limit"] = 51; }],
    ["the operation is not the one of the query", "search", (p) => { p["op"] = "read"; }],
    ["the window is longer than in the prompt", "digest", (p) => { p.query["since"] = "2020-01-01T00:00:00.000Z"; }],
    ["a digest asks for a clarification", "digest", (p) => { p["output"] = "clarify"; }],
    ["the query has an unknown field", "digest", (p) => { p.query["chat"] = OTHER_CHAT; }],
    ["the operation has an unknown field", "digest", (p) => { p["names"] = [MARKERS.chat]; }],
    ["the query is absent", "digest", (p) => { delete (p as Partial<Payload>).query; }],
  ];
  it.each(cases)("%s (%s): the approval reads nothing and delivers nothing", async (_name, kind, edit) => {
    const s = setup();
    const id = (await asks[kind](s)).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    change(s.db, id, (p) => edit(p as Payload));
    s.bridge.calls = [];
    const r = await s.resume(id);
    expect(r).toMatchObject({ status: "not_available", pending: null });
    expect(r.chats ?? []).toEqual([]);
    expect(s.bridge.calls).toEqual([]);
    expect(state(s.db, id)).toEqual(["approved_once"]);
  });

  it("the owner can only deny it", async () => {
    const s = setup();
    const id = await s.ask();
    change(s.db, id, (p) => { p["scope"] = [OTHER_CHAT]; });
    expect(s.app.owner.show(id)).toMatchObject({ unreadable: true, operation: null });
    expect(() => s.app.owner.decide(id, "allow_once")).toThrow("The owner can only deny it.");
    s.app.owner.decide(id, "deny");
    expect(state(s.db, id)).toEqual(["denied"]);
  });

  it("an approval item of another kind makes the request unreadable", async () => {
    const s = setup();
    const id = await s.approve();
    s.db.prepare("UPDATE pending_items SET resource = ? WHERE request_id = ?").run(CHAT, id);
    s.bridge.calls = [];
    const r = await s.resume(id);
    expect(r.status).toBe("not_available");
    expect(r.chats ?? []).toEqual([]);
    expect(s.bridge.calls).toEqual([]);
  });

  it("an operation that changes during the read delivers nothing", async () => {
    const s = setup();
    const id = (await asks.digest(s)).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    s.bridge.during = (call) => { if (call === "since") change(s.db, id, (p) => { p["scope"] = [CHAT]; }); };
    expect((await s.resume(id)).chats).toEqual([]);
    expect(state(s.db, id)).toEqual(["approved_once"]);
  });

  it.each(Object.keys(asks) as Array<keyof typeof asks>)("guard: a request that nobody changed delivers (%s)", async (kind) => {
    const s = setup();
    const id = (await asks[kind](s)).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    expect((await s.resume(id)).chats.length).toBeGreaterThan(0);
  });

  it("beside a Gmail approval, only the consistent one delivers", async () => {
    for (const broken of ["whatsapp", "email"] as const) {
      const s = setup();
      const r = await s.app.messages.digest(s.ctx(), { window: "24h", purpose });
      const ids = [r.pending!, ...(r.more_pending ?? [])].map((p) => p.request_id);
      expect(ids).toHaveLength(2);
      for (const id of ids) {
        s.app.owner.decide(id, "allow_once");
        const stored = JSON.stringify(operation(s.db, id));
        if (stored.includes('"connector":"email"') === (broken === "email")) change(s.db, id, (p) => { (p as Payload).query["since"] = "2020-01-01T00:00:00.000Z"; });
      }
      const answers = await Promise.all(ids.map((id) => s.resume(id)));
      expect(new Set(answers.flatMap((a) => a.chats ?? []).map((c) => c.source ?? "whatsapp")), broken).toEqual(new Set([broken === "email" ? "whatsapp" : "email"]));
    }
  });
});

describe("an approved chat name and the current chats", () => {
  type Names = Record<string, string>;
  const THIRD_CHAT = "whatsapp://chat/15550100003@s.whatsapp.net";
  /** Gives the chats the names of `names`, as they are at each read of the chat list. */
  function named(names: Names) {
    const s = setup();
    s.bridge.source.listChats = async () => {
      s.bridge.calls.push("listChats");
      return Object.entries(names).map(([uri, name]) => ({ uri, name, kind: "person" as const, archived: false, lastMessageAt: null }));
    };
    return { ...s, names };
  }
  type Named = ReturnType<typeof named>;
  const reads: Array<[string, (s: Named, ctx?: ReturnType<Named["ctx"]>) => Promise<MessageResponse>]> = [
    ["read", (s, ctx = s.ctx()) => s.app.messages.read(ctx, { chat: "Alma", source: "whatsapp", purpose })],
    ["search", (s, ctx = s.ctx()) => s.app.messages.search(ctx, { query: "tree", chat: "Alma", source: "whatsapp", purpose })],
  ];
  const refused = async (s: Named, id: string, r: MessageResponse) => {
    expect(r).toMatchObject({ status: "not_available", chats: [], pending: null, message: null });
    expect(r).not.toHaveProperty("candidates");
    expect(state(s.db, id)).toEqual(["denied"]);
    expect(s.last()).toMatchObject({ status: "not_available", request_id: id, note: "chat_name_changed" });
    expect(s.last().items).toEqual([expect.objectContaining({ resource: MESSAGE_QUERY_ITEM, outcome: "denied", delivered_count: 0 })]);
    // The refusal is final.
    s.bridge.calls = [];
    expect(await s.resume(id)).toMatchObject({ status: "not_available", chats: [], pending: null });
    expect(s.bridge.calls).toEqual([]);
  };
  const waiting = async (s: Named, ask: (typeof reads)[number][1]) => {
    const id = (await ask(s)).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    return id;
  };

  it.each(reads)("a stored scope with another chat reads nothing (%s)", async (_name, ask) => {
    const s = named({ [CHAT]: "Alma", [OTHER_CHAT]: "Bruno" });
    const id = await waiting(s, ask);
    change(s.db, id, (p) => { p["scope"] = [OTHER_CHAT]; });
    const r = await s.resume(id);
    expect(s.bridge.dataCalls).toEqual([]);
    await refused(s, id, r);
  });

  it.each(reads)("two chats that exchange their names read nothing, after the approval and during the form (%s)", async (_name, ask) => {
    const s = named({ [CHAT]: "Alma", [OTHER_CHAT]: "Bruno" });
    const id = await waiting(s, ask);
    Object.assign(s.names, { [CHAT]: "Bruno", [OTHER_CHAT]: "Alma" });
    const r = await s.resume(id);
    expect(s.bridge.dataCalls).toEqual([]);
    await refused(s, id, r);

    const t = named({ [CHAT]: "Alma", [OTHER_CHAT]: "Bruno" });
    const form = new FakeApprover("elicitation", () => {
      Object.assign(t.names, { [CHAT]: "Bruno", [OTHER_CHAT]: "Alma" });
      return { kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "allow_once" } };
    });
    const direct = await ask(t, { ...t.ctx(), approver: form });
    expect(t.bridge.dataCalls).toEqual([]);
    expect(t.last().items[0]).toMatchObject({ approval: "allow_once" });
    await refused(t, t.last().request_id!, direct);
  });

  it.each(reads)("an exchange of the names during the read delivers nothing (%s)", async (_name, ask) => {
    const s = named({ [CHAT]: "Alma", [OTHER_CHAT]: "Bruno" });
    const id = await waiting(s, ask);
    s.bridge.during = () => { Object.assign(s.names, { [CHAT]: "Bruno", [OTHER_CHAT]: "Alma" }); };
    const r = await s.resume(id);
    expect(s.bridge.dataCalls.length).toBeGreaterThan(0);
    await refused(s, id, r);
  });

  it("a chat that only starts with the name does not stand in for the chat with the full name", async () => {
    const s = named({ [CHAT]: "Alma", [OTHER_CHAT]: "Alma Work" });
    const id = await waiting(s, reads[0]![1]);
    change(s.db, id, (p) => { p["scope"] = [OTHER_CHAT]; });
    const r = await s.resume(id);
    expect(s.bridge.dataCalls).toEqual([]);
    await refused(s, id, r);
  });

  it("a name beside a message ID must still select the chat of the message", async () => {
    const s = named({ [CHAT]: "Alma", [OTHER_CHAT]: "Bruno" });
    const id = await waiting(s, (t) => t.app.messages.read(t.ctx(), { chat: "Alma", around: `${CHAT}/msg/M1`, source: "whatsapp", purpose }));
    Object.assign(s.names, { [CHAT]: "Bruno", [OTHER_CHAT]: "Alma" });
    const r = await s.resume(id);
    expect(s.bridge.dataCalls).toEqual([]);
    await refused(s, id, r);
  });

  it("a clarification names no chat that the name does not select", async () => {
    const s = named({ [CHAT]: "Alma", [OTHER_CHAT]: "Alma", [THIRD_CHAT]: "Bruno" });
    const id = await waiting(s, reads[0]![1]);
    change(s.db, id, (p) => { p["scope"] = [CHAT, THIRD_CHAT]; });
    await refused(s, id, await s.resume(id));
  });

  it.each<[string, Names, (names: Names) => void]>([
    ["a new chat with the same name", { [CHAT]: "Alma" }, (names) => { names[OTHER_CHAT] = "Alma"; }],
    ["another case of the name", { [CHAT]: "Alma" }, (names) => { names[CHAT] = "ALMA"; }],
    ["a longer name that still fits", { [CHAT]: "Alma Quill" }, (names) => { names[CHAT] = "Alma Quill (home)"; }],
    ["another name of a chat outside the scope", { [CHAT]: "Alma", [OTHER_CHAT]: "Bruno" }, (names) => { names[OTHER_CHAT] = "Carla"; }],
  ])("%s keeps the request, and only the stored chat is read", async (_name, names, edit) => {
    const s = named(names);
    const id = await waiting(s, reads[0]![1]);
    edit(s.names);
    expect(await s.resume(id)).toMatchObject({ status: "ok", chats: [{ chat: CHAT }] });
    expect(s.bridge.dataCalls.every((call) => call === `read ${CHAT}`)).toBe(true);
    expect(state(s.db, id)).toEqual(["delivered"]);
  });

  it("a denied chat with the full name does not change the scope of the request", async () => {
    const s = named({ [CHAT]: "Alma", [OTHER_CHAT]: "Alma Work" });
    s.app.rules.setOwnerRule("*", CHAT, "deny");
    const id = await waiting(s, reads[0]![1]);
    expect(await s.resume(id)).toMatchObject({ status: "ok", chats: [{ chat: OTHER_CHAT }] });
  });

  it("an exact chat keeps its approval after a new name", async () => {
    const s = named({ [CHAT]: "Alma", [OTHER_CHAT]: "Bruno" });
    const id = await s.approve();
    Object.assign(s.names, { [CHAT]: "Bruno", [OTHER_CHAT]: "Alma" });
    expect(await s.resume(id)).toMatchObject({ status: "ok", chats: [{ chat: CHAT }] });
  });
});

describe("a deny rule for the chat of a request that waits", () => {
  it.each<[string, object]>([["an exact chat", { chat: CHAT }], ["a message ID beside a name", { chat: MARKERS.chat, around: `${CHAT}/msg/M1` }]])("shows no form (%s)", async (_name, input) => {
    const s = setup();
    const id = (await s.app.messages.read(s.ctx(), { ...input, source: "whatsapp", purpose })).pending!.request_id;
    s.app.rules.setOwnerRule("*", CHAT, "deny");
    s.bridge.calls = [];
    const form = new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "allow_once" } }));
    expect(await s.app.lifecycle.resume({ ...s.ctx(), approver: form }, id)).toMatchObject({ status: "not_available", chats: [], pending: null });
    expect(form.prompts).toEqual([]);
    expect(s.bridge.calls).toEqual([]);
    expect(state(s.db, id)).toEqual(["denied"]);
    expect(s.last().items.find((i) => i.resource === CHAT)).toMatchObject({ decision: "deny", outcome: "denied" });
  });

  it("a name still shows its form, because the answer must not tell which chat it fits", async () => {
    const s = setup();
    const id = await s.ask(MARKERS.chat);
    s.app.rules.setOwnerRule("*", CHAT, "deny");
    const form = new FakeApprover("elicitation");
    expect(await s.app.lifecycle.resume({ ...s.ctx(), approver: form }, id)).toMatchObject({ status: "ok", pending: { request_id: id } });
    expect(form.prompts).toHaveLength(1);
  });
});

describe("a deny before a failure of the bridge", () => {
  const offline = new BridgeError("BRIDGE_OFFLINE");
  const deny = (s: ReturnType<typeof setup>, chats = [CHAT, OTHER_CHAT]) => { for (const chat of chats) s.app.rules.setOwnerRule("*", chat, "deny"); };
  const queries: Array<[string, (s: ReturnType<typeof setup>) => Promise<MessageResponse>]> = [
    ["an exact chat", (s) => s.read()],
    ["a name", (s) => s.read(MARKERS.chat)],
    ["a search", (s) => s.app.messages.search(s.ctx(), { query: "tree", source: "whatsapp", purpose })],
    ["a digest", (s) => s.app.messages.digest(s.ctx(), { window: "24h", source: "whatsapp", purpose })],
  ];
  const stages: Array<[string, (call: string) => boolean]> = [["the first chat list", (call) => call === "listChats"], ["the message read", (call) => /^(read|search|since)/.test(call)]];
  for (const [stage, at] of stages) for (const same of [false, true]) {
    it.each(queries)(`during ${stage} ends the approval of %s, when ${same ? "that call" : "the next call"} fails`, async (_name, ask) => {
      const s = setup();
      const id = (await ask(s)).pending!.request_id;
      s.app.owner.decide(id, "allow_once");
      s.bridge.calls = [];
      s.bridge.during = (call) => { if (!at(call)) return; deny(s); s.bridge.failure = offline; if (same) throw offline; };
      expect(await s.resume(id)).toMatchObject({ status: "not_available", chats: [], pending: null, message: null });
      expect(s.bridge.calls).toHaveLength(stage === "the first chat list" ? 1 : 2);
      expect(state(s.db, id)).toEqual(["denied"]);
      expect(s.last().items.find((i) => i.resource === CHAT)).toMatchObject({ decision: "deny", outcome: "denied", delivered_count: 0 });
      // The refusal is final, also when the owner removes the rule and the Mac is online again.
      s.bridge.failure = null;
      s.bridge.during = () => {};
      s.app.rules.setOwnerRule("*", CHAT, "ask");
      s.app.rules.setOwnerRule("*", OTHER_CHAT, "ask");
      s.bridge.calls = [];
      expect((await s.resume(id)).chats).toEqual([]);
      expect(s.bridge.calls).toEqual([]);
    });
  }

  it.each([false, true])("during the chat list of a new request asks the owner nothing (the call fails: %s)", async (fails) => {
    const s = setup();
    s.bridge.during = () => { deny(s, [CHAT]); if (fails) throw offline; };
    const approver = new FakeApprover("elicitation");
    expect(await s.app.messages.read({ ...s.ctx(), approver }, { chat: CHAT, source: "whatsapp", purpose })).toMatchObject({ status: "not_available", chats: [], pending: null, message: null });
    expect(approver.prompts).toEqual([]);
    expect(s.bridge.calls).toEqual(["listChats"]);
    expect(s.db.prepare("SELECT id FROM pending_requests").all()).toEqual([]);
    expect(s.last().items).toMatchObject([{ resource: CHAT, decision: "deny", outcome: "denied" }]);
  });

  it("of one chat of several is in the entry of the failure, and the approval stays for the other one", async () => {
    const s = setup();
    const id = (await queries[3]![1](s)).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    s.bridge.during = (call) => { if (call === "since") { deny(s, [CHAT]); s.bridge.failure = offline; } };
    expect(await s.resume(id)).toMatchObject({ status: "not_available", chats: [], message: UNAVAILABLE });
    expect(state(s.db, id)).toEqual(["approved_once"]);
    expect(s.last().items.find((i) => i.resource === CHAT)).toMatchObject({ decision: "deny", outcome: "denied" });
    expect(s.last().items.some((i) => i.resource === OTHER_CHAT)).toBe(false);
  });

  it("keeps the answer of a form in the entry", async () => {
    const s = setup();
    const form = new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "allow_once" } }));
    s.bridge.during = (call) => { if (call.startsWith("read")) { deny(s, [CHAT]); throw offline; } };
    expect(await s.app.messages.read({ ...s.ctx(), approver: form }, { chat: CHAT, source: "whatsapp", purpose })).toMatchObject({ status: "not_available", pending: null });
    expect(state(s.db, s.last().request_id!)).toEqual(["denied"]);
    expect(s.last().items.find((i) => i.resource === MESSAGE_QUERY_ITEM)).toMatchObject({ approval: "allow_once", outcome: "denied" });
  });

  it("does not wait for the Gmail part of a combined answer", async () => {
    const s = setup();
    s.app.rules.setOwnerRule("*", "email:*", "allow");
    const form = new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "allow_once" } }));
    s.bridge.during = (call) => { if (call === "since") { deny(s); throw offline; } };
    const r = await s.app.messages.digest({ ...s.ctx(), approver: form }, { window: "24h", purpose });
    expect(r.chats.map((c) => c.source)).toEqual(["email"]);
    const entry = s.app.audit.tail(5).map((row) => row.entry).find((e) => e.source === "whatsapp" && e.tool === "message_digest")!;
    expect(state(s.db, entry.request_id!)).toEqual(["denied"]);
  });

  it("is in the entry of a file read that fails", async () => {
    const s = setup();
    s.allow();
    const id = s.fileOf(await s.read());
    s.bridge.during = () => { deny(s, [CHAT]); throw offline; };
    expect(await s.app.attachments.get(s.ctx(), id)).toMatchObject({ status: "not_available" });
    expect(s.last()).toMatchObject({ tool: "get_attachment", note: "denied" });
  });
});

describe("the device of a request", () => {
  it.each<[string, (s: ReturnType<typeof setup>, id: string) => void]>([
    ["a new pair", (s) => { s.bridge.deviceId = OTHER_DEVICE; }],
    ["a request of another device", (s, id) => change(s.db, id, (p) => { p["bridge_device_id"] = OTHER_DEVICE; })],
    ["a request without a device", (s, id) => change(s.db, id, (p) => { delete p["bridge_device_id"]; })],
    ["a request without the hosted format", (s, id) => change(s.db, id, (p) => { delete p["format"]; })],
    ["a revoked device", (s) => { s.bridge.isCurrent = false; }],
  ])("%s: the approval delivers nothing and reads nothing", async (_name, act) => {
    const s = setup();
    const id = await s.approve();
    s.bridge.calls = [];
    act(s, id);
    const r = await s.resume(id);
    expect(r.chats ?? []).toEqual([]);
    expect(r.status).not.toBe("ok");
    expect(s.bridge.calls).toEqual([]);
  });

  it("a revocation during the read discards the result and uses no approval", async () => {
    const s = setup();
    const id = await s.approve();
    s.bridge.during = (call) => { if (call.startsWith("read")) s.bridge.isCurrent = false; };
    const r = await s.resume(id);
    expect(r).toMatchObject({ status: "not_available", chats: [], message: UNAVAILABLE });
    expect(JSON.stringify(r)).not.toContain(MARKERS.text);
    expect(state(s.db, id)).toEqual(["approved_once"]);
    expect(s.last()).toMatchObject({ status: "not_available", note: "source_unavailable" });
  });
});

describe("failures of the bridge", () => {
  it.each<[BridgeErrorCode, string | null]>([
    ["BRIDGE_OFFLINE", UNAVAILABLE], ["DEADLINE_EXCEEDED", UNAVAILABLE], ["PAYLOAD_TOO_LARGE", TOO_LARGE], ["LOCAL_POLICY_DENIED", null], ["FORBIDDEN_OPERATION", null],
  ])("%s gives a fixed text, with or without a wrapper", async (code, message) => {
    for (const error of [new BridgeError(code), new SourceUnavailableError(MARKERS.detail, { cause: new BridgeError(code) })]) {
      const s = setup();
      s.allow();
      s.bridge.failure = error;
      expect(await s.read()).toMatchObject({ status: "not_available", chats: [], message });
      expect(s.store()).toEqual([]);
      expect(JSON.stringify(s.app.audit.tail(5))).not.toContain(MARKERS.detail);
    }
  });

  it("an offline Mac keeps the approval for a later check", async () => {
    const s = setup();
    const id = await s.approve();
    s.bridge.failure = new SourceUnavailableError("offline");
    expect(await s.resume(id)).toMatchObject({ status: "not_available", message: UNAVAILABLE });
    s.bridge.failure = null;
    expect((await s.resume(id)).chats).toHaveLength(1);
  });

  it("a result over 1 MiB delivers nothing and keeps the approval and no handle", async () => {
    const s = setup();
    const id = await s.approve();
    // Each answer has the text two times, and JSON escapes make it longer.
    s.bridge.text = "\"".repeat(200_000);
    expect(await s.resume(id)).toMatchObject({ status: "not_available", chats: [], message: TOO_LARGE });
    expect(state(s.db, id)).toEqual(["approved_once"]);
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM attachment_handles").get()).toEqual({ n: 0 });
    s.bridge.text = "short";
    expect((await s.resume(id)).chats).toHaveLength(1);
  });
});

describe("an answer of the owner in a call whose result is too large for the bridge", () => {
  const answered = (decision: "allow_once" | "deny") => new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: decision } }));
  const onlyRequest = (db: SqlDatabase) => { const rows = db.prepare("SELECT id FROM pending_requests").all() as Array<{ id: string }>; expect(rows).toHaveLength(1); return rows[0]!.id; };
  const tooLarge = (s: ReturnType<typeof setup>) => { s.bridge.during = (call) => { if (call.startsWith("read")) throw new SourceUnavailableError("fictional", { cause: new BridgeError("PAYLOAD_TOO_LARGE") }); }; };

  it("keeps an approval of the form for a later call, in the first call and in check_request", async () => {
    for (const first of [true, false]) {
      const s = setup();
      if (!first) await s.ask();
      tooLarge(s);
      const ctx = { ...s.ctx(), approver: answered("allow_once") };
      const r = await (first ? s.app.messages.read(ctx, { chat: CHAT, source: "whatsapp", purpose }) : s.app.lifecycle.resume(ctx, onlyRequest(s.db)) as Promise<MessageResponse>);
      expect(r).toMatchObject({ status: "not_available", chats: [], message: TOO_LARGE });
      const id = onlyRequest(s.db);
      expect(state(s.db, id)).toEqual(["approved_once"]);
      expect(s.last()).toMatchObject({ status: "not_available", note: "source_unavailable", approval_path: "elicitation", request_id: id });
      expect(s.last().items).toEqual([expect.objectContaining({ resource: MESSAGE_QUERY_ITEM, approval: "allow_once", outcome: "approved_once", delivered_count: 0 })]);
      s.bridge.during = () => {};
      expect((await s.resume(id)).chats).toHaveLength(1);
      expect(state(s.db, id)).toEqual(["delivered"]);
    }
  });

  it("records nothing when the agent is removed during the read", async () => {
    const s = setup();
    s.bridge.during = (call) => { if (call.startsWith("read")) { s.app.agents.remove("agent-one"); throw new BridgeError("PAYLOAD_TOO_LARGE"); } };
    await s.app.messages.read({ ...s.ctx(), approver: answered("allow_once") }, { chat: CHAT, source: "whatsapp", purpose });
    expect(state(s.db, onlyRequest(s.db))).toEqual(["pending"]);
  });
});

describe("a failure names the request that it leaves", () => {
  /** The text of a request in its shortest form. */
  const COMPACT = "Call check_request with this request ID.";
  const FAILURES: Array<[BridgeErrorCode, string | null]> = [["BRIDGE_OFFLINE", UNAVAILABLE], ["PAYLOAD_TOO_LARGE", TOO_LARGE], ["LOCAL_POLICY_DENIED", null]];
  const digestCall = { name: "message_digest", arguments: { window: "24h", source: "whatsapp", purpose } };
  const requests = (db: SqlDatabase) => (db.prepare("SELECT id FROM pending_requests").all() as Array<{ id: string }>).map((r) => r.id);
  const failOn = (s: ReturnType<typeof setup>, read: string, code: BridgeErrorCode) => {
    s.bridge.during = (call) => { if (call.startsWith(read)) throw new SourceUnavailableError(MARKERS.detail, { cause: new BridgeError(code) }); };
  };
  const inline = (decision: "allow_once" | "deny") => new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: decision } }));

  it.each(FAILURES)("a digest with one allowed chat and one that asks: %s", async (code, message) => {
    const s = setup();
    const call = served(s);
    s.allow();
    failOn(s, "since", code);
    const got = (await call("tools/call", digestCall)).result.structuredContent;
    const [id, ...others] = requests(s.db);
    expect(others).toEqual([]);
    expect(got).toMatchObject({ status: "not_available", chats: [], message, pending: { request_id: id, items: ["WhatsApp query"] } });
    for (const marker of Object.values(MARKERS)) expect(JSON.stringify(got)).not.toContain(marker);
    expect(state(s.db, id!)).toEqual(["pending"]);
    // The agent resumes the request with the ID of the failed answer.
    s.app.owner.decide(got.pending.request_id, "allow_once");
    s.bridge.during = () => {};
    const resumed = (await call("tools/call", { name: "check_request", arguments: { request_id: got.pending.request_id } })).result.structuredContent;
    // The request covers only the chat that asks.
    expect(resumed.chats.map((c: { name: string }) => c.name)).toEqual([MARKERS.other]);
    expect(state(s.db, id!)).toEqual(["delivered"]);
  });

  it("a digest over the limit of the MCP response", async () => {
    const s = setup();
    s.allow();
    s.bridge.text = "a".repeat(600_000);
    const got = (await served(s)("tools/call", digestCall)).result.structuredContent;
    expect(got).toMatchObject({ status: "not_available", chats: [], message: TOO_LARGE, pending: { request_id: requests(s.db)[0] } });
  });

  it.each(FAILURES)("an approval of the form in the same call: %s", async (code, message) => {
    const s = setup();
    failOn(s, "read", code);
    const r = await s.app.messages.read({ ...s.ctx(), approver: inline("allow_once") }, { chat: CHAT, source: "whatsapp", purpose });
    const [id] = requests(s.db);
    expect(r).toMatchObject({ status: "not_available", chats: [], message, pending: { request_id: id } });
    // The answer of the owner stays for each cause, and the text of the answer fits the stored state of the request.
    expect(state(s.db, id!)).toEqual(["approved_once"]);
    expect(r.pending!.message).toContain("This query has approval");
  });

  it("an answer over the limit names an approval of the form", async () => {
    const s = setup();
    s.bridge.text = "a".repeat(600_000);
    const r = await s.app.messages.read({ ...s.ctx(), approver: inline("allow_once") }, { chat: CHAT, source: "whatsapp", purpose });
    const [id] = requests(s.db);
    expect(r).toMatchObject({ status: "not_available", message: TOO_LARGE, pending: { request_id: id } });
    expect(state(s.db, id!)).toEqual(["approved_once"]);
    s.bridge.text = "short";
    expect((await s.resume(id!)).chats).toHaveLength(1);
  });

  it.each(FAILURES)("check_request of an approved query: %s", async (code, message) => {
    const s = setup();
    const id = await s.approve();
    failOn(s, "read", code);
    expect(await s.resume(id)).toMatchObject({ status: "not_available", chats: [], message, pending: { request_id: id } });
    expect(state(s.db, id)).toEqual(["approved_once"]);
  });

  it("names no request that the agent cannot resume: denied, or of a device or an agent that is gone", async () => {
    const denied = setup();
    denied.allow();
    failOn(denied, "since", "PAYLOAD_TOO_LARGE");
    const r = await denied.app.messages.digest({ ...denied.ctx(), approver: inline("deny") }, { window: "24h", source: "whatsapp", purpose });
    expect(r).toMatchObject({ status: "not_available", pending: null, message: TOO_LARGE });
    expect(state(denied.db, requests(denied.db)[0]!)).toEqual(["denied"]);
    for (const act of [(s: ReturnType<typeof setup>) => { s.bridge.isCurrent = false; }, (s: ReturnType<typeof setup>) => { s.bridge.deviceId = OTHER_DEVICE; }, (s: ReturnType<typeof setup>) => { s.app.agents.remove("agent-one"); }]) {
      const s = setup();
      s.allow();
      s.bridge.during = (call) => { if (call === "since") { act(s); throw new BridgeError("BRIDGE_OFFLINE"); } };
      const got = await s.app.messages.digest(s.ctx(), { window: "24h", source: "whatsapp", purpose }).catch(() => null);
      expect(got?.pending ?? null).toBeNull();
      expect(requests(s.db)).toHaveLength(1);
    }
  });

  it.each(FAILURES.slice(0, 2))("the text gives way, and the ID never does: %s", async (code, message) => {
    const s = setup();
    const call = served(s);
    const id = await s.approve();
    failOn(s, "read", code);
    const params = { name: "check_request", arguments: { request_id: id } };
    const limit = BRIDGE_LIMITS.maxMcpResponseBytes;
    const frame = Buffer.byteLength("event: message\ndata: \n\n");
    const usual = await call("tools/call", params, "i");
    expect(usual.result.structuredContent.pending.request_id).toBe(id);
    // The longest ID of a client that leaves room for the request, and one more character.
    const most = 1 + limit - frame - usual.bytes;
    const full = await call("tools/call", params, "i".repeat(most));
    expect(full.bytes + frame).toBe(limit);
    expect(full.result.structuredContent.pending.request_id).toBe(id);
    const short = await call("tools/call", params, "i".repeat(most + 1));
    expect(short.bytes + frame).toBeLessThanOrEqual(limit);
    expect(short.result.structuredContent).toMatchObject({ status: "not_available", message, pending: { request_id: id, message: COMPACT } });
    // Every longer ID: the answer names the request, or the call does not start.
    const seen = new Set<string>();
    for (let more = 1; more < 1_200; more += 40) {
      s.bridge.calls = [];
      const got = await call("tools/call", params, "i".repeat(most + more));
      if (got.status === 200) { expect(got.bytes + frame).toBeLessThanOrEqual(limit); expect(got.result.structuredContent.pending.request_id).toBe(id); seen.add("named"); }
      else { expect(got.status).toBe(400); expect(s.bridge.calls).toEqual([]); seen.add("rejected"); }
    }
    expect([...seen]).toEqual(["named", "rejected"]);
    expect(state(s.db, id)).toEqual(["approved_once"]);
  });

  /**
   * One digest of 30 Gmail messages and two WhatsApp chats, one of which asks. The IDs of the client bring the answer to
   * each size near the limit. `pick` gives the ID of the answer that belongs to the request of the owner.
   */
  async function nearLimit(s: ReturnType<typeof setup>, act: (id: string) => Promise<{ bytes: number; status: number; got: MessageResponse | undefined }>, usual: number) {
    const seen = new Set<string>();
    for (let spare = 1_800; spare >= -1_800; spare -= 60) {
      s.db.prepare("DELETE FROM pending_items").run();
      s.db.prepare("DELETE FROM pending_requests").run();
      const { bytes, status, got } = await act("i".repeat(BRIDGE_LIMITS.maxMcpResponseBytes - usual - spare));
      expect(bytes, `spare ${spare}`).toBeLessThanOrEqual(BRIDGE_LIMITS.maxMcpResponseBytes);
      const rows = requests(s.db);
      expect(status === 200 && got!.pending ? [got!.pending.request_id] : [], `spare ${spare}`).toEqual(rows);
      seen.add(status !== 200 ? "rejected" : !got!.pending ? "no request" : got!.pending.message === COMPACT ? "compact" : "full");
    }
    return seen;
  }

  it.each(FAILURES.slice(0, 2))("a digest with 30 Gmail messages names each request that it makes, at every size near the limit: %s", async (code, message) => {
    const s = setup({ google: fakeGoogle(undefined, { messages: 30 }) });
    s.app.rules.setOwnerRule("*", "email:*", "allow");
    s.allow();
    failOn(s, "since", code);
    const call = served(s);
    const params = { name: "message_digest", arguments: { window: "24h", purpose } };
    const usual = await call("tools/call", params, "i");
    expect(usual.result.structuredContent.chats.flatMap((c: { messages: unknown[] }) => c.messages)).toHaveLength(30);
    expect(usual.result.structuredContent).toMatchObject({ message, pending: { request_id: requests(s.db)[0] } });
    const seen = await nearLimit(s, async (id) => {
      const r = await call("tools/call", params, id);
      return { bytes: r.bytes, status: r.status, got: r.result?.structuredContent };
    }, usual.bytes);
    expect(seen).toContain("full");
    expect(seen).toContain("compact");
    expect(seen).toContain("no request");
  });

  it("a Gmail request in a shared answer keeps its ID when the call fails, at every size near the limit", async () => {
    const s = setup();
    s.allow("whatsapp:*");
    const approver = { path: "elicitation" as const, request: async () => { throw new Error("fictional prompt failure"); } };
    const search = async (id: string) => {
      const size = (response: object) => messageReplyBytes(response as MessageResponse, id);
      let refused = false;
      const got = await s.app.messages.search({ ...s.ctx(), approver, replyBytes: size, replyRefused: () => { refused = true; } }, { query: "tree", purpose })
        .catch((error: unknown) => { if (!refused) throw error; return undefined; });
      return { bytes: got ? size(got) : 0, status: got ? 200 : 400, got };
    };
    s.bridge.failure = new BridgeError("BRIDGE_OFFLINE");
    const usual = await search("i");
    expect(usual.got).toMatchObject({ status: "not_available", pending: { request_id: requests(s.db)[0], items: ["Email query"] } });
    // This failure has no text of its own, so it always fits in the room of the request that waits.
    const seen = await nearLimit(s, search, usual.bytes);
    expect(seen).toContain("full");
    expect(seen).toContain("no request");
    // Gmail alone has no limit and answers as before.
    expect(await s.app.messages.search({ ...s.ctx(), approver }, { query: "tree", source: "email", purpose })).toMatchObject({ status: "not_available", pending: null });
  });
});

describe("a denial of the form survives a failure of the bridge", () => {
  const inline = (decision: "allow_once" | "deny") => new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: decision } }));
  const only = (db: SqlDatabase) => { const rows = db.prepare("SELECT id FROM pending_requests").all() as Array<{ id: string }>; expect(rows).toHaveLength(1); return rows[0]!.id; };
  const args = { window: "24h", source: "whatsapp" as const, purpose };
  /** One chat has an Allow rule and the other one asks, so the digest reads WhatsApp also after the denial. */
  async function denied(fail: (s: ReturnType<typeof setup>, call: string) => void, signal?: AbortSignal) {
    const s = setup();
    s.allow();
    s.bridge.during = (call) => fail(s, call);
    const r = await s.app.messages.digest({ ...s.ctx(), approver: inline("deny"), ...(signal ? { signal } : {}) }, args);
    s.bridge.during = () => {};
    return { s, r, id: only(s.db) };
  }

  it.each<[BridgeErrorCode, string, string | null]>([
    ["BRIDGE_OFFLINE", "since", UNAVAILABLE], ["DEADLINE_EXCEEDED", "since", UNAVAILABLE], ["LOCAL_POLICY_DENIED", "since", null], ["PAYLOAD_TOO_LARGE", "since", TOO_LARGE],
  ])("%s", async (code, read, message) => {
    const { s, r, id } = await denied((_s, call) => { if (call === read) throw new SourceUnavailableError(MARKERS.detail, { cause: new BridgeError(code) }); });
    expect(r).toMatchObject({ status: "not_available", chats: [], pending: null, message });
    expect(state(s.db, id)).toEqual(["denied"]);
    expect(s.last()).toMatchObject({ tool: "message_digest", status: "not_available", note: "source_unavailable", approval_path: "elicitation", request_id: id });
    const item = s.last().items.find((i) => i.resource === MESSAGE_QUERY_ITEM)!;
    expect(item).toMatchObject({ approval: "deny", outcome: "denied", delivered_count: 0 });
    expect(item).not.toHaveProperty("ignored_answer");
    // The review: a later approval delivered the chat that the owner denied.
    expect(() => s.app.owner.decide(id, "allow_once")).toThrow();
    expect((await s.resume(id)).chats ?? []).toEqual([]);
    expect(state(s.db, id)).toEqual(["denied"]);
    expect(s.app.audit.verify()).toMatchObject({ ok: true });
  });

  it("also when the client is gone during the read", async () => {
    const gone = new AbortController();
    const { s, r, id } = await denied((_s, call) => { if (call === "since") gone.abort(); }, gone.signal);
    expect(r).toMatchObject({ status: "not_available", chats: [] });
    expect(state(s.db, id)).toEqual(["denied"]);
  });

  it("an answer that another surface gave first wins", async () => {
    const { s, id } = await denied((s, call) => { if (call === "since") { s.app.owner.decide(only(s.db), "allow_once"); throw new BridgeError("BRIDGE_OFFLINE"); } });
    expect(state(s.db, id)).toEqual(["approved_once"]);
    expect(s.last().items.find((i) => i.resource === MESSAGE_QUERY_ITEM)).toMatchObject({ ignored_answer: "deny", outcome: "approved_once" });
  });
});

describe("the candidates of one answer", () => {
  /** `count` chats whose name starts as the names of the three Gmail participants of the fake. */
  const named = (count: number) => {
    const bridge = new FakeBridge();
    bridge.source.listChats = async () => Array.from({ length: count }, (_, i) => ({ uri: `whatsapp://chat/1555020${String(i).padStart(4, "0")}@s.whatsapp.net`, name: `CANARY person ${i}`, kind: "person" as const, archived: false, lastMessageAt: null }));
    const s = setup({ bridge });
    s.allow("whatsapp:*");
    s.app.rules.setOwnerRule("*", "email:*", "allow");
    return s;
  };
  const audited = (s: ReturnType<typeof setup>, source: string) => s.app.audit.tail(10).map((row) => row.entry).filter((e) => e.source === source).flatMap((e) => e.items).filter((i) => i.outcome === "candidate");

  it.each([[10, 7, 3], [14, 7, 3], [5, 5, 3], [1, 0, 3]])("%i WhatsApp matches and three of Gmail: %i and %i go out, and the audit entries name the same ones", async (count, whatsapp, gmail) => {
    const s = named(count);
    const r = await s.app.messages.read(s.ctx(), { chat: "CANARY", purpose });
    // One match needs no choice, so WhatsApp gives its messages.
    expect(r.status).toBe(count === 1 ? "ok" : "clarify");
    const of = (source: string) => (r.candidates ?? []).filter((c) => c.source === source).map((c) => c.chat);
    expect(of("whatsapp")).toHaveLength(whatsapp);
    expect(of("email")).toHaveLength(gmail);
    expect(audited(s, "whatsapp").map((i) => i.resource).sort()).toEqual(of("whatsapp").sort());
    expect(audited(s, "email").reduce((sum, i) => sum + (i.count ?? 0), 0)).toBe(gmail);
    expect(s.app.audit.verify()).toMatchObject({ ok: true });
  });

  it("one source alone gives ten, and its audit entry names ten", async () => {
    const s = named(14);
    const r = await s.app.messages.read(s.ctx(), { chat: "CANARY", source: "whatsapp", purpose });
    expect(r.candidates).toHaveLength(10);
    expect(audited(s, "whatsapp").map((i) => i.resource)).toEqual(r.candidates!.map((c) => c.chat));
  });
});

describe("a combined answer reads the authority of each source again at the end", () => {
  const inline = (decision: "allow_once" | "deny") => new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: decision } }));
  const args = { window: "24h", purpose };
  const sources = (r: MessageResponse) => r.chats.map((c) => c.source).sort();
  const emailEntry = (s: ReturnType<typeof setup>) => { const found = s.app.audit.tail(10).map((row) => row.entry).filter((e) => e.source === "email" && e.tool === "message_digest"); expect(found).toHaveLength(1); return found[0]!; };
  const handles = (s: ReturnType<typeof setup>, source: string) => (s.db.prepare("SELECT COUNT(*) AS n FROM attachment_handles WHERE source = ?").get(source) as { n: number }).n;
  const gmailRequest = (s: ReturnType<typeof setup>) => (s.db.prepare("SELECT request_id AS id FROM pending_items WHERE description = 'Email query'").get() as { id: string }).id;
  const emailRule = (s: ReturnType<typeof setup>, decision: "allow" | "ask" | "deny") => s.app.rules.setOwnerRule("*", "email:*", decision);

  it("without a change both parts go out, and the measurement leaves no trace", async () => {
    const s = setup();
    emailRule(s, "allow");
    s.allow("whatsapp:*");
    const r = await s.app.messages.digest(s.ctx(), args);
    expect(sources(r)).toEqual(["email", "whatsapp", "whatsapp"]);
    expect(handles(s, "email")).toBe(r.chats.filter((c) => c.source === "email").flatMap((c) => c.messages).flatMap((m) => m.attachments ?? []).filter((a) => a.id).length);
    expect(emailEntry(s).items.find((i) => i.outcome === "returned")).toMatchObject({ count: 1, delivered_count: 1 });
    expect(s.app.audit.verify()).toMatchObject({ ok: true });
  });

  it.each(["listChats", "since"])("a Gmail deny during %s of WhatsApp stops the Gmail part (direct rule)", async (read) => {
    const s = setup();
    emailRule(s, "allow");
    s.allow("whatsapp:*");
    s.bridge.during = (call) => { if (call === read) emailRule(s, "deny"); };
    const r = await s.app.messages.digest(s.ctx(), args);
    expect(sources(r)).toEqual(["whatsapp", "whatsapp"]);
    expect(emailEntry(s).items.every((i) => i.outcome === "denied" && !i.delivered_count)).toBe(true);
    expect(handles(s, "email")).toBe(0);
    s.bridge.during = () => {};
    expect(sources(await s.app.messages.digest(s.ctx(), args))).toEqual(["whatsapp", "whatsapp"]);
  });

  it("a Gmail deny stops the Gmail part of an approval with no purpose score, and the approval is not used", async () => {
    const s = setup({ purposeFit: null });
    emailRule(s, "allow");
    s.bridge.during = (call) => { if (call === "listChats") emailRule(s, "deny"); };
    const r = await s.app.messages.digest({ ...s.ctx(), approver: inline("allow_once") }, args);
    expect(r.chats).toEqual([]);
    const id = gmailRequest(s);
    expect(state(s.db, id)).toEqual(["approved_once"]);
    expect(emailEntry(s)).toMatchObject({ request_id: id });
    expect(emailEntry(s).items.find((i) => i.resource === MESSAGE_QUERY_ITEM)).toMatchObject({ outcome: "approved_once", approval: "allow_once", delivered_count: 0 });
    expect(handles(s, "email")).toBe(0);
  });

  it("a denial of the owner on the web, or an account that is gone, stops the Gmail part too", async () => {
    const web = setup({ purposeFit: null });
    emailRule(web, "allow");
    web.bridge.during = (call) => { if (call === "listChats") web.app.owner.decide(gmailRequest(web), "deny"); };
    expect((await web.app.messages.digest({ ...web.ctx(), approver: inline("allow_once") }, args)).chats).toEqual([]);
    expect(state(web.db, gmailRequest(web))).toEqual(["denied"]);
    const gone = setup();
    emailRule(gone, "allow");
    gone.allow("whatsapp:*");
    gone.bridge.during = (call) => { if (call === "since") gone.app.emailAccounts.setStatus("work", "needs_reconnect"); };
    expect(sources(await gone.app.messages.digest(gone.ctx(), args))).toEqual(["whatsapp", "whatsapp"]);
    expect(emailEntry(gone).items.every((i) => !i.delivered_count)).toBe(true);
  });

  it("an offline Mac does not stop the Gmail part, and its approval is used one time", async () => {
    const s = setup({ purposeFit: null });
    emailRule(s, "allow");
    s.bridge.failure = new BridgeError("BRIDGE_OFFLINE");
    const r = await s.app.messages.digest({ ...s.ctx(), approver: inline("allow_once") }, args);
    expect(sources(r)).toEqual(["email"]);
    expect(r.message).toBe(UNAVAILABLE);
    expect(state(s.db, gmailRequest(s))).toEqual(["delivered"]);
    expect(emailEntry(s).items.find((i) => i.resource === MESSAGE_QUERY_ITEM)).toMatchObject({ outcome: "returned", delivered_count: 1 });
  });

  it.each([["deny", "denied"], ["allow_once", "approved_once"]] as const)("a client that leaves during the WhatsApp read keeps the Gmail answer %s, and nothing counts as delivered", async (decision, stored) => {
    const s = setup({ purposeFit: null });
    emailRule(s, "allow");
    const gone = new AbortController();
    s.bridge.during = (call) => { if (call === "listChats") gone.abort(); };
    const r = await s.app.messages.digest({ ...s.ctx(), approver: inline(decision), signal: gone.signal }, args);
    expect(r.chats).toEqual([]);
    expect(state(s.db, gmailRequest(s))).toEqual([stored]);
    expect(emailEntry(s)).toMatchObject({ status: "not_available" });
    expect(emailEntry(s).items.every((i) => !i.delivered_count)).toBe(true);
    // The request has no caller that still holds it.
    s.bridge.during = () => {};
    expect((await s.resume(gmailRequest(s))).chats ?? []).toHaveLength(decision === "deny" ? 0 : 1);
  });

  it("an error outside the flows delivers no source and holds no request", async () => {
    const s = setup({ purposeFit: null });
    emailRule(s, "allow");
    vi.spyOn(s.app.whatsappMessages, "digest").mockRejectedValueOnce(new Error("fictional"));
    await expect(s.app.messages.digest({ ...s.ctx(), approver: inline("allow_once") }, args)).rejects.toThrow("fictional");
    expect(state(s.db, gmailRequest(s))).toEqual(["approved_once"]);
    expect(emailEntry(s)).toMatchObject({ status: "not_available", note: "operation_failed" });
    expect((await s.resume(gmailRequest(s))).chats).toHaveLength(1);
  });

  it("self-hosted: a WhatsApp deny during the Gmail read stops the WhatsApp part", async () => {
    const reader = new FakeBridge();
    const google = fakeGoogle();
    let act = () => {};
    const app = createTenantContext({ ...hostedPorts(), profile: SELF_HOSTED, paths: localPaths({ env: { WARDEN_HOME: "/nonexistent-fictional" } }), connectors: notConnectedCredentials(), whatsapp: reader.source,
      googleTokens: hostedApp().tokens }, { watch: false, googleFetch: (async (...a: Parameters<typeof fetch>) => { act(); return google.fetch(...a); }) as typeof fetch });
    app.agents.add("agent-one");
    app.emailAccounts.add("work", google.c.owner, "api");
    app.emailAccounts.setStatus("work", "ok");
    app.rules.setOwnerRule("*", "email:*", "allow");
    app.rules.setOwnerRule("*", "whatsapp:*", "allow");
    const digest = () => app.messages.digest({ agent: app.agents.get("agent-one")!, approver: new FakeApprover("none") }, args);
    expect(sources(await digest())).toEqual(["email", "whatsapp", "whatsapp"]);
    act = () => { app.rules.setOwnerRule("*", "whatsapp:*", "deny"); };
    expect(sources(await digest())).toEqual(["email"]);
    expect(app.audit.tail(2).map((row) => row.entry).find((e) => e.source === "whatsapp")!.items.every((i) => !i.delivered_count)).toBe(true);
  });
});

describe("the audit log holds no match count", () => {
  const MATCHES = 12_345;
  const digest = (s: ReturnType<typeof setup>) => s.app.messages.digest(s.ctx(), { window: "24h", source: "whatsapp", purpose });
  const many = () => {
    const s = setup();
    const since = s.bridge.source.since;
    s.bridge.source.since = async (time, o) => (await since(time, o)).map((entry) => ({ ...entry, count: MATCHES }));
    return s;
  };
  const stored = (s: ReturnType<typeof setup>) => JSON.stringify(s.app.audit.tail(20));

  it.each(["rule", "approval"])("a delivered digest keeps only the number of delivered messages (%s)", async (path) => {
    const s = many();
    if (path === "rule") s.allow("whatsapp:*");
    let r = await digest(s);
    if (path === "approval") { s.app.owner.decide(r.pending!.request_id, "allow_once"); r = await s.resume(r.pending!.request_id); }
    expect(r.chats.map((c) => [c.count, c.delivered_count])).toEqual([[MATCHES, 1], [MATCHES, 1]]);
    const chats = s.last().items.filter((item) => item.resource.startsWith("whatsapp://chat/"));
    expect(chats.map((item) => item.delivered_count)).toEqual([1, 1]);
    for (const item of chats) expect(item).not.toHaveProperty("count");
    expect(stored(s)).not.toContain(String(MATCHES));
  });

  it("a refused digest keeps no count", async () => {
    const s = many();
    s.allow("whatsapp:*");
    s.bridge.text = "a".repeat(600_000);
    expect(await digest(s)).toMatchObject({ status: "not_available", chats: [], message: TOO_LARGE });
    expect(s.last().items.length).toBeGreaterThan(0);
    for (const item of s.last().items) { expect(item).not.toHaveProperty("count"); expect(item.delivered_count).toBe(0); }
    expect(stored(s)).not.toContain(String(MATCHES));
  });
});

describe("attachments", () => {
  const delivered = async (o: Parameters<typeof setup>[0] = {}) => {
    const s = setup(o);
    const id = s.fileOf(await s.resume(await s.approve()));
    const get = (options: { format?: "text" } = {}) => s.app.attachments.get(s.ctx(), id, options);
    return { ...s, id, get };
  };

  it("the handle holds identifiers only, and no name, type or size", async () => {
    const s = await delivered();
    const row = s.db.prepare("SELECT type, size, locator FROM attachment_handles").get() as { type: string; size: null; locator: string };
    const locator = JSON.parse(row.locator) as Record<string, unknown>;
    expect(row).toMatchObject({ type: HOSTED_WHATSAPP_TYPE, size: null });
    expect(Object.keys(locator).sort()).toEqual([...HOSTED_WHATSAPP_LOCATOR_KEYS].sort());
    expect(locator).toEqual({ device: DEVICE, chat: CHAT, message: `${CHAT}/msg/M1`, item: 7, purposeFit: null });
  });

  it("refuses each locator that is not in the exact form", () => {
    const locator = { device: DEVICE, chat: CHAT, message: `${CHAT}/msg/M1`, item: 7, purposeFit: 0.9 };
    const row = { type: HOSTED_WHATSAPP_TYPE, size: null, locator };
    expect(hostedWhatsAppLocator(row, DEVICE)).toEqual(locator);
    expect(hostedWhatsAppLocator(row, OTHER_DEVICE)).toBeUndefined();
    expect(hostedWhatsAppLocator({ ...row, size: 12 }, DEVICE)).toBeUndefined();
    expect(hostedWhatsAppLocator({ ...row, type: "application/pdf" }, DEVICE)).toBeUndefined();
    for (const bad of [{ item: 0 }, { item: 1.5 }, { purposeFit: 2 }, { chat: OTHER_CHAT }, { message: "whatsapp://chat/x" }, { name: MARKERS.file }]) {
      expect(hostedWhatsAppLocator({ ...row, locator: { ...locator, ...bad } }, DEVICE), JSON.stringify(bad)).toBeUndefined();
    }
  });

  it("gives the bytes with the 512 KiB limit, and Gmail keeps the limit of the service", async () => {
    const s = await delivered();
    const got = await s.get();
    expect(got).toMatchObject({ status: "ok", maxBytes: 524_288, attachment: { name: MARKERS.file, type: "application/pdf", size: PDF.length } });
    expect(got.status === "ok" && got.data.equals(PDF)).toBe(true);
    expect(s.bridge.dataCalls.at(-1)).toBe("attachment 524288");
    expect(s.app.attachments.maxBytesOf("email")).toBe(s.app.attachments.limits.maxBytes);
    expect(s.app.attachments.limits.maxBytes).toBeGreaterThan(524_288);
  });

  it("never asks for more than the protocol limit", async () => {
    const bridge = new FakeBridge();
    bridge.maxAttachmentBytes = 5_000_000;
    expect(setup({ bridge }).app.attachments.maxBytesOf("whatsapp")).toBe(BRIDGE_LIMITS.maxAttachmentBytes);
  });

  it("makes the text on the Mac and asks for no bytes", async () => {
    const s = await delivered();
    const got = await s.get({ format: "text" });
    expect(got).toMatchObject({ status: "ok", text: { status: "ok", text: MARKERS.extracted } });
    expect(got.status === "ok" && got.data.length).toBe(0);
    expect(s.bridge.dataCalls.filter((c) => /^(attachment|text)/.test(c))).toEqual(["text 524288"]);
  });

  it("answers too_large for bytes and for text", async () => {
    const s = await delivered();
    s.bridge.file = { tooLarge: 524_289 };
    s.bridge.made = { tooLarge: 524_289 };
    for (const format of [{}, { format: "text" as const }]) expect(await s.get(format)).toEqual({ status: "too_large", size: 524_289, maxBytes: 524_288 });
    s.bridge.file = { name: "a.pdf", type: "application/pdf", size: 524_289, data: Buffer.alloc(524_289) };
    expect(await s.get()).toMatchObject({ status: "too_large", size: 524_289 });
  });

  it("refuses a file whose type is not supported now", async () => {
    const s = await delivered();
    s.bridge.file = { name: "run.sh", type: "application/x-sh", size: 1, data: Buffer.from("x") };
    expect(await s.get()).toMatchObject({ status: "not_available" });
  });

  it.each<[string, (s: Awaited<ReturnType<typeof delivered>>) => void]>([
    ["a new deny rule", (s) => { s.app.rules.setOwnerRule("*", CHAT, "deny"); }],
    ["a revoked device", (s) => { s.bridge.isCurrent = false; }],
    ["a removed agent", (s) => { s.app.agents.remove("agent-one"); }],
  ])("%s during the fetch: no bytes and no text", async (_name, act) => {
    for (const format of [{}, { format: "text" as const }]) {
      const s = await delivered();
      s.bridge.during = (call) => { if (/^(attachment|text)/.test(call)) act(s); };
      const got = await s.get(format).catch((error: unknown) => error);
      expect((got as { status?: string }).status).not.toBe("ok");
      expect(got).not.toHaveProperty("data");
      expect(got).not.toHaveProperty("text");
    }
  });

  it("an expired handle and a handle of the last pair read nothing", async () => {
    let now = NOW;
    const expired = await delivered({ now: () => now });
    now = new Date(NOW.getTime() + 24 * 3_600_000);
    expired.bridge.calls = [];
    expect(await expired.get()).toMatchObject({ status: "not_available" });
    const paired = await delivered();
    paired.bridge.deviceId = OTHER_DEVICE;
    paired.bridge.calls = [];
    expect(await paired.get()).toMatchObject({ status: "not_available" });
    expect([...expired.bridge.calls, ...paired.bridge.calls]).toEqual([]);
  });

  it("a handle that expired keeps the limit of its source, and an unknown one has the lowest limit", async () => {
    let now = NOW;
    const s = await delivered({ now: () => now });
    s.app.agents.add("agent-two");
    const max = async (id: string) => (await served(s)("tools/call", { name: "get_attachment", arguments: { id } })).result.structuredContent;
    expect(s.app.attachments.limits.maxBytes).toBeGreaterThan(524_288);
    expect(await max(s.id)).toMatchObject({ status: "ok", max_bytes: 524_288 });
    now = new Date(NOW.getTime() + 24 * 3_600_000);
    s.bridge.calls = [];
    expect(await max(s.id)).toMatchObject({ status: "not_available", attachment: null, size: null, max_bytes: 524_288 });
    expect(s.last()).toMatchObject({ tool: "get_attachment", status: "not_available", note: "unknown_attachment" });
    expect(await max("att_unknown")).toMatchObject({ status: "not_available", max_bytes: 524_288 });
    // The handle of another agent looks unknown, also after its expiry.
    const other = await s.app.attachments.get({ agent: s.app.agents.get("agent-two")!, approver: new FakeApprover("none") }, s.id);
    expect(other).toEqual({ status: "not_available", maxBytes: 524_288 });
    expect(s.bridge.calls).toEqual([]);
  });

  it("the limit of an expired handle stays when a new handle deletes its record", async () => {
    let now = NOW;
    const s = await delivered({ now: () => now });
    const max = async () => (await served(s)("tools/call", { name: "get_attachment", arguments: { id: s.id } })).result.structuredContent;
    now = new Date(NOW.getTime() + 24 * 3_600_000);
    const expired = await max();
    expect(expired).toMatchObject({ status: "not_available", max_bytes: 524_288 });
    await s.resume(await s.approve());
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM attachment_handles WHERE id = ?").get(s.id)).toEqual({ n: 0 });
    expect(await max()).toEqual(expired);
  });

  it("a handle of WhatsApp keeps its limit after the bridge is gone, and no other limit changes", async () => {
    let now = NOW;
    const s = await delivered({ now: () => now });
    const without = hostedApp({ db: s.db, setUp: false, now: () => now });
    const get = (app: typeof s.app) => app.attachments.get(s.ctx(), s.id);
    s.bridge.calls = [];
    expect(await get(without.app)).toEqual({ status: "not_available", maxBytes: 524_288 });
    now = new Date(NOW.getTime() + 24 * 3_600_000);
    expect(await get(s.app)).toEqual({ status: "not_available", maxBytes: 524_288 });
    expect(await get(without.app)).toEqual({ status: "not_available", maxBytes: 524_288 });
    expect(s.bridge.calls).toEqual([]);
    expect(await without.app.attachments.get(s.ctx(), "att_unknown")).toEqual({ status: "not_available" });
    for (const source of ["whatsapp", "email"] as const) expect(without.app.attachments.maxBytesOf(source)).toBe(without.app.attachments.limits.maxBytes);
  });

  it("without a bridge an unknown handle has the limit of the service", async () => {
    const h = hostedApp();
    expect(await h.app.attachments.get(h.ctx(), "att_unknown")).toEqual({ status: "not_available" });
  });

  it("a context with a bridge needs a store that names the source, and it uses that store", async () => {
    let inner: AttachmentStore | undefined;
    const asked: string[] = [];
    let now = NOW;
    const old = { get ttlMinutes() { return inner!.ttlMinutes; }, mint: (i: Parameters<AttachmentStore["mint"]>[0]) => inner!.mint(i), get: (id: string, agent: string) => inner!.get(id, agent) };
    expect(() => setup({ attachments: old as unknown as AttachmentHandleStore })).toThrow("ports.attachments needs sourceOf() with ports.whatsappBridge.");
    // Without a bridge, every source has one limit.
    expect(await (async () => { const h = hostedApp({ attachments: old as unknown as AttachmentHandleStore }); inner = new AttachmentStore(h.db, () => now, 15); return h.app.attachments.get(h.ctx(), "att_unknown"); })()).toEqual({ status: "not_available" });
    const s = setup({ now: () => now, attachments: Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(old), sourceOf: { value: (id: string, agent: string) => { asked.push(id); return inner!.sourceOf(id, agent); } } }) as AttachmentHandleStore });
    inner = new AttachmentStore(s.db, () => now, 15);
    const id = s.fileOf(await s.resume(await s.approve()));
    now = new Date(NOW.getTime() + 24 * 3_600_000);
    expect(await s.app.attachments.get(s.ctx(), id)).toEqual({ status: "not_available", maxBytes: 524_288 });
    expect(asked).toEqual([id]);
  });

  it("another agent cannot use the handle", async () => {
    const s = await delivered();
    s.app.agents.add("agent-two");
    s.bridge.calls = [];
    expect(await s.app.attachments.get({ agent: s.app.agents.get("agent-two")!, approver: new FakeApprover("none") }, s.id)).toMatchObject({ status: "not_available" });
    expect(s.bridge.calls).toEqual([]);
  });
});

const MCP_HOST = "warden.example";
function served(s: ReturnType<typeof setup>) {
  const handler = createMcpFetchHandler({ app: s.app, config: hostedPorts().config, tenant: "t1", originPolicy: new McpOriginPolicy(new Set([MCP_HOST]), { scheme: "https" }),
    authenticator: { challenge: "Bearer", authenticate: async () => ({ tenant: "t1", agentId: "agent-one", method: "bearer", scopes: [], binding: "b" }), assertCurrent: () => {} } });
  return async (method: string, params: object = {}, id: string | number = 1) => {
    const response = await handler(new Request(`https://${MCP_HOST}/mcp`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      headers: { host: MCP_HOST, authorization: "Bearer x", "content-type": "application/json", accept: "application/json, text/event-stream" } }));
    const body = await response.text();
    const json = body.trimStart().startsWith("{") ? body : /^data: (.*)$/m.exec(body)![1]!;
    return { status: response.status, bytes: Buffer.byteLength(body), ...(JSON.parse(json) as { id: unknown; result: any; error?: { code: number; message: string } }) };
  };
}

describe("the MCP answers", () => {
  it("get_attachment names the WhatsApp limit and returns it, with the bytes in the resource", async () => {
    const s = setup();
    const call = served(s);
    const tools = (await call("tools/list")).result.tools as Array<{ name: string; description: string }>;
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["get_messages", "search_messages", "message_digest", "get_attachment"]));
    expect(tools.find((t) => t.name === "get_attachment")!.description).toContain("For WhatsApp, the limit is 512 KiB.");
    const id = s.fileOf(await s.resume(await s.approve()));
    const got = (await call("tools/call", { name: "get_attachment", arguments: { id } })).result;
    expect(got.structuredContent).toMatchObject({ status: "ok", size: PDF.length, max_bytes: 524_288 });
    expect(JSON.stringify(got)).toContain(PDF.toString("base64"));
    const text = (await call("tools/call", { name: "get_attachment", arguments: { id, format: "text" } })).result;
    expect(JSON.stringify(text)).toContain(MARKERS.extracted);
    expect(JSON.stringify(text)).not.toContain(PDF.toString("base64"));
  });

  it("the largest file and the largest message answer stay within 1 MiB", async () => {
    const s = setup();
    const call = served(s);
    const id = s.fileOf(await s.resume(await s.approve()));
    const data = Buffer.alloc(524_288, 7);
    s.bridge.file = { name: "full.pdf", type: "application/pdf", size: data.length, data };
    for (const encoding of [undefined, "base64_text"]) {
      const file = await call("tools/call", { name: "get_attachment", arguments: { id, ...(encoding ? { encoding } : {}) } });
      expect(file.result.structuredContent).toMatchObject({ status: "ok", size: 524_288 });
      expect(file.bytes, String(encoding)).toBeLessThanOrEqual(BRIDGE_LIMITS.maxMcpResponseBytes);
    }
    s.allow();
    // The largest text that Warden still sends: the next step up gives the fixed text.
    let sent = 0;
    for (let size = 100_000; size <= 600_000; size += 25_000) {
      s.bridge.text = "a".repeat(size);
      const reply = await call("tools/call", { name: "get_messages", arguments: { chat: CHAT, source: "whatsapp", purpose } });
      expect(reply.bytes).toBeLessThanOrEqual(BRIDGE_LIMITS.maxMcpResponseBytes);
      if (reply.result.structuredContent.status !== "ok") { expect(reply.result.structuredContent.message).toBe(TOO_LARGE); break; }
      sent = size;
    }
    expect(sent).toBeGreaterThanOrEqual(500_000);
    expect(sent).toBeLessThan(600_000);
  });
});

describe("the limit of the final MCP response", () => {
  const LIMIT = BRIDGE_LIMITS.maxMcpResponseBytes;
  /** The event frame that the size counts and a JSON answer does not have. */
  const FRAME = Buffer.byteLength("event: message\ndata: \n\n");
  const LONG_ID = "i".repeat(12 * 1024);
  const tool = (name: string, args: object) => ({ name, arguments: args });
  const direct = tool("get_messages", { chat: CHAT, source: "whatsapp", purpose });
  /** The longest text whose answer still fits, for a request with a short ID. Each chat has the text two times. */
  async function fill(s: ReturnType<typeof setup>, call: ReturnType<typeof served>, params: object, chats = 1) {
    s.bridge.text = "a".repeat(1_000);
    const { bytes, result } = await call("tools/call", params);
    expect(result.structuredContent.chats).toHaveLength(chats);
    const length = 1_000 + Math.floor((LIMIT - FRAME - bytes) / (2 * chats));
    s.bridge.text = "a".repeat(length);
    return length;
  }

  /**
   * Sends the request with IDs up to the longest one that a body of 1 MiB can hold. Each answer must fit. It returns the
   * kinds of the answers, from the shortest ID to the longest one. "rejected": the error that does not repeat the ID.
   */
  async function sweep(s: ReturnType<typeof setup>, params: object, kind: (r: any) => string) {
    const call = served(s);
    const most = MCP_MAX_BODY - Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: "", method: "tools/call", params }));
    const seen = new Set<string>();
    for (const spare of [6_000, 5_000, 4_000, 3_000, 2_500, 2_000, ...Array.from({ length: 36 }, (_, i) => 1_800 - i * 50), 25, 0]) {
      const got = await call("tools/call", params, "i".repeat(most - spare));
      expect(got.bytes + (got.status === 200 ? FRAME : 0), `spare ${spare}`).toBeLessThanOrEqual(LIMIT);
      if (got.status !== 200) {
        expect(got).toMatchObject({ status: 400, id: null, error: { code: -32600, message: "The request ID is too long." } });
        seen.add("rejected");
      } else seen.add(kind(got.result?.structuredContent));
    }
    return seen;
  }

  it("a request that waits for the owner fits, or the owner gets no request", async () => {
    const s = setup();
    let asked = 0;
    const seen = await sweep(s, direct, (r) => { if (r.pending) { asked++; return "pending"; } expect(r).toMatchObject({ status: "not_available", message: TOO_LARGE }); return "refused"; });
    expect([...seen]).toEqual(["pending", "refused", "rejected"]);
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM pending_requests").get()).toEqual({ n: asked });
    expect(s.bridge.dataCalls).toEqual([]);
  });

  it("a failure and a refused result fit", async () => {
    const s = setup();
    s.allow();
    s.bridge.failure = new BridgeError("BRIDGE_OFFLINE");
    expect([...await sweep(s, direct, (r) => r.message)]).toEqual([UNAVAILABLE, "rejected"]);
    s.bridge.failure = null;
    s.bridge.text = "a".repeat(600_000);
    expect([...await sweep(s, direct, (r) => r.message)]).toEqual([TOO_LARGE, "rejected"]);
  });

  it("check_request fits, and a rejected call uses no approval", async () => {
    const s = setup();
    const waiting = await s.ask();
    expect([...await sweep(s, tool("check_request", { request_id: waiting }), (r) => r.pending ? "pending" : r.message)]).toEqual(["pending", "rejected"]);
    const id = await s.approve();
    s.bridge.text = "a".repeat(10_000);
    s.bridge.calls = [];
    expect([...await sweep(s, tool("check_request", { request_id: id }), (r) => { expect(r.pending.request_id).toBe(id); return r.message; })]).toEqual([TOO_LARGE, "rejected"]);
    expect(state(s.db, id)).toEqual(["approved_once"]);
  });

  it("a refused attachment fits, and a rejected call does not read the file", async () => {
    const s = setup();
    const id = s.fileOf(await s.resume(await s.approve()));
    s.bridge.file = { name: "full.pdf", type: "application/pdf", size: 9_000, data: Buffer.alloc(9_000, 7) };
    const kinds = await sweep(s, tool("get_attachment", { id }), (r) => r.status);
    expect([...kinds]).toEqual(["too_large", "rejected"]);
    s.bridge.calls = [];
    const most = await served(s)("tools/call", tool("get_attachment", { id }), "i".repeat(LIMIT - 200));
    expect(most.status).toBe(400);
    expect(s.bridge.calls).toEqual([]);
  });

  /** The longest request ID that a body of 1 MiB can hold for these parameters. */
  const longestId = (params: object) => "i".repeat(MCP_MAX_BODY - Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: "", method: "tools/call", params })));
  const audits = (s: ReturnType<typeof setup>) => s.db.prepare("SELECT COUNT(*) AS n FROM audit").get();

  it.each<[string, (s: ReturnType<typeof setup>) => Promise<object>]>([
    ["an expired handle", async (s) => { const id = s.fileOf(await s.resume(await s.approve())); s.db.prepare("UPDATE attachment_handles SET expires_at = '2020-01-01T00:00:00.000Z'").run(); return tool("get_attachment", { id }); }],
    ["an unknown handle", async () => tool("get_attachment", { id: "att_unknown" })],
    ["an invalid handle", async () => tool("get_attachment", { id: "x".repeat(200) })],
    ["both format and encoding", async (s) => tool("get_attachment", { id: s.fileOf(await s.resume(await s.approve())), format: "text", encoding: "base64_text" })],
    ["an approval of a revoked device", async (s) => { const id = await s.approve(); s.bridge.isCurrent = false; return tool("check_request", { request_id: id }); }],
    ["an unknown request", async () => tool("check_request", { request_id: "req_000000000000" })],
    ["an invalid request ID", async () => tool("check_request", { request_id: 5 })],
    ["an invalid limit", async () => tool("get_messages", { chat: CHAT, source: "whatsapp", purpose, limit: 0 })],
    ["an invalid limit without a source", async () => tool("get_messages", { chat: CHAT.slice("whatsapp://".length), purpose, limit: 0 })],
    ["an unknown source", async () => tool("search_messages", { query: "tree", source: "other", purpose })],
    ["no chat", async () => tool("get_messages", { source: "whatsapp", purpose })],
    ["an invalid window", async () => tool("message_digest", { window: "never", source: "whatsapp", purpose })],
    ["arguments that are no object", async () => tool("get_messages", "text" as never)],
    ["a task", async () => ({ ...direct, task: { ttl: 1 } })],
  ])("a refusal outside the flows fits: %s", async (_name, make) => {
    const s = setup();
    const params = await make(s);
    // The short ID gets the usual answer, so the check of the size does not hide it.
    expect((await served(s)("tools/call", params)).status).toBe(200);
    expect([...await sweep(s, params, () => "refused")]).toContain("rejected");
    const before = audits(s);
    s.bridge.calls = [];
    expect((await served(s)("tools/call", params, longestId(params))).status).toBe(400);
    expect(audits(s)).toEqual(before);
    expect(s.bridge.calls).toEqual([]);
  });

  it("many errors of invalid arguments fit, or one short error replaces them", async () => {
    const call = served(setup());
    const params = tool("search_messages", { query: "", source: "whatsapp", purpose: "", from: "", since: "x", until: "x", limit: 0, categories: ["", "", "", "", ""] });
    const text = (r: { result: any }) => { expect(r.result.isError).toBe(true); return r.result.content[0].text as string; };
    const usual = text(await call("tools/call", params));
    const short = "The answer is too large. Check the arguments of the call.";
    const seen = new Set<string>();
    for (let spare = 2_000; spare >= 0; spare -= 100) {
      const got = await call("tools/call", params, longestId(params).slice(spare));
      expect(got.bytes, `spare ${spare}`).toBeLessThanOrEqual(LIMIT);
      if (got.status !== 200) { seen.add("rejected"); continue; }
      expect([usual, short]).toContain(text(got));
      seen.add(text(got) === usual ? "usual" : "short");
    }
    expect([...seen]).toEqual(["usual", "short", "rejected"]);
  });

  it("counts the exact bytes: the longest answer goes out, and one more character does not", async () => {
    const s = setup();
    const call = served(s);
    s.allow();
    const length = await fill(s, call, direct);
    const most = await call("tools/call", direct);
    expect(most.result.structuredContent.status).toBe("ok");
    expect(most.bytes + FRAME).toBeLessThanOrEqual(LIMIT);
    expect(most.bytes + FRAME).toBeGreaterThan(LIMIT - 2);
    s.bridge.text = "a".repeat(length + 1);
    expect((await call("tools/call", direct)).result.structuredContent).toMatchObject({ status: "not_available", chats: [], message: TOO_LARGE });
  });

  it("a full WhatsApp message ID selects WhatsApp and its limit, also beside a chat name with @", async () => {
    const s = setup();
    s.allow("whatsapp:*");
    const list = s.bridge.source.listChats.bind(s.bridge.source);
    vi.spyOn(s.bridge.source, "listChats").mockImplementation(async (o) => (await list(o)).map((c) => c.uri === CHAT ? { ...c, name: "Team @ HQ" } : c));
    const params = tool("get_messages", { chat: "Team @ HQ", around: `${CHAT}/msg/M1`, purpose });
    expect((await served(s)("tools/call", params)).result.structuredContent).toMatchObject({ status: "ok", source: "whatsapp", chats: [{ messages: [{ text: MARKERS.text }] }] });
    expect(await whatsappReplyLimit(s.app, "agent-one", params)).toBe(LIMIT);
    // The name alone still selects Gmail, and so does a Gmail message ID beside any name.
    for (const args of [{ chat: "Team @ HQ", purpose }, { chat: MARKERS.chat, around: "email://work/msg/m1", purpose }]) {
      expect(await whatsappReplyLimit(s.app, "agent-one", tool("get_messages", args))).toBeUndefined();
    }
    // An exact chat and an explicit source still decide.
    expect(await whatsappReplyLimit(s.app, "agent-one", tool("get_messages", { chat: CHAT, around: "email://work/msg/m1", purpose }))).toBe(LIMIT);
    expect(await whatsappReplyLimit(s.app, "agent-one", tool("get_messages", { ...params.arguments, source: "email" }))).toBeUndefined();
  });

  it("a chat name with the prefix of a source is a name beside a full message ID", async () => {
    const s = setup();
    s.allow("whatsapp:*");
    const list = s.bridge.source.listChats.bind(s.bridge.source);
    for (const name of ["email://Team", "email://addr/team", "whatsapp://Team"]) {
      vi.spyOn(s.bridge.source, "listChats").mockImplementation(async (o) => (await list(o)).map((c) => c.uri === CHAT ? { ...c, name } : c));
      const params = tool("get_messages", { chat: name, around: `${CHAT}/msg/M1`, purpose });
      expect((await served(s)("tools/call", params)).result.structuredContent, name).toMatchObject({ status: "ok", source: "whatsapp", chats: [{ messages: [{ text: MARKERS.text }] }] });
      expect(await whatsappReplyLimit(s.app, "agent-one", params), name).toBe(LIMIT);
      expect(await whatsappReplyLimit(s.app, "agent-one", tool("get_messages", { chat: name, around: "email://work/msg/m1", purpose })), name).toBeUndefined();
    }
    // Without a message ID, such a name can be of each source.
    expect(await whatsappReplyLimit(s.app, "agent-one", tool("search_messages", { query: "x", chat: "email://Team", purpose }))).toBe(LIMIT);
  });

  it("counts a long request ID and keeps the approval for a call with a short one", async () => {
    const s = setup();
    const call = served(s);
    s.allow();
    await fill(s, call, direct);
    s.app.rules.setOwnerRule("*", CHAT, "ask");
    const id = await s.approve();
    const check = tool("check_request", { request_id: id });
    // The answer of check_request is a little longer than the one of get_messages.
    s.bridge.text = s.bridge.text.slice(2_000);
    const refused = await call("tools/call", check, LONG_ID);
    expect(refused.result.structuredContent).toMatchObject({ status: "not_available", chats: [], message: TOO_LARGE });
    expect(state(s.db, id)).toEqual(["approved_once"]);
    const got = await call("tools/call", check);
    expect(got.result.structuredContent.chats).toHaveLength(1);
    expect(got.bytes + FRAME).toBeLessThanOrEqual(LIMIT);
    expect(state(s.db, id)).toEqual(["delivered"]);
  });

  it("counts the fields that check_request adds", async () => {
    const s = setup();
    const call = served(s);
    s.allow();
    const most = await fill(s, call, direct);
    s.app.rules.setOwnerRule("*", CHAT, "ask");
    let bytes = 0;
    // Each length near the limit: whatever goes out fits, and whatever does not go out keeps its approval.
    const seen = new Set<string>();
    for (let length = most - 200; length <= most + 40; length += 20) {
      const id = await s.approve();
      s.bridge.text = "a".repeat(length);
      const got = await call("tools/call", tool("check_request", { request_id: id }));
      const ok = got.result.structuredContent.status === "ok";
      seen.add(ok ? "sent" : "kept");
      expect(state(s.db, id)).toEqual([ok ? "delivered" : "approved_once"]);
      if (ok) { bytes = got.bytes; expect(bytes + FRAME).toBeLessThanOrEqual(LIMIT); }
    }
    expect([...seen].sort()).toEqual(["kept", "sent"]);
    expect(bytes).toBeGreaterThan(LIMIT - 200);
  });

  describe("with Gmail in the same answer", () => {
    const both = tool("search_messages", { query: "tree", purpose });
    const mixed = (o: Parameters<typeof setup>[0] = {}) => {
      const s = setup(o);
      s.app.rules.setOwnerRule("*", "email:*", "allow");
      return s;
    };

    it("WhatsApp gives way, and the Gmail part goes out", async () => {
      const s = mixed();
      const call = served(s);
      s.allow("whatsapp:*");
      await fill(s, call, tool("search_messages", { query: "tree", source: "whatsapp", purpose }), 2);
      const alone = await call("tools/call", tool("search_messages", { query: "tree", source: "whatsapp", purpose }));
      expect(alone.result.structuredContent.status).toBe("ok");
      const got = await call("tools/call", both);
      expect(got.bytes).toBeLessThanOrEqual(LIMIT);
      expect(got.result.structuredContent).toMatchObject({ status: "ok", source: "mixed", message: TOO_LARGE });
      expect(got.result.structuredContent.chats.map((c: { source: string }) => c.source)).toEqual(["email"]);
      s.bridge.text = "short";
      const small = (await call("tools/call", both)).result.structuredContent;
      expect(small.chats.map((c: { source: string }) => c.source).sort()).toEqual(["email", "whatsapp", "whatsapp"]);
      expect(small.message).toBeNull();
    });

    it("an approval in the same call stays when the whole answer does not fit", async () => {
      const s = mixed();
      const call = served(s);
      s.allow("whatsapp:*");
      await fill(s, call, tool("search_messages", { query: "tree", source: "whatsapp", purpose }), 2);
      s.app.rules.setOwnerRule("*", "whatsapp:*", "ask");
      const approver = new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "allow_once" } }));
      // The calls of fill() made handles too, so only the difference counts.
      const handles = () => s.db.prepare("SELECT COUNT(*) AS n FROM attachment_handles WHERE source = 'whatsapp'").get();
      const before = handles();
      const r = await s.app.messages.search({ ...s.ctx(), approver, replyBytes: (response) => messageReplyBytes(response as MessageResponse, 1) }, { query: "tree", purpose });
      expect(approver.prompts).toHaveLength(1);
      expect(r.chats.map((c) => c.source)).toEqual(["email"]);
      expect(r.message).toBe(TOO_LARGE);
      const [{ id }] = s.db.prepare("SELECT id FROM pending_requests").all() as [{ id: string }];
      // The answer of the form stays, and no delivery used it. The owner does not have to answer again.
      expect(state(s.db, id)).toEqual(["approved_once"]);
      const audit = s.app.audit.tail(5).map((row) => row.entry).find((e) => e.request_id === id)!;
      expect(audit).toMatchObject({ status: "not_available", approval_path: "elicitation" });
      const item = audit.items.find((i) => i.resource === MESSAGE_QUERY_ITEM)!;
      expect(item).toMatchObject({ approval: "allow_once", outcome: "approved_once" });
      expect(item).not.toHaveProperty("ignored_answer");
      expect(audit.items.every((i) => i.delivered_count === 0)).toBe(true);
      expect(handles()).toEqual(before);
      s.bridge.text = "short";
      expect((await s.resume(id)).chats).toHaveLength(2);
    });

    it("no length of the request ID gives an answer over the limit", async () => {
      const s = mixed();
      const seen = await sweep(s, both, (r) => r.chats.length ? r.pending ? "email and pending" : "email" : "refused");
      expect([...seen]).toEqual(["email and pending", "email", "refused", "rejected"]);
    });

    it("an inline approval of Gmail stays when the Gmail part does not fit", async () => {
      const s = setup();
      s.allow("whatsapp:*");
      const approver = new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "allow_once" } }));
      const long = "i".repeat(LIMIT - 1_500);
      const r = await s.app.messages.search({ ...s.ctx(), approver, replyBytes: (response) => messageReplyBytes(response as MessageResponse, long) }, { query: "tree", purpose });
      expect(approver.prompts).toHaveLength(1);
      const [{ id }] = s.db.prepare("SELECT id FROM pending_requests").all() as [{ id: string }];
      expect(r).toMatchObject({ status: "not_available", chats: [], pending: { request_id: id } });
      expect(state(s.db, id)).toEqual(["approved_once"]);
      expect((await s.resume(id)).chats.map((c) => c.source)).toEqual(["email"]);
      expect(state(s.db, id)).toEqual(["delivered"]);
    });

    it("a Gmail part that does not fit always names its approval", async () => {
      const s = setup();
      s.allow("whatsapp:*");
      const approver = () => new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "allow_once" } }));
      const seen = new Set<string>();
      for (let spare = 6_000; spare >= 1_200; spare -= 40) {
        s.db.prepare("DELETE FROM pending_items").run();
        s.db.prepare("DELETE FROM pending_requests").run();
        const long = "i".repeat(LIMIT - spare);
        const size = (response: object) => messageReplyBytes(response as MessageResponse, long);
        const r = await s.app.messages.search({ ...s.ctx(), approver: approver(), replyBytes: size }, { query: "tree", purpose });
        expect(size(r), `spare ${spare}`).toBeLessThanOrEqual(LIMIT);
        const row = s.db.prepare("SELECT id FROM pending_requests").get() as { id: string } | undefined;
        if (r.chats.some((c) => c.source === "email")) { seen.add("sent"); continue; }
        if (!row) { expect(r.pending).toBeNull(); seen.add("no request"); continue; }
        expect(state(s.db, row.id)).toEqual(["approved_once"]);
        expect(r.pending?.request_id, `spare ${spare}`).toBe(row.id);
        seen.add(r.pending!.message.startsWith("Call check_request") ? "compact" : "full");
      }
      for (const kind of ["sent", "full", "compact", "no request"]) expect([...seen]).toContain(kind);
    });

    it("Gmail gets no request whose ID cannot reach the agent", async () => {
      const s = setup();
      s.allow("whatsapp:*");
      let asked = 0;
      const seen = await sweep(s, both, (r) => { if (r.pending) asked++; return r.pending ? "pending" : "none"; });
      expect(seen).toContain("pending");
      expect(seen).toContain("none");
      expect(s.db.prepare("SELECT COUNT(*) AS n FROM pending_requests").get()).toEqual({ n: asked });
      // The case of the review: the ID had room for the refusals and not for the request.
      const [n] = [s.db.prepare("SELECT COUNT(*) AS n FROM pending_requests").get()];
      const got = await served(s)("tools/call", both, "i".repeat(1_047_376));
      expect(got.result?.structuredContent.pending ?? null).toBeNull();
      expect(s.db.prepare("SELECT COUNT(*) AS n FROM pending_requests").get()).toEqual(n);
    });

    it("Gmail alone keeps its own limits also for a refusal, with and without a bridge", async () => {
      const email = { source: "email", purpose };
      const s = mixed();
      const file = (await served(s)("tools/call", tool("search_messages", { query: "tree", ...email }))).result.structuredContent.chats[0].messages[0].attachments[0].id as string;
      s.db.prepare("UPDATE attachment_handles SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(file);
      s.app.rules.setOwnerRule("*", "email:*", "ask");
      const id = (await s.app.messages.search(s.ctx(), { query: "tree", source: "email", purpose })).pending!.request_id;
      for (const params of [tool("search_messages", { query: "tree", limit: 0, ...email }), tool("get_messages", { chat: "sam@example.com", purpose, limit: 0 }),
        tool("check_request", { request_id: id }), tool("get_attachment", { id: file })]) {
        const got = await served(s)("tools/call", params, longestId(params));
        expect(got.status, JSON.stringify(params)).toBe(200);
        expect(got.bytes).toBeGreaterThan(LIMIT);
      }
      const none = { ...s, app: hostedApp().app } as unknown as ReturnType<typeof setup>;
      const unknown = tool("check_request", { request_id: "req_000000000000" });
      expect((await served(none)("tools/call", unknown, longestId(unknown))).status).toBe(200);
    });

    it("Gmail alone keeps its own limits", async () => {
      const s = mixed();
      const got = await served(s)("tools/call", tool("search_messages", { query: "tree", source: "email", purpose }), "i".repeat(LIMIT - 1_000));
      expect(got.bytes).toBeGreaterThan(LIMIT);
      expect(got.result.structuredContent.chats).toHaveLength(1);
    });
  });

  it("a file or a text that does not fit gives too_large, and the handle stays", async () => {
    const s = setup();
    const call = served(s);
    const id = s.fileOf(await s.resume(await s.approve()));
    const data = Buffer.alloc(524_288, 7);
    s.bridge.file = { name: "full.pdf", type: "application/pdf", size: data.length, data };
    for (const encoding of [{}, { encoding: "base64_text" }]) {
      const get = tool("get_attachment", { id, ...encoding });
      const refused = await call("tools/call", get, "i".repeat(400_000));
      expect(refused.result.structuredContent).toMatchObject({ status: "too_large", attachment: null, size: 524_288, max_bytes: 524_288 });
      expect(refused.bytes).toBeLessThanOrEqual(LIMIT);
      expect(s.last()).toMatchObject({ tool: "get_attachment", status: "too_large", note: "too_large" });
      expect((await call("tools/call", get)).result.structuredContent.status).toBe("ok");
    }
    // One control character needs six bytes in JSON.
    const text = "\u0001".repeat(175_000);
    s.bridge.made = { name: "a.pdf", type: "application/pdf", size: 3, text: { status: "ok", chars: text.length, truncated: false, text } };
    const long = await call("tools/call", tool("get_attachment", { id, format: "text" }));
    expect(long.result.structuredContent).toMatchObject({ status: "too_large", attachment: null });
    expect(long.bytes).toBeLessThanOrEqual(LIMIT);
  });

  it("a long file name keeps its type through the second check", async () => {
    const s = setup();
    const id = s.fileOf(await s.resume(await s.approve()));
    for (const [extension, type] of [["jpg", "image/jpeg"], ["opus", "audio/ogg"], ["mp4", "video/mp4"]] as const) {
      s.bridge.file = { name: safeWhatsAppName(`${"n".repeat(300)}.${extension}`), type, size: PDF.length, data: PDF };
      expect(await s.app.attachments.get(s.ctx(), id)).toMatchObject({ status: "ok", attachment: { type } });
    }
  });
});

it("the constants of the hosted bridge code are frozen", () => {
  for (const [file, name] of [["attachments.ts", "MEDIA_TYPES"], ["messages/flow.ts", "REFUSALS"]] as const) {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
    expect(source).toMatch(new RegExp(`^const ${name}: readonly string\\[\\] = Object\\.freeze\\(`, "m"));
  }
});

describe("the owner pages with the bridge", () => {
  const HOST = "owner.warden.example";
  const CSRF = "c".repeat(43);
  /** The pages read the pair state from the context, so a local app with a spied state is enough here. */
  function open(paired: boolean, hosted: { enabled: boolean; whatsappBridge?: boolean } = { enabled: true, whatsappBridge: true }) {
    const bridge = new FakeBridge();
    const app = makeApp({}, undefined, { messageSource: bridge.source });
    vi.spyOn(app, "whatsappSetUp").mockReturnValue(paired);
    app.agents.add("codex");
    const dir = mkdtempSync(join(tmpdir(), "warden-bridge-pages-"));
    dirs.push(dir);
    const own = localAdmin(app, { settings: new LocalConfigProvider(join(dir, "config.yaml")), webTokenPath: join(dir, "web-token"), chain: {} });
    // The local status() reads the local source. A hosted AdminApi has no reader.
    const local = async () => ({ accounts: app.emailAccounts.list(), notion: app.notionStatus(), granola: app.granolaStatus(),
      calendar: calendarAccess(app.emailAccounts, app.googleTokens), drive: driveAccess(app.emailAccounts, app.googleTokens) });
    const admin = { ...own.admin, connections: { ...own.admin.connections, status: async () => ({ ...await local(), whatsapp: { ok: false as const, cause: "not_configured" as const, detail: "" } }) } };
    const handler = createWebFetchHandler(app, { tenant: LOCAL_TENANT, admin, assets: new DiskAssetManifest(), originPolicy: new WebOriginPolicy(new Set([HOST])), hosted,
      ownerAuth: { authenticate: async () => ({ tenant: LOCAL_TENANT, user: "sam", csrf: CSRF }) } });
    const get = async (path: string) => (await handler(new Request(`https://${HOST}${path}`, { headers: { host: HOST } }))).text();
    const post = (path: string, fields: Record<string, string>) => handler(new Request(`https://${HOST}${path}`, { method: "POST",
      headers: { host: HOST, origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: CSRF, ...fields }).toString() }));
    return { app, bridge, get, post };
  }
  const matrix = (page: string) => page.slice(page.indexOf('<table class="matrix">'), page.indexOf("</table>"));

  it("Rules: the default matrix after the pair, and a quiet Connect before it", async () => {
    const paired = matrix(await open(true).get("/rules"));
    expect(paired).toContain('name="kind" value="whatsapp-all"');
    expect(paired).not.toContain('href="/connections#whatsapp"');
    expect(paired).not.toContain("Self-hosted macOS only");
    const unpaired = matrix(await open(false).get("/rules"));
    expect(unpaired).toContain('aria-label="Connect WhatsApp" href="/connections#whatsapp"');
    expect(unpaired).not.toContain("whatsapp-all");
    expect(unpaired).not.toContain("Not connected");
  });

  it("Rules: the form asks for a chat ID, and no page asks the Mac for a name", async () => {
    const s = open(true);
    s.app.rules.setOwnerRule("*", CHAT, "ask");
    const page = await s.get("/rules");
    expect(page).toMatch(/<option value="whatsapp-chat" data-ask="Chat ID" data-placeholder="15551234567@s\.whatsapp\.net"/);
    for (const path of ["/", "/audit", "/connections", "/api/rules/names"]) await s.get(path);
    expect(s.bridge.calls).toEqual([]);
  });

  it.each([[CHAT, CHAT], [CHAT.slice("whatsapp://chat/".length), CHAT]])("Rules: %s becomes a rule for the exact chat", async (target, resource) => {
    const s = open(true);
    const r = await s.post("/rules", { kind: "whatsapp-chat", target, agent: "*", decision: "deny", operation: "*", note: "" });
    expect(r.status).toBe(303);
    expect(s.app.rules.list().map((rule) => rule.resource)).toEqual([resource]);
    expect(s.bridge.calls).toEqual([]);
  });

  it("Rules: a contact name is refused with no lookup", async () => {
    const s = open(true);
    const r = await s.post("/rules", { kind: "whatsapp-chat", target: MARKERS.chat, agent: "*", decision: "deny", operation: "*", note: "" });
    expect(r.status).toBe(400);
    expect(await r.text()).toContain("Give the WhatsApp chat ID, such as 15551234567@s.whatsapp.net.");
    expect(s.app.rules.list()).toEqual([]);
    expect(s.bridge.calls).toEqual([]);
  });

  it("Dashboard: it offers WhatsApp, and the old sentence is gone", async () => {
    const page = await open(false).get("/");
    expect(page).toContain('href="/connections#whatsapp"');
    expect(page).not.toContain("works only with self-hosted Warden");
    // One paired Mac completes the first step.
    expect(await open(true).get("/")).toContain("2 of 3 steps done");
  });

  it("without bridge support each page stays as before, also with a paired state", async () => {
    const s = open(true, { enabled: true });
    expect(matrix(await s.get("/rules"))).toContain("Self-hosted macOS only");
    expect(await s.get("/")).toContain("works only with self-hosted Warden on macOS");
    expect(await s.get("/connections")).toContain("Self-hosted macOS only");
    // The option does nothing on the self-hosted pages.
    expect(await open(true, { enabled: false, whatsappBridge: true }).get("/connections")).not.toContain("Local bridge");
  });
});
