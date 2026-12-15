import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GmailApiAdapter } from "../src/messages/email/gmail-api.js";
import { GMAIL_ALLOWLIST, GmailMcpAdapter } from "../src/messages/email/gmail-mcp.js";
import { UpstreamMcp } from "../src/upstream/mcp.js";
import { startFakeGmail } from "./helpers/fake-gmail.js";

let fake: Awaited<ReturnType<typeof startFakeGmail>>;
beforeAll(async () => { fake = await startFakeGmail(); });
afterAll(async () => { await fake.close(); });

const api = () => new GmailApiAdapter({ base: fake.restBase, bearer: async () => fake.tokenFor("salvor"), refresh: async () => {} });
const mcp = () => new GmailMcpAdapter(new UpstreamMcp({ url: fake.mcpUrl, allowlist: GMAIL_ALLOWLIST, bearer: async () => fake.tokenFor("salvor"), refresh: async () => {} }), async () => {});

describe("Gmail adapters (contract)", () => {
  for (const [name, make] of [["api", api], ["mcp", mcp]] as const) {
    it(`${name}: search returns thread metadata with parsed addresses`, async () => {
      const { threads } = await make().search('("SPA draft") in:anywhere', { pageSize: 20 });
      expect(threads.map((t) => t.id)).toEqual(["t1"]);
      const first = threads[0]!.messages.find((m) => m.id === "m1")!;
      expect(first).toMatchObject({ threadId: "t1", from: { address: "marta@lawfirm.example", name: "Marta Example" },
        to: [{ address: "alex@salvor.example", name: null }], cc: [], at: "2026-10-12T16:02:11.000Z" });
    });

    it(`${name}: body returns subject, text and attachment names`, async () => {
      const body = await make().body("m1");
      expect(body).toMatchObject({ id: "m1", subject: "SPA draft v4", text: "Please review the SPA draft before Friday." });
      expect(body!.attachments).toEqual([{ name: "SPA_draft_v4.pdf", type: "application/pdf", size: name === "api" ? 284113 : null }]);
    });
  }

  it("both paths return drafts; mcp reads them with the read-only draft tools", async () => {
    expect((await api().search("in:anywhere", { pageSize: 50 })).threads.map((t) => t.id)).toContain("t5");
    const drafts = (await mcp().search("in:anywhere", { pageSize: 50 })).threads.flatMap((t) => t.messages).filter((m) => m.labelIds.includes("DRAFT"));
    expect(drafts.map((m) => m.id)).toEqual(["d-dr-m6"]);
    expect((await mcp().body("d-dr-m6"))?.text).toBe("Unsent draft text.");
  });

  it("mcp tags spam with a second query", async () => {
    const adapter = mcp();
    expect(adapter.marksSpam).toBe(false);
    expect([...(await adapter.spamThreadIds!("in:anywhere", 3))]).toEqual(["t4"]);
  });

  it("the mcp adapter calls only allowlisted tools", async () => {
    await mcp().search("in:anywhere", { pageSize: 5 });
    expect(fake.writeCalls).toEqual([]);
    expect(GMAIL_ALLOWLIST).toEqual(["search_threads", "get_thread", "get_message", "list_labels", "list_drafts", "get_draft"]);
  });
});

it("all metadata routes exclude snippets and bodies on both paths", async () => {
  fake.bodyReads.length = 0;
  fake.snippetReads.length = 0;
  for (const adapter of [api(), mcp()]) {
    await adapter.search("in:anywhere", { pageSize: 50 });
    await adapter.thread("t1");
    expect(await adapter.threadOf("m1")).toBe("t1");
  }
  const draftThread = await mcp().threadOf("d-dr-m6");
  expect((await mcp().thread(draftThread!))!.messages.map((m) => m.id)).toContain("d-dr-m6");
  await mcp().spamThreadIds("in:anywhere", 3);
  expect(fake.bodyReads).toEqual([]);
  expect(fake.snippetReads).toEqual([]);
});

