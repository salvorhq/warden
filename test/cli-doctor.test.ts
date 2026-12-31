import { chmodSync, copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A Linux computer with a fake systemd. Then every status has one sure source: warden (ok or fail), linger (ok or warn),
// the accounts (warn) and WhatsApp (info). Nothing here calls launchctl, systemctl or loginctl.
const system = vi.hoisted(() => ({ activity: "active" as "active" | "inactive", linger: true }));
vi.mock("node:os", async (actual) => ({ ...await actual<typeof import("node:os")>(), platform: () => "linux" }));
vi.mock("../src/setup/services.js", async (actual) => ({ ...await actual<typeof import("../src/setup/services.js")>(),
  systemdOwnership: () => "ours", systemdActivity: () => system.activity, lingerEnabled: () => system.linger }));

import { open } from "../src/cli/shared.js";
import { initHome, runCli } from "../src/cli.js";
import { createUi } from "../src/cli/ui.js";
import { paths } from "../src/setup/paths.js";
import { runInteractiveSetup } from "../src/setup/interactive.js";
import type { StepId } from "../src/setup/plan.js";
import { openDiagnosticDb } from "../src/db.js";
import { GranolaVault } from "../src/granola/credentials.js";
import { NotionVault } from "../src/notion/credentials.js";
import { loadConfig } from "../src/config.js";
import { purposeCheckRecorder } from "../src/runtime/purpose-check-file.js";
import { FakeTerminal } from "./helpers/terminal.js";

interface Report { status: string; counts: Record<string, number>; checks: { source: string; status: string; detail: string; fix?: string }[] }
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "warden-doctor-"));
  vi.stubEnv("WARDEN_HOME", home);
  Object.assign(system, { activity: "active", linger: true });
  initHome({ name: "Alex", noTailscale: true }, { out: () => {}, err: () => {} });
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

/** The terminal has colors, so an escape code in the output would show. */
async function doctor(...words: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  let screen = "";
  const ui = createUi({ stream: { write: (s) => { screen += s; }, isTTY: true }, env: { FORCE_COLOR: "3", TERM: "xterm-256color" } });
  const code = await runCli(["doctor", ...words], { out: (s) => out.push(s), err: (s) => err.push(s), ui });
  return { code, text: out.join("\n"), err: err.join("\n"), screen };
}

describe("warden doctor --json", () => {
  it("gives the status, the counts and each check, and no escape code", async () => {
    system.linger = false;
    const { code, text, err, screen } = await doctor("--json");
    const report = JSON.parse(text) as Report;
    expect(Object.keys(report)).toEqual(["status", "counts", "checks"]);
    expect(report.status).toBe("warn");
    expect(report.counts).toEqual({ ok: 2, info: 1, warn: 6, fail: 0 });
    expect(report.checks.map((c) => [c.source, c.status])).toEqual([["warden", "ok"], ["linger", "warn"], ["google", "warn"], ["google-tools", "ok"], ["granola", "warn"], ["notion", "warn"], ["superlist", "warn"], ["beeper", "warn"], ["whatsapp", "info"]]);
    for (const check of report.checks) {
      expect(Object.keys(check).filter((k) => !["source", "status", "detail", "fix"].includes(k))).toEqual([]);
      expect(check.detail).toMatch(/\S/);
      expect(Boolean(check.fix)).toBe(check.status === "warn");
    }
    expect(text + err + screen).not.toContain("\x1b");
    // A warning is not a failure.
    expect(code).toBe(0);
  });

  it("exits with 1 for a failure, with ok, warn, info and fail in one report", async () => {
    system.activity = "inactive";
    const { code, text } = await doctor("--json");
    const report = JSON.parse(text) as Report;
    expect(report).toMatchObject({ status: "fail", counts: { ok: 2, info: 1, warn: 5, fail: 1 } });
    expect(report.checks[0]).toEqual({ source: "warden", status: "fail", detail: "the server does not run", fix: "warden service start" });
    expect(code).toBe(1);
  });

  it("takes the source before or after --json", async () => {
    const before = await doctor("google", "--json");
    const after = await doctor("--json", "google");
    expect(after).toEqual(before);
    expect((JSON.parse(after.text) as Report).checks.map((c) => c.source)).toEqual(["google", "google-tools"]);
    expect(after.code).toBe(0);
  });

  it("reports the Google tools one time with and without an account, and no scope", async () => {
    const row = { source: "google-tools", status: "ok", detail: "listed for every agent (calls report a missing scope or a sign-in that needs reconnect)" };
    const rows = async () => (JSON.parse((await doctor("google", "--json")).text) as Report).checks.filter((c) => c.source === "google-tools");
    expect(await rows()).toEqual([row]);
    const { app } = open();
    try {
      for (const id of ["home", "work"]) app.emailAccounts.add(id, `${id}@example.com`, "api");
      app.emailAccounts.setStatus("home", "needs_reconnect");
      expect(await rows()).toEqual([row]);
    } finally { app.close(); }
  });

  it("reports ok for one healthy part, and refuses an unknown source", async () => {
    expect(JSON.parse((await doctor("service", "--json")).text)).toMatchObject({ status: "ok", counts: { ok: 2, info: 0, warn: 0, fail: 0 } });
    const unknown = await doctor("--json", "gmail");
    expect(unknown.code).toBe(1);
    expect(unknown.text).toBe("");
  });
});

