import { AgentStore } from "./agents.js";
import { Lifecycle } from "./application/lifecycle.js";
import { AttachmentService, AttachmentStore, type AttachmentHandleStore } from "./attachments.js";
import { SqliteAuditLog } from "./audit.js";
import { buildCatalog } from "./catalog.js";
import { transcribeConfig, type Config } from "./config.js";
import { GoogleCalendarApi, type CalendarApi } from "./calendar/api.js";
import { CalendarFlow } from "./calendar/flow.js";
import { CalendarPolicy } from "./calendar/policy.js";
import { Warden } from "./core.js";
import { GoogleDriveApi, type DriveApi } from "./drive/api.js";
import { CALENDAR_WRITE_TOOLS, calendarAccess } from "./calendar/accounts.js";
import { driveAccess } from "./drive/accounts.js";
import { DriveFlow } from "./drive/flow.js";
import { DrivePolicy } from "./drive/policy.js";
import { GMAIL_WRITE_TOOLS, gmailAccess } from "./gmail/accounts.js";
import { GmailWriteApi } from "./gmail/api.js";
import { GmailFlow } from "./gmail/flow.js";
import { createdAlone, currentOrigins, draftOrigins, isForward, messageOrigins, ownDraftHash, recordedOriginals, savedDraftHash } from "./gmail/origins.js";
import { GmailWritePolicy } from "./gmail/policy.js";
import { FeedbackStore } from "./feedback.js";
import { GMAIL_READONLY, grantedScopes } from "./google/oauth.js";
import type { ReadOptions } from "./google/wait.js";
import { EmailAccountStore, type EmailAccountRow } from "./messages/email/accounts.js";
import type { GmailAdapter } from "./messages/email/adapter.js";
import { createReadGate, tokenFailureOf, type AccountCheckDependencies } from "./messages/email/check.js";
import { EmailFlow } from "./messages/email/flow.js";
import { GmailApiAdapter } from "./messages/email/gmail-api.js";
import { GMAIL_ALLOWLIST, GmailMcpAdapter } from "./messages/email/gmail-mcp.js";
import { EmailPolicy } from "./messages/email/policy.js";
import { EmailSource } from "./messages/email/source.js";
import { MessageRouter } from "./messages/router.js";
import { UpstreamMcp, type UpstreamOptions } from "./upstream/mcp.js";
import { TrustGate, trustOf, type TrustedUpstream, type TrustState } from "./upstream/trust.js";
import { MessageFlow } from "./messages/flow.js";
import { LabelStore } from "./messages/labels.js";
import { MessagePolicy } from "./messages/policy.js";
import type { MessageResponse, MessageSource } from "./messages/types.js";
import { unavailableMessageSource } from "./messages/unavailable.js";
import { GranolaFlow } from "./granola/flow.js";
import { GranolaPolicy } from "./granola/policy.js";
import { GranolaMcpSource, type GranolaSource } from "./granola/source.js";
import { GRANOLA_ALLOWLIST } from "./granola/types.js";
import type { SourceId } from "./mcp/instructions.js";
import { ToolSet, type ToolSource } from "./mcp/tool-set-core.js";
import { NotionFlow } from "./notion/flow.js";
import { NOTION_ALLOWLIST, NOTION_TOOLS } from "./notion/mapping.js";
import { NotionPolicy } from "./notion/policy.js";
import { NotionMcpSource, type NotionSource } from "./notion/source.js";
import { notionIdOf, type NotionTool } from "./notion/types.js";
import { SuperlistFlow } from "./superlist/flow.js";
import { SuperlistFlow as HostedSuperlistFlow } from "./superlist/hosted/flow.js";
import { SUPERLIST_ALLOWLIST as HOSTED_SUPERLIST_ALLOWLIST } from "./superlist/hosted/mapping.js";
import { SuperlistSource as HostedSuperlistSource } from "./superlist/hosted/source.js";
import { SUPERLIST_ALLOWLIST, SUPERLIST_TOOLS } from "./superlist/mapping.js";
import { SuperlistPolicy } from "./superlist/policy.js";
import { SuperlistSource } from "./superlist/source.js";
import { OwnerQueue } from "./owner-queue.js";
import { WriteExecutionStore } from "./executions.js";
import { PendingStore } from "./pending.js";
import type { OutcomeSink } from "./request-outcomes.js";
import { SqlitePolicy } from "./policy.js";
import type { CalendarEdit, CalendarEditPort } from "./ports/calendar-edit.js";
import type { DriveEdit, DriveEditPort } from "./ports/drive-edit.js";
import type { Logger } from "./ports/logger.js";
import type { Paths } from "./ports/paths.js";
import { capabilitiesOf, type RuntimeProfile } from "./ports/profile.js";
import { textLimits, type AttachmentText } from "./ports/attachment-text.js";
import type { BeeperPart, BeeperPort } from "./ports/beeper.js";
import type { Clock } from "./ports/clock.js";
import { notConnectedCredentials, type ConnectorCredentials, type GranolaCredentialSource, type NotionCredentialSource, type SuperlistCredentialSource } from "./ports/connector-credentials.js";
import type { CredentialStore } from "./ports/credentials.js";
import { connectionOf, type GoogleTokenSource } from "./ports/google-tokens.js";
import type { SqlDatabase } from "./ports/sql.js";
import { approvalOrigin, noApprovalNotifier, webApprovalNotifier } from "./ports/approval-notify.js";
import { hostedWording, selfHostedWording } from "./approvals/wording.js";
import type { SecretStore } from "./ports/secrets.js";
import type { HostedWhatsAppBridge } from "./ports/whatsapp-bridge.js";
import { BRIDGE_ID } from "./bridge/validate.js";
import { messageReplyBytes } from "./mcp/reply.js";
import type { ReplyBytes } from "./application/context.js";
import { RuleStore } from "./rules.js";
import type { Resolver } from "./types.js";
import { VaultSource } from "./vault.js";
import { VaultFlow } from "./vault-flow.js";