it("the fake minimal formats contain snippets so metadata tests detect them", async () => {
  fake.snippetReads.length = 0;
  const upstream = new UpstreamMcp({ url: fake.mcpUrl, allowlist: GMAIL_ALLOWLIST, bearer: async () => fake.tokenFor("salvor"), refresh: async () => {} });
  const minimal = await upstream.call("get_message", { messageId: "m1", messageFormat: "MINIMAL" });
  expect(minimal.plaintextBody).toBeTruthy();
  expect(fake.snippetReads).toContain("mcp:m1");
});

it("an around draft read includes existing thread context with metadata only", async () => {
  const { MAILBOX } = await import("./fixtures/mailbox.js");
  const local = await startFakeGmail({ mailbox: MAILBOX.map((m) => m.id === "m6" ? { ...m, threadId: "t1" } : m) });
  try {
    const adapter = new GmailMcpAdapter(new UpstreamMcp({ url: local.mcpUrl, allowlist: GMAIL_ALLOWLIST,
      bearer: async () => local.tokenFor("salvor"), refresh: async () => {} }), async () => {});
    const locator = await adapter.threadOf("d-dr-m6");
    const thread = await adapter.thread(locator!);
    expect(thread!.messages.map((m) => m.id).sort()).toEqual(["d-dr-m6", "m1", "m2"]);
    expect(thread!.messages.every((m) => m.threadId === "t1")).toBe(true);
    expect(local.bodyReads).toEqual([]);
    expect(local.snippetReads).toEqual([]);
  } finally { await local.close(); }
});

it("pages through drafts and threads without exceeding pageSize", async () => {
  const { MAILBOX } = await import("./fixtures/mailbox.js");
  const draft = MAILBOX.find((m) => m.id === "m6")!;
  const local = await startFakeGmail({ mailbox: [...MAILBOX, ...Array.from({ length: 7 }, (_, i) => ({ ...draft, id: `extra${i}`, threadId: `dt${i}` }))] });
  try {
    const adapter = new GmailMcpAdapter(new UpstreamMcp({ url: local.mcpUrl, allowlist: GMAIL_ALLOWLIST,
      bearer: async () => local.tokenFor("salvor"), refresh: async () => {} }), async () => {});
    const ids: string[] = [];
    let pageToken: string | undefined;
    for (let n = 0; n < 20; n++) {
      const page = await adapter.search("in:anywhere", { pageSize: 3, ...(pageToken ? { pageToken } : {}) });
      expect(page.threads.length).toBeLessThanOrEqual(3);
      ids.push(...page.threads.flatMap((t) => t.messages.map((m) => m.id)));
      if (!page.next) break;
      pageToken = page.next;
    }
    expect(new Set(ids).size).toBe(13);
    expect(ids).toContain("d-dr-extra6");
  } finally { await local.close(); }
});

it("keeps concurrent fake account reads separate", async () => {
  const adapterFor = (account: "salvor" | "personal") => new GmailMcpAdapter(new UpstreamMcp({ url: fake.mcpUrl,
    allowlist: GMAIL_ALLOWLIST, bearer: async () => fake.tokenFor(account), refresh: async () => {} }), async () => {});
  const [salvor, personal] = await Promise.all([adapterFor("salvor").search("in:anywhere", { pageSize: 50 }), adapterFor("personal").search("in:anywhere", { pageSize: 50 })]);
  expect(salvor.threads.flatMap((t) => t.messages.map((m) => m.id))).not.toContain("p1");
  expect(personal.threads.flatMap((t) => t.messages.map((m) => m.id)).sort()).toEqual(["p1", "p2"]);
});

