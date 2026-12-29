import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp, createTenantContext } from "../src/app.js";
import { DRIVE_READONLY, GMAIL_READONLY } from "../src/google/oauth.js";
import { TokenStore } from "../src/google/tokens.js";
import { LocalCredentialStore } from "../src/ports/credentials.js";
import type { MessageSource } from "../src/messages/types.js";
import { ToolSet } from "../src/mcp/tool-set.js";
import { SourceUnavailableError } from "../src/messages/types.js";
import { UNAVAILABLE_ATTACHMENT_TEXT } from "../src/ports/attachment-text.js";
import { clockFrom } from "../src/ports/clock.js";
import { MemoryCredentialStore } from "../src/ports/faults.js";
import type { GoogleTokenSource } from "../src/ports/google-tokens.js";
import { silentLogger } from "../src/ports/logger.js";
import { localPaths } from "../src/ports/paths.js";
import { HOSTED, SELF_HOSTED } from "../src/ports/profile.js";
import { noSecrets } from "../src/ports/secrets.js";
import { localConnectorFiles } from "../src/runtime/connector-files.js";
import type { Config } from "../src/config.js";
import { GranolaVault, type GranolaCredentials } from "../src/granola/credentials.js";
import { GRANOLA_ALLOWLIST } from "../src/granola/types.js";
import { NOTION_ALLOWLIST } from "../src/notion/mapping.js";
import { NotionVault, type NotionCredentials } from "../src/notion/credentials.js";
import type { ConnectorCredentialSource, ConnectorCredentials, ConnectorView, ExpectedCredential, GranolaConnectorView, NotionConnectorView,
  NotionToolAcceptance, ToolAcceptance } from "../src/ports/connector-credentials.js";
import { GranolaBlockedError, GranolaMcpSource } from "../src/granola/source.js";
import { NotionBlockedError, NotionMcpSource } from "../src/notion/source.js";
import type { Paths } from "../src/ports/paths.js";
import { UpstreamMcp } from "../src/upstream/mcp.js";
import { startFakeGranola } from "./helpers/fake-granola.js";
import { ROADMAP, startFakeNotion, WIKI } from "./helpers/fake-notion.js";
import { FakeApprover, StubResolver, tempDb, testConfig } from "./helpers.js";

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "warden-tenant-")); dirs.push(dir); return dir; };
/** Fake servers close here, also when a test fails in its setup (review R-MIN-5). */
const servers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const close of servers.splice(0)) await close();
});

/** Counts every timer that the code under test creates. */
function timerSpy() {
  return [vi.spyOn(globalThis, "setInterval"), vi.spyOn(globalThis, "setTimeout")] as const;
}
const created = (spies: ReturnType<typeof timerSpy>) => spies.reduce((n, spy) => n + spy.mock.calls.length, 0);

/** A broker-style token source: no folder, scopes in memory, a stamp that the caller moves. */
class MemoryGoogleTokens implements GoogleTokenSource {
  readonly scopes = new Map<string, string>();
  version = 0;
  async fresh(id: string): Promise<string> { if (!this.scopes.has(id)) throw new Error("No token for this account."); return `fictional-${id}`; }
  async invalidate(): Promise<void> {}
  load(id: string) { const scope = this.scopes.get(id); return scope === undefined ? null : { scope }; }
  stamp(): string { return `v${this.version}`; }
}

/** Paths that throw on any read: a hosted context must not need a folder (review B-MAJ-2). */
const noPaths = () => new Proxy({} as Paths, { get: (_target, key) => { throw new Error(`The hosted context read paths.${String(key)}.`); } });

/**
 * A broker-style connector credential source (review R-MAJ-3): load() gives only the read-only view, whose type has
 * no token and no client field. The access token stays in a private field and leaves only through fresh().
 */
class MemoryConnector<V extends ConnectorView, A extends ToolAcceptance = ToolAcceptance> implements ConnectorCredentialSource<V, A> {
  freshCalls = 0;
  private version = 0;
  constructor(public value: V | null, private readonly token: string) {}
  load(): V | null { return this.value; }
  async fresh(): Promise<string> { this.freshCalls++; if (!this.value) throw new Error("Not connected."); return this.token; }
  invalidate(): void {}
  /** Every acceptTools call, with the pin that the caller expected (review RR-NIT-1). */
  readonly accepts: Array<{ accepted: A; expected: ExpectedCredential | undefined }> = [];
  /** When set, acceptTools rejects with this error and changes nothing. */
  failWith: Error | null = null;
  /** Like a broker: a stale expected pin is a conflict, and nothing changes. */
  async acceptTools(accepted: A, expected?: ExpectedCredential): Promise<void> {
    this.accepts.push({ accepted, expected });
    if (this.failWith) throw this.failWith;
    if (expected?.fingerprint !== undefined && JSON.stringify(expected.fingerprint) !== JSON.stringify(this.value?.fingerprint ?? null)) {
      throw new Error("conflict: the stored pin changed");
    }
    this.value = { ...this.value!, ...accepted };
    this.version++;
  }
  stamp(): string { return `v${this.version}`; }
}

/** The read-only view of fictional credentials: the fields of the port and no other. */
const granolaView = (c: GranolaCredentials): GranolaConnectorView => ({ resource: c.resource, fingerprint: c.fingerprint });
const notionView = (c: NotionCredentials): NotionConnectorView => ({ resource: c.resource, fingerprint: c.fingerprint, workspace: c.workspace, review: c.review });
const memoryConnectors = (f: { granolaCredentials: GranolaCredentials; notionCredentials: NotionCredentials }) => ({
  granola: new MemoryConnector<GranolaConnectorView>(granolaView(f.granolaCredentials), f.granolaCredentials.tokens.access_token),
  notion: new MemoryConnector<NotionConnectorView, NotionToolAcceptance>(notionView(f.notionCredentials), f.notionCredentials.tokens.access_token),
});

