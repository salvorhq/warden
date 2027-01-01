/**
 * AdminApi, version 2 (refactor plan, section 4, "Web API" and "CLI to server").
 * The owner's commands on one Warden: agents, rules, approvals, connections, the audit log, trust, the vault and the
 * web token. Each command is async. One command is one transaction on the customer file.
 * The local adapter is src/runtime/local-admin.ts. It runs in the process that owns the file.
 * The web routes call these commands. The CLI moves onto them in Phase 6.
 *
 * No command here takes a customer id. One process serves one customer.
 * No command here is reachable with an agent token: the MCP transport has no route to this interface.
 */
import type { AgentIdentity } from "../agent-clients.js";
import type { AgentRow, ApprovalMode } from "../agents.js";
import type { GranolaStatus, NotionStatus, SuperlistStatus } from "../app.js";
import type { ChainStatus } from "../application/audit-chain.js";
import type { OwnerSummary } from "../application/connector.js";
import type { ApprovedBy } from "../application/lifecycle.js";
import type { AuditPageOptions, AuditRow, AuditVerification, AuditVerifyOptions, ToolChange, TrustChange } from "../audit.js";
import type { BeeperStatus } from "../beeper/manage.js";
import type { CalendarAccess } from "../calendar/accounts.js";
import type { GmailAccess } from "../gmail/accounts.js";
import type { DriveAccess } from "../drive/accounts.js";
import type { EmailAccountRow } from "../messages/email/accounts.js";
import type { CheckResult } from "../messages/types.js";
import type { RequestWaitState } from "../pending.js";
import type { BeeperAdmin } from "./beeper.js";
import type { RuleRow } from "../rules.js";
import type { ItemAnswer, ResourceMeta } from "../types.js";
import type { ToolChangeMode, TrustedUpstream, TrustState } from "../upstream/trust.js";

export interface AgentsAdmin {
  list(): Promise<AgentRow[]>;
  /** The names for the pages, also of removed agents that the host still knows. Default: the agents of list(). */
  known?(): Promise<readonly AgentIdentity[]>;
  get(id: string): Promise<AgentRow | undefined>;
  /** The token is in the answer one time. The store keeps only its hash. */
  add(id: string, options?: { chatApproval?: boolean; promptWaitS?: number; approvalMode?: ApprovalMode; label?: string; client?: string }): Promise<{ agent: AgentRow; token: string }>;
  setApprovalMode(id: string, mode: ApprovalMode): Promise<AgentRow>;
  rename(id: string, nextId: string): Promise<AgentRow>;
  /** A new token. The old token stops at once. */
  rotate(id: string): Promise<string>;
  remove(id: string): Promise<boolean>;
  /** The approval settings of one agent (HAR-144). Only self-hosted Warden has these three. undefined: no such agent. */
  settings?(id: string): Promise<AgentSettings | undefined>;
  /** Stores all fields or none. A wrong value throws an AgentSettingsError. `authorized` runs after the last wait and right before the change. It can throw. */
  saveSettings?(id: string, input: AgentSettingsInput, authorized?: () => void | Promise<void>): Promise<AgentSettingsSaved>;
  /** false: the agent has no webhook. `revision`: from the settings that the owner saw. Another one throws an AgentSettingsChangedError. */
  removeWebhook?(id: string, revision: string): Promise<boolean>;
}

/** `agent`: the agent of these settings, from the same read. `hold`: null is the default. `holdInUse`: with the limit of the client. `webhook.url`: null when Warden cannot read the stored webhook. The secret is never here.
 * `revision`: names this agent and this state of its settings. A new agent with the same ID, a new token, and each change of the wait or the webhook gives another one. */
export interface AgentSettings {
  agent: AgentRow;
  hold: number | null; holdInUse: number; maxHold: number;
  webhook: { url: string | null; allowPrivate: boolean; readable: boolean } | null;
  revision: string;
}
/** An absent field keeps its value. An empty URL or an empty secret counts as absent. `revision`: of the settings that the owner saw. Absent: of the settings at the start of the save. */
export interface AgentSettingsInput { revision?: string; hold?: number | null; webhookUrl?: string; webhookSecret?: string; newSecret?: boolean; allowPrivate?: boolean }
/** `generatedSecret`: Warden made the secret. Show it one time. `warning`: the settings are stored, but the host has no address now. */
export interface AgentSettingsSaved { generatedSecret?: string; warning?: "host_not_found" }
/** The agent or its settings changed after the owner saw the settings. Nothing is stored. The message is for the owner. */
export class AgentSettingsChangedError extends Error {
  constructor() { super("The settings changed at the same time. Nothing is saved. Check the settings and try again."); }
}
/** The message is for the owner. `field`: the name of the form field. */
export class AgentSettingsError extends Error {
  constructor(readonly field: "approval_hold" | "webhook_url" | "webhook_secret", message: string) { super(message); }
}

/** The fields of a rule form, as text. The command validates them. `confirmedDrive`: the owner answered the question about full Drive access. `opened`: the connection counter of the page or the approval request of the form (self-hosted only). */
export interface RuleInput { agent: string; decision: string; operation: string; note: string; confirmedDrive?: boolean; opened?: string }

export interface RulesAdmin {
  list(): Promise<RuleRow[]>;
  get(id: number): Promise<RuleRow | undefined>;
  /** Each change and its audit entry commit together. A bad value throws RuleInputError. A duplicate throws RuleConflictError. */
  create(resource: string, input: RuleInput): Promise<RuleRow>;
  /**
   * undefined: no owner rule has this id. An update that turns on full Drive access without `confirmedDrive` throws
   * FullDriveUnconfirmedError and changes nothing. The commit decides this on the rule as it is then.
   */
  update(id: number, input: RuleInput): Promise<RuleRow | undefined>;
  /** `version` (removalVersions): the rule and the effect of its removal that the owner confirmed. The commit checks it: another version throws RuleChangedError and removes nothing. */
  remove(id: number, options?: { version?: string }): Promise<boolean>;
}