it("reads every duplicate recipient field and excludes invalid complete fields", async () => {
  const { toMeta } = await import("../src/messages/email/gmail-api.js");
  const meta = toMeta({ id: "x", threadId: "t", payload: { headers: [
    { name: "From", value: "sam@school.example" }, { name: "To", value: "alex@salvor.example" },
    { name: "Cc", value: "marta@lawfirm.example" }, { name: "Cc", value: "lawyer@denied.example (Lawyer)" },
  ] } });
  expect(meta.cc.map((a) => a.address)).toEqual(["marta@lawfirm.example", "lawyer@denied.example"]);
  const invalid = toMeta({ id: "x", threadId: "t", payload: { headers: [
    { name: "From", value: "sam@school.example" }, { name: "Cc", value: "valid@school.example, broken address" },
  ] } });
  expect(invalid.participantsValid).toBe(false);
  expect(invalid.cc).toEqual([]);
});

it("keeps failures and malformed metadata distinct from a confirmed deletion", async () => {
  const { SourceUnavailableError } = await import("../src/messages/types.js");
  let reply: Record<string, unknown> = { id: "m1" };
  let failure: unknown;
  const upstream = { call: async () => { if (failure) throw failure; return reply; } } as unknown as UpstreamMcp;
  const adapter = new GmailMcpAdapter(upstream, async () => {});
  await expect(adapter.threadOf("m1")).rejects.toBeInstanceOf(SourceUnavailableError);
  reply = { id: "wrong", threadId: "t1" };
  await expect(adapter.body("m1")).rejects.toBeInstanceOf(SourceUnavailableError);
  const { UpstreamError, UpstreamToolNotFoundError } = await import("../src/upstream/mcp.js");
  failure = new UpstreamError("HTTP 503", 503);
  await expect(adapter.body("m1")).rejects.toBeInstanceOf(SourceUnavailableError);
  failure = new UpstreamError("HTTP 404", 404);
  await expect(adapter.body("m1")).rejects.toBeInstanceOf(SourceUnavailableError);
  failure = new UpstreamToolNotFoundError("get_message");
  expect(await adapter.body("m1")).toBeNull();
  await expect(adapter.search("in:anywhere", { pageSize: 20 })).rejects.toBeInstanceOf(SourceUnavailableError);
});

it("never treats a named text attachment as mail body", async () => {
  const response = { id: "m1", threadId: "t1", payload: { mimeType: "text/plain", filename: "secret.txt",
    body: { data: Buffer.from("attachment bytes").toString("base64url"), size: 16 } } };
  const adapter = new GmailApiAdapter({ base: "http://127.0.0.1/gmail", bearer: async () => "fake", refresh: async () => {},
    fetchImpl: async () => new Response(JSON.stringify(response), { status: 200 }) });
  expect(await adapter.body("m1")).toMatchObject({ text: "", attachments: [{ name: "secret.txt", type: "text/plain", size: 16 }] });
});

it("REST failures and malformed responses never become an empty result", async () => {
  let status = 200;
  let value: unknown = { id: "m1" };
  const adapter = new GmailApiAdapter({ base: "http://127.0.0.1/gmail", bearer: async () => "fake", refresh: async () => {},
    fetchImpl: async () => new Response(JSON.stringify(value), { status }) });
  await expect(adapter.threadOf("m1")).rejects.toThrow("invalid response");
  value = [];
  await expect(adapter.search("in:anywhere", { pageSize: 20 })).rejects.toThrow("invalid response");
  status = 503;
  await expect(adapter.body("m1")).rejects.toThrow("HTTP 503");
  status = 404;
  expect(await adapter.body("m1")).toBeNull();
  await expect(adapter.search("in:anywhere", { pageSize: 20 })).rejects.toThrow("HTTP 404");
});

it("MCP endpoint and session failures never return null", async () => {
  const { SourceUnavailableError } = await import("../src/messages/types.js");
  for (const stage of ["initialize", "tools/call"]) {
    const upstream = new UpstreamMcp({ url: fake.mcpUrl, allowlist: GMAIL_ALLOWLIST, bearer: async () => fake.tokenFor("salvor"), refresh: async () => {},
      fetchImpl: async (input, init) => {
        const method = typeof init?.body === "string" ? JSON.parse(init.body).method : undefined;
        if (method === stage) return new Response("Endpoint or session not found", { status: 404 });
        return fetch(input, init);
      } });
    const adapter = new GmailMcpAdapter(upstream, async () => {});
    await expect(adapter.body("m1")).rejects.toBeInstanceOf(SourceUnavailableError);
    await expect(adapter.threadOf("m1")).rejects.toBeInstanceOf(SourceUnavailableError);
    await expect(adapter.thread("t1")).rejects.toBeInstanceOf(SourceUnavailableError);
    await expect(adapter.body("d-dr-m6")).rejects.toBeInstanceOf(SourceUnavailableError);
  }
});

