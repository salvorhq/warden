/**
 * A hosted context from the hosted entry, as a Durable Object builds it: ports only, no folder, and one Google
 * transport (AppOptions.googleFetch). The global fetch fails the test when anything calls it.
 */
import { vi } from "vitest";
import {
  clockFrom, createTenantContext, HOSTED, noSecrets, silentLogger, UNAVAILABLE_ATTACHMENT_TEXT,
  type AppOptions, type AttachmentHandleStore, type AttachmentText, type ConnectorCredentials, type GoogleTokenSource, type HostedWhatsAppBridge, type Paths,
} from "../../src/hosted-entry.js";
import { CALENDAR_EVENTS, CALENDAR_READONLY, DRIVE_READONLY, GMAIL_READONLY } from "../../src/google/oauth.js";
import { MemoryCredentialStore } from "../../src/ports/faults.js";
import { FakeApprover, StubResolver, tempDb, testConfig } from "../helpers.js";
import { fakeGoogle, type Canaries, type FakeGoogle } from "./fake-google-fetch.js";
import { dumpAll, hits } from "./sqlite-dump.js";
import type { Config } from "../../src/config.js";
import type { SqlDatabase } from "../../src/ports/sql.js";

export const NOW = new Date("2026-12-15T12:00:00Z");
export const ALL_SCOPES = `${GMAIL_READONLY} ${CALENDAR_READONLY} ${CALENDAR_EVENTS} ${DRIVE_READONLY}`;

/**
 * The token port of a hosted test. `generations`: the connection ID of each account (GoogleTokenInfo.generation), as
 * the hosted grant generation. `failure`: the error that the next fresh() throws, as the hosted broker source does.
 * peek() is the display token with no maintenance (review round 2, finding 8). `peekHang`: peek() waits until its
 * signal aborts; `peeks` counts the calls and `peekAborted` the ones that the signal stopped.
 */
export class MemoryTokens implements GoogleTokenSource {
  failure: Error | null = null;
  peekHang = false;
  peeks = 0;
  peekAborted = 0;
  constructor(readonly scopes = new Map<string, string>(), readonly generations = new Map<string, string>()) {}
  async peek(id: string, o: { signal?: AbortSignal } = {}): Promise<string> {
    this.peeks++;
    if (this.peekHang) {
      return new Promise<string>((_resolve, reject) => o.signal?.addEventListener("abort", () => { this.peekAborted++; reject(new DOMException("stopped", "AbortError")); }));
    }
    if (!this.scopes.has(id)) throw namedError("NeedsReconnectError", "No token for this account.");
    return `at-fictional-${id}`;
  }
  async fresh(id: string): Promise<string> {
    if (this.failure) throw this.failure;
    // As the hosted broker source: a confirmed "not connected" is its own NeedsReconnectError class.
    if (!this.scopes.has(id)) throw namedError("NeedsReconnectError", "No token for this account.");
    return `at-fictional-${id}`;
  }
  async invalidate(): Promise<void> {}
  load(id: string) {
    const scope = this.scopes.get(id);
    const generation = this.generations.get(id);
    return scope === undefined ? null : { scope, ...(generation === undefined ? {} : { generation }) };
  }
  stamp(): string { return [...this.scopes, ...this.generations].join(";"); }
}
/** The hosted broker source throws errors of its own classes. The core sees them by name only. */
export const namedError = (name: string, message = "fictional token failure") => Object.assign(new Error(message), { name });
/** Paths that throw on any read: a hosted context must not need a folder. */
export const noPaths = () => new Proxy({} as Paths, { get: (_t, key) => { throw new Error(`The hosted context read paths.${String(key)}.`); } });

/** Every upstream value except the owner's own address, which the hosted layer stores in email_accounts by design. */
export const upstream = (c: Canaries): Record<string, string> => { const { owner: _owner, ...rest } = c; return rest; };

export function refuseGlobalFetch() {
  const global = vi.fn(async () => { throw new Error("The global fetch was called."); });
  vi.stubGlobal("fetch", global);
  return global;
}

/**
 * A token port as the current hosted broker source (packages/tenant/src/google-tokens.ts at days 5 and 6): load()
 * gives the scope only, with no generation, and it has no peek(). The core must refuse to issue with it.
 */
