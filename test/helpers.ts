import type { RuleStore } from "../src/rules.js";
import type Database from "better-sqlite3";
import { afterEach } from "vitest";
import { AgentStore } from "../src/agents.js";
import { buildApp, type App, type AppOptions } from "../src/app.js";
import { Lifecycle, type LifecycleDeps } from "../src/application/lifecycle.js";
import { WriteExecutionStore } from "../src/executions.js";
import type { PendingRequest, PendingStore } from "../src/pending.js";
import { buildCatalog } from "../src/catalog.js";
import { parseConfig, type Config } from "../src/config.js";
import { openDb } from "../src/db.js";
import { GMAIL_READONLY } from "../src/google/oauth.js";
import { VaultSource } from "../src/vault.js";
import { WhatsAppSource, socketTransport } from "../src/messages/whatsapp.js";
import { buildWhatsAppFixture } from "./fixtures/whatsapp.js";
import { startTestReader } from "./helpers/reader.js";
import {
  ResolverUnavailableError, type ApprovalPrompt, type ApprovalResult, type Approver,
  type Resolver, type ResourceMeta, type ResourceScore,
} from "../src/types.js";

export const FICTIONAL: Record<string, unknown> = {
  person_full_name: "Alex Example",
  person_dob: "1980-02-29",
  person_passport_number: "X1234567, expires 2030-01-01",
  home_address: "1 Sample Street, Testville",
  family_children_names: ["Sam Example", "Kim Example"],
  health_allergies: ["peanuts"],
  health_dietary_needs: "No pork",
  finance_iban: "XX00 0000 0000 0000 0000 00",
  pref_wines: ["Example Red 2015", "Example White 2020"],
  pref_cuisines: ["Japanese", "Portuguese"],
};

const databases: Database.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) if (db.open) db.close();
});

export function tempDb(): Database.Database {
  const db = openDb(":memory:");
  databases.push(db);
  return db;
}

export function seededVault(db: Database.Database): VaultSource {
  const vault = new VaultSource(db);
  vault.seed(buildCatalog("Alex"));
  for (const [key, value] of Object.entries(FICTIONAL)) vault.set(key, value);
  return vault;
}

/** Each new agent of this app gets its pending answer at once, as the owner can choose in its settings. For a test of that answer, not of the short hold. */
export function withoutHold<T extends Pick<App, "agents">>(app: T): T {
  const add = app.agents.add.bind(app.agents);
  app.agents.add = (id, options) => {
    const added = add(id, options);
    app.agents.setApprovalHold(id, 0);
    return added;
  };
  return app;
}
/** A call does not wait for the owner after the form, unless the test gives its own sync_wait_seconds. */
export function testConfig(extra = ""): Config {
  const wait = /^sync_wait_seconds:/m.test(extra) ? "" : "sync_wait_seconds: 0\n";
  return parseConfig(`bind: ["127.0.0.1"]\nsubject: { name: "Alex", aliases: ["Alexander Example"] }\n${wait}${extra}`);
}

/**
 * A pending request in the shape that Warden wrote before the payload envelope: the connector's own JSON in the `operation` column.
 * The store no longer writes that shape, so the helper writes the column itself.
 */
export function oldShapeRequest(db: Database.Database, store: PendingStore, input: Parameters<PendingStore["create"]>[0] & { operation: unknown }, ttlHours: number): PendingRequest {
  const { operation, ...rest } = input;
  const request = store.create(rest, ttlHours);
  db.prepare("UPDATE pending_requests SET operation = ? WHERE id = ?").run(JSON.stringify(operation), request.id);
  return store.get(request.id)!;
}

/** A lifecycle for a test that builds one flow by hand. It uses the stores of the test and makes the ones that are absent. */
export function lifecycleFor(db: Database.Database, deps: Pick<LifecycleDeps, "pending" | "audit" | "resolver"> & Partial<LifecycleDeps>): Lifecycle {
  const now = deps.now ?? (() => new Date());
  return new Lifecycle({
    executions: new WriteExecutionStore(db, now, deps.audit), agents: new AgentStore(db), approvalTtlHours: 24, now,
    transaction: <T>(work: () => T): T => db.transaction(work).immediate(), ...deps,
  });
}

