/** warden bridge beeper: the token, the accounts, the chat IDs and the switch for the writes of Beeper for the bridge. Everything stays on this Mac. */
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { beeperChatUri } from "../beeper/uri.js";
import { BeeperClient, BeeperError, DEFAULT_BEEPER_URL, loopbackOrigin, type BeeperAccount, type BeeperChat, type Page } from "../bridge/local/beeper-api.js";
import { loadBeeperConnection, removeBeeperConnection, saveBeeperConnection } from "../bridge/local/beeper-credentials.js";
import type { BridgeFiles } from "../bridge/local/device.js";
import { beeperWritesOn, loadBeeperPolicy, permitsBeeper, saveBeeperAccounts, setBeeperWrites, type BeeperPolicy } from "../bridge/local/policy.js";
import type { BeeperStatus } from "../bridge/local/status.js";
import { BridgeError } from "../bridge/protocol.js";
import { oneLine } from "../text.js";
import { CancelledError, Prompter, type InStream } from "./prompts.js";
import { UNKNOWN, type IO } from "./shared.js";
import { createUi } from "./ui.js";

const TOKEN = /^[\x21-\x7e]{8,4096}$/;
const MAX_LISTED = 200;
const MAX_PAGES = 50;

/** A token from the hidden prompt, or from a pipe. It never comes from the arguments, and it is never printed. */
export async function askSecret(io: IO, message: string, noTerminal: string): Promise<string> {
  const input = io.in ?? process.stdin as InStream;
  if (input.isTTY) {
    if (io.noInput) throw new Error(noTerminal);
    const prompt = new Prompter(input, io.ui ?? createUi({ stream: process.stderr }), true);
    try { return (await prompt.password({ message, required: true })).trim(); } finally { prompt.close(); }
  }
  let text = "";
  for await (const chunk of input) {
    text += String(chunk);
    if (text.length > 8_192) break;
  }
  return text.trim();
}

/** The fixed words for each failure. No text of Beeper reaches the terminal. */
async function asked<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch (error) {
    if (!(error instanceof BeeperError)) throw error;
    throw new Error(error.kind === "offline" ? "Beeper does not answer on this Mac. Open Beeper Desktop or start Beeper Server, turn on its API, and try again."
      : error.kind === "unauthorized" ? "Beeper refused the token. Make a new token in Beeper, and connect again." : "Beeper gave an answer that Warden cannot use.");
  }
}

function policyOf(files: BridgeFiles): BeeperPolicy {
  try { return loadBeeperPolicy(files); }
  catch (error) { throw error instanceof BridgeError ? new Error("The file policy.json in the bridge folder is not valid, so the bridge reads nothing. Correct it, then try again.") : error; }
}

function connected(files: BridgeFiles) {
  const connection = loadBeeperConnection(files);
  if (!connection) throw new Error("Beeper is not connected. Run warden bridge beeper connect.");
  return connection;
}

function show(io: IO, accounts: readonly BeeperAccount[], policy: BeeperPolicy): void {
  if (!accounts.length) return io.out("Beeper has no account. Add one in Beeper, then run warden bridge beeper accounts.");
  for (const a of accounts) {
    const chosen = policy.accounts.get(a.id);
    const on = a.user !== null && chosen === a.user;
    io.out(`${on ? "on " : "off"}  ${oneLine(a.id, 500)}  ${oneLine([a.network, a.name && `(${a.name})`].filter(Boolean).join(" "), 200)}${chosen !== undefined && !on ? "  (another person uses it now, choose it again)" : ""}`);
  }
}

export async function bridgeBeeper(io: IO, files: BridgeFiles, [action, ...rest]: string[]): Promise<number | typeof UNKNOWN> {
  if (!action || !["accounts", "chats", "connect", "disconnect", "writes"].includes(action)) return UNKNOWN;
  let values: { url?: string; none?: boolean };
  let words: string[];
  // The message of parseArgs repeats the argument, and an argument can hold a token by mistake.
  try {
    ({ values, positionals: words } = parseArgs({ args: rest, allowPositionals: action === "accounts" || action === "chats" || action === "writes",
      options: action === "connect" ? { url: { type: "string" } } : action === "accounts" ? { none: { type: "boolean" } } : {} }));
  } catch { return UNKNOWN; }
  switch (action) {
    case "connect": return connect(io, files, values.url ?? DEFAULT_BEEPER_URL);
    case "accounts": return values.none && words.length ? UNKNOWN : accounts(io, files, words, values.none === true);
    case "chats": return chats(io, files, words.join(" "));
    case "writes": return words.length === 1 ? writes(io, files, words[0]!) : UNKNOWN;
    default: return disconnect(io, files);
  }
}

