/**
 * The self-hosted composition root. buildApp makes the local ports of this process (files, the WhatsApp reader
 * socket, the sandboxed extractor) and calls createTenantContext (src/tenant-context.ts), which holds the context
 * itself and loads in a Cloudflare Worker. This file is local-only: the hosted entry (src/hosted-entry.ts) does not
 * import it.
 */
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import type Database from "better-sqlite3";
import { pathsFor, type Config } from "./config.js";
import { localAttachmentText, type LocalTextSlots } from "./extract/local.js";
import { removeStaleJobs } from "./extract/transcribe.js";
import { underWriteLock } from "./db.js";
import { googleClientFrom } from "./google/oauth.js";
import { TokenStore } from "./google/tokens.js";
import type { GranolaVault } from "./granola/credentials.js";
import type { NotionVault } from "./notion/credentials.js";
import type { SuperlistVault } from "./superlist/credentials.js";
import type { SuperlistFlow } from "./superlist/flow.js";
import { socketTransport, WhatsAppSource } from "./messages/whatsapp.js";
import { clockFrom } from "./ports/clock.js";
import { LocalCredentialStore } from "./ports/credentials.js";
import { localPorts } from "./ports/local.js";
import { capabilitiesOf } from "./ports/profile.js";
import { localBeeper } from "./runtime/beeper.js";
import { localCalendarEdit } from "./runtime/calendar-edit.js";
import { localDriveEdit } from "./runtime/drive-edit.js";
import { localConnectorFiles } from "./runtime/connector-files.js";
import { pushCheck, selfHostedPush, type PushCheck } from "./runtime/self-hosted-push.js";
import { readWebToken } from "./web/auth.js";
import { connectionMark, disconnectIntegration, replaceCredentials } from "./runtime/disconnect.js";
import { RequestOutcomes } from "./request-outcomes.js";
import { WebhookStore } from "./runtime/webhooks.js";
import { createTenantContext, type AppOptions, type TenantContext } from "./tenant-context.js";
import type { Resolver } from "./types.js";

export { createTenantContext } from "./tenant-context.js";
export type { AppOptions, GranolaStatus, NotionStatus, SuperlistStatus, TenantContext, TenantCredentialParts, TenantPorts } from "./tenant-context.js";

/**
 * A self-hosted context: the better-sqlite3 Database, the file TokenStore and the local extractor slots. granolaVault,
 * notionVault and superlistVault are the full file vaults (save, remove, pin, exists, version, folder, onChange), as before the
 * connector port (review R-MAJ-6). The portable TenantContext has only the narrow port there.
 */
export type App = Omit<TenantContext<Database.Database, TokenStore, LocalTextSlots>, "granolaVault" | "notionVault" | "superlist" | "hostedSuperlist"> & {
  granolaVault: GranolaVault;
  notionVault: NotionVault;
  superlistVault: SuperlistVault;
  /** The self-hosted profile always has it (createTenantContext). */
  superlist: SuperlistFlow;
  /** The outbox of the request outcomes, and the approval settings of the agents (HAR-144). null: the hosted profile. */
  outcomes: RequestOutcomes | null;
  webhooks: WebhookStore | null;
  /** The file of the owner token that the push reads. startWeb sets its own path here, so both always read one file. */
  ownerTokenFile: { path: string };
  /** Asks Warden Cloud about the push credential of an iPhone. null: the hosted profile. */
  pushCheck: PushCheck | null;
};

/**
 * The call that every test and the CLI use. It is a thin wrapper: it makes the local ports of this process and
 * calls createTenantContext. The paths are resolved one time, here, so they stay fixed for the life of the context.
 */
