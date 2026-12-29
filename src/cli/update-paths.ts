/** The folders that warden update deletes or replaces must never hold the data of Warden. */
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse } from "yaml";
import { localPaths } from "../ports/paths.js";

/** The real path. The part that does not exist yet stays as it is. */
export function canonical(path: string): string {
  const rest: string[] = [];
  for (let at = resolve(path); ; at = dirname(at)) {
    try { return join(realpathSync.native(at), ...rest); }
    catch { if (at === dirname(at)) return join(at, ...rest); }
    rest.unshift(basename(at));
  }
}

/**
 * Go to a path as the system does: follow each link first, and only then apply "..". visited: every place on the way. end: the last one.
 * A link in a folder can also lead out of it.
 */
export function walk(path: string): { visited: string[]; end: string } {
  const visited: string[] = [];
  // The next name is the last one in the list. So a long path needs no new copy of the list for each name.
  const todo = path.split("/").filter(Boolean).reverse();
  let at = "/";
  let missing = false;
  for (let links = 0; todo.length;) {
    const name = todo.pop()!;
    if (name === ".") continue;
    if (name === "..") { at = dirname(at); continue; }
    at = at === "/" ? `/${name}` : `${at}/${name}`;
    visited.push(at);
    // Behind a place that does not exist, no later part of the path can be a link.
    if (missing) continue;
    let link: string;
    try { link = readlinkSync(at); }
    catch (error) { missing = (error as NodeJS.ErrnoException).code === "ENOENT"; continue; }
    if (++links > 40) break;
    todo.push(...link.split("/").filter(Boolean).reverse());
    at = isAbsolute(link) ? "/" : dirname(at);
  }
  return { visited, end: at };
}

/**
 * Every absolute path that a path in a folder can mean. A process that starts in a linked folder is in the folder behind the link, so ".."
 * leads to the parent of that one. Node.js removes ".." from the text of a path before it follows a link, and the system does not.
 * The last one is the path as it is, because only that text still has each link that the system follows.
 */
export function meanings(base: string, path: string): string[] {
  const folder = isAbsolute(base) ? base : resolve(base);
  const whole = isAbsolute(path) ? path : `${folder === "/" ? "" : folder}/${path}`;
  return [...new Set([resolve(folder, path), resolve(walk(resolve(folder)).end, path), resolve(walk(folder).end, path), walk(whole).end, whole])];
}

/** The place of the entry itself, and each place that it leads to when it is a link. */
function places(path: string): string[] {
  const found: string[] = [];
  for (let at = resolve(path); found.length < 40;) {
    // The last name can be a link itself, so keep it. The system follows every link before it.
    const name = basename(at);
    const here = /^\.{0,2}$/.test(name) ? walk(at).end : join(walk(dirname(at)).end, name);
    found.push(here);
    let link: string;
    try { link = readlinkSync(here); } catch { break; }
    at = isAbsolute(link) ? link : `${dirname(here)}/${link}`;
  }
  return found;
}

/** Two names for one file: the same path, a link or a hard link. It does not read the file. */
export function sameFile(a: string, b: string): boolean {
  if (canonical(a) === canonical(b)) return true;
  const [x, y] = [a, b].map((path) => statSync(path, { throwIfNoEntry: false }));
  return x !== undefined && x.dev === y?.dev && x.ino === y.ino;
}

function inside(child: string, parent: string): boolean {
  const way = relative(parent, child);
  return way !== ".." && !way.startsWith(".." + sep) && !isAbsolute(way);
}

/**
 * The places on the way to a path, also each link in the middle of it. The folder of a place is a real path, so on a disk that ignores case,
 * another case in the path does not matter.
 */
function wayTo(path: string): string[] {
  return walk(path).visited.map((at) => { try { return join(realpathSync.native(dirname(at)), basename(at)); } catch { return at; } });
}

export interface DataSource {
  env: NodeJS.ProcessEnv;
  cwd: string;
  userHome: string;
  /** The folders where Warden can run. SQLite opens a relative db_path from the working folder of the process. */
  folders: string[];
  /** The data folders of the services, also of those with another WARDEN_SERVICE_PREFIX. */
  homes: string[];
  /** The data folders of services whose working folder is unknown. A relative database path there can lead to any folder. */
  unsure?: string[];
  /** The databases that the arguments of a WhatsApp reader name. Its config can have another path now. */
  databases?: string[];
}