/** The local connector credentials of a direct self-hosted createTenantContext call (review R-MAJ-6). */
const localConnectors = (home: string) =>
  localConnectorFiles({ granolaDir: join(home, "g"), notionDir: join(home, "n"), superlistDir: join(home, "s"), now: Date.now, logger: silentLogger }).credentials;

/** The hosted profile needs a Google transport (review M11). These tests make no Google call, so it refuses each one. */
const noGoogleFetch: typeof fetch = async () => { throw new Error("no Google call in this test"); };

function hostedContext(o: { config?: Config; connectors?: ConnectorCredentials } = {}) {
  const tokens = new MemoryGoogleTokens();
  const credentials = Object.assign(new MemoryCredentialStore(), { close() {} });
  const factory = vi.fn(() => credentials);
  // No temporary folder, no granolaHome and no notionHome: paths that throw prove that the context reads no file path.
  const app = createTenantContext({
    config: o.config ?? testConfig(), db: tempDb(), resolver: new StubResolver(), paths: noPaths(), secrets: noSecrets,
    clock: clockFrom(), logger: silentLogger, profile: HOSTED,
    googleTokens: tokens, attachmentText: UNAVAILABLE_ATTACHMENT_TEXT, credentialStore: factory, connectors: o.connectors,
  }, { googleFetch: noGoogleFetch });
  return { app, tokens, factory };
}

describe("createTenantContext with injected ports (hosted plan S2, S3, S7)", () => {
  it("builds a hosted context from the ports alone, with no timer at any step", async () => {
    const spies = timerSpy();
    const { app, factory } = hostedContext();
    const stop = app.toolSet.subscribe(() => {});
    const unsubscribe = app.credentials.subscribe(() => {});
    app.toolSet.refresh();
    expect(created(spies)).toBe(0);
    expect(app.toolSet.stats).toEqual({ listeners: 1, watchers: 0, polling: false });
    // The factory is told to keep no watch.
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ watch: false }));
    // No WhatsApp source: never available, and a read fails closed.
    expect(await app.messageSource.available()).toBe(false);
    await expect(app.messageSource.listChats()).rejects.toBeInstanceOf(SourceUnavailableError);
    expect(app.enabledSources()).not.toContain("whatsapp");
    // No extractor: the context has no slots.
    expect(app.extract).toBeUndefined();
    stop(); unsubscribe(); app.close();
  });

  it("reads the Google scopes through the port, and a change arrives through refresh()", () => {
    const { app, tokens } = hostedContext();
    app.emailAccounts.add("work", "owner@example.com", "api");
    const changes: unknown[] = [];
    const stop = app.toolSet.subscribe((next) => changes.push(next));
    expect(app.toolSet.available("gdrive")).toBe(false);
    tokens.scopes.set("work", `${GMAIL_READONLY} ${DRIVE_READONLY}`);
    // The stamp did not move, so a plain check keeps the old answer. refresh() reads again.
    expect(app.toolSet.check()).toBe(false);
    expect(app.toolSet.refresh()).toBe(true);
    expect(app.toolSet.available("gdrive")).toBe(true);
    expect(changes).toHaveLength(1);
    stop(); app.close();
  });

  it("self-hosted with watch: false creates no timer, and the default still polls", () => {
    const spies = timerSpy();
    const off = buildApp(testConfig(), tempDb(), new StubResolver(), undefined, { watch: false, googleHome: temp(), notionHome: temp(), granolaHome: temp() });
    const stopOff = off.toolSet.subscribe(() => {});
    const unsubscribeOff = off.credentials.subscribe(() => {});
    expect(created(spies)).toBe(0);
    expect(off.toolSet.stats.polling).toBe(false);
    stopOff(); unsubscribeOff(); off.close();

    const on = buildApp(testConfig(), tempDb(), new StubResolver(), undefined, { googleHome: temp(), notionHome: temp(), granolaHome: temp() });
    const stopOn = on.toolSet.subscribe(() => {});
    expect(on.toolSet.stats.polling).toBe(true);
    stopOn(); on.close();
  });

  it("the hosted profile turns the watch off even when the option asks for it", () => {
    const spies = timerSpy();
    const app = buildApp(testConfig(), tempDb(), new StubResolver(), undefined, { watch: true, ports: { profile: HOSTED }, googleFetch: noGoogleFetch, googleHome: temp(), notionHome: temp(), granolaHome: temp() });
    const stop = app.toolSet.subscribe(() => {});
    const unsubscribe = app.credentials.subscribe(() => {});
    expect(created(spies)).toBe(0);
    stop(); unsubscribe(); app.close();
  });
});

describe("ToolSet without a watch", () => {
  it("creates no timer and no folder watch, and refresh() reads every source again", () => {
    const spies = timerSpy();
    let on = false;
    const set = new ToolSet([{ id: "a", dir: temp(), stamp: () => "same", available: () => on }], { watch: false, pollMs: 1 });
    const seen: boolean[] = [];
    const stop = set.subscribe((next) => seen.push(next.a!));
    on = true;
    expect(set.check()).toBe(false);
    expect(set.refresh()).toBe(true);
    expect(seen).toEqual([true]);
    expect(set.stats).toEqual({ listeners: 1, watchers: 0, polling: false });
    expect(created(spies)).toBe(0);
    stop();
  });
});

/** The ports of a direct createTenantContext call, without a profile. */
function portsWithoutProfile(home: string) {
  return {
    config: testConfig(), db: tempDb(), resolver: new StubResolver(), paths: localPaths({ env: { WARDEN_HOME: home } }), secrets: noSecrets,
    clock: clockFrom(), logger: silentLogger, googleTokens: new MemoryGoogleTokens(), attachmentText: UNAVAILABLE_ATTACHMENT_TEXT,
    credentialStore: () => Object.assign(new MemoryCredentialStore(), { close() {} }),
  };
}

