import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { AgentRow, AgentStore } from "../agents.js";
import type { AgentSettings, AgentSettingsInput, AgentSettingsSaved } from "../ports/admin.js";
import { AgentSettingsChangedError, AgentSettingsError } from "../ports/admin.js";
import { ApprovalHoldError, approvalHoldSeconds, maxApprovalHold } from "../approval-hold.js";
import { checkSecretFile, filePresent } from "../ports/secret-files.js";
import type { SqlDatabase } from "../ports/sql.js";
import type { RequestOutcomes } from "../request-outcomes.js";
import { statement } from "../store/sqlite/statements.js";
import { addressesOf, parseWebhookUrl, permitted, WebhookUrlError, type ResolveHost } from "./webhook-target.js";

const KEY = "key";
/** The key file and what an interrupted creation can leave. Warden owns no other file in the folder. */
export const isWebhookFile = (name: string): boolean => /^key(\.[a-f0-9]{16}\.tmp)?$/.test(name);

/** The file is there and readable, but it holds no key. Each other error of keyIn is a problem of the access, and the key can be good. */
class DamagedKeyError extends Error {}
const KEY_DAMAGED = "The webhook key is damaged. Keep the file webhooks/key in the Warden data folder, and restore it from a backup. Without a backup, move the file to another folder, and then set each webhook again.";
const KEY_ACCESS = "Warden cannot open its webhook key. The key can still be good, so do not delete it. In the Warden data folder, the account that runs Warden must own webhooks and webhooks/key. Set mode 700 on the folder and mode 600 on the file. Then try again.";

/**
 * The key of the sealed webhooks: 32 bytes in a 0600 file. It is apart from the database, so a copy of the database alone opens no webhook.
 * Two processes can need it at the same time. Each one writes a complete file and links it to the final name. A link never replaces a file,
 * so the first one wins, and the other one reads that key.
 */
function keyIn(dir: string, create: boolean): Buffer {
  const path = join(dir, KEY);
  if (!filePresent(path)) {
    if (!create) throw new Error("The webhook key is missing.");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      const fd = openSync(temporary, "wx", 0o600);
      try { writeSync(fd, `${randomBytes(32).toString("base64")}\n`); fsyncSync(fd); } finally { closeSync(fd); }
      try { linkSync(temporary, path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      const folder = openSync(dir, "r");
      try { fsyncSync(folder); } catch { /* A file system that cannot sync a folder. */ } finally { closeSync(folder); }
    } finally { rmSync(temporary, { force: true }); }
  }
  checkSecretFile(path, { kind: "webhook_key", onBad: "refuse", message: "The webhook key file must use mode 0600." });
  const key = Buffer.from(readFileSync(path, "utf8").trim(), "base64");
  if (key.length !== 32) throw new DamagedKeyError("The webhook key is damaged.");
  return key;
}

/** false only when the file is absent. */
const filePresentOrUnknown = (path: string): boolean => { try { return filePresent(path); } catch { return true; } };

interface Opened { url: string; secret: string }
const aad = (id: string) => Buffer.from(`warden-webhook:${id}`);
function seal(key: Buffer, id: string, value: Opened): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(aad(id));
  const text = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return `v1.${Buffer.concat([iv, cipher.getAuthTag(), text]).toString("base64url")}`;
}
function open(key: Buffer, id: string, sealed: string): Opened {
  if (!sealed.startsWith("v1.")) throw new Error("The webhook is damaged.");
  const data = Buffer.from(sealed.slice(3), "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12), { authTagLength: 16 }).setAAD(aad(id)).setAuthTag(data.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8")) as Opened;
}

/**
 * The state of the settings that a save or a removal belongs to. No part of it is a time. The hash of the token is random for each agent, so a new
 * agent with the same ID gives another value. A new token does too: the owner then loads the page again. Each seal also has its own random part.
 */
const revisionOf = (tokenHash: string, agent: AgentRow, row: WebhookRow | undefined): string =>
  createHash("sha256").update(JSON.stringify([tokenHash, agent.approval_hold_s ?? null, row?.id ?? null, row?.sealed ?? null, row?.allow_private ?? null])).digest("base64url").slice(0, 22);

