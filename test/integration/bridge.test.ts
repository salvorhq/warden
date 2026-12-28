/** The complete local path: a loopback WebSocket server, the daemon, the real Rust reader and a synthetic WhatsApp database. */
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runDaemon } from "../../src/bridge/local/daemon.js";
import { setPaused } from "../../src/bridge/local/policy.js";
import { bridgeFiles, saveDevice, type BridgeFiles } from "../../src/bridge/local/device.js";
import type { WhatsAppLocal } from "../../src/bridge/local/whatsapp.js";
import { BridgeClient } from "../../src/bridge/local/client.js";
import { Dispatcher } from "../../src/bridge/local/dispatch.js";
import { localAccess } from "../../src/bridge/local/policy.js";
import { TEXT_DEFAULTS, TRANSCRIBE_DEFAULTS } from "../../src/ports/attachment-text.js";
import { DEVICE, tempHome } from "../helpers/bridge.js";
import { bridgeServer } from "../helpers/bridge-server.js";
import { buildWhatsAppFixture, CHATS, MEDIA_BYTES, MEDIA_MESSAGES, type FixtureMessage } from "../fixtures/whatsapp.js";
import { WhatsAppSource } from "../../src/messages/whatsapp.js";
import { startTestReader } from "../helpers/reader.js";

let home: string;
let files: BridgeFiles;
let server: Awaited<ReturnType<typeof bridgeServer>>;
let stop: AbortController;
beforeEach(async () => { stop = new AbortController(); home = tempHome(); files = bridgeFiles(home); server = await bridgeServer({ limits: { heartbeatMs: 1_000, deadPeerMs: 5_000 } }); });
afterEach(async () => { stop.abort(); await server.close(); rmSync(home, { recursive: true, force: true }); });

it("pairs, serves the four tools, reconnects and stops at the revocation", async () => {
  const fixture = buildWhatsAppFixture();
  for (const message of MEDIA_MESSAGES) fixture.addMessage(message);
  const database = () => createHash("sha256").update(readFileSync(fixture.path)).digest("hex");
  const before = database();
  const reader = await startTestReader(fixture.path);
  let hang: Promise<never> | null = null;
  const source: WhatsAppLocal["source"] = {
    available: () => reader.source.available(), listChats: (o) => reader.source.listChats(o), search: (f) => hang ?? reader.source.search(f), read: (c, r) => reader.source.read(c, r),
    since: (t, o) => reader.source.since(t, o), attachment: (m, i, b) => reader.source.attachment(m, i, b),
  };
  const whatsapp: WhatsAppLocal = { source, text: { extract: async (type, data) => ({ status: "ok", chars: type.length, truncated: data.length === 0, text: type }), transcribe: async () => ({ status: "unavailable", chars: 0, truncated: false }) },
    textLimits: TEXT_DEFAULTS, transcribe: TRANSCRIBE_DEFAULTS };

  // 1 and 2: authentication and the pair handshake.
  const access = localAccess(files);
  await new BridgeClient({ device: DEVICE, bridgeVersion: "0.1.0", dispatcher: new Dispatcher({ whatsapp, access }), access, connect: server.connect }).pair(stop.signal, () => saveDevice(files, DEVICE));
  expect(server.upgrades[0]!.headers.authorization).toBe(`Bearer ${DEVICE.token}`);
  writeFileSync(files.policy, JSON.stringify({ version: 1, whatsapp: { denyChats: [CHATS.lawyer.slice("whatsapp://chat/".length)] } }), { mode: 0o600 });

  // 3 and 4: the daemon and its heartbeat.
  const daemon = runDaemon({ files, device: DEVICE, bridgeVersion: "0.1.0", whatsapp, disabled: false, connect: server.connect, signals: new EventEmitter(), stop: stop.signal, random: () => 0 });
  await server.until(() => server.peers.length === 1 && server.pings > 0);

  // 5: the inventory without the denied, hidden and removed chats.
  const chats = (await server.call("get_messages", { op: "listChats", includeArchived: true })).map((chat) => chat.uri);
  expect(chats).toContain(CHATS.marta);
  for (const uri of [CHATS.lawyer, CHATS.hidden, CHATS.removed]) expect(chats).not.toContain(uri);

  // 6 to 8: messages, a search, a digest and an attachment.
  const messages = await server.call("get_messages", { op: "read", chat: CHATS.marta, range: { limit: 100 } });
  expect(messages.length).toBeGreaterThan(0);
  const word = messages.find((m) => /[a-z]{4,}/.test(m.text))!.text.toLowerCase().match(/[a-z]{4,}/)![0];
  expect((await server.call("search_messages", { op: "search", filter: { terms: [word], chats: [CHATS.marta, CHATS.lawyer], limit: 50 } })).every((m) => m.chat === CHATS.marta)).toBe(true);
  await expect(server.call("get_messages", { op: "read", chat: CHATS.lawyer, range: { limit: 1 } })).rejects.toThrow("LOCAL_POLICY_DENIED");
  const digest = await server.call("message_digest", { op: "since", time: new Date(Date.now() - 6 * 86_400_000).toISOString(), includeArchived: true, perChat: 200, chats: chats.slice() });
  const file = digest.flatMap((entry) => entry.messages).flatMap((m) => (m.attachments ?? []).map((a) => ({ message: m.uri, ...a }))).find((a) => a.name === "Lease draft.pdf")!;
  const args = { op: "attachment", message: file.message, item: file.item, maxBytes: 524_288 } as const;
  expect(await server.call("get_attachment", args)).toEqual({ kind: "bytes", name: "Lease draft.pdf", type: "application/pdf", size: MEDIA_BYTES.pdf.length, data: MEDIA_BYTES.pdf.toString("base64") });
  expect(await server.call("get_attachment", { ...args, format: "text" })).toMatchObject({ kind: "text", text: { status: "ok", text: "application/pdf" } });
  expect(await server.call("get_attachment", { ...args, maxBytes: 4 })).toEqual({ kind: "too_large", size: MEDIA_BYTES.pdf.length });

  // 9 and 10: an interrupted request gets no answer on the next connection.
  hang = new Promise<never>(() => {});
  let answered = false;
  void server.send("search_messages", { op: "search", filter: { terms: [word], chats: [CHATS.marta], limit: 1 } }).answer.then(() => { answered = true; });
  server.peers[0]!.socket.close(1011);
  await server.until(() => server.peers.length === 2);
  hang = null;
  expect((await server.call("get_messages", { op: "read", chat: CHATS.marta, range: { limit: 1 } }))).toHaveLength(1);
  expect(answered).toBe(false);

  // 11 and 12: the revocation ends the daemon.
  server.revoke();
  expect(await daemon).toEqual({ state: "revoked", error: "BRIDGE_REVOKED" });
  expect(server.upgrades).toHaveLength(3);
  expect(database()).toBe(before);
}, 30_000);

