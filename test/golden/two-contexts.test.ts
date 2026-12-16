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
 * The tests marked it.fails fail today. Each names the process global that breaks it. Phase 2 removes these globals.
 * When one starts to pass, vitest reports it: change it.fails to it.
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

  // Global: wardenHome() in src/config.ts reads process.env.WARDEN_HOME at each call (34 call sites).
  // readerPath() uses it at call time, so context A looks in the home that was set last (the home of B).
  // The same global breaks tokenPath() (src/token-files.ts), webTokenPath() and webSessionPaths() (src/web/auth.ts),
  // dbPath() and whatsappSocketPath() (src/config.ts), and the memory key and machine id paths (src/memory/).
  it.fails("a path that is read at call time stays in its own context (global: wardenHome() and process.env.WARDEN_HOME)", () => {
    const { a, b } = twoContexts();
    mkdirSync(join(a.home, "bin"), { recursive: true });
    writeFileSync(join(a.home, "bin", "warden-whatsapp-reader"), "fictional reader\n");
    expect(b.app.whatsappSetUp()).toBe(false);
    expect(a.app.whatsappSetUp()).toBe(true);
  });

  // Global: loadEnv() in src/config.ts copies the .env file of one home into process.env. Every context in the
  // process then reads the same values (the resolver key, the Google client id and secret in src/google/oauth.ts).
  it.fails("the secrets of one home are not visible to the other context (global: loadEnv() writes process.env)", () => {
    const { a } = twoContexts();
    const name = "WARDEN_TWO_CONTEXT_FICTIONAL_VALUE";
    cleanup.push(() => { delete process.env[name]; });
    writeFileSync(join(a.home, ".env"), `${name}=only-for-context-a\n`, { mode: 0o600 });
    loadEnv(a.home);
    // Context B has no .env file. A value that context B can read came from context A.
    expect(process.env[name]).toBeUndefined();
  });

  // Global: the module counters "running" and "waiting" in src/extract/run.ts (line 157). extractText takes no
  // context, so two long jobs of one context fill the two extractor slots of the whole process.
  // The same shape: "running" in src/extract/transcribe.ts (line 122).
  it.fails("a busy extractor in one context does not make the other context busy (global: module counters in src/extract/run.ts)", async () => {
    const children: EventEmitter[] = [];
    /** A worker that never ends until the test stops it. */
    const hang = (() => {
      const child = Object.assign(new EventEmitter(), {
        pid: undefined, exitCode: null as number | null, signalCode: null, stdout: new EventEmitter(),
        stdin: { on: () => {}, end: () => {} },
        kill: () => { child.exitCode = 1; child.emit("close", 1); return true; },
      });
      children.push(child);
      return child;
    }) as never;
    const limits = { ...TEXT_DEFAULTS, sandbox: false, maxQueue: 0, timeoutMs: 60_000 };
    const before = queueState();
    // Context A starts two long jobs.
    const jobs = [extractText("text/plain", Buffer.from("fictional a1"), limits, { spawn: hang }), extractText("text/plain", Buffer.from("fictional a2"), limits, { spawn: hang })];
    await new Promise((resolve) => setImmediate(resolve));
    try {
      expect(queueState().running).toBe(before.running + 2);
      // Context B asks for one small file. It must not see "busy" because of context A.
      const other = await extractText("text/plain", Buffer.from("fictional b"), limits, { spawn: hang });
      expect(other.status).not.toBe("busy");
    } finally {
      for (const child of children) (child as unknown as { kill(): boolean }).kill();
      await Promise.all(jobs);
    }
  });
});
