import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import type { CallContext } from "../src/core.js";
import { NO_EXACT_RULE } from "../src/application/connector.js";
import { refusedBeforeWrite } from "../src/notion/source.js";
import { isDestructive, type NotionCall, type UpdateCommand } from "../src/notion/types.js";
import type { ApprovalPrompt } from "../src/types.js";
import { NotSentError, UpstreamError, UpstreamMcp } from "../src/upstream/mcp.js";
import { FakeApprover, StubResolver, tempDb, testConfig } from "./helpers.js";
import { MemoryNotionSource, ROADMAP, TASKS } from "./helpers/fake-notion.js";

const update = (command: UpdateCommand, new_str: string | null = "New", properties: Record<string, unknown> | null = null): NotionCall =>
  ({ tool: "notion_update_page", id: ROADMAP, command, properties, new_str, selection: null });
const columns = (properties: Record<string, unknown> | null, title: string | null = null): NotionCall => ({ tool: "notion_update_database", id: TASKS, title, properties });

const DESTRUCTIVE: Array<[string, NotionCall]> = [
  ["a replacement of all the text", update("replace_content")],
  ["a replacement of all the text with nothing", update("replace_content", "")],
  ["a replacement of a part", update("replace_content_range", "")],
  ["a column that goes", columns({ Status: null })],
  ["a column with another type", columns({ Status: { type: "number", number: {} } })],
  ["a new name together with a type", columns({ Status: { name: "State", type: "number" } })],
  ["a new name beside a column that goes", columns({ Status: { name: "State" }, Owner: null }, "Todo")],
];
const ORDINARY: Array<[string, NotionCall]> = [
  ["an addition of text", update("insert_content_after")],
  ["a change of the properties of a page", update("update_properties", null, { Status: "Done" })],
  ["a new title of a database", columns(null, "Todo")],
  ["a new name for a column", columns({ Status: { name: "State" } })],
];

function setup(answer: "allow_once" | "deny") {
  const source = new MemoryNotionSource();
  const app = buildApp(testConfig(), tempDb(), new StubResolver(), undefined, { notionSource: source });
  for (const resource of [`notion:page:${ROADMAP}`, `notion:database:${TASKS}`]) app.rules.setOwnerRule("bot", resource, "allow", "update");
  const approver = new FakeApprover("elicitation", (p: ApprovalPrompt) => ({ kind: "answered", answers: Object.fromEntries(p.items.map((i) => [i.uri, answer])) }));
  const { agent } = app.agents.add("bot", { approvalMode: "client" });
  const ctx: CallContext = { agent, approver, isAuthorized: () => true } as never;
  return { app, source, approver, run: (call: NotionCall, by = ctx) => app.notion.run(by, { purpose: "Edit the plan" }, call), ctx };
}

describe("a change of Notion that can remove content always asks the owner", () => {
  it.each(DESTRUCTIVE)("%s: an exact allow rule does not skip the question", async (_name, call) => {
    expect(isDestructive(call)).toBe(true);
    const denied = setup("deny");
    expect((await denied.run(call)).write).toBeNull();
    expect([denied.approver.prompts.length, denied.source.writes.length]).toEqual([1, 0]);
    const allowed = setup("allow_once");
    expect((await allowed.run(call)).write?.done).toBe(true);
    expect([allowed.approver.prompts.length, allowed.source.writes.length]).toEqual([1, 1]);
  });
  it.each(ORDINARY)("%s: an exact allow rule still skips the question", async (_name, call) => {
    expect(isDestructive(call)).toBe(false);
    const { source, approver, run } = setup("deny");
    expect((await run(call)).write?.done).toBe(true);
    expect([approver.prompts.length, source.writes.length]).toEqual([0, 1]);
  });
  it("the agent cannot approve it from its chat, and the owner gets no Always allow for it", async () => {
    const { app, source, run } = setup("deny");
    const { agent } = app.agents.add("chatty", { approvalMode: "client", chatApproval: true });
    const chat = { agent, approver: new FakeApprover("chat"), isAuthorized: () => true } as never;
    const id = (await run(update("replace_content", ""), chat)).pending!.request_id;
    expect((await app.notion.resume(chat, id, "allow_once")).message).toContain("needs the owner's own answer");
    expect(source.writes).toEqual([]);
    expect((app.owner.show(id) as unknown as Record<PropertyKey, unknown>)[NO_EXACT_RULE]).toBe(true);
  });
});

describe("a request that the transport did not send", () => {
  it("is a refusal before the write, and there is no second try", async () => {
    let calls = 0;
    const upstream = new UpstreamMcp({ url: "https://mcp.example.test/mcp", allowlist: [], bearer: async () => "at-fictional", refresh: async () => undefined,
      fetchImpl: async () => { calls++; throw new NotSentError("Writes are off."); } });
    const error = await upstream.listTools().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotSentError);
    expect(calls).toBe(1);
    expect(refusedBeforeWrite(error)).toBe(true);
    expect(refusedBeforeWrite(new UpstreamError("timeout"))).toBe(false);
  });
  it("gives the approval back, so the owner is not told that the result is unknown", async () => {
    const { app, source, run } = setup("allow_once");
    source.failWriteWith = new NotSentError("Writes are off.");
    await run(update("replace_content"));
    expect(app.db.prepare("SELECT state FROM write_executions").pluck().all()).toEqual(["failed_before_send"]);
  });
});