/** The daemon of a synthetic database with these messages. `extract` stands in for the sandboxed extractor. */
async function online(messages: FixtureMessage[], extract: WhatsAppLocal["text"]["extract"]) {
  const fixture = buildWhatsAppFixture();
  for (const message of messages) fixture.addMessage(message);
  const reader = await startTestReader(fixture.path);
  const answers: string[] = [];
  const source = new WhatsAppSource(async (request, options) => { const answer = await reader.transport(request, options); answers.push(JSON.stringify(answer)); return answer; });
  const whatsapp: WhatsAppLocal = { source, text: { extract, transcribe: async () => ({ status: "unavailable", chars: 0, truncated: false }) }, textLimits: TEXT_DEFAULTS, transcribe: TRANSCRIBE_DEFAULTS };
  saveDevice(files, DEVICE);
  const daemon = runDaemon({ files, device: DEVICE, bridgeVersion: "0.1.0", whatsapp, disabled: false, connect: server.connect, signals: new EventEmitter(), stop: stop.signal, random: () => 0 });
  await server.until(() => server.peers.length === 1);
  const [message] = await server.call("get_messages", { op: "read", chat: CHATS.marta, range: { limit: 1 } });
  return { daemon, answers, args: { op: "attachment", message: message!.uri, item: message!.attachments![0]!.item, maxBytes: 524_288 } as const };
}

it("the reader refuses a file of 5 MiB by its size, and no contents leave it", async () => {
  const size = 5 * 1024 * 1024;
  const extract = vi.fn<WhatsAppLocal["text"]["extract"]>();
  const big: FixtureMessage = { chat: "marta", id: "BIG5", minutesAgo: 1, text: null, type: 8, media: { path: "Media/x/big.pdf", title: "Big.pdf", size, bytes: Buffer.alloc(size, 7) } };
  const t = await online([big], extract);
  for (const format of [{}, { format: "text" as const }]) {
    t.answers.length = 0;
    expect(await server.call("get_attachment", { ...t.args, ...format })).toEqual({ kind: "too_large", size });
    // The whole answer of the reader is a size: a few bytes, and no data.
    expect(t.answers.at(-1)).toContain(`"tooLarge":${size}`);
    expect(t.answers.join("").length).toBeLessThan(1_000);
  }
  expect(extract).not.toHaveBeenCalled();
}, 30_000);

it("a pause during the extraction discards the text and closes with 4003", async () => {
  let started!: () => void;
  const running = new Promise<void>((resolve) => { started = resolve; });
  let finish!: () => void;
  const t = await online(MEDIA_MESSAGES.filter((m) => m.id === "MD1"), () => new Promise((resolve) => { started(); finish = () => resolve({ status: "ok", chars: 6, truncated: false, text: "secret" }); }));
  const received: string[] = [];
  server.peers[0]!.socket.on("message", (data) => received.push(String(data)));
  let answered = false;
  void server.send("get_attachment", { ...t.args, format: "text" }).answer.then(() => { answered = true; });
  await running;
  setPaused(files, true);
  finish();
  await server.until(() => server.closes.includes(4003));
  expect(answered).toBe(false);
  expect(received.join("")).not.toContain("secret");
  expect(server.upgrades).toHaveLength(1);
}, 30_000);
