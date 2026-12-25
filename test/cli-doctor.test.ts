import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A Linux computer with a fake systemd. Then every status has one sure source: warden (ok or fail), linger (ok or warn),
// the accounts (warn) and WhatsApp (info). Nothing here calls launchctl, systemctl or loginctl.
const system = vi.hoisted(() => ({ activity: "active" as "active" | "inactive", linger: true }));
vi.mock("node:os", async (actual) => ({ ...await actual<typeof import("node:os")>(), platform: () => "linux" }));
vi.mock("../src/setup/services.js", async (actual) => ({ ...await actual<typeof import("../src/setup/services.js")>(),
  systemdOwnership: () => "ours", systemdActivity: () => system.activity, lingerEnabled: () => system.linger }));

import { initHome, runCli } from "../src/cli.js";
import { createUi } from "../src/cli/ui.js";
import { paths } from "../src/setup/paths.js";
import { runInteractiveSetup } from "../src/setup/interactive.js";
import type { StepId } from "../src/setup/plan.js";
import { loadConfig } from "../src/config.js";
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
    expect(report.counts).toEqual({ ok: 1, info: 1, warn: 4, fail: 0 });
    expect(report.checks.map((c) => [c.source, c.status])).toEqual([["warden", "ok"], ["linger", "warn"], ["google", "warn"], ["granola", "warn"], ["notion", "warn"], ["whatsapp", "info"]]);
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
    expect(report).toMatchObject({ status: "fail", counts: { ok: 1, info: 1, warn: 3, fail: 1 } });
    expect(report.checks[0]).toEqual({ source: "warden", status: "fail", detail: "the server does not run", fix: "warden service start" });
    expect(code).toBe(1);
  });

  it("takes the source before or after --json", async () => {
    const before = await doctor("google", "--json");
    const after = await doctor("--json", "google");
    expect(after).toEqual(before);
    expect((JSON.parse(after.text) as Report).checks.map((c) => c.source)).toEqual(["google"]);
    expect(after.code).toBe(0);
  });

  it("reports ok for one healthy part, and refuses an unknown source", async () => {
    expect(JSON.parse((await doctor("service", "--json")).text)).toMatchObject({ status: "ok", counts: { ok: 2, info: 0, warn: 0, fail: 0 } });
    const unknown = await doctor("--json", "gmail");
    expect(unknown.code).toBe(1);
    expect(unknown.text).toBe("");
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