interface WebhookRow { agent: string; id: string; sealed: string; allow_private: number }

/** Printable ASCII with no space, so a secret passes through each header, file and form unchanged. */
const SECRET = /^[\x21-\x7e]{32,256}$/;
const newSecret = (): string => `whsec_${randomBytes(32).toString("base64url")}`;

/** `v1=` and the HMAC-SHA256 of `<timestamp>.<raw body>`. The key is the UTF-8 text of the whole secret. */
export const signatureOf = (secret: string, timestamp: string, body: Buffer): string =>
  `v1=${createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex")}`;

export interface WebhookTarget { url: URL; secret: string; allowPrivate: boolean }

/** The settings of one agent for its approvals: the short hold and the webhook. Only the owner's surfaces use it: the web app and the local command. */
export class WebhookStore {
  constructor(private readonly deps: { db: SqlDatabase; dir: string; agents: AgentStore; outcomes: RequestOutcomes; now?: () => Date; resolve?: ResolveHost | undefined }) {}

  private row(agent: string): WebhookRow | undefined {
    return statement(this.deps.db, "SELECT agent, id, sealed, allow_private FROM agent_webhooks WHERE agent = ?").get(agent) as WebhookRow | undefined;
  }
  private revision(agent: AgentRow, row: WebhookRow | undefined): string {
    const { token_hash } = statement(this.deps.db, "SELECT token_hash FROM agents WHERE id = ?").get(agent.id) as { token_hash: string };
    return revisionOf(token_hash, agent, row);
  }
  /** null: the key or the row is missing or damaged. */
  private opened(row: WebhookRow): Opened | null {
    try { return open(keyIn(this.deps.dir, false), row.id, row.sealed); } catch { return null; }
  }

  /** The key, or an error that tells the owner how to repair it. No text tells the owner to delete a key. */
  private key(create: boolean): Buffer {
    try { return keyIn(this.deps.dir, create); }
    catch (error) { throw new AgentSettingsError("webhook_url", error instanceof DamagedKeyError ? KEY_DAMAGED : KEY_ACCESS); }
  }

  /** For one attempt. The ID of a webhook stays when its agent gets another ID. undefined: the webhook is gone. null: Warden cannot read it. */
  target(id: string): WebhookTarget | null | undefined {
    const row = statement(this.deps.db, "SELECT agent, id, sealed, allow_private FROM agent_webhooks WHERE id = ?").get(id) as WebhookRow | undefined;
    if (!row) return undefined;
    const value = this.opened(row);
    try { return value && { url: parseWebhookUrl(value.url), secret: value.secret, allowPrivate: row.allow_private === 1 }; } catch { return null; }
  }

  /** The secret is never in the answer. */
  settings(agent: string): AgentSettings | undefined {
    const found = this.deps.agents.get(agent);
    if (!found) return undefined;
    const row = this.row(agent);
    const value = row ? this.opened(row) : null;
    return { hold: found.approval_hold_s ?? null, holdInUse: approvalHoldSeconds(found), maxHold: maxApprovalHold(found),
      webhook: row ? { url: value?.url ?? null, allowPrivate: row.allow_private === 1, readable: value !== null } : null, revision: this.revision(found, row) };
  }

