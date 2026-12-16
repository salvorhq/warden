import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import type Database from "better-sqlite3";
import { AgentStore } from "./agents.js";
import { AttachmentService, AttachmentStore } from "./attachments.js";
import { SqliteAuditLog } from "./audit.js";
import { buildCatalog } from "./catalog.js";
import { GoogleCalendarApi, type CalendarApi } from "./calendar/api.js";
import { CalendarFlow } from "./calendar/flow.js";
import { CalendarPolicy } from "./calendar/policy.js";
import { googleHome, granolaHome, notionHome, readerPath, transcribeConfig, whatsappSocketPath, type Config } from "./config.js";
import { Warden } from "./core.js";
import { GoogleDriveApi, type DriveApi } from "./drive/api.js";
import { CALENDAR_WRITE_TOOLS, calendarAccess } from "./calendar/accounts.js";
import { driveAccess } from "./drive/accounts.js";
import { DriveFlow } from "./drive/flow.js";
import { DrivePolicy } from "./drive/policy.js";
import { textLimits } from "./extract/run.js";
import { removeStaleJobs } from "./extract/transcribe.js";
import { FeedbackStore } from "./feedback.js";
import { MemoryRecall } from "./memory/recall.js";
import { googleClient } from "./google/oauth.js";
import { TokenStore } from "./google/tokens.js";
import { EmailAccountStore, type EmailAccountRow } from "./messages/email/accounts.js";
import type { GmailAdapter } from "./messages/email/adapter.js";
import { createReadGate, type AccountCheckDependencies } from "./messages/email/check.js";
import { EmailFlow } from "./messages/email/flow.js";
import { GmailApiAdapter } from "./messages/email/gmail-api.js";
import { GMAIL_ALLOWLIST, GmailMcpAdapter } from "./messages/email/gmail-mcp.js";
import { EmailPolicy } from "./messages/email/policy.js";
import { EmailSource } from "./messages/email/source.js";
import { asResumeResponse, MessageRouter } from "./messages/router.js";
import { UpstreamMcp } from "./upstream/mcp.js";
import { TrustGate, trustOf, type TrustedUpstream, type TrustState } from "./upstream/trust.js";
import { MessageFlow } from "./messages/flow.js";
import { LabelStore } from "./messages/labels.js";
import { MessagePolicy } from "./messages/policy.js";
import { isCalendarOperation, isDriveOperation, type MessageSource } from "./messages/types.js";
import { WhatsAppSource, socketTransport } from "./messages/whatsapp.js";
import { GranolaVault } from "./granola/credentials.js";
import { GranolaFlow } from "./granola/flow.js";
import { GranolaPolicy } from "./granola/policy.js";
import { GranolaMcpSource, type GranolaSource } from "./granola/source.js";
import { GRANOLA_ALLOWLIST } from "./granola/types.js";
import type { SourceId } from "./mcp/instructions.js";
import { fileStamp, ToolSet, type ToolSource } from "./mcp/tool-set.js";
import { NotionVault } from "./notion/credentials.js";
import { NotionFlow } from "./notion/flow.js";
import { NOTION_ALLOWLIST, NOTION_TOOLS } from "./notion/mapping.js";
import { NotionPolicy } from "./notion/policy.js";
import { NotionMcpSource, type NotionSource } from "./notion/source.js";
import { notionIdOf, type NotionTool } from "./notion/types.js";
import { OwnerQueue } from "./owner-queue.js";
import { PendingStore } from "./pending.js";
import { SqlitePolicy } from "./policy.js";
import { RuleStore } from "./rules.js";
import type { Resolver } from "./types.js";
import { VaultSource } from "./vault.js";

export interface App {
  db: Database.Database;
  vault: VaultSource;
  agents: AgentStore;
  rules: RuleStore;
  policy: SqlitePolicy;
  audit: SqliteAuditLog;
  pending: PendingStore;
  /** the configured approval TTL. The web pages use it for an audit entry whose pending request is not on file. */
  approvalTtlHours: number;
  warden: Warden;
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
}

