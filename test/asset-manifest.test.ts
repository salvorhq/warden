import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AssetManifest } from "../src/ports/assets.js";
import { assetUrl, DiskAssetManifest, staticFiles } from "../src/web/assets.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("DiskAssetManifest (hosted plan S6)", () => {
  it("gives the same names, URLs, types and bytes as staticFiles() for the package folder", () => {
    const manifest: AssetManifest = new DiskAssetManifest();
    const files = staticFiles();
    expect(manifest.names().sort()).toEqual([...files.keys()].sort());
    for (const [name, file] of files) {
      expect(manifest.url(name)).toBe(assetUrl(name));
      const asset = manifest.get(name)!;
      expect(asset.type).toBe(file.type);
      expect(asset.version).toBe(file.version);
      expect(Buffer.from(asset.bytes()).equals(file.body)).toBe(true);
    }
  });

  it("knows no name outside the list, so no path reaches the disk", () => {
    const manifest = new DiskAssetManifest();
    for (const name of ["../package.json", "app.css/../app.js", "toString", "__proto__", "missing.svg"]) expect(manifest.get(name)).toBeUndefined();
    expect(() => manifest.url("missing.svg")).toThrow("Unknown static file");
  });

  it("keeps its state on the instance: two folders give two manifests", () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-assets-"));
    dirs.push(dir);
    const files = staticFiles();
    for (const [name, file] of files) writeFileSync(join(dir, name), name === "manrope-latin.woff2" ? Buffer.from("fictional font") : name === "app.css" ? readCss() : file.body);
    const other = new DiskAssetManifest(dir);
    expect(other.get("manrope-latin.woff2")!.version).not.toBe(files.get("manrope-latin.woff2")!.version);
    // app.css names the font with the version of its own folder.
    expect(Buffer.from(other.get("app.css")!.bytes()).toString("utf8")).toContain(other.url("manrope-latin.woff2"));
    expect(new DiskAssetManifest().get("favicon.svg")!.version).toBe(files.get("favicon.svg")!.version);
  });
});

/** The app.css source, with the /static/ names and without the versions that staticFiles() added. */
function readCss(): Buffer {
  return Buffer.from(staticFiles().get("app.css")!.body.toString("utf8").replace(/\?v=[A-Za-z0-9_-]+/g, ""));
}

describe("StaticAsset.bytes()", () => {
  it("returns a copy: a caller that changes the bytes does not change the shared file", () => {
    const manifest = new DiskAssetManifest();
    const before = Buffer.from(staticFiles().get("favicon.svg")!.body);
    const first = manifest.get("favicon.svg")!.bytes();
    first.fill(0);
    expect(Buffer.from(manifest.get("favicon.svg")!.bytes()).equals(before)).toBe(true);
    expect(staticFiles().get("favicon.svg")!.body.equals(before)).toBe(true);
    expect(manifest.get("favicon.svg")!.bytes()).not.toBe(manifest.get("favicon.svg")!.bytes());
  });
});

it("keeps dark text and a gold border on every gold hover state", () => {
  const css = readCss().toString();
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  for (const selector of ["main a.gold:hover", ".button.gold:hover", "button.gold:hover"]) {
    const rule = rules.findLast(([, selectors]) => selectors!.split(",").some((s) => s.trim() === selector));
    expect(rule?.[2], selector).toMatch(/(?:^|;)\s*color:\s*#201a10\s*;/);
    expect(rule?.[2], selector).toMatch(/border-color:\s*#d7b97e\s*;/);
  }
});
