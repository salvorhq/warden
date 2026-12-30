/** HAR-136 review round 1, M3 and M4: threads over the search limit of Google, and drafts that change during a read. */
import { describe, expect, it } from "vitest";
import { GmailMcpAdapter } from "../src/messages/email/gmail-mcp.js";
import { SourceUnavailableError } from "../src/messages/types.js";
import { UpstreamToolNotFoundError, type UpstreamMcp } from "../src/upstream/mcp.js";

type Args = Record<string, unknown>;
function adapter(answer: (tool: string, args: Args) => unknown) {
  const calls: Array<{ tool: string; args: Args }> = [];
  const call = async (tool: string, args: Args) => { calls.push({ tool, args }); return answer(tool, args) ?? {}; };
  return { calls, full: () => calls.filter((c) => c.tool === "get_thread"), gmail: new GmailMcpAdapter({ call } as unknown as UpstreamMcp, async () => {}) };
}
const message = (n: number, more: Args = {}) => ({ id: `m${n}`, threadId: "t1", sender: "a@example.org", toRecipients: ["b@example.org"], date: `2026-12-${String(n).padStart(2, "0")}T10:00:00Z`, ...more });
const messages = (count: number) => Array.from({ length: count }, (_, i) => message(i + 1));

describe("search: a thread with more messages than search_threads gives", () => {
  const ids = async (s: ReturnType<typeof adapter>) => (await s.gmail.search("plan", { pageSize: 20 })).threads.map((t) => t.messages.map((m) => m.id));

  it("reads the complete thread, with metadata only and without its drafts", async () => {
    const s = adapter((tool) => tool === "search_threads" ? { threads: [{ id: "t1", messages: messages(5), messageCount: 7 }, { id: "t2", messages: [message(9)], messageCount: 1 }] }
      : tool === "get_thread" ? { id: "t1", messages: [...messages(7), message(8, { labelIds: ["DRAFT"] })] } : undefined);
    expect(await ids(s)).toEqual([["m1", "m2", "m3", "m4", "m5", "m6", "m7"], ["m9"]]);
    expect(s.full()).toEqual([{ tool: "get_thread", args: { threadId: "t1", messageFormat: "METADATA_ONLY" } }]);
  });

  it("without a count, a list at the limit is read again and a shorter one is not", async () => {
    for (const [given, reads] of [[5, 1], [4, 0]] as const) {
      const s = adapter((tool) => tool === "search_threads" ? { threads: [{ id: "t1", messages: messages(given) }] } : tool === "get_thread" ? { id: "t1", messages: messages(6) } : undefined);
      expect([(await ids(s))[0]!.length, s.full().length]).toEqual([reads ? 6 : 4, reads]);
    }
  });

  it("makes at most one read for each thread of the page, leaves out a deleted thread, and fails on another thread or a failed read", async () => {
    const cut = (count: number) => ({ threads: Array.from({ length: count }, (_, i) => ({ id: `t${i}`, messages: messages(5), messageCount: 6 })) });
    const many = adapter((tool, args) => {
      if (tool === "search_threads") return cut(10);
      if (tool !== "get_thread") return undefined;
      if (args.threadId === "t3") throw new UpstreamToolNotFoundError("get_thread");
      return { id: args.threadId, messages: messages(6) };
    });
    expect([(await ids(many)).length, many.full().length]).toEqual([9, 10]);
    const other = adapter((tool) => tool === "search_threads" ? cut(1) : { id: "tx", messages: [] });
    await expect(ids(other)).rejects.toThrow("another thread");
    const down = adapter((tool) => { if (tool === "search_threads") return cut(1); throw new Error("down"); });
    await expect(ids(down)).rejects.toBeInstanceOf(SourceUnavailableError);
  });
});

