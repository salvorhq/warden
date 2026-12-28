/**
 * The client for the local REST API of Beeper Desktop and Beeper Server. It calls only this Mac: 127.0.0.1, localhost or ::1.
 * An error holds a fixed text. It never holds the token, a URL, a chat ID or an answer of Beeper.
 */
import { BeeperSetupError } from "./errors.js";
import { isBeeperId } from "./uri.js";

export const DEFAULT_BEEPER_URL = "http://127.0.0.1:23373";
/** Beeper reads and writes drafts through the API from this version. */
const DRAFT_VERSION = [4, 2, 808] as const;
const TIMEOUT_MS = 15_000;
const MAX_BYTES = 8 * 1024 * 1024;

export class BeeperAddressError extends BeeperSetupError {
  constructor() { super("Warden connects to Beeper only on this Mac. Use 127.0.0.1, localhost or [::1], such as http://127.0.0.1:23373."); }
}

/**
 * The origin of a loopback address, always with its port. Every other address, a path, a user name and https are refused.
 * url.origin drops port 80, and the next read would then take the port of Beeper. So this function writes the port itself.
 */
export function loopbackOrigin(value: string): string {
  let url: URL;
  // The WHATWG parser turns 127.1 and 0x7f000001 into 127.0.0.1, so the raw text must already have one of the three forms.
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?\/?$/i.test(value)) throw new BeeperAddressError();
  try { url = new URL(value); } catch { throw new BeeperAddressError(); }
  // Without a port, the port is the one of Beeper, not 80.
  const given = /:(\d{1,5})\/?$/.exec(value.replace("[::1]", ""));
  const port = given ? Number(given[1]) : 23373;
  if (port === 0) throw new BeeperAddressError();
  // A name can point to another machine. Warden calls the address itself.
  return `http://${url.hostname === "localhost" ? "127.0.0.1" : url.hostname}:${port}`;
}

export type BeeperFailure = "offline" | "unauthorized" | "forbidden" | "not_found" | "refused" | "unsupported" | "failed" | "invalid";
const WORDS: Record<BeeperFailure, string> = {
  offline: "Beeper does not answer on this Mac.", unauthorized: "Beeper refused the token.", forbidden: "The Beeper token has no permission for this.",
  not_found: "Beeper does not know this chat.", refused: "Beeper refused the request.", unsupported: "This version of Beeper cannot do this.",
  failed: "Beeper had an error.", invalid: "Beeper gave an answer that Warden cannot read.",
};
export class BeeperError extends Error {
  /** `unsent`: proof that Beeper did not get the request, because no connection was made. */
  constructor(readonly kind: BeeperFailure, readonly status?: number, readonly unsent = false) { super(WORDS[kind]); this.name = "BeeperError"; }
}

export interface BeeperInfo { app: string; version: string | null; platform: string | null }
/** `userId`: the stable ID of the person. An account ID such as "matrix" can get another person. null: Beeper gave no ID. */
export interface BeeperAccount { id: string; network: string; user: string | null; /** As in BeeperChat. */ named: boolean; handles: string[]; userId: string | null; connected: boolean }
export interface BeeperDraft { text: string; attachments: number }
export interface BeeperChat {
  id: string; account: string; network: string | null; title: string; type: "single" | "group"; lastActivity: string | null; readOnly: boolean;
  /** The chat joins chats of several accounts. */
  merged: boolean;
  /** The chat is a part of such a chat. */
  inMerged: boolean;
  maxText: number | null;
  /** `complete`: Beeper gave each participant with an ID. */
  participants: { total: number; complete: boolean; /** `named`: false when `name` is only an ID. `handles`: the user name, phone number and email address that `name` does not show. */ people: Array<{ id: string; name: string; named: boolean; handles: string[]; self: boolean }> };
  draft: BeeperDraft | null;
}
export interface BeeperMessage {
  id: string; account: string; chat: string; sender: string; mine: boolean; at: string; text: string | null; type: string | null; attachments: number; deleted: boolean; hidden: boolean;
}
export interface Page<T> { items: T[]; next: string | null }

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => typeof v === "string" && v !== "" ? v : null;
const invalid = () => new BeeperError("invalid");
const object = (v: unknown): Json => { if (!isObject(v)) throw invalid(); return v; };
const list = (v: unknown): unknown[] => { if (!Array.isArray(v)) throw invalid(); return v; };
const id = (v: unknown): string => { if (!isBeeperId(v)) throw invalid(); return v; };
const count = (v: unknown): number => Array.isArray(v) ? v.length : isObject(v) ? Object.keys(v).length : 0;
const knownName = (p: Json): string | null => str(p.fullName) ?? str(p.username) ?? str(p.phoneNumber) ?? str(p.email);
const personName = (p: Json): string => knownName(p) ?? str(p.id) ?? "Unknown";
const handlesOf = (p: Json): string[] => [p.username, p.phoneNumber, p.email].map(str).filter((h): h is string => h !== null && h !== personName(p));

