/**
 * A hosted context from the hosted entry, as a Durable Object builds it: ports only, no folder, and one Google
 * transport (AppOptions.googleFetch). The global fetch fails the test when anything calls it.
 */
import { vi } from "vitest";
import {
  clockFrom, createTenantContext, HOSTED, noSecrets, silentLogger, UNAVAILABLE_ATTACHMENT_TEXT,
  type AttachmentHandleStore, type GoogleTokenSource, type Paths,
} from "../../src/hosted-entry.js";
import { CALENDAR_EVENTS, CALENDAR_READONLY, DRIVE_READONLY, GMAIL_READONLY } from "../../src/google/oauth.js";
import { MemoryCredentialStore } from "../../src/ports/faults.js";
import { FakeApprover, StubResolver, tempDb, testConfig } from "../helpers.js";
import { fakeGoogle, type Canaries, type FakeGoogle } from "./fake-google-fetch.js";
import { dumpAll, hits } from "./sqlite-dump.js";

export const NOW = new Date("2026-12-15T12:00:00Z");
export const ALL_SCOPES = `${GMAIL_READONLY} ${CALENDAR_READONLY} ${CALENDAR_EVENTS} ${DRIVE_READONLY}`;

export class MemoryTokens implements GoogleTokenSource {
  constructor(readonly scopes = new Map<string, string>()) {}
  async fresh(id: string): Promise<string> { if (!this.scopes.has(id)) throw new Error("No token for this account."); return `at-fictional-${id}`; }
  async invalidate(): Promise<void> {}
  load(id: string) { const scope = this.scopes.get(id); return scope === undefined ? null : { scope }; }
  stamp(): string { return [...this.scopes].join(";"); }
}
/** Paths that throw on any read: a hosted context must not need a folder. */
export const noPaths = () => new Proxy({} as Paths, { get: (_t, key) => { throw new Error(`The hosted context read paths.${String(key)}.`); } });

/** Every upstream value except the owner's own address, which the hosted layer stores in email_accounts by design. */
export const upstream = (c: Canaries): Record<string, string> => { const { owner: _owner, ...rest } = c; return rest; };

export function refuseGlobalFetch() {
  const global = vi.fn(async () => { throw new Error("The global fetch was called."); });
  vi.stubGlobal("fetch", global);
  return global;
}

/** The ports of a hosted context, without the Google transport. */
export function hostedPorts(tokens: GoogleTokenSource = new MemoryTokens(), extra: { attachments?: AttachmentHandleStore } = {}) {
  return {
    config: testConfig(), db: tempDb(), resolver: new StubResolver(), paths: noPaths(), secrets: noSecrets, clock: clockFrom(() => NOW), logger: silentLogger,
    profile: HOSTED, googleTokens: tokens, attachmentText: UNAVAILABLE_ATTACHMENT_TEXT,
    credentialStore: () => Object.assign(new MemoryCredentialStore(), { close() {} }), ...extra,
  };
}

export interface HostedOptions { scope?: string | null; approvalMode?: "owner" | "client" | "native"; chat?: boolean; attachments?: AttachmentHandleStore; google?: FakeGoogle }

export function hostedApp(o: HostedOptions = {}) {
  const global = refuseGlobalFetch();
  const google = o.google ?? fakeGoogle();
  const scope = o.scope === undefined ? ALL_SCOPES : o.scope;
  const tokens = new MemoryTokens(new Map(scope === null ? [] : [["work", scope]]));
  const ports = hostedPorts(tokens, o.attachments ? { attachments: o.attachments } : {});
  const db = ports.db;
  const app = createTenantContext(ports, { googleFetch: google.fetch, watch: false });
  app.emailAccounts.add("work", google.c.owner, "api");
  app.emailAccounts.setStatus("work", "ok");
  const agent = app.agents.add("agent-one", { approvalMode: o.approvalMode ?? "owner", chatApproval: o.chat }).agent;
  const ctx = (approver = new FakeApprover("elicitation")) => ({ agent: app.agents.get(agent.id)!, approver });
  const store = () => hits(dumpAll(db), upstream(google.c));
  const owner = () => hits(dumpAll(db), { owner: google.c.owner });
  return { app, db, google, tokens, ctx, store, owner, global };
}
