import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type App } from "../../src/app.js";
import { loadEnv } from "../../src/config.js";
import { openDb } from "../../src/db.js";
import { extractText, queueState, TEXT_DEFAULTS } from "../../src/extract/run.js";
import { GMAIL_READONLY } from "../../src/google/oauth.js";
import { FakeApprover, StubResolver, testConfig } from "../helpers.js";

/**
 * Two-context test (refactor plan, section 2.13 and Phase 2). Two Warden contexts in one process, each with its own
 * temp home, must not share state. The hosted runtime is still one process per tenant. This test proves the ports,
 * not the hosted threat model.
 *
 * Phase 2 removed the three process globals that this file named: wardenHome() at call time, loadEnv() that wrote
 * process.env, and the module counters of the extractor. Each test below was an expected failure before Phase 2.
 */
const saved = process.env.WARDEN_HOME;
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const undo of cleanup.splice(0).reverse()) undo();
  process.env.WARDEN_HOME = saved;
});

interface Context { home: string; app: App }

/** Opens one context the way a process edge does today: it sets WARDEN_HOME, then builds the app. */
function openContextAt(name: string): Context {
  const home = mkdtempSync(join(tmpdir(), `warden-two-${name}-`));
  process.env.WARDEN_HOME = home;
  const app = buildApp(testConfig(), openDb(join(home, "warden.db")), new StubResolver({ "vault://person/dob": { relevance: 0.9, purposeFit: 0.9 } }));
  cleanup.push(() => { app.close(); rmSync(home, { recursive: true, force: true }); });
  return { home, app };
}

function twoContexts(): { a: Context; b: Context } {
  const a = openContextAt("a");
  const b = openContextAt("b");
  // From here on, the process global WARDEN_HOME names the home of B.
  return { a, b };
}