/** A fictional WhatsApp source: available, and one chat. */
function fixtureSource(): MessageSource {
  const none = async () => [];
  return { name: "whatsapp", available: async () => true, listChats: async () => [{ uri: "wa:fictional", name: "Fictional chat" }] as never,
    resolveChat: none, search: none, countMatches: none, read: none, since: none };
}

describe("createTenantContext needs a profile (review item 1)", () => {
  it("the type refuses a missing profile, and so does the code", () => {
    const home = temp();
    // @ts-expect-error profile is a required field of TenantPorts.
    expect(() => createTenantContext(portsWithoutProfile(home), { notionHome: join(home, "n"), granolaHome: join(home, "g") }))
      .toThrow("createTenantContext needs a runtime profile (ports.profile).");
    // A value that is not a profile is refused too.
    expect(() => createTenantContext({ ...portsWithoutProfile(home), profile: {} as never }, { notionHome: join(home, "n"), granolaHome: join(home, "g") }))
      .toThrow("needs a runtime profile");
  });

  it("a hosted context with the local credential store creates no timer and no folder watch", () => {
    const home = temp();
    // The folders exist, so a watch would attach if one were on.
    const googleDir = join(home, "google"); const notionDir = join(home, "notion"); const granolaDir = join(home, "granola");
    for (const dir of [googleDir, notionDir, granolaDir]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(googleDir, "work.json"), "{}");
    const spies = timerSpy();
    const tokens = new TokenStore(googleDir, () => { throw new Error("No client in this test."); });
    // The caller makes the file vaults (review B-MAJ-2): the context never makes one itself.
    const files = localConnectorFiles({ granolaDir, notionDir, superlistDir: join(home, "superlist"), now: Date.now, logger: silentLogger });
    let store: LocalCredentialStore | undefined;
    const app = createTenantContext({ ...portsWithoutProfile(home), profile: HOSTED, googleTokens: tokens, connectors: files.credentials,
      credentialStore: (parts) => (store = new LocalCredentialStore({ google: tokens, ...files.vaults, ...parts })) }, { watch: true, googleFetch: noGoogleFetch });
    const stop = app.toolSet.subscribe(() => {});
    const unsubscribe = app.credentials.subscribe(() => {});
    app.toolSet.refresh();
    expect(created(spies)).toBe(0);
    expect(app.toolSet.stats).toEqual({ listeners: 1, watchers: 0, polling: false });
    expect(store!.stats).toEqual({ listeners: 1, watchers: 0, polling: false });
    stop(); unsubscribe(); app.close();
  });

  it("buildApp still passes the self-hosted profile by default", () => {
    const app = buildApp(testConfig(), tempDb(), new StubResolver(), undefined, { watch: false, googleHome: temp(), notionHome: temp(), granolaHome: temp() });
    expect(app.profile).toEqual(SELF_HOSTED);
    app.close();
  });
});

describe("createTenantContext and options.messageSource (review item 2)", () => {
  it("a direct caller that passes options.messageSource gets that source, and WhatsApp is on", async () => {
    const home = temp();
    const source = fixtureSource();
    const app = createTenantContext({ ...portsWithoutProfile(home), profile: SELF_HOSTED, connectors: localConnectors(home) },
      { messageSource: source, watch: false, notionHome: join(home, "n"), granolaHome: join(home, "g") });
    expect(app.messageSource).toBe(source);
    expect(await app.messageSource.listChats()).toEqual([{ uri: "wa:fictional", name: "Fictional chat" }]);
    expect(app.enabledSources()).toContain("whatsapp");
    expect(app.whatsappSetUp()).toBe(true);
    app.close();
  });

  it("ports.whatsapp wins over options.messageSource", () => {
    const home = temp();
    const port = fixtureSource();
    const app = createTenantContext({ ...portsWithoutProfile(home), profile: SELF_HOSTED, whatsapp: port, connectors: localConnectors(home) },
      { messageSource: fixtureSource(), watch: false, notionHome: join(home, "n"), granolaHome: join(home, "g") });
    expect(app.messageSource).toBe(port);
    app.close();
  });

  it("with no source, WhatsApp is off and a read fails closed, with no file check", async () => {
    const home = temp();
    const app = createTenantContext({ ...portsWithoutProfile(home), profile: SELF_HOSTED, connectors: localConnectors(home) }, { watch: false, notionHome: join(home, "n"), granolaHome: join(home, "g") });
    expect(app.enabledSources()).not.toContain("whatsapp");
    expect(app.whatsappSetUp()).toBe(false);
    await expect(app.messageSource.read("wa:fictional", {} as never)).rejects.toBeInstanceOf(SourceUnavailableError);
    app.close();
  });

  it("the hosted profile keeps WhatsApp off, also with a source", () => {
    const home = temp();
    const app = createTenantContext({ ...portsWithoutProfile(home), profile: HOSTED }, { messageSource: fixtureSource(), notionHome: join(home, "n"), granolaHome: join(home, "g"), googleFetch: noGoogleFetch });
    expect(app.enabledSources()).not.toContain("whatsapp");
    expect(app.whatsappSetUp()).toBe(false);
    app.close();
  });

  it("buildApp keeps the file checks: the reader socket turns WhatsApp on, the reader program marks it set up", () => {
    const paths = localPaths({ env: { WARDEN_HOME: temp() } });
    const options = { watch: false, googleHome: temp(), notionHome: temp(), granolaHome: temp(), ports: { paths } };
    const off = buildApp(testConfig(), tempDb(), new StubResolver(), undefined, options);
    expect(off.enabledSources()).not.toContain("whatsapp");
    expect(off.whatsappSetUp()).toBe(false);
    mkdirSync(join(paths.readerBinary, ".."), { recursive: true });
    writeFileSync(paths.readerBinary, "");
    // The program alone: set up, but not on.
    expect(off.whatsappSetUp()).toBe(true);
    expect(off.enabledSources()).not.toContain("whatsapp");
    off.close();
    mkdirSync(join(paths.readerSocket, ".."), { recursive: true });
    writeFileSync(paths.readerSocket, "");
    const on = buildApp(testConfig(), tempDb(), new StubResolver(), undefined, options);
    expect(on.enabledSources()).toContain("whatsapp");
    on.close();
    // The hosted profile: the socket does not turn WhatsApp on, and only the program marks it set up, as before.
    const hosted = buildApp(testConfig(), tempDb(), new StubResolver(), undefined, { ...options, ports: { paths, profile: HOSTED }, googleFetch: noGoogleFetch });
    expect(hosted.enabledSources()).not.toContain("whatsapp");
    expect(hosted.whatsappSetUp()).toBe(true);
    rmSync(paths.readerBinary);
    expect(hosted.whatsappSetUp()).toBe(false);
    hosted.close();
  });
});

