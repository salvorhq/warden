/**
 * The one way to end a connection of self-hosted Warden, and the rule that an "Always allow" rule needs a connected
 * integration. Every change of stored credentials goes through this file: the CLI commands and the CredentialStore port.
 * Beeper keeps its own vault, and src/runtime/beeper.ts gives each start and each end of its connection to startBeeper and endBeeper.
 * A disconnect and a sign-in to another workspace or Superlist account both end a connection, and its allow rules go with it.
 * For Superlist, its open requests close too, and the content of every request on it goes (PendingStore.closeAll).
 *
 * The credentials are files and the rules are in SQLite, so no transaction covers both. Two orders make a crash safe:
 * - A connection ends in one transaction: the rules go, then the credential file as the last step before the commit. A crash
 *   before the file goes changes nothing. A crash after it leaves old rules without a connection, and they allow nothing.
 * - A new connection starts only when no old one is stored. The old rules go first, in a transaction of their own, and only
 *   then the credentials are saved. Another workspace is the end of one connection and the start of the next.
 * A rule change reads the connection state under the same write lock (RuleChanges), so no allow rule can appear without a connection.
 *
 * Google also needs a revocation, which no lock can cover. google_disconnects names the disconnect that started, and it stays
 * until that disconnect finishes. Until then the account keeps its rules, and no new Google sign-in can take them over.
 *
 * One counter in the database counts each start and each end of a connection. A page and a tool call take the counter before they
 * read a connection (connectionMark). A form or an approval request with an older number cannot save an allow rule (allowRefusal).
 */
import { randomUUID } from "node:crypto";
import type { App } from "../app.js";
import type { ConnectionRecord } from "../beeper/credentials.js";
import { ACCOUNT_SCOPE, EMAIL_MESSAGE_URI, EMAIL_THREAD_URI } from "../messages/email/uri.js";
import type { CredentialRef } from "../ports/credentials.js";
import type { TokenSet } from "../google/oauth.js";
import type { SuperlistCredentials } from "../superlist/credentials.js";
import { RuleChanges } from "../web/rule-changes.js";

type FilesApp = Pick<App, "emailAccounts" | "googleTokens" | "notionVault" | "granolaVault" | "superlistVault">;
type RemovalApp = FilesApp & Pick<App, "db" | "rules" | "audit" | "pending">;
type StateApp = FilesApp & Pick<App, "db" | "profile" | "notionStatus" | "granolaStatus" | "superlistStatus" | "whatsappSetUp" | "beeper">;

const NAME = { google: "Google", notion: "Notion", granola: "Granola", superlist: "Superlist", whatsapp: "WhatsApp", beeper: "Beeper" } as const;

/** The integration of a rule target. undefined: a target of no integration, or of several (a label, a vault item, '*'). */
function integrationOf(resource: string): keyof typeof NAME | undefined {
  switch (/^([a-z]+):/.exec(resource)?.[1]) {
    // Gmail, Google Calendar and Google Drive share one sign-in.
    case "email": case "gcal": case "gdrive": return "google";
    case "notion": return "notion";
    case "granola": return "granola";
    case "superlist": return "superlist";
    case "whatsapp": return "whatsapp";
    case "beeper": return "beeper";
    default: return undefined;
  }
}

/** The Google account that a target names by its ID. Only email targets can name one. Calendar and Drive targets never do. */
const accountOf = (resource: string): string | undefined =>
  (ACCOUNT_SCOPE.exec(resource) ?? EMAIL_MESSAGE_URI.exec(resource) ?? EMAIL_THREAD_URI.exec(resource))?.[1];

const vaultOf = (app: FilesApp, provider: "notion" | "granola" | "superlist") => ({ notion: app.notionVault, granola: app.granolaVault, superlist: app.superlistVault })[provider];

/** The credentials file is there. False only when it is confirmed absent. It throws when Warden cannot tell. */
function stored(app: FilesApp, ref: CredentialRef): boolean {
  try {
    return ref.provider === "google" ? app.googleTokens.present(ref.account) : vaultOf(app, ref.provider).present();
  } catch (error) {
    throw unreadable(ref, error);
  }
}
const unreadable = (ref: CredentialRef, error: unknown) =>
  new Error(`Warden cannot access the ${NAME[ref.provider]} credential files (${(error as { code?: string }).code ?? "error"}). Nothing was changed. Check the permissions of the folder and try again.`);

