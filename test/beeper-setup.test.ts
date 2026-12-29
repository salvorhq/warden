import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accountNames } from "../src/beeper/account-names.js";
import { BeeperClient, loopbackOrigin, supportsDrafts } from "../src/beeper/api.js";
import { BeeperVault, type BeeperConnection } from "../src/beeper/credentials.js";
import { beeperAccounts, connectBeeper } from "../src/beeper/manage.js";
import { openSends } from "../src/beeper/records.js";
import { ALL_BEEPER, beeperAccountUri } from "../src/beeper/uri.js";
import { initHome, runCli } from "../src/cli.js";
import type { InStream } from "../src/cli/prompts.js";
import { startHttp } from "../src/http.js";
import { localBeeper } from "../src/runtime/beeper.js";
import { silentLogger } from "../src/ports/logger.js";
import { createTenantContext } from "../src/hosted-entry.js";
import { FakeBeeper, KIM, onCleanup, P, SAM, setup, tempDir, TOKEN } from "./helpers/fake-beeper.js";
import { testConfig } from "./helpers.js";
import { hostedApp, hostedPorts } from "./helpers/hosted-app.js";

const BEEPER_TOOLS = ["beeper_create_draft", "beeper_list_chats", "beeper_read_messages", "beeper_search_messages", "beeper_send_draft", "beeper_send_message"];
const TEXT = "A text that nobody else may see";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("the address", () => {
  it("takes only a loopback address", () => {
    expect(loopbackOrigin("http://127.0.0.1:23373")).toBe("http://127.0.0.1:23373");
    expect(loopbackOrigin("http://localhost:4000/")).toBe("http://127.0.0.1:4000");
    expect(loopbackOrigin("http://[::1]:4000")).toBe("http://[::1]:4000");
    expect(loopbackOrigin("http://[::1]")).toBe("http://[::1]:23373");
    expect(loopbackOrigin("http://localhost")).toBe("http://127.0.0.1:23373");
    // An explicit port 80 stays, also when the result is read again.
    for (const [given, origin] of [["http://127.0.0.1:80", "http://127.0.0.1:80"], ["http://localhost:80/", "http://127.0.0.1:80"], ["http://[::1]:80", "http://[::1]:80"], ["http://127.0.0.1:0080", "http://127.0.0.1:80"], ["http://127.0.0.1", "http://127.0.0.1:23373"]]) {
      expect(loopbackOrigin(given!)).toBe(origin);
      expect(loopbackOrigin(origin!)).toBe(origin);
    }
    for (const bad of ["", "127.0.0.1:23373", "https://127.0.0.1:23373", "http://0.0.0.0:23373", "http://127.0.0.2:1", "http://127.1:1", "http://2130706433:1", "http://192.168.1.4:23373", "http://100.64.0.1:1",
      "http://beeper.example", "http://127.0.0.1.example:1", "http://localhost.example", "http://127.0.0.1@evil.example", "http://user:pass@127.0.0.1:1", "http://127.0.0.1:1/path", "http://127.0.0.1:1?x=1",
      "http://127.0.0.1:1#x", "http://[::]:1", "http://[::ffff:127.0.0.1]:1", "http://127.0.0.1:0", "http://127.0.0.1:99999", "file:///tmp/x"]) expect(() => loopbackOrigin(bad), bad).toThrow("only on this Mac");
  });

  it("refuses another host before a call, also from a stored file", async () => {
    const s = await setup({ connect: false });
    await expect(s.app.beeper!.admin.connect({ url: "http://beeper.example:23373", token: TOKEN })).rejects.toThrow("only on this Mac");
    expect(() => new BeeperClient("http://10.0.0.1:23373", TOKEN, fetch)).toThrow("only on this Mac");
    expect(s.app.beeper!.status().state).toBe("not_connected");
    const vault = new BeeperVault(tempDir());
    expect(() => vault.save({ ...connection, url: "http://10.0.0.1:23373" })).toThrow();
  });

  it("keeps an explicit port 80 in each call and in the stored connection", async () => {
    const hosts: string[] = [];
    const answer = (async (input: string | URL) => {
      hosts.push(/^http:\/\/[^/]+/.exec(String(input))![0]);
      return new Response(String(input).endsWith("/v1/info") ? "{}" : "[]");
    }) as typeof fetch;
    const dir = tempDir();
    const vault = new BeeperVault(dir);
    await connectBeeper(vault, { url: "http://127.0.0.1:80", token: TOKEN }, answer, new Date());
    await beeperAccounts(new BeeperVault(dir), answer);
    expect(new Set(hosts)).toEqual(new Set(["http://127.0.0.1:80"]));
    expect(hosts).toHaveLength(3);
    expect(new BeeperVault(dir).load()!.url).toBe("http://127.0.0.1:80");
  });

  it("does not follow a redirect with the token", async () => {
    let hits = 0;
    const other = createServer((_req, res) => { hits++; res.end("{}"); });
    const first = createServer((_req, res) => { res.writeHead(302, { location: `http://127.0.0.1:${(other.address() as AddressInfo).port}/v1/info` }).end(); });
    for (const server of [other, first]) { await new Promise<void>((done) => server.listen(0, "127.0.0.1", done)); onCleanup(() => { server.closeAllConnections(); server.close(); }); }
    const client = new BeeperClient(`http://127.0.0.1:${(first.address() as AddressInfo).port}`, TOKEN, fetch);
    await expect(client.info()).rejects.toMatchObject({ kind: "offline", unsent: false });
    expect(hits).toBe(0);
  });
});

