import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const script = fileURLToPath(new URL("../scripts/check-funnel.mjs", import.meta.url));
let home: string;

beforeEach(() => { home = mkdtempSync(join(tmpdir(), "warden-check-funnel-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

it("check-public refuses the retired shared token before DNS or curl", () => {
  // The hostname is reserved (.invalid): a DNS lookup would fail with a different error.
  writeFileSync(join(home, "funnel.json"), JSON.stringify({ publicOrigin: "https://warden.invalid", legacyToken: false }));
  const result = spawnSync(process.execPath, [script], { env: { ...process.env, WARDEN_HOME: home }, encoding: "utf8", timeout: 10_000 });
  expect(result.stderr.trim()).toBe("The shared Funnel token is retired. Use --agent <id>.");
  expect(result.stdout).toBe("");
  expect(result.status).toBe(1);
});
