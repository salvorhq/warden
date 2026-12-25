import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { beforeAll, expect, it } from "vitest";

beforeAll(() => {
  if (!existsSync("dist/cli/ui.js")) throw new Error("The CLI preview needs dist/cli/ui.js. Run npm run build first.");
});

it.each(["setup", "doctor", "help", "audit"])("uses truecolor for the %s preview unless --plain is set", scene => {
  const preview = (tz: string, ...args: string[]) => execFileSync(process.execPath, ["scripts/preview-cli.mjs", scene, ...args], {
    encoding: "utf8", env: { ...process.env, TZ: tz, NO_COLOR: "1", FORCE_COLOR: "0", TERM: "dumb", LC_ALL: "C" },
  });
  const color = preview("America/New_York");
  const plain = preview("Asia/Tokyo", "--plain");
  expect(color).toContain("\x1b[38;2;212;162;89m");
  expect(plain).not.toContain("\x1b");
  expect(plain).toBe(stripVTControlCharacters(color));
  if (scene === "doctor") {
    expect(plain).toContain("Full Disk Access steps → warden doctor --fix");
    expect(plain).toContain("System Settings > Privacy & Security");
  }
});
