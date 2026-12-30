/**
 * The Beeper side of the local bridge: read only, through the local REST API of Beeper. The owner's policy on this Mac decides
 * first. Then the limits that Hosted Warden sent decide. A chat that is not chosen, denied, merged or unknown gives one code, so
 * the answer does not tell which one it is.
 *
 * Each call to Beeper is between two checks: the pause, the policy and the connection must be the ones from the start of the
 * request. The person in each account is checked before the read and after it. So a change by the owner during a read gives no data.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { beeperChatUri, parseBeeperChat } from "../../beeper/uri.js";
import { BEEPER_LIMITS, type BeeperChatRef, type BeeperMessage, type BeeperOperation, type BeeperResult } from "../beeper-contract.js";
import { BRIDGE_LIMITS, BridgeError } from "../protocol.js";
import { utf8Bytes } from "../validate.js";
import { BeeperClient, BeeperError, type BeeperChat, type BeeperText } from "./beeper-api.js";
import { loadBeeperConnection, type BeeperConnection } from "./beeper-credentials.js";
import type { BridgeFiles } from "./device.js";
import { hasBeeperChoice, loadBeeperPolicy, permitsBeeper, type BeeperPolicy } from "./policy.js";

export { loopbackOrigin } from "./beeper-api.js";

export interface BeeperLocal {
  connection(): BeeperConnection | null;
  policy(): BeeperPolicy;
  /** The owner connected Beeper, now or before, also when its files are not readable now. */
  used(): boolean;
  /** The ID of the connection when Beeper is connected and an account is on, or null. Local files only. With null, the bridge does not announce Beeper. */
  serving(): string | null;
  ready(): boolean;
}

export function localBeeper(files: BridgeFiles): BeeperLocal {
  const connection = () => loadBeeperConnection(files);
  const policy = () => loadBeeperPolicy(files);
  const serving = () => { try { return policy().accounts.size > 0 ? connection()?.id ?? null : null; } catch { return null; } };
  return { connection, policy, used: () => existsSync(files.beeper) || hasBeeperChoice(files), serving, ready: () => serving() !== null };
}

/** `check` throws after a stop, after the deadline and after a pause since the request arrived. */
export interface BeeperRun { signal: AbortSignal; check(): void }

/** Beeper gives at most 20 found messages at a time. */
const PAGE = Object.freeze({ chats: 50, search: 20 });
const MAX_PAGES = 50;
/** The content of each cursor, filled up with spaces. The cursors in the Beeper docs have less than 200 characters. */
const CURSOR_BYTES = 512;
/** Room for the cursor and the names of the fields beside the results. */
const MAX_ITEMS_BYTES = BRIDGE_LIMITS.maxResultBytes - 8_192;

const denied = () => new BridgeError("LOCAL_POLICY_DENIED");
const unavailable = () => new BridgeError("SOURCE_UNAVAILABLE");