function chatOf(value: unknown): BeeperChat {
  const c = object(value);
  const people = object(c.participants);
  const items = list(people.items).map(object);
  const total = typeof people.total === "number" ? people.total : items.length;
  const draft = c.draft === null || c.draft === undefined ? null : object(c.draft);
  const caps = isObject(c.capabilities) ? c.capabilities : {};
  const max = caps.maxTextLength;
  if (draft && draft.text !== undefined && draft.text !== null && typeof draft.text !== "string") throw invalid();
  const text = draft ? str(draft.text) ?? "" : "";
  const attachments = draft ? count(draft.attachments) : 0;
  return {
    id: id(c.id), account: id(c.accountID), network: str(c.network), title: str(c.title) ?? "", type: c.type === "group" ? "group" : "single",
    lastActivity: str(c.lastActivity), readOnly: c.isReadOnly === true,
    merged: c.merge !== undefined && c.merge !== null, inMerged: str(c.mergedIntoChatID) !== null,
    maxText: typeof max === "number" && max > 0 ? max : null,
    participants: { total, complete: people.hasMore === false && items.length >= total && items.every((p) => str(p.id) !== null),
      people: items.map((p) => ({ id: str(p.id) ?? "", name: personName(p), named: knownName(p) !== null, handles: handlesOf(p), self: p.isSelf === true })) },
    draft: draft && (text || attachments) ? { text, attachments } : null,
  };
}
function messageOf(value: unknown): BeeperMessage {
  const m = object(value);
  return { id: str(m.id) ?? "", account: id(m.accountID), chat: id(m.chatID), sender: str(m.senderName) ?? str(m.senderID) ?? "Unknown", mine: m.isSender === true,
    at: str(m.timestamp) ?? "", text: str(m.text), type: str(m.type), attachments: count(m.attachments), deleted: m.isDeleted === true, hidden: m.isHidden === true };
}

/** The account states where Beeper needs the owner. The other states are connected, or on the way to it. */
const OFF: ReadonlySet<string> = new Set(["connection_required", "reconnect_required", "attention_required", "disconnected", "disabled"]);

const older = (v: Json): string | null => v.hasMore === true ? str(v.oldestCursor) : null;

export interface BeeperApi {
  info(): Promise<BeeperInfo>;
  accounts(): Promise<BeeperAccount[]>;
  chats(o: { accounts: readonly string[]; limit: number; cursor?: string | null }): Promise<Page<BeeperChat>>;
  chat(chat: string): Promise<BeeperChat>;
  /** The chats of one account with these words in the name. */
  titled(account: string, title: string): Promise<Page<BeeperChat>>;
  messages(chat: string, cursor?: string | null): Promise<Page<BeeperMessage>>;
  search(o: { accounts: readonly string[]; chat?: string | null; query: string; after?: string | null; before?: string | null; limit: number; cursor?: string | null }): Promise<Page<BeeperMessage> & { chats: Map<string, BeeperChat> }>;
  /** Sends only the draft field. */
  draft(chat: string, text: string): Promise<void>;
  /** `message`: the ID that Beeper gave the message. Without it, there is no proof that Beeper took the message. */
  send(chat: string, text: string): Promise<{ chat: string; message: string }>;
}

/** Beeper Server can report no version. Then Beeper itself decides. */
export function supportsDrafts(version: string | null): boolean {
  const match = version && /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return true;
  const found = match.slice(1).map(Number);
  for (const [i, want] of DRAFT_VERSION.entries()) if (found[i] !== want) return found[i]! > want;
  return true;
}

