import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import type Database from "better-sqlite3";
import { AgentStore } from "./agents.js";
import { Lifecycle } from "./application/lifecycle.js";
import { AttachmentService, AttachmentStore } from "./attachments.js";
import { SqliteAuditLog } from "./audit.js";
import { buildCatalog } from "./catalog.js";
import { GoogleCalendarApi, type CalendarApi } from "./calendar/api.js";
import { CalendarFlow } from "./calendar/flow.js";
import { CalendarPolicy } from "./calendar/policy.js";
import { pathsFor, transcribeConfig, type Config } from "./config.js";
import { Warden } from "./core.js";
import { GoogleDriveApi, type DriveApi } from "./drive/api.js";
import { CALENDAR_WRITE_TOOLS, calendarAccess } from "./calendar/accounts.js";
import { driveAccess } from "./drive/accounts.js";
import { DriveFlow } from "./drive/flow.js";
import { DrivePolicy } from "./drive/policy.js";
import { ExtractSlots, extractText, textLimits } from "./extract/run.js";
import { removeStaleJobs, transcribe, TranscribeSlots } from "./extract/transcribe.js";
import { FeedbackStore } from "./feedback.js";
import { MemoryRecall } from "./memory/recall.js";
import { googleClientFrom } from "./google/oauth.js";
import { TokenStore } from "./google/tokens.js";
import { EmailAccountStore, type EmailAccountRow } from "./messages/email/accounts.js";
import type { GmailAdapter } from "./messages/email/adapter.js";
import { createReadGate, type AccountCheckDependencies } from "./messages/email/check.js";
import { EmailFlow } from "./messages/email/flow.js";
import { GmailApiAdapter } from "./messages/email/gmail-api.js";
import { GMAIL_ALLOWLIST, GmailMcpAdapter } from "./messages/email/gmail-mcp.js";
import { EmailPolicy } from "./messages/email/policy.js";
import { EmailSource } from "./messages/email/source.js";
import { MessageRouter } from "./messages/router.js";
import { UpstreamMcp } from "./upstream/mcp.js";
import { TrustGate, trustOf, type TrustedUpstream, type TrustState } from "./upstream/trust.js";
import { MessageFlow } from "./messages/flow.js";
import { LabelStore } from "./messages/labels.js";
import { MessagePolicy } from "./messages/policy.js";
import type { MessageSource } from "./messages/types.js";
import { WhatsAppSource, socketTransport } from "./messages/whatsapp.js";
import { GranolaVault } from "./granola/credentials.js";
import { GranolaFlow } from "./granola/flow.js";
import { GranolaPolicy } from "./granola/policy.js";
import { GranolaMcpSource, type GranolaSource } from "./granola/source.js";
import { GRANOLA_ALLOWLIST } from "./granola/types.js";
import type { SourceId } from "./mcp/instructions.js";
import { FileStamps, ToolSet, type ToolSource } from "./mcp/tool-set.js";
import { NotionVault } from "./notion/credentials.js";
import { NotionFlow } from "./notion/flow.js";
import { NOTION_ALLOWLIST, NOTION_TOOLS } from "./notion/mapping.js";
import { NotionPolicy } from "./notion/policy.js";
import { NotionMcpSource, type NotionSource } from "./notion/source.js";
import { notionIdOf, type NotionTool } from "./notion/types.js";
import { OwnerQueue } from "./owner-queue.js";
import { WriteExecutionStore } from "./executions.js";
import { PendingStore } from "./pending.js";
import { SqlitePolicy } from "./policy.js";
import { clockFrom, type Clock } from "./ports/clock.js";
import { LocalCredentialStore, type CredentialStore } from "./ports/credentials.js";
import { localPorts } from "./ports/local.js";
import type { Logger } from "./ports/logger.js";
import type { Paths } from "./ports/paths.js";
import { capabilitiesOf, SELF_HOSTED, type RuntimeProfile } from "./ports/profile.js";
import { noApprovalNotifier, webApprovalNotifier } from "./ports/approval-notify.js";
import { hostedWording, selfHostedWording } from "./approvals/wording.js";
import type { SecretStore } from "./ports/secrets.js";
import { RuleStore } from "./rules.js";
import type { Resolver } from "./types.js";
import { VaultSource } from "./vault.js";
import { VaultFlow } from "./vault-flow.js";

