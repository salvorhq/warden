import { closeSync, constants, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isBridgeFile, isTokenFile } from "../bridge/local/device.js";
import { parseConfig, WHATSAPP_DB_RELATIVE } from "../config.js";
import { localPaths } from "../ports/paths.js";
import { isWebhookFile } from "../runtime/webhooks.js";
import { clientFiles } from "./mcp-scan.js";
import { codexHome, stat, type System } from "./ports.js";

const contains = (dir: string, path: string) => path === dir || path.startsWith(dir + "/");

type Identity = { dev: number; ino: number };
const same = (a: Identity, b?: Identity) => a.dev === b?.dev && a.ino === b.ino;
const target = (path: string) => statSync(path, { throwIfNoEntry: false });

// Check both the given path and the parents of its real target. Either can pass through dir.
function ancestor(dir: Identity, path: string): boolean {
  function walk(current: string): boolean {
    for (;;) {
      if (same(dir, target(current))) return true;
      const parent = dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  }
  return walk(path) || (!!target(path) && walk(realpathSync.native(path)));
}

// Other uninstall steps can reach the same folder through a different path.
export function insideFolder(dir: string, path: string): boolean {
  const folder = target(dir);
  return !!folder?.isDirectory() && ancestor(folder, path);
}

function unsafe(s: System, dir: string): boolean {
  const parents = [".config", ".local", "Library", ".claude", ".codex"].map(name => join(s.home, name));
  parents.push(codexHome(s));
  if (s.env.XDG_CONFIG_HOME) parents.push(s.env.XDG_CONFIG_HOME);
  const protectedPaths = [s.home, s.layout.root, join(s.home, WHATSAPP_DB_RELATIVE),
    ...clientFiles(s).map(([, path]) => path)];
  if (dir.split("/").filter(Boolean).length < 2 || resolve(dir) !== dir) return true;
  if (parents.includes(dir) || protectedPaths.some(path => contains(dir, path))) return true;
  const folder = target(dir);
  if (!folder?.isDirectory()) return false;
  const real = realpathSync.native(dir);
  const home = realpathSync.native(s.home);
  return real.split("/").filter(Boolean).length < 2
    || parents.some(path => same(folder, target(path)))
    || ancestor(folder, s.home) || ancestor(folder, s.layout.root)
    || ancestor(folder, dirname(join(s.home, WHATSAPP_DB_RELATIVE)))
    || protectedPaths.some(path => contains(real, path.replace(s.home + "/", home + "/")));
}

interface Entry extends Identity {
  name: string;
  kind: "file" | "directory" | "link";
}

function entryAt(path: string, name: string): Entry | undefined {
  const item = stat(path);
  if (!item) return;
  const kind = item.isDirectory() ? "directory" : item.isFile() ? "file" : item.isSymbolicLink() ? "link" : undefined;
  if (kind) return { name, dev: item.dev, ino: item.ino, kind };
}

// Check nested mounts as well. Never descend into a link.
function sameDeviceTree(path: string, dev: number, databases: Identity[]): boolean {
  const folder = stat(path);
  if (!folder?.isDirectory() || folder.dev !== dev) return false;
  return readdirSync(path, { withFileTypes: true }).every(child => {
    const file = join(path, child.name);
    if (child.isDirectory()) return sameDeviceTree(file, dev, databases);
    if (!databases.length) return true;
    const item = stat(file);
    return !!item && item.dev === dev && !databases.some(db => same(db, item));
  });
}

function readDataFile(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { return readFileSync(fd, "utf8"); }
  finally { closeSync(fd); }
}

function databasePaths(s: System, value: string) {
  // Warden passes db_path to SQLite literally, even when it starts with "~/".
  const paths = new Map<string, string>();
  paths.set(resolve(s.layout.root, value), "service");
  const shell = resolve(value);
  if (!paths.has(shell)) paths.set(shell, "shell");
  if (value.startsWith("~/")) paths.set(join(s.home, value.slice(2)), "home expansion only");
  return [...paths].map(([path, source]) => ({ path, source }));
}

// Normalize the parent only. A path through a linked parent can also name an entry under WARDEN_HOME.
function databaseLocation(path: string) {
  const parent = dirname(path);
  return stat(parent) ? join(realpathSync.native(parent), basename(path)) : path;
}

const BRIDGE = "bridge";
const WEBHOOKS = "webhooks";
/** The folders in which Warden removes only its own files. */
const OWN_FILES: Readonly<Record<string, (name: string) => boolean>> = { [BRIDGE]: isBridgeFile, [WEBHOOKS]: isWebhookFile };
/** The entries of such a folder: the files that Warden wrote, with their identities, and the names of all other entries. */
function ownEntries(dir: string, folder: string): { approved: Entry[]; unknown: string[] } {
  const items = readdirSync(dir, { withFileTypes: true });
  const known = items.filter(item => item.isFile() && (OWN_FILES[folder]!(item.name) || item.name === ".DS_Store"));
  return {
    approved: known.flatMap(item => entryAt(join(dir, item.name), item.name) ?? []).filter(item => item.kind === "file"),
    unknown: items.filter(item => !known.includes(item)).map(item => join(folder, item.name)).sort(),
  };
}

/**
 * Removes only the approved files, and then the folder when it is empty. An entry that came after the inspection stays, and it
 * keeps the folder. The token goes first, so a start that comes now finds no device. The locks go last.
 */
function removeOwn(dir: string, folder: Entry, approved: Entry[]): void {
  const order = ({ name }: Entry) => isTokenFile(name) ? 0 : name.includes(".lock") ? 2 : 1;
  for (const item of [...approved].sort((a, b) => order(a) - order(b))) {
    const path = join(dir, item.name);
    if (!isDeepStrictEqual(entryAt(dir, folder.name), folder)) throw new DataChangedError();
    const now = entryAt(path, item.name);
    if (now && !isDeepStrictEqual(now, item)) throw new DataChangedError();
    if (now) unlinkSync(path);
  }
  try { rmdirSync(dir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error;
    const { unknown } = ownEntries(dir, folder.name);
    throw unknown.length ? new SharedFolderError(unknown) : new DataChangedError();
  }
}

function dataEntries(s: System, names: string[], dev: number, databases: string[], copies: Set<string>) {
  const p = localPaths({ env: { WARDEN_HOME: s.layout.data }, packageRoot: s.layout.root });
  const sidecars = ["-wal", "-shm", "-journal"];
  // The bridge runs only on macOS.
  const bridge = s.platform === "darwin";
  const files = new Set([
    p.configFile, p.envFile, p.db, ...sidecars.map(ext => p.db + ext),
    ...Object.values(p.web), ...Object.values(p.funnel), ...Object.values(p.memory), p.signingIdentity,
    "reboot-baseline.json", "reboot-report.json", "funnel-watchdog.json", "whatsapp-reader.json",
  ].map(path => basename(path)));
  const dirs = new Set([
    p.tokensDir, p.googleDir, p.upstreamDir("granola"), p.upstreamDir("notion"), p.upstreamDir("superlist"), p.upstreamDir("beeper"),
    p.webhooksDir, ...(bridge ? [BRIDGE] : []), p.runDir, p.binDir, p.logsDir, p.temp, p.pkg.kind === "package" ? dirname(p.readerBuildDir) : "build",
  ].map(path => basename(path)));
  // Legacy token files use AGENT_ID from ports/paths.ts.
  const knownFile = (name: string) => files.has(name) || /^[a-z0-9][a-z0-9_-]{0,63}-token$/.test(name);
  const candidates: Entry[] = [];
  const unknown: string[] = [];
  const kept: string[] = [];
  const remove: Entry[] = [];
  let approved: Entry[] = [];
  let webhooks: Entry[] = [];
  // Check all top-level names and types before descending into any directory.
  for (const name of names) {
    const item = entryAt(join(p.home, name), name);
    if ((copies.has(name) && item?.kind === "directory") || (name === ".DS_Store" && item?.kind !== "file")) {
      kept.push(name);
      continue;
    }
    const tempFor = /^(.+)\.[a-f0-9]{16}\.tmp$/.exec(name)?.[1];
    if (item && (
      (item.kind === "file" && (knownFile(name) || (tempFor && knownFile(tempFor)) || name === ".DS_Store")) ||
      (item.kind === "link" && (dirs.has(name) || (files.has(name) && !name.endsWith("-token")))) ||
      (item.kind === "directory" && dirs.has(name))
    )) {
      const inside = (bridge && name === BRIDGE || name === WEBHOOKS) && item.kind === "directory" ? ownEntries(join(p.home, name), name) : undefined;
      if (name === WEBHOOKS) webhooks = inside?.approved ?? webhooks;
      else approved = inside?.approved ?? approved;
      if (inside?.unknown.length) unknown.push(...inside.unknown);
      else candidates.push(item);
    } else unknown.push(name);
  }
  if (unknown.length) return { remove, kept, unknown, approved, webhooks };

  const real = realpathSync.native(p.home);
  const dbPaths = new Set(databases.flatMap(db => [db, databaseLocation(db)]));
  const protectedPaths = [...dbPaths].flatMap(path => [path, ...sidecars.map(ext => path + ext)]);
  const identities = protectedPaths.flatMap(path => target(path) ?? []);
  for (const item of candidates) {
    const path = join(p.home, item.name);
    if (!identities.some(db => same(db, item))
      && (item.kind !== "directory" || sameDeviceTree(path, dev, identities))
      && !protectedPaths.some(db => contains(path, db) || contains(join(real, item.name), db))) {
      remove.push(item);
    } else kept.push(item.name);
  }
  // Keep the config until every other removal succeeds so a retry can recognize the folder.
  remove.sort((a, b) => Number(a.name === "config.yaml") - Number(b.name === "config.yaml"));
  return { remove, kept, unknown, approved, webhooks };
}

interface Data {
  action: "keep" | "none" | "refuse" | "unlink" | "remove";
  reason?: string;
  databases?: ReturnType<typeof databasePaths>;
  entries?: ReturnType<typeof dataEntries>;
  copies?: Set<string>;
  dev?: number;
  whatsapp?: string;
  target?: string;
  funnel?: string;
  reader?: boolean;
  inode?: number;
}

export function inspectData(s: System, keep: boolean): Data {
  const { data, reader } = s.layout;
  const info: Data = { action: keep ? "keep" : "refuse" };
  if (unsafe(s, data)) return { ...info, reason: "unsafe path" };
  const entry = stat(data);
  if (!entry) return { action: "none" };
  info.inode = entry.ino;
  info.dev = entry.dev;
  if (entry.isSymbolicLink()) return { ...info, action: keep ? "keep" : "unlink", target: readlinkSync(data) };
  if (!entry.isDirectory()) return { ...info, reason: "not a directory" };
  const names = readdirSync(data).sort();
  if (!names.length) return { action: "none" };
  if (!names.includes("config.yaml")) {
    return { ...info, reason: "no valid Warden config.yaml, so this folder is not recognized as a Warden data folder" };
  }
  const config = join(data, "config.yaml");
  if (!stat(config)?.isFile()) {
    return { ...info, reason: "cannot verify config.yaml as a regular file with that exact name" };
  }
  let parsed;
  try { parsed = parseConfig(readDataFile(config)); }
  catch { return { ...info, reason: "cannot verify config.yaml against the current Warden schema" }; }
  // Migration moves pre-existing user files here. Never remove these folders.
  info.copies = new Set(names.filter(name => /^pre-migrate-.+$/s.test(name) && stat(join(data, name))?.isDirectory()));
  try {
    if (parsed.db_path) info.databases = databasePaths(s, parsed.db_path);
    const whatsapp = parsed.whatsapp.db_path;
    if (whatsapp) {
      info.whatsapp = whatsapp.startsWith("~/") ? join(s.home, whatsapp.slice(2)) : resolve(whatsapp);
      // Resolve only the parent, never open or stat the WhatsApp database.
      const candidates = [info.whatsapp];
      if (!whatsapp.startsWith("~/")) candidates.push(resolve(s.layout.root, whatsapp));
      const real = realpathSync.native(data);
      if (candidates.some(path => contains(data, path) || contains(real, databaseLocation(path))
        || ancestor(entry, dirname(path)))) {
        return { ...info, reason: "contains the WhatsApp database" };
      }
    }
  } catch { return { ...info, reason: "cannot check the database paths in config.yaml" }; }
  info.reader = names.includes("bin") && stat(join(data, "bin"))?.isDirectory() && stat(reader)?.isFile();
  const funnel = join(data, "funnel.json");
  if (names.includes("funnel.json")) {
    info.funnel = "Check your Tailscale Funnel entry and turn it off by hand.";
    if (stat(funnel)?.isFile()) {
      try {
        const origin = new URL(JSON.parse(readDataFile(funnel)).publicOrigin);
        if (origin.protocol === "https:") info.funnel = `tailscale funnel --https=${origin.port || "443"} off`;
      } catch { /* Keep the general reminder. */ }
    }
  }
  if (keep) return info;
  info.entries = dataEntries(s, names, entry.dev, info.databases?.map(db => db.path) ?? [], info.copies);
  if (info.entries.unknown.length) return { ...info, reason: "the data folder is shared" };
  return { ...info, action: "remove" };
}

export class SharedFolderError extends Error {
  constructor(readonly names: string[]) {
    super("The data folder is shared.");
  }
}

export class DataChangedError extends Error {}

export class DataEntryError extends Error {
  constructor(readonly entry: string, cause: unknown) {
    super("Could not remove data entry.", { cause });
  }
}

export function removeData(s: System, plan: Data): void {
  const dir = s.layout.data;
  const current = inspectData(s, false);
  if (current.entries?.unknown.length) throw new SharedFolderError(current.entries.unknown);
  if (current.action !== plan.action || current.inode !== plan.inode || current.dev !== plan.dev
    || current.target !== plan.target || !isDeepStrictEqual(current.databases, plan.databases)
    || !isDeepStrictEqual(current.copies, plan.copies)
    || !isDeepStrictEqual(current.entries?.kept, plan.entries?.kept)) throw new DataChangedError();
  if (current.action === "unlink") return unlinkSync(dir);
  if (current.action !== "remove" || !plan.entries || !current.entries) return;

  // SQLite can remove its sidecars when the service stops. Never add or replace a planned entry.
  const planned = new Map(plan.entries.remove.map(item => [item.name, item]));
  for (const item of current.entries.remove) {
    if (!isDeepStrictEqual(planned.get(item.name), item)) throw new DataChangedError();
  }
  // The bridge changes its other files until it stops. A token that is not in the plan is the one of a new pair, so it stays.
  const tokens = plan.entries.approved.filter(item => isTokenFile(item.name));
  if (current.entries.approved.some(item => isTokenFile(item.name) && !tokens.some(token => isDeepStrictEqual(token, item)))) throw new DataChangedError();
  // A webhook key that is not in the plan is new, so it stays.
  const keys = plan.entries.webhooks;
  if (current.entries.webhooks.some(item => !keys.some(key => isDeepStrictEqual(key, item)))) throw new DataChangedError();
  const checkFolder = () => {
    const folder = stat(dir);
    if (!folder?.isDirectory() || folder.dev !== plan.dev || folder.ino !== plan.inode) {
      throw new DataChangedError();
    }
  };
  for (const item of current.entries.remove) {
    checkFolder();
    const path = join(dir, item.name);
    try {
      if (!isDeepStrictEqual(entryAt(path, item.name), item)) throw new DataChangedError();
      // The approved files come from the inspection above, which compared the ones with a token with the plan.
      if (item.kind === "directory" && item.name === BRIDGE) removeOwn(path, item, current.entries.approved);
      else if (item.kind === "directory" && item.name === WEBHOOKS) removeOwn(path, item, current.entries.webhooks);
      else if (item.kind === "directory") rmSync(path, { recursive: true });
      else unlinkSync(path);
    } catch (error) {
      if (error instanceof DataChangedError || error instanceof SharedFolderError) throw error;
      throw new DataEntryError(item.name, error);
    }
  }
  checkFolder();
  if (!plan.entries.kept.length) rmdirSync(dir);
}

function tempKind(s: System, path: string, name: string) {
  const pack = /^warden-pack-[A-Za-z0-9]{6}$/.test(name);
  if (!pack && !/^warden-(install|pacman)-[A-Za-z0-9]{6}$/.test(name)) return;
  const entry = stat(path);
  if (entry?.uid !== s.uid || !(pack ? entry.isDirectory() : entry.isFile())) return;
  return { path, name, pack, inode: entry.ino };
}

export function tempFiles(s: System, data: Data) {
  const files = [];
  const seen = new Set<string>();
  const root = s.layout.data;
  const realRoot = stat(root)?.isDirectory() ? realpathSync.native(root) : root;
  const protectedPaths = [root, realRoot, ...(data.databases ?? []).map(db => db.path), data.whatsapp];
  for (const dir of [s.env.TMPDIR, s.systemTemp]) {
    if (!dir || !stat(dir)) continue;
    const real = realpathSync.native(dir);
    if (seen.has(real) || contains(realRoot, real) || contains(root, resolve(dir))) continue;
    seen.add(real);
    for (const name of readdirSync(dir)) {
      const path = resolve(dir, name);
      const item = tempKind(s, path, name);
      if (!item) continue;
      const canonical = join(real, name);
      if (protectedPaths.some(p => p && (contains(path, p) || contains(canonical, p)))) continue;
      if (item.pack && unsafe(s, path)) continue;
      files.push(item);
    }
  }
  return files;
}

export function removeTemp(s: System, file: ReturnType<typeof tempFiles>[number]): void {
  if (tempKind(s, file.path, file.name)?.inode !== file.inode) throw new Error("Temp file changed.");
  if (file.pack && unsafe(s, file.path)) throw new Error("Unsafe temp directory.");
  if (file.pack) rmSync(file.path, { recursive: true });
  else unlinkSync(file.path);
}
