import { parseBeeperChat } from "../beeper/uri.js";
import type { SqlDatabase } from "../ports/sql.js";
import type { AuditLog, RuleSnapshot } from "../audit.js";
import type { DriveOptIn, RuleOperation, WriteRuleOperation } from "../messages/types.js";
import type { RuleRow, RuleStore } from "../rules.js";
import type { RuleDecision } from "../types.js";
import { ACCOUNT_SCOPE } from "../messages/email/uri.js";
import { SUPERLIST_RULE_OPERATIONS } from "../superlist/hosted/types.js";
import { INBOX, listIdOf } from "../superlist/types.js";
import { ruleAgent, takesOperation } from "./targets.js";
import { RULE_OPERATIONS, RuleChangedError } from "../rules.js";
import { removalVersions, type VaultDefaultOf } from "./pages/rules.js";

export const AGENT_PATTERN = /^(?:\*|[a-z0-9][a-z0-9_-]{0,63})$/;
const DECISIONS = new Set<string>(["allow", "ask", "deny"]);
const OPERATIONS = new Set<string>(RULE_OPERATIONS);
const MAX_NOTE = 200;

type Write = WriteRuleOperation | DriveOptIn;
/** The write operations of one source, and where an allow for a write may sit. */
export interface SourceWrites {
  /** The name in error text, such as "Notion". */
  label: string;
  writes: ReadonlySet<Write>;
  /** A write allow skips the owner's question, so it must name one exact target. */
  writeAllowOn: (resource: string) => boolean;
  /** The error when an allow for a write names a wider target. */
  writeAllowError: string;
  /** The writes that always ask. Only a Deny or an Ask can name them. `denyOnly`: only a Deny. */
  neverAllow?: { operations: ReadonlySet<Write>; error: string; denyOnly?: true };
  /** false: the source has no digest, so a digest rule means nothing. */
  digest: boolean;
  /** Every operation that a rule can name, when the source has fewer than the others. A rule on another one has no effect. */
  only?: readonly string[];
}

/**
 * Shared connector prep: one map from source to its write operations. A source is the part of the resource before the
 * first ':' (notion:page:<id> is "notion"). A source that is not in the map has no write operations.
 * Notion, Google Calendar, Google Drive, Gmail, Superlist and Beeper each keep their own limits here, never a text union.
 */
