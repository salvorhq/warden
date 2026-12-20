import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { StubResolver, tempDb, testConfig } from "./helpers.js";

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "warden-tenant-")); dirs.push(dir); return dir; };
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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

function hostedContext() {
  const home = temp();
  const tokens = new MemoryGoogleTokens();
  const credentials = Object.assign(new MemoryCredentialStore(), { close() {} });
  const factory = vi.fn(() => credentials);
  const app = createTenantContext({
    config: testConfig(), db: tempDb(), resolver: new StubResolver(), paths: localPaths({ env: { WARDEN_HOME: home } }), secrets: noSecrets,
    clock: clockFrom(), logger: silentLogger, profile: HOSTED,
    googleTokens: tokens, attachmentText: UNAVAILABLE_ATTACHMENT_TEXT, credentialStore: factory,
  }, { notionHome: join(home, "notion"), granolaHome: join(home, "granola") });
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
    const app = buildApp(testConfig(), tempDb(), new StubResolver(), undefined, { watch: true, ports: { profile: HOSTED }, googleHome: temp(), notionHome: temp(), granolaHome: temp() });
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
    let store: LocalCredentialStore | undefined;
    const app = createTenantContext({ ...portsWithoutProfile(home), profile: HOSTED, googleTokens: tokens,
      credentialStore: (parts) => (store = new LocalCredentialStore({ google: tokens, ...parts })) }, { notionHome: notionDir, granolaHome: granolaDir, watch: true });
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
    const app = createTenantContext({ ...portsWithoutProfile(home), profile: SELF_HOSTED },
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
    const app = createTenantContext({ ...portsWithoutProfile(home), profile: SELF_HOSTED, whatsapp: port },
      { messageSource: fixtureSource(), watch: false, notionHome: join(home, "n"), granolaHome: join(home, "g") });
    expect(app.messageSource).toBe(port);
    app.close();
  });

  it("with no source, WhatsApp is off and a read fails closed, with no file check", async () => {
    const home = temp();
    const app = createTenantContext({ ...portsWithoutProfile(home), profile: SELF_HOSTED }, { watch: false, notionHome: join(home, "n"), granolaHome: join(home, "g") });
    expect(app.enabledSources()).not.toContain("whatsapp");
    expect(app.whatsappSetUp()).toBe(false);
    await expect(app.messageSource.read("wa:fictional", {} as never)).rejects.toBeInstanceOf(SourceUnavailableError);
    app.close();
  });

  it("the hosted profile keeps WhatsApp off, also with a source", () => {
    const home = temp();
    const app = createTenantContext({ ...portsWithoutProfile(home), profile: HOSTED }, { messageSource: fixtureSource(), notionHome: join(home, "n"), granolaHome: join(home, "g") });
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
    const hosted = buildApp(testConfig(), tempDb(), new StubResolver(), undefined, { ...options, ports: { paths, profile: HOSTED } });
    expect(hosted.enabledSources()).not.toContain("whatsapp");
    expect(hosted.whatsappSetUp()).toBe(true);
    rmSync(paths.readerBinary);
    expect(hosted.whatsappSetUp()).toBe(false);
    hosted.close();
  });
});