export async function readBeeper(local: BeeperLocal, args: BeeperOperation, run: BeeperRun): Promise<BeeperResult> {
  const now = () => {
    const policy = local.policy();
    const connection = local.connection();
    if (!connection) throw unavailable();
    return { policy, connection, stamp: JSON.stringify([connection.id, [...policy.accounts], policy.allow && [...policy.allow], [...policy.deny]]) };
  };
  run.check();
  const { policy, connection, stamp } = now();
  const unchanged = () => { run.check(); if (now().stamp !== stamp) throw unavailable(); };
  const client = new BeeperClient(connection, run.signal);
  const ask = async <T>(call: (client: BeeperClient) => Promise<T>): Promise<T> => {
    unchanged();
    try { return await call(client); } finally { unchanged(); }
  };
  /** The chosen accounts of these that still have the person of the choice, with their networks. */
  const live = async (wanted: Iterable<string>): Promise<Map<string, string>> => {
    const accounts = [...wanted].filter((account) => policy.accounts.has(account));
    if (!accounts.length) return new Map();
    const found = await ask((c) => c.accounts());
    return new Map(found.filter((a) => accounts.includes(a.id) && a.user === policy.accounts.get(a.id)).map((a) => [a.id, a.network]));
  };
  /** The result of `work`, when the same accounts have the same persons after it. */
  const during = async <T>(open: Map<string, string>, work: () => Promise<T>): Promise<T> => {
    const result = await work();
    if (open.size && (await live(open.keys())).size !== open.size) throw unavailable();
    unchanged();
    return result;
  };
  /** Opens one chat by its exact ID. The policy decides before Beeper gets a call. */
  const direct = async <T>(uri: string, work: (chat: BeeperChat) => Promise<T>): Promise<T> => {
    if (!permitsBeeper(policy, uri)) throw denied();
    const target = parseBeeperChat(uri)!;
    const open = await live([target.account]);
    if (!open.size) throw denied();
    return during(open, async () => {
      const chat = await ask((c) => c.chat(target.chat)).catch((error: unknown) => { throw error instanceof BeeperError && error.kind === "not_found" ? denied() : error; });
      // Beeper also takes a short local ID. Only the full one counts.
      if (chat.id !== target.chat || chat.account !== target.account || chat.merged) throw denied();
      return work(chat);
    });
  };

  switch (args.op) {
    case "listAccounts": {
      const open = await live(policy.accounts.keys());
      unchanged();
      return [...open].map(([account, network]) => ({ account, network: short(network) }));
    }
    case "getChat": return direct(args.chat, async (chat) => chatRef(chat));
    case "read": {
      const pages = cursors(connection, ["read", args.chat]);
      const start = pages.open(args.cursor);
      return direct(args.chat, async (chat) => {
        const found = await collect(args.limit, start, async (cursor) => {
          const page = await ask((c) => c.messages(chat.id, cursor));
          return { next: page.next, items: page.items.map((m) => ({ key: keyOf(m), look: async () => belongs(m, chat) ? messageOf(m, chat) : null })) };
        });
        return { messages: found.items, next: pages.seal(found.next) };
      });
    }
    case "listChats": {
      const open = await live(args.accounts);
      if (!open.size) { unchanged(); return { chats: [], next: null }; }
      const pages = cursors(connection, ["list", scopeOf(policy, open), args.denyChats.toSorted(), args.query ?? null]);
      const start = pages.open(args.cursor);
      const hidden = new Set(args.denyChats);
      const words = args.query?.trim().toLowerCase();
      return during(open, async () => {
        const seen = new Set<string>();
        const found = await collect(args.limit, start, async (cursor) => {
          const page = await ask((c) => c.chats({ accounts: [...open.keys()], limit: PAGE.chats, cursor }));
          return { next: page.next, items: page.items.map((chat) => ({ key: beeperChatUri(chat.account, chat.id), look: async () => {
            const uri = beeperChatUri(chat.account, chat.id);
            // A chat with new activity can come again on a later page.
            if (!open.has(chat.account) || !permitsBeeper(policy, uri) || hidden.has(uri) || chat.merged || seen.has(uri) || words && !chat.title.toLowerCase().includes(words)) return null;
            seen.add(uri);
            return chatRef(chat);
          } })) };
        });
        return { chats: found.items, next: pages.seal(found.next) };
      });
    }
    case "search": {
      const find = async (open: Map<string, string>, only?: BeeperChat) => {
        const pages = cursors(connection, ["search", scopeOf(policy, open), args.denyChats.toSorted(), args.chat ?? null, args.query, args.after ?? null, args.before ?? null]);
        const start = pages.open(args.cursor);
        const hidden = new Set(args.denyChats);
        const chats = new Map<string, BeeperChat | null>(only ? [[only.id, only]] : []);
        /** Without the facts of its chat, the bridge does not know that a message is permitted. */
        const chatOf = async (m: BeeperText, given: BeeperChat | undefined): Promise<BeeperChat | null> => {
          let chat = chats.get(m.chat) ?? given;
          if (chat === undefined && !chats.has(m.chat)) chat = await ask((c) => c.chat(m.chat)).catch((error: unknown) => { if (error instanceof BeeperError && error.kind === "not_found") return undefined; throw error; });
          chats.set(m.chat, chat ?? null);
          return chat ?? null;
        };
        const found = await collect(args.limit, start, async (cursor) => {
          const page = await ask((c) => c.search({ accounts: [...open.keys()], chat: only?.id, query: args.query.trim(), after: args.after, before: args.before, limit: PAGE.search, cursor }));
          return { next: page.next, items: page.items.map((m) => ({ key: keyOf(m), look: async () => {
            const uri = beeperChatUri(m.account, m.chat);
            if (!open.has(m.account) || !permitsBeeper(policy, uri) || hidden.has(uri) || args.chat !== undefined && uri !== args.chat) return null;
            const chat = await chatOf(m, page.chats.get(m.chat));
            return chat && !chat.merged && belongs(m, chat) ? messageOf(m, chat) : null;
          } })) };
        });
        return { messages: found.items, next: pages.seal(found.next) };
      };
      if (args.chat !== undefined) {
        if (args.denyChats.includes(args.chat)) throw denied();
        return direct(args.chat, (chat) => find(new Map([[chat.account, ""]]), chat));
      }
      const open = await live(args.accounts);
      if (!open.size) { unchanged(); return { messages: [], next: null }; }
      return during(open, () => find(open));
    }
    default: return args satisfies never;
  }
}

/* ---------- The results ---------- */

