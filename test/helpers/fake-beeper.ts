/** A fictional Beeper API on 127.0.0.1. It has no real account, and it sends nothing. */
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import type { App } from "../../src/app.js";
import { ChatApprover } from "../../src/approvals/chat.js";
import { beeperChatUri, BEEPER_REQUEST_ITEM } from "../../src/beeper/uri.js";
import { openDb } from "../../src/db.js";
import { FakeApprover, makeApp } from "../helpers.js";

export const TOKEN = "fictional-beeper-token-0001";
export interface FakeChat {
  id: string; accountID: string; network: string; title: string; type: "single" | "group"; participants: { total: number; hasMore: boolean; items: Array<Record<string, unknown>> };
  lastActivity: string; draft: unknown; preview?: unknown; merge?: unknown; mergedIntoChatID?: string; isReadOnly?: boolean; capabilities?: unknown;
}
export interface Call { method: string; path: string; query: URLSearchParams; body: unknown; auth: string | undefined }
/** What the server does with the next write: an HTTP status, or a connection that ends without an answer. */
type Fault = number | "drop";

export const people = (...names: string[]) => ({ total: names.length + 1, hasMore: false, items: [{ id: "@me", fullName: "Alex Example", isSelf: true }, ...names.map((n) => ({ id: `@${n.toLowerCase()}`, fullName: n, isSelf: false }))] });
export const fakeChat = (id: string, accountID: string, title: string, over: Partial<FakeChat> = {}): FakeChat =>
  ({ id, accountID, network: accountID === "telegram" ? "Telegram" : accountID === "signal" ? "Signal" : "Slack", title, type: "single", participants: people(title), lastActivity: "2026-10-15T09:00:00Z", draft: null, ...over });
export const message = (id: string, chatID: string, accountID: string, text: string) => ({ id, chatID, accountID, senderID: "@sam", senderName: "Sam", timestamp: "2026-10-15T09:00:00Z", sortKey: id, text, type: "TEXT", isSender: false });

export class FakeBeeper {
  readonly calls: Call[] = [];
  version: string | null = "4.2.900";
  appName = "Beeper Desktop";
  /** Beeper stores a draft as this text. Default: the same text. */
  storeDraft = (text: string) => text;
  patchFault: Fault | undefined;
  sendFault: Fault | undefined;
  /** The HTTP status for each search of chats. */
  searchFault: number | undefined;
  /** true: a search of messages finds only the messages with the words of the query. */
  findWords = false;
  /** The cursor of the next page of messages in one chat. */
  moreMessages: string | undefined;
  /** The answer to a message that Beeper took. */
  receipt: Record<string, unknown> = { pendingMessageID: "p1" };
  /** Runs before an answer. A test changes the state here, between two calls of Warden. */
  before: ((call: Call) => void | Promise<void>) | undefined;
  accounts: Array<Record<string, unknown>> = [
    { accountID: "telegram", network: "Telegram", status: "connected", user: { id: "@me", fullName: "Alex Example" } },
    { accountID: "signal", network: "Signal", status: "connected", user: { id: "@me", phoneNumber: "+15550000" } },
    { accountID: "slack", network: "Slack", status: "connected", user: { id: "@me", fullName: "Alex Work" } },
  ];
  chats: FakeChat[] = [
    fakeChat("!sam:local", "telegram", "Sam"),
    fakeChat("!team:local", "telegram", "Team lunch", { type: "group", participants: people("Sam", "Kim") }),
    fakeChat("!kim:local", "signal", "Kim"),
    fakeChat("!secret:local", "slack", "Secret project"),
    fakeChat("!merged:local", "telegram", "Merged Sam", { merge: { chatIDs: ["!sam2:local", "!kim2:local"] } }),
    fakeChat("!sam2:local", "telegram", "Sam in merge", { mergedIntoChatID: "!merged:local" }),
  ];
  messages = [message("m1", "!sam:local", "telegram", "Lunch at noon?"), message("m2", "!kim:local", "signal", "Lunch on Friday"), message("m3", "!secret:local", "slack", "Lunch is secret"),
    message("m4", "!merged:local", "telegram", "Lunch in merge")];
  /** The messages that Beeper took. */
  readonly sent: Array<{ chat: string; text: string }> = [];
  url = "";
  private server = createServer((req, res) => { void this.answer(req).then(({ status, body }) => { if (status === 0) { req.socket.destroy(); return; }
    res.writeHead(status, { "content-type": "application/json", connection: "close" }).end(JSON.stringify(body)); }); });