const connection: BeeperConnection = { connection: "c1", url: "http://127.0.0.1:23373", token: TOKEN, accounts: [], app: "Beeper Desktop", version: null, connected_at: "2026-10-15T12:00:00.000Z" };

describe("the API client", () => {
  it("encodes an ID in the path, and repeats a list key", async () => {
    const beeper = await new FakeBeeper().start();
    onCleanup(() => beeper.stop());
    const client = new BeeperClient(beeper.url, TOKEN, fetch);
    await client.chat("!x/../../info?:local").catch(() => undefined);
    await client.chats({ accounts: ["telegram", "signal"], limit: 5 });
    expect(beeper.calls[0]!.path).toBe("/v1/chats/!x/../../info?:local");
    expect(beeper.calls[1]!.query.getAll("accountIDs")).toEqual(["telegram", "signal"]);
  });

  it("knows the first version with drafts, and lets an unknown version pass", () => {
    expect(["4.2.807", "4.1.999", "3.9.9"].map(supportsDrafts)).toEqual([false, false, false]);
    expect(["4.2.808", "4.3.0", "5.0.0", "server-build", null].map(supportsDrafts)).toEqual([true, true, true, true, true]);
  });
});

describe("the token", () => {
  it("is encrypted, in files that only the owner can read", async () => {
    const s = await setup();
    const files = readdirSync(s.home);
    expect(files.sort()).toEqual(["credentials.enc", "key"]);
    for (const file of files) {
      expect(statSync(join(s.home, file)).mode & 0o777, file).toBe(0o600);
      expect(readFileSync(join(s.home, file), "utf8")).not.toContain(TOKEN);
    }
    expect(new BeeperVault(s.home).load()!.token).toBe(TOKEN);
  });

  it("does not show in a status, an error or the audit log", async () => {
    const s = await setup();
    // Each error answer of the fake server repeats the token.
    s.beeper.sendFault = 500;
    const { response } = await s.approved(s.flow.sendMessage(s.ctx(), { chat: SAM, text: "Hi", ...P }));
    const wrong = await setup({ connect: false });
    const failed = await wrong.app.beeper!.admin.connect({ url: wrong.beeper.url, token: `${TOKEN}-wrong` }).catch((e: Error) => e);
    expect(failed).toBeInstanceOf(Error);
    expect(String((failed as Error).stack)).toContain("Beeper refused the token");
    writeFileSync(join(s.home, "credentials.enc"), TOKEN);
    const unreadable = await s.app.beeper!.admin.accounts().catch((e: Error) => e);
    for (const text of [JSON.stringify(response), JSON.stringify(s.app.beeper!.status()), String((failed as Error).stack), String((unreadable as Error).stack), s.stored(), wrong.stored()]) expect(text).not.toContain(TOKEN);
    expect(s.app.beeper!.status().state).toBe("unreadable");
  });

  it("saves nothing when Beeper refuses it or does not answer", async () => {
    const s = await setup({ connect: false });
    await expect(s.app.beeper!.admin.connect({ url: s.beeper.url, token: "wrong-token-123" })).rejects.toThrow("refused the token");
    await expect(s.app.beeper!.admin.connect({ url: s.beeper.url, token: "two words here" })).rejects.toThrow("not a Beeper token");
    await s.beeper.stop();
    await expect(s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN })).rejects.toThrow("does not answer");
    expect(readdirSync(s.home)).toEqual([]);
  });
});

