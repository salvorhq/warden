import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertLegacyKept, funnelPublicPort, mergeFunnelFile, parseFunnelFile, readFunnelFile, saveFunnelFile } from "../src/funnel-setup.js";

// setup rewrites funnel.json. Every test uses its own temp WARDEN_HOME and a fake DNS name; nothing calls Tailscale.
let home: string;
let path: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "warden-funnel-setup-")); path = join(home, "funnel.json"); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const owned = { port: 443, dns: "warden-new.example.ts.net", upstreamPort: 7499 };
const retired = { port: 7411, upstreamPort: 7410, upstreamAgent: "funnel", publicOrigin: "https://warden-old.example.ts.net", legacyToken: false };
const write = (value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
const onDisk = () => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

/** The setup.mjs path from read to write, without Tailscale, tokens or launchd. */
function rerunSetup(flag?: string, next = owned) {
  const old = readFunnelFile(path);
  const port = funnelPublicPort(old, flag);
  saveFunnelFile(path, mergeFunnelFile(old, { ...next, port }));
}

describe("setup keeps keys that it does not own", () => {
  it("keeps legacyToken: false on a re-run", () => {
    write(retired);
    rerunSetup();
    expect(onDisk().legacyToken).toBe(false);
    expect((statSync(path).mode & 0o777)).toBe(0o600);
  });

  it("keeps unknown keys, including publicOrigins, while the owned keys update", () => {
    write({ ...retired, publicOrigins: ["https://warden-old.example.ts.net", "https://gaia.example.com"], extra: 1 });
    rerunSetup();
    expect(onDisk()).toEqual({
      port: 7411, upstreamPort: 7499, upstreamAgent: "funnel", publicOrigin: "https://warden-new.example.ts.net",
      legacyToken: false, publicOrigins: ["https://warden-old.example.ts.net", "https://gaia.example.com"], extra: 1,
    });
  });

  it("does not invent legacyToken on a first setup", () => {
    rerunSetup("8443");
    expect(onDisk()).toEqual({ port: 7411, upstreamPort: 7499, upstreamAgent: "funnel", publicOrigin: "https://warden-new.example.ts.net:8443" });
    expect(mergeFunnelFile({}, owned)).not.toHaveProperty("legacyToken");
  });

  it("leaves a missing legacyToken missing, so the shared token stays in the default", () => {
    const { legacyToken: _, ...open } = retired;
    write(open);
    rerunSetup();
    expect(onDisk()).not.toHaveProperty("legacyToken");
  });

  it("keeps legacyToken: true as the owner wrote it", () => {
    write({ ...retired, legacyToken: true });
    rerunSetup();
    expect(onDisk().legacyToken).toBe(true);
  });
});

describe("setup still updates the keys that it owns", () => {
  it("takes the port from the saved publicOrigin and rebuilds publicOrigin from the new DNS name", () => {
    write({ ...retired, publicOrigin: "https://warden-old.example.ts.net:10000" });
    rerunSetup();
    expect(onDisk().publicOrigin).toBe("https://warden-new.example.ts.net:10000");
  });

  it("lets --funnel-port override the saved port", () => {
    write({ ...retired, publicOrigin: "https://warden-old.example.ts.net:10000" });
    rerunSetup("443");
    expect(onDisk().publicOrigin).toBe("https://warden-new.example.ts.net");
  });

  it("keeps a saved proxy port and upstream agent, and sets upstreamPort from config", () => {
    write({ ...retired, port: 7600, upstreamAgent: "grokbot-funnel", upstreamPort: 1 });
    rerunSetup();
    expect(onDisk()).toMatchObject({ port: 7600, upstreamAgent: "grokbot-funnel", upstreamPort: 7499 });
  });

  it("uses 7411 and funnel when no file exists", () => {
    expect(mergeFunnelFile(undefined, owned)).toMatchObject({ port: 7411, upstreamAgent: "funnel" });
  });

  it("refuses a port that Funnel does not support", () => {
    expect(() => funnelPublicPort(undefined, "8080")).toThrow("Funnel supports ports 443, 8443, and 10000.");
  });
});

describe("setup fails closed", () => {
  it("refuses a write that drops or changes legacyToken: false, and leaves the file as it was", () => {
    write(retired);
    const before = readFileSync(path, "utf8");
    const { legacyToken: _, ...dropped } = retired;
    expect(() => saveFunnelFile(path, dropped)).toThrow("Setup refuses to turn the shared Funnel token back on.");
    expect(() => saveFunnelFile(path, { ...retired, legacyToken: true })).toThrow("Setup refuses to turn the shared Funnel token back on.");
    expect(() => saveFunnelFile(path, { ...retired, legacyToken: "false" })).toThrow("Setup refuses to turn the shared Funnel token back on.");
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("checks the merged object too", () => {
    expect(() => assertLegacyKept({ legacyToken: false }, {})).toThrow("Setup refuses to turn the shared Funnel token back on.");
    expect(() => assertLegacyKept({}, {})).not.toThrow();
    expect(() => assertLegacyKept(undefined, {})).not.toThrow();
  });

  it.each(["[]", "null", "1", '"text"', "true"])("refuses funnel.json that is not a JSON object: %s", text => {
    writeFileSync(path, text);
    expect(() => readFunnelFile(path)).toThrow("funnel.json must be a JSON object.");
    expect(() => parseFunnelFile(text)).toThrow("funnel.json must be a JSON object.");
  });

  it("refuses funnel.json that is not JSON", () => {
    writeFileSync(path, "{ legacyToken: false");
    expect(() => rerunSetup()).toThrow();
    expect(readFileSync(path, "utf8")).toBe("{ legacyToken: false");
  });
});
