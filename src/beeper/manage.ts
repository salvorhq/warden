/** The owner's commands on the Beeper connection. The CLI and the web app use the same functions. */
import { randomBytes } from "node:crypto";
import type { AuditLog } from "../audit.js";
import type { PendingStore } from "../pending.js";
import type { BeeperAccountChoice } from "../ports/beeper.js";
import { BeeperClient, BeeperError, loopbackOrigin, supportsDrafts, type BeeperAccount, type BeeperApi } from "./api.js";
import type { BeeperConnection, BeeperVault, SelectedAccount } from "./credentials.js";
import { BeeperSetupError, BeeperStateError } from "./errors.js";
import { sha256 } from "./text.js";

/** Runs the end of a connection (src/runtime/disconnect.ts): it deletes the Allow rules with this audit note, then runs `finish`, in one transaction. It returns the number of deleted rules. */
export type EndConnection = (note: string, finish: () => void) => number;
/** Runs the start of the connection with this ID (src/runtime/disconnect.ts). false: Beeper is connected already, or another command changed the connection, and nothing was saved. */
export type StartConnection = (connection: string, save: () => void) => boolean;
/** Runs work under the write lock that a disconnect holds too (underWriteLock in src/db.ts). */
export type UnderLock = <T>(work: () => T) => T;

/** What the owner pages show. Local facts only, never the token. */
export interface BeeperStatus {
  state: "ok" | "not_connected" | "unreadable";
  accounts: Array<{ id: string; network: string; user: string | null; named?: boolean }>;
  app: string | null; version: string | null; url: string | null; connectedAt: string | null;
  drafts: boolean;
  /** With "unreadable": the token is not the cause, and a disconnect does not help. */
  problem?: { detail: string; fix: string };
}
export function beeperStatus(vault: BeeperVault): BeeperStatus {
  const none = { accounts: [], app: null, version: null, url: null, connectedAt: null, drafts: false };
  let c: BeeperConnection | null;
  try { c = vault.load(); } catch (error) {
    return { state: "unreadable", ...none, ...(error instanceof BeeperStateError ? { problem: { detail: error.detail, fix: error.fix } } : {}) };
  }
  return c ? { state: "ok", accounts: c.accounts.map(({ id, network, user, named }) => ({ id, network, user, named: named !== false })), app: c.app, version: c.version, url: c.url, connectedAt: c.connected_at, drafts: supportsDrafts(c.version) } : { state: "not_connected", ...none };
}

const TOKEN = /^[\x21-\x7e]{8,4096}$/;

const ownerWords = (error: unknown): Error => {
  if (!(error instanceof BeeperError)) return error as Error;
  return new BeeperSetupError(error.kind === "offline" ? "Beeper does not answer on this Mac. Open Beeper Desktop or start Beeper Server, turn on its API, and try again."
    : error.kind === "unauthorized" || error.kind === "forbidden" ? "Beeper refused the token. Make a new token in Beeper, and try again." : error.message);
};

/** `connection` of a choice names the connection and the list with its people. When one of them changes, an old list saves nothing. */
const choicesOf = (connection: string, accounts: readonly BeeperAccount[], chosen: readonly SelectedAccount[]): BeeperAccountChoice[] => {
  const list = `${connection}.${sha256(JSON.stringify(accounts.map((a) => [a.id, a.userId]).sort()))}`;
  return accounts.map(({ id, network, user, named, userId }) => ({ id, network, user, named, selected: chosen.some((a) => a.id === id && a.userId === userId), connection: list }));
};

/** Checks the address and the token, and saves them. Every account starts not selected. `start` deletes the Allow rules that an earlier connection left. */
export async function connectBeeper(vault: BeeperVault, input: { url: string; token: string }, fetchImpl: typeof fetch, now: Date,
  start: StartConnection = (_connection, save) => { save(); return true; }): Promise<BeeperAccountChoice[]> {
  const url = loopbackOrigin(input.url);
  const token = input.token.trim();
  if (!TOKEN.test(token)) throw new BeeperSetupError("This is not a Beeper token. Copy the token from Beeper and try again.");
  const client = new BeeperClient(url, token, fetchImpl);
  try {
    const info = await client.info();
    const accounts = await client.accounts();
    const connection = randomBytes(16).toString("hex");
    const saved = start(connection, () => vault.save({ connection, url, token, accounts: [], app: info.app.slice(0, 100), version: info.version?.slice(0, 50) ?? null, connected_at: now.toISOString() }));
    if (!saved) throw new BeeperSetupError("Another command changed the Beeper connection first, so Warden did not store this one. Connect again.");
    return choicesOf(connection, accounts, []);
  } catch (error) { throw ownerWords(error); }
}

