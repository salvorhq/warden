import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentStore } from "../src/agents.js";
import { AttachmentService, AttachmentStore, type AttachmentBackend } from "../src/attachments.js";
import { SqliteAuditLog } from "../src/audit.js";
import { TokenStore } from "../src/google/tokens.js";
import { fileStamp } from "../src/mcp/tool-set.js";
import { SourceUnavailableError } from "../src/messages/types.js";
import { unavailableMessageSource } from "../src/messages/unavailable.js";
import { FakeApprover, tempDb } from "./helpers.js";
import { hostedApp } from "./helpers/hosted-app.js";
import { FakeBridge } from "./helpers/whatsapp-bridge.js";

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "warden-seams-")); dirs.push(dir); return dir; };
afterEach(() => { vi.unstubAllGlobals(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("AttachmentService without an extractor or a transcriber (hosted plan S2)", () => {
  function setup() {
    const db = tempDb();
    const now = () => new Date("2026-10-14T00:00:00Z");
    const audit = new SqliteAuditLog(db);
    const store = new AttachmentStore(db, now, 15);
    const agents = new AgentStore(db);
    agents.add("claude-code");
    const checks: string[] = [];
    // A fictional backend: it counts each rule check, and the file is fictional bytes.
    const backend: AttachmentBackend = {
      permitted: (_agent, row) => { checks.push(row.type); return true; },
      fetch: async (row) => ({ name: "fictional.bin", type: row.type, size: 12, data: Buffer.from("fictional 12") }),
    };
    // No extract and no transcriber: the defaults answer "unavailable".
    const service = new AttachmentService({ store, audit, maxBytes: 1_000_000, now, transaction: (run) => db.transaction(run).immediate(),
      backends: { email: backend, whatsapp: undefined } });
    const mint = (type: string) => store.mint({ agent: "claude-code", requestId: "req_1", source: "email", operation: "read", via: "approval", type, size: 12, locator: {} });
    const ctx = { agent: agents.get("claude-code")!, approver: new FakeApprover("elicitation") };
    return { service, audit, checks, mint, ctx };
  }

  it.each([["a document", "application/pdf"], ["an audio file", "audio/ogg"]])("answers unavailable for %s after the checks, and writes the audit entry", async (_name, type) => {
    const s = setup();
    const got = await s.service.get(s.ctx, s.mint(type), { format: "text" });
    expect(got).toMatchObject({ status: "ok", attachment: { type, size: 12 }, text: { status: "unavailable", chars: 0, truncated: false } });
    if (got.status !== "ok") throw new Error("Expected a file.");
    expect(got.text!.text).toBeUndefined();
    // The rule check ran before the fetch, after the fetch and again after the text step.
    expect(s.checks).toEqual([type, type, type]);
    const [last] = s.audit.tail(1);
    expect(last!.entry).toMatchObject({ tool: "get_attachment", status: "ok", note: "returned", source: "email",
      args: { type, format: "text", text_status: "unavailable", text_chars: 0 } });
    expect(JSON.stringify(last!.entry)).not.toContain("fictional 12");
  });
});

describe("unavailableMessageSource", () => {
  it("is never available, and every read throws SourceUnavailableError", async () => {
    const source = unavailableMessageSource();
    expect(source.name).toBe("whatsapp");
    expect(await source.available()).toBe(false);
    const reads: Array<[string, () => Promise<unknown>]> = [
      ["listChats", () => source.listChats()],
      ["resolveChat", () => source.resolveChat("Fictional chat")],
      ["search", () => source.search({ query: "x" } as never)],
      ["countMatches", () => source.countMatches({ query: "x" } as never)],
      ["read", () => source.read("wa:fictional", {} as never)],
      ["since", () => source.since("2026-10-14T00:00:00Z", { includeArchived: false, perChat: 1 })],
    ];
    for (const [name, read] of reads) await expect(read(), name).rejects.toBeInstanceOf(SourceUnavailableError);
    expect(source.attachment).toBeUndefined();
  });
});

describe("TokenStore.stamp()", () => {
  const store = (dir: string) => new TokenStore(dir, () => { throw new Error("No client in this test."); });

  it("equals the old stamp of the same files: the sorted .json files of the folder, through fileStamp", () => {
    const dir = temp();
    writeFileSync(join(dir, "work.json"), JSON.stringify({ fictional: "a" }));
    writeFileSync(join(dir, "home.json"), JSON.stringify({ fictional: "b" }));
    writeFileSync(join(dir, "notes.txt"), "not a token file");
    const tokens = store(dir);
    expect(tokens.stamp()).toBe(fileStamp(dir, ["home.json", "work.json"]));
    expect(tokens.stamp()).toBe(tokens.stamp());
    // The stamp holds names, sizes, times and hashes. It never holds the file text.
    expect(tokens.stamp()).not.toContain("fictional");
  });

  it("changes when a token file changes, appears or goes", () => {
    const dir = temp();
    const tokens = store(dir);
    const empty = tokens.stamp();
    writeFileSync(join(dir, "work.json"), JSON.stringify({ fictional: "a" }));
    const one = tokens.stamp();
    expect(one).not.toBe(empty);
    writeFileSync(join(dir, "work.json"), JSON.stringify({ fictional: "changed" }));
    const changed = tokens.stamp();
    expect(changed).not.toBe(one);
    expect(changed).toBe(fileStamp(dir, ["work.json"]));
    rmSync(join(dir, "work.json"));
    expect(tokens.stamp()).toBe(empty);
  });

  it("is the empty stamp when the folder does not exist", () => {
    expect(store(join(temp(), "missing")).stamp()).toBe("");
  });
});

describe("the local bridge and the hosted entry", () => {
  type Guard = { checkGraph(entries: string[], options: { root: string; checkFetch: boolean }): { files: string[] } };

  it("the hosted entry reaches the bridge contract, and no part of the local bridge or its WebSocket package", async () => {
    const guard = await import(new URL("../scripts/check-hosted-imports.mjs", import.meta.url).href) as Guard;
    const { files } = guard.checkGraph(["src/hosted-entry.ts"], { root: new URL("..", import.meta.url).pathname, checkFetch: false });
    expect(files).toEqual(expect.arrayContaining(["src/bridge/protocol.ts", "src/bridge/validate.ts", "src/bridge/whatsapp-contract.ts"]));
    expect(files.filter((f) => /^src\/(?:bridge\/local\/|cli\/|messages\/whatsapp)|node_modules\/(?:@types\/)?ws\//.test(f))).toEqual([]);
  });

  it("WhatsApp follows the pair, and the other sources do not change", () => {
    const bridge = new FakeBridge();
    const without = hostedApp().app.enabledSources();
    const { app } = hostedApp({ whatsappBridge: bridge });
    expect(app.enabledSources().filter((id) => id !== "whatsapp")).toEqual(without);
    expect(app.enabledSources()).toContain("whatsapp");
    bridge.isPaired = false;
    expect(app.enabledSources()).toEqual(without);
  });
});
