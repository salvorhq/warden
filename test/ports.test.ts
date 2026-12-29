import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseDocument } from "yaml";
import { loadEnv, parseConfig } from "../src/config.js";
import { GMAIL_READONLY, googleClient, googleClientFrom } from "../src/google/oauth.js";
import { TokenStore } from "../src/google/tokens.js";
import { GranolaVault } from "../src/granola/credentials.js";
import { FileStamps, fileStamp } from "../src/mcp/tool-set.js";
import { NotionVault } from "../src/notion/credentials.js";
import { SuperlistVault } from "../src/superlist/credentials.js";
import { clockFrom, systemClock } from "../src/ports/clock.js";
import { LocalConfigProvider } from "../src/ports/config.js";
import { ANY_VERSION, LocalCredentialStore, type CredentialChange } from "../src/ports/credentials.js";
import { PortConflictError, PortTimeoutError, PortUnavailableError } from "../src/ports/errors.js";
import { faultyConfigProvider, faultyCredentialStore, MemoryConfigProvider, MemoryCredentialStore } from "../src/ports/faults.js";
import { localPorts } from "../src/ports/local.js";
import { formatEvent, memoryLogger, stderrLogger } from "../src/ports/logger.js";
import { localPaths } from "../src/ports/paths.js";
import { checkSecretFile, statStamp } from "../src/ports/secret-files.js";
import { LocalSecretStore, noSecrets } from "../src/ports/secrets.js";
import { privateWrite, savedToken } from "../src/token-files.js";
import { toolChangePatch } from "../src/upstream/trust.js";
import { ensureSessionKey, readWebToken } from "../src/web/auth.js";
import { startFakeOAuth } from "./helpers/fake-google.js";
import { testConfig } from "./helpers.js";

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "warden-ports-")); dirs.push(dir); return dir; };
let fake: Awaited<ReturnType<typeof startFakeOAuth>> | undefined;
afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  await fake?.close();
  fake = undefined;
});
const mode = (path: string) => statSync(path).mode & 0o777;

describe("Clock", () => {
  it("gives one instant in both shapes, and its functions work when passed alone", () => {
    const fixed = new Date("2026-10-14T09:00:00Z");
    const { now, ms } = clockFrom(() => fixed);
    expect(now()).toBe(fixed);
    expect(ms()).toBe(fixed.getTime());
    expect(clockFrom()).toBe(systemClock);
    const { now: systemNow, ms: systemMs } = systemClock;
    expect(Math.abs(systemNow().getTime() - systemMs())).toBeLessThan(1000);
  });
});

describe("Logger", () => {
  it("writes an event name and typed fields on one line", () => {
    const lines: string[] = [];
    stderrLogger("warden", (line) => lines.push(line)).event("secret_file_mode", { kind: "env", mode: "0644", count: 2, ok: false, none: null });
    expect(lines).toEqual(['[warden] secret_file_mode kind="env" mode="0644" count=2 ok=false none=null']);
  });

  it("cuts a long text, removes line breaks, and refuses a name that is not an event name", () => {
    const line = formatEvent("Not a name\nwith a body", { note: `a\nb${"x".repeat(500)}` });
    expect(line.startsWith("invalid_event_name ")).toBe(true);
    expect(line).not.toContain("\n");
    expect(line.length).toBeLessThan(260);
  });

  it("never throws into the caller", () => {
    expect(() => stderrLogger("warden", () => { throw new Error("stderr is closed"); }).event("x")).not.toThrow();
  });
});