describe("the accounts", () => {
  it("starts with none, for Beeper Desktop and for Beeper Server", async () => {
    for (const [app, version] of [["Beeper Desktop", "4.2.900"], ["Beeper Server", null]] as const) {
      const s = await setup({ connect: false });
      s.beeper.appName = app;
      s.beeper.version = version;
      const accounts = await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
      expect(accounts.map((a) => [a.id, a.selected])).toEqual([["telegram", false], ["signal", false], ["slack", false]]);
      expect(s.app.beeper!.status()).toMatchObject({ state: "ok", accounts: [], app, version, drafts: true });
    }
  });

  it("refuses an account that Beeper does not have, and can take all away while Beeper is off", async () => {
    const s = await setup();
    await expect(s.app.beeper!.admin.select(["telegram", "whatsapp"])).rejects.toThrow("Nothing changed");
    expect(s.app.beeper!.status().accounts.map((a) => a.id)).toEqual(["telegram", "signal"]);
    await s.beeper.stop();
    expect(await s.app.beeper!.admin.select([])).toBe(0);
    expect((await s.flow.listChats(s.ctx(), P)).status).toBe("not_available");
  });
});

describe("two connections", () => {
  it("does not use a choice for an earlier connection", async () => {
    const s = await setup({ select: null });
    const [old] = await s.app.beeper!.admin.accounts();
    await s.app.beeper!.admin.disconnect();
    await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    for (const ids of [["telegram"], []]) await expect(s.app.beeper!.admin.select(ids, old!.connection)).rejects.toThrow("connection changed");
    expect(s.app.beeper!.status().accounts).toEqual([]);
    const [now] = await s.app.beeper!.admin.accounts();
    expect(await s.app.beeper!.admin.select(["telegram"], now!.connection)).toBe(1);
  });

  it("does not use a choice from a list with another person, and needs a person for each account", async () => {
    const s = await setup({ select: null });
    const [old] = await s.app.beeper!.admin.accounts();
    s.beeper.accounts[0]!.user = { id: "@other", fullName: "Alex Example" };
    await expect(s.app.beeper!.admin.select(["telegram"], old!.connection)).rejects.toThrow("accounts in Beeper changed");
    delete s.beeper.accounts[0]!.user;
    await expect(s.app.beeper!.admin.select(["telegram"])).rejects.toThrow("does not say who uses");
    expect(s.app.beeper!.status().accounts).toEqual([]);
    await s.app.beeper!.admin.select(["signal"]);
    expect(JSON.stringify([s.app.beeper!.status(), await s.app.beeper!.admin.accounts()])).not.toContain("@me");
  });

  it("shows the ID of accounts with the same name", () => {
    const accounts = [{ id: "matrix", network: "Matrix", user: "Alex" }, { id: "matrix2", network: "Matrix", user: "Alex" }, { id: "signal", network: "Signal", user: null }];
    expect([...accountNames(accounts).values()]).toEqual(["Matrix (Alex, matrix)", "Matrix (Alex, matrix2)", "Signal"]);
  });
});

