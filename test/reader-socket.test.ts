import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_REQUEST_BYTES } from "../src/reader/protocol.js";
import { identityNote, parseCdhash } from "../src/reader/identity.js";
import { SourceUnavailableError } from "../src/messages/types.js";
import { RECHECK_MS, WhatsAppSource, socketTransport } from "../src/messages/whatsapp.js";
import { buildWhatsAppFixture, CHATS, FIXTURE_TEXTS } from "./fixtures/whatsapp.js";
import { startTestReader, TEST_READER_BINARY } from "./helpers/reader.js";

const folders: string[] = [];
afterEach(() => { for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true }); });
function temporaryFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), "wr-sock-"));
  folders.push(dir);
  return dir;
}
function rawLine(path: string, line: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    let buffer = "";
    socket.setTimeout(3000, () => { socket.destroy(); reject(new Error("No reader response.")); });
    socket.on("connect", () => socket.write(line + "\n"));
    socket.on("data", (chunk) => {
      buffer += String(chunk);
      if (buffer.includes("\n")) { socket.destroy(); resolve(JSON.parse(buffer.slice(0, buffer.indexOf("\n")))); }
    });
    socket.on("error", reject);
  });
}

describe("Rust reader protocol", () => {
  it("rejects operations, paths, SQL, unknown fields and invalid values", async () => {
    const { socketPath, source } = await startTestReader(buildWhatsAppFixture().path);
    for (const [op, args] of [
      ["sql", { sql: "SELECT 1" }],
      ["listChats", { path: "/tmp/other.sqlite" }],
      ["check", { sql: "SELECT 1" }],
      ["search", { terms: ["house"], limit: 51 }],
      ["search", { terms: ["house"], limit: 0 }],
      ["search", { terms: ["house"], limit: 1.5 }],
      ["search", { terms: ["house"], limit: 5, chats: ["/etc/passwd"] }],
      ["search", { terms: ["house"], limit: 5, since: "2026-02-30T00:00:00Z" }],
      ["search", { terms: [" ", "house"], limit: 5 }],
      ["read", { chat: "/etc/passwd", limit: 5 }],
      ["read", { chat: CHATS.marta, limit: 101 }],
      ["read", { chat: CHATS.marta, limit: 5, around: "bad uri" }],
      ["read", { chat: CHATS.marta, limit: 5, since: "2026-10-13T00:00:00Z", until: "2026-10-12T00:00:00Z" }],
      ["since", { time: "24h", includeArchived: true, perChat: 5 }],
      ["since", { time: "2026-10-12T00:00:00Z", includeArchived: 1, perChat: 5 }],
      ["since", { time: "2026-10-12T00:00:00Z", includeArchived: true, perChat: 201 }],
    ] as const) {
      expect(await rawLine(socketPath, JSON.stringify({ id: 17, op, args }))).toEqual({ id: 17, ok: false, error: "bad_request" });
    }
    for (const raw of ["null", "[]", '"not an object"', '{"op":"check","args":{}}', '{"id":1,"op":"check","args":{},"sql":"SELECT 1"}']) {
      expect(await rawLine(socketPath, raw)).toMatchObject({ ok: false, error: "bad_request" });
    }
    expect(await source.check()).toMatchObject({ ok: true });
  });

  it("enforces 20 normalized distinct terms and 500 characters", async () => {
    const { socketPath } = await startTestReader(buildWhatsAppFixture().path);
    const terms = Array.from({ length: 20 }, (_, i) => `t${i}`);
    const request = (terms: string[]) => rawLine(socketPath, JSON.stringify({ id: 9, op: "search", args: { terms, limit: 5 } }));
    expect(await request(terms)).toMatchObject({ ok: true });
    expect(await request([...terms, "T0", "t0"])).toMatchObject({ ok: true });
    expect(await request([...terms, "last"])).toEqual({ id: 9, ok: false, error: "bad_request" });
    expect(await request([...terms.slice(0, 19), "two words"])).toMatchObject({ ok: true });
    expect(await request([...terms.slice(0, 19), "Évora", "ÉVORA"])).toMatchObject({ ok: true });
    expect(await request(["x".repeat(500)])).toMatchObject({ ok: true });
    expect(await request(["x".repeat(500), "y"])).toEqual({ id: 9, ok: false, error: "bad_request" });
    expect(await request(["x".repeat(501)])).toEqual({ id: 9, ok: false, error: "bad_request" });
  });
});

