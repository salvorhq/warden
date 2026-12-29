import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AssetManifest, StaticAsset } from "../ports/assets.js";
import type { AssetUrls } from "./asset-urls.js";
import { packagePaths } from "../ports/paths.js";

/** The only files under /static/. A name outside this list is a 404, so no path reaches the disk. */
const TYPES: Record<string, string> = {
  "app.css": "text/css; charset=utf-8",
  "app.js": "text/javascript; charset=utf-8",
  "favicon.svg": "image/svg+xml",
  "JetBrainsMono-OFL.txt": "text/plain; charset=utf-8",
  "manrope-OFL.txt": "text/plain; charset=utf-8",
  "jetbrains-mono-latin.woff2": "font/woff2",
  "manrope-latin.woff2": "font/woff2",
  "mascot.svg": "image/svg+xml",
  "salvor-mark.svg": "image/svg+xml",
  "v3-chevron.svg": "image/svg+xml",
  "v3-claude.svg": "image/svg+xml",
  "v3-codex.svg": "image/svg+xml",
  "v3-grok.svg": "image/svg+xml",
  "v3-gmail.svg": "image/svg+xml",
  "v3-calendar.svg": "image/svg+xml",
  "v3-drive.svg": "image/svg+xml",
  "v3-notion.svg": "image/svg+xml",
  "v3-whatsapp.svg": "image/svg+xml",
  "v3-granola.svg": "image/svg+xml",
  "v3-beeper.svg": "image/svg+xml; charset=utf-8",
  "v3-superlist.png": "image/png",
  "v3-github.svg": "image/svg+xml",
  "v3-slack.svg": "image/svg+xml",
  "v3-vault.svg": "image/svg+xml",
  "grain.svg": "image/svg+xml",
  "gmail-simple.svg": "image/svg+xml",
  "whatsapp-simple.svg": "image/svg+xml",
  "notion-simple.svg": "image/svg+xml",
  "googlecalendar-simple.svg": "image/svg+xml",
  "googledrive-simple.svg": "image/svg+xml",
  "granola.svg": "image/svg+xml",
  "claude-official.svg": "image/svg+xml",
  "openai-official.svg": "image/svg+xml",
  "grok-official.svg": "image/svg+xml",
  "unica-one-latin.woff2": "font/woff2",
  "chakra-petch-latin.woff2": "font/woff2",
  "asimovian-latin.woff2": "font/woff2",
};

export interface StaticFile {
  body: Buffer;
  type: string;
  /** A content hash. A URL with ?v=<version> names exactly these bytes, so the browser may cache it. */
  version: string;
}

let files: Map<string, StaticFile> | undefined;

const hash = (body: Buffer) => createHash("sha256").update(body).digest("base64url").slice(0, 12);

/** Reads the files once, on first use. app.css names other files as /static/<name>; each gets its ?v= version. */
export function staticFiles(): Map<string, StaticFile> {
  if (files) return files;
  // web/assets/ in the package. The Paths port finds it from src/ (tsx) and from dist/ (tsc).
  files = loadStaticFiles(packagePaths().webAssetsDir);
  return files;
}

/** Reads and hashes the files of one folder. app.css names other files as /static/<name>; each gets its ?v= version. */
function loadStaticFiles(dir: string): Map<string, StaticFile> {
  const loaded = new Map<string, StaticFile>();
  for (const [name, type] of Object.entries(TYPES)) {
    if (name === "app.css") continue;
    const body = readFileSync(join(dir, name));
    loaded.set(name, { body, type, version: hash(body) });
  }
  const css = Buffer.from(readFileSync(join(dir, "app.css"), "utf8").replace(/\/static\/([a-z0-9.-]+)/g, (_, name: string) => {
    const file = loaded.get(name);
    if (!file) throw new Error(`app.css names an unknown static file: ${name}`);
    return `/static/${name}?v=${file.version}`;
  }));
  loaded.set("app.css", { body: css, type: TYPES["app.css"]!, version: hash(css) });
  return loaded;
}

/**
 * The default AssetManifest (hosted plan v3, item S6): the files of a folder, read and hashed at first use. The
 * state is on the instance. The default folder is web/assets/ in the package, the same files as staticFiles().
 */
export class DiskAssetManifest implements AssetManifest {
  private loaded: Map<string, StaticFile> | undefined;
  constructor(private readonly dir: string = packagePaths().webAssetsDir) {}

  private files(): Map<string, StaticFile> {
    return this.loaded ??= loadStaticFiles(this.dir);
  }

  url(name: string): string {
    const file = this.files().get(name);
    if (!file) throw new Error(`Unknown static file: ${name}`);
    return `/static/${name}?v=${file.version}`;
  }

  get(name: string): StaticAsset | undefined {
    const file = Object.hasOwn(TYPES, name) ? this.files().get(name) : undefined;
    return file && { type: file.type, version: file.version, bytes: () => new Uint8Array(file.body) };
  }

  names(): string[] {
    return [...this.files().keys()];
  }
}

export function assetUrl(name: string): string {
  const file = staticFiles().get(name);
  if (!file) throw new Error(`Unknown static file: ${name}`);
  return `/static/${name}?v=${file.version}`;
}

/** The URLs of the package files, for the pages that a caller renders without its own AssetManifest. */
export const packageAssetUrls: AssetUrls = Object.freeze({ url: assetUrl });