export const SOURCE_WRITES: Readonly<Record<string, SourceWrites>> = Object.freeze({
  notion: {
    label: "Notion", writes: new Set<WriteRuleOperation>(["create", "update", "move", "comment", "delete"]),
    writeAllowOn: (resource: string) => /^notion:(?:page|database):/.test(resource),
    writeAllowError: "A change can be allowed only for one Notion page or database. Choose the page.", digest: true,
    neverAllow: { operations: new Set<WriteRuleOperation>(["delete"]), error: "Warden always asks before an agent deletes a Notion page. Choose Deny or Ask." },
  },
  gcal: {
    label: "Google Calendar", writes: new Set<WriteRuleOperation>(["create"]),
    writeAllowOn: (resource: string) => /^gcal:calendar:[A-Za-z0-9._%+#@-]{1,254}$/.test(resource),
    writeAllowError: "To let an agent add events without asking you, choose one calendar.", digest: false,
  },
  gdrive: {
    label: "Google Drive", writes: new Set<WriteRuleOperation>(["create", "update", "move"]),
    writeAllowOn: (resource: string) => /^gdrive:folder:[A-Za-z0-9_-]{1,200}$/.test(resource),
    writeAllowError: "To let an agent change files without asking you, choose one Drive folder.", digest: false,
  },
  // "create" is a draft. A send is no rule operation, so no rule can allow it.
  beeper: {
    label: "Beeper", writes: new Set<WriteRuleOperation>(["create"]),
    writeAllowOn: (resource: string) => parseBeeperChat(resource) !== null,
    writeAllowError: "An Allow rule for drafts needs one Beeper chat. A new draft needs no approval, unless an Ask rule for drafts covers it.", digest: false,
  },
  // Warden can add a task and nothing else (SuperlistPolicy.create). The hosted service itself refuses an Allow while Write is off.
  superlist: {
    label: "Superlist", writes: new Set<WriteRuleOperation>(["create"]),
    writeAllowOn: (resource: string) => resource === INBOX || listIdOf(resource) !== null,
    writeAllowError: "To let an agent add tasks without asking you, choose one Superlist list or the inbox.", digest: false, only: SUPERLIST_RULE_OPERATIONS,
  },
  // A new draft needs no approval by default, so no rule has to allow it. An Ask rule for drafts makes Warden ask before each one, and
  // a Deny blocks it (GmailWritePolicy). Hosted Warden asks for each other change of Gmail, so no rule there can name one.
  email: {
    label: "Gmail", writes: new Set<WriteRuleOperation>(["create"]), writeAllowOn: () => false,
    writeAllowError: "A new Gmail draft needs no Allow rule. Choose Deny or Ask.", digest: true,
  },
});

/**
 * What only self-hosted Warden can write. The hosted service cannot, so SOURCE_WRITES is the default.
 * Superlist: it can also add a task (SuperlistPolicy.create).
 * Calendar: it can also change an event that exists already (CalendarEditPolicy). No rule allows a deletion, and an Allow for a
 * change counts only for an event without guests.
 * Drive: it can also move a file to the trash, restore it and copy it (DriveEditPolicy). "delete" is the move to the trash. An Ask
 * there would close the folder for each other kind of request (DrivePolicy) and change nothing for the trash, so only a Deny can
 * name it. "copy" and "restore" are opt-ins: without an Allow for them on the exact folder, Warden asks.
 * Gmail: a rule can also name each other change of drafts, labels and Trash. In email rules, create and update act on drafts,
 * move acts on labels, and delete covers Trash and the deletion of a draft. No operation names a send. Only a rule on one exact
 * account can allow a write. A new draft needs no rule. Only an Ask for "create" asks before one, and a Deny blocks it (GmailWritePolicy).
 */
export const SELF_HOSTED_WRITES: Readonly<Record<string, SourceWrites>> = Object.freeze({
  ...SOURCE_WRITES,
  superlist: {
    label: "Superlist", writes: new Set<WriteRuleOperation>(["create"]),
    writeAllowOn: (resource: string) => resource === INBOX || listIdOf(resource) !== null,
    writeAllowError: "To let an agent add tasks without asking you, choose one Superlist list or the inbox.", digest: false,
  },
  gcal: {
    ...SOURCE_WRITES.gcal!, writes: new Set<WriteRuleOperation>(["create", "update", "delete"]),
    writeAllowError: "To let an agent add or change events without asking you, choose one calendar.",
    neverAllow: { operations: new Set<WriteRuleOperation>(["delete"]), error: "Warden always asks before an agent deletes an event. Choose Deny or Ask." },
  },
  gdrive: {
    ...SOURCE_WRITES.gdrive!, writes: new Set<Write>(["create", "update", "move", "delete", "copy", "restore"]),
    neverAllow: { operations: new Set<WriteRuleOperation>(["delete"]), denyOnly: true, error: "Warden always asks before an agent moves a Drive file to the trash. Choose Deny." },
  },
  email: {
    label: "Gmail", writes: new Set<WriteRuleOperation>(["create", "update", "move", "delete"]),
    writeAllowOn: (resource: string) => ACCOUNT_SCOPE.test(resource),
    writeAllowError: "To let an agent change drafts or labels without asking you, choose one email account.", digest: true,
    neverAllow: { operations: new Set<WriteRuleOperation>(["delete"]), error: "Warden always asks before an agent deletes a draft or moves an email to Trash. Choose Deny or Ask." },
  },
});

/** Every write operation that some source has, also only in self-hosted Warden. */
const WRITES = new Set<string>(Object.values(SELF_HOSTED_WRITES).flatMap((s) => [...s.writes]));
export const isWriteOperation = (op?: string): boolean => op !== undefined && WRITES.has(op);

/** The map entry for a resource, or null. Own keys only, so "constructor:" or "__proto__:" finds nothing. */
export function sourceWritesOf(resource: string, sources = SOURCE_WRITES): SourceWrites | null {
  const source = /^([a-z][a-z0-9_-]{0,31}):/.exec(resource)?.[1];
  return source && Object.hasOwn(sources, source) ? sources[source]! : null;
}

/** The write operations that rules on this resource may name. None for an unknown source. */
export function writeOperationsOf(resource: string): ReadonlySet<Write> {
  return sourceWritesOf(resource)?.writes ?? new Set();
}

export function checkWriteRule(resource: string, operation: string, decision: string, sources = SOURCE_WRITES): void {
  const entry = sourceWritesOf(resource, sources);
  if (entry?.only && !entry.only.includes(operation)) throw new RuleInputError(`${entry.label} rules can limit only searching, opening and reading, or adding tasks.`);
  if (operation === "digest" && entry && !entry.digest) throw new RuleInputError(`${entry.label} has no digest. Choose another kind of request.`);
  if (!isWriteOperation(operation)) return;
  if (!entry?.writes.has(operation as Write)) {
    // The text does not name Beeper: hosted Warden shows it too, and it has no Beeper.
    const owners = Object.values(sources).filter((s) => s !== SOURCE_WRITES.beeper && s.writes.has(operation as Write)).map((s) => s.label);
    // The hosted service has no source for a copy or a restore.
    if (!owners.length) throw new RuleInputError("Choose one kind of request, or any.");
    const names = owners.length > 1 ? `${owners.slice(0, -1).join(", ")} and ${owners.at(-1)}` : owners[0];
    throw new RuleInputError(`Only ${names} rules can limit changes of this kind.`);
  }
  if ((decision === "allow" || decision === "ask" && entry.neverAllow?.denyOnly) && entry.neverAllow?.operations.has(operation as Write)) throw new RuleInputError(entry.neverAllow.error);
  if (decision === "allow" && !entry.writeAllowOn(resource)) throw new RuleInputError(entry.writeAllowError);
}

export interface RuleInput {
  agent: string;
  decision: string;
  operation: string;
  note: string;
  /** The owner answered the question about full Drive access. Only RuleChanges.update reads it. */
  confirmedDrive?: boolean;
  /**
   * The connection counter that the page of this form took, or the approval request of its link. Self-hosted: an allow rule must
   * not come from before the last start or end of its connection (src/runtime/disconnect.ts). Hosted: absent.
   */
  opened?: string;
}

export class RuleInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuleInputError";
  }
}