it("MCP deletion requires the typed result from the requested tool", async () => {
  const { SourceUnavailableError } = await import("../src/messages/types.js");
  const { startFakeMcp } = await import("./helpers/fake-mcp.js");
  const { z } = await import("zod");
  let errorText = "Request 404 failed: HTTP 503 service unavailable";
  let structuredContent: Record<string, unknown> | undefined;
  const local = await startFakeMcp((server) => {
    server.registerTool("get_message", { inputSchema: { messageId: z.string(), messageFormat: z.string() } },
      async () => ({ isError: true, content: [{ type: "text", text: errorText }], ...(structuredContent ? { structuredContent } : {}) }));
  });
  try {
    const adapter = new GmailMcpAdapter(new UpstreamMcp({ url: local.url, allowlist: GMAIL_ALLOWLIST, bearer: async () => "fake", refresh: async () => {} }), async () => {});
    await expect(adapter.body("m1")).rejects.toBeInstanceOf(SourceUnavailableError);
    structuredContent = { error: { code: 404, status: "NOT_FOUND" } };
    expect(await adapter.body("m1")).toBeNull();
    expect(await adapter.threadOf("m1")).toBeNull();
    errorText = "Text remains irrelevant.";
    for (const [resourceType, resourceName, missing] of [
      ["gmail.googleapis.com/Message", "users/me/messages/m1", true],
      ["gmail.googleapis.com/Message", "users/me/messages/other", false],
      ["gmail.googleapis.com/Thread", "users/me/messages/m1", false],
    ] as const) {
      structuredContent = { error: { code: 404, status: "NOT_FOUND", details: [
        { "@type": "type.googleapis.com/google.rpc.ResourceInfo", resourceType, resourceName },
      ] } };
      if (missing) expect(await adapter.body("m1")).toBeNull();
      else await expect(adapter.body("m1")).rejects.toBeInstanceOf(SourceUnavailableError);
    }
  } finally { await local.close(); }
  expect(await mcp().body("deleted")).toBeNull();
  expect(await mcp().body("d-deleted")).toBeNull();
  expect(await mcp().thread("deleted")).toBeNull();
});

it("removes a draft duplicate when the underlying message ID is present", async () => {
  const { MAILBOX } = await import("./fixtures/mailbox.js");
  const mailbox = MAILBOX.map((m) => m.id === "m6" ? { ...m, threadId: "t1" } : m);
  for (const omitDraftMessageId of [false, true]) {
    const local = await startFakeGmail({ mailbox, threadDrafts: "unmarked", omitDraftMessageId });
    try {
      const adapter = new GmailMcpAdapter(new UpstreamMcp({ url: local.mcpUrl, allowlist: GMAIL_ALLOWLIST,
        bearer: async () => local.tokenFor("salvor"), refresh: async () => {} }), async () => {});
      const regular = await adapter.thread("t1");
      expect(regular!.messages.find((m) => m.id === "m6")?.labelIds).not.toContain("DRAFT");
      const merged = await adapter.thread((await adapter.threadOf("d-dr-m6"))!);
      expect(merged!.messages.map((m) => m.id).sort()).toEqual(omitDraftMessageId
        ? ["d-dr-m6", "m1", "m2", "m6"] : ["d-dr-m6", "m1", "m2"]);
      expect(local.bodyReads).toEqual([]);
      expect(local.snippetReads).toEqual([]);
    } finally { await local.close(); }
  }
});