/**
 * One Warden context. D is the database type, G the Google token source, S the per-context state of the text
 * extractor. Self-hosted (src/app.ts) uses the better-sqlite3 Database, the file TokenStore and the local job slots.
 */
export interface TenantContext<D extends SqlDatabase = SqlDatabase, G extends GoogleTokenSource = GoogleTokenSource, S = undefined> {
  db: D;
  vault: VaultSource;
  agents: AgentStore;
  rules: RuleStore;
  policy: SqlitePolicy;
  audit: SqliteAuditLog;
  pending: PendingStore;
  /** one row for each external write that started (plan 3.6). The owner reconciles an unknown result here. */
  executions: WriteExecutionStore;
  /** the configured approval TTL. The web pages use it for an audit entry whose pending request is not on file. */
  approvalTtlHours: number;
  /** the configured decision for each sensitivity of a vault item, when no rule decides (SqlitePolicy). The Rules page warns with it. */
  vaultDefaults: Readonly<Config["defaults"]>;
  warden: Warden;
  /** The shared request lifecycle. Each connector registers in it. */
  lifecycle: Lifecycle;
  owner: OwnerQueue;
  feedback: FeedbackStore;
  labels: LabelStore;
  messageSource: MessageSource;
  messagePolicy: MessagePolicy;
  messages: MessageRouter;
  whatsappMessages: MessageFlow;
  emailMessages: EmailFlow;
  emailAccounts: EmailAccountStore;
  emailSource: EmailSource;
  emailPolicy: EmailPolicy;
  emailCheckDependencies: AccountCheckDependencies;
  emailEnsureReady: (account: EmailAccountRow) => Promise<void>;
  attachments: AttachmentService;
  granola: GranolaFlow;
  granolaPolicy: GranolaPolicy;
  /**
   * The Granola credentials (ports.connectors): the read-only view, the access token and the tool acceptance. No
   * refresh token and no client secret. The self-hosted App (src/app.ts) exposes the full file vault here.
   */
  granolaVault: GranolaCredentialSource;
  /** the Granola tools show only while Granola is connected and its tools are pinned. */
  granolaEnabled: () => boolean;
  /** the upstream sources whose tools come and go. Sessions subscribe to changes. */
  toolSet: ToolSet;
  /** the sources that are on now, from the same signals as the tools. No network call. */
  enabledSources: () => SourceId[];
  granolaFolders: () => Promise<import("./granola/types.js").FolderInfo[]>;
  notion: NotionFlow;
  notionPolicy: NotionPolicy;
  /**
   * The Notion credentials (ports.connectors): the read-only view, the access token and the tool acceptance. No
   * refresh token and no client secret. The self-hosted App (src/app.ts) exposes the full file vault here.
   */
  notionVault: NotionCredentialSource;
  /** the Notion tools that agents see now. Empty until warden notion connect and a pinned tool list. */
  notionTools: () => ReadonlySet<NotionTool>;
  /** local facts for the Connections page. No Notion call. */
  notionStatus: () => NotionStatus;
  /** Self-hosted Superlist: it reads, and it can add a task. Absent in a hosted context. */
  superlist?: SuperlistFlow;
  /** Hosted Superlist: it only reads (superlist/hosted/). Absent: self-hosted, or a hosted context without options.superlistFetch. */
  hostedSuperlist?: HostedSuperlistFlow;
  /** Hosted: the new task, the same flow as in self-hosted Warden. null without options.superlistWrites, and in self-hosted Warden, where `superlist` has it. */
  superlistCreate: SuperlistFlow | null;
  superlistPolicy: SuperlistPolicy;
  /** local facts for the Connections page. No Superlist call. */
  superlistStatus: () => SuperlistStatus;
  /** The names of the lists for the owner's own rule form. Never for an agent. `truncated`: Superlist cut the answer. */
  superlistLists: () => Promise<{ lists: Array<{ resource: string; name: string }>; truncated: boolean }>;
  /** local facts for the Connections page. No Granola call. */
  granolaStatus: () => GranolaStatus;
  /** true when the WhatsApp reader was ever set up: the reader program or its socket exists. Local facts only. */
  whatsappSetUp: () => boolean;
  /** Names for Notion rule targets, for the owner's pages only. */
  notionTargets: () => Promise<Array<{ resource: string; name: string; detail: string | null }>>;
  /** Google tokens, shared by Gmail, Google Calendar and Google Drive. */
  googleTokens: G;
  calendarPolicy: CalendarPolicy;
  calendar: CalendarFlow;
  /** The tools that change an existing event. null without ports.calendarEdit. */
  calendarEdit: CalendarEdit | null;
  drivePolicy: DrivePolicy;
  drive: DriveFlow;
  /** The tools that trash, restore, copy and share a file. null without ports.driveEdit. */
  driveEdit: DriveEdit | null;
  /** The Gmail write tools. null without ports.gmailWriteFetch. */
  gmail: GmailFlow | null;
  /** Beeper. Only self-hosted Warden has it. */
  beeper?: BeeperPart;
  /** which upstreams accept a changed tool on their own. Read from config.yaml at each decision; never written here. */
  trust: TrustGate;
  /** The paths of this context. They are fixed when the context opens. */
  paths: Paths;
  /** The connector credentials of this context: access tokens and a change event. No refresh token leaves it. */
  credentials: CredentialStore;
  /** The extractor and transcription slots of this context. Another context has its own. A hosted context has none. */
  extract: S;
  /** Self-hosted (the default) or hosted. The transports and the tool list read it. */
  profile: RuntimeProfile;
  close(): void;
}

/**
 * Any context, whatever its database, token source and extractor state. The MCP server and the request handlers
 * take this type: they read the stores of the context and never its local ports. The connector credential sources
 * (granolaVault, notionVault) are left out: the local App holds the full file vaults there, the portable context
 * holds only the narrow port, and neither the MCP server nor the handlers read them.
 */
export type AnyTenantContext = Omit<TenantContext<SqlDatabase, GoogleTokenSource, unknown>, "granolaVault" | "notionVault">;

