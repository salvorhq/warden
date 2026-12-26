import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { expect, it, onTestFinished, vi } from "vitest";
import { buildMcpServer } from "../src/mcp/server.js";
import { toolReply } from "../src/mcp/reply.js";
import { unavailableMessageSource } from "../src/messages/unavailable.js";
import type { ChatResult } from "../src/messages/types.js";
import { parseFetch, parseSearch } from "../src/notion/parse.js";
import { makeApp, testConfig } from "./helpers.js";
import { AGENT, openWorld, PURPOSE } from "./golden/worlds.js";
import { canaries, fakeGoogle } from "./helpers/fake-google-fetch.js";
import { ALL_SCOPES, NOW } from "./helpers/hosted-app.js";
import { MemoryNotionSource, ROADMAP, TASKS } from "./helpers/fake-notion.js";

const internal = /\b(?:email|gmail|whatsapp|warden|vault|calendar|drive|granola|notion|file):\/\//;
const address = "alex+work@example.org";
const url = "https://mail.google.com/mail/?authuser=alex%2Bwork%40example.org#all/";

async function connect(app: ReturnType<typeof makeApp>, owner = false, forms?: string[]) {
  const agent = app.agents.add(AGENT, owner ? { approvalMode: "owner" } : { chatApproval: true }).agent;
  const server = buildMcpServer(app, testConfig(), agent);
  const client = new Client({ name: "test", version: "1" }, { capabilities: forms ? { elicitation: { form: {} } } : {} });
  if (forms) client.setRequestHandler(ElicitRequestSchema, async req => {
    forms.push(req.params.message);
    throw new Error("Form unavailable");
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  onTestFinished(async () => { await client.close(); await server.close(); app.close(); });
  await Promise.all([client.connect(a), server.connect(b)]);
  return async (name: string, args: Record<string, unknown>, allowLiteralUris = false) => {
    const r = await client.callTool({ name, arguments: args });
    expect(r.isError, JSON.stringify(r.content)).not.toBe(true);
    expect(r.content).toEqual([{ type: "text", text: JSON.stringify(r.structuredContent) }]);
    if (!allowLiteralUris) expect(JSON.stringify(r)).not.toMatch(internal);
    return r.structuredContent as Record<string, any>;
  };
}

function mail() {
  const google = fakeGoogle({ ...canaries(), owner: address });
  const app = makeApp({}, () => NOW, { googleFetch: google.fetch });
  app.emailAccounts.add("work", address, "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 86400000, scope: ALL_SCOPES });
  return { app, peer: google.c.peer, google };
}

it("uses the Gmail owner and accepts both forms of chat and around", async () => {
  const { app, peer } = mail();
  const call = await connect(app);
  app.rules.setOwnerRule(AGENT, "email:*", "allow");
  const purpose = PURPOSE;
  const first = await call("search_messages", { query: "plan", source: "email", purpose });
  const { chat, messages } = first.chats[0];
  expect(chat).toBe(peer);
  expect(messages[0]).toMatchObject({ account: "work", message_id: "m1", thread_id: "t1", web_url: url + "m1" });
  for (const selector of [chat, `email://addr/${peer}`, "email://domain/example.org"]) {
    expect((await call("search_messages", { chat: selector, query: "plan", purpose })).chats[0].chat).toBe(chat);
    expect((await call("get_messages", { chat: selector, purpose })).chats[0].chat).toBe(chat);
  }
  expect((await call("message_digest", { window: "7d", source: "email", purpose })).chats[0].messages[0].web_url).toBe(url + "m1");
  const { account, message_id: around } = messages[0];
  expect((await call("get_messages", { around, account, purpose })).chats[0].messages[0].web_url).toBe(url + "m1");
  expect(app.audit.tail(1)[0]!.entry.args?.around).toBe("email://work/msg/m1");
});

it.each(["check_request", "approve_request"])("keeps the stored URI and adds Gmail links on %s", async name => {
  const { app } = mail();
  const call = await connect(app, name === "check_request");
  const around = "email://work/msg/m1";
  const { pending } = await call("get_messages", { around, purpose: PURPOSE });
  expect(pending.message).toContain("work/msg/m1");
  const request_id = pending.request_id;
  expect(JSON.stringify(app.pending.get(request_id)!.payload)).toContain(around);
  if (name === "check_request") app.owner.decide(request_id, "allow_once");
  const r = await call(name, name === "check_request" ? { request_id } : { request_id, decision: "allow_once" });
  expect(r.chats[0].messages[0]).toMatchObject({ message_id: "m1", web_url: url + "m1" });
});

it.each([
  { labels: ["DRAFT"], folder: "drafts" },
  { labels: ["TRASH", "DRAFT"], folder: "trash" },
])("omits the Gmail API draft link in $folder", async ({ labels, folder }) => {
  const { app, google } = mail();
  google.mail.labelIds = labels;
  const call = await connect(app);
  app.rules.setOwnerRule(AGENT, "email:*", "allow");
  const r = await call("get_messages", { account: "work", around: "m1", purpose: PURPOSE });
  const message = r.chats[0].messages[0];
  expect(message).toMatchObject({ message_id: "m1", thread_id: "t1", folder });
  expect(message).not.toHaveProperty("web_url");
  expect(message).not.toHaveProperty("draft");
});

it("formats only the message ID in the form and pending text", async () => {
  const { app } = mail();
  const forms: string[] = [];
  const call = await connect(app, false, forms);
  const around = "email://work/msg/m1";
  const purpose = `Fix file://server and vault://person/dob for ${around}`;
  const { pending } = await call("get_messages", { around, purpose }, true);
  expect(forms).toHaveLength(1);
  expect(forms[0]).toContain('in the thread of message "work/msg/m1"');
  expect(forms[0]).toContain(`Reason: ${purpose}`);
  expect(pending.message).toContain('around="work/msg/m1"');
  expect(pending.message).toContain(`Purpose: ${purpose}`);
  expect(app.pending.get(pending.request_id)!.question).toContain(`around="${around}"`);
});

it("keeps the query intact when it repeats the chat ID", async () => {
  const { app } = mail();
  const forms: string[] = [];
  const call = await connect(app, false, forms);
  const chat = "email://domain/evil.org";
  const query = `notion://x ${chat}`;
  const { pending } = await call("search_messages", { chat, query, purpose: PURPOSE }, true);
  expect(forms).toHaveLength(1);
  expect(forms[0]).toContain(`for "${query}" with "@evil.org"`);
  expect(pending.message).toContain('chat="@evil.org"');
  expect(pending.message).toContain(`query="${query}"`);
});

it("encodes IDs and omits links for drafts, absent IDs and unknown accounts", () => {
  const { app } = mail();
  onTestFinished(() => app.close());
  app.emailAccounts.add("home", "alex@example.org", "api");
  const chat: ChatResult = {
    chat: "email://addr/a@example.org", kind: "email", name: "A", count: 6, delivered_count: 6, first_at: null, last_at: null,
    more: false, approved_count: null, new_since_request: null,
    messages: [["work", "m/#?+"], ["home", "m1"], ["work", "d-123"], ["work", ""], ["absent", "m2"], ["work", "\uD800"]]
      .map(([account, id]) => ({ account, uri: `email://${account}/msg/${id}`, from: "A", at: NOW.toISOString(), text: "original email://text" })),
  };
  const out = toolReply({ chats: [chat], pending: null, message: null }, app.emailAccounts).structuredContent;
  const messages = out.chats![0]!.messages;
  expect(messages[0]).toMatchObject({ web_url: url + "m%2F%23%3F%2B", message_id: "m/#?+", text: "original email://text" });
  expect(messages[1]).toMatchObject({ account: "home", web_url: "https://mail.google.com/mail/?authuser=alex%40example.org#all/m1" });
  for (const m of messages.slice(2)) expect(m).not.toHaveProperty("web_url");
  expect(chat.messages[0]!.uri).toBe("email://work/msg/m/#?+");
});

it("uses the original WhatsApp ID for rules, requests and audit entries", async () => {
  const chat = "whatsapp://chat/123@g.us";
  const uri = chat + "/msg/F1";
  const messages = [{ uri, chat, from: "A", at: NOW.toISOString(), text: "hello" }];
  const read = vi.fn(async () => messages);
  const app = makeApp({}, () => NOW, { messageSource: {
    ...unavailableMessageSource(), available: async () => true,
    listChats: async () => [{ uri: chat, name: "Group", kind: "group", archived: false, lastMessageAt: null }],
    read, search: async () => messages,
  } });
  const forms: string[] = [];
  const call = await connect(app, false, forms);
  const purpose = PURPOSE;
  const { pending } = await call("get_messages", { chat, around: uri, purpose });
  expect(forms).toHaveLength(1);
  expect(forms[0]).toContain('in "chat/123@g.us" around message "chat/123@g.us/msg/F1"');
  expect(pending.message).toContain('chat="chat/123@g.us"');
  expect(pending.message).toContain('around="chat/123@g.us/msg/F1"');
  for (const text of [forms[0], pending.message]) expect(text).not.toContain("whatsapp://");
  expect(JSON.stringify(app.pending.get(pending.request_id)!.payload)).toContain(uri);
  const first = await call("approve_request", { request_id: pending.request_id, decision: "allow_once" });
  expect(first.chats[0].chat).toBe("chat/123@g.us");
  expect(first.chats[0].messages[0].message_id).toBe("F1");
  app.rules.setOwnerRule(AGENT, chat, "allow");
  const selector = first.chats[0].chat;
  expect((await call("search_messages", { chat: selector, query: "hello", purpose })).chats[0].chat).toBe(selector);
  await call("get_messages", { chat: selector, around: first.chats[0].messages[0].message_id, purpose });
  expect(read).toHaveBeenLastCalledWith(chat, expect.objectContaining({ around: uri }));
  expect(app.audit.tail(1)[0]!.entry.args).toMatchObject({ chat, around: uri });
});

it("formats candidate IDs and preserves free text in all pending descriptions", () => {
  const chat = "whatsapp://chat/123@g.us";
  const email = "email://addr/a@example.org";
  const title = "Choose one chat URI for file://server and notion://x";
  const pending = { items: [title], message: title, expires_at: "later", request_id: "one" };
  const more_pending = [{ ...pending, items: [email], message: `Check ${chat} and vault://person/dob` }];
  const out = toolReply({
    message: title, pending, more_pending,
    candidates: [{ chat, name: "Group", kind: "group" }, { chat: email, name: "A", kind: "email" }],
  });
  expect(out.structuredContent).toMatchObject({ message: title, pending, more_pending });
  expect(out.structuredContent.candidates!.map(c => c.chat)).toEqual(["chat/123@g.us", "a@example.org"]);
  expect(out.structuredContent.pending!.items).toEqual([title]);
});

it("accepts vault IDs and older vault URIs under the same rule", async () => {
  const world = await openWorld("vault");
  world.ruleForRead("allow");
  const call = await connect(world.app);
  const first = await call("request_data", { resource: "vault://person/dob", purpose: PURPOSE });
  expect(first.items[0].resource).toBe("person/dob");
  expect(await call("request_data", { resource: first.items[0].resource, purpose: PURPOSE })).toEqual(first);
});

it("formats the vault resource and preserves the same URI in the purpose", async () => {
  const world = await openWorld("vault");
  const call = await connect(world.app);
  const purpose = "Check vault://person/dob";
  const { pending } = await call("request_data", { resource: "person/dob", purpose }, true);
  expect(pending.message).toContain(`Purpose: ${purpose}`);
  expect(pending.message).toContain("(person/dob)");
  expect(world.app.pending.get(pending.request_id)!.items[0]!.resource).toBe("vault://person/dob");
});

it("omits Notion data source links and keeps database links", async () => {
  const notionSource = new MemoryNotionSource();
  notionSource.search = async () => parseSearch({ results: [
    { type: "data_source", id: ROADMAP }, { type: "database", id: TASKS },
  ] });
  const title = "Notes on file://server and notion://x";
  notionSource.fetch = async id => parseFetch({ id, title, ancestors: [], text: "<data-source><content>Text</content></data-source>" }, id);
  const app = makeApp({}, () => NOW, { notionSource });
  const call = await connect(app);
  app.rules.setOwnerRule(AGENT, "notion:*", "allow", "search");
  const { results } = await call("notion_search", { query: "Tasks", purpose: PURPOSE });
  expect(results[0]).toMatchObject({ id: ROADMAP, type: "database" });
  expect(results[0]).not.toHaveProperty("web_url");
  expect(results[1].web_url).toBe(`https://www.notion.so/${TASKS}`);
  const { pending } = await call("notion_fetch", { id: ROADMAP, purpose: PURPOSE }, true);
  expect(pending.message).toContain(title);
  expect(pending.items[0]).toContain(title);
  const { page } = await call("approve_request", { request_id: pending.request_id, decision: "allow_once" }, true);
  expect(page).toMatchObject({ id: ROADMAP, type: "database", title });
  expect(page).not.toHaveProperty("web_url");
});

it.each(["calendar", "drive", "granola", "notion"] as const)("returns usable %s IDs and available links", async source => {
  const world = await openWorld(source);
  world.ruleForRead("allow");
  const call = await connect(world.app);
  const purpose = PURPOSE;
  if (source === "calendar") {
    const r = await call("gcal_list_events", { time_min: "2026-10-15T00:00:00Z", time_max: "2026-10-22T00:00:00Z", purpose });
    expect(r.events[0]).toMatchObject({ uri: expect.stringMatching(/^gcal:event:/), web_url: "https://calendar.example/evt001" });
    expect(r.events[1]).not.toHaveProperty("web_url");
  } else if (source === "drive") {
    const file = "gdrive:file:docBudget";
    expect((await call("gdrive_get_file", { file, purpose })).files[0]).toMatchObject({ uri: file, web_url: "https://docs.example/docBudget" });
  } else if (source === "notion") {
    expect((await call("notion_fetch", { id: ROADMAP, purpose })).page).toMatchObject({ id: ROADMAP, web_url: `https://www.notion.so/${ROADMAP}` });
  } else {
    const r = await call("granola_get_meeting", { ids: ["m-team-1"], purpose });
    expect(r.meetings[0].id).toBe("m-team-1");
    expect(r.meetings[0]).not.toHaveProperty("web_url");
  }
});