/** Fictional credentials for a fake upstream. The fake accepts this access token and no other. */
async function connectorCredentials(fake: { mcpUrl: string; accessTokens: Set<string> }, token: string, allowlist: readonly string[]) {
  fake.accessTokens.add(token);
  const fingerprint = await new UpstreamMcp({ url: fake.mcpUrl, allowlist: [...allowlist], textResult: true, bearer: async () => token, refresh: async () => {} }).fingerprint();
  return {
    resource: fake.mcpUrl,
    server: { issuer: "http://127.0.0.1", authorization_endpoint: "http://127.0.0.1/authorize", token_endpoint: "http://127.0.0.1/token",
      registration_endpoint: "http://127.0.0.1/register", scopes_supported: [] },
    client: { client_id: "fictional-client", client_secret: null, redirect_uri: "http://127.0.0.1/callback" },
    tokens: { access_token: token, refresh_token: "fictional-refresh", expires_at: Date.now() + 3_600_000 },
    fingerprint,
  };
}

async function fakes() {
  const granola = await startFakeGranola();
  servers.push(() => granola.close());
  const notion = await startFakeNotion();
  servers.push(() => notion.close());
  const granolaCredentials: GranolaCredentials = await connectorCredentials(granola, "fictional-granola-access", GRANOLA_ALLOWLIST);
  const notionCredentials: NotionCredentials = { ...await connectorCredentials(notion, "fictional-notion-access", NOTION_ALLOWLIST), workspace: null, review: null };
  // A long cache in the config. The hosted profile must ignore it.
  const config = testConfig(`granola: { mcp_url: "${granola.mcpUrl}", cache_seconds: 600 }\nnotion: { mcp_url: "${notion.mcpUrl}", cache_seconds: 600 }\n`);
  const calls = (fake: { mcpCalls: Array<{ tool: string }> }, tool: string) => fake.mcpCalls.filter((c) => c.tool === tool).length;
  // afterEach also closes both servers, so a failure in this setup leaves none open. A second close is harmless.
  return { granola, notion, granolaCredentials, notionCredentials, config, calls, close: async () => { await granola.close(); await notion.close(); } };
}

describe("hosted connector credentials and caches (review B-MAJ-1, B-MAJ-2)", () => {
  it("a hosted context needs no folder, and without connector credentials Granola and Notion are not connected", () => {
    const { app } = hostedContext();
    expect(app.granolaStatus()).toEqual({ state: "not_connected" });
    expect(app.notionStatus().state).toBe("not_connected");
    expect(app.granolaEnabled()).toBe(false);
    expect(app.notionTools().size).toBe(0);
    expect(app.enabledSources()).not.toContain("granola");
    expect(app.enabledSources()).not.toContain("notion");
    app.close();
  });

  it("the hosted import graph has no guard error and reaches no file vault, no FileStamps and no fileStamp() module", async () => {
    type Guard = { checkGraph(entries: string[], o: { root: string }): { files: string[]; findings: unknown[] } };
    const guard = await import(new URL("../scripts/check-hosted-imports.mjs", import.meta.url).href) as Guard;
    const { files, findings } = guard.checkGraph(["src/hosted-entry.ts"], { root: fileURLToPath(new URL("..", import.meta.url)) });
    // The same check as npm run check:hosted-imports: no forbidden import and no stale allow-list entry.
    expect(findings).toEqual([]);
    expect(files).toContain("src/tenant-context.ts");
    expect(files).toContain("src/mcp/tool-set-core.ts");
    // src/mcp/tool-set.ts holds the standalone fileStamp() helper and re-exports FileStamps: local only.
    for (const local of ["src/upstream/vault.ts", "src/granola/credentials.ts", "src/notion/credentials.ts", "src/runtime/file-stamps.ts",
      "src/runtime/connector-files.ts", "src/mcp/tool-set.ts"]) {
      expect(files).not.toContain(local);
    }
  });

  it("hosted: the injected credentials give the bearer tokens, and each call goes upstream despite cache_seconds", async () => {
    const f = await fakes();
    const { granola, notion } = memoryConnectors(f);
    const { app } = hostedContext({ config: f.config, connectors: { granola, notion } });
    try {
      expect(app.granolaStatus()).toEqual({ state: "ok" });
      expect(app.notionStatus()).toMatchObject({ state: "ok" });
      expect(app.enabledSources()).toEqual(expect.arrayContaining(["granola", "notion"]));
      app.rules.setOwnerRule("bot", `notion:page:${WIKI}`, "allow");
      for (let n = 1; n <= 3; n++) {
        expect(await app.granolaFolders()).toHaveLength(2);
        expect(await app.notionTargets()).toEqual([{ resource: `notion:page:${WIKI}`, name: "Team wiki", detail: "page" }]);
        // The fakes accept only the injected tokens, and each operation fetches again.
        expect(f.calls(f.granola, "list_meeting_folders")).toBe(n);
        expect(f.calls(f.notion, "notion-fetch")).toBe(n);
      }
      expect(granola.freshCalls).toBeGreaterThanOrEqual(3);
      expect(notion.freshCalls).toBeGreaterThanOrEqual(3);
    } finally { app.close(); await f.close(); }
  });

  it("hosted: Superlist stays off, also when the host gives a sign-in for it", async () => {
    const f = await fakes();
    const superlist = new MemoryConnector({ resource: "https://app.superlist.com/mcp", fingerprint: { reviewed_at: 0, tools: {} } } as never, "fictional-superlist");
    const { app } = hostedContext({ config: f.config, connectors: { ...memoryConnectors(f), superlist: superlist as never } });
    try {
      expect(app.superlistStatus()).toEqual({ state: "not_connected" });
      expect(app.enabledSources()).not.toContain("superlist");
      expect(app.toolSet.available("superlist")).toBe(false);
      await expect(app.superlistLists()).rejects.toThrow();
      expect(superlist.freshCalls).toBe(0);
    } finally { app.close(); await f.close(); }
  });

  it("self-hosted: the file vaults on disk and the default cache, as before", async () => {
    const f = await fakes();
    const home = temp();
    new GranolaVault(join(home, "granola")).save(f.granolaCredentials);
    new NotionVault(join(home, "notion")).save(f.notionCredentials);
    // The default config cache (180 seconds): the second call is served from the cache.
    const config = testConfig(`granola: { mcp_url: "${f.granola.mcpUrl}" }\nnotion: { mcp_url: "${f.notion.mcpUrl}" }\n`);
    expect(config.granola.cache_seconds).toBe(180);
    const app = buildApp(config, tempDb(), new StubResolver(), undefined,
      { watch: false, ports: { profile: SELF_HOSTED }, googleHome: temp(), granolaHome: join(home, "granola"), notionHome: join(home, "notion"), whatsappEnabled: () => false });
    try {
      expect(app.granolaVault.folder).toBe(join(home, "granola"));
      expect(app.notionVault.folder).toBe(join(home, "notion"));
      app.rules.setOwnerRule("bot", `notion:page:${WIKI}`, "allow");
      for (let n = 0; n < 3; n++) {
        expect(await app.granolaFolders()).toHaveLength(2);
        expect(await app.notionTargets()).toHaveLength(1);
      }
      expect(f.calls(f.granola, "list_meeting_folders")).toBe(1);
      expect(f.calls(f.notion, "notion-fetch")).toBe(1);
    } finally { app.close(); await f.close(); }
  });
});