export class StubResolver implements Resolver {
  calls = 0;
  fail = false;
  lastInput: { question: string; purpose: string } | null = null;
  lastCatalog: ResourceMeta[] = [];
  purposeFit: number | null = 0.9;
  purposeCalls: Array<{ need: string; purpose: string }> = [];
  constructor(public table: Record<string, { relevance: number | null; purposeFit: number | null }> = {}) {}
  async score(input: { question: string; purpose: string }, catalog: ResourceMeta[]): Promise<ResourceScore[]> {
    this.calls++;
    this.lastInput = input;
    this.lastCatalog = catalog;
    if (this.fail) throw new ResolverUnavailableError("stub down");
    return catalog.map((m) => ({
      resource: m.uri,
      relevance: this.table[m.uri] ? this.table[m.uri]!.relevance : 0,
      purposeFit: this.table[m.uri] ? this.table[m.uri]!.purposeFit : 0,
      model: "stub-model",
    }));
  }
  async checkPurpose(input: { need: string; purpose: string }): Promise<{ fit: number | null; model: string }> {
    this.purposeCalls.push(input);
    if (this.fail) throw new ResolverUnavailableError("stub down");
    return { fit: this.purposeFit, model: "stub-model" };
  }

}

/** Counts the database reads of a rule store from now on. */
export function countReads(rules: RuleStore): () => { list: number; other: number } {
  const reads = { list: 0, other: 0 };
  for (const name of ["list", "find", "findFor", "allFor", "findByAgent", "findByResourcePrefix"] as const) {
    const real = (rules[name] as (...args: unknown[]) => unknown).bind(rules);
    Object.assign(rules, { [name]: (...args: unknown[]) => { reads[name === "list" ? "list" : "other"]++; return real(...args); } });
  }
  return () => ({ ...reads });
}

export class FakeApprover implements Approver {
  prompts: ApprovalPrompt[] = [];
  constructor(
    public readonly path: Approver["path"],
    private readonly reply: (p: ApprovalPrompt) => ApprovalResult | Promise<ApprovalResult> = () => ({ kind: "pending" }),
  ) {}
  async request(prompt: ApprovalPrompt): Promise<ApprovalResult> {
    this.prompts.push(prompt);
    return this.reply(prompt);
  }
}

/** A Google transport for a hosted app that makes no Google call. A hosted app needs one (AppOptions.googleFetch). */
export const noGoogleFetch: typeof fetch = async () => { throw new Error("no Google call in this test"); };

export function makeApp(table: StubResolver["table"] = {}, now?: () => Date, options: AppOptions = {}, config = "", db: Database.Database = tempDb()): App & { resolver: StubResolver } {
  const resolver = new StubResolver(table);
  const messageSource = options.messageSource ?? new WhatsAppSource(socketTransport("/nonexistent/warden-test/whatsapp.sock"));
  const app = buildApp(testConfig(config), db, resolver, now, { ...options, messageSource, whatsappEnabled: options.whatsappEnabled ?? (() => options.messageSource !== undefined) });
  for (const [key, value] of Object.entries(FICTIONAL)) app.vault.set(key, value);
  return { ...app, resolver };
}

/** An Always allow rule needs a connected integration. This account has a fictional token. */
export function connectGoogle<T extends Pick<App, "emailAccounts" | "googleTokens">>(app: T, id = "work"): T {
  app.emailAccounts.add(id, `alex@${id}.example`, "api");
  app.googleTokens.save(id, { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 3_600_000, scope: GMAIL_READONLY });
  return app;
}

/** Tests use a fictional database through the real Rust reader socket. */
export async function makeMessagesApp(now?: () => Date) {
  const fixture = buildWhatsAppFixture();
  const reader = await startTestReader(fixture.path);
  const app = makeApp({}, now, { messageSource: reader.source });
  return { app, fixture };
}