  async start(): Promise<this> {
    await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  async stop(): Promise<void> { this.server.closeAllConnections(); await new Promise((done) => this.server.close(done)); }
  chat(id: string): FakeChat { return this.chats.find((c) => c.id === id)!; }
  writes(): Call[] { return this.calls.filter((c) => c.method !== "GET"); }

  protected async answer(req: IncomingMessage): Promise<{ status: number; body: unknown }> {
    const url = new URL(req.url!, "http://127.0.0.1");
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const call: Call = { method: req.method!, path: decodeURIComponent(url.pathname), query: url.searchParams, body: raw ? JSON.parse(raw) : undefined, auth: req.headers.authorization };
    this.before?.(call);
    this.calls.push(call);
    const error = (status: number) => ({ status, body: { message: `failed for ${TOKEN}` } });
    if (call.path === "/v1/info") return { status: 200, body: { app: { name: this.appName, ...(this.version ? { version: this.version } : {}) }, platform: { os: "darwin" } } };
    if (call.auth !== `Bearer ${TOKEN}`) return error(401);
    const page = (items: unknown[]) => ({ items, hasMore: false, oldestCursor: null, newestCursor: null });
    /** One page, by the limit and the cursor of the call. The cursor names the last item of the page, also when Warden must hide that item. */
    const paged = (items: Array<{ id: string }>) => {
      const from = items.findIndex((i) => `at-${i.id}` === call.query.get("cursor")) + 1;
      const part = items.slice(from, from + Number(call.query.get("limit")));
      const more = from + part.length < items.length;
      return { items: part, hasMore: more, oldestCursor: more ? `at-${part.at(-1)!.id}` : null, newestCursor: null };
    };
    // Like a careless source: the account filter of the request is not applied, so only the filter of Warden protects the owner.
    if (call.path === "/v1/accounts") return { status: 200, body: this.accounts };
    if (call.path === "/v1/chats") return { status: 200, body: paged(this.chats) };
    if (call.path === "/v1/chats/search") {
      if (this.searchFault) return error(this.searchFault);
      const words = call.query.get("query")!.toLowerCase().split(/\s+/);
      return { status: 200, body: page(this.chats.filter((c) => words.every((word) => c.title.toLowerCase().includes(word)))) };
    }
    if (call.path === "/v1/messages/search") return { status: 200, body: { ...paged(this.findWords ? this.messages.filter((m) => m.text.toLowerCase().includes(call.query.get("query")!.toLowerCase())) : this.messages), chats: Object.fromEntries(this.chats.map((c) => [c.id, c])) } };
    const [, id, messages] = /^\/v1\/chats\/([^/]+)(\/messages)?$/.exec(call.path) ?? [];
    const found = this.chats.find((c) => c.id === id);
    if (!found) return error(404);
    if (call.method === "GET") return { status: 200, body: messages ? { ...page(this.messages.filter((m) => m.chatID === id)), ...(this.moreMessages ? { hasMore: true, oldestCursor: this.moreMessages } : {}) } : found };
    const fault = call.method === "PATCH" ? this.patchFault : this.sendFault;
    if (fault === "drop") return { status: 0, body: null };
    if (fault) return error(fault);
    const body = call.body as { draft?: { text: string }; text?: string };
    if (call.method === "PATCH") {
      if (found.draft) return error(409);
      found.draft = { text: this.storeDraft(body.draft!.text) };
      return { status: 200, body: found };
    }
    this.sent.push({ chat: found.id, text: body.text! });
    return { status: 200, body: { chatID: found.id, ...this.receipt } };
  }
}

export const SAM = beeperChatUri("telegram", "!sam:local");
export const TEAM = beeperChatUri("telegram", "!team:local");
export const KIM = beeperChatUri("signal", "!kim:local");
export const SECRET = beeperChatUri("slack", "!secret:local");
export const MERGED = beeperChatUri("telegram", "!merged:local");
export const IN_MERGE = beeperChatUri("telegram", "!sam2:local");
export const P = { purpose: "Plan lunch with Sam" };

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
export function onCleanup(clean: () => Promise<void> | void): void { cleanups.push(clean); }
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "warden-beeper-test-"));
  onCleanup(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** An app with a connected fake Beeper. Telegram and Signal are chosen, Slack is not. `file`: the database is a file, so another connection can open it. */
export async function setup(o: { select?: string[] | null; connect?: boolean; chat?: boolean; owner?: boolean; file?: boolean } = {}) {
  const beeper = await new FakeBeeper().start();
  onCleanup(() => beeper.stop());
  const clock = { now: new Date("2026-10-15T12:00:00Z") };
  const home = tempDir();
  const app: App = makeApp({}, () => clock.now, { beeperHome: home }, "", o.file ? openDb(join(tempDir(), "warden.db")) : undefined);
  onCleanup(() => app.close());
  if (o.connect !== false) await app.beeper!.admin.connect({ url: beeper.url, token: TOKEN });
  if (o.connect !== false && o.select !== null) await app.beeper!.admin.select(o.select ?? ["telegram", "signal"]);
  beeper.calls.length = 0;
  const agent = app.agents.add("claude-code", { approvalMode: o.owner ? "owner" : "client", chatApproval: o.chat }).agent;
  const ctx = (approver: FakeApprover | ChatApprover = new FakeApprover("elicitation")) => ({ agent: app.agents.get(agent.id)!, approver });
  const answer = (value: "allow_once" | "deny") => new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [BEEPER_REQUEST_ITEM]: value } }));
  const flow = app.beeper!.flow;
  return {
    app, beeper, flow, clock, home, ctx, allow: () => answer("allow_once"), deny: () => answer("deny"),
    audits: () => app.audit.tail(200).map((t) => t.entry),
    /** Everything that the database holds, as text. */
    stored: () => JSON.stringify([app.db.prepare("SELECT * FROM pending_requests").all(), app.db.prepare("SELECT * FROM audit").all(), app.db.prepare("SELECT * FROM write_executions").all()]),
    pass: (minutes: number) => { clock.now = new Date(clock.now.getTime() + minutes * 60_000); },
    rule: (resource: string, decision: "allow" | "ask" | "deny", operation: "*" | "search" | "read" | "create" = "*") => app.rules.setOwnerRule("claude-code", resource, decision, operation),
    /** Asks, the owner answers in Warden, and the agent calls check_request. */
    async approved(ask: Promise<{ pending: { request_id: string } | null }>) {
      const id = (await ask).pending!.request_id;
      app.owner.decide(id, "allow_once");
      return { id, response: (await app.warden.checkRequest(ctx(), id)) as unknown as Awaited<ReturnType<typeof flow.sendMessage>> };
    },
  };
}

