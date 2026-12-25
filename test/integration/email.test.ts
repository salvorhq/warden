import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startHttp } from "../../src/http.js";
import { SourceUnavailableError, MESSAGE_QUERY_ITEM } from "../../src/messages/types.js";
import type { EmailAccountRow } from "../../src/messages/email/accounts.js";
import { GmailApiAdapter } from "../../src/messages/email/gmail-api.js";
import { GMAIL_ALLOWLIST, GmailMcpAdapter } from "../../src/messages/email/gmail-mcp.js";
import { UpstreamMcp } from "../../src/upstream/mcp.js";
import { FIXTURE_SUBJECTS, FIXTURE_TEXTS, MAILBOX, type FixtureMessage } from "../fixtures/mailbox.js";
import { buildWhatsAppFixture } from "../fixtures/whatsapp.js";
import { makeApp, testConfig } from "../helpers.js";
import { startFakeGmail } from "../helpers/fake-gmail.js";
import { startTestReader } from "../helpers/reader.js";

let fake: Awaited<ReturnType<typeof startFakeGmail>>;
let reader: Awaited<ReturnType<typeof startTestReader>>;
let app: ReturnType<typeof makeApp>;
let http: Awaited<ReturnType<typeof startHttp>>;
const tokens: Record<string, string> = {};
const clients: Client[] = [];
let whatsappReady: boolean;
let fakeOptions: { failSpamLookup?: boolean; mailbox?: FixtureMessage[] };
let beforeFingerprint: (() => Promise<void>) | undefined;
let beforeBody: ((account: EmailAccountRow, id: string) => Promise<void>) | undefined;
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
};

beforeEach(async () => {
  whatsappReady = true;
  beforeFingerprint = undefined; beforeBody = undefined;
  fakeOptions = {};
  fake = await startFakeGmail(fakeOptions);
  reader = await startTestReader(buildWhatsAppFixture({ now: new Date("2026-10-14T00:00:00Z") }).path);
  app = makeApp({}, () => new Date("2026-10-14T00:00:00Z"), {
    messageSource: reader.source,
    whatsappEnabled: () => whatsappReady,
    emailCheckDependencies: {
      tokens: {
        load: () => ({ access_token: "fixture", refresh_token: "r", expires_at: Date.now() + 3_600_000,
          scope: "https://www.googleapis.com/auth/gmail.readonly" }),
        fresh: async (id) => fake.tokenFor(id as "salvor"),
      },
      upstreamFor: (a) => {
        const upstream = new UpstreamMcp({ url: fake.mcpUrl, allowlist: GMAIL_ALLOWLIST,
          bearer: async () => fake.tokenFor(a.id as "salvor"), refresh: async () => {} });
        const fingerprint = upstream.fingerprint.bind(upstream);
        vi.spyOn(upstream, "fingerprint").mockImplementation(async () => {
          await beforeFingerprint?.();
          return fingerprint();
        });
        return upstream;
      },
      labelsCount: async () => 0,
    },
    emailAdapterFor: (a) => {
      const adapter = a.path === "api"
        ? new GmailApiAdapter({ base: fake.restBase, bearer: async () => fake.tokenFor(a.id as "salvor"), refresh: async () => {} })
        : new GmailMcpAdapter(new UpstreamMcp({ url: fake.mcpUrl, allowlist: GMAIL_ALLOWLIST, bearer: async () => fake.tokenFor(a.id as "salvor"), refresh: async () => {} }), () => app.emailEnsureReady(a));
      const body = adapter.body.bind(adapter);
      vi.spyOn(adapter, "body").mockImplementation(async (id) => { await beforeBody?.(a, id); return body(id); });
      return adapter;
    },
  });
  app.emailAccounts.add("salvor", "alex@salvor.example", "mcp");
  app.emailAccounts.add("personal", "alex@gmail.example", "api");
  tokens["claude-code"] = app.agents.add("claude-code").token;
  http = await startHttp(app, testConfig(), { port: 0 });
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await http.close();
  await reader.close();
  await fake.close();
  vi.restoreAllMocks();
});

