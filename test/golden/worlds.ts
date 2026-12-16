import { afterEach } from "vitest";
import type { App } from "../../src/app.js";
import type { CallContext } from "../../src/core.js";
import { CALENDAR_EVENTS, CALENDAR_READONLY, DRIVE, DRIVE_READONLY, GMAIL_READONLY } from "../../src/google/oauth.js";
import { GmailApiAdapter } from "../../src/messages/email/gmail-api.js";
import { GMAIL_ALLOWLIST, GmailMcpAdapter } from "../../src/messages/email/gmail-mcp.js";
import type { NotionCall } from "../../src/notion/types.js";
import type { Approver, RuleDecision } from "../../src/types.js";
import { UpstreamMcp } from "../../src/upstream/mcp.js";
import { buildWhatsAppFixture, CHATS } from "../fixtures/whatsapp.js";
import { FakeApprover, makeApp, type StubResolver } from "../helpers.js";
import { FakeCalendarApi } from "../helpers/fake-calendar.js";
import { FakeDriveApi } from "../helpers/fake-drive.js";
import { startFakeGmail } from "../helpers/fake-gmail.js";
import { MemorySource } from "../helpers/fake-granola.js";
import { MemoryNotionSource, ROADMAP } from "../helpers/fake-notion.js";
import { startTestReader } from "../helpers/reader.js";

/**
 * One "world" for each connector: the real app (buildApp) on a database in memory, a fake provider, a fixed clock.
 * The golden tests and the security contract tests share these worlds, so a later phase changes one file when a
 * connector moves. Every name, address and text is fictional.
 */
export const CONNECTORS = ["vault", "whatsapp", "gmail", "calendar", "drive", "notion", "granola"] as const;
export type ConnectorId = typeof CONNECTORS[number];
/** The connectors that change provider data. Plan section 2.1. */
export const WRITE_CONNECTORS = ["calendar", "drive", "notion"] as const;

export const NOW = new Date("2026-10-14T00:00:00Z");
export const AGENT = "golden-agent";
export const PURPOSE = "Prepare a fictional weekly review";
export const FITS = { relevance: 0.9, purposeFit: 0.9 };
export const DOB = "vault://person/dob";
export const WINES = "vault://preferences/wines";
export const FAMILY_CALENDAR = "family123@group.calendar.google.com";
export const WORK_CALENDAR = "alex@salvor.example";

type TestApp = App & { resolver: StubResolver };
type Response = Record<string, unknown> & { status?: string; pending?: { request_id: string } | null };

export interface World {
  id: ConnectorId;
  app: TestApp;
  /** The purpose check runs for this connector. False for Notion and Granola (plan decision 9). */
  needsPurpose: boolean;
  /** Every call that reached the fake provider, in order. Empty for the vault: it has no provider. */
  providerCalls(): string[];
  /** The standard read request of this connector. */
  read(ctx: CallContext): Promise<Response>;
  /** Sets the rule that decides the standard read for the agent. */
  ruleForRead(decision: RuleDecision): void;
  /** True when the response holds private data. */
  hasData(response: Response): boolean;
  /** Only for a connector that changes provider data. */
  write?: {
    request(ctx: CallContext): Promise<Response>;
    /** The number of provider calls that changed data. */
    providerWrites(): number;
    /** True when the response says that the write happened. */
    written(response: Response): boolean;
  };
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closers.splice(0)) await close().catch(() => {}); });

const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

