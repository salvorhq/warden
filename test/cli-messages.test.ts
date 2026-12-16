import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { oldShapeRequest } from "./helpers.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initHome, runCli } from "../src/cli.js";
import { openDb } from "../src/db.js";
import { MESSAGE_QUERY_ITEM } from "../src/messages/types.js";
import { PendingStore } from "../src/pending.js";
import { RuleStore } from "../src/rules.js";
import { buildWhatsAppFixture, CHATS, FIXTURE_TEXTS, type WhatsAppFixture } from "./fixtures/whatsapp.js";
import { startTestReader } from "./helpers/reader.js";

let home: string;
let out: string[];
let err: string[];
let fixture: WhatsAppFixture;
const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s) };
const cli = (...argv: string[]) => runCli(argv, io);

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "warden-cli-wa-"));
  process.env.WARDEN_HOME = home;
  out = [];
  err = [];
  fixture = buildWhatsAppFixture();
  initHome({ name: "Alex", noTailscale: true }, io);
  // The CLI asks the reader over its socket, as in production.
  const reader = await startTestReader(fixture.path);
  appendFileSync(join(home, "config.yaml"), `whatsapp:\n  socket_path: ${JSON.stringify(reader.socketPath)}\n`);
  out = [];
});
afterEach(() => {
  delete process.env.WARDEN_HOME;
  rmSync(home, { recursive: true, force: true });
});

const printed = () => [...out, ...err].join("\n");

describe("warden whatsapp check", () => {
  it("prints counts and never message text", async () => {
    expect(await cli("whatsapp", "check")).toBe(0);
    expect(printed()).toContain("ok: the WhatsApp schema matches.");
    expect(printed()).toContain("chats: 12");
    expect(printed()).toContain("text messages: 21");
    for (const text of FIXTURE_TEXTS) expect(printed()).not.toContain(text);
  });

  it("names the cause when the file is missing", async () => {
    rmSync(fixture.path);
    expect(await cli("whatsapp", "check")).toBe(1);
    expect(err.join("\n")).toMatch(/not available \(missing\)/);
    expect(err.join("\n")).toContain("warden-whatsapp-reader");
    expect(err.join("\n")).not.toContain("Node.js binary");
  });

  it("names a reader that does not run", async () => {
    const config = join(home, "config.yaml");
    writeFileSync(config, readFileSync(config, "utf8").replace(/socket_path: .*/, `socket_path: "${join(home, "none.sock")}"`));
    expect(await cli("whatsapp", "check")).toBe(1);
    expect(err.join("\n")).toMatch(/not available \(reader_unavailable\)/);
  });
});

describe("warden chat and label commands", () => {
  it("lists chats without text, and filters by label, archive and recency", async () => {
    expect(await cli("chat", "list")).toBe(0);
    expect(out.some((line) => line.startsWith(`${CHATS.marta}\tMarta Example\tperson\t-\t`))).toBe(true);
    expect(out.join("\n")).not.toContain(CHATS.lawyer);
    for (const text of FIXTURE_TEXTS) expect(out.join("\n")).not.toContain(text);
    out = [];
    expect(await cli("chat", "list", "--archived")).toBe(0);
    expect(out.find((line) => line.startsWith(CHATS.lawyer))).toMatch(/\tarchived$/);
    out = [];
    expect(await cli("chat", "list", "--recent")).toBe(0);
    expect(out).toHaveLength(11);
  });

  it("labels a chat by name or URI, rejects an ambiguous name, and lists labels", async () => {
    expect(await cli("chat", "label", "Family group", "family")).toBe(0);
    expect(await cli("chat", "label", CHATS.lawyer, "legal")).toBe(0);
    expect(await cli("chat", "label", "Marta", "family")).toBe(1);
    expect(err.join("\n")).toContain("Several chats match");
    expect(err.join("\n")).toContain(CHATS.martaSilva);
    expect(await cli("chat", "label", "Family group", "Bad Name")).toBe(1);
    out = [];
    expect(await cli("label", "list")).toBe(0);
    expect(out).toEqual(["family\t1 chats", "legal\t1 chats"]);
    out = [];
    expect(await cli("chat", "list", "--label", "legal")).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("legal");
    expect(await cli("chat", "unlabel", CHATS.lawyer, "legal")).toBe(0);
    expect(await cli("chat", "unlabel", CHATS.lawyer, "legal")).toBe(1);
  });

  it("fails clearly when the source is not available", async () => {
    rmSync(fixture.path);
    expect(await cli("chat", "list")).toBe(1);
    expect(err.join("\n")).toContain("warden whatsapp check");
  });
});