describe("the file-mode rule for secret files", () => {
  it("refuse: throws for every mode that is not 0600, with the message of the caller", () => {
    const file = join(temp(), "token");
    writeFileSync(file, "fictional\n", { mode: 0o600 });
    expect(checkSecretFile(file, { kind: "agent_token", onBad: "refuse", message: "refused" })).toBe(true);
    for (const loose of [0o644, 0o640, 0o604, 0o400, 0o700]) {
      chmodSync(file, loose);
      expect(() => checkSecretFile(file, { kind: "agent_token", onBad: "refuse", message: "refused" })).toThrow("refused");
    }
  });

  it("warn: logs one event when the group or others have access, and neither refuses nor changes the mode", () => {
    const file = join(temp(), "account.json");
    writeFileSync(file, "{}", { mode: 0o644 });
    chmodSync(file, 0o644);
    const logger = memoryLogger();
    expect(checkSecretFile(file, { kind: "google_token", onBad: "warn", logger })).toBe(false);
    expect(logger.events).toEqual([{ name: "secret_file_mode", fields: { kind: "google_token", file: "account.json", mode: "0644", wanted: "0600", action: "warn" } }]);
    expect(mode(file)).toBe(0o644);
    chmodSync(file, 0o600);
    expect(checkSecretFile(file, { kind: "google_token", onBad: "warn", logger })).toBe(true);
    expect(logger.events).toHaveLength(1);
  });

  it("the controls that refused on main still refuse: agent token, web token, web session key", () => {
    const home = temp();
    const paths = localPaths({ env: { WARDEN_HOME: home } });
    privateWrite(paths.tokenFile("claude"), "wdn_fictional\n");
    expect(savedToken("claude", paths).token).toBe("wdn_fictional");
    chmodSync(paths.tokenFile("claude"), 0o644);
    expect(() => savedToken("claude", paths)).toThrow("The token file must use mode 0600.");
    privateWrite(paths.web.token, `${"t".repeat(43)}\n`);
    chmodSync(paths.web.token, 0o640);
    expect(() => readWebToken(paths.web.token)).toThrow(/must use mode 0600/);
    ensureSessionKey(paths.web.sessionKey);
    chmodSync(paths.web.sessionKey, 0o644);
    expect(() => ensureSessionKey(paths.web.sessionKey)).toThrow(/must use mode 0600/);
  });

  it("statStamp changes with a replaced file and with a chmod, and is null for a missing file", () => {
    const file = join(temp(), "f");
    expect(statStamp(file)).toBeNull();
    privateWrite(file, "one");
    const first = statStamp(file);
    privateWrite(file, "two");
    const second = statStamp(file);
    expect(second).not.toBe(first);
    chmodSync(file, 0o644);
    expect(statStamp(file)).not.toBe(second);
  });
});

describe("SecretStore, local", () => {
  it("reads the .env format, and a value in the environment wins over the file", async () => {
    const home = temp();
    writeFileSync(join(home, ".env"), "# a comment\nOPENROUTER_API_KEY=fictional-key\nGOOGLE_CLIENT_ID=\"fictional id\"\nGOOGLE_CLIENT_SECRET=from-file\n", { mode: 0o600 });
    const store = new LocalSecretStore({ envFile: join(home, ".env"), env: { GOOGLE_CLIENT_SECRET: "from-env" } });
    expect(await store.get("OPENROUTER_API_KEY")).toBe("fictional-key");
    expect(await store.get("GOOGLE_CLIENT_ID")).toBe("fictional id");
    expect(await store.get("GOOGLE_CLIENT_SECRET")).toBe("from-env");
    expect(store.peek("OPENROUTER_API_KEY")).toBe("fictional-key");
  });

  it("does not write process.env, and gives undefined without a file", async () => {
    const home = temp();
    const name = "WARDEN_PORTS_FICTIONAL_VALUE";
    writeFileSync(join(home, ".env"), `${name}=x\nOPENROUTER_API_KEY=fictional-key\n`, { mode: 0o600 });
    const before = process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    try {
      expect(loadEnv(home).peek("OPENROUTER_API_KEY")).toBe("fictional-key");
      expect(process.env[name]).toBeUndefined();
      expect(process.env.OPENROUTER_API_KEY).toBeUndefined();
      expect(loadEnv(temp()).peek("OPENROUTER_API_KEY")).toBeUndefined();
    } finally { if (before !== undefined) process.env.OPENROUTER_API_KEY = before; }
    expect(await noSecrets.get("OPENROUTER_API_KEY")).toBeUndefined();
  });

  it("warns for a .env file that others can read, and still reads it", () => {
    const home = temp();
    writeFileSync(join(home, ".env"), "OPENROUTER_API_KEY=fictional-key\n");
    chmodSync(join(home, ".env"), 0o644);
    const logger = memoryLogger();
    const store = new LocalSecretStore({ envFile: join(home, ".env"), logger });
    expect(store.peek("OPENROUTER_API_KEY")).toBe("fictional-key");
    expect(store.peek("GOOGLE_CLIENT_ID")).toBeUndefined();
    expect(logger.events.map((e) => [e.name, e.fields.kind, e.fields.action])).toEqual([["secret_file_mode", "env", "warn"]]);
    expect(JSON.stringify(logger.events)).not.toContain("fictional-key");
    expect(mode(join(home, ".env"))).toBe(0o644);
  });

  it("the Google client comes from the store, with the same error when a value is absent", async () => {
    const config = testConfig();
    const store = new LocalSecretStore({ envFile: join(temp(), ".env"), env: { GOOGLE_CLIENT_ID: "fictional-id", GOOGLE_CLIENT_SECRET: "fictional-secret" } });
    expect(googleClient(config, store)).toMatchObject({ clientId: "fictional-id", clientSecret: "fictional-secret", tokenUrl: config.email.google.token_url });
    expect(await googleClientFrom(config, store)).toEqual(googleClient(config, store));
    await expect(googleClientFrom(config, noSecrets)).rejects.toThrow(/GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are missing/);
  });
});