/* ---------- The fake Beeper of the Local Bridge ---------- */

export const BEEPER_TOKEN = TOKEN;
/** The Kim of the bridge tests has WhatsApp in Beeper, so the tests can show that the limits of WhatsApp do not count there. */
export const BRIDGE_KIM = beeperChatUri("whatsapp", "!kim:local");
/** A chat with a draft and a preview, which must never leave the Mac. */
export const bridgeChat = (id: string, accountID: string, title: string, over: Partial<FakeChat> = {}): FakeChat =>
  fakeChat(id, accountID, title, { network: accountID[0]!.toUpperCase() + accountID.slice(1), lastActivity: "2026-12-20T09:00:00Z", draft: { text: "DRAFT-CANARY" }, preview: { text: "PREVIEW-CANARY" }, ...over });
export const fakeMessage = (id: string, chatID: string, accountID: string, text: string, over: object = {}) =>
  ({ ...message(id, chatID, accountID, text), timestamp: "2026-12-20T09:00:00Z", ...over });

/** It records every call. It takes a draft and a message, as FakeBeeper does. */
export class FakeBridgeBeeper extends FakeBeeper {
  /** The HTTP status of each answer, when it is not 200. */
  fault: number | undefined;
  /** What a search of chats finds. Default: the chats of every account with the words in the name. */
  foundChats: (() => FakeChat[]) | undefined;
  /** true: a search of chats says that it has more results. */
  moreChats = false;
  override accounts: Array<Record<string, unknown>> = [
    { accountID: "telegram", network: "Telegram", status: "connected", user: { id: "@me", fullName: "Alex Example" } },
    { accountID: "whatsapp", network: "WhatsApp", status: "connected", user: { id: "@wa", phoneNumber: "+15550000" } },
    { accountID: "slack", network: "Slack", status: "connected", user: { id: "@me", fullName: "Alex Work" } },
  ];
  override chats: FakeChat[] = [
    bridgeChat("!sam:local", "telegram", "Sam"),
    bridgeChat("!team:local", "telegram", "Team lunch", { type: "group", participants: people("Sam", "Kim") }),
    bridgeChat("!kim:local", "whatsapp", "Kim"),
    bridgeChat("!secret:local", "slack", "Secret project"),
    bridgeChat("!merged:local", "telegram", "Merged Sam", { merge: { chatIDs: ["!sam2:local", "!kim2:local"] } }),
  ];
  override messages = [
    fakeMessage("m1", "!sam:local", "telegram", "Lunch at noon?"), fakeMessage("m2", "!kim:local", "whatsapp", "Lunch on Friday"), fakeMessage("m3", "!secret:local", "slack", "Lunch is secret"),
    fakeMessage("m4", "!merged:local", "telegram", "Lunch in merge"), fakeMessage("m5", "!team:local", "telegram", "Lunch for all", { attachments: [{ id: "mxc://a", srcURL: "file:///ATTACHMENT-CANARY" }] }),
  ];