export interface AppOptions {
  /**
   * Tests pass a fixture source. buildApp: the default asks warden-whatsapp-reader over its socket.
   * createTenantContext uses ports.whatsapp first, then this source, then a source that is never available. The hosted
   * profile ignores this source: only ports.whatsappBridge gives WhatsApp there.
   */
  messageSource?: MessageSource;
  /**
   * A presence hint only. Routing must not query private reader metadata. buildApp: the default is true for a
   * fixture source or when the reader socket exists. createTenantContext: the default is true when a source was given.
   */
  whatsappEnabled?: () => boolean;
  /**
   * Tests say whether the WhatsApp reader was set up. buildApp: the default looks for the reader program and its socket.
   * createTenantContext: the default is whatsappEnabled.
   */
  whatsappSetUp?: () => boolean;
  emailAdapterFor?: (account: EmailAccountRow) => GmailAdapter;
  emailCheckDependencies?: Omit<AccountCheckDependencies, "accounts">;
  /** Tests replace the Granola MCP source. */
  granolaSource?: GranolaSource;
  /** buildApp: the fetch of the Granola file vault (the token refresh). */
  granolaFetch?: typeof fetch;
  /**
   * buildApp: tests point the Granola credentials at a temporary folder. Then the files decide availability, also with
   * a fixture source. createTenantContext reads no folder: it reads only whether this option is set.
   */
  granolaHome?: string;
  /** Tests point the Google tokens at a temporary folder. */
  googleHome?: string;
  toolSetPollMs?: number;
  /** buildApp: tests point the Beeper connection at a temporary folder. */
  beeperHome?: string;
  /** buildApp: tests replace the transport to the Beeper API on this machine. */
  beeperFetch?: typeof fetch;
  /** buildApp: tests replace the transport of the push to Warden Cloud. The hosted profile sends no such push. */
  pushFetch?: typeof fetch;
  /** Tests replace the Notion MCP source. */
  notionSource?: NotionSource;
  notionFetch?: typeof fetch;
  /** buildApp: tests point the Superlist credentials at a temporary folder. */
  superlistHome?: string;
  /**
   * Hosted: turns Superlist on, read only without superlistWrites, and is the one transport for its requests. Absent: this context has no Superlist
   * tools and sends no Superlist request. Self-hosted: tests replace the fetch. Superlist is on without it.
   */
  superlistFetch?: typeof fetch;
  /**
   * Hosted only: adds the tool for a new task. It is read at each decision: false refuses each new task, also with an allow rule
   * or an approval. Absent: the context has no tool and no connector for it.
   */
  superlistWrites?: () => boolean;
  /** Hosted only: a tool check found a changed Superlist tool and blocked the call. The caller can record it for the owner. No content. */
  onSuperlistToolChange?: () => void;
  /**
   * Hosted only: the same for the tool of a new task (add_task). The reads do not use that tool, so the caller must record it
   * apart from onSuperlistToolChange and keep the reads.
   */
  onSuperlistCreateToolChange?: () => void;
  /**
   * buildApp: tests point the Notion credentials at a temporary folder. Then the files decide which tools show.
   * createTenantContext reads no folder: it reads only whether this option is set.
   */
  notionHome?: string;
  /** Tests pass a fake Google Calendar client. */
  calendarApiFor?: (account: EmailAccountRow) => CalendarApi;
  /** Tests pass a fake Google Drive client. */
  driveApiFor?: (account: EmailAccountRow) => DriveApi;
  /**
   * The one transport for every Google request of this context: the Gmail account check, the Gmail API and MCP paths,
   * Google Calendar and Google Drive. Hosted: required, so no Google request uses the global fetch (review M11).
   * Self-hosted: absent means the global fetch, as before.
   */
  googleFetch?: typeof fetch;
  /** reads the trust keys at each decision. The CLI reads config.yaml again. It can only lower the trust in `config`. */
  readTrust?: () => TrustState;
  /** Tests only: the fake upstream origins that count as the publisher. */
  trustPublishers?: Partial<Record<TrustedUpstream, string>>;
  /** Tests point the start-up cleanup of old transcription folders at a temporary folder. Default: os.tmpdir(). */
  transcribeTmpRoot?: string;
  /** The ports that the caller already has. buildApp makes a local port for each one that is absent. */
  ports?: Partial<Pick<TenantPorts, "paths" | "secrets" | "logger" | "profile">>;
  /**
   * false: no folder watch and no poll in the tool set and the credential store, so the context creates no timer.
   * A change then arrives through toolSet.refresh(). The CredentialStore port has no check(): the local store
   * reads again through LocalCredentialStore.check(), and another store tells its subscribers when a credential changes.
   * The hosted profile is always false.
   * Default: true for self-hosted (hosted plan v3, item S7).
   */
  watch?: boolean;
}

/**
 * What createTenantContext gives the credential store factory. The connector credentials come from the caller
 * (ports.connectors), so a local store gets its file vaults from the composition root, not from here.
 */
export interface TenantCredentialParts {
  /** false: the store must create no timer and no folder watch. */
  watch: boolean;
  pollMs?: number;
}

/**
 * What one Warden context needs from outside (refactor plan, section 3.5). The composition root passes these values.
 * Nothing below this point reads WARDEN_HOME or process.env.
 */