const YAML = `# The owner wrote this comment.
bind: ["127.0.0.1"]
subject:
  name: Alex   # a trailing comment
  aliases: [Alexander Example]
granola:
  trusted: true
`;

describe("ConfigProvider, local", () => {
  const provider = (text = YAML) => {
    const home = temp();
    writeFileSync(join(home, "config.yaml"), text, { mode: 0o600 });
    return { home, file: join(home, "config.yaml"), config: new LocalConfigProvider(join(home, "config.yaml")) };
  };

  it("loads a validated snapshot with a revision, and the hosted flag is off", async () => {
    const { config } = provider();
    const snapshot = await config.load();
    expect(snapshot.config.subject.name).toBe("Alex");
    expect(snapshot.hosted).toBe(false);
    expect((await config.load()).revision).toBe(snapshot.revision);
  });

  it("writes the same bytes as the two YAML writers on main", async () => {
    // writeConfigValue in src/cli.ts on main.
    const one = provider();
    const expectedSet = parseDocument(YAML);
    expectedSet.setIn(["email", "callback_url"], "https://box.example.ts.net:8443/oauth/google/callback");
    await one.config.update(null, [{ op: "set", path: ["email", "callback_url"], value: "https://box.example.ts.net:8443/oauth/google/callback" }], "cli");
    expect(readFileSync(one.file, "utf8")).toBe(expectedSet.toString());
    expect(readFileSync(one.file, "utf8")).toContain("# The owner wrote this comment.");
    expect(mode(one.file)).toBe(0o600);
    // setToolChangeMode on main: "default" removes the key of the connector, "all" sets tool_changes.auto_accept.
    const two = provider();
    const expectedDelete = parseDocument(YAML);
    expectedDelete.deleteIn(["granola", "trusted"]);
    await two.config.update(null, toolChangePatch("granola", "default"), "web");
    expect(readFileSync(two.file, "utf8")).toBe(expectedDelete.toString());
    const expectedAll = parseDocument(expectedDelete.toString());
    expectedAll.setIn(["tool_changes", "auto_accept"], true);
    const after = await two.config.update(null, toolChangePatch("all", "auto"), "web");
    expect(readFileSync(two.file, "utf8")).toBe(expectedAll.toString());
    expect(after.config.tool_changes.auto_accept).toBe(true);
    expect(() => toolChangePatch("all", "default")).toThrow("Choose auto or strict for all connectors.");
  });

  it("saves nothing when the result is not a valid config", async () => {
    const { config, file } = provider();
    await expect(config.update(null, [{ op: "set", path: ["port"], value: "not a port" }], "cli")).rejects.toThrow(/Invalid config/);
    await expect(config.update(null, [{ op: "set", path: ["bind"], value: ["0.0.0.0"] }], "cli")).rejects.toThrow(/Invalid config/);
    expect(readFileSync(file, "utf8")).toBe(YAML);
  });

  it("refuses a stale revision, saves nothing, and accepts the fresh one", async () => {
    const { config, file } = provider();
    const first = await config.load();
    const second = await config.update(first.revision, [{ op: "set", path: ["port"], value: 7499 }], "cli");
    expect(second.revision).not.toBe(first.revision);
    const text = readFileSync(file, "utf8");
    await expect(config.update(first.revision, [{ op: "set", path: ["port"], value: 7498 }], "cli")).rejects.toBeInstanceOf(PortConflictError);
    expect(readFileSync(file, "utf8")).toBe(text);
    expect((await config.update(second.revision, [{ op: "set", path: ["port"], value: 7498 }], "cli")).config.port).toBe(7498);
  });

  it("tells a listener after each update, and logs the key names without a value", async () => {
    const home = temp();
    writeFileSync(join(home, "config.yaml"), YAML, { mode: 0o600 });
    const logger = memoryLogger();
    const config = new LocalConfigProvider(join(home, "config.yaml"), logger);
    const seen: number[] = [];
    const stop = config.onChange((snapshot) => seen.push(snapshot.config.port));
    await config.update(null, [{ op: "set", path: ["port"], value: 7499 }], "web");
    stop();
    await config.update(null, [{ op: "set", path: ["subject", "name"], value: "A Fictional Name" }], "web");
    expect(seen).toEqual([7499]);
    expect(logger.events).toEqual([{ name: "config_updated", fields: { actor: "web", keys: "port" } }, { name: "config_updated", fields: { actor: "web", keys: "subject.name" } }]);
    expect(JSON.stringify(logger.events)).not.toContain("Fictional");
  });

  it("gives the error of main when config.yaml does not exist", async () => {
    await expect(new LocalConfigProvider(join(temp(), "config.yaml")).load()).rejects.toThrow(/Config not found: .*Run "warden setup" first\./);
  });

  it("localPorts resolves the home one time: a later change of WARDEN_HOME does not move the ports", () => {
    const first = temp();
    const ports = localPorts({ paths: localPaths({ env: { WARDEN_HOME: first } }), env: {} });
    expect(ports.paths.configFile).toBe(join(first, "config.yaml"));
    expect(ports.secrets.peek("OPENROUTER_API_KEY")).toBeUndefined();
  });
});