export interface App {
  db: Database.Database;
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
  warden: Warden;
  /** The shared request lifecycle. Each connector registers in it. */
  lifecycle: Lifecycle;
  owner: OwnerQueue;
  feedback: FeedbackStore;
  /** memory recall for agents, through the memory_recall MCP tool only. */
  memoryRecall: MemoryRecall;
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
  granolaVault: GranolaVault;
  /** the Granola tools show only while Granola is connected and its tools are pinned. */
  granolaEnabled: () => boolean;
  /** the upstream sources whose tools come and go. Sessions subscribe to changes. */
  toolSet: ToolSet;
  /** the sources that are on now, from the same signals as the tools. No network call. */
  enabledSources: () => SourceId[];
  granolaFolders: () => Promise<import("./granola/types.js").FolderInfo[]>;
  notion: NotionFlow;
  notionPolicy: NotionPolicy;
  notionVault: NotionVault;
  /** the Notion tools that agents see now. Empty until warden notion connect and a pinned tool list. */
  notionTools: () => ReadonlySet<NotionTool>;
  /** local facts for the Connections page. No Notion call. */
  notionStatus: () => NotionStatus;
  /** local facts for the Connections page. No Granola call. */
  granolaStatus: () => GranolaStatus;
  /** true when the WhatsApp reader was ever set up: the reader program or its socket exists. Local facts only. */
  whatsappSetUp: () => boolean;
  /** Names for Notion rule targets, for the owner's pages only. */
  notionTargets: () => Promise<Array<{ resource: string; name: string; detail: string | null }>>;
  /** Google tokens, shared by Gmail, Google Calendar and Google Drive. */
  googleTokens: TokenStore;
  calendarPolicy: CalendarPolicy;
  calendar: CalendarFlow;
  drivePolicy: DrivePolicy;
  drive: DriveFlow;
  /** which upstreams accept a changed tool on their own. Read from config.yaml at each decision; never written here. */
  trust: TrustGate;
  /** The paths of this context. They are fixed when the context opens. */
  paths: Paths;
  /** The connector credentials of this context: access tokens and a change event. No refresh token leaves it. */
  credentials: CredentialStore;
  /** The extractor and transcription slots of this context. Another context has its own. */
  extract: { text: ExtractSlots; voice: TranscribeSlots };
  /** Self-hosted (the default) or hosted. The transports and the tool list read it. */
  profile: RuntimeProfile;
  close(): void;
}

export interface AppOptions {
  /** Tests pass a fixture source. The default asks warden-whatsapp-reader over its socket. */
  messageSource?: MessageSource;
  /** A presence hint only. Routing must not query private reader metadata. */
  whatsappEnabled?: () => boolean;
  /** Tests say whether the WhatsApp reader was set up. The default looks for the reader program and its socket. */
  whatsappSetUp?: () => boolean;
  emailAdapterFor?: (account: EmailAccountRow) => GmailAdapter;
  emailCheckDependencies?: Omit<AccountCheckDependencies, "accounts">;
  /** Tests replace the Granola MCP source. */
  granolaSource?: GranolaSource;
  granolaFetch?: typeof fetch;
  /** Tests point the Granola credentials at a temporary folder. Then the files decide availability, also with a fixture source. */
  granolaHome?: string;
  /** Tests point the Google tokens at a temporary folder. */
  googleHome?: string;
  toolSetPollMs?: number;
  /** Tests replace the Notion MCP source. */
  notionSource?: NotionSource;
  notionFetch?: typeof fetch;
  /** Tests point the Notion credentials at a temporary folder. Then the files decide which tools show. */
  notionHome?: string;
  /** Tests pass a fake Google Calendar client. */
  calendarApiFor?: (account: EmailAccountRow) => CalendarApi;
  /** Tests pass a fake Google Drive client. */
  driveApiFor?: (account: EmailAccountRow) => DriveApi;
  /** reads the trust keys at each decision. The CLI reads config.yaml again. It can only lower the trust in `config`. */
  readTrust?: () => TrustState;
  /** Tests only: the fake upstream origins that count as the publisher. */
  trustPublishers?: Partial<Record<TrustedUpstream, string>>;
  /** Tests point the start-up cleanup of old transcription folders at a temporary folder. Default: os.tmpdir(). */
  transcribeTmpRoot?: string;
  /** The ports that the caller already has. buildApp makes a local port for each one that is absent. */
  ports?: Partial<Pick<TenantPorts, "paths" | "secrets" | "logger" | "profile">>;
}

