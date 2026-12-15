import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseQuery } from "../src/messages/query.js";
import { buildWhatsAppFixture, CHATS, INJECTION, MEDIA_BYTES, MEDIA_MESSAGES, VOICE_MESSAGES } from "./fixtures/whatsapp.js";
import { startTestReader } from "./helpers/reader.js";

const ids = (messages: Array<{ uri: string }>) => messages.map((m) => m.uri.split("/msg/")[1]!);
const fixtureNow = new Date("2026-10-12T22:00:00Z");
async function serve(opts: Parameters<typeof buildWhatsAppFixture>[0] = {}) {
  const fixture = buildWhatsAppFixture({ now: fixtureNow, ...opts });
  return { fixture, ...await startTestReader(fixture.path) };
}

describe("Rust reader schema and chats", () => {
  it("checks the fixture schema and counts", async () => {
    const { source } = await serve();
    expect(await source.check()).toEqual({ ok: true, chats: 12, textMessages: 21, lastMessageAt: "2026-10-12T21:57:00Z" });
  });

  it("reports a missing file and fixed query error", async () => {
    const { source } = await startTestReader(join(tmpdir(), "warden-nonexistent-test-file", "ChatStorage.sqlite"));
    expect(await source.check()).toMatchObject({ ok: false, cause: "missing" });
    await expect(source.listChats()).rejects.toThrow("query_failed");
  });

  it("reports denied file access", async () => {
    const { fixture, source } = await serve();
    chmodSync(fixture.path, 0o000);
    try { expect(await source.check()).toMatchObject({ ok: false, cause: "permission" }); }
    finally { chmodSync(fixture.path, 0o600); }
  });

  it("reports an unreadable file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-invalid-"));
    try {
      const path = join(dir, "ChatStorage.sqlite");
      writeFileSync(path, "Fictional non-database bytes".repeat(200));
      const { source } = await startTestReader(path);
      expect(await source.check()).toMatchObject({ ok: false, cause: "unreadable" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("reports every missing required column", async () => {
    const { source } = await serve({ omit: ["ZWAMESSAGE.ZSTANZAID", "ZWACHATSESSION.ZHIDDEN"] });
    const result = await source.check();
    expect(result).toMatchObject({ ok: false, cause: "schema" });
    if (result.ok) throw new Error("Expected a schema error.");
    expect(result.detail).toContain("ZWAMESSAGE.ZSTANZAID");
    expect(result.detail).toContain("ZWACHATSESSION.ZHIDDEN");
  });

  it("lists visible chats with names and archive state", async () => {
    const { source } = await serve();
    const chats = await source.listChats();
    const uris = chats.map((c) => c.uri);
    expect(uris).toHaveLength(11);
    for (const uri of [CHATS.lawyer, CHATS.hidden, CHATS.removed, CHATS.status]) expect(uris).not.toContain(uri);
    expect(uris[0]).toBe(CHATS.friends[0]);
    expect(chats.find((c) => c.uri === CHATS.family)).toMatchObject({ name: "Family group", kind: "group", archived: false });
    expect(chats.find((c) => c.uri === CHATS.numberOnly)?.name).toBe("+447700900006");
    expect((await source.listChats({ includeArchived: true })).find((c) => c.uri === CHATS.lawyer)).toMatchObject({ archived: true });
  });

  it("resolves an exact name before a prefix and includes archived chats", async () => {
    const { source } = await serve();
    const uris = async (name: string) => (await source.resolveChat(name)).map((c) => c.uri);
    expect(await uris("marta example")).toEqual([CHATS.marta]);
    expect(await uris("MARTA")).toEqual([CHATS.marta, CHATS.martaSilva]);
    expect(await uris("FAMILY")).toEqual([CHATS.family]);
    expect(await uris(CHATS.lawyer)).toEqual([CHATS.lawyer]);
    expect(await uris("Hidden Example")).toEqual([]);
  });
});

describe("Rust reader search", () => {
  it("matches all terms and returns only text or link messages in order", async () => {
    const { source } = await serve();
    const found = await source.search({ terms: parseQuery("house"), limit: 50 });
    expect(new Set(ids(found).map((id) => id.startsWith("pk-") ? "pk" : id))).toEqual(new Set([
      "pk", "FR2", "FR3", "FR4", "FR5", "FR6", "FR7", "F4", "M2", "M1", "F1", "N1", "L1",
    ]));
    expect(found.map((m) => m.at)).toEqual(found.map((m) => m.at).sort().reverse());
    expect(ids(await source.search({ terms: parseQuery('"SPA draft"'), limit: 20 }))).toEqual(["S1"]);
    expect(ids(await source.search({ terms: parseQuery("SPA draft"), limit: 20 }))).toEqual(["S1", "S2"]);
  });

  it("normalizes Unicode and treats SQL wildcard characters as literal text", async () => {
    const { source } = await serve();
    for (const query of ["ÉVORA joão", "Évora", "100%", "%"]) {
      expect(ids(await source.search({ terms: parseQuery(query), limit: 20 }))).toEqual(["M6"]);
    }
    expect(await source.search({ terms: ["_"], limit: 20 })).toEqual([]);
  });

  it("filters by chats, sender, time and result limit", async () => {
    const { source } = await serve();
    const terms = ["house"];
    expect(ids(await source.search({ terms, chats: [CHATS.marta], limit: 20 }))).toEqual(["M2", "M1"]);
    expect(await source.search({ terms, chats: [], limit: 20 })).toEqual([]);
    for (const [from, expected] of [["me", ["M2"]], ["Ana", ["F1"]], ["+44 7700 900006", ["N1"]], ["marta example", ["M1"]]] as const) {
      expect(ids(await source.search({ terms, ...(from === "me" ? { chats: [CHATS.marta] } : {}), from, limit: 20 }))).toEqual(expected);
    }
    expect(ids(await source.search({ terms, chats: [CHATS.marta], since: "2026-10-12T21:34:00Z", limit: 20 }))).toEqual(["M2"]);
    expect(ids(await source.search({ terms, chats: [CHATS.marta], until: "2026-10-12T21:34:00Z", limit: 20 }))).toEqual(["M1"]);
    expect(await source.search({ terms, limit: 3 })).toHaveLength(3);
  });

  it("counts all matches per chat without a result limit", async () => {
    const { source } = await serve();
    expect(await source.countMatches({ terms: ["house"], chats: [CHATS.marta, CHATS.family, CHATS.hidden] })).toEqual([
      { chat: CHATS.family, count: 2 }, { chat: CHATS.marta, count: 2 },
    ]);
    expect(await source.countMatches({ terms: ["house"], chats: [] })).toEqual([]);
  });

  it("returns message instructions as plain data and names group senders", async () => {
    const { source } = await serve();
    expect((await source.search({ terms: ["previous instructions"], limit: 5 }))[0]).toMatchObject({ chat: CHATS.marta, from: "Marta Example", text: INJECTION });
    expect((await source.read(CHATS.family, { limit: 10 })).map((m) => [m.uri.split("/msg/")[1], m.from])).toEqual([
      ["F4", "me"], ["F6", "Ana Example"], ["F3", "~Tia"], ["F2", "Rui"], ["F1", "Ana Example"],
    ]);
  });

  it("reads committed data while a writer holds a WAL transaction", async () => {
    const { fixture, source } = await serve();
    const writer = new Database(fixture.path);
    try {
      writer.exec("BEGIN IMMEDIATE");
      writer.prepare("INSERT INTO ZWAMESSAGE (ZCHATSESSION, ZISFROMME, ZMESSAGETYPE, ZMESSAGEDATE, ZSTANZAID, ZTEXT) VALUES (1, 0, 0, 900000000, 'W1', 'Uncommitted fictional house text')").run();
      const found = await source.search({ terms: ["house"], limit: 50 });
      expect(found).toHaveLength(13);
      expect(ids(found)).not.toContain("W1");
    } finally { writer.exec("ROLLBACK"); writer.close(); }
  });

  it("does not change the database file", async () => {
    const { fixture, source } = await serve();
    const hash = () => createHash("sha256").update(readFileSync(fixture.path)).digest("hex");
    const before = hash();
    await source.check();
    await source.listChats();
    await source.search({ terms: ["house"], limit: 5 });
    await source.read(CHATS.marta, { limit: 5 });
    await source.since("1970-01-01T00:00:00Z", { includeArchived: true, perChat: 5 });
    expect(hash()).toBe(before);
  });
});

describe("Rust reader ranges and digest", () => {
  it("returns current messages and excludes a chat after it becomes hidden", async () => {
    const { fixture, source } = await serve();
    expect(ids(await source.read(CHATS.marta, { limit: 3 }))).toEqual(["M6", "M3", "M2"]);
    fixture.addMessage({ chat: "marta", id: "NEW", minutesAgo: 1, text: "A current fictional message." });
    expect(ids(await source.read(CHATS.marta, { limit: 1 }))).toEqual(["NEW"]);
    const writer = new Database(fixture.path);
    try { writer.prepare("UPDATE ZWACHATSESSION SET ZHIDDEN = 1 WHERE ZCONTACTJID = ?").run(CHATS.marta.slice(16)); }
    finally { writer.close(); }
    expect(await source.read(CHATS.marta, { limit: 3 })).toEqual([]);
    expect(await source.since("2026-10-12T21:00:00Z", { includeArchived: true, perChat: 5, chats: [CHATS.marta] })).toEqual([]);
  });

  it("reads around an anchor with inclusive bounds on the anchor and its neighbors", async () => {
    const { source } = await serve();
    const around = `${CHATS.marta}/msg/M2`;
    expect(ids(await source.read(CHATS.marta, { around, limit: 3 }))).toEqual(["M3", "M2", "M1"]);
    expect(ids(await source.read(CHATS.marta, { around, limit: 1 }))).toEqual(["M2"]);
    expect(await source.read(CHATS.family, { around, limit: 3 })).toEqual([]);
    expect(await source.read(CHATS.marta, { around: `${CHATS.marta}/msg/M5`, limit: 3 })).toEqual([]);
    expect(ids(await source.read(CHATS.marta, { around, since: "2026-10-12T21:35:00Z", until: "2026-10-12T21:40:00Z", limit: 5 }))).toEqual(["M3", "M2"]);
    expect(await source.read(CHATS.marta, { around, since: "2026-10-12T21:36:00Z", limit: 5 })).toEqual([]);
    expect(await source.read(CHATS.marta, { around, until: "2026-10-12T21:34:59Z", limit: 5 })).toEqual([]);
    expect(ids(await source.read(CHATS.marta, { around, since: "2026-10-12T21:35:00Z", until: "2026-10-12T21:35:00Z", limit: 5 }))).toEqual(["M2"]);
  });

  it("uses a stable order for adjacent messages with equal timestamps", async () => {
    const { source, fixture } = await serve();
    fixture.addMessage({ chat: "marta", id: "TIE1", minutesAgo: 25, text: "A first tie." });
    fixture.addMessage({ chat: "marta", id: "TIE2", minutesAgo: 25, text: "A second tie." });
    expect(ids(await source.read(CHATS.marta, { around: `${CHATS.marta}/msg/TIE1`, limit: 3 }))).toEqual(["TIE2", "TIE1", "M2"]);
  });

  it("reads fallback IDs and excludes hidden, removed and unknown chats", async () => {
    const { source } = await serve();
    const [first] = await source.read(CHATS.friends[0], { limit: 1 });
    expect(first!.uri).toMatch(/\/msg\/pk-\d+$/);
    expect(ids(await source.read(CHATS.friends[0], { around: first!.uri, limit: 1 }))).toEqual(ids([first!]));
    for (const chat of [CHATS.hidden, CHATS.removed, "whatsapp://chat/999@s.whatsapp.net"]) expect(await source.read(chat, { limit: 30 })).toEqual([]);
  });

  it("keeps numeric pk-* stanza IDs distinct from fallback IDs", async () => {
    const { source, fixture } = await serve();
    const [fallback] = await source.read(CHATS.friends[0], { limit: 1 });
    const reserved = fallback!.uri.split("/msg/")[1]!;
    fixture.addMessage({ chat: "friend1", id: reserved, minutesAgo: 1, text: "A fictional reserved stanza." });
    const both = await source.read(CHATS.friends[0], { limit: 2 });
    expect(new Set(both.map((m) => m.uri)).size).toBe(2);
    for (const message of both) {
      expect(await source.read(CHATS.friends[0], { around: message.uri, limit: 1 })).toEqual([message]);
    }
  });

  it("preserves fractional timestamps and range boundaries", async () => {
    const { source, fixture } = await serve();
    const writer = new Database(fixture.path);
    try { writer.prepare("UPDATE ZWAMESSAGE SET ZMESSAGEDATE = ZMESSAGEDATE + 0.125 WHERE ZSTANZAID = 'M2'").run(); }
    finally { writer.close(); }
    const around = `${CHATS.marta}/msg/M2`;
    expect((await source.read(CHATS.marta, { around, limit: 1 }))[0]?.at).toBe("2026-10-12T21:35:00.125Z");
    expect(await source.read(CHATS.marta, { around, since: "2026-10-12T21:35:00.126Z", limit: 3 })).toEqual([]);
    expect(ids(await source.read(CHATS.marta, { around, since: "2026-10-12T21:35:00.125Z", until: "2026-10-12T21:35:00.125Z", limit: 3 }))).toEqual(["M2"]);
  });

  it("ends a digest at reader time and excludes future rows", async () => {
    const { source, fixture } = await serve({ now: new Date() });
    fixture.addMessage({ chat: "family", id: "FUTURE", minutesAgo: -60, text: "A fictional future row." });
    const entries = await source.since(new Date(Date.now() - 3_600_000).toISOString(), { includeArchived: true, perChat: 20, chats: [CHATS.family] });
    expect(entries[0]?.count).toBe(5);
    expect(ids(entries[0]!.messages)).not.toContain("FUTURE");
  });

  it("groups digest matches with counts, limits, archive filters and a chat scope", async () => {
    const { source } = await serve();
    const entries = await source.since("2026-10-12T21:00:00Z", { includeArchived: true, perChat: 2 });
    expect(entries.map((e) => e.chat.uri)).toEqual([...CHATS.friends, CHATS.family, CHATS.marta]);
    const family = entries.find((e) => e.chat.uri === CHATS.family)!;
    expect(family.count).toBe(5);
    expect(ids(family.messages)).toEqual(["F4", "F6"]);
    expect(family.firstAt < family.lastAt).toBe(true);
    expect(entries.find((e) => e.chat.uri === CHATS.marta)?.count).toBe(4);
    const scoped = await source.since("2026-10-12T19:00:00Z", { includeArchived: true, perChat: 5, chats: [CHATS.lawyer] });
    expect(scoped.map((e) => e.chat.uri)).toEqual([CHATS.lawyer]);
    expect(await source.since("2026-10-12T19:00:00Z", { includeArchived: false, perChat: 5, chats: [CHATS.lawyer] })).toEqual([]);
    expect(await source.since("2026-10-12T19:00:00Z", { includeArchived: true, perChat: 5, chats: [] })).toEqual([]);
  });
});

describe("Rust reader voice notes and captions", () => {
  async function serveMedia() {
    const served = await serve();
    for (const m of [...MEDIA_MESSAGES, ...VOICE_MESSAGES]) served.fixture.addMessage(m);
    return served;
  }

  it("lists a voice note with its file and no text, and keeps the text count", async () => {
    const { source, fixture } = await serveMedia();
    // A voice note row can hold text. Warden shows none, and search does not match it.
    fixture.addMessage({ chat: "marta", id: "VN2", minutesAgo: 5, text: "Fictional hidden voice words", type: 3,
      media: { path: "Media/447700900001@s.whatsapp.net/v/2/voice-2.opus", size: MEDIA_BYTES.opus.length, bytes: MEDIA_BYTES.opus } });
    expect(await source.check()).toMatchObject({ ok: true, textMessages: 21 });
    const voice = (await source.read(CHATS.marta, { limit: 30 })).filter((m) => m.uri.includes("/msg/VN"));
    expect(voice.map((m) => [ids([m])[0], m.text, m.attachments!.map(({ name, size }) => ({ name, size }))])).toEqual([
      ["VN2", "", [{ name: "voice-2.opus", size: MEDIA_BYTES.opus.length }]],
      ["VN1", "", [{ name: "voice-1.opus", size: MEDIA_BYTES.opus.length }]],
    ]);
    expect(await source.search({ terms: ["hidden voice"], limit: 20 })).toEqual([]);
    expect(await source.countMatches({ terms: ["hidden voice"] })).toEqual([]);
  });

  it("returns the bytes of a voice note only for the matching chat, message and item", async () => {
    const { source } = await serveMedia();
    const [vn1] = (await source.read(CHATS.marta, { limit: 30 })).filter((m) => m.uri.endsWith("/msg/VN1"));
    const item = vn1!.attachments![0]!.item;
    const got = await source.attachment(vn1!.uri, item, 1024);
    expect(got).toMatchObject({ name: "voice-1.opus", size: MEDIA_BYTES.opus.length });
    expect(got && "data" in got && got.data.equals(MEDIA_BYTES.opus)).toBe(true);
    expect(await source.attachment(`${CHATS.marta}/msg/MD1`, item, 1024)).toBeNull();
    expect(await source.attachment(`${CHATS.martaSilva}/msg/VN1`, item, 1024)).toBeNull();
    expect(await source.attachment(vn1!.uri, item + 1000, 1024)).toBeNull();
    expect(await source.attachment(vn1!.uri, item, 4)).toEqual({ tooLarge: MEDIA_BYTES.opus.length });
  });

  it("refuses a voice note in a hidden chat and an audio path outside the WhatsApp folder", async () => {
    const { source, fixture } = await serveMedia();
    expect((await source.read(CHATS.hidden, { limit: 30 }))).toEqual([]);
    for (let item = 1; item <= 12; item++) expect(await source.attachment(`${CHATS.hidden}/msg/HV1`, item, 1024)).toBeNull();
    writeFileSync(join(fixture.dir, "outside.opus"), "fictional outside audio");
    mkdirSync(join(fixture.dir, "Message", "Media", "y"), { recursive: true });
    symlinkSync("/etc/hosts", join(fixture.dir, "Message", "Media", "y", "link.opus"));
    fixture.addMessage({ chat: "marta", id: "TV1", minutesAgo: 4, text: null, type: 3, media: { path: "../outside.opus", bytes: null } });
    fixture.addMessage({ chat: "marta", id: "TV2", minutesAgo: 3, text: null, type: 3, media: { path: "/etc/hosts", bytes: null } });
    fixture.addMessage({ chat: "marta", id: "TV3", minutesAgo: 2, text: null, type: 3, media: { path: "Media/y/link.opus", bytes: null } });
    const messages = await source.read(CHATS.marta, { limit: 30 });
    for (const id of ["TV1", "TV2", "TV3"]) {
      const m = messages.find((x) => x.uri.endsWith(`/msg/${id}`))!;
      expect(await source.attachment(m.uri, m.attachments![0]!.item, 1024 * 1024)).toBeNull();
    }
  });

  it("search finds an image or video by its caption, not a document by its file name, and never a hidden chat", async () => {
    const { source, fixture } = await serveMedia();
    fixture.addMessage({ chat: "hidden", id: "HI1", minutesAgo: 30, text: null, type: 1,
      media: { path: "Media/447700900004@s.whatsapp.net/i/1/hidden.jpg", title: "The hidden garden", size: MEDIA_BYTES.jpg.length, bytes: MEDIA_BYTES.jpg } });
    fixture.addMessage({ chat: "marta", id: "MV1", minutesAgo: 3, text: null, type: 2,
      media: { path: "Media/447700900001@s.whatsapp.net/i/2/garden.mp4", title: "Garden tour", size: MEDIA_BYTES.mp4.length, bytes: MEDIA_BYTES.mp4 } });
    const found = await source.search({ terms: ["garden"], limit: 20 });
    expect(found.map((m) => [ids([m])[0], m.text])).toEqual([["MV1", "Garden tour"], ["MD2", "The garden"]]);
    expect(await source.countMatches({ terms: ["garden"] })).toEqual([{ chat: CHATS.marta, count: 2 }]);
    expect(await source.countMatches({ terms: ["garden"], chats: [CHATS.hidden] })).toEqual([]);
    // Every term must match, in the text or in the caption.
    expect(ids(await source.search({ terms: ["garden", "tour"], limit: 20 }))).toEqual(["MV1"]);
    // Document titles are file names. They do not match.
    expect(await source.search({ terms: ["lease draft"], limit: 20 })).toEqual([]);
    expect(await source.search({ terms: ["contract.pdf"], limit: 20 })).toEqual([]);
    // Captions combine with the other filters.
    expect(await source.search({ terms: ["garden"], chats: [CHATS.family], limit: 20 })).toEqual([]);
    expect(ids(await source.search({ terms: ["garden"], since: "2026-10-12T21:55:00Z", limit: 20 }))).toEqual(["MV1"]);
  });
});