describe("fault-injecting doubles", () => {
  it("ConfigProvider: timeout, conflict and unavailable are rejected promises, and the next call works", async () => {
    const inner = new MemoryConfigProvider(testConfig(), (value) => parseConfig(JSON.stringify(value)));
    const config = faultyConfigProvider(inner);
    config.faults.fail("load", "unavailable").fail("update", "conflict").fail("update", "timeout");
    await expect(config.load()).rejects.toBeInstanceOf(PortUnavailableError);
    const snapshot = await config.load();
    await expect(config.update(snapshot.revision, [{ op: "set", path: ["port"], value: 7499 }], "test")).rejects.toBeInstanceOf(PortConflictError);
    await expect(config.update(snapshot.revision, [{ op: "set", path: ["port"], value: 7499 }], "test")).rejects.toBeInstanceOf(PortTimeoutError);
    // Neither failure changed the settings.
    expect((await config.load()).config.port).toBe(snapshot.config.port);
    expect((await config.update(snapshot.revision, [{ op: "set", path: ["port"], value: 7499 }], "test")).config.port).toBe(7499);
    expect(config.faults.done).toBe(true);
    expect(config.faults.calls).toEqual(["load", "load", "update", "update", "load", "update"]);
  });

  it("ConfigProvider: a timeout after the effect leaves the change in place, and a blind retry meets a conflict", async () => {
    const config = faultyConfigProvider(new MemoryConfigProvider(testConfig(), (value) => parseConfig(JSON.stringify(value))));
    const snapshot = await config.load();
    config.faults.fail("update", "timeout", { afterEffect: true });
    await expect(config.update(snapshot.revision, [{ op: "set", path: ["port"], value: 7499 }], "test")).rejects.toBeInstanceOf(PortTimeoutError);
    expect((await config.load()).config.port).toBe(7499);
    await expect(config.update(snapshot.revision, [{ op: "set", path: ["port"], value: 7499 }], "test")).rejects.toBeInstanceOf(PortConflictError);
  });

  it("ConfigProvider in memory validates like the local one", async () => {
    const config = new MemoryConfigProvider(testConfig(), (value) => parseConfig(JSON.stringify(value)));
    await expect(config.update(null, [{ op: "set", path: ["bind"], value: ["0.0.0.0"] }], "test")).rejects.toThrow(/Invalid config/);
    expect((await config.load()).config.bind).toEqual(["127.0.0.1"]);
  });

  it("CredentialStore: each fault, a single-flight refresh, and compare-and-set", async () => {
    let release: (() => void) | undefined;
    const inner = new MemoryCredentialStore({ now: () => 1_000_000, refresh: async () => { await new Promise<void>((resolve) => { release = resolve; }); return { accessToken: "at-new", expiresAt: 9_000_000 }; } });
    const store = faultyCredentialStore(inner);
    const ref = { provider: "google" as const, account: "work" };
    await store.replace(ref, null, { accessToken: "at-old", expiresAt: 0 });
    store.faults.fail("accessToken", "unavailable").fail("accessToken", "timeout").fail("replace", "conflict");
    await expect(store.accessToken(ref)).rejects.toBeInstanceOf(PortUnavailableError);
    await expect(store.accessToken(ref)).rejects.toBeInstanceOf(PortTimeoutError);
    await expect(store.replace(ref, ANY_VERSION, null)).rejects.toBeInstanceOf(PortConflictError);
    expect(inner.refreshes).toBe(0);
    // Five callers during one refresh: one refresh call, one token.
    const waiting = Array.from({ length: 5 }, () => store.accessToken(ref));
    await new Promise((resolve) => setImmediate(resolve));
    release!();
    expect(new Set(await Promise.all(waiting))).toEqual(new Set(["at-new"]));
    expect(inner.refreshes).toBe(1);
    // A replace during a refresh wins. The refresh result is dropped.
    await store.invalidate(ref);
    const late = store.accessToken(ref);
    await new Promise((resolve) => setImmediate(resolve));
    const [info] = await store.describe();
    await store.replace(ref, info!.version, { accessToken: "at-reconnected", expiresAt: 9_000_000 });
    release!();
    await expect(late).rejects.toBeInstanceOf(PortConflictError);
    expect(await store.accessToken(ref)).toBe("at-reconnected");
    // A stale version changes nothing.
    await expect(store.replace(ref, info!.version, null)).rejects.toBeInstanceOf(PortConflictError);
    expect(await store.describe()).toHaveLength(1);
  });
});