describe("Rust reader socket", () => {
  it("has private permissions and does not log fixture content", async () => {
    const reader = await startTestReader(buildWhatsAppFixture().path);
    expect(statSync(reader.socketPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(reader.socketPath, "..")).mode & 0o777).toBe(0o700);
    expect(await reader.source.check()).toMatchObject({ ok: true, chats: 12, textMessages: 21 });
    await reader.source.search({ terms: ["house"], limit: 5 });
    for (const text of FIXTURE_TEXTS) expect(reader.stderr).not.toContain(text);
    expect(reader.stderr).toBe("warden-whatsapp-reader listening\n");
  });

  it("answers malformed and oversized lines and keeps serving", async () => {
    const { socketPath, source } = await startTestReader(buildWhatsAppFixture().path);
    expect(await rawLine(socketPath, "{not json")).toEqual({ id: 0, ok: false, error: "bad_request" });
    expect(await rawLine(socketPath, " ".repeat(MAX_REQUEST_BYTES + 1))).toEqual({ id: 0, ok: false, error: "bad_request" });
    expect(await source.check()).toMatchObject({ ok: true });
  });

  it("rejects long socket paths and preserves existing files", () => {
    const long = spawnSync(TEST_READER_BINARY, ["--db", "/fictional", "--socket", `/tmp/${"a".repeat(101)}`], { encoding: "utf8" });
    expect(long.status).toBe(1);
    expect(long.stderr).toContain("too long");
    const path = join(temporaryFolder(), "file");
    writeFileSync(path, "Preserve this fictional file.");
    expect(spawnSync(TEST_READER_BINARY, ["--db", "/fictional", "--socket", path]).status).toBe(1);
    expect(statSync(path).isFile()).toBe(true);
  });

  it("does not replace an active reader socket", async () => {
    const fixture = buildWhatsAppFixture();
    const { source, socketPath } = await startTestReader(fixture.path);
    expect(spawnSync(TEST_READER_BINARY, ["--db", fixture.path, "--socket", socketPath]).status).toBe(1);
    expect(await source.check()).toMatchObject({ ok: true });
  });

  it("fails closed on a missing reader", async () => {
    const source = new WhatsAppSource(socketTransport(join(temporaryFolder(), "none.sock"), 500));
    expect(await source.check()).toMatchObject({ ok: false, cause: "reader_unavailable" });
    await expect(source.listChats()).rejects.toBeInstanceOf(SourceUnavailableError);
  });
});

describe("source transport and availability", () => {
  it("keeps a good check and retries a bad check after 30 seconds", async () => {
    let now = 0;
    const transport = vi.fn().mockResolvedValue({ ok: false, cause: "missing", detail: "Missing fixture." });
    const source = new WhatsAppSource(transport, () => now);
    expect(await source.available()).toBe(false);
    expect(await source.available()).toBe(false);
    expect(transport).toHaveBeenCalledTimes(1);
    now = RECHECK_MS;
    transport.mockResolvedValue({ ok: true, chats: 1, textMessages: 1, lastMessageAt: null });
    expect(await source.available()).toBe(true);
    now += RECHECK_MS * 10;
    expect(await source.available()).toBe(true);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("rejects invalid, mismatched and stalled responses", async () => {
    for (const response of ["not json\n", "null\n", '{"id":999,"ok":true,"result":[]}\n', '{"id":1,"ok":"yes","result":[]}\n', ""]) {
      const path = join(temporaryFolder(), "r.sock");
      const sockets = new Set<import("node:net").Socket>();
      const server = createServer((socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        socket.once("data", () => { if (response) socket.write(response); });
      });
      await new Promise<void>((resolve) => server.listen(path, resolve));
      try { await expect(socketTransport(path, 30)("check", {})).rejects.toBeInstanceOf(SourceUnavailableError); }
      finally {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });
});

describe("reader identity", () => {
  it("reads CDHash and explains a changed signature", () => {
    expect(parseCdhash("Identifier=dev.warden.whatsapp-reader\nCDHash=e86b03107c65c4d8adc1d4cd0991224a9af6cc17\n")).toBe("e86b03107c65c4d8adc1d4cd0991224a9af6cc17");
    expect(parseCdhash("no signature")).toBeNull();
    expect(identityNote("b".repeat(40), "a".repeat(40), "/r").join(" ")).toContain("changed since the last good check");
    expect(identityNote(null, null, "/r").join(" ")).toContain("npm run build:reader");
    expect(identityNote("a".repeat(40), "a".repeat(40), "/r").join(" ")).toContain("Give Full Disk Access to /r");
  });
});