/** The account or the integration has its credentials. A file that Warden cannot access still counts as connected. */
function connected(app: FilesApp, ref: CredentialRef): boolean {
  if (ref.provider === "google" && !app.emailAccounts.get(ref.account)) return false;
  try { return stored(app, ref); } catch { return true; }
}

/**
 * Local only: the hosted schema has no such tables.
 * integration_changes: the number of the last start or end of a connection, for each integration ("notion") and each Google
 * account ("google:work"). One counter gives all numbers. "google" changes when no other Google account is connected.
 * Beeper has two more kinds of row: the last end ("beeper_ended"), and the start of each connection ("beeper:<connection ID>"). See beeperRecord.
 * google_disconnects: a disconnect that started and did not finish. The random ID binds it to one connection, because a later
 * connection can have the same account ID.
 * superlist_ended: the random ID of each Superlist connection that ended. No later connection can use it (endedConnection).
 */
function tables(app: Pick<App, "db">): App["db"] {
  return app.db.exec(`CREATE TABLE IF NOT EXISTS integration_changes (integration TEXT PRIMARY KEY, change INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS google_disconnects (account TEXT PRIMARY KEY, id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS superlist_ended (connection TEXT PRIMARY KEY)`);
}
const changeOf = (app: Pick<App, "db">, key: string): number =>
  (tables(app).prepare("SELECT change FROM integration_changes WHERE integration = ?").get(key) as { change: number } | undefined)?.change ?? 0;

/**
 * The counter now (RuleInput.opened). A page or a tool call takes it BEFORE it reads a connection. A removal that is not
 * committed yet, or that comes later, then has a higher number. It is one read and never waits for a writer.
 */
export function connectionMark(db: App["db"]): string {
  try {
    return String((db.prepare("SELECT COALESCE(MAX(change), 0) AS mark FROM integration_changes").get() as { mark: number }).mark);
  } catch (error) {
    // No connection has started or ended yet.
    if (/no such table/.test((error as Error).message)) return "0";
    throw error;
  }
}
/** A mark that this database never gave, or none, is before every change. */
function changedSince(app: Pick<App, "db">, keys: string[], opened: string): boolean {
  const seen = /^\d{1,15}$/.test(opened) && Number(opened) <= Number(connectionMark(app.db)) ? Number(opened) : 0;
  return keys.some((key) => changeOf(app, key) > seen);
}
const startedDisconnect = (app: Pick<App, "db">, account: string): string | undefined =>
  (tables(app).prepare("SELECT id FROM google_disconnects WHERE account = ?").get(account) as { id: string } | undefined)?.id;

/** What belongs to one connection now: its keys in integration_changes, and its rule targets. */
function scopeOf(app: FilesApp, ref: CredentialRef): { keys: string[]; owns: (resource: string) => boolean } {
  if (ref.provider !== "google") return { keys: [ref.provider], owns: (resource) => integrationOf(resource) === ref.provider };
  // Another connected Google account can still use a rule that names no account. Without one, no Google rule has a use.
  const shared = app.emailAccounts.list().some(({ id }) => id !== ref.account && connected(app, { provider: "google", account: id }));
  return { keys: [`google:${ref.account}`, ...(shared ? [] : ["google"])],
    owns: (resource) => integrationOf(resource) === "google" && (!shared || accountOf(resource) === ref.account) };
}

/** Counts the start or the end of a connection. The caller holds the transaction. */
function recordChange(app: RemovalApp, ref: CredentialRef): void { countChange(app, scopeOf(app, ref).keys); }
function countChange(app: Pick<App, "db">, keys: string[]): void {
  const next = Number(connectionMark(tables(app))) + 1;
  for (const key of keys) app.db.prepare("INSERT OR REPLACE INTO integration_changes VALUES (?, ?)").run(key, next);
}