describe("local API compatibility (review R-MAJ-6)", () => {
  it("a self-hosted createTenantContext without ports.connectors throws and names the helper", () => {
    const home = temp();
    expect(() => createTenantContext({ ...portsWithoutProfile(home), profile: SELF_HOSTED }, { watch: false }))
      .toThrow(/needs ports\.connectors\. Pass localConnectorFiles\(\.\.\.\)\.credentials/);
    // One fixture source is not enough: the other connector would silently read as not connected.
    expect(() => createTenantContext({ ...portsWithoutProfile(home), profile: SELF_HOSTED }, { watch: false, granolaSource: {} as never }))
      .toThrow(/needs ports\.connectors/);
  });

  it("fixture sources for both connectors replace the connector credentials", () => {
    const home = temp();
    const app = createTenantContext({ ...portsWithoutProfile(home), profile: SELF_HOSTED },
      { watch: false, granolaSource: {} as never, notionSource: { tools: () => new Set() } as never });
    expect(app.granolaStatus()).toEqual({ state: "ok" });
    app.close();
  });

  it("buildApp exposes the full file vaults, the same ones that back the context", () => {
    const home = temp();
    const app = buildApp(testConfig(), tempDb(), new StubResolver(), undefined,
      { watch: false, googleHome: temp(), granolaHome: join(home, "granola"), notionHome: join(home, "notion"), whatsappEnabled: () => false });
    try {
      // Compile-time: the original types.
      const granola: GranolaVault = app.granolaVault;
      const notion: NotionVault = app.notionVault;
      expect(granola).toBeInstanceOf(GranolaVault);
      expect(notion).toBeInstanceOf(NotionVault);
      for (const method of ["save", "remove", "pin", "exists", "version", "onChange", "update", "load", "fresh", "invalidate"] as const) {
        expect(typeof granola[method]).toBe("function");
        expect(typeof notion[method]).toBe("function");
      }
      expect(granola.exists()).toBe(false);
      expect(app.granolaStatus()).toEqual({ state: "not_connected" });
      // A save through the App vault is what the context reads.
      granola.save({ resource: "http://127.0.0.1/mcp", server: { issuer: "http://127.0.0.1", authorization_endpoint: "http://127.0.0.1/a", token_endpoint: "http://127.0.0.1/t",
        registration_endpoint: "http://127.0.0.1/r", scopes_supported: [] }, client: { client_id: "fictional", client_secret: null, redirect_uri: "http://127.0.0.1/cb" },
        tokens: { access_token: "fictional-access", refresh_token: "fictional-refresh", expires_at: Date.now() + 3_600_000 }, fingerprint: null });
      expect(app.granolaStatus()).toEqual({ state: "not_checked" });
      granola.pin({ all: "{}", tools: {} });
      expect(app.granolaStatus()).toEqual({ state: "ok" });
    } finally { app.close(); }
  });

  it("the local adapter gives the context only the read-only view, no token and no client", async () => {
    const f = await fakes();
    const home = temp();
    new GranolaVault(join(home, "g")).save(f.granolaCredentials);
    new NotionVault(join(home, "n")).save(f.notionCredentials);
    const ports = localConnectors(home);
    expect(Object.keys(ports.granola.load()!).sort()).toEqual(["fingerprint", "resource"]);
    expect(Object.keys(ports.notion.load()!).sort()).toEqual(["connection", "fingerprint", "resource", "review", "workspace"]);
    expect(JSON.stringify([ports.granola.load(), ports.notion.load()])).not.toMatch(/fictional-(granola|notion)-access|fictional-refresh|fictional-client/);
    expect(await ports.granola.fresh()).toBe("fictional-granola-access");
  });
});