describe("the purpose check in doctor", () => {
  const record = (result: Parameters<ReturnType<typeof purposeCheckRecorder>>[0], at = "2026-11-14T08:12:00.000Z") =>
    purposeCheckRecorder(paths.purposeCheck(), () => undefined, () => new Date(at))(result);
  const rows = async (...words: string[]) => (JSON.parse((await doctor("--json", ...words)).text) as Report).checks.filter((c) => c.source === "purpose-check");

  it("says that no check has run yet, in the full report only", async () => {
    const line = "The purpose check: no check has run yet.";
    expect((await doctor()).text).toContain(line);
    expect((await doctor("service")).text).not.toContain(line);
    expect((await doctor("--fix")).text).not.toContain(line);
    expect(await rows()).toEqual([]);
  });

  it("reports a failure with the reason, the times and the fix, then ok after a success, with no network call", async () => {
    vi.stubEnv("TZ", "UTC");
    const network = vi.spyOn(globalThis, "fetch");
    try {
      record({ ok: false, reason: "key_expired" });
      record({ ok: false, reason: "key_expired" }, "2026-12-29T17:05:00.000Z");
      const row = { source: "purpose-check", status: "warn", detail: "failing since Nov 14, 2026, 8:12 AM: the OpenRouter API key expired. Last check: Dec 29, 2026, 5:05 PM",
        fix: `Update OPENROUTER_API_KEY in ${paths.env()}, then run warden service restart.` };
      const { code, text } = await doctor("--json");
      const report = JSON.parse(text) as Report;
      expect(code).toBe(0);
      expect(report.checks.map((c) => c.source).slice(0, 4)).toEqual(["warden", "linger", "purpose-check", "google"]);
      expect(report.checks[2]).toEqual(row);
      expect(stripVTControlCharacters((await doctor()).text)).toMatch(/Service & System[^]*purpose-check +failing since[^]*Integrations/);
      expect((await doctor("--fix")).text).toContain("OPENROUTER_API_KEY");
      expect(await rows("service")).toEqual([]);
      record({ ok: false, reason: "out_of_credit" });
      expect((await rows())[0]!.fix).toContain("Add credit");
      expect((await rows())[0]!.fix).toContain("budget limit");
      record({ ok: false, reason: "request_refused" });
      expect((await rows())[0]!.fix).toContain("budget limits");
      record({ ok: true });
      expect(await rows()).toEqual([{ source: "purpose-check", status: "ok", detail: "the last check succeeded (Nov 14, 2026, 8:12 AM)" }]);
      expect(network).not.toHaveBeenCalled();
    } finally { network.mockRestore(); }
  });

  it("warns about a state that it cannot read", async () => {
    record({ ok: true });
    truncateSync(paths.purposeCheck(), 1);
    expect(await rows()).toEqual([expect.objectContaining({ status: "warn", detail: "cannot read the recorded state", fix: expect.stringContaining(paths.purposeCheck()) })]);
  });
});