/** Deletes the allow rules of a connection that ends, and counts the change. The caller holds the transaction. */
function takeAllows(app: RemovalApp, ref: CredentialRef, note: string): number {
  recordChange(app, ref);
  if (ref.provider === "google") app.db.prepare("DELETE FROM google_disconnects WHERE account = ?").run(ref.account);
  return new RuleChanges(app.db, app.rules, app.audit).removeAllows(scopeOf(app, ref).owns, note);
}

/**
 * One transaction under the write lock. Its commit waits for the disk: with the default of SQLite in WAL mode, a power loss
 * can undo the last commits, and new credentials would then meet the old rules. On macOS, a normal fsync leaves the data in the
 * cache of the drive, so fullfsync is also on. Other systems ignore it. Never call it inside a transaction.
 */
function durably<T>(app: Pick<App, "db">, work: () => T): T {
  const before = app.db.pragma("synchronous", { simple: true }) as number;
  const fullfsync = app.db.pragma("fullfsync", { simple: true }) as number;
  try {
    app.db.pragma("fullfsync = ON");
    app.db.pragma("synchronous = FULL");
    return app.db.transaction(work).immediate();
  } finally {
    app.db.pragma(`fullfsync = ${fullfsync}`);
    app.db.pragma(`synchronous = ${before}`);
  }
}

/** Gets the number of Superlist requests that an ended connection closed. The transaction can still roll back, so use it only after the call returns. */
type Closed = (requests: number) => void;

/**
 * Ends a connection. The caller holds the transaction and does nothing after it: the credential file goes last.
 * SuperlistFlow checks the sign-in and stores a request in one transaction too. So a request is there before this and closes,
 * or it finds no sign-in and is not stored.
 */
function endConnection(app: RemovalApp, ref: CredentialRef, note: string, closed?: Closed): number {
  const deleted = takeAllows(app, ref, note);
  if (ref.provider === "superlist") {
    let old: SuperlistCredentials | null = null;
    try { old = app.superlistVault.load(); } catch { /* A file that Warden cannot read names no connection, and it can still go. */ }
    if (old?.connection) tables(app).prepare("INSERT OR IGNORE INTO superlist_ended VALUES (?)").run(old.connection);
    const requests = app.pending.closeAll("superlist:", "superlist");
    closed?.(requests);
  }
  if (ref.provider === "google") {
    app.emailAccounts.remove(ref.account);
    app.googleTokens.remove(ref.account);
  } else vaultOf(app, ref.provider).remove();
  return deleted;
}

/**
 * Removes the stored credentials of an integration and its allow rules. It returns the number of deleted rules. Deny and ask
 * rules stay. When the credentials cannot be deleted, nothing changes and the owner can run the disconnect again.
 * Another connected Google account keeps the rules that name no account.
 */
export function disconnectIntegration(app: RemovalApp, ref: CredentialRef, closed?: Closed): number {
  return durably(app, () => {
    stored(app, ref);
    return endConnection(app, ref, `${NAME[ref.provider]} was disconnected`, closed);
  });
}

/**
 * disconnectIntegration for a Google account, with `revoke` for the grant at Google. A failed revocation or a crash keeps the
 * account, its token and its rules, and the owner runs the disconnect again. A disconnect that finishes after its connection is
 * gone changes nothing, also when a new connection has the same account ID.
 * A damaged token file names no grant, so there is nothing to revoke. The disconnect still finishes: otherwise an earlier
 * disconnect that failed would stop every new Google sign-in. `damaged` tells the caller that the access at Google can remain.
 */
export async function disconnectGoogle(app: RemovalApp, account: string, revoke: (tokens: TokenSet | null) => Promise<void>): Promise<{ deleted: number; damaged: boolean }> {
  const ref: CredentialRef = { provider: "google", account };
  const { id, tokens } = durably(app, () => {
    let tokens: TokenSet | "damaged" | null;
    try { tokens = app.googleTokens.previous(account); } catch (error) { throw unreadable(ref, error); }
    // A second run continues the disconnect that already started.
    tables(app).prepare("INSERT OR IGNORE INTO google_disconnects VALUES (?, ?)").run(account, randomUUID());
    return { id: startedDisconnect(app, account), tokens };
  });
  const damaged = tokens === "damaged";
  if (tokens !== "damaged") await revoke(tokens);
  const deleted = durably(app, () => {
    if (startedDisconnect(app, account) !== id) throw new Error(`Another command already disconnected the Google account "${account}". This command changed no account and no rule. Run warden google list.`);
    stored(app, ref);
    return endConnection(app, ref, "Google was disconnected");
  });
  return { deleted, damaged };
}