const short = (value: string, max: number = BEEPER_LIMITS.maxNameChars): string => value.length > max ? value.slice(0, max).toWellFormed() : value;
const utc = (value: string | null): string | null => { const at = Date.parse(value ?? ""); return Number.isNaN(at) ? null : new Date(at).toISOString(); };
const belongs = (m: BeeperText, chat: BeeperChat): boolean => m.shown && m.chat === chat.id && m.account === chat.account;

const chatRef = (chat: BeeperChat): BeeperChatRef => ({
  uri: beeperChatUri(chat.account, chat.id), network: short(chat.network ?? "Beeper"), title: short(chat.title), kind: chat.group ? "group" : "person",
  participants: chat.participants.slice(0, BEEPER_LIMITS.maxParticipants).map((name) => short(name)), participantCount: chat.total, lastActivityAt: utc(chat.lastActivity),
});
const messageOf = (m: BeeperText, chat: BeeperChat): BeeperMessage => ({
  chat: beeperChatUri(chat.account, chat.id), chatTitle: short(chat.title), from: short(m.sender), fromOwner: m.mine, at: utc(m.at), text: m.text === null ? null : short(m.text, BEEPER_LIMITS.maxTextChars),
  textTruncated: m.text !== null && m.text.length > BEEPER_LIMITS.maxTextChars, type: m.type === null ? null : short(m.type), attachments: m.attachments,
});

/** The place of the next permitted result: the cursor of its page in Beeper, and its own hash. An index would move with each new hidden result. */
interface Place { cursor: string | null; at: string | null }
/** `key`: names the result in Beeper, also when it is hidden now. */
interface Item<T> { key: string; look: () => Promise<T | null> }

const keyOf = (m: BeeperText): string => JSON.stringify([m.account, m.chat, m.id]);
/** A hash has one length, so the cursor stays short. */
const hash = (key: string): string => createHash("sha256").update(key).digest("base64url");

/**
 * Up to `limit` permitted results. An item gives null when it is hidden. Only one more permitted result gives a next place, so the
 * answer does not tell that a hidden result matched. For the same reason, the end of MAX_PAGES looks like the end of the results.
 * New results can move the start to a later page, so the search for it goes on there. A start that is gone is an error.
 */
async function collect<T>(limit: number, start: Place, load: (cursor: string | null) => Promise<{ next: string | null; items: Array<Item<T>> }>): Promise<{ items: T[]; next: Place | null }> {
  const found: T[] = [];
  let bytes = 0;
  let { cursor, at } = start;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { next, items } = await load(cursor);
    for (const { key, look } of items) {
      if (at !== null && at !== hash(key)) continue;
      at = null;
      const item = await look();
      if (item === null) continue;
      bytes += utf8Bytes(JSON.stringify(item)) + 1;
      if (found.length >= limit || bytes > MAX_ITEMS_BYTES) return { items: found, next: { cursor, at: hash(key) } };
      found.push(item);
    }
    if (next === null) break;
    cursor = next;
  }
  if (at !== null) throw new BridgeError("INVALID_REQUEST");
  return { items: found, next: null };
}

/* ---------- The cursors ---------- */

const scopeOf = (policy: BeeperPolicy, open: Map<string, string>) => [...open.keys()].toSorted().map((account) => [account, policy.accounts.get(account)]);

/**
 * A cursor of Beeper is a position in all results, also in the hidden ones. So it leaves this Mac encrypted, and it opens only for
 * the same connection and the same `scope`. In another scope, it could tell how many results are hidden.
 */
function cursors(connection: BeeperConnection, scope: unknown[]): { open(sealed: string | undefined): Place; seal(place: Place | null): string | null } {
  const key = createHmac("sha256", connection.token).update("warden-bridge-beeper-cursor").digest();
  const aad = Buffer.from(JSON.stringify([connection.id, ...scope]));
  return {
    open(sealed) {
      if (sealed === undefined) return { cursor: null, at: null };
      try {
        const raw = Buffer.from(sealed, "base64url");
        const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12), { authTagLength: 16 });
        decipher.setAAD(aad);
        decipher.setAuthTag(raw.subarray(12, 28));
        const [cursor, at] = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8")) as [string | null, string];
        return { cursor, at };
      } catch { throw new BridgeError("INVALID_REQUEST"); }
    },
    seal(place) {
      if (!place) return null;
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(aad);
      // Every cursor has one length. Another length would tell that a hidden result moved the next one to another page of Beeper.
      const content = Buffer.alloc(CURSOR_BYTES, " ");
      const full = JSON.stringify([place.cursor, place.at]);
      // Without a cursor of Beeper that is too long, the search for the hash starts at the first page. An error here would also tell.
      content.write(Buffer.byteLength(full) <= CURSOR_BYTES ? full : JSON.stringify([null, place.at]));
      const data = Buffer.concat([cipher.update(content), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
    },
  };
}