async function connect(onElicit?: () => Promise<{ action: "accept" | "decline"; content?: Record<string, string> }>) {
  const client = new Client({ name: "t", version: "1" }, { capabilities: onElicit ? { elicitation: { form: {} } } : {} });
  let prompts = 0;
  if (onElicit) client.setRequestHandler(ElicitRequestSchema, async () => { prompts++; return onElicit() as never; });
  await client.connect(new StreamableHTTPClientTransport(new URL(http.urls[0]!), { requestInit: { headers: { Authorization: `Bearer ${tokens["claude-code"]}` } } }));
  clients.push(client);
  return { client, prompts: () => prompts };
}
const call = async (client: Client, name: string, args: Record<string, unknown>) => {
  const r = await client.callTool({ name, arguments: args });
  expect(JSON.stringify(r)).not.toMatch(/email:\/\/|whatsapp:\/\//);
  expect(r.content).toEqual([{ type: "text", text: JSON.stringify(r.structuredContent) }]);
  return r.structuredContent as Record<string, any>;
};

describe("email over MCP", () => {
  it("lists the new arguments", async () => {
    const { client } = await connect();
    const tool = (await client.listTools()).tools.find((t) => t.name === "search_messages")!;
    expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(["source", "account", "categories"]));
  });

  it("an approved email search returns email fields", async () => {
    const { client } = await connect(async () => ({ action: "accept", content: { query: "allow_once" } }));
    const r = await call(client, "search_messages", { query: "SPA draft", source: "email", purpose: "Review the SPA" });
    expect(r.source).toBe("email");
    expect(r.chats[0].messages[0]).toMatchObject({ account: "salvor", folder: expect.any(String), subject: expect.any(String) });
  });

  it("a mixed request prompts once and returns two pending requests", async () => {
    const { client, prompts } = await connect(async () => { throw new Error("Fictional form unavailable"); });
    const r = await call(client, "search_messages", { query: "dinner", purpose: "Plan the weekend" });
    expect(prompts()).toBe(1);
    expect(r.source).toBe("mixed");
    expect([r.pending, ...(r.more_pending ?? [])].filter(Boolean)).toHaveLength(2);
  });

  it("an email around URI passes the schema", async () => {
    app.rules.setOwnerRule("claude-code", "email:*", "allow");
    const { client } = await connect();
    const r = await call(client, "get_messages", { around: "email://salvor/msg/m1", purpose: "Read the thread" });
    expect(r.status).toBe("ok");
    expect(r.chats.flatMap((c: any) => c.messages).map((m: any) => m.message_id)).toContain("m1");
  });

  it("invalid categories fail validation", async () => {
    const { client } = await connect();
    const r = await client.callTool({ name: "message_digest", arguments: { window: "24h", categories: ["junk"], purpose: "p" } }).catch(() => ({ isError: true }));
    expect(r.isError).toBe(true);
  });

  it("the audit never holds mail text or subjects", async () => {
    app.rules.setOwnerRule("claude-code", "email:*", "allow");
    const { client } = await connect();
    const result = await call(client, "message_digest", { window: "7d", source: "email", purpose: "Morning brief" });
    expect(result.chats.flatMap((c: any) => c.messages).length).toBeGreaterThan(0);
    const audit = JSON.stringify(app.audit.tail(50));
    for (const t of [...FIXTURE_TEXTS, ...FIXTURE_SUBJECTS]) expect(audit).not.toContain(t);
  });
});

describe("HTTP email source and final checks", () => {
  it("waits for a real fingerprint check before the first metadata read", async () => {
    app.rules.setOwnerRule("claude-code", "email:*", "allow");
    const entered = deferred(); const release = deferred();
    beforeFingerprint = async () => { entered.resolve(); await release.promise; };
    const { client } = await connect();
    const request = call(client, "search_messages", { source: "email", account: "salvor", query: "SPA draft", purpose: "Review the SPA" });
    await entered.promise;
    expect(fake.queries).toEqual([]);
    expect(fake.bodyReads).toEqual([]);
    release.resolve();
    expect((await request).chats.length).toBeGreaterThan(0);
    expect(app.emailAccounts.get("salvor")!.tool_fingerprint).not.toBeNull();
  });

  it.each(["account", "cc"])("removes mail when the %s rule changes during a body read", async (target) => {
    app.rules.setOwnerRule("claude-code", "email:*", "allow");
    const entered = deferred(); const release = deferred();
    beforeBody = async () => { entered.resolve(); await release.promise; };
    const { client } = await connect();
    const request = call(client, "search_messages", { source: "email", account: "salvor", query: "School trip", purpose: "Plan the school trip" });
    await entered.promise;
    app.rules.setOwnerRule("claude-code", target === "account" ? "email:salvor:*" : "email://domain/denied.example", "deny");
    release.resolve();
    const result = await request;
    expect(result.chats).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("School trip");
    expect(JSON.stringify(result)).not.toContain("lawyer@denied.example");
  });

  it("keeps approval unused after every body fails and retries without another prompt", async () => {
    beforeBody = async () => { throw new SourceUnavailableError("Fictional body failure"); };
    const { client, prompts } = await connect(async () => ({ action: "accept", content: { query: "allow_once" } }));
    const result = await call(client, "search_messages", { source: "email", account: "salvor", query: "SPA draft", purpose: "Review the SPA" });
    expect(result.status).toBe("not_available");
    const id = result.pending.request_id;
    const saved = app.pending.get(id)!;
    expect(saved.items.find((i) => i.resource === MESSAGE_QUERY_ITEM)!.state).toBe("approved_once");
    expect(saved.items[0]!.state).toBe("approved_once");
    expect(app.audit.tail(1)[0]!.entry.note).toBe("source_unavailable");
    beforeBody = undefined;
    const retried = await call(client, "check_request", { request_id: id });
    expect(retried.chats.length).toBeGreaterThan(0);
    expect(prompts()).toBe(1);
    expect(app.pending.get(id)!.items[0]!.state).toBe("delivered");
  });

  it("marks an MCP around result as spam without snippet reads", async () => {
    app.rules.setOwnerRule("claude-code", "email:*", "allow");
    const { client } = await connect();
    const result = await call(client, "get_messages", { around: "email://salvor/msg/m5", purpose: "Inspect the spam thread" });
    expect(result.chats[0].messages[0]).toMatchObject({ message_id: "m5", folder: "spam", web_url: "https://mail.google.com/mail/?authuser=alex%40salvor.example#all/m5" });
    expect(fake.queries.some((q) => q.includes("in:spam"))).toBe(true);
    expect(fake.snippetReads).toEqual([]);
  });

  it("keeps approval unused when the around spam lookup fails", async () => {
    fakeOptions.failSpamLookup = true;
    const { client, prompts } = await connect(async () => ({ action: "accept", content: { query: "allow_once" } }));
    const result = await call(client, "get_messages", { around: "email://salvor/msg/m5", purpose: "Inspect the spam thread" });
    expect(result.status).toBe("not_available");
    expect(fake.bodyReads).toEqual([]);
    expect(app.pending.get(result.pending.request_id)!.items[0]!.state).toBe("approved_once");
    fakeOptions.failSpamLookup = false;
    const retry = await call(client, "check_request", { request_id: result.pending.request_id });
    expect(retry.chats[0].messages[0].folder).toBe("spam");
    expect(prompts()).toBe(1);
  });
});