/** This update turns on full Drive access, and the owner did not answer its question. Nothing changed. */
export class FullDriveUnconfirmedError extends Error {
  constructor() {
    super("This change turns on full Drive access. It needs the confirmation of the owner.");
    this.name = "FullDriveUnconfirmedError";
  }
}

function snapshot(row: RuleRow): RuleSnapshot {
  return { agent: row.agent, resource: row.resource, operation: row.operation, decision: row.decision, source: row.source, note: row.note };
}

export function checkRuleInput(resource: string, input: RuleInput, sources = SOURCE_WRITES): { agent: string; decision: RuleDecision; operation: RuleOperation; note: string | null } {
  const agent = ruleAgent(input.agent);
  if (!AGENT_PATTERN.test(agent)) throw new RuleInputError("Choose an agent from the list.");
  if (!DECISIONS.has(input.decision)) throw new RuleInputError("Choose what Warden does: allow, deny or ask.");
  const operation = input.operation || "*";
  if (!OPERATIONS.has(operation)) throw new RuleInputError("Choose one kind of request, or any.");
  if (operation !== "*" && !takesOperation(resource)) throw new RuleInputError("Only email, WhatsApp, Granola, Notion, Superlist, calendar and Google Drive rules can limit the kind of request.");
  // Warden never stores 'primary' as a calendar ID. Agent calls use the real ID, so such a rule would never match.
  if (/^gcal:(?:calendar|event):primary(?::|$)/i.test(resource)) throw new RuleInputError("Choose the calendar by its name or ID, not 'primary'.");
  checkWriteRule(resource, operation, input.decision, sources);
  const note = input.note.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (note.length > MAX_NOTE) throw new RuleInputError(`Keep the note to ${MAX_NOTE} characters or less.`);
  return { agent, decision: input.decision as RuleDecision, operation: operation as RuleOperation, note: note || null };
}

/**
 * The agent that gets full Drive access from this rule: Allow for any kind of request on all of Drive. Another rule gives
 * undefined. It reads the checked values, because an empty kind of request also means any kind.
 * `before`: the rule that this one replaces. Access that is already on for the same agent is not new.
 */
