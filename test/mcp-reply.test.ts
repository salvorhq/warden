/** The hosted pin: WhatsApp answers have short IDs, and the answers of Gmail and each other connector keep their shape. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { buildMcpServer } from "../src/mcp/server.js";
import { toolReply } from "../src/mcp/reply.js";
import { unavailableMessageSource } from "../src/messages/unavailable.js";
import type { ChatResult, MessageSource } from "../src/messages/types.js";
import { makeApp, testConfig } from "./helpers.js";
import { AGENT, openWorld, PURPOSE } from "./golden/worlds.js";
import { canaries, fakeGoogle } from "./helpers/fake-google-fetch.js";
import { ALL_SCOPES, NOW } from "./helpers/hosted-app.js";

const purpose = PURPOSE;
const GROUP = "whatsapp://chat/123@g.us";
const F1 = `${GROUP}/msg/F1`;
const EMAIL_KEYS = ["account", "at", "attachments", "cc", "folder", "from", "subject", "text", "thread", "to", "truncated", "uri"];

async function connect(app: ReturnType<typeof makeApp>, owner = false, forms?: string[]) {
  const agent = app.agents.add(AGENT, owner ? { approvalMode: "owner" } : { chatApproval: true }).agent;
  const server = buildMcpServer(app, testConfig(), agent);
  const client = new Client({ name: "test", version: "1" }, { capabilities: forms ? { elicitation: { form: {} } } : {} });
  if (forms) client.setRequestHandler(ElicitRequestSchema, async (req) => {
    forms.push(req.params.message);
    throw new Error("Form unavailable");
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  onTestFinished(async () => { await client.close(); await server.close(); app.close(); });
  await Promise.all([client.connect(a), server.connect(b)]);
  // The client then checks each answer against the output schema, with no other key allowed.
  await client.listTools();
  const raw = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  return Object.assign(async (name: string, args: Record<string, unknown>) => {
    const r = await raw(name, args);
    expect(r.isError, JSON.stringify(r.content)).not.toBe(true);
    expect(r.content).toEqual([{ type: "text", text: JSON.stringify(r.structuredContent) }]);
    return r.structuredContent as Record<string, any>;
  }, { raw });
}

/** One Gmail account with one thread, and one WhatsApp group with one message. */
function both() {
  const google = fakeGoogle({ ...canaries(), owner: "alex@example.org" });
  const read = vi.fn<MessageSource["read"]>(async () => messages);
  const messages = [{ uri: F1, chat: GROUP, from: "A", at: NOW.toISOString(), text: "plan" }];
  const app = makeApp({}, () => NOW, { googleFetch: google.fetch, messageSource: {
    ...unavailableMessageSource(), available: async () => true, read, search: async () => messages,
    listChats: async () => [{ uri: GROUP, name: "Group", kind: "group", archived: false, lastMessageAt: null }],
  } });
  app.emailAccounts.add("work", "alex@example.org", "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 86_400_000, scope: ALL_SCOPES });
  return { app, read, peer: google.c.peer };
}

describe("Gmail keeps the hosted answer", () => {
  function unchanged(r: Record<string, any>, peer: string) {
    expect(r.chats[0].chat).toBe(`email://addr/${peer}`);
    const [message] = r.chats[0].messages;
    expect(message).toMatchObject({ uri: "email://work/msg/m1", thread: "email://work/thread/t1", account: "work" });
    expect(Object.keys(message).filter((key) => !EMAIL_KEYS.includes(key))).toEqual([]);
  }

  it("a direct answer has the URIs, and each of them is a valid input", async () => {
    const { app, peer } = both();
    const call = await connect(app);
    app.rules.setOwnerRule(AGENT, "email:*", "allow");
    const first = await call("search_messages", { source: "email", query: "plan", purpose });
    unchanged(first, peer);
    unchanged(await call("get_messages", { chat: first.chats[0].chat, purpose }), peer);
    unchanged(await call("get_messages", { around: first.chats[0].messages[0].uri, purpose }), peer);
    unchanged(await call("message_digest", { source: "email", window: "7d", purpose }), peer);
  });

  it.each(["check_request", "approve_request"])("%s gives the same shape", async (name) => {
    const { app, peer } = both();
    const call = await connect(app, name === "check_request");
    const around = "email://work/msg/m1";
    const { pending } = await call("get_messages", { around, purpose });
    expect(pending.message).toContain(`around="${around}"`);
    const { request_id } = pending;
    if (name === "check_request") app.owner.decide(request_id, "allow_once");
    unchanged(await call(name, name === "check_request" ? { request_id } : { request_id, decision: "allow_once" }), peer);
  });
});

describe("WhatsApp has short IDs", () => {
  it("the agent sees them, and the rules, the request and the audit entry keep the URI", async () => {
    const { app, read } = both();
    const forms: string[] = [];
    const call = await connect(app, false, forms);
    const { pending } = await call("get_messages", { chat: GROUP, around: F1, purpose });
    expect(forms[0]).toContain('in "chat/123@g.us" around message "chat/123@g.us/msg/F1"');
    expect(pending.message).toContain('chat="chat/123@g.us"; around="chat/123@g.us/msg/F1"');
    for (const text of [forms[0], pending.message]) expect(text).not.toContain("whatsapp://");
    expect(JSON.stringify(app.pending.get(pending.request_id)!.payload)).toContain(F1);
    const first = await call("approve_request", { request_id: pending.request_id, decision: "allow_once" });
    expect(first.chats[0].chat).toBe("chat/123@g.us");
    expect(first.chats[0].messages[0]).toEqual({ message_id: "F1", from: "A", at: NOW.toISOString(), text: "plan" });
    app.rules.setOwnerRule(AGENT, GROUP, "allow");
    const { chat, messages } = first.chats[0];
    expect((await call("search_messages", { chat, query: "plan", purpose })).chats[0].chat).toBe(chat);
    await call("get_messages", { chat, around: messages[0].message_id, purpose });
    expect(read).toHaveBeenLastCalledWith(GROUP, expect.objectContaining({ around: F1 }));
    expect(app.audit.tail(1)[0]!.entry.args).toMatchObject({ chat: GROUP, around: F1 });
  });

  it("a message ID without its chat is refused before any read", async () => {
    const { app, read } = both();
    const call = await connect(app);
    app.rules.setOwnerRule(AGENT, "whatsapp:*", "allow");
    for (const args of [{ around: "F1" }, { around: "F1", chat: "Group" }, { around: "../F1", chat: "chat/123@g.us" }, {}]) {
      expect((await call.raw("get_messages", { ...args, purpose })).isError, JSON.stringify(args)).toBe(true);
    }
    expect(read).not.toHaveBeenCalled();
  });
});

it("one combined answer holds both message shapes, and the client accepts it", async () => {
  const { app, peer } = both();
  const call = await connect(app);
  for (const resource of ["email:*", "whatsapp:*"]) app.rules.setOwnerRule(AGENT, resource, "allow");
  const r = await call("search_messages", { query: "plan", purpose });
  const of = (source: string) => r.chats.find((c: { source: string }) => c.source === source);
  expect(of("email")).toMatchObject({ chat: `email://addr/${peer}`, messages: [{ uri: "email://work/msg/m1" }] });
  expect(of("whatsapp")).toMatchObject({ chat: "chat/123@g.us", messages: [{ message_id: "F1" }] });
  expect(of("email").messages[0]).not.toHaveProperty("message_id");
  expect(of("whatsapp").messages[0]).not.toHaveProperty("uri");
});

it("changes no text, no email part and no input object", () => {
  const chat = (uri: string, kind: ChatResult["kind"], message: string): ChatResult => ({ chat: uri, kind, name: "A", count: 1, delivered_count: 1, first_at: null, last_at: null,
    more: false, approved_count: null, new_since_request: null, messages: [{ uri: message, from: "A", at: NOW.toISOString(), text: `see ${GROUP}` }] });
  const email = chat("email://addr/a@example.org", "email", "email://work/msg/m1");
  const whatsapp = chat(GROUP, "group", F1);
  const pending = { request_id: "one", expires_at: "later", items: [GROUP], message: `Check ${GROUP}` };
  const candidates = [{ chat: GROUP, name: "Group", kind: "group" as const }, { chat: "email://addr/a@example.org", name: "A", kind: "email" as const }];
  const input = { status: "ok" as const, source: "all", untrusted: true as const, chats: [email, whatsapp], candidates, pending, message: `About ${GROUP}` };
  const before = structuredClone(input);
  const out = toolReply(input).structuredContent as typeof input;
  expect(out.chats[0]).toBe(email);
  expect(out.chats[1]!.messages[0]).toEqual({ message_id: "F1", from: "A", at: NOW.toISOString(), text: `see ${GROUP}` });
  expect(out.candidates.map((c) => c.chat)).toEqual(["chat/123@g.us", "email://addr/a@example.org"]);
  expect(out).toMatchObject({ pending, message: input.message });
  expect(input).toEqual(before);
});

it("a vault answer keeps its resource URI", async () => {
  const world = await openWorld("vault");
  world.ruleForRead("allow");
  const call = await connect(world.app);
  expect((await call("request_data", { resource: "vault://person/dob", purpose })).items[0].resource).toBe("vault://person/dob");
});
