/**
 * The hosted entry (hosted plan v3, section 4.3, items S1 to S8). A Cloudflare Durable Object imports the
 * core from here: the context root, the schema, the port types and the request handlers (docs/hosted-handlers.md).
 * Nothing here is local-only: no SQLite driver, no child process, no socket and no file wiring of the local runtime.
 *
 * Two CI checks read this file as their start point: scripts/check-hosted-imports.mjs (the import graph) and
 * scripts/check-module-state.mjs. The second one finds the forms of mutable module-level state that its header
 * lists, in the modules that it reaches. It does not see every form (a write through an alias, for example), and a
 * module-state-ok comment opts a value out with a reason. Review new top-level state by hand as well.
 */

// The context root.
export { createTenantContext } from "./tenant-context.js";
export type { AppOptions, GranolaStatus, NotionStatus, SuperlistStatus, TenantContext, TenantCredentialParts, TenantPorts } from "./tenant-context.js";

// The schema, applied to a database that is already open.
export { initSchema, SCHEMA_VERSION } from "./store/sqlite/migrations/index.js";

// S1: the SqlDatabase port.
export { PORTABLE_PRAGMAS } from "./ports/sql.js";
export type { SqlDatabase, SqlPragmaOptions, SqlRunResult, SqlStatement, SqlTransaction } from "./ports/sql.js";

// S2: the parts that a Worker cannot run come in through ports.
export { UNAVAILABLE_ATTACHMENT_TEXT } from "./ports/attachment-text.js";
export type { AttachmentText, AttachmentTextRun, ExtractTextFn, TextLimits, TextResult, TextStatus, TranscribeConfig, TranscribeFn } from "./ports/attachment-text.js";
export { unavailableMessageSource } from "./messages/unavailable.js";
export type { MessageSource } from "./messages/types.js";

// The bridge to the owner's Mac: the port of the core, and the portable protocol that both sides check. The
// local side (src/bridge/local/) is never exported here.
export type { BridgeAttachmentText, HostedWhatsAppBridge } from "./ports/whatsapp-bridge.js";
export * from "./bridge/protocol.js";
export * from "./bridge/validate.js";
export * from "./bridge/whatsapp-contract.js";
export * from "./bridge/beeper-contract.js";
// The Beeper writes: the text that a draft or a message can have, and the rules. A new draft needs no approval by default, an Allow for
// it needs one exact chat, and every send asks (BeeperPolicy.send).
export { checkText as checkBeeperText, MAX_TEXT as MAX_BEEPER_TEXT } from "./beeper/check-text.js";
export { BeeperPolicy, type BeeperInput, type BeeperOp } from "./beeper/policy.js";
export { ALL_BEEPER, beeperAccountUri, beeperChatUri, isBeeperId, isBeeperResource, parseBeeperAccount, parseBeeperChat } from "./beeper/uri.js";
export { HOSTED_WHATSAPP_LOCATOR_KEYS, HOSTED_WHATSAPP_TYPE, hostedWhatsAppLocator, isSupportedMedia, mediaType, safeName, safeWhatsAppName, type HostedWhatsAppLocator } from "./attachments.js";
export type { ChatRef, CheckResult, DigestEntry, Message, QueryOperation, ReadRange, SearchFilter } from "./messages/types.js";
export { CHAT_URI, chatOfMessage, isQueryOperation, MESSAGE_QUERY_ITEM, MESSAGE_URI, SourceUnavailableError } from "./messages/types.js";

// S3: Google tokens.
export type { GoogleTokenFailure, GoogleTokenInfo, GoogleTokenSource } from "./ports/google-tokens.js";
// Review round 1 (M5, M10): the form of a connection ID (GoogleTokenInfo.generation).
export { GOOGLE_GENERATION, NO_CONNECTION_ID_MESSAGE } from "./ports/google-tokens.js";
// Review round 2 (finding 18): the format marker of a hosted operation.
export { HOSTED_OPERATION_FORMAT } from "./messages/types.js";

// Review B-MAJ-2: the Granola and Notion credentials. The hosted caller passes them as ports.connectors.
export { notConnectedCredentials, type ConnectorCredentials, type ConnectorCredentialSource, type GranolaCredentialSource, type NotionCredentialSource } from "./ports/connector-credentials.js";
// Review R-MAJ-3: the read-only view and the narrow writes that a broker adapter implements.
export type { ConnectorView, ExpectedCredential, GranolaConnectorView, NotionConnectorView, NotionToolAcceptance, ToolAcceptance } from "./ports/connector-credentials.js";

// Superlist (options.superlistFetch turns it on, and options.superlistWrites adds the new task). The adapter throws SuperlistConnectionError for another
// connection. The allowlist has the reads. The pin of the hosted caller holds each tool of Superlist, also add_task.
export type { SuperlistConnectorView, SuperlistCredentialSource } from "./ports/connector-credentials.js";
export { SuperlistConnectionError } from "./superlist/provider.js";
export { SUPERLIST_ALLOWLIST } from "./superlist/hosted/mapping.js";