describe("warden approval show, allow and deny for messages", () => {
  it("redacts legacy descriptions, counts and stored selectors", async () => {
    await cli("agent", "add", "grok-bot", "--owner-approval", "--save-token");
    const db = openDb(join(home, "warden.db"));
    const id = oldShapeRequest(db, new PendingStore(db), {
      agent: "grok-bot", approvalMode: "owner", question: `search "house" in ${CHATS.family}`, purpose: "A fictional search", taskId: null,
      operation: { op: "search", query: "house", chat: CHATS.family, from: "Ana Example", since: null, until: null, limit: 20 },
      items: CHATS.friends.map((chat, i) => ({ uri: chat, description: `Friend ${i + 1} (1 message)`, reason: "rule: ask (default)", count: 1 })),
    }, 24).id;
    db.close();
    for (const command of [["show", id], ["list"]]) {
      out = [];
      expect(await cli("approval", ...command)).toBe(0);
      expect(printed()).toContain("WhatsApp query");
      expect(printed()).not.toMatch(/Ana Example|whatsapp:\/\/chat|Friend|1 message|7 pending/);
    }
  });

  it("shows caller inputs and rejects always-allow and points to the web app", async () => {
    await cli("agent", "add", "grok-bot", "--owner-approval", "--save-token");
    const db = openDb(join(home, "warden.db"));
    const pending = new PendingStore(db);
    const id = oldShapeRequest(db, pending, {
      agent: "grok-bot", approvalMode: "owner", question: 'search "house" from Ana Example', purpose: "A fictional search", taskId: null,
      operation: { version: 2, op: "search",
        query: { op: "search", query: "house", chat: null, from: "Ana Example", since: null, until: null, limit: 20 },
        publicArgs: { query: "house", from: "Ana Example", limit: 20 }, scope: [...CHATS.friends], output: "messages",
      },
      items: [{ uri: MESSAGE_QUERY_ITEM, description: "WhatsApp query", reason: "query approval" }],
    }, 24).id;
    out = [];
    expect(await cli("approval", "show", id)).toBe(0);
    expect(printed()).toContain("Ana Example");
    expect(printed()).not.toMatch(/whatsapp:\/\/chat|"scope"|"output"/);
    expect(await cli("approval", "always-allow", id)).toBe(1);
    expect(err.join("\n")).toContain("web app");
    expect(pending.get(id)!.items[0]!.state).toBe("pending");
    expect(db.prepare("SELECT * FROM rules WHERE source = 'grant'").all()).toEqual([]);
    expect(await cli("approval", "allow", id)).toBe(0);
    expect(pending.get(id)!.items[0]!.state).toBe("approved_once");
    db.close();
  });
});

describe("warden rule list for messages", () => {
  it("lists rules; only the web app changes them", async () => {
    const db = openDb(join(home, "warden.db"));
    const rules = new RuleStore(db);
    rules.setOwnerRule("grok-bot", CHATS.marta, "allow", "digest");
    rules.setOwnerRule("*", "label:legal", "deny");
    db.close();
    expect(await cli("rule", "set", "*", "label:legal", "allow")).toBe(1);
    expect(err.join("\n")).toContain("web app");
    expect(await cli("rule", "remove", "1")).toBe(1);
    out = [];
    expect(await cli("rule", "list")).toBe(0);
    expect(out.find((line) => line.includes("label:legal"))).toMatch(/\towner\t\*\tlabel:legal\t\*\tdeny\t/);
    expect(out.find((line) => line.includes(CHATS.marta))).toContain("\tdigest\tallow");
  });
});