describe("a draft: the content must be of the revision that the metadata described", () => {
  const draft = { id: "dr1", messageId: "m7", threadId: "t7", toRecipients: ["b@example.org"], date: "2026-12-14T10:00:00Z" };
  /** `listed` is the draft at the time of the search, `now` is the draft at the time of the content read. */
  const read = async (listed: Args, now: Args) => {
    const s = adapter((tool, args) => tool === "list_drafts" ? { drafts: [listed] } : tool === "get_draft" ? args.messageFormat === "METADATA_ONLY" ? listed : { ...now, plaintextBody: "text" } : undefined);
    const meta = (await s.gmail.search("plan", { pageSize: 20 })).threads[0]!.messages[0]!;
    expect(meta.id).toBe("d-dr1");
    return s.gmail.body(meta.id, meta.draft);
  };
  const { messageId: _id, ...noId } = draft;

  it("delivers the same revision, also when Google gives no message ID", async () => {
    expect((await read(draft, draft))!.text).toBe("text");
    expect((await read(noId, noId))!.text).toBe("text");
    expect((await read(noId, draft))!.text).toBe("text");
  });

  it.each([
    ["another message ID", draft, { ...draft, messageId: "m8" }],
    ["no message ID, and another recipient", noId, { ...noId, toRecipients: ["c@example.org"] }],
    ["no message ID, and another date", noId, { ...noId, date: "2026-12-14T10:05:00Z" }],
    ["no message ID and no date", { ...noId, date: undefined }, { ...noId, date: undefined }],
  ])("refuses %s", async (_name, listed, now) => {
    await expect(read(listed, now)).rejects.toThrow("draft changed");
  });

  describe("list_drafts omits the sender and the message ID, get_draft gives both", () => {
    const whole = { ...draft, sender: "a@example.org" };
    const search = async (answer: (args: Args) => unknown, listed: Args[] = [noId]) => {
      const s = adapter((tool, args) => tool === "list_drafts" ? { drafts: listed } : tool === "get_draft" ? answer(args) : undefined);
      const { threads } = await s.gmail.search("plan", { pageSize: 20 });
      return { ...s, metas: threads.flatMap((t) => t.messages), reads: () => s.calls.filter((c) => c.tool === "get_draft").map((c) => c.args) };
    };
    const content = async (before: Args, now: Args) => {
      const s = await search((args) => args.messageFormat === "METADATA_ONLY" ? before : { ...now, plaintextBody: "text" });
      return s.gmail.body(s.metas[0]!.id, s.metas[0]!.draft);
    };
    const { messageId: _whole, ...wholeNoId } = whole;

    it("gives the policy check the metadata of get_draft and accepts the unchanged draft", async () => {
      const s = await search(() => whole);
      expect(s.metas).toMatchObject([{ id: "d-dr1", threadId: "t7", from: { address: "a@example.org" }, labelIds: ["DRAFT"], draft: { messageId: "m7" } }]);
      expect(s.reads()).toEqual([{ draftId: "dr1", messageFormat: "METADATA_ONLY" }]);
      expect((await content(whole, whole))!.text).toBe("text");
      expect((await content(wholeNoId, wholeNoId))!.text).toBe("text");
    });

    it.each([
      ["another message ID", whole, { ...whole, messageId: "m8" }],
      ["another sender", wholeNoId, { ...wholeNoId, sender: "c@example.org" }],
      ["another recipient", wholeNoId, { ...wholeNoId, toRecipients: ["c@example.org"] }],
      ["another date", wholeNoId, { ...wholeNoId, date: "2026-12-14T10:05:00Z" }],
    ])("refuses an edited draft: %s", async (_name, before, now) => {
      await expect(content(before, now)).rejects.toThrow("draft changed");
    });

    it("reads each incomplete draft one time and a complete draft not at all", async () => {
      const listed = [whole, ...Array.from({ length: 10 }, (_, i) => ({ ...noId, id: `x${i}` })), { ...draft, id: "y" }];
      const s = await search((args) => ({ ...whole, id: args.draftId }), listed);
      expect(s.metas.map((m) => m.id)).toEqual(listed.map((d) => `d-${d.id}`));
      expect(s.reads().map((a) => a.draftId)).toEqual(listed.slice(1).map((d) => d.id));
    });

    it("leaves out a deleted draft, and fails on another draft or a failed read", async () => {
      expect((await search(() => { throw new UpstreamToolNotFoundError("get_draft"); })).metas).toEqual([]);
      await expect(search(() => ({ ...whole, id: "dr2" }))).rejects.toThrow("another draft");
      await expect(search(() => { throw new Error("down"); })).rejects.toBeInstanceOf(SourceUnavailableError);
    });
  });

  it("thread() gives the revision too", async () => {
    const s = adapter((tool) => tool === "get_draft" ? draft : { id: "t7", messages: [] });
    expect((await s.gmail.thread("d-dr1"))!.messages[0]!.draft).toMatchObject({ messageId: "m7" });
  });
});