describe("setup checks", () => {
  it("creates no database with --skip home when there is none", async () => {
    const db = paths.db(loadConfig());
    for (const suffix of ["", "-wal", "-shm"]) rmSync(db + suffix, { force: true });
    for (const defaults of [true, false]) {
      const terminal = new FakeTerminal([]);
      const code = await runInteractiveSetup({ repo: "", home, packaged: true, skip: new Set<StepId>(["home", "services"]), defaults, input: terminal.input, output: terminal,
        env: { TERM: "xterm-256color" }, system: { fullName: () => "Ann", username: "ann", platform: "linux", connect: { remote: false } } });
      expect(code).toBe(0);
      expect(terminal.text).toContain("The data folder is not set up yet.");
      expect(terminal.text).toContain("it does not exist yet");
      expect(existsSync(db)).toBe(false);
    }
  });
});

describe("doctor guide", () => {
  it("shows steps for warnings and failures in either flag order without applying them", async () => {
    system.activity = "inactive";
    system.linger = false;
    const before = await doctor("service", "--json");
    const guide = await doctor("--fix", "service");
    expect(guide.code).toBe(1);
    expect(guide.text).toContain("warden service start");
    expect(guide.text).toContain("sudo loginctl enable-linger");
    expect(guide.text).not.toContain("google");
    expect((await doctor("service", "--fix")).text).toBe(guide.text);
    expect(await doctor("--fix", "service", "--json")).toEqual(before);
    expect(await doctor("--json", "--fix")).toEqual(await doctor("--json"));
  });

  it("prints one line when there are no fixes and rejects unknown sources", async () => {
    for (const source of ["service", "whatsapp"]) {
      expect(await doctor(source, "--fix")).toMatchObject({ code: 0, text: "No checks need a fix." });
    }
    expect((await doctor("--fix", "unknown")).code).toBe(1);
  });

  it("reads closed and active databases without creating files or changing the database", async () => {
    const path = paths.db(loadConfig());
    const before = readdirSync(home);
    const stat = statSync(path);
    expect((await doctor("--fix", "google")).text).toContain("warden google connect");
    expect(readdirSync(home)).toEqual(before);
    expect(statSync(path).ctimeMs).toBe(stat.ctimeMs);
    const { app } = open();
    try {
      app.emailAccounts.add("demo", "alex@example.com", "api");
      expect((await doctor("google", "--fix")).text).toContain("warden google reconsent");
    } finally { app.close(); }
  });

  it("reads a committed account from a leftover WAL without a shared memory index", async () => {
    const path = paths.db(loadConfig());
    const copy = join(home, "snapshot.db");
    const { app } = open();
    try {
      app.db.pragma("wal_checkpoint(TRUNCATE)");
      app.emailAccounts.add("demo", "alex@example.com", "api");
      for (const suffix of ["", "-wal"]) copyFileSync(path + suffix, copy + suffix);
    } finally { app.close(); }
    const db = await openDiagnosticDb(copy);
    try {
      expect(db?.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
      expect(db?.prepare("SELECT id FROM email_accounts").all()).toEqual([{ id: "demo" }]);
    } finally { db?.close(); }
  });

  it.each(["empty", "newer"])("reports a Google failure and continues when the database is %s", async kind => {
    const path = paths.db(loadConfig());
    if (kind === "empty") truncateSync(path, 0);
    else {
      const { app } = open();
      try { app.db.exec("UPDATE schema_version SET version = 9999"); } finally { app.close(); }
      await expect(openDiagnosticDb(path)).rejects.toThrow(/newer than supported/);
    }
    const result = await doctor("--fix", "--json");
    expect(result.code).toBe(1);
    expect(result.err).toBe("");
    const report = JSON.parse(result.text) as Report;
    expect(report.checks.filter(row => row.source === "google")).toEqual([
      expect.objectContaining({ status: "fail", detail: "cannot read Google accounts from the database" }),
    ]);
    expect(report.checks.map(row => row.source)).toEqual(["warden", "linger", "google", "granola", "notion", "superlist", "beeper", "whatsapp"]);
    const guide = await doctor("--fix");
    expect(stripVTControlCharacters(guide.text)).toContain("  ✗ google\n");
    expect(guide.text).toContain("warden notion connect");
  });

  it.each([0o600, 0o644])("matches doctor for both connected sources without changing key mode %i", async mode => {
    const account = {
      resource: "https://example.test/mcp",
      server: { issuer: "https://example.test", authorization_endpoint: "/auth", token_endpoint: "/token", registration_endpoint: "/reg", scopes_supported: [] },
      client: { client_id: "demo", client_secret: null, redirect_uri: "http://127.0.0.1:1/callback" },
      tokens: { access_token: "fixture", refresh_token: "fixture", expires_at: Date.now() + 3600000 },
      fingerprint: { all: "fixture", tools: {} },
    };
    new GranolaVault(paths.upstreamDir("granola")).save(account);
    new NotionVault(paths.upstreamDir("notion")).save({ ...account, workspace: null, review: null });
    const sources = ["notion", "granola"] as const;
    const keys = sources.map(source => join(paths.upstreamDir(source), "key"));
    for (const key of keys) chmodSync(key, mode);
    const guide = await doctor("--fix", "--json");
    for (const key of keys) expect(statSync(key).mode & 0o777).toBe(mode);
    const report = JSON.parse(guide.text) as Report;
    for (const source of sources) expect(report.checks).toContainEqual({ source, status: "ok", detail: "connected" });
    expect(guide).toEqual(await doctor("--json"));
    for (const key of keys) expect(statSync(key).mode & 0o777).toBe(0o600);
  });

  it.each([["C", "xterm", "x"], ["en_US.UTF-8", "linux", "x"], ["en_US.UTF-8", "xterm", "✗"]])(
    "uses the pipe locale %s and TERM %s even with forced color", async (locale, term, glyph) => {
      vi.stubEnv("LC_ALL", locale);
      vi.stubEnv("TERM", term);
      vi.stubEnv("FORCE_COLOR", "3");
      system.activity = "inactive";
      const lines: string[] = [];
      const write = (s: string) => lines.push(s);
      const ui = createUi({ stream: { isTTY: false, write } });
      expect(await runCli(["doctor", "service", "--fix"], { out: write, err: write, ui })).toBe(1);
      expect(lines.join("\n")).toContain(glyph + " FAIL warden");
      expect(lines.join("\n")).not.toContain("\x1b");
    });

  it("does not create a missing database", async () => {
    const path = paths.db(loadConfig());
    rmSync(path);
    expect((await doctor("--fix")).text).toContain("warden google connect");
    expect(existsSync(path)).toBe(false);
  });

  it.each([
    [true, { NO_COLOR: "1", FORCE_COLOR: "3" }],
    [true, { TERM: "dumb", FORCE_COLOR: "3" }],
    [false, { FORCE_COLOR: "3" }],
    [false, {}],
  ] as const)("keeps help and doctor free of escape codes with tty=%s and %o", async (isTTY, env) => {
    system.activity = "inactive";
    for (const argv of [["--help"], ["doctor", "service"], ["doctor", "--fix", "service"]]) {
      const lines: string[] = [];
      const write = (s: string) => lines.push(s);
      const ui = createUi({ stream: { isTTY, write }, env });
      expect(await runCli(argv, { out: write, err: write, ui })).toBe(argv[0] === "doctor" ? 1 : 0);
      expect(lines.join("\n")).not.toContain("\x1b");
      if (argv[0] !== "doctor") continue;
      if (!isTTY && argv[1] === "service") {
        expect(lines[0]).toBe("FAIL  warden  the server does not run");
        expect(lines[1]).toBe("              fix: warden service start");
      } else {
        expect(lines.join("\n")).toMatch(/^  [✗x] FAIL warden/m);
      }
    }
  });
});