  /**
   * Checks everything, and then stores everything in one transaction. An absent field keeps its value. The lookup of the host comes before the
   * transaction. `authorized` runs after it: a session that ended during the lookup changes nothing. The save is only for the agent and the
   * webhook of its revision: it never changes a new agent with the same ID, and it never brings back a removed webhook.
   */
  async save(agent: string, input: AgentSettingsInput, authorized: () => void | Promise<void> = () => undefined): Promise<AgentSettingsSaved> {
    const before = this.settings(agent);
    if (!before) throw new Error(`Agent "${agent}" does not exist`);
    const revision = input.revision ?? before.revision;
    if (before.revision !== revision) throw new AgentSettingsChangedError();
    const secret = input.webhookSecret === undefined || input.webhookSecret === "" ? undefined : input.webhookSecret;
    if (secret !== undefined && !SECRET.test(secret)) throw new AgentSettingsError("webhook_secret", "Use a secret with 32 to 256 letters, digits or symbols, and no spaces.");
    if (secret !== undefined && input.newSecret) throw new AgentSettingsError("webhook_secret", "Give a secret, or let Warden make one. Do not do both.");
    const address = input.webhookUrl === undefined || input.webhookUrl.trim() === "" ? undefined : input.webhookUrl;
    const touches = address !== undefined || secret !== undefined || input.newSecret === true || input.allowPrivate !== undefined;
    let url: URL | undefined;
    let warning: AgentSettingsSaved["warning"];
    const allowPrivate = input.allowPrivate ?? before.webhook?.allowPrivate ?? false;
    if (touches) {
      if (address === undefined && !before.webhook) {
        // The form always sends its check box. Without a webhook, "off" changes nothing.
        if (secret !== undefined || input.newSecret || input.allowPrivate) throw new AgentSettingsError("webhook_url", "Give a webhook URL first.");
      } else {
        const text = address ?? before.webhook!.url;
        // The key can be the reason. Then a new URL does not help.
        if (text === null && filePresentOrUnknown(join(this.deps.dir, KEY))) this.key(false);
        if (text === null) throw new AgentSettingsError("webhook_url", "Warden cannot read the stored webhook. Give the webhook URL again.");
        try { url = parseWebhookUrl(text); }
        catch (error) { if (error instanceof WebhookUrlError) throw new AgentSettingsError("webhook_url", error.message); throw error; }
        let addresses: string[] | undefined;
        try { addresses = await addressesOf(url, this.deps.resolve); } catch { warning = "host_not_found"; }
        if (addresses && !permitted(addresses, allowPrivate)) {
          throw new AgentSettingsError("webhook_url", permitted(addresses, true) ? "This webhook URL points to a private network address. Use a public address, or allow private network addresses."
            : "Warden does not send to the address of this webhook URL. Use another URL.");
        }
      }
    }
    await authorized();
    return this.deps.db.transaction((): AgentSettingsSaved => {
      this.assertRevision(agent, revision);
      if (input.hold !== undefined) {
        try { this.deps.agents.setApprovalHold(agent, input.hold); }
        catch (error) { if (error instanceof ApprovalHoldError) throw new AgentSettingsError("approval_hold", error.message); throw error; }
      }
      if (!url) return {};
      const key = this.key(true);
      const row = this.row(agent);
      const old = row ? this.opened(row) : null;
      const generated = input.newSecret || secret === undefined && !old ? newSecret() : undefined;
      const value: Opened = { url: url.href, secret: secret ?? generated ?? old!.secret };
      const now = (this.deps.now?.() ?? new Date()).toISOString();
      // Another URL is another webhook: the events of the old one never go to the new one.
      if (row && old?.url === url.href) {
        statement(this.deps.db, "UPDATE agent_webhooks SET sealed = ?, allow_private = ?, updated_at = ? WHERE id = ?").run(seal(key, row.id, value), allowPrivate ? 1 : 0, now, row.id);
      } else {
        if (row) this.drop(row);
        const id = `wh_${randomBytes(18).toString("base64url")}`;
        statement(this.deps.db, "INSERT INTO agent_webhooks (agent, id, sealed, allow_private, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(agent, id, seal(key, id, value), allowPrivate ? 1 : 0, now, now);
      }
      return { ...(generated !== undefined ? { generatedSecret: generated } : {}), ...(warning ? { warning } : {}) };
    }).immediate();
  }

  /** Call it in the transaction of the change. */
  private assertRevision(agent: string, revision: string): void {
    const found = this.deps.agents.get(agent);
    if (!found || this.revision(found, this.row(agent)) !== revision) throw new AgentSettingsChangedError();
  }

  private drop(row: WebhookRow): void {
    this.deps.outcomes.cancel(row.id);
    statement(this.deps.db, "DELETE FROM agent_webhooks WHERE id = ?").run(row.id);
  }

  /** false: the agent has no webhook. `revision`: of the settings that the owner saw. */
  remove(agent: string, revision: string): boolean {
    return this.deps.db.transaction(() => {
      const row = this.row(agent);
      if (!row) return false;
      this.assertRevision(agent, revision);
      this.drop(row);
      return true;
    }).immediate();
  }
}
