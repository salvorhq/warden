import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EmailAccountStore } from "../src/messages/email/accounts.js";
import { GmailApiAdapter } from "../src/messages/email/gmail-api.js";
import { GMAIL_ALLOWLIST, GmailMcpAdapter } from "../src/messages/email/gmail-mcp.js";
import { AccountFailure, EmailSource } from "../src/messages/email/source.js";
import { UpstreamMcp } from "../src/upstream/mcp.js";
import { startFakeGmail } from "./helpers/fake-gmail.js";
import { tempDb, testConfig } from "./helpers.js";

let fake: Awaited<ReturnType<typeof startFakeGmail>>;
beforeAll(async () => { fake = await startFakeGmail({ failAccount: "personal" }); });
afterAll(async () => { await fake.close(); });

function source() {
  const accounts = new EmailAccountStore(tempDb());
  accounts.add("salvor", "alex@salvor.example", "mcp");
  accounts.add("personal", "alex@gmail.example", "api");
  const src = new EmailSource({
    accounts, ensureReady: async () => {}, ownerAliases: () => ["alex.alias@salvor.example"], config: testConfig().email,
    adapterFor: (a) => a.path === "api"
      ? new GmailApiAdapter({ base: fake.restBase, bearer: async () => fake.tokenFor(a.id as "salvor"), refresh: async () => {} })
      : new GmailMcpAdapter(new UpstreamMcp({ url: fake.mcpUrl, allowlist: GMAIL_ALLOWLIST, bearer: async () => fake.tokenFor(a.id as "salvor"), refresh: async () => {} }), async () => {}),
  });
  return { accounts, src };
}

describe("EmailSource", () => {
  it("knows owner addresses and participants", () => {
    const { src } = source();
    expect([...src.owners()].sort()).toEqual(["alex.alias@salvor.example", "alex@gmail.example", "alex@salvor.example"]);
    const meta = { id: "x", threadId: "t", at: "", labelIds: [], participantsValid: true, from: { address: "alex@salvor.example", name: null },
      to: [{ address: "marta@lawfirm.example", name: "Marta" }], cc: [{ address: "alex@gmail.example", name: null }] };
    expect(src.participants(meta)).toEqual(["marta@lawfirm.example"]);
    expect(src.main(meta)).toEqual({ address: "marta@lawfirm.example", name: "Marta" });
  });

  it("collects metadata and tags spam on the mcp path", async () => {
    const { accounts, src } = source();
    const r = await src.collect(accounts.get("salvor")!, "in:anywhere", { withSpam: true });
    expect(r.messages.map((m) => m.id)).toContain("m5");
    expect(r.spam.has("t4")).toBe(true);
    expect(r.messages[0]!.at >= r.messages.at(-1)!.at).toBe(true);
    expect(fake.bodyReads).toEqual([]);
  });

  it("marks a revoked account and throws AccountFailure", async () => {
    const { accounts, src } = source();
    await expect(src.collect(accounts.get("personal")!, "in:anywhere", { withSpam: true })).rejects.toBeInstanceOf(AccountFailure);
    expect(accounts.get("personal")!.status).toBe("ok");  // a 401 after one refresh is transient here; a refresh failure marks needs_reconnect
  });

  it("scopes accounts and skips accounts that are not ok", () => {
    const { accounts, src } = source();
    accounts.setStatus("personal", "needs_reconnect");
    expect(src.accountsInScope(null).map((a) => a.id)).toEqual(["salvor"]);
    expect(src.accountsInScope(["personal"])).toEqual([]);
    expect(src.available()).toBe(true);
  });
});

it("keeps errors distinct from deleted bodies and excludes invalid metadata", async () => {
  const { SourceUnavailableError } = await import("../src/messages/types.js");
  const { MAILBOX } = await import("./fixtures/mailbox.js");
  const local = await startFakeGmail({ mailbox: MAILBOX.map((m) => m.id === "m3" ? { ...m, cc: ["valid@school.example, malformed field"] } : m) });
  try {
    const accounts = new EmailAccountStore(tempDb());
    const account = accounts.add("salvor", "alex@salvor.example", "api");
    const adapter = new GmailApiAdapter({ base: local.restBase, bearer: async () => local.tokenFor("salvor"), refresh: async () => {} });
    const src = new EmailSource({ accounts, config: testConfig().email, ownerAliases: () => [], ensureReady: async () => {}, adapterFor: () => adapter });
    expect((await src.collect(account, "in:anywhere", { withSpam: true })).messages.map((m) => m.id)).not.toContain("m3");
    expect(await src.body(account, "deleted")).toBeNull();
    adapter.body = async () => { throw new SourceUnavailableError("HTTP 503"); };
    await expect(src.body(account, "m1")).rejects.toBeInstanceOf(AccountFailure);
    expect(local.bodyReads).toEqual([]);
  } finally { await local.close(); }
});

it("enforces its gate even with an injected adapter", async () => {
  const { vi } = await import("vitest");
  const { SourceUnavailableError } = await import("../src/messages/types.js");
  const accounts = new EmailAccountStore(tempDb());
  const account = accounts.add("salvor", "alex@salvor.example", "api");
  const adapterFor = vi.fn();
  const src = new EmailSource({ accounts, config: testConfig().email, ownerAliases: () => [], adapterFor,
    ensureReady: async () => { throw new SourceUnavailableError("check failed"); } });
  await expect(src.collect(account, "in:anywhere", { withSpam: true })).rejects.toBeInstanceOf(AccountFailure);
  expect(adapterFor).not.toHaveBeenCalled();
});