describe("hosted tool checks keep no state between operations (review R-MAJ-1)", () => {
  it("hosted: a tool change between two calls is seen at once, with no clock change", async () => {
    const f = await fakes();
    const { app } = hostedContext({ config: f.config, connectors: memoryConnectors(f) });
    try {
      app.rules.setOwnerRule("bot", `notion:page:${WIKI}`, "allow");
      expect(await app.granolaFolders()).toHaveLength(2);
      expect(await app.notionTargets()).toHaveLength(1);
      f.granola.state.schema = "v2";
      f.notion.state.schema = "v2";
      await expect(app.granolaFolders()).rejects.toBeInstanceOf(GranolaBlockedError);
      // notionTargets drops a failed lookup: the blocked check gives no target and no fetch.
      expect(await app.notionTargets()).toEqual([]);
      expect(f.calls(f.notion, "notion-fetch")).toBe(1);
      expect(app.notionStatus().state).toBe("ok");
      // The upstream goes back: nothing of the blocked check was kept.
      f.granola.state.schema = "v1";
      f.notion.state.schema = "v1";
      expect(await app.granolaFolders()).toHaveLength(2);
      expect(await app.notionTargets()).toHaveLength(1);
    } finally { app.close(); }
  });

  it("self-hosted: the hourly reuse stays, so a change within the hour is not seen", async () => {
    const f = await fakes();
    const home = temp();
    new GranolaVault(join(home, "granola")).save(f.granolaCredentials);
    new NotionVault(join(home, "notion")).save(f.notionCredentials);
    // No response cache, so only the tool check reuse decides.
    const config = testConfig(`granola: { mcp_url: "${f.granola.mcpUrl}", cache_seconds: 0 }\nnotion: { mcp_url: "${f.notion.mcpUrl}", cache_seconds: 0 }\n`);
    const app = buildApp(config, tempDb(), new StubResolver(), undefined,
      { watch: false, ports: { profile: SELF_HOSTED }, googleHome: temp(), granolaHome: join(home, "granola"), notionHome: join(home, "notion"), whatsappEnabled: () => false });
    try {
      app.rules.setOwnerRule("bot", `notion:page:${WIKI}`, "allow");
      expect(await app.granolaFolders()).toHaveLength(2);
      expect(await app.notionTargets()).toHaveLength(1);
      f.granola.state.schema = "v2";
      f.notion.state.schema = "v2";
      expect(await app.granolaFolders()).toHaveLength(2);
      expect(await app.notionTargets()).toHaveLength(1);
      expect(f.calls(f.granola, "list_meeting_folders")).toBe(2);
      expect(f.calls(f.notion, "notion-fetch")).toBe(2);
    } finally { app.close(); }
  });

  it("Granola with retainToolCheck false: an unknown upstream tool name is not kept after the operation", async () => {
    const f = await fakes();
    const granola = memoryConnectors(f).granola;
    const upstream = new UpstreamMcp({ url: f.granola.mcpUrl, allowlist: [...GRANOLA_ALLOWLIST], textResult: true, bearer: () => granola.fresh(), refresh: async () => {} });
    const source = new GranolaMcpSource({ upstream, vault: granola, cacheMs: 0, retainToolCheck: false });
    const state = source as unknown as { present: Set<string> | null; checkedAt: number | null; checking: Promise<unknown> | null };
    f.granola.state.extraTool = true;
    expect(await source.folders()).toHaveLength(2);
    expect(state.present).toBeNull();
    expect(state.checkedAt).toBeNull();
    expect(state.checking).toBeNull();
    // The next operation checks again, with no clock change: a changed tool is seen at once.
    f.granola.state.schema = "v2";
    await expect(source.folders()).rejects.toBeInstanceOf(GranolaBlockedError);
    expect(state.present).toBeNull();
    // The default keeps the names, as before.
    f.granola.state.schema = "v1";
    const kept = new GranolaMcpSource({ upstream, vault: granola, cacheMs: 0 });
    await kept.folders();
    expect((kept as unknown as { present: Set<string> }).present.has("delete_everything")).toBe(true);
  });

  it("Notion with retainToolCheck false: the check that finds a change blocks its operation, and blocked is not kept", async () => {
    const f = await fakes();
    const notion = memoryConnectors(f).notion;
    const upstream = new UpstreamMcp({ url: f.notion.mcpUrl, allowlist: [...NOTION_ALLOWLIST], textResult: true, bearer: () => notion.fresh(), refresh: async () => {} });
    const source = new NotionMcpSource({ upstream, vault: notion, cacheMs: 0, retainToolCheck: false });
    expect(await source.search("Roadmap")).not.toHaveLength(0);
    f.notion.state.schema = "v2";
    await expect(source.search("Roadmap")).rejects.toBeInstanceOf(NotionBlockedError);
    expect(source.blocked).toBe(false);
    expect((source as unknown as { checkedAt: number | null }).checkedAt).toBeNull();
    // tools() reads only the stored pin, so availability needs no kept state.
    expect(source.tools().has("notion_search")).toBe(true);
    f.notion.state.schema = "v1";
    expect(await source.search("Roadmap")).not.toHaveLength(0);
  });
});

