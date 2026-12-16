import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { GranolaVault } from "../src/granola/credentials.js";
import { connectNotion } from "../src/notion/connect.js";
import { NotionNeedsReconnectError, NotionVault } from "../src/notion/credentials.js";
import { NOTION_ALLOWLIST } from "../src/notion/mapping.js";
import { NotionBlockedError, NotionMcpSource } from "../src/notion/source.js";
import { UpstreamError, UpstreamMcp } from "../src/upstream/mcp.js";
import { FILE_URL, Q4, ROADMAP, startFakeNotion, TASK, TASKS, WIKI } from "./helpers/fake-notion.js";

let home: string;
let fake: Awaited<ReturnType<typeof startFakeNotion>>;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "warden-notion-")); process.env.WARDEN_HOME = home; });
afterEach(async () => { delete process.env.WARDEN_HOME; rmSync(home, { recursive: true, force: true }); await fake?.close(); });

async function connected(opts: Parameters<typeof startFakeNotion>[0] = {}) {
  fake = await startFakeNotion(opts);
  let clock = Date.now();
  const vault = new NotionVault(join(home, "notion"), () => clock);
  let authUrl = "";
  await connectNotion({ mcpUrl: fake.mcpUrl, vault, out: () => undefined, openUrl: async (url) => { authUrl = url; expect((await fake.approve(url)).status).toBe(200); } });
  const upstream = new UpstreamMcp({ url: fake.mcpUrl, allowlist: NOTION_ALLOWLIST, textResult: true, bearer: () => vault.fresh(), refresh: async () => vault.invalidate() });
  const source = new NotionMcpSource({ upstream, vault, cacheMs: 180_000, now: () => clock });
  return { vault, upstream, source, authUrl, tick: (ms: number) => { clock += ms; } };
}
const calls = (tool: string) => fake.mcpCalls.filter((c) => c.tool === tool);