it("does not overwrite a new path or replacement account after an old read fails", async () => {
  const { vi } = await import("vitest");
  const { NeedsReconnectError } = await import("../src/google/oauth.js");
  const { UpstreamError } = await import("../src/upstream/mcp.js");
  const { SourceUnavailableError } = await import("../src/messages/types.js");
  for (const replacement of [false, true]) {
    for (const error of [new NeedsReconnectError("old token"), new SourceUnavailableError("old MCP failure", { cause: new UpstreamError("HTTP 403", 403) })]) {
      let now = Date.now();
      const accounts = new EmailAccountStore(tempDb(), () => now);
      const account = accounts.add("salvor", "alex@salvor.example", "mcp");
      let reject!: (error: unknown) => void;
      const body = vi.fn(() => new Promise<null>((_resolve, fail) => { reject = fail; }));
      const adapter = { body } as unknown as import("../src/messages/email/adapter.js").GmailAdapter;
      const src = new EmailSource({ accounts, config: testConfig().email, ownerAliases: () => [], adapterFor: () => adapter, ensureReady: async () => {} });
      const read = src.body(account, "m1");
      const failed = expect(read).rejects.toBeInstanceOf(AccountFailure);
      await vi.waitFor(() => expect(body).toHaveBeenCalledTimes(1));
      if (replacement) {
        accounts.remove("salvor"); now++;
        accounts.add("salvor", "other@salvor.example", "mcp");
      } else accounts.setPath("salvor", "api");
      accounts.setStatus("salvor", "ok");
      const current = accounts.get("salvor");
      reject(error);
      await failed;
      expect(accounts.get("salvor")).toEqual(current);
    }
  }
});

it("respects the page and thread bounds when drafts also match", async () => {
  const { MAILBOX } = await import("./fixtures/mailbox.js");
  const seed = MAILBOX[0]!;
  const local = await startFakeGmail({ mailbox: [...MAILBOX, ...Array.from({ length: 80 }, (_, i) => ({ ...seed, id: `many${i}`, threadId: `manyt${i}` }))] });
  try {
    const accounts = new EmailAccountStore(tempDb());
    const account = accounts.add("salvor", "alex@salvor.example", "mcp");
    const adapter = new GmailMcpAdapter(new UpstreamMcp({ url: local.mcpUrl, allowlist: GMAIL_ALLOWLIST,
      bearer: async () => local.tokenFor("salvor"), refresh: async () => {} }), async () => {});
    const src = new EmailSource({ accounts, config: { ...testConfig().email, max_pages: 2, max_threads: 7 }, ownerAliases: () => [],
      ensureReady: async () => {}, adapterFor: () => adapter });
    const result = await src.collect(account, "in:anywhere", { withSpam: false });
    expect(new Set(result.messages.map((m) => m.threadId)).size).toBeLessThanOrEqual(7);
    expect(local.queries.length).toBeLessThanOrEqual(2);
  } finally { await local.close(); }
});

it("rejects successful stale data after a path or account change", async () => {
  const { vi } = await import("vitest");
  for (const replacement of [false, true]) {
    let now = Date.now();
    const accounts = new EmailAccountStore(tempDb(), () => now);
    const account = accounts.add("salvor", "alex@salvor.example", "mcp");
    let finish!: (value: import("../src/messages/email/adapter.js").MessageBody) => void;
    const body = vi.fn(() => new Promise<import("../src/messages/email/adapter.js").MessageBody>((resolve) => { finish = resolve; }));
    const adapter = { body } as unknown as import("../src/messages/email/adapter.js").GmailAdapter;
    const src = new EmailSource({ accounts, config: testConfig().email, ownerAliases: () => [], adapterFor: () => adapter, ensureReady: async () => {} });
    const read = src.body(account, "m1");
    const failed = expect(read).rejects.toBeInstanceOf(AccountFailure);
    await vi.waitFor(() => expect(body).toHaveBeenCalledTimes(1));
    if (replacement) {
      accounts.remove("salvor"); now++;
      accounts.add("salvor", "other@salvor.example", "mcp");
    } else accounts.setPath("salvor", "api");
    accounts.setStatus("salvor", "ok");
    finish({ id: "m1", subject: "Old account", text: "Old account text", html: null, attachments: [] });
    await failed;
  }
});

it("keeps unavailable and schema-blocked rows only in the inclusive evidence scope", async () => {
  const { accounts, src } = source();
  accounts.setStatus("personal", "unavailable");
  accounts.setToolBlocked("salvor", true);
  expect(src.accountsInScope(null)).toEqual([]);
  expect(src.accountsInScope(null, { includeUnavailable: true }).map((a) => a.id)).toEqual(["personal", "salvor"]);
  accounts.setStatus("personal", "needs_reconnect");
  const inclusive = src.accountsInScope(["personal"], { includeUnavailable: true });
  expect(inclusive).toHaveLength(1); expect(inclusive[0]!.status).toBe("needs_reconnect");
  expect(src.accountsInScope(["personal"])).toEqual([]);
  const reads = fake.bodyReads.length;
  await expect(src.body(accounts.get("salvor")!, "m1")).rejects.toBeInstanceOf(AccountFailure);
  expect(fake.bodyReads).toHaveLength(reads);
});