describe("two contexts in one process", () => {
  it("agents, rules, vault values, pending requests and audit entries stay in their own context", async () => {
    const { a, b } = twoContexts();
    const agent = a.app.agents.add("agent-a").agent;
    a.app.rules.setOwnerRule("agent-a", "vault://person/dob", "ask");
    a.app.vault.set("person_dob", "1980-02-29");
    const pending = await a.app.warden.requestData({ agent, approver: new FakeApprover("elicitation") }, { resource: "vault://person/dob", purpose: "A fictional form" });
    expect(pending.pending).not.toBeNull();

    expect(a.app.agents.list().map((row) => row.id)).toEqual(["agent-a"]);
    expect(b.app.agents.list()).toEqual([]);
    expect(b.app.rules.list()).toEqual([]);
    expect(b.app.pending.get(pending.pending!.request_id)).toBeUndefined();
    expect(a.app.audit.tail(100).length).toBeGreaterThan(0);
    expect(b.app.audit.tail(100)).toEqual([]);
    expect(JSON.stringify(b.app.vault.list())).not.toContain("1980-02-29");
    // The token of an agent in A opens nothing in B.
    const { token } = a.app.agents.add("agent-a2");
    expect(a.app.agents.verify(token)?.id).toBe("agent-a2");
    expect(b.app.agents.verify(token)).toBeFalsy();
  });

  it("the Google, Notion and Granola credential folders are fixed when the context opens", () => {
    const { a, b } = twoContexts();
    expect(a.app.googleTokens.dir).toBe(join(a.home, "google"));
    expect(b.app.googleTokens.dir).toBe(join(b.home, "google"));
    a.app.googleTokens.save("work", { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 3_600_000, scope: GMAIL_READONLY });
    expect(a.app.googleTokens.load("work")).not.toBeNull();
    expect(b.app.googleTokens.load("work")).toBeNull();
    expect(a.app.notionStatus().state).toBe("not_connected");
    expect(b.app.granolaStatus().state).toBe("not_connected");
  });

  // Before Phase 2: wardenHome() in src/config.ts read process.env.WARDEN_HOME at each call, so context A looked in
  // the home that was set last (the home of B). Now each context holds a Paths value from the time it opened.
  it("a path that is read at call time stays in its own context", () => {
    const { a, b } = twoContexts();
    mkdirSync(join(a.home, "bin"), { recursive: true });
    writeFileSync(join(a.home, "bin", "warden-whatsapp-reader"), "fictional reader\n");
    expect(b.app.whatsappSetUp()).toBe(false);
    expect(a.app.whatsappSetUp()).toBe(true);
  });

  // Before Phase 2: loadEnv() in src/config.ts copied the .env file of one home into process.env. Now it returns a
  // SecretStore for that home and writes no process global.
  it("the secrets of one home are not visible to the other context", async () => {
    const { a, b } = twoContexts();
    const name = "WARDEN_TWO_CONTEXT_FICTIONAL_VALUE";
    cleanup.push(() => { delete process.env[name]; });
    writeFileSync(join(a.home, ".env"), `${name}=only-for-context-a\nGOOGLE_CLIENT_ID=fictional-id-of-a\n`, { mode: 0o600 });
    const secretsOfA = loadEnv(a.home);
    // Context B has no .env file. A value that context B can read came from context A.
    expect(process.env[name]).toBeUndefined();
    expect(process.env.GOOGLE_CLIENT_ID).toBeUndefined();
    expect(await secretsOfA.get("GOOGLE_CLIENT_ID")).toBe("fictional-id-of-a");
    expect(await loadEnv(b.home).get("GOOGLE_CLIENT_ID")).toBeUndefined();
  });

  // Before Phase 2: the module counters "running" and "waiting" in src/extract/run.ts, and "running" in
  // src/extract/transcribe.ts. Two long jobs of one context filled the two extractor slots of the whole process.
  // Now each context has its own slots (app.extract), and its attachment service uses them.
  it("a busy extractor in one context does not make the other context busy", async () => {
    const { a, b } = twoContexts();
    expect(a.app.extract.text).not.toBe(b.app.extract.text);
    expect(a.app.extract.voice).not.toBe(b.app.extract.voice);
    const children: EventEmitter[] = [];
    const worker = (finish: boolean) => (() => {
      const stdout = new EventEmitter();
      const child = Object.assign(new EventEmitter(), {
        pid: undefined, exitCode: null as number | null, signalCode: null, stdout,
        // A worker that ends at once with a fictional text, or one that never ends until the test stops it.
        stdin: { on: () => {}, end: () => { if (finish) setImmediate(() => { stdout.emit("data", Buffer.from(JSON.stringify({ ok: true, text: "fictional b", truncated: false }))); child.exitCode = 0; child.emit("close", 0); }); } },
        kill: () => { child.exitCode = 1; child.emit("close", 1); return true; },
      });
      children.push(child);
      return child;
    }) as never;
    const limits = { ...TEXT_DEFAULTS, sandbox: false, maxQueue: 0, timeoutMs: 60_000 };
    const before = queueState();
    // Context A starts two long jobs.
    const jobs = [0, 1].map((n) => extractText("text/plain", Buffer.from(`fictional a${n}`), limits, { spawn: worker(false), slots: a.app.extract.text }));
    await new Promise((resolve) => setImmediate(resolve));
    try {
      expect(a.app.extract.text.state).toEqual({ running: 2, waiting: 0 });
      // The jobs of a context do not count against the callers that have no context.
      expect(queueState()).toEqual(before);
      // Context A is full: its own third job is busy.
      expect((await extractText("text/plain", Buffer.from("fictional a3"), limits, { spawn: worker(true), slots: a.app.extract.text })).status).toBe("busy");
      // Context B asks for one small file. It must not see "busy" because of context A.
      const other = await extractText("text/plain", Buffer.from("fictional b"), limits, { spawn: worker(true), slots: b.app.extract.text });
      expect(other).toMatchObject({ status: "ok", text: "fictional b" });
      expect(b.app.extract.text.state).toEqual({ running: 0, waiting: 0 });
    } finally {
      for (const child of children) (child as unknown as { kill(): boolean }).kill();
      await Promise.all(jobs);
    }
    expect(a.app.extract.text.state).toEqual({ running: 0, waiting: 0 });
  });
});