export function buildApp(config: Config, db: Database.Database, resolver: Resolver, now?: () => Date, options: AppOptions = {}): App {
  const vault = new VaultSource(db);
  vault.seed(buildCatalog(config.subject.name));
  const agents = new AgentStore(db);
  const rules = new RuleStore(db);
  const policy = new SqlitePolicy(rules, config.defaults, config.thresholds.purpose_fit_min);
  const audit = new SqliteAuditLog(db);
  const trust = new TrustGate({ read: options.readTrust ?? (() => trustOf(config)), ceiling: trustOf(config), audit, now, publishers: options.trustPublishers });
  const pending = new PendingStore(db, now, audit);
  const transaction = <T>(run: () => T): T => db.transaction(run).immediate();
  const labels = new LabelStore(db);
  const messageSource = options.messageSource ?? new WhatsAppSource(socketTransport(whatsappSocketPath(config)));
  const messagePolicy = new MessagePolicy(rules, labels, config.thresholds.purpose_fit_min);
  const clock = now ?? (() => new Date());
  const attachmentStore = new AttachmentStore(db, clock, config.attachments.handle_ttl_minutes);
  const whatsappMessages = new MessageFlow({ source: messageSource, resolver, policy: messagePolicy, pending, audit, config, now, transaction, attachments: attachmentStore });
  const emailAccounts = new EmailAccountStore(db, now ? () => now().getTime() : Date.now);
  const googleDir = options.googleHome ?? googleHome();
  const tokens = new TokenStore(googleDir, () => googleClient(config));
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
  const emailMessages = new EmailFlow({ source: emailSource, policy: emailPolicy, resolver, pending, audit, config, now, transaction, attachments: attachmentStore });
  const attachments = new AttachmentService({ store: attachmentStore, audit, maxBytes: config.attachments.max_bytes, now: clock, transaction,
    text: textLimits(config.attachments.text),
    transcribe: transcribeConfig(config),
    backends: { whatsapp: whatsappMessages.attachmentBackend, email: emailMessages.attachmentBackend } });
  // a crash or a kill can leave a job folder with audio behind. A running job is never older than the timeout.
  removeStaleJobs(options.transcribeTmpRoot ?? tmpdir(), config.attachments.transcribe.timeout_ms);
  const granolaDir = options.granolaHome ?? granolaHome();
  const granolaVault = new GranolaVault(granolaDir, now ? () => now().getTime() : Date.now, options.granolaFetch);
  const granolaPolicy = new GranolaPolicy(rules);
  const granolaSource = options.granolaSource ?? new GranolaMcpSource({
    upstream: new UpstreamMcp({ url: config.granola.mcp_url, allowlist: GRANOLA_ALLOWLIST, textResult: true,
      bearer: () => granolaVault.fresh(), refresh: async () => granolaVault.invalidate() }),
    vault: granolaVault, cacheMs: config.granola.cache_seconds * 1000, now: now ? () => now().getTime() : Date.now,
    trusted: () => trust.trusted("granola"), publisher: trust.publisher("granola"), audit,
  });
  const granola = new GranolaFlow({ source: granolaSource, policy: granolaPolicy, pending, audit, config, now, transaction });
  const notionDir = options.notionHome ?? notionHome();
  const notionVault = new NotionVault(notionDir, now ? () => now().getTime() : Date.now, options.notionFetch);
  const notionPolicy = new NotionPolicy(rules);
  const notionMcp = options.notionSource ? null : new NotionMcpSource({
    upstream: new UpstreamMcp({ url: config.notion.mcp_url, allowlist: NOTION_ALLOWLIST, textResult: true, fetchImpl: options.notionFetch,
      bearer: () => notionVault.fresh(), refresh: async () => notionVault.invalidate() }),
    vault: notionVault, cacheMs: config.notion.cache_seconds * 1000, now: now ? () => now().getTime() : Date.now,
    trusted: () => trust.trusted("notion"), publisher: trust.publisher("notion"), audit,
  });
  const notionSource: NotionSource = options.notionSource ?? notionMcp!;
  const notionWorkspace = () => { try { return notionVault.load()?.workspace?.name ?? null; } catch { return null; } };
  const notion = new NotionFlow({ source: notionSource, policy: notionPolicy, pending, audit, config, now, transaction, workspace: notionWorkspace });
  const notionStatus = (): NotionStatus => {
    let credentials;
    try { credentials = notionVault.load(); } catch { return { state: "unreadable", workspace: null, tools: 0, hidden: [], changed: [], reviewedAt: null }; }
    if (!credentials && !options.notionSource) return { state: "not_connected", workspace: null, tools: 0, hidden: [], changed: [], reviewedAt: null };
    const review = credentials?.review ?? null;
    const state = !options.notionSource && !credentials?.fingerprint ? "not_checked" : notionMcp?.blocked || review?.changed.length ? "blocked" : "ok";
    return { state, workspace: credentials?.workspace?.name ?? null, tools: notionSource.tools().size, hidden: review?.hidden ?? [], changed: review?.changed ?? [], reviewedAt: review?.at ?? null };
  };
  const whatsappEnabled = options.whatsappEnabled ?? (() => options.messageSource !== undefined || existsSync(whatsappSocketPath(config)));
  const whatsappSetUp = options.whatsappSetUp ?? (() => whatsappEnabled() || existsSync(readerPath()));
  const messages = new MessageRouter({ whatsapp: whatsappMessages, email: emailMessages,
    whatsappEnabled, emailEnabled: () => emailSource.available(), pending });
  const drivePolicy = new DrivePolicy(rules, config.thresholds.purpose_fit_min);
  const drive = new DriveFlow({ accounts: emailAccounts, tokens, policy: drivePolicy, resolver, pending, audit, config, now, transaction,
    apiFor: options.driveApiFor ?? ((a) => new GoogleDriveApi({ base: config.email.google.drive_api, upload: config.email.google.drive_upload, account: a.id,
      bearer: () => tokens.fresh(a.id), refresh: () => tokens.invalidate(a.id) })) });
  // Shared connector prep: each connector registers its resume route here, in one place.
  messages.register({ id: "granola", owns: (r) => r.granola !== null, resume: async (ctx, id, answer) => asResumeResponse(await granola.resume(ctx, id, answer)) });
  messages.register({ id: "notion", owns: (r) => r.notion !== null, resume: async (ctx, id, answer) => asResumeResponse(await notion.resume(ctx, id, answer)) });
  // a Drive request resumes in the Drive flow. As for Calendar, its status words (such as clarify) and fields pass through unchanged.
  messages.register({ id: "gdrive", owns: (r) => r.operation !== null && isDriveOperation(r.operation), resume: async (ctx, id, answer) => drive.resume(ctx, id, answer) });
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
  let notionMark: { at: number; stamp: string } | null = null;
  const notionStamp = () => {
    if (notionFixtureOnly) return `fixture:${[...notionSource.tools()].sort().join(",")}`;
    if (!notionMark || Date.now() - notionMark.at > 20) notionMark = { at: Date.now(), stamp: fileStamp(notionDir, ["credentials.enc", "key"]) };
    return notionMark.stamp;
  };
  // the Drive tools show while a Google account holds a Drive scope. The CLI changes the token files in another process.
  // gcal_create_event uses the same stamp. It shows while a Google account holds the Calendar write scope.
  const googleStamp = () => {
    let names: string[] = [];
    try { names = readdirSync(tokens.dir).filter((n) => n.endsWith(".json")).sort(); } catch { /* No folder yet. */ }
    return `${fileStamp(tokens.dir, names)}#${JSON.stringify(emailAccounts.list().map((a) => [a.id, a.status]))}`;
  };
  const toolSet = new ToolSet([{
    id: "granola", dir: granolaDir,
    stamp: () => fixtureOnly ? "fixture" : fileStamp(granolaDir, ["credentials.enc", "key"]),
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
  const calendar = new CalendarFlow({ accounts: emailAccounts, tokens, policy: calendarPolicy, resolver, pending, audit, config, now, transaction,
    apiFor: options.calendarApiFor ?? ((a) => new GoogleCalendarApi({ base: config.email.google.calendar_api, account: a.id,
      bearer: () => tokens.fresh(a.id), refresh: () => tokens.invalidate(a.id) })) });
  // calendar requests resume in the calendar flow. Its status words (such as clarify) and fields pass through unchanged.
  messages.register({ id: "gcal", owns: (r) => r.operation !== null && isCalendarOperation(r.operation),
    resume: async (ctx, id, answer) => calendar.resume(ctx, id, answer) });
  const warden = new Warden({ source: vault, resolver, policy, pending, audit, config, now, transaction, messages });
  const owner = new OwnerQueue(db, pending, agents, vault, policy, audit, now, messagePolicy, granolaPolicy, notionPolicy);
  const feedback = new FeedbackStore(db, audit, now);
  const memoryRecall = new MemoryRecall(db, audit, config.memory.recall, now);
  return {
    db, vault, agents, rules, policy, audit, pending, approvalTtlHours: config.approval_ttl_hours, warden, owner, feedback, memoryRecall, labels, messageSource, messagePolicy,
    messages, whatsappMessages, emailMessages, emailAccounts, emailSource, emailPolicy, emailCheckDependencies, emailEnsureReady, attachments,
    granola, granolaPolicy, granolaVault, granolaFolders: () => granolaSource.folders(), granolaEnabled: () => toolSet.available("granola"), granolaStatus, whatsappSetUp, toolSet, enabledSources,
    notion, notionPolicy, notionVault, notionStatus,
    notionTools: () => notionSource.tools(),
    notionTargets: () => notionTargets(rules, notionSource),
    googleTokens: tokens, calendarPolicy, calendar, drivePolicy, drive,
    trust,
    close: () => { toolSet.close(); if (db.open) db.close(); },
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