const GOOGLE_SCOPES = `${GMAIL_READONLY} ${CALENDAR_READONLY} ${CALENDAR_EVENTS} ${DRIVE_READONLY} ${DRIVE}`;
function googleAccount(app: TestApp): void {
  app.emailAccounts.add("work", WORK_CALENDAR, "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: NOW.getTime() + 3_600_000 * 24 * 365, scope: GOOGLE_SCOPES });
}

export const DINNER = {
  calendar: FAMILY_CALENDAR, title: "Dinner with Sam", start: "2026-10-17T19:00:00+01:00", end: "2026-10-17T21:00:00+01:00",
  location: "1 Sample Street", attendees: ["sam@partner.example"], description: "Bring the plan.", purpose: PURPOSE,
};
export const NEW_FILE = { name: "Plan", folder: "gdrive:folder:fldFinance", type: "document" as const, content: "# Plan\n\nFictional.", purpose: PURPOSE };
export const NOTION_FETCH: NotionCall = { tool: "notion_fetch", id: ROADMAP };
export const NOTION_UPDATE: NotionCall = { tool: "notion_update_page", id: ROADMAP, command: "replace_content", properties: null, new_str: "New fictional text.", selection: null };

const BUILDERS: Record<ConnectorId, () => Promise<World>> = {
  async vault() {
    const app = makeApp({ [DOB]: FITS, [WINES]: FITS }, () => NOW);
    return {
      id: "vault", app, needsPurpose: true, providerCalls: () => [],
      read: (ctx) => app.warden.requestData(ctx, { resource: DOB, purpose: PURPOSE }) as Promise<never>,
      ruleForRead: (decision) => { app.rules.setOwnerRule(AGENT, DOB, decision); },
      hasData: (r) => list(r.items).some((item) => (item as { value?: unknown }).value !== undefined),
    };
  },

  async whatsapp() {
    const reader = await startTestReader(buildWhatsAppFixture({ now: NOW }).path);
    const app = makeApp({}, () => NOW, { messageSource: reader.source });
    const calls: string[] = [];
    for (const method of ["listChats", "resolveChat", "search", "countMatches", "read", "since"] as const) {
      const real = (app.messageSource[method] as (...args: never[]) => unknown).bind(app.messageSource);
      (app.messageSource as unknown as Record<string, unknown>)[method] = (...args: never[]) => { calls.push(method); return real(...args); };
    }
    return {
      id: "whatsapp", app, needsPurpose: true, providerCalls: () => [...calls],
      read: (ctx) => app.messages.read(ctx, { chat: CHATS.family, purpose: PURPOSE }) as Promise<never>,
      ruleForRead: (decision) => { app.rules.setOwnerRule(AGENT, CHATS.family, decision); },
      hasData: (r) => list(r.chats).length > 0,
    };
  },

  async gmail() {
    const fake = await startFakeGmail({});
    closers.push(() => fake.close());
    const app: TestApp = makeApp({}, () => NOW, {
      emailCheckDependencies: {
        tokens: {
          load: () => ({ access_token: "fixture", refresh_token: "r", expires_at: NOW.getTime() + 3_600_000, scope: GMAIL_READONLY }),
          fresh: async (id) => fake.tokenFor(id as "salvor"),
        },
        upstreamFor: (a) => new UpstreamMcp({ url: fake.mcpUrl, allowlist: GMAIL_ALLOWLIST, bearer: async () => fake.tokenFor(a.id as "salvor"), refresh: async () => {} }),
        labelsCount: async () => 0,
      },
      emailAdapterFor: (a) => a.path === "api"
        ? new GmailApiAdapter({ base: fake.restBase, bearer: async () => fake.tokenFor(a.id as "salvor"), refresh: async () => {} })
        : new GmailMcpAdapter(new UpstreamMcp({ url: fake.mcpUrl, allowlist: GMAIL_ALLOWLIST, bearer: async () => fake.tokenFor(a.id as "salvor"), refresh: async () => {} }), () => app.emailEnsureReady(a)),
    });
    // The flow reads the two accounts, and the message bodies, in parallel. Their order on the wire is not fixed.
    // Each call of providerCalls adds the new calls as one sorted group: queries first, then body reads.
    const log: string[] = [];
    const seen = { queries: 0, bodies: 0 };
    const providerCalls = (): string[] => {
      log.push(...fake.queries.slice(seen.queries).map((q) => `query:${q}`).sort(), ...fake.bodyReads.slice(seen.bodies).map((b) => `body:${b}`).sort());
      seen.queries = fake.queries.length; seen.bodies = fake.bodyReads.length;
      return [...log];
    };
    app.emailAccounts.add("salvor", "alex@salvor.example", "mcp");
    app.emailAccounts.add("personal", "alex@gmail.example", "api");
    return {
      id: "gmail", app, needsPurpose: true,
      providerCalls,
      read: (ctx) => app.messages.search(ctx, { query: "SPA draft", source: "email", purpose: PURPOSE }) as Promise<never>,
      ruleForRead: (decision) => { app.rules.setOwnerRule(AGENT, "email:*", decision); },
      hasData: (r) => list(r.chats).length > 0,
    };
  },

  async calendar() {
    const api = new FakeCalendarApi();
    const app = makeApp({}, () => NOW, { calendarApiFor: () => api });
    googleAccount(app);
    return {
      id: "calendar", app, needsPurpose: true, providerCalls: () => [...api.calls],
      read: (ctx) => app.calendar.listEvents(ctx, { time_min: "2026-10-15T00:00:00Z", time_max: "2026-10-22T00:00:00Z", purpose: PURPOSE }) as Promise<never>,
      ruleForRead: (decision) => { app.rules.setOwnerRule(AGENT, "gcal:*", decision); },
      hasData: (r) => list(r.events).length > 0 || list(r.calendars).length > 0,
      write: {
        request: (ctx) => app.calendar.createEvent(ctx, DINNER) as Promise<never>,
        providerWrites: () => api.calls.filter((c) => c.startsWith("insert:")).length,
        written: (r) => r.created === true,
      },
    };
  },

  async drive() {
    const api = new FakeDriveApi();
    const app = makeApp({}, () => NOW, { driveApiFor: () => api });
    googleAccount(app);
    // The default is no Drive access. The base of these tests is "Full Drive access, always ask".
    app.rules.setOwnerRule("*", "gdrive:*", "ask", "*");
    return {
      id: "drive", app, needsPurpose: true, providerCalls: () => [...api.calls],
      read: (ctx) => app.drive.readFile(ctx, { file: "docBudget", purpose: PURPOSE }) as Promise<never>,
      ruleForRead: (decision) => { app.rules.setOwnerRule(AGENT, "gdrive:*", decision); },
      hasData: (r) => list(r.files).length > 0 || (r.content !== null && r.content !== undefined),
      write: {
        request: (ctx) => app.drive.createFile(ctx, NEW_FILE) as Promise<never>,
        providerWrites: () => api.calls.filter((c) => /^(create|update):/.test(c)).length,
        written: (r) => r.written === true,
      },
    };
  },

  async notion() {
    const source = new MemoryNotionSource();
    const app = makeApp({}, () => NOW, { notionSource: source });
    return {
      id: "notion", app, needsPurpose: false, providerCalls: () => [...source.calls],
      read: (ctx) => app.notion.run(ctx, { purpose: PURPOSE }, NOTION_FETCH) as Promise<never>,
      ruleForRead: (decision) => { app.rules.setOwnerRule(AGENT, `notion:page:${ROADMAP}`, decision); },
      hasData: (r) => (r.page !== null && r.page !== undefined) || list(r.results).length > 0,
      write: {
        request: (ctx) => app.notion.run(ctx, { purpose: PURPOSE }, NOTION_UPDATE) as Promise<never>,
        providerWrites: () => source.calls.filter((c) => c.startsWith("write:")).length,
        written: (r) => r.write !== null && r.write !== undefined,
      },
    };
  },

  async granola() {
    const source = new MemorySource();
    const app = makeApp({}, () => NOW, { granolaSource: source });
    return {
      id: "granola", app, needsPurpose: false, providerCalls: () => [...source.calls],
      read: (ctx) => app.granola.getMeeting(ctx, { ids: ["m-team-1"], purpose: PURPOSE }) as Promise<never>,
      ruleForRead: (decision) => { app.rules.setOwnerRule(AGENT, "granola:folder:f-team", decision); },
      hasData: (r) => list(r.meetings).length > 0,
    };
  },
};

export function openWorld(id: ConnectorId): Promise<World> {
  return BUILDERS[id]();
}

export type ApprovalMode = "client" | "owner" | "native";

/** Adds the agent on first use. The context checks the token, as the MCP server does. */
export function contextFor(world: World, approver: Approver = new FakeApprover("elicitation"), mode: ApprovalMode = "client", agentId = AGENT): CallContext {
  const existing = world.app.agents.get(agentId);
  const agent = existing ?? world.app.agents.add(agentId, { approvalMode: mode }).agent;
  return { agent, approver };
}

/** An approver that answers every item of a prompt. */
export const answering = (answer: "allow_once" | "deny") =>
  new FakeApprover("elicitation", (prompt) => ({ kind: "answered", answers: Object.fromEntries(prompt.items.map((item) => [item.uri, answer])) }));

/**
 * The owner path, the same for every connector: the agent uses owner approval, the request waits, the owner
 * approves it in the local queue. Returns the request id. No data was delivered yet.
 */
export async function approvedRequest(world: World, kind: "read" | "write" = "read"): Promise<{ ctx: CallContext; requestId: string; first: Response }> {
  const ctx = contextFor(world, new FakeApprover("none"), "owner");
  const first = kind === "write" ? await world.write!.request(ctx) : await world.read(ctx);
  const requestId = first.pending?.request_id;
  if (!requestId) throw new Error(`The ${world.id} ${kind} did not wait for the owner: ${JSON.stringify(first).slice(0, 300)}`);
  world.app.owner.decide(requestId, "allow_once");
  return { ctx, requestId, first };
}

/** The pending item states of a request, read from the table. "delivered" is the delivery claim. */
export function itemStates(world: World, requestId: string): string[] {
  return (world.app.db.prepare("SELECT state FROM pending_items WHERE request_id = ? ORDER BY rowid").all(requestId) as Array<{ state: string }>).map((row) => row.state);
}
