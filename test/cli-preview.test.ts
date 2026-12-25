import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { beforeAll, expect, it } from "vitest";

beforeAll(() => {
  if (!existsSync("dist/cli/ui.js")) throw new Error("The CLI preview needs dist/cli/ui.js. Run npm run build first.");
});

it.each(["setup", "doctor", "help", "audit", "approve", "connect", "status", "lists", "details"])("uses truecolor for the %s preview unless --plain is set", scene => {
  const preview = (tz: string, ...args: string[]) => execFileSync(process.execPath, ["scripts/preview-cli.mjs", scene, ...args], {
    encoding: "utf8", env: { ...process.env, TZ: tz, NO_COLOR: "1", FORCE_COLOR: "0", TERM: "dumb", LC_ALL: "C" },
  });
  const color = preview("America/New_York");
  const plain = preview("Asia/Tokyo", "--plain");
  expect(color).toContain("\x1b[38;2;212;162;89m");
  expect(plain).not.toContain("\x1b");
  expect(plain).toBe(stripVTControlCharacters(color));
  // --plain strips the colors from a simulated color terminal. It does not simulate NO_COLOR.
  expect(plain).not.toMatch(/^(?:│)?  [✓!✗·] (?:ok|warn|FAIL|info)\b/m);
  const badges: Record<string, string[]> = {
    setup: ["│  ✓ gmail alex", "│  ! drive alex"],
    doctor: ["  ✓ warden", "  ! drive work", "  ✗ notion", "  · whatsapp"],
    audit: ["  · #98", "  ! #100", "  ✓ #101", "  ✗ #103"],
    approve: ["  · vault://work/address", "  ✓ Allowed 2 items"],
    connect: ["  ✓ Created agent codex"],
    status: ["  ✓ Server", "  ! Server"],
    lists: ["  ✓ work", "  ! home", "  · codex"],
    details: ["  ✗ Cannot read", "  ! Decision saved", "  ✓ Created agent codex"],
  };
  for (const badge of badges[scene] ?? []) expect(plain).toContain(badge);
  if (scene === "approve" || scene === "connect") {
    expect(color).not.toMatch(/\x1b\[(?![\d;]+m)/);
    expect(plain).not.toMatch(/[\u2013\u2014]|wdn_/);
    for (const line of plain.split("\n")) expect(line.length, line).toBeLessThanOrEqual(80);
    const expected = scene === "approve" ? ["Pending approvals (2)", "Enter inspect", "warden approval show", "Allow this request once? [y/N]", "Allowed 2 items"]
      : ["Choose an integration", "WhatsApp", "Choose an agent", "Created agent codex", "[mcp_servers.warden]"];
    for (const label of expected) expect(plain).toContain(label);
  }
  if (scene === "doctor") {
    expect(plain).toContain("Full Disk Access steps → warden doctor --fix");
    expect(plain).toContain("System Settings > Privacy & Security");
  }
});