export interface TenantPorts<D extends SqlDatabase = SqlDatabase, G extends GoogleTokenSource = GoogleTokenSource, S = undefined> {
  /** A loaded settings snapshot. A check of it is synchronous. */
  config: Config;
  /** The SQLite database of this owner (the SqlDatabase port). The ledger stays next to the core. */
  db: D;
  resolver: Resolver;
  paths: Paths;
  secrets: SecretStore;
  clock: Clock;
  logger: Logger;
  /** Self-hosted or hosted. Required: a hosted caller must not get a self-hosted context by mistake. */
  profile: RuntimeProfile;
  /** Google access tokens (the GoogleTokenSource port). Self-hosted: the file TokenStore. Hosted: the broker. */
  googleTokens: G;
  /** Text extraction and transcription (the AttachmentText port). Hosted: UNAVAILABLE_ATTACHMENT_TEXT. */
  attachmentText: AttachmentText<S>;
  /** The WhatsApp source. Self-hosted: the reader socket. Absent: a source that is never available. The hosted profile ignores it. */
  whatsapp?: MessageSource;
  /**
   * The WhatsApp bridge to the owner's Mac. Only the hosted profile reads it. Absent: hosted WhatsApp is off. The caller
   * passes it only for a tenant with a device.
   */
  whatsappBridge?: HostedWhatsAppBridge;
  /**
   * The Granola and Notion credentials (the ConnectorCredentialSource port). Self-hosted: the file vaults that buildApp
   * makes (localConnectorFiles in src/runtime/connector-files.ts). Hosted: the broker adapter. This context never makes
   * a file vault itself.
   * Absent, hosted: both connectors are not connected (notConnectedCredentials), as an absent WhatsApp source is never
   * available. Absent, self-hosted: an error (review R-MAJ-6), unless options.granolaSource and options.notionSource
   * replace both connectors; a silent "not connected" would hide the credentials on disk.
   */
  connectors?: ConnectorCredentials;
  /** The Beeper connector (src/runtime/beeper.ts). The hosted profile ignores it. */
  beeper?: BeeperPort;
  /**
   * The attachment handles (the AttachmentStore port). Absent: the core store over `db`, as before. A hosted caller can
   * pass a store that refuses an email locator with keys other than HOSTED_EMAIL_LOCATOR_KEYS (review B2). With
   * whatsappBridge, the store must have sourceOf(), or this context throws.
   */
  attachments?: AttachmentHandleStore;
  /**
   * The code of gcal_update_event, gcal_delete_event and gcal_respond_event. The root gives
   * it: always in self-hosted Warden, and in the hosted service only while the owner has writes on. Absent: this context has none of these tools and no connector for them.
   */
  calendarEdit?: CalendarEditPort;
  /**
   * The code of gdrive_trash_file, gdrive_restore_file, gdrive_copy_file and gdrive_share_file. The root gives it,
   * as calendarEdit. Absent: this context has none of these tools and no connector for them.
   */
  driveEdit?: DriveEditPort;
  /**
   * The transport of the Gmail write tools. The root gives it, as calendarEdit. Absent:
   * this context has no Gmail write tool, no Gmail write connector and no Gmail write rule.
   */
  gmailWriteFetch?: typeof fetch;
  /** The connection counter for approval requests (LifecycleDeps.connectionMark). Hosted: absent, because the host owns the connections. */
  connectionMark?: () => string;
  /** Gets the outcome of each request for the agent (src/request-outcomes.ts). The hosted profile ignores it. */
  outcomes?: OutcomeSink;
  /** Gets the ID of each new approval request, before the commit (src/runtime/self-hosted-push.ts). The hosted profile ignores it. */
  requestCreated?: (requestId: string) => void;
  /** Makes the CredentialStore of this context. close() stops it. Self-hosted: the local file store. */
  credentialStore(parts: TenantCredentialParts): CredentialStore & { close(): void };
}

/**
 * Builds one Warden context from its ports. This module and everything it imports must load in a Cloudflare Worker:
 * no child process, no socket, no SQLite driver and no file wiring of the local runtime (npm run check:hosted-imports).
 * The local parts come in through the ports: src/app.ts (buildApp) passes them for self-hosted Warden.
 */