/**
 * Why new credentials do not continue the stored connection, or undefined. It throws when Warden cannot access the files, so
 * a temporary failure is never a removal. It also throws while a Google disconnect is not finished, and for Superlist credentials
 * that have the connection ID of another connection. A command can call it before a sign-in, to fail early.
 */
export function endedConnection(app: RemovalApp, ref: CredentialRef, value?: unknown): string | undefined {
  const left = `Left from an earlier connection to ${NAME[ref.provider]}`;
  if (ref.provider === "google") {
    const continues = stored(app, ref) && app.emailAccounts.get(ref.account) !== undefined;
    // An unfinished disconnect still has its rules. A new sign-in must not take them over.
    const open = app.emailAccounts.list().find(({ id }) => (!continues || id === ref.account)
      && startedDisconnect(app, id) !== undefined && connected(app, { provider: "google", account: id }));
    if (open) throw new Error(`The disconnect of the Google account "${open.id}" did not finish. Run warden google disconnect ${open.id} first, then sign in again.`);
    return continues ? undefined : left;
  }
  if (ref.provider === "superlist") {
    let old: ReturnType<App["superlistVault"]["previous"]>;
    try { old = app.superlistVault.previous(); } catch (error) { throw unreadable(ref, error); }
    // A sign-in gets the connection ID of the stored one only when Superlist proves the same account (connectSuperlist).
    const next = value as Partial<SuperlistCredentials> | null | undefined;
    const reused = old !== null && old !== "damaged" && old.connection && old.connection === next?.connection ? old : undefined;
    // Without an account, only the same grant (the same refresh token) shows that the account did not change.
    if (reused && reused.resource === next?.resource && reused.account === next.account
      && (reused.account || reused.tokens.refresh_token === next.tokens?.refresh_token)) return undefined;
    // An operation that runs checks only the connection ID (boundTo). With a reused ID it would continue in another account.
    if (reused || (next?.connection && tables(app).prepare("SELECT 1 FROM superlist_ended WHERE connection = ?").get(next.connection))) {
      throw new Error("These Superlist credentials have the connection ID of another connection, so Warden did not store them. Nothing was changed. Run warden superlist connect.");
    }
    return old === null ? left : "Superlist was connected again, and the account is not confirmed as the same one";
  }
  let old: ReturnType<App["notionVault"]["previous"]> | ReturnType<App["granolaVault"]["previous"]>;
  try { old = vaultOf(app, ref.provider).previous(); } catch (error) { throw unreadable(ref, error); }
  if (old === null) return left;
  // A damaged file names no workspace, so nothing confirms that the workspace is the same. Neither does an ID on one side only.
  const before = old === "damaged" ? undefined : old.workspace?.id ?? null;
  const after = (value as { workspace?: { id?: unknown } | null } | null | undefined)?.workspace?.id ?? null;
  return before === after ? undefined : `${NAME[ref.provider]} was connected again, and the workspace is not confirmed as the same one`;
}

/** One connection of a Google account, as a reconsent saw it before the sign-in: the change of the account and its address. */
export interface GoogleConnection { address: string; change: number }
export const googleConnection = (app: Pick<App, "db">, { id, address }: { id: string; address: string }): GoogleConnection =>
  ({ address, change: changeOf(app, `google:${id}`) });

/**
 * New tokens for a Google account that is connected. An account ID proves no identity: another command can disconnect the account
 * and connect another one with the same ID. A reconsent knows the address that signed in, and names the connection of its start (`from`).
 * A caller without it, such as the credential port, can only change the tokens of the same grant (the same refresh token).
 */