export class ScopeOnlyTokens implements GoogleTokenSource {
  constructor(readonly scopes = new Map<string, string>()) {}
  async fresh(id: string): Promise<string> {
    if (!this.scopes.has(id)) throw namedError("NeedsReconnectError", "No token for this account.");
    return `at-fictional-${id}`;
  }
  async invalidate(): Promise<void> {}
  load(id: string) { const scope = this.scopes.get(id); return scope === undefined ? null : { scope }; }
  stamp(): string { return [...this.scopes].join(";"); }
}

/** The ports of a hosted context, without the Google transport. */
export function hostedPorts(tokens: GoogleTokenSource = new MemoryTokens(), extra: { attachments?: AttachmentHandleStore } = {}) {
  return {
    config: testConfig(), db: tempDb(), resolver: new StubResolver(), paths: noPaths(), secrets: noSecrets, clock: clockFrom(() => NOW), logger: silentLogger,
    profile: HOSTED, googleTokens: tokens, attachmentText: UNAVAILABLE_ATTACHMENT_TEXT,
    credentialStore: () => Object.assign(new MemoryCredentialStore(), { close() {} }), ...extra,
  };
}

export interface HostedOptions {
  scope?: string | null; approvalMode?: "owner" | "client"; chat?: boolean; attachments?: AttachmentHandleStore; google?: FakeGoogle;
  /**
   * The connection ID of the account "work". Default "g1": the hosted profile requires one (review round 2, finding 5).
   * null: the port gives none.
   */
  generation?: string | null;
  /** The text extractor of the context. Default: UNAVAILABLE_ATTACHMENT_TEXT. */
  attachmentText?: AttachmentText;
  /** The clock of the context. Default: NOW. */
  now?: () => Date;
  /** Changes to the test config before the context is built. */
  config?: (config: Config) => void;
  /** The database. Default: a new one. A second context on the same database sees the same rows. */
  db?: SqlDatabase;
  /** The purpose score of the stub resolver. Default: 0.9. */
  purposeFit?: number | null;
  /** The token port. Default: MemoryTokens with the scope and the generation above. */
  tokens?: GoogleTokenSource;
  /** The WhatsApp bridge of the context. Default: none, so hosted WhatsApp is off. */
  whatsappBridge?: HostedWhatsAppBridge;
  /** The connector credentials of the context. Default: none, so each connector is not connected. */
  connectors?: ConnectorCredentials;
  /** The Superlist options of the context. Default: none, so the context does not offer Superlist. */
  superlist?: Pick<AppOptions, "superlistFetch" | "onSuperlistToolChange">;
  /** A Calendar client in place of the Calendar MCP client. */
  calendarApiFor?: AppOptions["calendarApiFor"];
  /** Add the agent and the account (default true). A second context on the same database sets it to false. */
  setUp?: boolean;
}

export function hostedApp(o: HostedOptions = {}) {
  const global = refuseGlobalFetch();
  const google = o.google ?? fakeGoogle();
  const scope = o.scope === undefined ? ALL_SCOPES : o.scope;
  const generation = o.generation === undefined ? "g1" : o.generation;
  const memory = new MemoryTokens(new Map(scope === null ? [] : [["work", scope]]), new Map(generation === null ? [] : [["work", generation]]));
  const tokens = (o.tokens ?? memory) as MemoryTokens;
  const base = hostedPorts(tokens, o.attachments ? { attachments: o.attachments } : {});
  o.config?.(base.config);
  if (o.purposeFit !== undefined) base.resolver.purposeFit = o.purposeFit;
  const ports = { ...base, ...(o.db ? { db: o.db } : {}), ...(o.now ? { clock: clockFrom(o.now) } : {}), ...(o.attachmentText ? { attachmentText: o.attachmentText } : {}),
    ...(o.whatsappBridge ? { whatsappBridge: o.whatsappBridge } : {}), ...(o.connectors ? { connectors: o.connectors } : {}) };
  const db = ports.db;
  const app = createTenantContext(ports, { googleFetch: google.fetch, watch: false, ...(o.calendarApiFor ? { calendarApiFor: o.calendarApiFor } : {}), ...o.superlist });
  if (o.setUp !== false) {
    app.emailAccounts.add("work", google.c.owner, "api");
    app.emailAccounts.setStatus("work", "ok");
    app.agents.add("agent-one", { approvalMode: o.approvalMode ?? "owner", chatApproval: o.chat });
  }
  const ctx = (approver = new FakeApprover("elicitation")) => ({ agent: app.agents.get("agent-one")!, approver });
  const store = () => hits(dumpAll(db), upstream(google.c));
  const owner = () => hits(dumpAll(db), { owner: google.c.owner });
  return { app, db, google, tokens, ctx, store, owner, global };
}