async function connect(io: IO, files: BridgeFiles, address: string): Promise<number> {
  if (existsSync(files.beeper)) throw new Error("Beeper is connected already. Run warden bridge beeper disconnect first.");
  const url = loopbackOrigin(address);
  policyOf(files);
  let token: string;
  try { token = await askSecret(io, "Beeper token", "Run warden bridge beeper connect in a terminal."); }
  catch (error) { if (!(error instanceof CancelledError)) throw error; io.err("Stopped. Nothing changed."); return 130; }
  if (!TOKEN.test(token)) throw new Error("This is not a Beeper token. Copy the token from Beeper and try again.");
  const found = await asked(() => new BeeperClient({ url, token }).accounts());
  // The choice goes first, so no account of an earlier connection is ever on for this one.
  policyOf(files);
  saveBeeperAccounts(files, []);
  setBeeperWrites(files, false);
  saveBeeperConnection(files, { url, token });
  io.out("Beeper is connected. Every account is off until you choose it.");
  show(io, found, policyOf(files));
  io.out("To choose accounts, run warden bridge beeper accounts <id>...");
  return 0;
}

async function accounts(io: IO, files: BridgeFiles, ids: readonly string[], none: boolean): Promise<number> {
  const policy = policyOf(files);
  if (none) {
    // This needs no answer of Beeper and no token, so the owner can always take the access away.
    saveBeeperAccounts(files, []);
    io.out("Every Beeper account is off.");
    return 0;
  }
  const connection = connected(files);
  const found = await asked(() => new BeeperClient(connection).accounts());
  if (!ids.length) { show(io, found, policy); return 0; }
  const chosen = [...new Set(ids)].map((id) => {
    const account = found.find((a) => a.id === id);
    if (!account?.user) throw new Error("Beeper does not have one of these accounts, or it does not say who uses it. Nothing changed.");
    return { id, user: account.user };
  });
  if (loadBeeperConnection(files)?.id !== connection.id) throw new Error("The Beeper connection changed. Nothing changed. Try again.");
  // Every account was off, so this is a new connection for the server. It comes before the choice: no hello ever has the old ID with
  // the new choice. This also works when the bridge did not run while the accounts were off.
  if (!policyOf(files).accounts.size) saveBeeperConnection(files, connection);
  saveBeeperAccounts(files, chosen);
  io.out(`The bridge can read ${chosen.length} Beeper ${chosen.length === 1 ? "account" : "accounts"}. Your rules in Hosted Warden still apply.`);
  return 0;
}

/** The chats of the chosen accounts, with the chats that the local limits close. The owner copies the IDs into policy.json. */
async function chats(io: IO, files: BridgeFiles, query: string): Promise<number> {
  const policy = policyOf(files);
  if (!policy.accounts.size) throw new Error("No Beeper account is on. Run warden bridge beeper accounts.");
  const client = new BeeperClient(connected(files));
  const people = new Map((await asked(() => client.accounts())).map((a) => [a.id, a.user]));
  const open = [...policy.accounts.keys()].filter((id) => people.get(id) === policy.accounts.get(id));
  let shown = 0;
  let cursor: string | null = null;
  for (let page = 0; open.length && page < MAX_PAGES; page++) {
    const at: string | null = cursor;
    const found: Page<BeeperChat> = await asked(() => client.chats({ accounts: open, limit: 100, cursor: at }));
    for (const chat of found.items) {
      if (!open.includes(chat.account) || chat.merged || !chat.title.toLowerCase().includes(query.trim().toLowerCase())) continue;
      if (shown++ >= MAX_LISTED) { io.out(`Only the first ${MAX_LISTED} chats show. Add words from the name of the chat.`); return 0; }
      const uri = beeperChatUri(chat.account, chat.id);
      io.out(`${permitsBeeper(policy, uri) ? "open  " : "denied"}  ${uri}  ${oneLine(chat.title, 200)}`);
    }
    if (found.next === null) break;
    cursor = found.next;
  }
  if (!shown) io.out("No chat found.");
  return 0;
}

/** The running bridge reads the switch for each write, so a change needs no restart. */
function writes(io: IO, files: BridgeFiles, word: string): number | typeof UNKNOWN {
  switch (word) {
    case "on":
      connected(files);
      setBeeperWrites(files, true);
      io.out("Beeper writes are on. Hosted Warden can now write drafts and send messages through this Mac. Every send still needs your approval.");
      return 0;
    case "off":
      setBeeperWrites(files, false);
      io.out("Beeper writes are off. This Mac refuses every draft and every send. Reads still work.");
      return 0;
    case "status":
      io.out(`Beeper writes on this Mac: ${beeperWritesOn(files) ? "on" : "off"}`);
      return 0;
    default: return UNKNOWN;
  }
}

function disconnect(io: IO, files: BridgeFiles): number {
  const had = existsSync(files.beeper) || existsSync(files.beeperKey);
  removeBeeperConnection(files);
  setBeeperWrites(files, false);
  if (policyOf(files).accounts.size) saveBeeperAccounts(files, []);
  io.out(had ? "The Beeper token is removed from this Mac, and every account is off. Beeper writes are off too. Your chat limits stay.\nRemove the token in Beeper too." : "Beeper is not connected.");
  return 0;
}

/** undefined: the owner did not connect Beeper. */
export async function beeperStatus(files: BridgeFiles): Promise<BeeperStatus | undefined> {
  if (!existsSync(files.beeper)) return undefined;
  const writes = beeperWritesOn(files);
  let accounts = 0;
  try {
    accounts = loadBeeperPolicy(files).accounts.size;
    await new BeeperClient(connected(files), AbortSignal.timeout(5_000)).accounts();
    return { state: "available", accounts, writes };
  } catch { return { state: "unavailable", accounts, writes }; }
}