export interface ApprovalsAdmin {
  /** The requests that wait for the owner. A read-only list skips due requests without recording expiry. */
  list(options?: { readOnly?: boolean }): Promise<OwnerSummary[]>;
  /** Throws when no owner request has this id. */
  show(id: string): Promise<OwnerSummary>;
  /**
   * The owner's answer. The first answer wins: a second answer for the same items throws and changes nothing.
   * A current deny rule defeats "allow_once". The answer and its audit entry commit together.
   */
  decide(id: string, answer: ItemAnswer, options?: { resource?: string; by?: ApprovedBy }): Promise<{ changed: number; denied: number }>;
  /** The approved requests that were not delivered yet. The owner can withdraw each one. */
  approved(): Promise<OwnerSummary[]>;
  /**
   * Withdraws an approval before the delivery: the approved items become denied, as for a deny. It only tightens.
   * The withdrawal and the delivery race on one guarded change, so exactly one wins. It throws OwnerDecisionError and
   * changes nothing when the delivery already happened or started, when the request is not approved, or when no approval remains.
   * `version` (withdrawalVersion): the approved items that the owner confirmed. The commit checks it: for another set of items it
   * throws OwnerDecisionError with the reason "changed" and changes nothing.
   * The change and its audit entry commit together.
   */
  withdraw(id: string, options?: { resource?: string; by?: ApprovedBy; version?: string }): Promise<{ changed: number }>;
  /** Read only. It applies no expiry and writes no audit entry. */
  waitState(id: string, at: Date): Promise<RequestWaitState | undefined>;
}

/** Local facts about each connector. `whatsapp` asks the reader on this machine. No command here calls a provider. */
export interface ConnectionsStatus {
  whatsapp: CheckResult | { ok: false; cause: "not_configured"; detail: string };
  accounts: EmailAccountRow[];
  notion: NotionStatus;
  granola: GranolaStatus;
  /** Absent: this host does not offer Superlist. */
  superlist?: SuperlistStatus;
  calendar: CalendarAccess[];
  drive: DriveAccess[];
  /** Self-hosted only. Absent: this Warden only reads Gmail. */
  gmail?: GmailAccess[];
  /** Only self-hosted Warden has it. */
  beeper?: BeeperStatus;
}

export interface ConnectionsAdmin {
  /** The sources that are on now. */
  enabled(): Promise<string[]>;
  /** Hosts with a live WhatsApp reader supply this local alternative to status(). */
  localStatus?(): Promise<Omit<ConnectionsStatus, "whatsapp">>;
  /** Self-hosted: the connection counter for RuleInput.opened. A page takes it before it reads the connections. */
  mark?(): Promise<string>;
  status(): Promise<ConnectionsStatus>;
}

export interface AuditAdmin {
  head(): Promise<{ seq: number; hash: string }>;
  get(seq: number): Promise<AuditRow | undefined>;
  /** Newest first. One bounded page. */
  page(options: AuditPageOptions): Promise<AuditRow[]>;
  /** The newest `count` entries, oldest first. */
  tail(count: number): Promise<AuditRow[]>;
  /** The agent names in a bounded sequence window. */
  agents(window: { afterSeq: number; beforeSeq?: number }): Promise<string[]>;
  /** The full check. It can take long on a long chain. An owner page uses chain(). */
  verify(options?: AuditVerifyOptions): Promise<AuditVerification>;
  /** The chain check for a page: bounded work for each call. */
  chain(): Promise<ChainStatus>;
}

/** The config refused a setting, or the file cannot be written. Nothing changed. */
export class SettingRefusedError extends Error {}

export interface TrustAdmin {
  /** Which upstreams accept a changed tool on their own, now. A change since the last read is written to the audit log. */
  state(): Promise<TrustState>;
  /** The settings as written in the config: the default, and each connector's own key when it has one. undefined: the config cannot be read. */
  modes(): Promise<{ auto: boolean; granola?: boolean; notion?: boolean; gmail?: boolean; superlist?: boolean } | undefined>;
  /** Write the setting and record the change in the audit log. Throws SettingRefusedError when the config refuses the value. */
  setMode(target: TrustedUpstream | "all", mode: ToolChangeMode, by: TrustChange["by"]): Promise<TrustState>;
  recentAutoAccepts(limit: number): Promise<Array<{ seq: number; ts: string; change: ToolChange }>>;
}

export interface VaultAdmin {
  /** Every vault key with its metadata. Never a value. */
  list(): Promise<Array<ResourceMeta & { hasValue: boolean }>>;
  set(key: string, value: unknown): Promise<void>;
  clear(key: string): Promise<void>;
  importYaml(text: string): Promise<number>;
}

/** The owner web token. The token text never goes to a log. */
export interface WebTokenAdmin {
  readonly path: string;
  ensure(): Promise<{ token: string; created: boolean }>;
  /** Every web session ends. */
  rotate(): Promise<string>;
}

export interface AdminApi {
  readonly agents: AgentsAdmin;
  readonly rules: RulesAdmin;
  readonly approvals: ApprovalsAdmin;
  readonly connections: ConnectionsAdmin;
  readonly audit: AuditAdmin;
  readonly trust: TrustAdmin;
  readonly vault: VaultAdmin;
  readonly webToken: WebTokenAdmin;
  /** Only self-hosted Warden has it. */
  readonly beeper?: BeeperAdmin;
}