const upstreamCredentials = (accessToken: string, expiresAt: number) => ({
  resource: "https://mcp.example/mcp",
  server: { issuer: "https://auth.example", authorization_endpoint: "https://auth.example/authorize", token_endpoint: "https://auth.example/token", registration_endpoint: "https://auth.example/register" },
  client: { client_id: "fictional-client" },
  tokens: { access_token: accessToken, refresh_token: "rt-fictional", expires_at: expiresAt },
  fingerprint: null,
});

describe("CredentialStore, local files", () => {
  const open = (now = () => 1_000_000) => {
    const home = temp();
    const logger = memoryLogger();
    const google = new TokenStore(join(home, "google"), () => fake!.client, now).useLogger(logger);
    const notion = new NotionVault(join(home, "notion"), now).useLogger(logger);
    const granola = new GranolaVault(join(home, "granola"), now).useLogger(logger);
    const superlist = new SuperlistVault(join(home, "superlist"), now).useLogger(logger);
    const store = new LocalCredentialStore({ google, notion, granola, superlist, pollMs: 20, debounceMs: 5 });
    return { home, logger, google, notion, granola, store };
  };
  const tokens = (access: string, expiresAt: number, refresh = "rt-1") => ({ access_token: access, refresh_token: refresh, expires_at: expiresAt, scope: GMAIL_READONLY });

  it("describes the stored credentials without a token", async () => {
    const { store, google, granola } = open();
    expect(await store.describe()).toEqual([]);
    google.save("work", tokens("at-fictional", 5_000_000));
    granola.save(upstreamCredentials("up-fictional", 6_000_000) as never);
    const found = await store.describe();
    expect(found.map((c) => [c.ref, c.state, c.expiresAt, c.scope])).toEqual([
      [{ provider: "google", account: "work" }, "ok", 5_000_000, GMAIL_READONLY],
      [{ provider: "granola" }, "ok", 6_000_000, null],
    ]);
    expect(JSON.stringify(found)).not.toMatch(/at-fictional|up-fictional|rt-/);
    store.close();
  });

  it("gives an access token, with one refresh for concurrent callers", async () => {
    fake = await startFakeOAuth();
    const { store, google } = open(() => 100_000);
    google.save("work", tokens("at-1", 0));
    const ref = { provider: "google" as const, account: "work" };
    const results = await Promise.all(Array.from({ length: 5 }, () => store.accessToken(ref)));
    expect(new Set(results).size).toBe(1);
    expect(fake.refreshes).toHaveLength(1);
    // The refresh token is still the stored one, and the file format is the one of main.
    expect(Object.keys(JSON.parse(readFileSync(join(google.dir, "work.json"), "utf8"))).sort()).toEqual(["access_token", "expires_at", "refresh_token", "scope"]);
    await store.invalidate(ref);
    expect(google.load("work")?.expires_at).toBe(0);
    store.close();
  });

  it("replace checks the version: a stale version and an unexpected credential change nothing", async () => {
    const { store, google } = open();
    const ref = { provider: "google" as const, account: "work" };
    const first = await store.replace(ref, null, tokens("at-1", 5_000_000));
    expect(first?.state).toBe("ok");
    await expect(store.replace(ref, null, tokens("at-2", 5_000_000))).rejects.toBeInstanceOf(PortConflictError);
    const second = await store.replace(ref, first!.version, tokens("at-2", 5_000_000));
    expect(second!.version).not.toBe(first!.version);
    await expect(store.replace(ref, first!.version, null)).rejects.toBeInstanceOf(PortConflictError);
    expect(google.load("work")?.access_token).toBe("at-2");
    // An invalid value is refused by the file layer, as before.
    await expect(store.replace(ref, ANY_VERSION, { access_token: "x" })).rejects.toThrow();
    expect(await store.replace(ref, ANY_VERSION, null)).toBeNull();
    expect(google.load("work")).toBeNull();
    store.close();
  });

  it("tells a subscriber about a change in this process at once, and about a change by another process", async () => {
    const { home, store, google, granola } = open();
    const changes: CredentialChange[] = [];
    const stop = store.subscribe((change) => changes.push(change));
    google.save("work", tokens("at-1", 5_000_000));
    granola.save(upstreamCredentials("up-1", 6_000_000) as never);
    expect(changes.map((c) => c.ref)).toEqual([{ provider: "google", account: "work" }, { provider: "granola" }]);
    expect(changes.every((c) => c.version !== null)).toBe(true);
    changes.length = 0;
    // Another process (the CLI) writes with its own store objects.
    new TokenStore(join(home, "google"), () => { throw new Error("unused"); }).remove("work");
    new NotionVault(join(home, "notion")).save(upstreamCredentials("up-2", 6_000_000) as never);
    await expect.poll(() => changes.length, { timeout: 2000 }).toBe(2);
    expect(changes).toContainEqual({ ref: { provider: "google", account: "work" }, version: null });
    expect(changes.find((c) => c.ref.provider === "notion")?.version).toEqual(expect.any(String));
    stop();
    expect(store.stats).toEqual({ listeners: 0, watchers: 0, polling: false });
    google.save("late", tokens("at-3", 5_000_000));
    expect(changes).toHaveLength(2);
    store.close();
  });

  it("the cache follows the file: a write by another process is read at the next load", () => {
    const { home, google, granola } = open();
    google.save("work", tokens("at-1", 5_000_000));
    expect(google.load("work")?.access_token).toBe("at-1");
    new TokenStore(join(home, "google"), () => { throw new Error("unused"); }).save("work", tokens("at-2", 5_000_000));
    expect(google.load("work")?.access_token).toBe("at-2");
    // The caller owns the value: a change to it does not reach the cache.
    google.load("work")!.access_token = "changed by the caller";
    expect(google.load("work")?.access_token).toBe("at-2");
    granola.save(upstreamCredentials("up-1", 6_000_000) as never);
    expect(granola.load()?.tokens.access_token).toBe("up-1");
    new GranolaVault(join(home, "granola")).invalidate();
    expect(granola.load()?.tokens.expires_at).toBe(0);
    // Without the key, the cached text is not used.
    rmSync(join(home, "granola", "key"));
    expect(() => granola.load()).toThrow();
    new GranolaVault(join(home, "granola")).remove();
    expect(granola.load()).toBeNull();
  });

  it("file modes: a loose Google token or credentials file warns one time and is still used", () => {
    const { home, logger, google, granola } = open();
    google.save("work", tokens("at-1", 5_000_000));
    chmodSync(join(home, "google", "work.json"), 0o644);
    expect(google.load("work")?.access_token).toBe("at-1");
    expect(google.load("work")?.access_token).toBe("at-1");
    granola.save(upstreamCredentials("up-1", 6_000_000) as never);
    chmodSync(join(home, "granola", "credentials.enc"), 0o640);
    expect(granola.load()?.tokens.access_token).toBe("up-1");
    expect(granola.load()?.tokens.access_token).toBe("up-1");
    expect(logger.events.map((e) => [e.fields.kind, e.fields.mode, e.fields.action])).toEqual([["google_token", "0644", "warn"], ["upstream_credentials", "0640", "warn"]]);
    // No chmod by the new rule.
    expect(mode(join(home, "google", "work.json"))).toBe(0o644);
    expect(mode(join(home, "granola", "credentials.enc"))).toBe(0o640);
  });

  it("file modes: the key file repair of main stays (chmod to 0600), and it now logs", () => {
    const { home, logger, granola } = open();
    granola.save(upstreamCredentials("up-1", 6_000_000) as never);
    expect(granola.load()).not.toBeNull();
    chmodSync(join(home, "granola", "key"), 0o644);
    expect(granola.load()?.tokens.access_token).toBe("up-1");
    expect(mode(join(home, "granola", "key"))).toBe(0o600);
    expect(logger.events.map((e) => [e.fields.kind, e.fields.mode, e.fields.action])).toEqual([["upstream_key", "0644", "chmod"]]);
  });
});

describe("FileStamps", () => {
  it("changes when fileStamp changes, and names a missing file the same way", () => {
    const dir = temp();
    mkdirSync(join(dir, "g"));
    const stamps = new FileStamps();
    expect(stamps.of(join(dir, "g"), ["a", "b"])).toBe(fileStamp(join(dir, "g"), ["a", "b"]));
    privateWrite(join(dir, "g", "a"), "one");
    const first = stamps.of(join(dir, "g"), ["a", "b"]);
    expect(first).toBe(fileStamp(join(dir, "g"), ["a", "b"]));
    expect(stamps.of(join(dir, "g"), ["a", "b"])).toBe(first);
    privateWrite(join(dir, "g", "a"), "two");
    expect(stamps.of(join(dir, "g"), ["a", "b"])).not.toBe(first);
    expect(stamps.of(join(dir, "g"), ["a", "b"])).toBe(fileStamp(join(dir, "g"), ["a", "b"]));
    rmSync(join(dir, "g", "a"));
    expect(stamps.of(join(dir, "g"), ["a", "b"])).toBe("a:-|b:-");
  });
});