export function createTenantContext<D extends SqlDatabase, G extends GoogleTokenSource, S>(ports: TenantPorts<D, G, S>, options: AppOptions = {}): TenantContext<D, G, S> {
  const { config, db, resolver, paths, clock } = ports;
  // One clock for every store. `now` is a Date clock and `ms` is the same instant in milliseconds.
  const { now, ms } = clock;
  const profile = ports.profile;
  // The type requires a profile. A JavaScript caller can still omit it, so refuse that here too (fail closed).
  if (!profile || typeof profile.hosted !== "boolean") throw new Error("createTenantContext needs a runtime profile (ports.profile).");
  // Hosted: every Google request goes through the one hosted transport. No fallback to the global fetch (fail closed).
  if (profile.hosted && typeof options.googleFetch !== "function") {
    throw new Error("createTenantContext with the hosted profile needs options.googleFetch, the one transport for Google requests.");
  }
  const googleFetch = options.googleFetch;
  const can = capabilitiesOf(profile);
  // Hosted: no folder watch and no poll, so no timer (plan item S7). Self-hosted: as before, unless the caller says no.
  const watch = !profile.hosted && options.watch !== false;
  // Hosted Warden keeps no upstream data, also no metadata (review B-MAJ-1): the connector caches are off, whatever the
  // config says. 0 means that each call goes to the upstream. Self-hosted: the configured seconds, as before.
  const cacheMs = (seconds: number) => profile.hosted ? 0 : seconds * 1000;
  if (!ports.connectors && !profile.hosted && (!options.granolaSource || !options.notionSource)) {
    throw new Error("createTenantContext with the self-hosted profile needs ports.connectors. Pass localConnectorFiles(...).credentials "
      + "(src/runtime/connector-files.ts), or buildApp (src/app.ts), which does that.");
  }
  const connectors = ports.connectors ?? notConnectedCredentials();
  // Hosted keeps no tool check result between operations (review R-MAJ-1). Self-hosted: the hourly reuse, as before.
  const retainToolCheck = !profile.hosted;
  const vault = new VaultSource(db);
  vault.seed(buildCatalog(config.subject.name));
  // Hosted has no chat approval, so its rows keep their stored flag.
  const agents = new AgentStore(db, { chatByDefault: can.chatApproval, now });
  const rules = new RuleStore(db);
  const policy = new SqlitePolicy(rules, config.defaults, config.thresholds.purpose_fit_min);
  const audit = new SqliteAuditLog(db);
  const trust = new TrustGate({ read: options.readTrust ?? (() => trustOf(config)), ceiling: trustOf(config), audit, now, publishers: options.trustPublishers });
  const pending = new PendingStore(db, now, audit, profile.hosted ? null : ports.outcomes ?? null, profile.hosted ? null : ports.requestCreated ?? null);
  const executions = new WriteExecutionStore(db, now, audit, (requestId) => { pending.clearFinished(requestId); });
  const transaction = <T>(run: () => T): T => db.transaction(run).immediate();
  const origin = approvalOrigin(config.web);
  // One lifecycle for every connector: approvals, the purpose check, the audit log and the write protocol.
  const lifecycle = new Lifecycle({ pending, executions, audit, resolver, agents, approvalTtlHours: config.approval_ttl_hours, now, transaction, hosted: profile.hosted,
    ...(ports.connectionMark ? { connectionMark: ports.connectionMark } : {}),
    // Hosted: the host of the context holds the stream, so this context has no timer.
    syncWaitMs: profile.hosted ? 0 : config.sync_wait_seconds * 1000,
    // The self-hosted text names the local command. Its link is a path when no public address is configured.
    // A hosted agent has no web app next to it, so hosted Warden gives an absolute link or none.
    wording: can.localCommands ? selfHostedWording : hostedWording,
    notifier: origin || !profile.hosted ? webApprovalNotifier(origin) : noApprovalNotifier });
  const labels = new LabelStore(db);
  // The source in use: the port, then the option (a direct caller of createTenantContext), then none.
  const bridge = profile.hosted ? ports.whatsappBridge : undefined;
  if (bridge && !BRIDGE_ID.test(bridge.deviceId)) throw new Error("ports.whatsappBridge needs a valid device ID.");
  // The type requires sourceOf(). A JavaScript caller can still omit it, and an expired WhatsApp handle then loses its limit (fail closed).
  if (bridge && ports.attachments && typeof ports.attachments.sourceOf !== "function") throw new Error("ports.attachments needs sourceOf() with ports.whatsappBridge.");
  // Hosted: only the bridge. A local source in a hosted context is a mistake of the caller, so it never counts.
  const givenSource = profile.hosted ? bridge?.source : ports.whatsapp ?? options.messageSource;
  const messageSource = givenSource ?? unavailableMessageSource();
  const messagePolicy = new MessagePolicy(rules, labels, config.thresholds.purpose_fit_min);
  const attachmentStore = ports.attachments ?? new AttachmentStore(db, now, config.attachments.handle_ttl_minutes);
  const replyBytes: ReplyBytes = (response) => messageReplyBytes(response as MessageResponse, emailAccounts);
  const whatsappMessages = new MessageFlow({ source: messageSource, policy: messagePolicy, config, now, lifecycle, attachments: attachmentStore, hosted: profile.hosted,
    ...(bridge ? { bridge, replyBytes } : {}) });
  const emailAccounts = new EmailAccountStore(db, ms);
  const tokens = ports.googleTokens;
  // The bearer of a Calendar or Drive read. A display read (readOnly, the hosted approval page) takes its token from
  // peek(), which makes no maintenance write, and stops at the signal. A port without peek() gives none (review round 2, finding 8).
  const googleBearer = (id: string) => (o?: ReadOptions): Promise<string> => !o?.readOnly ? tokens.fresh(id)
    : tokens.peek ? tokens.peek(id, o.signal ? { signal: o.signal } : {}) : Promise.reject(new Error("The token port has no read-only token."));
  const upstreamFor = (a: EmailAccountRow) => new UpstreamMcp({ url: config.email.google.gmail_mcp,
    allowlist: GMAIL_ALLOWLIST, fetchImpl: googleFetch, bearer: () => tokens.fresh(a.id), refresh: () => tokens.invalidate(a.id) });
  const defaultChecks = { tokens, upstreamFor, labelsCount: async (_a: EmailAccountRow, token: string) => {
    const res = await (googleFetch ?? fetch)(`${config.email.google.gmail_api}/labels`, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Gmail labels HTTP ${res.status}`);
    const body = await res.json() as { labels?: unknown };
    if (!Array.isArray(body.labels)) throw new Error("Gmail returned an invalid label list.");
    return body.labels.length;
  } };
  // Hosted: a missing Gmail scope is a Gmail problem, not a shared reconnect (review M9). The option is set after the
  // test dependencies, so a test cannot turn it off for the hosted profile.
  const emailCheckDependencies: AccountCheckDependencies = { accounts: emailAccounts, trusted: () => trust.trusted("gmail"), publisher: trust.publisher("gmail"), audit,
    ...(options.emailCheckDependencies ?? defaultChecks), ...(profile.hosted ? { gmailScopeOnly: true, classifyTokenFailures: true } : {}) };
  const emailEnsureReady = createReadGate(emailCheckDependencies, (result) => {
    // Hosted: the account ID and the status only. A detail line can carry upstream words (a tool name, an error text).
    try { for (const line of profile.hosted ? [`${result.id}: ${result.status}`] : result.lines) console.error(`[warden] email_check: ${line}`); }
    catch { /* Diagnostics must not change a request. */ }
  });
  const apiAdapter = (a: EmailAccountRow) => new GmailApiAdapter({ base: config.email.google.gmail_api, fetchImpl: googleFetch,
    bearer: () => tokens.fresh(a.id), refresh: () => tokens.invalidate(a.id) });
  const adapterFor = options.emailAdapterFor ?? ((a: EmailAccountRow): GmailAdapter =>
    a.path === "api" ? apiAdapter(a) : new GmailMcpAdapter(upstreamFor(a), () => emailEnsureReady(a)));
  // the read-only token also works for the Gmail API, so both paths read attachment bytes there.
  const attachmentAdapterFor = options.emailAdapterFor ?? apiAdapter;
  // Hosted: Gmail needs its own scope in the stored token. Calendar and Drive read only their own scopes (review M9).
  const gmailScope = (id: string) => { try { return grantedScopes(tokens.load(id)?.scope ?? "").includes(GMAIL_READONLY); } catch { return false; } };
  const emailSource = new EmailSource({ accounts: emailAccounts, adapterFor, attachmentAdapterFor, ensureReady: emailEnsureReady,
    ownerAliases: () => config.email.owner_aliases, config: config.email,
    ...(profile.hosted ? { gmailScope, tokenFailure: (error: unknown) => tokenFailureOf(tokens, error), mcpOnly: true,
      // The database of this context only, so a tenant never reads the audit log of another one.
      createdAlone: (account: EmailAccountRow, draftId: string, threadId: string) => createdAlone(db, account, draftId, threadId),
      recordedOriginals: (account: EmailAccountRow, draftId: string, threadId: string) => recordedOriginals(db, account.id, draftId, threadId) } : {}) });
  const emailPolicy = new EmailPolicy(rules, labels, config.thresholds.purpose_fit_min);
  // Hosted: requests and handles bind the connection ID of the token port (GoogleTokenInfo.generation, review round 1, M5).
  const connection = (id: string) => connectionOf(tokens, id);
  const gmailWrites = ports.gmailWriteFetch;
  const gmailWriteApi = !gmailWrites ? null : (a: EmailAccountRow) => new GmailWriteApi({ base: config.email.google.gmail_api, fetchImpl: gmailWrites,
    bearer: () => tokens.fresh(a.id), refresh: () => tokens.invalidate(a.id) });
  const emailMessages = new EmailFlow({ source: emailSource, policy: emailPolicy, config, now, lifecycle, attachments: attachmentStore, hosted: profile.hosted,
    ...(profile.hosted ? { connection } : {}) });
  const extract = ports.attachmentText.slots;
  const attachments = new AttachmentService({ store: attachmentStore, audit, maxBytes: config.attachments.max_bytes, now, transaction, hosted: profile.hosted,
    text: textLimits(config.attachments.text),
    transcribe: transcribeConfig(config),
    // The slots belong to this context (ports.attachmentText). They were module counters before.
    extract: ports.attachmentText.extract,
    transcriber: ports.attachmentText.transcribe,
    backends: { whatsapp: whatsappMessages.attachmentBackend, email: emailMessages.attachmentBackend } });
  const granolaVault = connectors.granola;
  const granolaPolicy = new GranolaPolicy(rules);
  const granolaSource = options.granolaSource ?? new GranolaMcpSource({
    upstream: new UpstreamMcp({ url: config.granola.mcp_url, allowlist: GRANOLA_ALLOWLIST, textResult: true,
      bearer: () => granolaVault.fresh(), refresh: async () => granolaVault.invalidate() }),
    vault: granolaVault, cacheMs: cacheMs(config.granola.cache_seconds), now: ms, retainToolCheck,
    trusted: () => trust.trusted("granola"), publisher: trust.publisher("granola"), audit,
  });
  const granola = new GranolaFlow({ source: granolaSource, policy: granolaPolicy, config, now, lifecycle });
  const notionVault = connectors.notion;
  const credentials = ports.credentialStore({ watch, pollMs: options.toolSetPollMs });
  const notionPolicy = new NotionPolicy(rules);
  const notionMcp = options.notionSource ? null : new NotionMcpSource({
    upstream: new UpstreamMcp({ url: config.notion.mcp_url, allowlist: NOTION_ALLOWLIST, textResult: true, fetchImpl: options.notionFetch,
      bearer: () => notionVault.fresh(), refresh: async () => notionVault.invalidate() }),
    vault: notionVault, cacheMs: cacheMs(config.notion.cache_seconds), now: ms, retainToolCheck,
    trusted: () => trust.trusted("notion"), publisher: trust.publisher("notion"), audit,
  });
  const notionSource: NotionSource = options.notionSource ?? notionMcp!;
  const notionWorkspace = () => { try { return notionVault.load()?.workspace?.name ?? null; } catch { return null; } };
  const notion = new NotionFlow({ source: notionSource, policy: notionPolicy, config, now, lifecycle, workspace: notionWorkspace });
  const notionStatus = (): NotionStatus => readNotionStatus(() => notionVault.load(), () => notionSource.tools().size, !!options.notionSource, notionMcp?.blocked);
  // Hosted Superlist needs its own transport: no fallback to the global fetch (fail closed). Without it, this context connects no Superlist.
  const hostedSuperlistFetch = profile.hosted ? options.superlistFetch : undefined;
  const superlistVault = (profile.hosted && !hostedSuperlistFetch ? undefined : connectors.superlist) ?? notConnectedCredentials().superlist;
  const superlistWrites = hostedSuperlistFetch && options.superlistWrites;
  const superlistPolicy = new SuperlistPolicy(rules, profile.hosted ? superlistWrites ?? (() => false) : undefined);
  // One client for each operation. Every request asks for the token of the connection that the operation belongs to.
  const superlistUpstream = (allowlist: readonly string[], fetchImpl: typeof fetch | undefined) => (o: Pick<UpstreamOptions, "bearer" | "refresh">) =>
    new UpstreamMcp({ url: config.superlist.mcp_url, allowlist, fetchImpl, ...o });
  const superlistParts = { policy: superlistPolicy, config, now, lifecycle, available: () => toolSet.available("superlist") };
  const superlistSource = profile.hosted ? undefined : new SuperlistSource({
    url: config.superlist.mcp_url, upstream: superlistUpstream(SUPERLIST_ALLOWLIST, options.superlistFetch),
    vault: superlistVault, now: ms, trusted: () => trust.trusted("superlist"), publisher: trust.publisher("superlist"), audit,
  });
  const superlist = superlistSource && new SuperlistFlow({ ...superlistParts, source: superlistSource });
  // Hosted: five reads. A changed tool always blocks, and the caller records it for the owner.
  const hostedSuperlist = hostedSuperlistFetch && new HostedSuperlistFlow({ ...superlistParts, source: new HostedSuperlistSource({
    url: config.superlist.mcp_url, upstream: superlistUpstream(HOSTED_SUPERLIST_ALLOWLIST, hostedSuperlistFetch),
    vault: superlistVault, onToolChange: options.onSuperlistToolChange,
  }) });
  // A connector of its own, so a changed add_task never stops a read.
  const superlistCreate = !superlistWrites ? null : new SuperlistFlow({ ...superlistParts, createOnly: true, source: new SuperlistSource({
    url: config.superlist.mcp_url, upstream: superlistUpstream(SUPERLIST_ALLOWLIST, hostedSuperlistFetch),
    vault: superlistVault, now: ms, onToolChange: (tools) => {
      const write = SUPERLIST_TOOLS.superlist_create_task.upstream;
      if (tools.includes(write)) options.onSuperlistCreateToolChange?.();
      if (tools.some((tool) => tool !== write)) options.onSuperlistToolChange?.();
    },
  }) });
  const superlistStatus = (): SuperlistStatus => {
    const { state } = readGranolaStatus(() => superlistVault.load());
    return { state: state === "ok" && superlistSource?.blocked ? "blocked" : state, ...(superlistWrites?.() ? { writes: true } : {}) };
  };
  const superlistLists = async () => {
    const flow = superlist ?? hostedSuperlist;
    if (!flow) throw new Error("Superlist is not available.");
    return flow.ownerLists();
  };
  // The WhatsApp reader runs on the owner's Mac. The hosted profile has none, except through the bridge of a paired Mac.
  // buildApp passes the file checks (reader socket, reader program). Here the default reads only the source in use.
  const whatsappEnabled = bridge ? () => bridge.paired() : !can.whatsapp ? () => false : options.whatsappEnabled ?? (() => givenSource !== undefined);
  const whatsappSetUp = bridge ? whatsappEnabled : options.whatsappSetUp ?? (() => whatsappEnabled());
  const messages = new MessageRouter({ whatsapp: whatsappMessages, email: emailMessages,
    whatsappEnabled, emailEnabled: () => emailSource.available(), now, ...(bridge ? { whatsappReplyBytes: replyBytes } : {}) });
  const drivePolicy = new DrivePolicy(rules, config.thresholds.purpose_fit_min);
  const drive = new DriveFlow({ accounts: emailAccounts, tokens, policy: drivePolicy, config, now, lifecycle, hosted: profile.hosted,
    apiFor: options.driveApiFor ?? ((a) => new GoogleDriveApi({ base: config.email.google.drive_api, upload: config.email.google.drive_upload, account: a.id,
      fetchImpl: googleFetch, bearer: googleBearer(a.id), refresh: () => tokens.invalidate(a.id) })) });
  // Without the port, this context registers no Gmail connector, so it has no Gmail write path at all.
  const gmail = !gmailWriteApi ? null : new GmailFlow({ accounts: emailAccounts, tokens, now, lifecycle, ownerAliases: () => config.email.owner_aliases,
    savedDraftHash: (accountId, draftId) => savedDraftHash(db, accountId, draftId), ownDraftHash: (agent, accountId, draftId) => ownDraftHash(db, agent, accountId, draftId),
    originsOf: (draftId) => draftOrigins(db, draftId), isForward: (accountId, draftId) => isForward(db, accountId, draftId),
    originsOfMessage: (messageId, threadId) => messageOrigins(db, messageId, threadId), originsNow: (query) => currentOrigins(db, query),
    policy: new GmailWritePolicy(rules, labels, emailPolicy, config.thresholds.purpose_fit_min),
    apiFor: gmailWriteApi });
  // Beeper runs next to a self-hosted Warden. A hosted context never opens it, whatever the caller passes.
  const beeper = profile.hosted ? undefined : ports.beeper?.open({ lifecycle, rules, executions, audit, pending, purposeFitMin: config.thresholds.purpose_fit_min, watch });
  // A fixture source without a test folder is always on, as before this fix.
  const fixtureOnly = options.granolaSource !== undefined && options.granolaHome === undefined;
  const granolaStatus = (): GranolaStatus => fixtureOnly ? { state: "ok" } : readGranolaStatus(() => granolaVault.load());
  // The 13 Notion tools share one folder. One read of the files serves all of them in one check.
  const notionFixtureOnly = options.notionSource !== undefined && options.notionHome === undefined;
  let notionMark: { at: number; stamp: string } | null = null;
  const notionStamp = () => {
    if (notionFixtureOnly) return `fixture:${[...notionSource.tools()].sort().join(",")}`;
    if (!notionMark || Date.now() - notionMark.at > 20) notionMark = { at: Date.now(), stamp: notionVault.stamp() };
    return notionMark.stamp;
  };
  // the Google sources say what an account can do now. The CLI changes the token files in another process.
  // Only the hosted profile hides tools with them. Self-hosted Warden always lists its Google tools (src/mcp/server.ts).
  const googleStamp = () => `${tokens.stamp()}#${JSON.stringify(emailAccounts.list().map((a) => [a.id, a.status, a.path]))}`;
  const toolSet = new ToolSet([{
    id: "granola", dir: granolaVault.dir,
    stamp: () => fixtureOnly ? "fixture" : granolaVault.stamp(),
    available: () => fixtureOnly || granolaVault.load()?.fingerprint != null,
  }, ...(Object.keys(NOTION_TOOLS) as NotionTool[]).map((tool): ToolSource => ({
    id: `notion:${tool}`, dir: notionVault.dir,
    stamp: notionStamp,
    available: () => notionSource.tools().has(tool),
  })), {
    id: "superlist", dir: superlistVault.dir, stamp: () => superlistVault.stamp(),
    available: () => superlistVault.load()?.fingerprint != null,
  }, {
    id: "gdrive", dir: tokens.dir, stamp: googleStamp,
    available: () => driveAccess(emailAccounts, tokens).some((a) => a.read),
  }, {
    id: CALENDAR_WRITE_TOOLS, dir: tokens.dir, stamp: googleStamp,
    available: () => calendarAccess(emailAccounts, tokens).some((a) => a.write),
  }, ...(gmail ? [{
    id: GMAIL_WRITE_TOOLS, dir: tokens.dir, stamp: googleStamp,
    available: () => gmailAccess(emailAccounts, tokens).some((a) => a.write),
  }] : []), ...(beeper ? [beeper.tools] : [])], { pollMs: options.toolSetPollMs, watch });
  const enabledSources = (): SourceId[] => {
    const on = (check: () => boolean) => { try { return check(); } catch { return false; } };
    const signals: Record<SourceId, () => boolean> = {
      vault: () => true,
      whatsapp: whatsappEnabled,
      email: () => emailSource.available(),
      granola: () => toolSet.available("granola"),
      notion: () => (Object.keys(NOTION_TOOLS) as NotionTool[]).some((tool) => toolSet.available(`notion:${tool}`)),
      // a read-only Calendar account turns Calendar on. The write tool has its own tool-set source.
      calendar: () => calendarAccess(emailAccounts, tokens).some((a) => a.read),
      drive: () => toolSet.available("gdrive"),
      superlist: () => toolSet.available("superlist"),
      beeper: () => beeper !== undefined && toolSet.available("beeper"),
    };
    return (Object.keys(signals) as SourceId[]).filter((source) => on(signals[source]));
  };
  const calendarPolicy = new CalendarPolicy(rules, config.thresholds.purpose_fit_min);
  const calendar = new CalendarFlow({ accounts: emailAccounts, tokens, policy: calendarPolicy, config, now, lifecycle, hosted: profile.hosted,
    apiFor: options.calendarApiFor ?? ((a) => new GoogleCalendarApi({ base: config.email.google.calendar_api, account: a.id,
      fetchImpl: googleFetch, bearer: googleBearer(a.id), refresh: () => tokens.invalidate(a.id) })) });
  // Without the port, this context registers no connector for these tools, so it has no path to change an event.
  const calendarEdit = ports.calendarEdit?.({ accounts: emailAccounts, tokens, rules, labels, config, lifecycle, calendar }) ?? null;
  const driveEdit = ports.driveEdit?.({ accounts: emailAccounts, tokens, rules, labels, config, lifecycle, drive, drivePolicy }) ?? null;
  // Calendar and Drive requests resume through the lifecycle. Their status words (such as clarify) and fields pass through unchanged.
  const vaultFlow = new VaultFlow({ source: vault, policy, config, now, lifecycle });
  const warden = new Warden({ vault: vaultFlow, lifecycle });
  const owner = new OwnerQueue(lifecycle);
  const feedback = new FeedbackStore(db, audit, now);
  return {
    db, vault, agents, rules, policy, audit, pending, executions, approvalTtlHours: config.approval_ttl_hours, vaultDefaults: config.defaults, warden, lifecycle, owner, feedback, labels, messageSource, messagePolicy,
    messages, whatsappMessages, emailMessages, emailAccounts, emailSource, emailPolicy, emailCheckDependencies, emailEnsureReady, attachments,
    granola, granolaPolicy, granolaVault, granolaFolders: () => granolaSource.folders(), granolaEnabled: () => toolSet.available("granola"), granolaStatus, whatsappSetUp, toolSet, enabledSources,
    notion, notionPolicy, notionVault, notionStatus,
    ...(superlist ? { superlist } : {}), ...(hostedSuperlist ? { hostedSuperlist } : {}), superlistCreate, superlistPolicy, superlistStatus, superlistLists,
    notionTools: () => notionSource.tools(),
    notionTargets: () => notionTargets(rules, notionSource),
    googleTokens: tokens, calendarPolicy, calendar, calendarEdit, drivePolicy, drive, driveEdit, gmail, ...(beeper ? { beeper } : {}),
    trust, paths, credentials, extract, profile,
    close: () => { beeper?.close(); toolSet.close(); credentials.close(); if (db.open) db.close(); },
  };
}

/** what the Connections page shows about Superlist. Local facts only. A hosted caller can report "blocked" after onSuperlistToolChange. */
export interface SuperlistStatus {
  state: "ok" | "not_connected" | "unreadable" | "not_checked" | "blocked";
  /** Hosted: an agent can add tasks now (AppOptions.superlistWrites). */
  writes?: boolean;
}

/** what the Connections page shows about Granola. Local facts only: the vault and its pinned tools. */
export interface GranolaStatus {
  state: "ok" | "not_connected" | "unreadable" | "not_checked";
}

/** what the Connections page shows about Notion. */
export interface NotionStatus {
  state: "ok" | "not_connected" | "unreadable" | "not_checked" | "blocked";
  workspace: string | null;
  /** The number of Notion tools that agents see. */
  tools: number;
  /** Upstream tools that Warden does not offer, from the last review. */
  hidden: string[];
  /** Allowed upstream tools whose schema changed since the pin. */
  changed: string[];
  reviewedAt: string | null;
}

export function readNotionStatus(load: NotionCredentialSource["load"], tools: () => number, fixture = false, blocked = false): NotionStatus {
  let credentials;
  try { credentials = load(); } catch { return { state: "unreadable", workspace: null, tools: 0, hidden: [], changed: [], reviewedAt: null }; }
  if (!credentials && !fixture) return { state: "not_connected", workspace: null, tools: 0, hidden: [], changed: [], reviewedAt: null };
  const review = credentials?.review ?? null;
  const state = !fixture && !credentials?.fingerprint ? "not_checked" : blocked || review?.changed.length ? "blocked" : "ok";
  return { state, workspace: credentials?.workspace?.name ?? null, tools: tools(), hidden: review?.hidden ?? [], changed: review?.changed ?? [], reviewedAt: review?.at ?? null };
}

export function readGranolaStatus(load: GranolaCredentialSource["load"]): GranolaStatus {
  let credentials;
  try { credentials = load(); } catch { return { state: "unreadable" }; }
  if (!credentials) return { state: "not_connected" };
  return { state: credentials.fingerprint ? "ok" : "not_checked" };
}

/** the titles of the pages that Notion rules name. Owner pages only; Warden stores no title. */
async function notionTargets(rules: RuleStore, source: NotionSource) {
  const resources = [...new Set(rules.list().map((r) => r.resource).filter((r) => notionIdOf(r) !== null))].slice(0, 50);
  const found = await Promise.all(resources.map((resource) => source.metadata(notionIdOf(resource)!).then((m) => m, () => null)));
  return resources.flatMap((resource, n) => {
    const m = found[n];
    return m ? [{ resource, name: m.title, detail: m.kind }] : [];
  });
}