/** The database can be in any folder, so the update cannot protect it. */
export class RelativeDatabase extends Error {}

/** The folders in the data folder that hold tokens and credentials. */
const SECRET_FOLDERS = ["tokens", "google", "granola", "notion", "superlist", "beeper"];

const linksIn = (folder: string): string[] =>
  existsSync(folder) ? readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isSymbolicLink()).map((entry) => join(folder, entry.name)) : [];

/** Every place that a database path in the config can mean. */
function databases(source: DataSource, config: string, unsure: boolean): string[] {
  let parsed: { db_path?: unknown; whatsapp?: { db_path?: unknown } | null } | null;
  // A parser error or warning can quote the config. "error" stops the warnings, which go to stderr. The error stays out of the message.
  try { parsed = parse(readFileSync(config, "utf8"), { logLevel: "error" }) as typeof parsed; }
  catch { throw new Error(`Cannot read ${config}, so the place of the database is unknown.`); }
  // The config schema trims whatsapp.db_path, and better-sqlite3 trims every file name.
  const [own = "", whatsapp = ""] = [parsed?.db_path, parsed?.whatsapp?.db_path].map((path) => typeof path === "string" ? path.trim() : "");
  if (unsure && [own, whatsapp.replace(/^~\//, "/")].some((path) => path && !isAbsolute(path))) throw new RelativeDatabase(`The database path in ${config} is relative, and the update cannot tell in which folder its service runs`);
  const folders = [source.cwd, ...source.folders];
  const inHome = (path: string) => path.startsWith("~/") ? meanings(source.userHome, path.slice(2)) : [];
  // SQLite gets "~/" in db_path as it is, so check both forms. Warden always starts "~/" in whatsapp.db_path in the home folder.
  return [
    ...(own ? [...folders.flatMap((folder) => meanings(folder, own)), ...inHome(own)] : []),
    ...(!whatsapp ? [] : whatsapp.startsWith("~/") ? inHome(whatsapp) : folders.flatMap((folder) => meanings(folder, whatsapp))),
  ];
}

/** The names in a data folder that the package of Warden and its dependencies do not use. "claude-code-token" is a token of an old install. */
const DATA_FILE = /^(?:config\.yaml|\.env|web-(?:session-key|sessions\.json)|funnel(?:-watchdog)?\.json|memory-(?:hmac\.key|machine-id)|credentials\.enc|signing-identity|reboot-(?:baseline|report)\.json|whatsapp-reader\.json|[a-z0-9][a-z0-9_-]{0,63}-token)$|\.(?:db|sqlite3?)(?:-(?:wal|shm|journal))?$/;
/** The files in the folders for tokens and credentials. Outside such a folder, another program can have these names. */
const SECRET_FILE: Record<string, RegExp> = { tokens: /^[a-z0-9][a-z0-9_-]{0,63}$/, google: /^[a-z0-9][a-z0-9-]{0,31}\.json$/, granola: /^key$/, notion: /^key$/, superlist: /^key$/ };
/** Warden writes a private file with this ending first, and then renames it. */
const TEMPORARY = /\.[a-f0-9]{16}\.tmp$/;
const isDataName = (folder: string, name: string) => { const file = name.replace(TEMPORARY, ""); return DATA_FILE.test(file) || (Object.hasOwn(SECRET_FILE, folder) && SECRET_FILE[folder]!.test(file)); };
/** Files of a package. They are never a database, so nothing opens them. */
const CODE_FILE = /\.(?:[cm]?[jt]sx?|map|json|md|css|html|svg|woff2|bcmap|ya?ml|node|wasm|h|hpp|c|cc|cpp|rs|toml|txt)$/i;

/** The files that the compiler writes. After a change of the umask, a new build can make only some of them private. */
const COMPILED = /\.(?:[cm]?[jt]sx?|map)$/i;

/** A database, or a token of an agent in a folder with any name. */
function hasData(path: string): boolean {
  const file = openSync(path, "r");
  try {
    const start = Buffer.alloc(16);
    readSync(file, start, 0, 16, 0);
    return /^(?:SQLite format 3\0|wdn_)/.test(start.toString("latin1"));
  } finally { closeSync(file); }
}

/** The name of a file with Google credentials: the account and ".json". Many packages also have files with such names, so it needs more signs. */
const ACCOUNT_FILE = /^[a-z0-9][a-z0-9-]{0,31}\.json$/;
const isAccountName = (name: string) => ACCOUNT_FILE.test(name.replace(TEMPORARY, ""));
/** Only the owner can open it. Warden gives each credential this mode, and its folder too. npm and the compiler give it only when the umask of the user asks for it. */
const isPrivate = (path: string): boolean => { const found = statSync(path, { throwIfNoEntry: false }); return found !== undefined && (found.mode & 0o077) === 0; };
const hasPackage = (folder: string) => existsSync(join(folder, "package.json"));

/**
 * Where a folder is. package: in a package of npm, other than Warden. cache: in a folder of CACHES, where tools keep any file. own: every other
 * place, also a folder in node_modules/ that is no package, with any name.
 */
type Place = "own" | "package" | "cache";
/**
 * The caches that tools make directly in node_modules/: .cache is for many tools, and the others are of Vite and Vitest. A hidden name alone is
 * no sign of a cache. .bin, .pnpm and .store are not here: they have only links and packages, and these have their own rules.
 */
const CACHES = new Set([".cache", ".vite", ".vite-temp", ".vitest", ".vitest-cache"]);
/**
 * closed: the umask made all files here private, so the mode says nothing. hidden: only the owner can open this folder or one above it, up to
 * the folder that the update replaces.
 */
interface Around { place: Place; closed: boolean; hidden: boolean }

/** The files that npm and the compiler write. Their mode shows the umask. */
const REFERENCES = ["cli.js", ".package-lock.json", "package.json", "../package.json"];
const aroundRoot = (folder: string): Around => {
  const reference = REFERENCES.map((name) => join(folder, name)).find((path) => existsSync(path));
  return { place: "own", closed: reference !== undefined && isPrivate(reference), hidden: false };
};
const aroundChild = (folder: string, name: string, around: Around): Around => {
  const child = join(folder, name);
  const inModules = basename(folder) === "node_modules" || (basename(folder).startsWith("@") && basename(dirname(folder)) === "node_modules");
  if (inModules && hasPackage(child)) return { place: "package", closed: isPrivate(join(child, "package.json")), hidden: false };
  const place = !inModules ? around.place : basename(folder) === "node_modules" && CACHES.has(name) ? "cache" : "own";
  return { place, closed: around.closed, hidden: place === "own" && (around.hidden || isPrivate(child)) };
};

/** The first file in one folder that looks like a private file of Warden. This uses only names, links and modes: it opens no file. */
function credentialIn(folder: string, names: readonly string[], { place, closed, hidden }: Around, top: boolean): string | undefined {
  const accounts = names.filter(isAccountName);
  if (accounts.length) {
    const manifest = hasPackage(folder);
    // Only account files, and no other file of a package beside them. In a package or a cache, such a folder is normal, for example with translations.
    if (place === "own" && !manifest && names.every((name) => isAccountName(name) || !CODE_FILE.test(name))) return join(folder, accounts[0]!);
    if (!closed && !top && !manifest && isPrivate(folder)) return join(folder, accounts[0]!);
  }
  if (closed) return undefined;
  // Outside a package and a cache, npm and the compiler make no private file, so there the type of the file does not matter.
  return names.filter((name) => place === "own" ? !COMPILED.test(name) : isAccountName(name) || !CODE_FILE.test(name)).map((name) => join(folder, name))
    .find((path) => (hidden || isPrivate(path)) && !isCommandLink(path) && statSync(path, { throwIfNoEntry: false })?.isFile());
}

/** npm makes a link in .bin/ for each command of a package. It leads to a program, and no data file of Warden is one. A file there is no link. */
const isCommandLink = (path: string): boolean => {
  if (basename(dirname(path)) !== ".bin" || !lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  const found = statSync(path, { throwIfNoEntry: false });
  return found === undefined || (found.isFile() && (found.mode & 0o111) !== 0);
};

/**
 * A link out of the folder that leads to data of Warden: to a file, or to a folder with such a file. The data stays, but Warden does not find it
 * without the link. This uses only names, links and modes. It does not look into deeper folders.
 */
function linkedData(link: string, { place, closed }: Around): boolean {
  let target: ReturnType<typeof statSync>;
  // Nothing is known about a place that this user cannot open. In a package or a cache, a tool can make such a link.
  try { target = statSync(link, { throwIfNoEntry: false }); } catch { return place === "own"; }
  // npm makes links only to packages and commands. So the umask does not explain a private file behind another link.
  const umask = closed && place !== "own";
  if (!target?.isDirectory()) {
    const way = places(link);
    if (way.some((at) => isDataName(basename(dirname(at)), basename(at)))) return true;
    const end = canonical(link);
    return !umask && target?.isFile() === true && ![link, end].every((path) => COMPILED.test(path)) && (isPrivate(link) || isPrivate(dirname(end)));
  }
  let names: string[];
  try { names = readdirSync(link); } catch { return place === "own"; }
  if (hasPackage(link)) return false;
  const folders = [basename(link), basename(canonical(link))];
  return names.some((name) => folders.some((folder) => isDataName(folder, name))) || credentialIn(link, names, { place, closed: umask, hidden: place === "own" && isPrivate(link) }, false) !== undefined;
}

/**
 * The first file in a folder that looks like data of Warden, or undefined. The services do not always say where the data is: a script can set
 * WARDEN_HOME. So the update also looks in each folder that it deletes. A private file counts without a look at its text, and a link out of the
 * folder counts when it leads to such a file. In the other files with an unknown name, it reads only the first bytes, to find a database or a
 * token. open: false reads nothing at all.
 * links: false leaves out the links to other folders, for a folder in which any link stops the update.
 */
export function dataIn(folder: string, { open = true, links = true } = {}): string | undefined {
  if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  const root = canonical(folder);
  const look = (at: string, around: Around): string | undefined => {
    const entries = readdirSync(at, { withFileTypes: true });
    const credential = credentialIn(at, entries.filter((entry) => !entry.isDirectory()).map(({ name }) => name), around, at === folder);
    if (credential) return credential;
    for (const entry of entries) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) {
        const found = look(path, aroundChild(at, entry.name, around));
        if (found) return found;
      } else if (entry.isSymbolicLink() && (hasPackage(path) || isCommandLink(path))) {
        // A link to a package, for example of a workspace, or to a command. Both can have any name, also "csrf-token".
        continue;
      } else if (isDataName(basename(at), entry.name) || (open && entry.isFile() && !CODE_FILE.test(entry.name) && hasData(path))) return path;
      else if (links && entry.isSymbolicLink() && !inside(canonical(places(path).at(-1)!), root) && linkedData(path, aroundChild(at, entry.name, around))) return path;
    }
    return undefined;
  };
  return look(folder, aroundRoot(folder));
}

/**
 * The first data path that overlaps a removed path, or undefined. It throws when it cannot tell where the data is. through: the data itself is
 * at another place, but the way to it goes through this place in the removed path.
 */
export function dataOverlap(source: DataSource, removed: string[]): { data: string; removed: string; through?: string } | undefined {
  const configured = source.env.WARDEN_HOME;
  const homes = new Set([...(configured ? meanings(source.cwd, configured) : []), ...[localPaths({ env: {}, userHome: source.userHome }).home, ...source.homes].flatMap((home) => meanings("/", home))]);
  // The folders of other apps are private. No link in them is a part of Warden, so do not look into them.
  const apps = join(source.userHome, "Library/Group Containers");
  const files = (source.databases ?? []).flatMap((path) => meanings("/", inside(resolve(path), apps) ? apps : path));
  const unsure = new Set(source.unsure?.flatMap((home) => meanings("/", home)).map(canonical));
  for (const home of homes) {
    for (const folder of [home, ...SECRET_FOLDERS.map((name) => join(home, name))]) files.push(...linksIn(folder));
    // Only read, also for --check and --dry-run: a database in a removed folder must stop the update.
    const config = join(home, "config.yaml");
    if (existsSync(config)) files.push(...databases(source, config, unsure.has(canonical(home))));
  }
  for (const path of removed) {
    const targets = places(path);
    for (const data of homes) if (places(data).some((a) => targets.some((b) => inside(a, b) || inside(b, a)))) return { data, removed: path };
    for (const data of files) if (places(data).some((a) => targets.some((b) => inside(a, b)))) return { data, removed: path };
  }
  // The update makes the removed folder itself again, but not the links and folders of the owner in it.
  const ways = [...homes, ...files].map((data) => ({ data, way: wayTo(data) }));
  for (const path of removed) {
    const targets = [...places(path), canonical(path)];
    for (const { data, way } of ways) {
      const through = way.find((at) => targets.some((b) => at !== b && inside(at, b)));
      if (through) return { data, removed: path, through };
    }
  }
  return undefined;
}