export function buildApp(config: Config, db: Database.Database, resolver: Resolver, now?: () => Date, options: AppOptions = {}): App {
  const local = localPorts({ paths: options.ports?.paths ?? pathsFor(config), logger: options.ports?.logger });
  const secrets = options.ports?.secrets ?? local.secrets;
  const profile = options.ports?.profile ?? local.profile;
  // Hosted: the caller names the one Google transport. This root supplies none, also not the global fetch (review
  // round 1, M3). It refuses before it makes any local service.
  const googleFetch = options.googleFetch;
  if (profile.hosted && typeof googleFetch !== "function") {
    throw new Error("buildApp with the hosted profile needs options.googleFetch, the one transport for Google requests.");
  }
  // The token store keeps the system clock, as before this phase: a test clock must not change when a token counts as expired.
  // Hosted: its token refresh and revocation use the same transport. Self-hosted: the client as before.
  const googleTokens = new TokenStore(options.googleHome ?? local.paths.googleDir, profile.hosted
    ? async () => ({ ...await googleClientFrom(config, secrets), fetchImpl: googleFetch })
    : () => googleClientFrom(config, secrets)).useLogger(local.logger);
  // a crash or a kill can leave a job folder with audio behind. A running job is never older than the timeout.
  removeStaleJobs(options.transcribeTmpRoot ?? tmpdir(), config.attachments.transcribe.timeout_ms);
  // The local presence checks read the reader files. They stay here, so the context root loads without node:fs.
  const whatsappEnabled = options.whatsappEnabled ?? (() => options.messageSource !== undefined || existsSync(local.paths.readerSocket));
  // The context turns whatsappEnabled off when the profile has no WhatsApp. whatsappSetUp reads that same answer.
  const whatsappOn = capabilitiesOf(profile).whatsapp ? whatsappEnabled : () => false;
  const whatsappSetUp = options.whatsappSetUp ?? (() => whatsappOn() || existsSync(local.paths.readerBinary));
  const clock = clockFrom(now);
  // The Granola and Notion file vaults stay here, so the context root loads without them (review B-MAJ-2).
  const connectors = localConnectorFiles({ granolaDir: options.granolaHome ?? local.paths.upstreamDir("granola"),
    notionDir: options.notionHome ?? local.paths.upstreamDir("notion"),
    superlistDir: options.superlistHome ?? local.paths.upstreamDir("superlist"), now: clock.ms, logger: local.logger,
    granolaFetch: options.granolaFetch, notionFetch: options.notionFetch, superlistFetch: options.superlistFetch });
  // A token refresh or a tool pin of Superlist cannot undo a disconnect that another process runs.
  connectors.vaults.superlist.useLock(underWriteLock(db));
  // Each self-hosted process writes its outcomes: the MCP server, the web app and the local command. Only the MCP server sends them.
  const outcomes = profile.hosted ? null : new RequestOutcomes(db, clock.now);
  const ownerTokenFile = { path: local.paths.web.token };
  const pushFetch: typeof fetch = options.pushFetch ?? ((input, init) => fetch(input, init));
  const context: TenantContext<Database.Database, TokenStore, LocalTextSlots> = createTenantContext({ config, db, resolver, paths: local.paths, secrets, clock, logger: local.logger,
    profile,
    googleTokens,
    attachmentText: localAttachmentText(),
    whatsapp: options.messageSource ?? new WhatsAppSource(socketTransport(local.paths.readerSocket)),
    // The tools that change an existing calendar event, and the ones that trash, restore, copy and share a Drive file, exist only here.
    // buildApp gives these ports only to self-hosted Warden. The hosted service has its own root.
    ...(profile.hosted ? {} : { calendarEdit: localCalendarEdit(googleFetch ?? ((input, init) => fetch(input, init))), driveEdit: localDriveEdit(googleFetch ?? ((input, init) => fetch(input, init))) }),
    ...(profile.hosted ? {} : { gmailWriteFetch: googleFetch ?? ((input, init) => fetch(input, init)) }),
    connectors: connectors.credentials,
    ...(outcomes ? { outcomes } : {}),
    ...(profile.hosted ? {} : { requestCreated: selfHostedPush({ db, ownerToken: () => readWebToken(ownerTokenFile.path), fetchImpl: pushFetch, now: clock.ms }) }),
    ...(profile.hosted ? {} : { beeper: localBeeper({ dir: options.beeperHome ?? local.paths.upstreamDir("beeper"), db, now: clock.now, logger: local.logger, fetchImpl: options.beeperFetch }) }),
    ...(profile.hosted ? {} : { connectionMark: () => connectionMark(db) }),
    credentialStore: (parts) => new LocalCredentialStore({ google: googleTokens, ...connectors.vaults, ...parts,
      ...(profile.hosted ? {} : { change: (ref, value, write) => { if (value === null) disconnectIntegration(app, ref); else replaceCredentials(app, ref, value, write); } }) }) }, { ...options, whatsappEnabled, whatsappSetUp });
  // The same vaults that back the ports of the context, so a write through either one is seen by both.
  const app: App = { ...context, superlist: context.superlist!, granolaVault: connectors.vaults.granola, notionVault: connectors.vaults.notion, superlistVault: connectors.vaults.superlist,
    ownerTokenFile, pushCheck: profile.hosted ? null : pushCheck(pushFetch), outcomes, webhooks: outcomes && new WebhookStore({ db, dir: local.paths.webhooksDir, agents: context.agents, outcomes, now: clock.now }) };
  return app;
}