describe("disconnect", () => {
  it("deletes each Allow rule from every source, and keeps Deny and Ask rules", async () => {
    const s = await setup();
    s.rule(SAM, "allow");
    s.rule(SAM, "allow", "create");
    s.rule(ALL_BEEPER, "allow", "read");
    s.rule(KIM, "ask");
    s.rule(beeperAccountUri("slack"), "deny");
    // The approval card writes the source "grant". The iOS app, the web app and the API write "owner".
    s.app.db.prepare("INSERT INTO rules (agent, resource, operation, decision, source, created_at) VALUES ('*', ?, '*', 'allow', 'grant', ?)").run(KIM, "2026-10-15T12:00:00Z");
    s.app.rules.setOwnerRule("claude-code", "whatsapp://chat/1", "allow");
    expect(await s.app.beeper!.admin.disconnect()).toEqual({ rules: 4 });
    expect(s.app.rules.list().map((r) => [r.resource, r.decision]).sort()).toEqual([[beeperAccountUri("slack"), "deny"], [KIM, "ask"], ["whatsapp://chat/1", "allow"]].sort());
    expect(s.audits().filter((e) => e.status === "rule_deleted")).toHaveLength(4);
    expect(readdirSync(s.home)).toEqual([]);
    expect(s.app.toolSet.available("beeper")).toBe(false);
  });

  it("changes nothing when the token file cannot be deleted, so the owner can try again", async () => {
    const s = await setup();
    s.rule(SAM, "allow");
    const id = (await s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P })).pending!.request_id;
    const before = s.audits().length;
    const remove = vi.spyOn(BeeperVault.prototype, "remove").mockImplementation(() => { throw new Error("no access"); });
    await expect(s.app.beeper!.admin.disconnect()).rejects.toThrow("no access");
    remove.mockRestore();
    expect(s.app.rules.list()).toHaveLength(1);
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("pending");
    expect(s.audits()).toHaveLength(before);
    expect(s.app.beeper!.status().state).toBe("ok");
    expect(await s.app.beeper!.admin.disconnect()).toEqual({ rules: 1 });
  });

  it("deletes the Allow rules that an earlier connection left before a new connection starts, and keeps Deny and Ask rules", async () => {
    const s = await setup({ connect: false });
    s.rule(SAM, "allow");
    s.rule(KIM, "ask");
    s.rule(ALL_BEEPER, "deny", "read");
    s.app.rules.setOwnerRule("claude-code", "whatsapp://chat/1", "allow");
    // A connection that does not start deletes nothing.
    await expect(s.app.beeper!.admin.connect({ url: s.beeper.url, token: "wrong-token-123" })).rejects.toThrow("refused the token");
    expect(s.app.rules.list()).toHaveLength(4);
    await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    expect(s.app.rules.list().map((r) => [r.resource, r.decision]).sort()).toEqual([[ALL_BEEPER, "deny"], [KIM, "ask"], ["whatsapp://chat/1", "allow"]].sort());
    expect(s.audits().filter((e) => e.status === "rule_deleted").map((e) => e.note)).toEqual(["Left from an earlier connection to Beeper"]);
  });

  it("ends each open request, clears its content, and leaves no form for it", async () => {
    const s = await setup();
    const ask = async (text: string) => (await s.flow.sendMessage(s.ctx(), { chat: SAM, text, ...P })).pending!.request_id;
    const [waiting, approved] = [await ask(`${TEXT} 1`), await ask(`${TEXT} 2`)];
    s.app.owner.decide(approved, "allow_once");
    const search = (await s.flow.search(s.ctx(), { query: "zebra", ...P })).pending!.request_id;
    expect(s.stored()).toMatch(/nobody else.*zebra/s);
    await s.app.beeper!.admin.disconnect();
    expect(s.stored()).not.toMatch(/nobody else|zebra|Alex Example/);
    for (const id of [waiting, approved, search]) expect(s.app.pending.get(id)!.items[0]!.state).toBe("denied");
    expect(s.app.owner.list()).toEqual([]);
    expect(s.audits().filter((e) => e.note === "beeper_disconnected").map((e) => e.request_id)).toEqual([waiting, approved, search]);
    const approver = s.allow();
    await s.app.warden.checkRequest(s.ctx(approver), waiting);
    expect(approver.prompts).toEqual([]);
    expect(s.app.audit.verify().ok).toBe(true);
  });

  it("does not end the request of another connector", async () => {
    const s = await setup();
    const other = s.app.pending.create({ agent: "claude-code", question: null, purpose: "Test", taskId: null, items: [{ uri: "vault://x", description: "x", reason: "x" }] }, 1);
    await s.app.beeper!.admin.disconnect();
    expect(s.app.pending.get(other.id)!.items[0]!.state).toBe("pending");
  });

  it("stops an open request, also after a new connection", async () => {
    const s = await setup();
    const id = (await s.flow.sendMessage(s.ctx(), { chat: SAM, text: TEXT, ...P })).pending!.request_id;
    s.app.owner.decide(id, "allow_once");
    await s.app.beeper!.admin.disconnect();
    await s.app.beeper!.admin.connect({ url: s.beeper.url, token: TOKEN });
    await s.app.beeper!.admin.select(["telegram"]);
    await s.app.warden.checkRequest(s.ctx(), id);
    expect(s.beeper.sent).toEqual([]);
  });
});