// Review M11 (CP-3), round 2 finding 9: the Google API factories. The context gives each class options.googleFetch. A
// hosted caller that builds its own (calendarApiFor, driveApiFor, emailAdapterFor) uses these factories, which refuse
// to build without fetchImpl. The classes themselves are not exported here, so their global fetch default is not.
export { hostedCalendarApi, hostedDriveApi, hostedGmailAdapter } from "./google/hosted-apis.js";
export type { ApiCalendar, ApiEvent, CalendarApi } from "./calendar/api.js";
export type { ApiFile, DriveApi } from "./drive/api.js";
export type { ReadOptions } from "./google/wait.js";
export type { GmailAdapter } from "./messages/email/adapter.js";
export type { EmailAccountRow } from "./messages/email/accounts.js";

// Review B2 (CP-2): the AttachmentStore port (ports.attachments) and the keys of a hosted email locator.
export { AttachmentStore, HOSTED_EMAIL_LOCATOR_KEYS, HOSTED_EMAIL_TYPE, type AttachmentHandleStore, type HandleInput, type HandleRow, type HostedEmailLocator } from "./attachments.js";

// The opt-in Google writes: the wiring of ports.calendarEdit and ports.driveEdit. A hosted caller that gives no port has no
// tool of them. Each one takes the one Google transport of the caller. ports.gmailWriteFetch needs no wiring.
export { localCalendarEdit as calendarEditPort } from "./runtime/calendar-edit.js";
export { localDriveEdit as driveEditPort } from "./runtime/drive-edit.js";

// Review M9 (CP-4): the status detail of an account whose token lacks the Gmail read scope. Calendar and Drive still work.
export { GMAIL_SCOPE_MISSING } from "./messages/email/check.js";

// S6: static files.
export type { AssetManifest, StaticAsset } from "./ports/assets.js";

// S8: audit checkpoints.
export type { AuditCheckpoint, AuditCheckpointStore } from "./ports/audit-checkpoint.js";
export { verifyFromCheckpoint, verifyFromLatestCheckpoint, verifyFullChain, type CheckpointVerification } from "./application/audit-chain.js";
export type { AuditCheckpointReader } from "./audit.js";

// The ports that were on main before this entry.
export { HOSTED, SELF_HOSTED, capabilitiesOf, HostedOnlyError, type Capabilities, type RuntimeProfile } from "./ports/profile.js";
export { clockFrom, systemClock, type Clock } from "./ports/clock.js";
export { silentLogger, type LogFields, type Logger, type LogValue } from "./ports/logger.js";
export { noSecrets, type SecretName, type SecretStore } from "./ports/secrets.js";
export { PortConflictError, PortError, PortTimeoutError, PortUnavailableError, type PortName } from "./ports/errors.js";
export { ANY_VERSION, type CredentialChange, type CredentialInfo, type CredentialRef, type CredentialStore, type UpstreamCredentialFiles } from "./ports/credentials.js";
export type { Paths, UpstreamConnector } from "./ports/paths.js";
export type { ConfigActor, ConfigPatch, ConfigPatchOp, ConfigProvider, ConfigSnapshot, ConfigValue, Revision } from "./ports/config.js";
export type { AgentCredential, Authenticator, OwnerAuth, OwnerRequest, OwnerSession, Principal } from "./ports/auth.js";
export type { AdminApi } from "./ports/admin.js";
// The rule writes of a hosted AdminApi (rules.create, rules.update, rules.remove). RuleChanges checks the form, and it
// commits each change and its audit entry in one transaction. The web handler turns the four errors into its answers.
export { checkRuleInput, checkWriteRule, FullDriveUnconfirmedError, RuleChanges, RuleInputError, type RuleInput } from "./web/rule-changes.js";
export { RuleChangedError, RuleConflictError, type RuleRow } from "./rules.js";
export { vaultDefaultOf, type VaultDefaultOf } from "./web/pages/rules.js";
export type { ApprovalNotice, ApprovalNotifier } from "./ports/approval-notify.js";
export type { Config } from "./config.js";
export type { Resolver } from "./types.js";

// S4 and S5: the request handlers over Web Standard Request and Response. No listener and no session. No tenant,
// agent, request or credential data in module state. The body read starts timers (an optional deadline and short
// turns of the event loop) and clears them before it returns. The web lookup helpers start wait timers and clear
// them too. The handlers do not clear the timers of a provider.
export { createMcpFetchHandler, MCP_MAX_BODY, type McpFetchDeps, type McpFetchHandler, type McpLimits } from "./handlers/mcp.js";
export { createWebFetchHandler, WEB_MAX_FORM, type LocalSignIn, type WebFetchHandler, type WebFetchOptions, type WebInput, type WebRequestInfo } from "./handlers/web.js";
export type { HostedWebOptions } from "./web/hosted.js";
export type { RouteInfo } from "./web/routes.js";
export type { AssetUrls } from "./web/asset-urls.js";
export { McpOriginPolicy, WebOriginPolicy, type OriginFacts, type OriginPolicy, type OriginVerdict } from "./transports/origin.js";
export { LOCAL_TENANT, NotCurrentError } from "./ports/auth.js";
export type { AnyTenantContext } from "./tenant-context.js";