export const clientOf = (c: BeeperConnection, fetchImpl: typeof fetch): BeeperApi => new BeeperClient(c.url, c.token, fetchImpl);

function connected(vault: BeeperVault): BeeperConnection {
  const c = vault.load();
  if (!c) throw new BeeperSetupError("Beeper is not connected. Run warden connect beeper.");
  return c;
}

export async function beeperAccounts(vault: BeeperVault, fetchImpl: typeof fetch): Promise<BeeperAccountChoice[]> {
  const c = connected(vault);
  try {
    return choicesOf(c.connection, await clientOf(c, fetchImpl).accounts(), c.accounts);
  } catch (error) { throw ownerWords(error); }
}

/**
 * Replaces the selection. An ID that Beeper does not have now is refused, and nothing changes. `connection`: the one that gave the
 * list to the owner, with the people in it. A choice for an earlier connection or person never counts for a later one, because both can
 * use the same account ID. The last check and the save run under `lock`, so a disconnect in another process cannot come between them.
 */
export async function selectBeeperAccounts(vault: BeeperVault, ids: readonly string[], fetchImpl: typeof fetch, lock: UnderLock, connection?: string): Promise<number> {
  const before = connected(vault);
  const changed = () => new BeeperSetupError("The Beeper connection changed. Choose the accounts again.");
  if (connection !== undefined && connection.split(".")[0] !== before.connection) throw changed();
  const wanted = new Set(ids);
  // To choose no account needs no answer of Beeper, so the owner can always take the access away.
  let listed: BeeperAccount[] = [];
  if (wanted.size) try { listed = await clientOf(before, fetchImpl).accounts(); } catch (error) { throw ownerWords(error); }
  if (wanted.size && connection !== undefined && choicesOf(before.connection, listed, [])[0]?.connection !== connection) throw new BeeperSetupError("The accounts in Beeper changed. Choose the accounts again.");
  const found = listed.filter((a) => wanted.has(a.id));
  if (found.length !== wanted.size) throw new BeeperSetupError("Beeper does not have one of these accounts now. Nothing changed.");
  const accounts = found.map(({ id, network, user, named, userId }) => {
    if (userId === null) throw new BeeperSetupError("Beeper does not say who uses one of these accounts. Nothing changed.");
    return { id, network, user, named, userId };
  });
  lock(() => {
    const current = connected(vault);
    if (current.connection !== before.connection) throw changed();
    vault.save({ ...current, accounts });
  });
  return found.length;
}

/**
 * Removes the connection and every Allow rule for Beeper, wherever it was made. Deny and Ask rules stay.
 * It also ends every open request for Beeper, which clears the stored content. All of them belong to this connection or an earlier one.
 * The rules and the requests go first, each with an audit entry, and the credential file goes last, in one transaction. When it fails, the connection stays too.
 */
export function disconnectBeeper(o: { vault: BeeperVault; end: EndConnection; pending: Pick<PendingStore, "listOpen" | "deny">; audit: Pick<AuditLog, "append">; now: () => Date }): { rules: number } {
  // It throws when Warden cannot tell, or when another database started the connection. Only that database can end it and its rules.
  o.vault.present();
  const rules = o.end("beeper_disconnected", () => {
    for (const request of o.pending.listOpen("beeper")) {
      const denied = o.pending.deny(request.id, request.items.map((item) => item.resource));
      if (!denied.length) continue;
      o.audit.append({ ts: o.now().toISOString(), agent: request.agent, tool: "owner_decision", question: request.question, purpose: request.purpose, task_id: request.task_id, jev: null,
        items: denied.map((resource) => ({ resource, rule: "beeper disconnected", decision: "deny" as const, approval: "deny" as const, outcome: "denied", delivered_count: 0 })),
        approval_path: "owner", weak: false, status: "decision_recorded", request_id: request.id, source: "beeper", note: "beeper_disconnected" });
    }
    o.vault.remove();
  });
  return { rules };
}