describe("the tools over MCP", () => {
  it("shows the six tools only after an account is chosen", async () => {
    const s = await setup({ select: null });
    const token = s.app.agents.add("codex").token;
    const http = await startHttp(s.app, testConfig(), { port: 0 });
    onCleanup(() => http.close());
    const names = async () => {
      const client = new Client({ name: "test", version: "1" });
      await client.connect(new StreamableHTTPClientTransport(new URL(http.urls[0]!), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      const found = (await client.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith("beeper_")).sort();
      await client.close();
      return found;
    };
    expect(await names()).toEqual([]);
    await s.app.beeper!.admin.select(["telegram"]);
    expect(await names()).toEqual(BEEPER_TOOLS);
  });

  it("gives hosted Warden no Beeper, also when its host passes the port", () => {
    const hosted = hostedApp();
    expect(hosted.app.beeper).toBeUndefined();
    hosted.app.close();
    const ports = hostedPorts();
    const forced = createTenantContext({ ...ports, beeper: localBeeper({ dir: tempDir(), db: ports.db, now: () => new Date(), logger: silentLogger }) } as never, { googleFetch: fetch, watch: false });
    expect(forced.beeper).toBeUndefined();
    expect(forced.toolSet.available("beeper")).toBe(false);
    forced.close();
  });
});

describe("warden beeper", () => {
  async function cli() {
    const beeper = await new FakeBeeper().start();
    onCleanup(() => beeper.stop());
    const home = join(tempDir(), "warden");
    vi.stubEnv("WARDEN_HOME", home);
    const lines: string[] = [];
    const write = (line: string) => { lines.push(line); };
    initHome({ name: "Alex", aliases: [], noTailscale: true }, { out: () => undefined, err: () => undefined });
    const run = async (argv: string[], stdin = "") => {
      lines.length = 0;
      const code = await runCli(argv, { out: write, err: write, in: Readable.from([stdin]) as unknown as InStream });
      return { code, text: lines.join("\n") };
    };
    return { beeper, home, run };
  }

  it("connects, chooses accounts, shows the state and disconnects", async () => {
    const { beeper, home, run } = await cli();
    const all: string[] = [];
    const step = async (argv: string[], stdin?: string) => { const r = await run(argv, stdin); all.push(r.text); return r; };
    expect((await step(["beeper", "status"])).text).toContain("Beeper is not connected");
    const connected = await step(["connect", "beeper", "--url", beeper.url], `${TOKEN}\n`);
    expect(connected).toMatchObject({ code: 0 });
    expect(connected.text).toContain("No account is on until you choose it.");
    expect(connected.text).toContain("off  telegram  Telegram (Alex Example)");
    expect((await step(["beeper", "status"])).text).toContain("No account is chosen");
    expect((await step(["connect", "beeper", "--url", beeper.url], TOKEN)).code).toBe(1);
    expect((await step(["beeper", "accounts", "telegram", "slack"])).text).toContain("Agents can use 2 Beeper accounts");
    expect(JSON.parse((await step(["beeper", "status", "--json"])).text)).toMatchObject({ state: "ok", accounts: [{ id: "telegram" }, { id: "slack" }], open: [] });
    expect((await step(["doctor", "beeper"])).text).toContain("2 accounts");
    expect((await step(["beeper", "accounts", "--none"])).text).toContain("No Beeper account is chosen");
    expect((await step(["beeper", "disconnect"])).text).toContain("0 Allow rules");
    expect(existsSync(join(home, "beeper", "credentials.enc"))).toBe(false);
    expect(all.join("\n")).not.toContain(TOKEN);
  });

  it("refuses a remote address and a token in the arguments, and does not repeat the token", async () => {
    const { run } = await cli();
    const remote = await run(["beeper", "connect", "--url", "http://beeper.example:23373"], TOKEN);
    expect(remote).toMatchObject({ code: 1 });
    expect(remote.text).toContain("only on this Mac");
    const typed = await run(["beeper", "connect", TOKEN]);
    expect(typed.code).not.toBe(0);
    expect(typed.text).not.toContain(TOKEN);
  });
});

describe("a send with an unknown result", () => {
  it("stays open until the owner says what happened", async () => {
    const s = await setup();
    s.beeper.sendFault = "drop";
    await s.approved(s.flow.sendMessage(s.ctx(), { chat: SAM, text: "Hi", ...P }));
    expect(openSends(s.app.executions)).toMatchObject([{ state: "outcome_unknown" }]);
    s.beeper.sendFault = undefined;
    const before = s.beeper.writes().length;
    expect((await s.flow.sendMessage(s.ctx(), { chat: SAM, text: "Hi again", ...P })).pending).toBeNull();
    expect(s.beeper.writes()).toHaveLength(before);
    const [open] = openSends(s.app.executions);
    const id = open!.command_id;
    expect(s.app.executions.reconcile(id, "applied")).toBe(true);
    expect((await s.flow.sendMessage(s.ctx(), { chat: SAM, text: "Hi again", ...P })).pending).not.toBeNull();
  });
});
