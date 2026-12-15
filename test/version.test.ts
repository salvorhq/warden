import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { WARDEN_VERSION } from "../src/version.js";

test("the version constant matches package.json", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  expect(WARDEN_VERSION).toBe(pkg.version);
  expect(WARDEN_VERSION.startsWith("0.1.")).toBe(true);
});