const NO_CONNECTION = new Set(["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "EADDRNOTAVAIL"]);
function neverConnected(error: unknown): boolean {
  const cause = (error as { cause?: { code?: string; errors?: Array<{ code?: string }> } } | null)?.cause;
  if (cause?.errors?.length) return cause.errors.every((e) => NO_CONNECTION.has(e.code ?? ""));
  return NO_CONNECTION.has(cause?.code ?? "");
}

export class BeeperClient implements BeeperApi {
  private readonly origin: string;
  constructor(url: string, private readonly token: string, private readonly fetchImpl: typeof fetch, private readonly timeoutMs = TIMEOUT_MS) {
    this.origin = loopbackOrigin(url);
  }

  private async call(method: "GET" | "PATCH" | "POST", path: string, query: Array<[string, string]> = [], body?: Json): Promise<unknown> {
    const search = new URLSearchParams(query).toString();
    let res: Response;
    try {
      // A redirect could leave this Mac with the token, so it is an error.
      res = await this.fetchImpl(`${this.origin}${path}${search ? `?${search}` : ""}`, { method, redirect: "error", signal: AbortSignal.timeout(this.timeoutMs),
        headers: { authorization: `Bearer ${this.token}`, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    } catch (error) { throw new BeeperError("offline", undefined, neverConnected(error)); }
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      const s = res.status;
      throw new BeeperError(s === 401 ? "unauthorized" : s === 403 ? "forbidden" : s === 404 ? "not_found" : s === 405 || s === 501 ? "unsupported" : s >= 400 && s < 500 ? "refused" : "failed", s);
    }
    try {
      const text = await res.text();
      if (text.length > MAX_BYTES) throw invalid();
      return text ? JSON.parse(text) as unknown : {};
    } catch { throw new BeeperError("invalid", res.status); }
  }

  async info(): Promise<BeeperInfo> {
    const v = object(await this.call("GET", "/v1/info"));
    const app = isObject(v.app) ? v.app : {};
    const platform = isObject(v.platform) ? str(v.platform.os) : str(v.platform);
    return { app: str(app.name) ?? "Beeper", version: str(app.version), platform };
  }
  async accounts(): Promise<BeeperAccount[]> {
    return list(await this.call("GET", "/v1/accounts")).map((value) => {
      const a = object(value);
      const bridge = isObject(a.bridge) ? a.bridge : {};
      return { id: id(a.accountID), network: str(a.network) ?? str(bridge.type) ?? "Beeper", user: isObject(a.user) ? personName(a.user) : null, named: isObject(a.user) && knownName(a.user) !== null, handles: isObject(a.user) ? handlesOf(a.user) : [],
        userId: isObject(a.user) && isBeeperId(a.user.id) ? a.user.id : null, connected: !OFF.has(String(a.status)) };
    });
  }
  async chats(o: { accounts: readonly string[]; limit: number; cursor?: string | null }): Promise<Page<BeeperChat>> {
    // The Beeper clients repeat the key for each value of a list. Warden still filters every answer itself.
    const v = object(await this.call("GET", "/v1/chats", [...o.accounts.map((a): [string, string] => ["accountIDs", a]), ["limit", String(o.limit)], ...this.page(o.cursor)]));
    return { items: list(v.items).map(chatOf), next: older(v) };
  }
  async chat(chat: string): Promise<BeeperChat> {
    return chatOf(await this.call("GET", `/v1/chats/${encodeURIComponent(chat)}`, [["maxParticipantCount", "-1"]]));
  }
  async titled(account: string, title: string): Promise<Page<BeeperChat>> {
    const v = object(await this.call("GET", "/v1/chats/search", [["query", title], ["scope", "titles"], ["accountIDs", account], ["limit", "200"]]));
    // More results without a cursor are still more results.
    return { items: list(v.items).map(chatOf), next: v.hasMore === false ? null : str(v.oldestCursor) ?? "more" };
  }
  async messages(chat: string, cursor?: string | null): Promise<Page<BeeperMessage>> {
    const v = object(await this.call("GET", `/v1/chats/${encodeURIComponent(chat)}/messages`, this.page(cursor)));
    return { items: list(v.items).map(messageOf), next: older(v) };
  }
  async search(o: Parameters<BeeperApi["search"]>[0]): ReturnType<BeeperApi["search"]> {
    const v = object(await this.call("GET", "/v1/messages/search", [["query", o.query], ...o.accounts.map((a): [string, string] => ["accountIDs", a]),
      ...(o.chat ? [["chatIDs", o.chat] as [string, string]] : []), ...(o.after ? [["dateAfter", o.after] as [string, string]] : []), ...(o.before ? [["dateBefore", o.before] as [string, string]] : []),
      ["limit", String(o.limit)], ["excludeLowPriority", "false"], ["includeMuted", "true"], ...this.page(o.cursor)]));
    const chats = new Map(Object.values(isObject(v.chats) ? v.chats : {}).map(chatOf).map((c) => [c.id, c]));
    return { items: list(v.items).map(messageOf), next: older(v), chats };
  }
  async draft(chat: string, text: string): Promise<void> {
    await this.call("PATCH", `/v1/chats/${encodeURIComponent(chat)}`, [], { draft: { text } });
  }
  async send(chat: string, text: string): Promise<{ chat: string; message: string }> {
    const v = object(await this.call("POST", `/v1/chats/${encodeURIComponent(chat)}/messages`, [], { text }));
    return { chat: id(v.chatID), message: id(v.pendingMessageID) };
  }
  private page(cursor?: string | null): Array<[string, string]> { return cursor ? [["cursor", cursor], ["direction", "before"]] : []; }
}