  protected override async answer(req: IncomingMessage): Promise<{ status: number; body: unknown }> {
    const url = new URL(req.url!, "http://127.0.0.1");
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    const call: Call = { method: req.method!, path: decodeURIComponent(url.pathname), query: url.searchParams, body: raw ? JSON.parse(raw) : undefined, auth: req.headers.authorization };
    this.calls.push(call);
    await this.before?.(call);
    const error = (status: number) => ({ status, body: { message: `failed for ${BEEPER_TOKEN}` } });
    if (call.auth !== `Bearer ${BEEPER_TOKEN}`) return error(401);
    if (this.fault) return error(this.fault);
    /** One page, by the limit and the cursor of the call. The cursor names the last item of the page, also when the bridge must hide that item. */
    const paged = (items: Array<{ id: string }>) => {
      const from = items.findIndex((i) => `at-${i.id}` === call.query.get("cursor")) + 1;
      const part = items.slice(from, from + Number(call.query.get("limit") ?? 20));
      const more = from + part.length < items.length;
      return { items: part, hasMore: more, oldestCursor: more ? `at-${part.at(-1)!.id}` : null, newestCursor: null };
    };
    // Like a careless source: the account filter and the chat filter are not applied, so only the filter of the bridge protects the owner.
    if (call.path === "/v1/accounts") return { status: 200, body: this.accounts };
    if (call.path === "/v1/chats") return { status: 200, body: paged(this.chats) };
    if (call.path === "/v1/chats/search") {
      if (this.searchFault) return error(this.searchFault);
      const words = call.query.get("query")!.toLowerCase().split(/\s+/);
      const items = this.foundChats?.() ?? this.chats.filter((c) => words.every((word) => c.title.toLowerCase().includes(word)));
      return { status: 200, body: { items, hasMore: this.moreChats, oldestCursor: null, newestCursor: null } };
    }
    if (call.path === "/v1/messages/search") return { status: 200, body: { ...paged(this.messages), chats: Object.fromEntries(this.chats.map((c) => [c.id, c])) } };
    const [, id, messages] = /^\/v1\/chats\/([^/]+)(\/messages)?$/.exec(call.path) ?? [];
    const found = this.chats.find((c) => c.id === id);
    if (!found) return error(404);
    if (call.method !== "GET") {
      const fault = call.method === "PATCH" ? this.patchFault : this.sendFault;
      // Like the real failure: the write happened, and only its answer is lost.
      if (fault === "drop") { if (call.method === "POST") this.sent.push({ chat: found.id, text: (call.body as { text: string }).text }); return { status: 0, body: null }; }
      if (fault) return error(fault);
      if (call.method === "PATCH" && !messages) { found.draft = { text: this.storeDraft((call.body as { draft: { text: string } }).draft.text) }; return { status: 200, body: found }; }
      if (call.method !== "POST" || !messages) return error(405);
      this.sent.push({ chat: found.id, text: (call.body as { text: string }).text });
      return { status: 200, body: { chatID: found.id, ...this.receipt } };
    }
    return { status: 200, body: messages ? paged(this.messages.filter((m) => m.chatID === id)) : found };
  }
}
