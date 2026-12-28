/** A fictional Beeper API on 127.0.0.1. It has no real account. It answers GET only, and it records every call. */
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { beeperChatUri } from "../../src/beeper/uri.js";

export const BEEPER_TOKEN = "fictional-beeper-token-0001";
export interface FakeChat {
  id: string; accountID: string; network: string; title: string; type: "single" | "group"; participants: { total: number; hasMore: boolean; items: Array<Record<string, unknown>> };
  lastActivity: string; draft: unknown; preview?: unknown; merge?: unknown; mergedIntoChatID?: string;
}
export interface Call { method: string; path: string; query: URLSearchParams; auth: string | undefined }

const people = (...names: string[]) => ({ total: names.length + 1, hasMore: false, items: [{ id: "@me", fullName: "Alex Example", isSelf: true }, ...names.map((n) => ({ id: `@${n.toLowerCase()}`, fullName: n, isSelf: false }))] });
export const fakeChat = (id: string, accountID: string, title: string, over: Partial<FakeChat> = {}): FakeChat =>
  ({ id, accountID, network: accountID[0]!.toUpperCase() + accountID.slice(1), title, type: "single", participants: people(title), lastActivity: "2026-12-20T09:00:00Z",
    draft: { text: "DRAFT-CANARY" }, preview: { text: "PREVIEW-CANARY" }, ...over });
export const fakeMessage = (id: string, chatID: string, accountID: string, text: string, over: object = {}) =>
  ({ id, chatID, accountID, senderID: "@sam", senderName: "Sam", timestamp: "2026-12-20T09:00:00Z", sortKey: id, text, type: "TEXT", isSender: false, ...over });

export class FakeBeeper {
  readonly calls: Call[] = [];
  /** Runs before an answer. A test changes the state here, between two calls of the bridge. */
  before: ((call: Call) => void | Promise<void>) | undefined;
  /** The HTTP status of each answer, when it is not 200. */
  fault: number | undefined;
  accounts: Array<Record<string, unknown>> = [
    { accountID: "telegram", network: "Telegram", status: "connected", user: { id: "@me", fullName: "Alex Example" } },
    { accountID: "whatsapp", network: "WhatsApp", status: "connected", user: { id: "@wa", phoneNumber: "+15550000" } },
    { accountID: "slack", network: "Slack", status: "connected", user: { id: "@me", fullName: "Alex Work" } },
  ];
  chats: FakeChat[] = [
    fakeChat("!sam:local", "telegram", "Sam"),
    fakeChat("!team:local", "telegram", "Team lunch", { type: "group", participants: people("Sam", "Kim") }),
    fakeChat("!kim:local", "whatsapp", "Kim"),
    fakeChat("!secret:local", "slack", "Secret project"),
    fakeChat("!merged:local", "telegram", "Merged Sam", { merge: { chatIDs: ["!sam2:local", "!kim2:local"] } }),
  ];
  messages = [
    fakeMessage("m1", "!sam:local", "telegram", "Lunch at noon?"), fakeMessage("m2", "!kim:local", "whatsapp", "Lunch on Friday"), fakeMessage("m3", "!secret:local", "slack", "Lunch is secret"),
    fakeMessage("m4", "!merged:local", "telegram", "Lunch in merge"), fakeMessage("m5", "!team:local", "telegram", "Lunch for all", { attachments: [{ id: "mxc://a", srcURL: "file:///ATTACHMENT-CANARY" }] }),
  ];
  url = "";
  private server = createServer((req, res) => { void this.answer(req).then(({ status, body }) => { res.writeHead(status, { "content-type": "application/json", connection: "close" }).end(JSON.stringify(body)); }); });

  async start(): Promise<this> {
    await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  async stop(): Promise<void> { this.server.closeAllConnections(); await new Promise((done) => this.server.close(done)); }
  chat(id: string): FakeChat { return this.chats.find((c) => c.id === id)!; }

  private async answer(req: IncomingMessage): Promise<{ status: number; body: unknown }> {
    const url = new URL(req.url!, "http://127.0.0.1");
    const call: Call = { method: req.method!, path: decodeURIComponent(url.pathname), query: url.searchParams, auth: req.headers.authorization };
    this.calls.push(call);
    await this.before?.(call);
    const error = (status: number) => ({ status, body: { message: `failed for ${BEEPER_TOKEN}` } });
    if (call.method !== "GET") return error(500);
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
    if (call.path === "/v1/messages/search") return { status: 200, body: { ...paged(this.messages), chats: Object.fromEntries(this.chats.map((c) => [c.id, c])) } };
    const [, id, messages] = /^\/v1\/chats\/([^/]+)(\/messages)?$/.exec(call.path) ?? [];
    const found = this.chats.find((c) => c.id === id);
    if (!found) return error(404);
    return { status: 200, body: messages ? paged(this.messages.filter((m) => m.chatID === id)) : found };
  }
}

export const SAM = beeperChatUri("telegram", "!sam:local");
export const TEAM = beeperChatUri("telegram", "!team:local");
export const KIM = beeperChatUri("whatsapp", "!kim:local");
export const SECRET = beeperChatUri("slack", "!secret:local");
export const MERGED = beeperChatUri("telegram", "!merged:local");