function checkGoogleIdentity(app: RemovalApp, account: string, value: unknown, from?: GoogleConnection): void {
  if (from) {
    if (app.emailAccounts.get(account)?.address === from.address && changeOf(app, `google:${account}`) === from.change) return;
    throw new Error(`The Google account "${account}" was disconnected or connected again during this sign-in, so Warden did not store it. Run warden google list.`);
  }
  let grant: string | undefined;
  try { grant = app.googleTokens.load(account)?.refresh_token; } catch { /* A damaged file names no grant. */ }
  if (grant === undefined || grant !== (value as Partial<TokenSet> | null | undefined)?.refresh_token) {
    throw new Error(`Warden cannot confirm that these tokens are for the same Google account "${account}". Nothing was changed. Run warden google reconsent ${account}.`);
  }
}

/**
 * Stores new credentials with `save`. When they do not continue the stored connection, that connection and its allow rules go
 * first: after a disconnect, and for another workspace or Superlist account. A repeated sign-in and a token change keep the rules. When the save
 * then fails, the integration is not connected. It returns the number of deleted rules. `from`: the connection that a Google
 * reconsent continues.
 */
export function replaceCredentials(app: RemovalApp, ref: CredentialRef, value: unknown, save: () => void, from?: GoogleConnection, closed?: Closed): number {
  const key = ref.provider === "google" ? `google:${ref.account}` : ref.provider;
  let deleted = 0;
  let change = 0;
  const note = durably(app, () => {
    if (from && ref.provider === "google") checkGoogleIdentity(app, ref.account, value, from);
    const ended = endedConnection(app, ref, value);
    if (ended === undefined) {
      if (!from && ref.provider === "google") checkGoogleIdentity(app, ref.account, value);
      save();
      return undefined;
    }
    deleted = ref.provider === "google" ? takeAllows(app, ref, ended) : endConnection(app, ref, ended, closed);
    change = changeOf(app, key);
    return ended;
  });
  if (note === undefined) return 0;
  // Other processes can work between two transactions, so each round checks everything again before the connection starts.
  for (;;) {
    const done = durably(app, () => {
      // Another process signed in. Its connection has its own rules.
      if (connected(app, ref) || changeOf(app, key) !== change) throw new Error(`Another sign-in to ${NAME[ref.provider]} finished first, so Warden did not store this one. Connect again.`);
      // It throws while the disconnect of another Google account is not finished.
      endedConnection(app, ref, value);
      // The other Google account can be gone since the last round, also after a crash that brought its rules back. The rules that
      // it shared go in a commit of their own, before the new account can use them.
      const { owns } = scopeOf(app, ref);
      if (app.rules.list().some((row) => row.decision === "allow" && owns(row.resource))) {
        deleted += takeAllows(app, ref, note);
        change = changeOf(app, key);
        return false;
      }
      recordChange(app, ref);
      save();
      return true;
    });
    if (done) return deleted;
  }
}

type RulesApp = Pick<App, "db" | "rules" | "audit"> & { now: () => Date };
const BEEPER_ENDED = "beeper_ended";
const beeperStart = (connection: string): string => `beeper:${connection}`;

/** Counts the end of every Beeper connection until now and deletes their allow rules. `next`: more keys with the same number. The caller holds the transaction. */
function takeBeeperAllows(app: RulesApp, note: string, next: string[] = []): number {
  countChange(app, ["beeper", BEEPER_ENDED, ...next]);
  return new RuleChanges(app.db, app.rules, app.audit, app.now).removeAllows((resource) => integrationOf(resource) === "beeper", note);
}

/**
 * What this database knows about the Beeper connection with this ID (ConnectionRecord). "ended": it did not start after the last end.
 * "unknown": it has no start here, so another database started it. Without an ID: about the last connection of this database. The end
 * needs no ID, so it also counts for a connection that Warden could not read then. It is one read, it creates no table, and it never
 * waits for a writer.
 */
