/**
 * The read-only client for the local REST API of Beeper Desktop and Beeper Server. It calls only this Mac, and it makes only GET
 * requests: this file has no way to write. An error holds a fixed text, never the token, a URL, a chat ID or an answer of Beeper.
 */
import { Agent, request, type IncomingMessage } from "node:http";
import { isBeeperId } from "../../beeper/uri.js";

export const DEFAULT_BEEPER_URL = "http://127.0.0.1:23373";
const TIMEOUT_MS = 15_000;
const MAX_BYTES = 8 * 1024 * 1024;

/** The origin of a loopback address, always with its port. Every other address, a path, a user name and https are refused. */
export function loopbackOrigin(value: string): string {
  // The URL parser turns 127.1 and 0x7f000001 into 127.0.0.1, so the raw text must already have one of the three forms.
  const match = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?\/?$/i.exec(value);
  const port = Number(match?.[2] ?? 23373);
  if (!match || port < 1 || port > 65_535) throw new Error("Warden connects to Beeper only on this Mac. Use 127.0.0.1, localhost or [::1], such as http://127.0.0.1:23373.");
  // A name can point to another machine, so Warden calls the address itself.
  return `http://${match[1]!.toLowerCase() === "localhost" ? "127.0.0.1" : match[1]}:${port}`;
}

export type BeeperFailure = "offline" | "unauthorized" | "not_found" | "failed" | "invalid";
export class BeeperError extends Error {
  constructor(readonly kind: BeeperFailure) { super(`Beeper: ${kind}`); this.name = "BeeperError"; }
}

/** `user`: the stable ID of the person. null: Beeper gave no ID. */
export interface BeeperAccount { id: string; network: string; name: string | null; user: string | null }
/** `merged`: the chat joins chats of several accounts. */
export interface BeeperChat { id: string; account: string; network: string | null; title: string; group: boolean; lastActivity: string | null; merged: boolean; participants: string[]; total: number }
/** `shown`: neither deleted nor hidden. */
export interface BeeperText { id: string; account: string; chat: string; sender: string; mine: boolean; at: string | null; text: string | null; type: string | null; attachments: number; shown: boolean }
export interface Page<T> { items: T[]; next: string | null }

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => typeof v === "string" && v !== "" ? v : null;
const invalid = () => new BeeperError("invalid");
const object = (v: unknown): Json => { if (!isObject(v)) throw invalid(); return v; };
const list = (v: unknown): unknown[] => { if (!Array.isArray(v)) throw invalid(); return v; };
const id = (v: unknown): string => { if (!isBeeperId(v)) throw invalid(); return v; };
const personName = (p: Json): string | null => str(p.fullName) ?? str(p.username) ?? str(p.phoneNumber) ?? str(p.email) ?? str(p.id);
const older = (v: Json): string | null => v.hasMore === true ? str(v.oldestCursor) : null;

// Each function takes only the named fields. The draft, the preview and the files of an answer stay here.
function chatOf(value: unknown): BeeperChat {
  const c = object(value);
  const people = object(c.participants);
  const items = list(people.items).map(object);
  return { id: id(c.id), account: id(c.accountID), network: str(c.network), title: str(c.title) ?? "", group: c.type === "group", lastActivity: str(c.lastActivity), merged: c.merge !== undefined && c.merge !== null,
    participants: items.filter((p) => p.isSelf !== true).map((p) => personName(p) ?? "Unknown"), total: Number.isSafeInteger(people.total) && Number(people.total) >= 0 ? Number(people.total) : items.length };
}
function textOf(value: unknown): BeeperText {
  const m = object(value);
  const key = str(m.id);
  if (key === null) throw invalid();
  return { id: key, account: id(m.accountID), chat: id(m.chatID), sender: str(m.senderName) ?? str(m.senderID) ?? "Unknown", mine: m.isSender === true, at: str(m.timestamp), text: str(m.text), type: str(m.type),
    attachments: Array.isArray(m.attachments) ? m.attachments.length : 0, shown: m.isDeleted !== true && m.isHidden !== true };
}

export interface MessageSearch { accounts: readonly string[]; chat?: string; query: string; after?: string; before?: string; limit: number; cursor: string | null }