describe("tool acceptance writes the audit entry before the pin (review RR-MAJ-1)", () => {
  const audit = () => ({ append: vi.fn() });
  const granolaSetup = async (log: { append: (...args: never[]) => unknown }) => {
    const f = await fakes();
    const granola = memoryConnectors(f).granola;
    const upstream = new UpstreamMcp({ url: f.granola.mcpUrl, allowlist: [...GRANOLA_ALLOWLIST], textResult: true, bearer: () => granola.fresh(), refresh: async () => {} });
    const source = new GranolaMcpSource({ upstream, vault: granola, cacheMs: 0, retainToolCheck: false, trusted: () => true, audit: log as never,
      publisher: new URL(f.granola.mcpUrl).origin });
    return { f, granola, upstream, source };
  };
  const notionSetup = async (log: { append: (...args: never[]) => unknown }) => {
    const f = await fakes();
    const notion = memoryConnectors(f).notion;
    const upstream = new UpstreamMcp({ url: f.notion.mcpUrl, allowlist: [...NOTION_ALLOWLIST], textResult: true, bearer: () => notion.fresh(), refresh: async () => {} });
    const source = new NotionMcpSource({ upstream, vault: notion, cacheMs: 0, retainToolCheck: false, trusted: () => true, audit: log as never,
      publisher: new URL(f.notion.mcpUrl).origin });
    return { f, notion, upstream, source };
  };

  it("Granola: a working accept writes one accept entry, then the pin, and passes the old pin as expected", async () => {
    const order: string[] = [];
    const log = { append: vi.fn(() => { order.push("audit"); }) };
    const { f, granola, upstream, source } = await granolaSetup(log);
    const old = granola.load()!.fingerprint;
    const accept = granola.acceptTools.bind(granola);
    granola.acceptTools = (accepted, expected) => { order.push("pin"); return accept(accepted, expected); };
    f.granola.state.schema = "v2";
    expect(await source.folders()).toHaveLength(2);
    expect(order).toEqual(["audit", "pin"]);
    expect(granola.accepts).toHaveLength(1);
    expect(granola.accepts[0]!.expected).toEqual({ fingerprint: old });
    expect(granola.load()!.fingerprint).toEqual(await upstream.fingerprint());
  });

  it("Granola: a rejected acceptTools blocks the call, keeps the old pin, and the next call detects the change again", async () => {
    const log = audit();
    const { f, granola, upstream, source } = await granolaSetup(log);
    const old = granola.load()!.fingerprint;
    granola.failWith = new Error("stale credential version");
    f.granola.state.schema = "v2";
    await expect(source.folders()).rejects.toThrow("stale credential version");
    expect(granola.load()!.fingerprint).toEqual(old);
    expect(f.calls(f.granola, "list_meeting_folders")).toBe(0);
    expect(log.append).toHaveBeenCalledTimes(1);
    // The repeat call finds the same change, writes a second accept entry, and now pins it.
    granola.failWith = null;
    expect(await source.folders()).toHaveLength(2);
    expect(log.append).toHaveBeenCalledTimes(2);
    expect(granola.accepts.map((a) => a.expected)).toEqual([{ fingerprint: old }, { fingerprint: old }]);
    expect(granola.load()!.fingerprint).toEqual(await upstream.fingerprint());
  });

  it("Granola: when the audit entry fails, the pin does not change and the call blocks", async () => {
    const { f, granola, source } = await granolaSetup({ append: () => { throw new Error("disk full"); } });
    const old = granola.load()!.fingerprint;
    f.granola.state.schema = "v2";
    await expect(source.folders()).rejects.toThrow("disk full");
    expect(granola.accepts).toHaveLength(0);
    expect(granola.load()!.fingerprint).toEqual(old);
    expect(f.calls(f.granola, "list_meeting_folders")).toBe(0);
  });

  it("the test double refuses a stale expected pin", async () => {
    const { granola } = await granolaSetup(audit());
    const old = granola.load()!.fingerprint!;
    await expect(granola.acceptTools({ fingerprint: { all: "{}", tools: {} } }, { fingerprint: { ...old, all: "other" } })).rejects.toThrow(/conflict/);
    expect(granola.load()!.fingerprint).toEqual(old);
  });

  it("Notion: a rejected acceptTools blocks the call, keeps the old pin and review, and the next call detects the change again", async () => {
    const log = audit();
    const { f, notion, upstream, source } = await notionSetup(log);
    const before = notion.load()!;
    notion.failWith = new Error("stale credential version");
    f.notion.state.schema = "v2";
    await expect(source.search("Roadmap")).rejects.toThrow("stale credential version");
    expect(notion.load()!.fingerprint).toEqual(before.fingerprint);
    expect(notion.load()!.review).toEqual(before.review);
    expect(log.append).toHaveBeenCalledTimes(1);
    notion.failWith = null;
    expect(await source.search("Roadmap")).not.toHaveLength(0);
    expect(log.append).toHaveBeenCalledTimes(2);
    expect(notion.accepts.map((a) => a.expected)).toEqual([{ fingerprint: before.fingerprint }, { fingerprint: before.fingerprint }]);
    expect(notion.load()!.fingerprint).toEqual(await upstream.fingerprint());
  });

  it("Notion: when the audit entry fails, the pin and review do not change and the call blocks", async () => {
    const { f, notion, source } = await notionSetup({ append: () => { throw new Error("disk full"); } });
    const before = notion.load()!;
    f.notion.state.schema = "v2";
    await expect(source.search("Roadmap")).rejects.toThrow("disk full");
    expect(notion.accepts).toHaveLength(0);
    expect(notion.load()!.fingerprint).toEqual(before.fingerprint);
    expect(notion.load()!.review).toEqual(before.review);
  });

  it("Notion self-hosted: when the audit entry fails, blocked is set, as before", async () => {
    const f = await fakes();
    const notion = memoryConnectors(f).notion;
    const before = notion.load()!;
    const upstream = new UpstreamMcp({ url: f.notion.mcpUrl, allowlist: [...NOTION_ALLOWLIST], textResult: true, bearer: () => notion.fresh(), refresh: async () => {} });
    const source = new NotionMcpSource({ upstream, vault: notion, cacheMs: 0, trusted: () => true,
      audit: { append: () => { throw new Error("disk full"); } }, publisher: new URL(f.notion.mcpUrl).origin });
    f.notion.state.schema = "v2";
    await expect(source.search("Roadmap")).rejects.toThrow("disk full");
    expect(notion.load()!.fingerprint).toEqual(before.fingerprint);
    expect(source.blocked).toBe(true);
  });
});