export function newFullDriveAgent(resource: string, input: RuleInput, before?: RuleRow): string | undefined {
  if (resource !== "gdrive:*") return undefined;
  // RuleChanges checks the operation again with the sources of this Warden. Here a self-hosted operation is no error.
  const { agent, decision, operation } = checkRuleInput(resource, input, SELF_HOSTED_WRITES);
  if (decision !== "allow" || operation !== "*") return undefined;
  return before?.decision === "allow" && before.operation === "*" && before.agent === agent ? undefined : agent;
}

/**
 * the web app is the only place that changes rules.
 * Each change and its audit entry commit in one transaction.
 */
export class RuleChanges {
  constructor(private readonly db: SqlDatabase, private readonly rules: RuleStore, private readonly audit: AuditLog,
    private readonly now: () => Date = () => new Date(), private readonly vaultDefault?: VaultDefaultOf,
    /** The writes that rules can name. Self-hosted: SELF_HOSTED_WRITES. */
    private readonly sources = SOURCE_WRITES,
    /** Why an allow rule on this target cannot be saved now, such as a disconnected integration. undefined: it can. Absent: no such check. */
    private readonly allowRefusal?: (resource: string, opened?: string) => string | undefined) {}

  /** Runs inside the transaction of the change, so a disconnect of another process is before it or after it, never between. */
  private checkAllow(resource: string, decision: RuleDecision, opened?: string): void {
    const refusal = decision === "allow" ? this.allowRefusal?.(resource, opened) : undefined;
    if (refusal !== undefined) throw new RuleInputError(refusal);
  }

  create(resource: string, input: RuleInput): RuleRow {
    const value = checkRuleInput(resource, input, this.sources);
    return this.db.transaction(() => {
      this.checkAllow(resource, value.decision, input.opened);
      const row = this.rules.createOwnerRule(value.agent, resource, value.decision, value.operation, value.note);
      this.log("create", row.id, undefined, row);
      return row;
    }).immediate();
  }

  /**
   * The commit compares with the rule as it is now, because another request can change it after the form was checked.
   * `confirmedDrive` is in the input, so an adapter that gives only (id, input) keeps it. Without it, the update is refused.
   */
  update(id: number, input: RuleInput): RuleRow | undefined {
    return this.db.transaction(() => {
      const before = this.rules.get(id);
      if (!before || before.source !== "owner") return undefined;
      if (input.confirmedDrive !== true && newFullDriveAgent(before.resource, input, before) !== undefined) throw new FullDriveUnconfirmedError();
      const value = checkRuleInput(before.resource, input, this.sources);
      this.checkAllow(before.resource, value.decision, input.opened);
      const row = this.rules.updateOwnerRule(id, value);
      if (row) this.log("update", id, before, row);
      return row;
    }).immediate();
  }

  /** Owner rules and old grants can both go. `version` (removalVersions): the rule and the effect of its removal must still have it, in this same transaction. */
  remove(id: number, version?: string): boolean {
    return this.db.transaction(() => {
      const before = this.rules.get(id);
      if (before && version !== undefined && removalVersions(this.rules.list(), this.vaultDefault)(before) !== version) throw new RuleChangedError();
      if (!before || !this.rules.remove(id)) return false;
      this.log("delete", id, before, undefined);
      return true;
    }).immediate();
  }

  /**
   * Deletes every allow rule whose target matches: owner rules and old grants, for each agent and operation. Deny and ask rules
   * stay. Each deleted rule has its own audit entry with `note`. It returns the number of deleted rules.
   */
  removeAllows(matches: (resource: string) => boolean, note: string): number {
    return this.db.transaction(() => {
      const rows = this.rules.list().filter((row) => row.decision === "allow" && matches(row.resource));
      for (const row of rows) {
        if (!this.rules.remove(row.id)) throw new Error("A rule could not be removed.");
        this.log("delete", row.id, row, undefined, note);
      }
      return rows.length;
    }).immediate();
  }

  private log(action: "create" | "update" | "delete", id: number, before: RuleRow | undefined, after: RuleRow | undefined, note?: string): void {
    this.audit.append({
      ts: this.now().toISOString(), agent: "owner", tool: "rule_change", question: null, purpose: null, task_id: null, jev: null,
      items: [], approval_path: "owner", weak: false, status: `rule_${action}d`, request_id: null,
      rule: { action, id, ...(before ? { before: snapshot(before) } : {}), ...(after ? { after: snapshot(after) } : {}) },
      ...(note !== undefined ? { note } : {}),
    });
  }
}