describe("warden notion connect (OAuth)", () => {
  it("discovers, registers a public client, signs in with PKCE, stores encrypted tokens and pins the tools", async () => {
    const { vault, authUrl } = await connected();
    const url = new URL(authUrl);
    expect(url.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("resource")).toBe(fake.mcpUrl);
    expect(fake.registrations).toEqual([expect.objectContaining({ client_name: "Warden", token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"] })]);
    const stored = vault.load()!;
    expect(stored.tokens.access_token).toMatch(/^nat-/);
    expect(stored.workspace).toEqual({ id: "ws-1", name: "Example Co" });
    expect(stored.fingerprint?.tools).toHaveProperty("notion-fetch");
    expect(stored.review?.hidden).toEqual(["notion-get-self", "notion-spawn-agent"]);
    const file = readFileSync(join(home, "notion", "credentials.enc"), "utf8");
    for (const secret of [stored.tokens.access_token, stored.tokens.refresh_token, "Example Co"]) expect(file).not.toContain(secret);
  });

  it("works when the token response names no workspace", async () => {
    const { vault } = await connected({ workspace: null });
    expect(vault.load()!.workspace).toBeNull();
  });

  it("refreshes an expired token once, and asks for a new sign-in when the refresh token is refused", async () => {
    const { vault, source, tick } = await connected();
    const first = vault.load()!.tokens.refresh_token;
    tick(3_600_000);
    await source.search("Roadmap");
    expect(vault.load()!.tokens.refresh_token).not.toBe(first);
    // A 401 from the server forces one refresh, then the call goes on.
    fake.expireAccess();
    expect((await source.fetch(WIKI)).meta.title).toBe("Team wiki");
    fake.refreshTokens.clear();
    tick(3_600_000);
    await expect(vault.fresh()).rejects.toBeInstanceOf(NotionNeedsReconnectError);
  });

  it("refreshes once for two calls at the same time", async () => {
    const { vault, tick } = await connected();
    tick(3_600_000);
    const [a, b] = await Promise.all([vault.fresh(), vault.fresh()]);
    expect(a).toBe(b);
    expect(fake.refreshTokens.size).toBe(1);
  });

  it("ignores a callback with the wrong state", async () => {
    fake = await startFakeNotion();
    const vault = new NotionVault(join(home, "notion"));
    await expect(connectNotion({ mcpUrl: fake.mcpUrl, vault, out: () => undefined, timeoutMs: 300, openUrl: async (url) => {
      const redirect = new URL(new URL(url).searchParams.get("redirect_uri")!);
      redirect.searchParams.set("code", "forged");
      redirect.searchParams.set("state", "forged");
      expect((await fetch(redirect)).status).toBe(400);
    } })).rejects.toThrow(/No sign-in arrived/);
    expect(vault.load()).toBeNull();
  });

  it("binds the encrypted file to Notion: the Granola vault cannot read it", async () => {
    await connected();
    expect(() => new GranolaVault(join(home, "notion")).load()).toThrow();
    expect(() => new NotionVault(join(home, "notion")).load()).not.toThrow();
  });
});

describe("NotionMcpSource", () => {
  it("offers only the tools in the table that Notion offers", async () => {
    const { source } = await connected();
    const tools = [...source.tools()];
    expect(tools).toContain("notion_update_database"); // through notion-update-data-source
    expect(tools).not.toContain("notion_delete_page"); // Notion offers no delete tool here
    expect(tools).toHaveLength(12);
  });

  it("reads the parent chain from the fetch text, and the text itself", async () => {
    const { source } = await connected();
    const { meta, content } = await source.fetch(Q4);
    expect(meta).toEqual({ id: Q4, kind: "page", title: "Q4 plan", ancestors: [{ id: ROADMAP, kind: "page", title: "Roadmap" }, { id: WIKI, kind: "page", title: "Team wiki" }] });
    expect(content).toContain(FILE_URL);
    expect((await source.metadata(TASK)).ancestors?.map((a) => a.kind)).toEqual(["database", "page"]);
    expect(calls("notion-fetch").at(-1)?.args).toEqual({ id: `${TASK.slice(0, 8)}-${TASK.slice(8, 12)}-${TASK.slice(12, 16)}-${TASK.slice(16, 20)}-${TASK.slice(20)}` });
  });

  it("search keeps titles and types, and drops highlights, URLs and hits from other apps", async () => {
    const { source } = await connected();
    const hits = await source.search("a");
    expect(hits.length).toBeGreaterThan(0);
    expect(JSON.stringify(hits)).not.toMatch(/highlight|slack|Ship the fictional|notion\.so/);
    expect(hits.find((h) => h.id === TASKS)?.kind).toBe("database");
  });

  it("people keep name and email, never the avatar", async () => {
    const { source } = await connected();
    expect(await source.people(false, null)).toEqual([{ id: "u-1", name: "Ana Example", email: "ana@team.example", kind: "person" }]);
  });

  it("builds the upstream arguments from the one table", async () => {
    const { source } = await connected();
    await source.write({ tool: "notion_update_page", id: ROADMAP, command: "insert_content_after", properties: null, new_str: "More", selection: "Ship...widget." });
    expect(calls("notion-update-page")[0]!.args).toEqual({ data: { page_id: expect.stringMatching(/^0{8}-/), command: "insert_content_after", new_str: "More", selection_with_ellipsis: "Ship...widget." } });
    expect(await source.write({ tool: "notion_create_pages", parent: { kind: "page", id: WIKI }, pages: [{ title: "New", properties: null, content: "x" }] }))
      .toEqual([`${"0".repeat(28)}0063`]);
    await source.write({ tool: "notion_update_database", id: TASKS, title: "Todo", properties: null });
    expect(Object.keys(calls("notion-update-data-source")[0]!.args as object)).toEqual(["data_source_id", "title"]);
  });

  it("never calls account or agent tools", async () => {
    const { upstream } = await connected();
    await expect(upstream.call("notion-get-self", {})).rejects.toBeInstanceOf(UpstreamError);
    await expect(upstream.call("notion-spawn-agent", { task: "x" })).rejects.toBeInstanceOf(UpstreamError);
    expect(calls("notion-get-self")).toEqual([]);
    expect(calls("notion-spawn-agent")).toEqual([]);
  });

  it("a new upstream tool stays hidden; a changed allowed tool blocks every call", async () => {
    const { source, tick } = await connected();
    fake.state.extraTool = true;
    tick(3_700_000);
    expect((await source.search("Roadmap")).length).toBe(1);
    expect(source.tools().size).toBe(12);
    fake.state.schema = "v2";
    tick(3_700_000);
    await expect(source.search("Wiki")).rejects.toBeInstanceOf(NotionBlockedError);
    expect(source.blocked).toBe(true);
  });

  it("waits for Retry-After once on a 429", async () => {
    const { source } = await connected();
    fake.state.rateLeft = 1;
    fake.state.retryAfter = "0";
    expect((await source.fetch(WIKI)).meta.title).toBe("Team wiki");
    fake.state.rateLeft = 2;
    await expect(source.fetch(ROADMAP)).rejects.toMatchObject({ status: 429 });
  });
});

describe("warden notion check and disconnect", () => {
  let out: string[];
  let err: string[];
  const io = () => ({ out: (s: string) => out.push(s), err: (s: string) => err.push(s), openUrl: async (url: string) => { await fake.approve(url); } });

  it("connects, checks, accepts and disconnects", async () => {
    fake = await startFakeNotion();
    out = []; err = [];
    writeFileSync(join(home, "config.yaml"), `bind: ["127.0.0.1"]\nsubject: { name: "Alex" }\nnotion: { mcp_url: "${fake.mcpUrl}" }\n`, { mode: 0o600 });
    expect(await runCli(["notion", "connect"], io())).toBe(0);
    expect(out.join("\n")).toContain("Connected Notion (workspace Example Co)");
    expect(out.join("\n")).toContain("notion-get-self");

    out = [];
    expect(await runCli(["notion", "check"], io())).toBe(0);
    expect(out.join("\n")).toContain("match the pinned list");
    expect(out.join("\n")).toContain("Notion does not offer these, so they stay off: notion_delete_page");

    // A new upstream tool shows up as hidden and stays uncallable.
    fake.state.extraTool = true;
    out = [];
    expect(await runCli(["notion", "check"], io())).toBe(0);
    expect(new NotionVault(join(home, "notion")).load()!.review?.hidden).toContain("notion-query-data-sources");
    const vault = new NotionVault(join(home, "notion"));
    await expect(new UpstreamMcp({ url: fake.mcpUrl, allowlist: NOTION_ALLOWLIST, textResult: true, bearer: () => vault.fresh(), refresh: async () => vault.invalidate() })
      .call("notion-query-data-sources", { query: "x" })).rejects.toBeInstanceOf(UpstreamError);
    expect(calls("notion-query-data-sources")).toEqual([]);

    fake.state.schema = "v2";
    out = []; err = [];
    expect(await runCli(["notion", "check"], io())).toBe(1);
    expect(err.join("\n")).toContain("Changed since the pin: notion-search");
    expect(new NotionVault(join(home, "notion")).load()!.review?.changed).toEqual(["notion-search"]);
    expect(await runCli(["notion", "check", "--accept"], io())).toBe(0);
    expect(await runCli(["notion", "check"], io())).toBe(0);
    expect(new NotionVault(join(home, "notion")).load()!.review?.changed).toEqual([]);

    expect(await runCli(["notion", "disconnect"], io())).toBe(0);
    expect(existsSync(join(home, "notion", "credentials.enc"))).toBe(false);
  });
});