describe("hosted Notion write: a tool check that fails before the send keeps the approval (review RR-MAJ-2)", () => {
  const update = { tool: "notion_update_page", id: ROADMAP, command: "replace_content", properties: null, new_str: "New fictional text.", selection: null } as const;
  /** A hosted context on the fake Notion, an approved update, and the arm that runs once, right after the first prepare() check of the write. */
  async function approvedWrite(afterPrepare: (f: Awaited<ReturnType<typeof fakes>>) => void) {
    const f = await fakes();
    const { app } = hostedContext({ config: f.config, connectors: memoryConnectors(f) });
    const { agent, token } = app.agents.add("bot", { approvalMode: "owner", chatApproval: false });
    const ctx = { agent, approver: new FakeApprover("elicitation"), isAuthorized: () => app.agents.verify(token)?.id === "bot" } as never;
    const prepare = NotionMcpSource.prototype.prepare;
    let armed = true;
    vi.spyOn(NotionMcpSource.prototype, "prepare").mockImplementation(async function (this: NotionMcpSource, tool) {
      await prepare.call(this, tool);
      if (armed) { armed = false; afterPrepare(f); }
    });
    const first = await app.notion.run(ctx, { purpose: "Prepare a fictional project update" }, update);
    app.owner.decide(first.pending!.request_id, "allow_once");
    const resume = () => app.notion.resume(ctx, first.pending!.request_id);
    const lastWrite = () => app.audit.tail(1)[0]!.entry.write;
    return { f, app, resume, lastWrite };
  }

  it("the first tool check passes, the second one in write() fails: not sent, and the approval stays usable", async () => {
    const { f, app, resume, lastWrite } = await approvedWrite((fake) => { fake.notion.state.failLists = 1; });
    try {
      const failed = await resume();
      expect(failed.write).toBeNull();
      expect(f.calls(f.notion, "notion-update-page")).toBe(0);
      expect(lastWrite()).toMatchObject({ phase: "result", outcome: "failed_before_send" });
      expect(JSON.stringify(app.audit.tail(10))).not.toContain("outcome_unknown");
      // The approval came back: the next try writes.
      const again = await resume();
      expect(again.write?.done).toBe(true);
      expect(f.calls(f.notion, "notion-update-page")).toBe(1);
    } finally { app.close(); }
  });

  it("a failure after the write request was sent is still outcome_unknown, and a retry is refused", async () => {
    const { f, app, resume, lastWrite } = await approvedWrite((fake) => { fake.notion.state.failCalls = ["notion-update-page"]; });
    try {
      const failed = await resume();
      expect(failed.write).toBeNull();
      expect(f.calls(f.notion, "notion-update-page")).toBe(1);
      expect(lastWrite()).toMatchObject({ phase: "result", outcome: "outcome_unknown" });
      f.notion.state.failCalls = [];
      const again = await resume();
      expect(again.write?.done).not.toBe(true);
      expect(f.calls(f.notion, "notion-update-page")).toBe(1);
    } finally { app.close(); }
  });
});

describe("two hosted tenants (review R-MIN-5)", () => {
  it("each context sends only its own injected token", async () => {
    const a = await fakes();
    const b = await fakes();
    // Each fake accepts only the token of its own tenant, so a mixed-up token fails with 401.
    const tokenA = { granola: "fictional-granola-tenant-a", notion: "fictional-notion-tenant-a" };
    const tokenB = { granola: "fictional-granola-tenant-b", notion: "fictional-notion-tenant-b" };
    for (const [fake, token] of [[a, tokenA], [b, tokenB]] as const) {
      fake.granola.accessTokens.clear(); fake.granola.accessTokens.add(token.granola);
      fake.notion.accessTokens.clear(); fake.notion.accessTokens.add(token.notion);
    }
    const connectorsOf = (fake: typeof a, token: typeof tokenA) => ({
      granola: new MemoryConnector<GranolaConnectorView>(granolaView(fake.granolaCredentials), token.granola),
      notion: new MemoryConnector<NotionConnectorView, NotionToolAcceptance>(notionView(fake.notionCredentials), token.notion),
    });
    const ca = connectorsOf(a, tokenA);
    const cb = connectorsOf(b, tokenB);
    const { app: appA } = hostedContext({ config: a.config, connectors: ca });
    const { app: appB } = hostedContext({ config: b.config, connectors: cb });
    try {
      appA.rules.setOwnerRule("bot", `notion:page:${WIKI}`, "allow");
      appB.rules.setOwnerRule("bot", `notion:page:${WIKI}`, "allow");
      await Promise.all([appA.granolaFolders(), appB.granolaFolders(), appA.notionTargets(), appB.notionTargets()]);
      expect(await appA.granolaFolders()).toHaveLength(2);
      expect(await appB.granolaFolders()).toHaveLength(2);
      expect(await appA.notionTargets()).toHaveLength(1);
      expect(await appB.notionTargets()).toHaveLength(1);
      for (const fake of [a, b]) {
        expect(fake.calls(fake.granola, "list_meeting_folders")).toBe(2);
        expect(fake.calls(fake.notion, "notion-fetch")).toBe(2);
      }
      for (const c of [ca, cb]) {
        expect(c.granola.freshCalls).toBeGreaterThan(0);
        expect(c.notion.freshCalls).toBeGreaterThan(0);
      }
    } finally { appA.close(); appB.close(); }
  });
});