/**
 * What one Warden context needs from outside (refactor plan, section 3.5). The composition root passes these values.
 * Nothing below this point reads WARDEN_HOME or process.env.
 */
export interface TenantPorts {
  /** A loaded settings snapshot. A check of it is synchronous. */
  config: Config;
  /** The SQLite file of this owner. The ledger stays next to the core. */
  db: Database.Database;
  resolver: Resolver;
  paths: Paths;
  secrets: SecretStore;
  clock: Clock;
  logger: Logger;
  /** Default: self-hosted. */
  profile?: RuntimeProfile;
}

/**
 * The call that every test and the CLI use. It is a thin wrapper: it makes the local ports of this process and
 * calls createTenantContext. The paths are resolved one time, here, so they stay fixed for the life of the context.
 */
export function buildApp(config: Config, db: Database.Database, resolver: Resolver, now?: () => Date, options: AppOptions = {}): App {
  const local = localPorts({ paths: options.ports?.paths ?? pathsFor(config), logger: options.ports?.logger });
  return createTenantContext({ config, db, resolver, paths: local.paths, secrets: options.ports?.secrets ?? local.secrets, clock: clockFrom(now), logger: local.logger,
    profile: options.ports?.profile ?? local.profile }, options);
}

export function createTenantContext(ports: TenantPorts, options: AppOptions = {}): App {
  const { config, db, resolver, paths, clock, logger } = ports;
  // One clock for every store. `now` is a Date clock and `ms` is the same instant in milliseconds.
  const { now, ms } = clock;
  const profile = ports.profile ?? SELF_HOSTED;
  const can = capabilitiesOf(profile);
  const vault = new VaultSource(db);
  vault.seed(buildCatalog(config.subject.name));
  const agents = new AgentStore(db);
  const rules = new RuleStore(db);
  const policy = new SqlitePolicy(rules, config.defaults, config.thresholds.purpose_fit_min);
  const audit = new SqliteAuditLog(db);
  const trust = new TrustGate({ read: options.readTrust ?? (() => trustOf(config)), ceiling: trustOf(config), audit, now, publishers: options.trustPublishers });
  const pending = new PendingStore(db, now, audit);
  const executions = new WriteExecutionStore(db, now, audit);
  const transaction = <T>(run: () => T): T => db.transaction(run).immediate();
  // One lifecycle for every connector: approvals, the purpose check, the audit log and the write protocol.
  const lifecycle = new Lifecycle({ pending, executions, audit, resolver, agents, approvalTtlHours: config.approval_ttl_hours, now, transaction,
    // The self-hosted text names the local command. The link to the approval page is off unless web.approval_origin is set.
    wording: can.localCommands ? selfHostedWording : hostedWording,
    notifier: config.web.approval_origin ? webApprovalNotifier(config.web.approval_origin) : noApprovalNotifier });
  const labels = new LabelStore(db);
  const messageSource = options.messageSource ?? new WhatsAppSource(socketTransport(paths.readerSocket));
  const messagePolicy = new MessagePolicy(rules, labels, config.thresholds.purpose_fit_min);
  const attachmentStore = new AttachmentStore(db, now, config.attachments.handle_ttl_minutes);
  const whatsappMessages = new MessageFlow({ source: messageSource, policy: messagePolicy, config, now, lifecycle, attachments: attachmentStore });
  const emailAccounts = new EmailAccountStore(db, ms);
  const googleDir = options.googleHome ?? paths.googleDir;
  // The token store keeps the system clock, as before this phase: a test clock must not change when a token counts as expired.
  const tokens = new TokenStore(googleDir, () => googleClientFrom(config, ports.secrets)).useLogger(logger);
  const upstreamFor = (a: EmailAccountRow) => new UpstreamMcp({ url: config.email.google.gmail_mcp,
    allowlist: GMAIL_ALLOWLIST, bearer: () => tokens.fresh(a.id), refresh: () => tokens.invalidate(a.id) });
  const defaultChecks = { tokens, upstreamFor, labelsCount: async (_a: EmailAccountRow, token: string) => {
    const res = await fetch(`${config.email.google.gmail_api}/labels`, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Gmail labels HTTP ${res.status}`);
    const body = await res.json() as { labels?: unknown };
    if (!Array.isArray(body.labels)) throw new Error("Gmail returned an invalid label list.");
    return body.labels.length;
  } };
  const emailCheckDependencies: AccountCheckDependencies = { accounts: emailAccounts, trusted: () => trust.trusted("gmail"), publisher: trust.publisher("gmail"), audit,
    ...(options.emailCheckDependencies ?? defaultChecks) };
  const emailEnsureReady = createReadGate(emailCheckDependencies, (result) => {
    try { for (const line of result.lines) console.error(`[warden] email_check: ${line}`); }
    catch { /* Diagnostics must not change a request. */ }
  });
  const apiAdapter = (a: EmailAccountRow) => new GmailApiAdapter({ base: config.email.google.gmail_api, bearer: () => tokens.fresh(a.id), refresh: () => tokens.invalidate(a.id) });
  const adapterFor = options.emailAdapterFor ?? ((a: EmailAccountRow): GmailAdapter =>
    a.path === "api" ? apiAdapter(a) : new GmailMcpAdapter(upstreamFor(a), () => emailEnsureReady(a)));
  // the read-only token also works for the Gmail API, so both paths read attachment bytes there.
  const attachmentAdapterFor = options.emailAdapterFor ?? apiAdapter;
  const emailSource = new EmailSource({ accounts: emailAccounts, adapterFor, attachmentAdapterFor, ensureReady: emailEnsureReady,
    ownerAliases: () => config.email.owner_aliases, config: config.email });
  const emailPolicy = new EmailPolicy(rules, labels, config.thresholds.purpose_fit_min);
  const emailMessages = new EmailFlow({ source: emailSource, policy: emailPolicy, config, now, lifecycle, attachments: attachmentStore });
  const extract = { text: new ExtractSlots(), voice: new TranscribeSlots() };
  const attachments = new AttachmentService({ store: attachmentStore, audit, maxBytes: config.attachments.max_bytes, now, transaction,
    text: textLimits(config.attachments.text),
    transcribe: transcribeConfig(config),
    // The slots belong to this context. They were module counters before.
    extract: (type, bytes, limits, run) => extractText(type, bytes, limits, { ...run, slots: extract.text }),
    transcriber: (type, bytes, settings, maxChars, run) => transcribe(type, bytes, settings, maxChars, { ...run, slots: extract.voice }),
    backends: { whatsapp: whatsappMessages.attachmentBackend, email: emailMessages.attachmentBackend } });
  // a crash or a kill can leave a job folder with audio behind. A running job is never older than the timeout.
  removeStaleJobs(options.transcribeTmpRoot ?? tmpdir(), config.attachments.transcribe.timeout_ms);
  const granolaDir = options.granolaHome ?? paths.upstreamDir("granola");
  const granolaVault = new GranolaVault(granolaDir, ms, options.granolaFetch).useLogger(logger);
  const granolaPolicy = new GranolaPolicy(rules);
  const granolaSource = options.granolaSource ?? new GranolaMcpSource({
    upstream: new UpstreamMcp({ url: config.granola.mcp_url, allowlist: GRANOLA_ALLOWLIST, textResult: true,
      bearer: () => granolaVault.fresh(), refresh: async () => granolaVault.invalidate() }),
    vault: granolaVault, cacheMs: config.granola.cache_seconds * 1000, now: ms,
    trusted: () => trust.trusted("granola"), publisher: trust.publisher("granola"), audit,
  });
  const granola = new GranolaFlow({ source: granolaSource, policy: granolaPolicy, config, now, lifecycle });
  const notionDir = options.notionHome ?? paths.upstreamDir("notion");
  const notionVault = new NotionVault(notionDir, ms, options.notionFetch).useLogger(logger);
  const credentials = new LocalCredentialStore({ google: tokens, notion: notionVault, granola: granolaVault, pollMs: options.toolSetPollMs });
  const notionPolicy = new NotionPolicy(rules);
  const notionMcp = options.notionSource ? null : new NotionMcpSource({
    upstream: new UpstreamMcp({ url: config.notion.mcp_url, allowlist: NOTION_ALLOWLIST, textResult: true, fetchImpl: options.notionFetch,
      bearer: () => notionVault.fresh(), refresh: async () => notionVault.invalidate() }),
    vault: notionVault, cacheMs: config.notion.cache_seconds * 1000, now: ms,
    trusted: () => trust.trusted("notion"), publisher: trust.publisher("notion"), audit,
  });
  const notionSource: NotionSource = options.notionSource ?? notionMcp!;
  const notionWorkspace = () => { try { return notionVault.load()?.workspace?.name ?? null; } catch { return null; } };
  const notion = new NotionFlow({ source: notionSource, policy: notionPolicy, config, now, lifecycle, workspace: notionWorkspace });
  const notionStatus = (): NotionStatus => {
    let credentials;
    try { credentials = notionVault.load(); } catch { return { state: "unreadable", workspace: null, tools: 0, hidden: [], changed: [], reviewedAt: null }; }
    if (!credentials && !options.notionSource) return { state: "not_connected", workspace: null, tools: 0, hidden: [], changed: [], reviewedAt: null };
    const review = credentials?.review ?? null;
    const state = !options.notionSource && !credentials?.fingerprint ? "not_checked" : notionMcp?.blocked || review?.changed.length ? "blocked" : "ok";
    return { state, workspace: credentials?.workspace?.name ?? null, tools: notionSource.tools().size, hidden: review?.hidden ?? [], changed: review?.changed ?? [], reviewedAt: review?.at ?? null };
  };
  // The WhatsApp reader runs on the owner's Mac. The hosted profile has none.
  const whatsappEnabled = !can.whatsapp ? () => false : options.whatsappEnabled ?? (() => options.messageSource !== undefined || existsSync(paths.readerSocket));
  const whatsappSetUp = options.whatsappSetUp ?? (() => whatsappEnabled() || existsSync(paths.readerBinary));
  const messages = new MessageRouter({ whatsapp: whatsappMessages, email: emailMessages,
    whatsappEnabled, emailEnabled: () => emailSource.available() });
  const drivePolicy = new DrivePolicy(rules, config.thresholds.purpose_fit_min);
  const drive = new DriveFlow({ accounts: emailAccounts, tokens, policy: drivePolicy, config, now, lifecycle,
    apiFor: options.driveApiFor ?? ((a) => new GoogleDriveApi({ base: config.email.google.drive_api, upload: config.email.google.drive_upload, account: a.id,
      bearer: () => tokens.fresh(a.id), refresh: () => tokens.invalidate(a.id) })) });
  // A fixture source without a test folder is always on, as before this fix.
  const fixtureOnly = options.granolaSource !== undefined && options.granolaHome === undefined;
  const granolaStatus = (): GranolaStatus => {
    if (fixtureOnly) return { state: "ok" };
    let credentials;
    try { credentials = granolaVault.load(); } catch { return { state: "unreadable" }; }
    if (!credentials) return { state: "not_connected" };
    return { state: credentials.fingerprint ? "ok" : "not_checked" };
  };
  // The 13 Notion tools share one folder. One read of the files serves all of them in one check.
  const notionFixtureOnly = options.notionSource !== undefined && options.notionHome === undefined;
  // A file is read and hashed again only when its stat changed.
  const stamps = new FileStamps();
  let notionMark: { at: number; stamp: string } | null = null;
  const notionStamp = () => {
    if (notionFixtureOnly) return `fixture:${[...notionSource.tools()].sort().join(",")}`;
    if (!notionMark || Date.now() - notionMark.at > 20) notionMark = { at: Date.now(), stamp: stamps.of(notionDir, ["credentials.enc", "key"]) };
    return notionMark.stamp;
  };
  // the Drive tools show while a Google account holds a Drive scope. The CLI changes the token files in another process.
  // gcal_create_event uses the same stamp. It shows while a Google account holds the Calendar write scope.
  const googleStamp = () => {
    let names: string[] = [];
    try { names = readdirSync(tokens.dir).filter((n) => n.endsWith(".json")).sort(); } catch { /* No folder yet. */ }
    return `${stamps.of(tokens.dir, names)}#${JSON.stringify(emailAccounts.list().map((a) => [a.id, a.status]))}`;
  };
  const toolSet = new ToolSet([{
    id: "granola", dir: granolaDir,
    stamp: () => fixtureOnly ? "fixture" : stamps.of(granolaDir, ["credentials.enc", "key"]),
    available: () => fixtureOnly || granolaVault.load()?.fingerprint != null,
  }, ...(Object.keys(NOTION_TOOLS) as NotionTool[]).map((tool): ToolSource => ({
    id: `notion:${tool}`, dir: notionDir,
    stamp: notionStamp,
    available: () => notionSource.tools().has(tool),
  })), {
    id: "gdrive", dir: tokens.dir, stamp: googleStamp,
    available: () => driveAccess(emailAccounts, tokens).some((a) => a.read),
  }, {
    id: CALENDAR_WRITE_TOOLS, dir: tokens.dir, stamp: googleStamp,
    available: () => calendarAccess(emailAccounts, tokens).some((a) => a.write),
  }], { pollMs: options.toolSetPollMs });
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
    };
    return (Object.keys(signals) as SourceId[]).filter((source) => on(signals[source]));
  };
  const calendarPolicy = new CalendarPolicy(rules, config.thresholds.purpose_fit_min);
  const calendar = new CalendarFlow({ accounts: emailAccounts, tokens, policy: calendarPolicy, config, now, lifecycle,
    apiFor: options.calendarApiFor ?? ((a) => new GoogleCalendarApi({ base: config.email.google.calendar_api, account: a.id,
      bearer: () => tokens.fresh(a.id), refresh: () => tokens.invalidate(a.id) })) });
  // Calendar and Drive requests resume through the lifecycle. Their status words (such as clarify) and fields pass through unchanged.
  const vaultFlow = new VaultFlow({ source: vault, policy, config, now, lifecycle });
  const warden = new Warden({ vault: vaultFlow, lifecycle });
  const owner = new OwnerQueue(lifecycle);
  const feedback = new FeedbackStore(db, audit, now);
  const memoryRecall = new MemoryRecall(db, audit, config.memory.recall, now);
  return {
    db, vault, agents, rules, policy, audit, pending, executions, approvalTtlHours: config.approval_ttl_hours, warden, lifecycle, owner, feedback, memoryRecall, labels, messageSource, messagePolicy,
    messages, whatsappMessages, emailMessages, emailAccounts, emailSource, emailPolicy, emailCheckDependencies, emailEnsureReady, attachments,
    granola, granolaPolicy, granolaVault, granolaFolders: () => granolaSource.folders(), granolaEnabled: () => toolSet.available("granola"), granolaStatus, whatsappSetUp, toolSet, enabledSources,
    notion, notionPolicy, notionVault, notionStatus,
    notionTools: () => notionSource.tools(),
    notionTargets: () => notionTargets(rules, notionSource),
    googleTokens: tokens, calendarPolicy, calendar, drivePolicy, drive,
    trust, paths, credentials, extract, profile,
    close: () => { toolSet.close(); credentials.close(); if (db.open) db.close(); },
  };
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

/** the titles of the pages that Notion rules name. Owner pages only; Warden stores no title. */
async function notionTargets(rules: RuleStore, source: NotionSource) {
  const resources = [...new Set(rules.list().map((r) => r.resource).filter((r) => notionIdOf(r) !== null))].slice(0, 50);
  const found = await Promise.all(resources.map((resource) => source.metadata(notionIdOf(resource)!).then((m) => m, () => null)));
  return resources.flatMap((resource, n) => {
    const m = found[n];
    return m ? [{ resource, name: m.title, detail: m.kind }] : [];
  });
}