it("routes an omitted source to email alone without a private WhatsApp check", async () => {
  whatsappReady = false;
  const check = vi.spyOn(reader.source, "available");
  const { client } = await connect(async () => { throw new Error("Fictional form unavailable"); });
  const result = await call(client, "search_messages", { query: "SPA draft", purpose: "Review the SPA" });
  expect(result.source).toBe("email");
  expect(result.pending).not.toBeNull();
  expect(check).not.toHaveBeenCalled();
  expect(fake.queries).toEqual([]);
});

it("returns mail when the automatic check log write fails", async () => {
  app.rules.setOwnerRule("claude-code", "email:*", "allow");
  const { client } = await connect();
  vi.spyOn(console, "error").mockImplementation((value) => {
    if (String(value).includes("email_check")) throw new Error("Fictional diagnostic failure");
  });
  const result = await call(client, "search_messages", { source: "email", account: "salvor", query: "SPA draft", purpose: "Review the SPA" });
  expect(result.chats.length).toBeGreaterThan(0);
});


describe("HTTP around target privacy", () => {
  it.each(["salvor", "personal"] as const)("withholds permitted context when the target is denied: %s", async (account) => {
    const base = { ...MAILBOX[0]!, account, threadId: "around-thread", to: [account === "salvor" ? "alex@salvor.example" : "alex@gmail.example"] };
    fakeOptions.mailbox = [{ ...base, id: "target", from: "bob@denied.example", date: "2020-01-01T00:00:00Z" },
      { ...base, id: "context", from: "Sam Context <sam@allowed.example>" }];
    app.rules.setOwnerRule("claude-code", "email://addr/bob@denied.example", "deny");
    const { client } = await connect(async () => ({ action: "accept", content: { query: "allow_once" } }));
    const result = await call(client, "get_messages", { around: `email://${account}/msg/target`, since: "2026-10-10T00:00:00Z", purpose: "Read the thread" });
    expect(result).toMatchObject({ status: "not_available", chats: [], pending: null });
    expect(fake.bodyReads).toEqual([]);
    expect(fake.snippetReads).toEqual([]);
    const audit = app.audit.tail(1)[0]!.entry;
    expect(audit.args!.around).toBe("withheld");
    expect(app.pending.get(audit.request_id!)!.items[0]!.state).toBe("delivered");
  });

  it("withholds all thread context when the target Cc rule changes during a body read", async () => {
    fakeOptions.mailbox = [{ ...MAILBOX[0]!, id: "target", threadId: "around-thread", cc: ["bob@denied.example"], date: "2020-01-01T00:00:00Z" },
      { ...MAILBOX[0]!, id: "context", threadId: "around-thread" }];
    app.rules.setOwnerRule("claude-code", "email:*", "allow");
    const entered = deferred(); const release = deferred();
    beforeBody = async () => { entered.resolve(); await release.promise; };
    const { client } = await connect();
    const work = call(client, "get_messages", { around: "email://salvor/msg/target", since: "2026-10-10T00:00:00Z", purpose: "Read the thread" });
    await entered.promise;
    app.rules.setOwnerRule("claude-code", "email://addr/bob@denied.example", "deny"); release.resolve();
    expect(await work).toMatchObject({ status: "not_available", chats: [] });
    expect(app.audit.tail(1)[0]!.entry.args!.around).toBe("withheld");
  });
});