export class BeeperClient {
  private readonly address: { host: string; port: string };
  /** `stop`: ends each call, for example at the deadline of the request. */
  constructor(connection: { url: string; token: string }, private readonly stop?: AbortSignal) {
    const [, host, port] = /^http:\/\/\[?(.+?)\]?:(\d+)$/.exec(loopbackOrigin(connection.url))!;
    this.address = { host: host!, port: port! };
    this.headers = { authorization: `Bearer ${connection.token}`, accept: "application/json" };
  }
  private readonly headers: Record<string, string>;
  /** Its own agent: the global one and fetch can use the proxy of the environment, and a proxy would get the token. */
  private readonly agent = new Agent();

  private async get(path: string, query: Array<[string, string]> = []): Promise<unknown> {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const options = { ...this.address, method: "GET", agent: this.agent, signal: this.stop ? AbortSignal.any([this.stop, timeout]) : timeout };
    const parts: Buffer[] = [];
    let bytes = 0;
    try {
      const res = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = request(options, resolve).on("error", reject);
        // Node gives the options to the socket, and NODE_DEBUG prints them. So the token and the path come after them.
        req.path = `${path}${query.length ? `?${new URLSearchParams(query).toString()}` : ""}`;
        for (const [name, value] of Object.entries(this.headers)) req.setHeader(name, value);
        req.end();
      });
      // This client follows no redirect: a redirect is a failure as every other status.
      const status = res.statusCode;
      if (status !== 200) {
        res.destroy();
        throw new BeeperError(status === 401 || status === 403 ? "unauthorized" : status === 404 ? "not_found" : "failed");
      }
      // The throw also closes the connection.
      for await (const part of res as AsyncIterable<Buffer>) {
        if ((bytes += part.length) > MAX_BYTES) throw invalid();
        parts.push(part);
      }
    } catch (error) { throw error instanceof BeeperError ? error : new BeeperError("offline"); }
    try { return JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown; } catch { throw invalid(); }
  }

  async accounts(): Promise<BeeperAccount[]> {
    return list(await this.get("/v1/accounts")).map((value) => {
      const a = object(value);
      const user = isObject(a.user) ? a.user : {};
      return { id: id(a.accountID), network: str(a.network) ?? "Beeper", name: personName(user), user: isBeeperId(user.id) ? user.id : null };
    });
  }
  async chats(o: { accounts: readonly string[]; limit: number; cursor: string | null }): Promise<Page<BeeperChat>> {
    // The Beeper clients repeat the key for each value of a list. The bridge still filters every answer itself.
    const v = object(await this.get("/v1/chats", [...accountIds(o.accounts), ["limit", String(o.limit)], ...page(o.cursor)]));
    return { items: list(v.items).map(chatOf), next: older(v) };
  }
  async chat(chat: string): Promise<BeeperChat> {
    return chatOf(await this.get(`/v1/chats/${encodeURIComponent(chat)}`));
  }
  async messages(chat: string, cursor: string | null): Promise<Page<BeeperText>> {
    const v = object(await this.get(`/v1/chats/${encodeURIComponent(chat)}/messages`, page(cursor)));
    return { items: list(v.items).map(textOf), next: older(v) };
  }
  async search(o: MessageSearch): Promise<Page<BeeperText> & { chats: Map<string, BeeperChat> }> {
    const v = object(await this.get("/v1/messages/search", [["query", o.query], ...accountIds(o.accounts), ...(o.chat ? [["chatIDs", o.chat] as [string, string]] : []),
      ...(o.after ? [["dateAfter", o.after] as [string, string]] : []), ...(o.before ? [["dateBefore", o.before] as [string, string]] : []),
      ["limit", String(o.limit)], ["excludeLowPriority", "false"], ["includeMuted", "true"], ...page(o.cursor)]));
    return { items: list(v.items).map(textOf), next: older(v), chats: new Map(Object.values(isObject(v.chats) ? v.chats : {}).map(chatOf).map((c) => [c.id, c])) };
  }
}
const accountIds = (accounts: readonly string[]) => accounts.map((a): [string, string] => ["accountIDs", a]);
const page = (cursor: string | null): Array<[string, string]> => cursor === null ? [] : [["cursor", cursor], ["direction", "before"]];