export function beeperRecord(db: { prepare(sql: string): { all(...values: string[]): unknown[] } }, connection?: string): ReturnType<ConnectionRecord> {
  let rows: Array<{ integration: string; change: number }>;
  const start = connection === undefined ? "beeper" : beeperStart(connection);
  try {
    rows = db.prepare("SELECT integration, change FROM integration_changes WHERE integration IN (?, ?)").all(BEEPER_ENDED, start) as typeof rows;
  } catch (error) {
    // No connection has started or ended yet.
    if (/no such table/.test((error as Error).message)) return "unknown";
    throw error;
  }
  const change = (key: string) => rows.find((row) => row.integration === key)?.change;
  const started = change(start);
  if (started === undefined) return "unknown";
  return started <= (change(BEEPER_ENDED) ?? 0) ? "ended" : "live";
}

/** Ends the Beeper connection: its allow rules, then `finish`, which removes the credential file as its last step. It returns the number of deleted rules. */
export function endBeeper(app: RulesApp, note: string, finish: () => void): number {
  return durably(app, () => {
    const deleted = takeBeeperAllows(app, note);
    finish();
    return deleted;
  });
}

/**
 * Starts a Beeper connection. As in replaceCredentials, the allow rules of an earlier connection go first, in a transaction of
 * their own, and only then the credentials are saved. It returns false, and saves nothing, when Beeper is connected already or when
 * another command changed the connection between the two. `connected` reads the vault under the write lock, before any rule goes:
 * a slow command can come here after another command connected, and the rules then belong to that connection.
 * It throws when Warden cannot tell, and then no rule goes.
 * The first transaction already names the new connection, with the number of the end, so it counts as ended until it starts. When the
 * second commit fails after the save, the saved files are then not connected, and this database still knows that they are its own.
 * The save goes before the count. Until the count, files that came back from an ended connection do not stop the save (beeperRecord).
 */
export function startBeeper(app: RulesApp, connection: string, connected: () => boolean, save: () => void): boolean {
  const change = durably(app, () => {
    if (connected()) return undefined;
    takeBeeperAllows(app, "Left from an earlier connection to Beeper", [beeperStart(connection)]);
    return changeOf(app, "beeper");
  });
  if (change === undefined) return false;
  return durably(app, () => {
    if (connected() || changeOf(app, "beeper") !== change) return false;
    save();
    countChange(app, ["beeper", beeperStart(connection)]);
    return true;
  });
}

/**
 * Why an allow rule on this target cannot be saved now, or undefined. Local facts only. An integration with an outage, an
 * ended sign-in or an unreadable file is still connected. Hosted: the host owns the connections, so this gives no reason.
 * `opened`: the connectionMark of the page or the approval request of this rule (RuleInput). No start or end of the connection may
 * follow it. Without it, nothing shows which connection the owner meant, so any earlier change refuses the rule.
 */
export function allowRefusal(app: StateApp, resource: string, opened = ""): string | undefined {
  if (app.profile.hosted) return undefined;
  const integration = integrationOf(resource);
  if (!integration) return undefined;
  const account = accountOf(resource);
  // A status reads a folder without access as "not connected". connected() knows the difference.
  const isConnected = {
    google: () => app.emailAccounts.list().some(({ id }) => (account === undefined || id === account) && connected(app, { provider: "google", account: id })),
    notion: () => app.notionStatus().state !== "not_connected" || connected(app, { provider: "notion" }),
    granola: () => app.granolaStatus().state !== "not_connected" || connected(app, { provider: "granola" }),
    superlist: () => app.superlistStatus().state !== "not_connected" || connected(app, { provider: "superlist" }),
    whatsapp: () => app.whatsappSetUp(),
    beeper: () => app.beeper !== undefined && app.beeper.status().state !== "not_connected",
  }[integration]();
  const name = account === undefined ? NAME[integration] : `The Google account "${account}"`;
  if (isConnected) {
    const keys = account === undefined ? [integration] : [integration, `google:${account}`];
    return changedSince(app, keys, opened)
      ? `The connection to ${NAME[integration]} changed after this page or request was made, so Warden did not save this Always allow rule. Open the Rules page again to add it.` : undefined;
  }
  return `${name} is not connected, so Warden did not save this Always allow rule. Connect it first.`;
}
