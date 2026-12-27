/**
 * warden update: move a git checkout of Warden to origin/main, build it and install it the way install.sh does, then restart the service.
 * It never runs setup and never changes the config or the data. Git moves forward only: no reset, no stash, no merge commit.
 */
import { accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import type { Health } from "../doctor.js";
import { shellPath } from "../uninstall/redact.js";
import { paths } from "../setup/paths.js";
import { WARDEN_VERSION } from "../version.js";
import { healthRow } from "./health-view.js";
import { count, join as dots } from "./list-views.js";
import type { IO } from "./shared.js";
import { cells, clip, iconOnly, plainUi, spinner, statusBadge, wrap, type Ui } from "./ui.js";
import { commandFile, mentions, onlyCopies, setsDataFolder, usesFolder } from "./update-command.js";
import { canonical, dataIn, dataOverlap, RelativeDatabase, sameFile } from "./update-paths.js";
import { safe } from "./update-redact.js";
import { localUpdateSystem, NoServiceList, type KnownService, type ProcessResult, type ServiceStatus, type UpdateSystem } from "./update-system.js";

const usage = "Usage: warden update [--check | --dry-run] [--no-restart] [--dir <folder>]";
const PACKAGE = "@salvorhq/warden";
const GLOBAL_SUFFIX = `/lib/node_modules/${PACKAGE}`;
const REMOTE = "refs/remotes/origin/main";
/** Changes only origin/main. Without these options, the git config of the owner can add tags, other refs, a prune and FETCH_HEAD. */
const FETCH = ["fetch", "--no-tags", "--no-prune", "--no-recurse-submodules", "--no-write-fetch-head", "--refmap=", "origin", `+refs/heads/main:${REMOTE}`];
/** Changes nothing in the checkout: no ref, no FETCH_HEAD, no cleanup. The objects go to a temporary folder, see peek(). */
const PEEK = ["-c", "remote.origin.followRemoteHEAD=never", "fetch", "--no-tags", "--no-prune", "--no-recurse-submodules", "--no-write-fetch-head",
  "--no-auto-maintenance", "--refmap=", "origin", "refs/heads/main"];
/** The files that the build of a new commit needs. */
const BUILD_FILES = ["package.json", "package-lock.json", "tsconfig.json", "scripts/prepack.mjs", "src/cli.ts", "src/version.ts"];
/** The files outside dist/ that Warden reads or runs. Setup installs the rules for agents from examples/. */
const RUNTIME_FILES = ["web/assets", "examples/client-instructions.txt",
  ...["setup", "build-reader", "check-reboot", "check-funnel", "ensure-funnel"].map((name) => `scripts/${name}.mjs`)];
/** The source of the WhatsApp reader. scripts/build-reader.mjs compiles it on the computer of the owner. */
const READER_FILES = ["reader/Cargo.toml", "reader/Cargo.lock", "reader/build.rs", "reader/src"];
const VERSION = /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/;
/** One word of a shell command, with its quotes. */
const WORD = /(?:'[^']*'|\\.|[^\s'\\])+/g;
const FETCH_TIMEOUT_MS = 120_000;
/** The width of the longest row name: "Dependencies". */
const COLUMN = 12;
const MAX_COMMITS = 10;
const MAX_FILES = 5;

/** A stop with a reason, plain advice and the commands that solve it. */
class Stop extends Error {
  constructor(readonly source: string, detail: string, readonly advice: string, readonly commands: string[] = [], readonly output: string[] = []) { super(detail); }
}
/** A stop after the pull. Its commands finish the update by hand. */
class Broken extends Stop {}
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function flags(args: string[]) {
  const values = parseArgs({
    args, strict: true, allowPositionals: false,
    options: {
      help: { type: "boolean", short: "h" }, check: { type: "boolean" }, "dry-run": { type: "boolean" },
      "no-restart": { type: "boolean" }, dir: { type: "string" },
    },
  }).values;
  if (values.dir === "" || (values.check && values["dry-run"])) throw new Error("Invalid flags.");
  return values;
}

function printHelp(io: IO): void {
  for (const line of [usage, "Update Warden from its git checkout: pull main, build, install and restart its services.",
    "Your config, data and tokens stay as they are.",
    "  --check            Show the new commits on origin. Change nothing.",
    "  --dry-run          Show the steps. Do not fetch and do not change anything.",
    "  --no-restart       Do not restart the services after the update.",
    "  --dir <folder>     The Warden checkout. Default: WARDEN_CHECKOUT, then the folder",
    "                     of this Warden, then the current folder or one of its parents.",
    "  --help, -h         Show this text."]) io.out(line);
}

interface Package { name?: unknown; version?: unknown; files?: unknown; bin?: { warden?: unknown }; scripts?: { build?: unknown; prepack?: unknown } }
/** The package.json of Warden, or undefined for another file. */
function wardenPackage(json: string): Package | undefined {
  try {
    const pkg = JSON.parse(json) as Package | null;
    return pkg?.name === PACKAGE ? pkg : undefined;
  } catch { return undefined; }
}
const versionOf = (pkg: Package | undefined) => typeof pkg?.version === "string" && VERSION.test(pkg.version) ? pkg.version : undefined;

const prefixOf = (root: string) => root.slice(0, -GLOBAL_SUFFIX.length) || "/";

/** The same test as is_checkout in install.sh: package.json of Warden, src/ and the prepack script. */
function isCheckout(dir: string): boolean {
  try { return wardenPackage(readFileSync(join(dir, "package.json"), "utf8")) !== undefined && statSync(join(dir, "src")).isDirectory() && statSync(join(dir, "scripts/prepack.mjs")).isFile(); }
  catch { return false; }
}

/** The folders above that hold an npm project with workspaces. npm can select such a project instead of the checkout. */
function parentProjects(dir: string): string[] {
  const found: string[] = [];
  for (let at = dirname(dir); ; at = dirname(at)) {
    // npm also removes a byte order mark.
    try { if ((JSON.parse(readFileSync(join(at, "package.json"), "utf8").replace(/^\uFEFF/, "")) as { workspaces?: unknown } | null)?.workspaces) found.push(at); }
    catch { /* no project */ }
    if (at === dirname(at)) return found;
  }
}

/** A space that wrap() keeps. row() prints it as a normal space. */
const HARD_SPACE = "\uE000";
/** A command or a path for a row: a wrap or a repeated space must not change a word in quotes. */
const hard = (command: string) => safe(command).replace(WORD, (word) => word.replaceAll(" ", HARD_SPACE));

/** The end of the output of a failed program, for the owner. */
export const lastLines = (r: ProcessResult): string[] =>
  safe(`${r.stdout}\n${r.stderr}`).split("\n").map((l) => l.trimEnd()).filter(Boolean).slice(-15);

function updater(system: UpdateSystem) {
  const shown = (path: string) => shellPath(path, system.home);
  const printed = (argv: readonly string[]) => argv.map(shown).join(" ");
  const programRoot = () => existsSync(system.root) ? realpathSync(system.root) : system.root;
  // A git hook or a parent git process can point these at another repository.
  const gitEnv = Object.fromEntries(Object.entries(system.env).filter(([name]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX)$/.test(name)));
  Object.assign(gitEnv, { LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" });
  const git = (dir: string, args: string[], timeout?: number) => run("git", args, { cwd: dir, env: gitEnv, timeout, signal: timeout === undefined ? undefined : stopping.signal });
  const stopping = new AbortController();
  const active = new Set<Promise<ProcessResult>>();
  /** After a stop signal, this starts nothing and does not return. stop() then ends the update. */
  async function run(...[command, args, options]: Parameters<UpdateSystem["run"]>): Promise<ProcessResult> {
    if (!stopping.signal.aborted) {
      const started = system.run(command, args, options);
      active.add(started);
      try {
        const result = await started;
        if (!stopping.signal.aborted) return result;
      } catch (error) { if (!stopping.signal.aborted) throw error; }
      finally { active.delete(started); }
    }
    return await new Promise(() => {});
  }
  /**
   * Stops npm with its programs, and a fetch. The other git commands and tar are short, and a merge must not stop in the middle, so this
   * waits for them. ssh can ask for a passphrase during a fetch, so git keeps the terminal.
   */
  async function stop(): Promise<void> {
    stopping.abort();
    await Promise.allSettled(active);
  }
  const temps: string[] = [];
  const tempFolder = () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "warden-update-")));
    temps.push(folder);
    return folder;
  };
  /** npm and the update must never use this file: it is private. Only its path is compared. */
  const privateNpmrc = join(system.home, ".npmrc");
  const read = async (dir: string, ...args: string[]): Promise<string> => {
    const r = await git(dir, args);
    if (r.status !== 0) throw new Stop("Git", `git ${args[0]} failed`, "Check that git works in the checkout.", [`git -C ${shown(dir)} status`], lastLines(r));
    return r.stdout.trimEnd();
  };

  /** npm install -g replaces bin/warden without a question. Only the link of this install may go: another file can pin a data folder. */
  function commandProblem(): Stop | undefined {
    const root = programRoot();
    if (!root.endsWith(GLOBAL_SUFFIX)) return undefined;
    const command = join(prefixOf(root), "bin/warden");
    const entry = lstatSync(command, { throwIfNoEntry: false });
    if (!entry || (entry.isSymbolicLink() && canonical(resolve(canonical(dirname(command)), readlinkSync(command))).startsWith(canonical(root) + sep))) return undefined;
    let text = "";
    try { if (entry.isFile()) text = readFileSync(command, "utf8"); } catch { /* not a file of Warden that this user can run */ }
    if (!text.split(/\r?\n/).includes("# Warden MCP command")) {
      return new Stop("Command", `${shown(command)} is not the link of this install`, "The update runs npm install -g, which replaces this file. Nothing was built or installed. Move the file away, then run warden update again.",
        [`ls -l ${shown(command)}`]);
    }
    const pins = ["WARDEN_HOME", "WARDEN_SERVICE_PREFIX"].filter((name) => new RegExp(`^export ${name}=`, "m").test(text));
    return new Stop("Command", `${shown(command)} is a Warden command file${pins.length ? ` that sets ${pins.join(" and ")}` : ""}`,
      `The update runs npm install -g, which replaces this file with a link. ${pins.length ? "Then warden uses the default values, not your install. " : ""}Nothing was built or installed. Move the file to a folder that is earlier in your PATH, then run warden update again.`,
      [`mv -n ${shown(command)} <folder>/warden`]);
  }

  async function locate(option: string | undefined): Promise<string> {
    const given = option ?? (system.env.WARDEN_CHECKOUT || undefined);
    let dir = given === undefined ? undefined : resolve(system.cwd, given);
    if (dir === undefined && isCheckout(system.root)) dir = system.root;
    for (let at = system.cwd; dir === undefined; at = dirname(at)) {
      if (isCheckout(at)) dir = at;
      else if (at === dirname(at)) break;
    }
    if (dir === undefined) {
      const root = programRoot();
      // Without --prefix, install.sh can use another npm prefix than this install. It also replaces the command, so then the update explains that.
      const install = commandProblem() ? "warden update --dir warden" : `cd warden && ./install.sh --no-setup${root.endsWith(GLOBAL_SUFFIX) ? ` --prefix ${shown(prefixOf(root))}` : ""}`;
      const warning = install.includes("install.sh") ? " If warden is a command file that sets WARDEN_HOME or WARDEN_SERVICE_PREFIX, move it to another folder first: install.sh can replace it, and then Warden uses the default values." : "";
      throw new Stop("Checkout", "No Warden git checkout found", `Go to the folder that you cloned, or name it. Without a checkout, clone one and install from it. This does not run setup again.${warning}`,
        ["warden update --dir <folder>", "git clone https://github.com/salvorhq/warden.git", install]);
    }
    const folder = shown(dir);
    const wrong = (why: string) => new Stop("Checkout", `${folder} is not a Warden git checkout`, why, ["warden update --dir <folder>"]);
    if (!isCheckout(dir)) throw wrong(`${given === undefined ? "" : `The folder comes from ${option === undefined ? "WARDEN_CHECKOUT" : "--dir"}. `}It needs the Warden package.json, src/ and scripts/prepack.mjs.`);
    dir = realpathSync(dir);
    const top = await git(dir, ["rev-parse", "--show-toplevel"]);
    if (top.status === null) throw new Stop("Checkout", "git did not start", "Install git, then run warden update again.", [], lastLines(top));
    if (top.status !== 0 || realpathSync(top.stdout.trimEnd()) !== dir) throw wrong("The folder must be the top folder of its own git repository, not a copy of the source.");
    return dir;
  }

  /** The stop for a checkout that is not on main, or undefined. */
  async function branchProblem(dir: string): Promise<Stop | undefined> {
    const symbolic = await git(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const branch = symbolic.status === 0 ? symbolic.stdout.trimEnd() : undefined;
    return branch === "main" ? undefined : new Stop("Branch", branch === undefined ? "HEAD is detached" : `The checkout is on ${branch}`,
      "Warden updates only the main branch. Switch to it, then run warden update again.", [`git -C ${shown(dir)} switch main`]);
  }

  /** Git states that an update must not touch. */
  async function gitProblems(dir: string, untracked: "normal" | "no" = "normal"): Promise<Stop[]> {
    const branch = await branchProblem(dir);
    const found: Stop[] = branch ? [branch] : [];
    const files = (await read(dir, "status", "--porcelain", `--untracked-files=${untracked}`)).split("\n").filter(Boolean);
    if (files.length) {
      const more = files.length > MAX_FILES ? [`and ${files.length - MAX_FILES} more`] : [];
      found.push(new Stop("Local files", `${count(files.length, "file")} changed or not in git`, "Commit your changes on another branch or move them away. Warden does not stash or delete them.",
        [`git -C ${shown(dir)} status`], [...files.slice(0, MAX_FILES).map(safe), ...more]));
    }
    return found;
  }

  /** npm reads the .npmrc of the project that it builds, and it can select a project in a folder above. Neither may lead to ~/.npmrc. */
  function npmrcProblems(project: string): Stop[] {
    const found: Stop[] = [];
    if (sameFile(join(project, ".npmrc"), privateNpmrc)) {
      found.push(new Stop("npm config", `${shown(join(project, ".npmrc"))} leads to ~/.npmrc`, "The update runs npm without your private npm config, but npm reads this file in the checkout. Nothing was built or installed. Remove the link, then run warden update again."));
    }
    // "npm pack" starts "npm run build", and that npm can read the config of a parent project.
    const parent = existsSync(privateNpmrc) ? parentProjects(project).find((at) => sameFile(join(at, ".npmrc"), privateNpmrc)) : undefined;
    if (parent) {
      found.push(new Stop("npm config", `${shown(join(parent, ".npmrc"))} is your private npm config`, `The npm project in ${shown(parent)} has workspaces, so npm can read this file. Nothing was built or installed. Move the checkout out of that project.`));
    }
    return found;
  }

  /**
   * Files, links and services that the update could damage. An up to date checkout needs no build. A checkout install builds in the checkout:
   * that replaces dist/ and node_modules/. A global install builds a copy of the commit, so there only the installed package is at risk, and
   * a service that runs from the checkout or that has an unclear command does not matter. root: the Warden that a build replaces.
   */
  function hazards(dir: string, root = programRoot()): Stop[] {
    const found: Stop[] = [];
    const global = root.endsWith(GLOBAL_SUFFIX);
    let services: KnownService[];
    try { services = system.service.known(); }
    catch (error) { return [new Stop("Services", message(error), `The update must know which folders the Warden services use. Nothing was built or installed. ${error instanceof NoServiceList ? error.advice : ""}`.trimEnd(), error instanceof NoServiceList ? error.commands : [])]; }

    for (const s of services.filter((s) => s.homeUnknown)) {
      found.push(new Stop("Data", `The data folder of the service ${s.label} is unknown`, "The update must know where the data is, so that it does not delete it. A script or a shell can use another data folder than the service shows. Nothing was built or installed. Start Warden directly in the service, with the full path of Node.js and of dist/cli.js. Set WARDEN_HOME in the service itself: with Environment= on Linux, without EnvironmentFile= and UnsetEnvironment=, or with EnvironmentVariables on macOS. Reload the service, then run warden update again."));
    }
    for (const s of services.filter((s) => s.relativeHome && s.folderUnknown)) {
      found.push(new Stop("Data", `The data folder of the service ${s.label} is a relative path`, "The command of this service can change its working folder, or that folder is unknown. So the update cannot tell where the data is, and it could delete it. Nothing was built or installed. Set WARDEN_HOME to a full path in the service and reload it. Then run warden update again."));
    }
    // A command file from setup can pin a data folder that no service and no variable names.
    const pinned: string[] = [];
    const inPrefix = global ? join(prefixOf(root), "bin/warden") : undefined;
    for (const path of new Set([join(system.home, ".local/bin/warden"), ...(inPrefix === undefined ? [] : [inPrefix])])) {
      const file = commandFile(path);
      if (file) pinned.push(...(file.home === undefined ? [] : [file.home]));
      // commandProblem() stops the update for each file in the npm prefix.
      else if (path !== inPrefix && setsDataFolder(path)) {
        found.push(new Stop("Data", `${shown(path)} sets a data folder in a form that the update does not know`, "The update must know where the data is, so that it does not delete it. Nothing was built or installed. Write the file again with npm run setup in its checkout, or move it away. Then run warden update again."));
      }
    }
    const built = global ? [] : [join(dir, "dist"), join(dir, "node_modules")];
    const removed = global ? [root, join(prefixOf(root), "bin/warden")] : built;
    let overlap;
    try {
      overlap = dataOverlap({ env: system.env, cwd: system.cwd, userHome: system.home, folders: [root, dir, ...services.flatMap((s) => s.folders)],
        homes: [...services.flatMap((s) => s.homes), ...pinned], unsure: services.filter((s) => s.folderUnknown).flatMap((s) => s.homes), databases: services.flatMap((s) => s.databases ?? []) }, removed);
    } catch (error) { found.push(new Stop("Data", message(error), `The update must know where the data is, so that it does not delete it. Nothing was built or installed.${error instanceof RelativeDatabase ? " Write the full path of the database in config.yaml. Then run warden update again." : ""}`)); }
    if (overlap?.through) {
      found.push(new Stop("Data", `The path ${shown(overlap.data)} goes through ${shown(overlap.through)}`, `The update deletes or replaces ${shown(overlap.removed)}. Then Warden cannot find its data on this path, and it could open a new, empty database. Nothing was built or installed. Write the real path of the data in the service or in config.yaml, or move the link to another folder. Then run warden update again.`));
    } else if (overlap) {
      found.push(new Stop("Data", `${shown(overlap.data)} overlaps ${shown(overlap.removed)}`, "The update deletes or replaces the second path, so it could delete your data. Nothing was built or installed. Stop Warden and keep the data outside this path."));
    }
    // A service does not always say where its data is. So also look for data in the folders themselves.
    // When the update already stops, it opens no file for that.
    else for (const path of removed) {
      let data: string | undefined;
      try { data = dataIn(path, { open: found.length === 0, links: path !== join(dir, "dist") }); }
      catch (error) { found.push(new Stop("Data", `The update cannot look for data in ${shown(path)}: ${message(error)}`, "The update deletes or replaces this folder, so it must know that no data of Warden is in it. Nothing was built or installed.")); }
      if (data) found.push(new Stop("Data", `${shown(data)} looks like data of Warden`, `The update deletes or replaces ${shown(path)}, so it could delete your data. Nothing was built or installed. Stop Warden and move the data to another folder. Then run warden update again.`));
    }
    for (const path of built) {
      if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
        found.push(new Stop("Link", `${shown(path)} is a link`, "npm and the build delete files in the folder that the link leads to. Nothing was built or installed. Remove the link, then run warden update again.", [`ls -ld ${shown(path)}`]));
      } else if (path === join(dir, "dist") && existsSync(path)) {
        // The compiler writes through a link, into the file that it leads to. It makes no links itself.
        const link = readdirSync(path, { recursive: true, withFileTypes: true }).find((entry) => entry.isSymbolicLink());
        if (link) found.push(new Stop("Link", `${shown(join(link.parentPath, link.name))} is a link`, "The build can write into the file or the folder that the link leads to. Nothing was built or installed. Remove the link, then run warden update again.", [`ls -ld ${shown(join(link.parentPath, link.name))}`]));
      }
    }
    const command = global ? commandProblem() : undefined;
    if (command) found.push(command);
    if (!global) found.push(...npmrcProblems(dir));
    else {
      // The copy of the commit goes there, and npm and the installer look for a project in each folder above it.
      const [parent] = parentProjects(join(realpathSync(tmpdir()), "copy"));
      if (parent) found.push(new Stop("npm project", `${shown(parent)} is an npm project with workspaces`, "The update builds in a temporary folder inside this project, so npm could use the project and its npm config. Nothing was built or installed. Set TMPDIR to a folder outside the project, then run warden update again."));
    }
    return found;
  }

  /** The fetch takes time. Another process can change the checkout meanwhile. build: also check what only a build can damage. */
  async function unchanged(dir: string, commit: string, build: boolean): Promise<void> {
    const [problem] = [...await gitProblems(dir), ...(build ? hazards(dir) : [])];
    if (problem) throw problem;
    if (await read(dir, "rev-parse", "HEAD") !== commit) {
      throw new Stop("Checkout", "main moved to another commit during the update", "Another process changed the checkout. The update changed nothing. Run warden update again.", [`git -C ${shown(dir)} status`]);
    }
  }

  /** The command that builds the checkout by hand. */
  const manualFor = (dir: string) => `cd ${shown(dir)} && npm ci --prefix . && npm run build --prefix .`;

  /** How the running Warden was installed decides where the new code goes. */
  function target(dir: string) {
    const root = programRoot();
    if (root === dir) return { root, cli: join(dir, "dist/cli.js"), manual: manualFor(dir) };
    if (!root.endsWith(GLOBAL_SUFFIX)) {
      throw new Stop("Install", `This Warden runs from ${shown(root)}, not from ${shown(dir)}`, `An update of ${shown(dir)} would not change it. Run the update for its own folder.`, [`warden update --dir ${shown(root)}`]);
    }
    const prefix = prefixOf(root);
    // install.sh builds in its own folder. A clone keeps dist/ and node_modules/ of the checkout, because a service can run from them.
    return { root, cli: join(root, "dist/cli.js"), prefix, manual: `temp=$(mktemp -d) && git clone --quiet --branch main ${shown(dir)} "$temp/warden" && "$temp/warden/install.sh" --no-setup --prefix ${shown(prefix)}` };
  }

  /** Find a missing permission before the pull, not after the build. */
  function writable({ root, prefix }: ReturnType<typeof target>): void {
    if (prefix === undefined) return;
    try { accessSync(dirname(root), constants.W_OK); }
    catch { throw new Stop("Install", `This user cannot write ${shown(dirname(root))}`, "Run warden update as the user who installed Warden."); }
  }

  /** The reasons why the update cannot install, for --check. */
  function installProblems(dir: string): Stop[] {
    try { writable(target(dir)); return []; }
    catch (error) { if (error instanceof Stop) return [error]; throw error; }
  }

  /** The commit of origin/main, for --check. Git reads the objects of the checkout, but writes the new ones to a temporary folder. */
  async function peek(dir: string): Promise<string> {
    const failed = (r: ProcessResult) => new Stop("Fetch", "git cannot read main from origin", "Nothing was changed. Check the network and your access to origin, then run warden update --check again.",
      [`git -C ${shown(dir)} ls-remote origin main`], lastLines(r));
    const objects = resolve(dir, await read(dir, "rev-parse", "--git-path", "objects"));
    Object.assign(gitEnv, { GIT_OBJECT_DIRECTORY: tempFolder(), GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects) });
    const list = await git(dir, ["ls-remote", "origin", "refs/heads/main"], FETCH_TIMEOUT_MS);
    const commit = /^([0-9a-f]{40,64})\trefs\/heads\/main$/m.exec(list.stdout)?.[1];
    if (list.status !== 0 || !commit) throw failed(list);
    const r = await git(dir, PEEK, FETCH_TIMEOUT_MS);
    if (r.status !== 0) throw failed(r);
    return commit;
  }

  async function fetch(dir: string): Promise<void> {
    const r = await git(dir, FETCH, FETCH_TIMEOUT_MS);
    if (r.status !== 0) {
      throw new Stop("Fetch", "git fetch failed", "Nothing was changed. Check the network and your access to origin, then run warden update again.",
        [`git -C ${shown(dir)} fetch origin main`], lastLines(r));
    }
  }

  async function compare(dir: string, target: string) {
    const [old = "", next = ""] = (await read(dir, "rev-parse", "HEAD", target)).split("\n");
    const [ahead = 0, behind = 0] = (await read(dir, "rev-list", "--left-right", "--count", `${old}...${next}`)).split("\t").map(Number);
    const log = behind ? (await read(dir, "log", "--no-color", "--no-decorate", "--no-show-signature", `--max-count=${MAX_COMMITS}`, "--format=%h %s", `${old}..${next}`)).split("\n").map(safe) : [];
    const version = versionOf(await packageAt(dir, old)) ?? "unknown";
    const nextVersion = versionOf(await packageAt(dir, next)) ?? "unknown";
    return { old, next, ahead, behind, log, version, nextVersion, invalid: behind ? await invalid(dir, next) : undefined };
  }

  const fileAt = async (dir: string, commit: string, path: string) => {
    const r = await git(dir, ["show", `${commit}:${path}`]);
    return r.status === 0 ? r.stdout : "";
  };
  const packageAt = async (dir: string, commit: string) => wardenPackage(await fileAt(dir, commit, "package.json"));

  /** npm ci and the build delete the files behind such a link. Another case of the name is the same folder on many disks. */
  async function linkIn(dir: string, commit: string): Promise<string | undefined> {
    const link = /^120000 \S+ \S+\t(node_modules|dist)$/im.exec(await read(dir, "ls-tree", commit))?.[1];
    return link && `it has a link at ${link}`;
  }

  /** The reason why a commit cannot be built as Warden, or undefined. */
  async function invalid(dir: string, commit: string): Promise<string | undefined> {
    const pkg = await packageAt(dir, commit);
    if (!pkg) return `its package.json is not ${PACKAGE}`;
    const version = versionOf(pkg);
    if (!version) return "its package.json has no valid version";
    const link = await linkIn(dir, commit);
    if (link) return link;
    if (pkg.bin?.warden !== "dist/cli.js" || !pkg.scripts?.build || !pkg.scripts.prepack) return "its package.json does not build the warden command";
    const tree = await read(dir, "ls-tree", commit, "--", ...BUILD_FILES);
    const found = new Set([...tree.matchAll(/^100\d{3} blob \S+\t(.+)$/gm)].map((m) => m[1]));
    const missing = BUILD_FILES.filter((file) => !found.has(file));
    if (missing.length) return `it has no ${missing.join(", ")}`;
    // "warden --version" prints this constant. The check after the install compares it.
    if (!(await fileAt(dir, commit, "src/version.ts")).includes(`WARDEN_VERSION = "${version}"`)) return "package.json and src/version.ts have different versions";
    return undefined;
  }

  /**
   * The npm config files for the update. npm must not use ~/.npmrc: it is private, and options in it such as ignore-scripts can break the
   * build. Another file that the owner names in the environment stays, for a private registry. npm itself sets the variables when it
   * starts Warden, so a value that leads to ~/.npmrc does not count. undefined: an empty file. The update always names both files, because
   * the .npmrc in the checkout can also name them.
   */
  function npmConfig(prefix: string | undefined): { user: string | undefined; global: string | undefined } {
    // npm removes the spaces and line breaks around a path, and then replaces ${NAME}. Do the same before the comparison.
    const read = (value: string) => {
      const path = value.trim().replace(/\$\{([^${}?]+)\??\}/g, (text, name: string) => system.env[name] ?? text);
      return path.startsWith("~/") ? join(system.home, path.slice(2)) : resolve(system.cwd, path);
    };
    const named = (option: string) => Object.entries(system.env).flatMap(([name, value]) => name.toLowerCase() === `npm_config_${option}` && value?.trim() ? [read(value)] : []);
    // npm reads the path that it gets here in the same way. A path that changes again does not count.
    const allowed = (path: string) => !path.includes("${") && read(path) === path && !sameFile(path, privateNpmrc);
    const user = named("userconfig").find(allowed);
    const globals = named("globalconfig");
    // Without a name, npm reads etc/npmrc in its prefix.
    const defaults = [prefix, ...named("prefix"), system.env.PREFIX, dirname(dirname(system.node))].filter((p) => p !== undefined).map((p) => join(p, "etc/npmrc"));
    // npm refuses one file for both.
    return { user, global: (globals.length ? globals : defaults.filter((path) => existsSync(path))).find((path) => allowed(path) && !(user && sameFile(path, user))) };
  }

  /** The steps after the checks. A dry run prints the commands. An update runs the same commands. */
  function steps(dir: string, old: string, restarts: () => string[], goal?: { commit: string; version: string }) {
    const to = target(dir);
    const { prefix } = to;
    const node = dirname(system.node);
    const npm = existsSync(join(node, "npm")) ? join(node, "npm") : "npm";
    const { user: kept, global } = npmConfig(prefix);
    // Without this option, npm looks for a parent project that has the checkout as a workspace. Then npm ci empties the node_modules of that project.
    const project = () => ["--prefix", source()];
    // A dry run shows these placeholders for values that it cannot know.
    const at = { commit: goal?.commit ?? "COMMIT", temp: "TEMP", tarball: "TEMP/salvorhq-warden-VERSION.tgz" };
    /** The folder of the build. For a global install it is a copy of the commit, so the build changes nothing in the checkout. */
    const source = () => prefix === undefined ? dir : join(at.temp, "source");
    let temp: string | undefined;
    const makeTemp = (): string => {
      if (!temp) {
        at.temp = temp = tempFolder();
        // npm refuses one file for both.
        for (const name of ["npmrc", "global-npmrc"]) writeFileSync(join(temp, name), "", { mode: 0o600 });
      }
      return temp;
    };
    const npmEnv = (): NodeJS.ProcessEnv => {
      const temp = makeTemp();
      const env = Object.fromEntries(Object.entries(system.env).filter(([name]) => !/^npm_config_(?:userconfig|globalconfig|workspaces?|include_workspace_root)$/i.test(name)));
      return { ...env, PATH: `${node}${delimiter}${system.env.PATH ?? ""}`, NO_COLOR: "1", FORCE_COLOR: "0", npm_config_update_notifier: "false",
        npm_config_userconfig: kept ?? join(temp, "npmrc"),
        npm_config_globalconfig: global ?? join(temp, "global-npmrc") };
    };

    const untouched = prefix === undefined ? "The build in the checkout is not complete." : "The installed Warden was not changed.";
    const replaced = prefix === undefined ? "The build in the checkout may not work." : "The installed Warden may not work.";
    let pulled = false;
    const broken = (source: string, detail: string, state: string, output: string[] = []) => {
      // Only services that still pass the checks. Another process can change them during the update.
      const again = restarts();
      const [danger] = hazards(dir);
      const parts = [`The checkout has the new code (before: ${old.slice(0, 7)}).`, state, again.length ? "Warden did not restart the service." : "",
        !danger && kept === undefined && /^(?:Dependencies|Install)$/.test(source) ? "The update runs npm without ~/.npmrc. If you need a registry from that file, the command below uses it." : "",
        danger ? `It is not safe to finish by hand now: ${danger.message}. Solve this and the error, then run warden update again. It shows the commands to finish.`
          : "Solve the error, then finish by hand:"];
      return new Broken(source, detail, parts.filter(Boolean).join(" "), danger ? [`warden update --dir ${shown(dir)}`] : [to.manual, ...again], output);
    };
    const notPulled = (detail: string, output: string[] = []) => new Stop("Pull", detail,
      `The installed Warden was not changed. The commit before the update was ${old.slice(0, 7)}. Solve the git error, then run warden update again.`, [`git -C ${shown(dir)} status`], output);

    const untracked = async (...options: string[]) => (await read(dir, "ls-files", "-z", "--others", "--exclude-standard", ...options)).split("\0").filter(Boolean);
    /** The files that git ignored before the pull. The new commit can have another .gitignore, so these files can become visible. */
    let ignored = new Set<string>();
    /** The build, the install and the restart must use the pulled commit, not a change that came later. */
    const pristine = async (source: string, moment: string, state = untouched) => {
      const [problem] = [...await gitProblems(dir, "no"), ...hazards(dir)];
      if (problem) throw broken(source, `The checkout changed during ${moment}: ${problem.message}`, state, problem.output);
      if (await read(dir, "rev-parse", "HEAD") !== at.commit) throw broken(source, `main is not at ${at.commit.slice(0, 7)} after ${moment}`, state);
      const added = (await untracked()).filter((name) => !ignored.has(name));
      if (added.length) throw broken(source, `The checkout changed during ${moment}: new files that are not in git`, state, added.slice(0, MAX_FILES).map(safe));
    };

    interface Step { source: string; doing: string; state: string; argv(): string[]; shown?(): string; run(argv: string[]): Promise<string> }
    const npmStep = async (step: Pick<Step, "source" | "state">, name: string, argv: string[]) => {
      const env = npmEnv();
      // The npm config was chosen before the pull, and a script of a package can change files too. Look again directly before each command.
      const changed = [env.npm_config_userconfig!, env.npm_config_globalconfig!].find((path) => sameFile(path, privateNpmrc));
      const problem = changed === undefined ? npmrcProblems(source())[0]?.message : `${shown(changed)} leads to ~/.npmrc now`;
      if (problem) throw broken(step.source, problem, step.state);
      const r = await run(argv[0]!, argv.slice(1), { env, cwd: source(), signal: stopping.signal, group: true });
      if (r.status !== 0) throw broken(step.source, `${name} failed`, step.state, lastLines(r));
      return r;
    };
    /** The files of the commit. */
    const filesOf = async (...only: string[]) => (await read(dir, "ls-tree", "-r", "-z", "--name-only", at.commit, "--", ...only)).split("\0").filter(Boolean);
    /** The files that the package must have. The "files" list in package.json decides what npm packs. */
    let needed: string[] = [];
    const missingInPackage = async (file: string, dist: string): Promise<string[]> => {
      const r = await run("tar", ["-tzf", file], { cwd: at.temp, env: system.env });
      if (r.status !== 0) throw broken("Package", "tar cannot read the package", untouched, lastLines(r));
      const packed = new Set(r.stdout.split("\n").map((line) => line.replace(/^package\//, "")));
      const compiled = (readdirSync(dist, { recursive: true }) as string[]).filter((name) => name.endsWith(".js") && !name.endsWith(".test.js")).map((name) => `dist/${name}`);
      // npm never packs names that start with a dot.
      const files = wardenPackage(readFileSync(join(source(), "package.json"), "utf8"))?.files;
      // scripts/build-reader.mjs compiles the reader source, so a package with this script needs all of it.
      const builds = packed.has("scripts/build-reader.mjs");
      const reader = builds || !Array.isArray(files) || files.some((name) => /^(?:\.?\/)?reader(?:\/|$)/.test(String(name))) ? READER_FILES : [];
      const shipped = (await filesOf(...RUNTIME_FILES, ...reader)).filter((name) => !basename(name).startsWith("."));
      needed = ["dist/cli.js", ...compiled.filter((name) => name !== "dist/cli.js"), ...shipped];
      const untracked = builds ? READER_FILES.filter((path) => !shipped.some((name) => name === path || name.startsWith(`${path}/`))) : [];
      return [...["package.json", ...needed].filter((name) => !packed.has(name)), ...untracked];
    };
    /** Two commits can have one version, so the version alone does not prove that npm replaced the program. */
    const notInstalled = () => needed.find((name) => {
      const installed = join(to.root, name);
      return !existsSync(installed) || !readFileSync(installed).equals(readFileSync(join(source(), name)));
    });

    const list: Step[] = [
      // The commit that was compared, so a fetch in between changes nothing. An ignored file of the owner also stops the merge.
      { source: "Pull", doing: "Pulling main", state: untouched, argv: () => ["git", "merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", at.commit], async run(argv) {
        await unchanged(dir, old, true);
        ignored = new Set(await untracked("--ignored"));
        // Look at the branch directly before the merge: the checks above take time, and git moves the branch that is there now.
        const branch = await branchProblem(dir);
        if (branch) throw branch;
        const r = await git(dir, argv.slice(1));
        if (r.status !== 0) throw notPulled("git merge failed", lastLines(r));
        pulled = true;
        // A git hook or another process can change the checkout. Do not build that.
        await pristine("Pull", "the pull");
        return `main is at ${at.commit.slice(0, 7)}`;
      } },
    ];
    if (prefix !== undefined) {
      const archive = () => join(at.temp, "source.tar");
      const unpack = () => ["tar", "-xf", archive(), "-C", source()];
      // git archive changes nothing in the repository and starts no hook. "git worktree add" does both.
      list.push({ source: "Copy", doing: "Copying the commit", state: untouched, argv: () => ["git", "-c", "tar.umask=0022", "archive", "--format=tar", `--output=${archive()}`, at.commit],
        shown() { return `mkdir ${source()} && ${printed(this.argv())} && ${printed(unpack())}`; }, async run() {
          makeTemp();
          mkdirSync(source());
          const packed = await git(dir, this.argv().slice(1));
          if (packed.status !== 0) throw broken("Copy", "git archive failed", untouched, lastLines(packed));
          const [tar, ...args] = unpack();
          const r = await run(tar!, args, { cwd: at.temp, env: system.env });
          if (r.status !== 0) throw broken("Copy", "tar cannot unpack the commit", untouched, lastLines(r));
          rmSync(archive());
          // The option export-ignore in the git attributes of the owner can leave files out.
          const missing = (await filesOf()).filter((name) => !lstatSync(join(source(), name), { throwIfNoEntry: false }));
          if (missing.length) throw broken("Copy", `The copy of the commit has no ${missing.slice(0, MAX_FILES).map(safe).join(", ")}`, untouched);
          // npm ci and the build delete the files behind such a link.
          const link = ["node_modules", "dist"].find((name) => lstatSync(join(source(), name), { throwIfNoEntry: false })?.isSymbolicLink());
          if (link) throw broken("Copy", `The new commit has a link at ${link}`, untouched);
          const [problem] = npmrcProblems(source());
          if (problem) throw broken("Copy", problem.message, untouched);
          return "a temporary folder with the new commit";
        } });
    }
    list.push({ source: "Dependencies", doing: "Installing dependencies", state: untouched, argv: () => [npm, "ci", "--no-fund", "--no-audit", ...project()], async run(argv) {
      await npmStep(this, "npm ci", argv);
      return "npm ci";
    } });
    if (prefix === undefined) {
      list.push({ source: "Build", doing: "Building Warden", state: untouched, argv: () => [npm, "run", "build", ...project()], async run(argv) {
        await pristine("Build", "npm ci");
        await npmStep(this, "npm run build", argv);
        await pristine("Build", "the build", replaced);
        return "built in the checkout";
      } });
    } else {
      list.push({ source: "Package", doing: "Building the package", state: untouched, argv: () => [npm, "pack", ...project(), "--pack-destination", at.temp], async run(argv) {
          await pristine("Package", "npm ci");
          const dist = join(source(), "dist");
          const r = await npmStep(this, "npm pack", argv);
          const file = readdirSync(at.temp).find((name) => /^salvorhq-warden-.*\.tgz$/.test(name));
          if (!file) throw broken("Package", "npm pack made no package", untouched, lastLines(r));
          // With ignore-scripts, npm pack makes a package without the program.
          if (!existsSync(join(dist, "cli.js"))) throw broken("Package", "npm pack did not build Warden. Check the npm option ignore-scripts.", untouched, lastLines(r));
          const missing = await missingInPackage(file, dist);
          if (missing.length) throw broken("Package", `The package has no ${missing.slice(0, MAX_FILES).join(", ")}`, untouched);
          at.tarball = join(at.temp, file);
          return `built from ${at.commit.slice(0, 7)}`;
        } }, { source: "Install", doing: "Installing Warden", state: replaced,
        argv: () => [npm, "install", "-g", "--no-fund", "--no-audit", "--prefix", prefix, at.tarball], async run(argv) {
          await pristine("Install", "the build");
          await npmStep(this, "npm install -g", argv);
          return shown(prefix);
        } });
    }
    const command = prefix === undefined ? to.cli : join(prefix, "bin/warden");
    list.push({ source: "Verify", doing: "Checking the new Warden", state: replaced, argv: () => [system.node, command, "--version"], async run(argv) {
      if (prefix !== undefined) {
        if (!existsSync(command)) throw broken("Verify", `The command ${shown(command)} is missing`, replaced);
        if (canonical(command) !== canonical(to.cli)) throw broken("Verify", `${shown(command)} does not start the installed Warden`, replaced);
        try { accessSync(command, constants.X_OK); } catch { throw broken("Verify", `${shown(command)} is not executable`, replaced); }
      }
      const r = await npmStep(this, "warden --version", argv);
      const version = /^warden (\S+)$/m.exec(r.stdout)?.[1];
      if (!version) throw broken("Verify", "warden --version shows no version", replaced, lastLines(r));
      if (version !== goal?.version) throw broken("Verify", `warden --version shows ${version}, but the new commit has ${goal?.version}`, replaced);
      const other = notInstalled();
      if (other) throw broken("Verify", `The installed ${other} is not from the new commit`, replaced);
      // The services run from the checkout. Look one more time before the restart.
      if (prefix === undefined) await pristine("Verify", "the check", replaced);
      return `warden ${version}`;
    } });
    return {
      list: list.map((step) => ({
        source: step.source, doing: step.doing, command: () => step.shown?.() ?? printed(step.argv()),
        /** Every error names the step and the way to finish. */
        async run() {
          try { return await step.run(step.argv()); }
          catch (error) {
            if (error instanceof Stop) {
              // A git error after the pull does not know the way to finish.
              throw pulled && !(error instanceof Broken) ? broken(step.source, error.message, step.state, error.output) : error;
            }
            throw pulled ? broken(step.source, `${step.doing} failed`, step.state, safe(message(error)).split("\n")) : notPulled(`${step.doing} failed`, safe(message(error)).split("\n"));
          }
        },
      })),
      npmNote: `${kept === undefined ? "npm runs with npm_config_userconfig=TEMP/npmrc, an empty file, so it does not read ~/.npmrc." : `npm runs with npm_config_userconfig=${shown(kept)}.`} ${
        global === undefined ? "npm_config_globalconfig is also an empty file." : `npm_config_globalconfig is ${shown(global)}.`}`,
    };
  }

  return { shown, printed, locate, gitProblems, hazards, installProblems, unchanged, target, manualFor, linkIn, writable, peek, fetch, compare, steps, read, temps, stop,
    cleanup: () => { for (const folder of temps) rmSync(folder, { recursive: true, force: true }); } };
}

/** The active services that run a program in a folder but are not in the list: they have another name, so nothing says whose they are. */
function strangers(system: UpdateSystem, folder: string, listed: readonly ServiceStatus[]): string[] {
  const root = canonical(folder);
  const names = new Set(listed.filter((s) => s.state !== "missing").map((s) => s.show.at(-1)?.replace(/^.*\//, "").replace(/\.service$/, "")));
  // The update never restarts these two. See serviceControl().
  for (const name of ["funnel", "whatsapp"]) names.add(paths.serviceLabel(name));
  // A backup only copies the files, so it needs no new code.
  const copies = (s: KnownService) => s.commands?.length ? s.commands.every(onlyCopies) : false;
  return [...new Set(system.service.known().filter((s) => s.active && !names.has(s.label) && !copies(s) && (usesFolder(s, root) === "runs" || mentions(s, root))).map((s) => s.label))];
}

/** Why the update leaves a service alone. */
function reason(s: ServiceStatus, shown: (path: string) => string): string {
  switch (s.state) {
    case "running": return "running";
    case "stopped": return "stopped";
    case "missing": return "not installed";
    case "other": return "part of another Warden install";
    case "program": return `it runs another program${s.program ? `: ${shown(s.program)}` : ""}`;
    case "unverified": return s.noFile ? "it has no service file, so its owner is not confirmed" : "the service manager does not confirm its program and data folder";
    case "unknown": return "in an unknown state";
  }
}

/** Break a long command between words. With a backslash at the end of each line, a paste still runs as one command. */
function commandLines(command: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of command.match(WORD) ?? []) {
    if (!line) line = word;
    else if (cells(line) + 1 + cells(word) <= width - 2) line += ` ${word}`;
    else { lines.push(`${line} \\`); line = word; }
  }
  return [...lines, line];
}

export async function runUpdate(args: string[], io: IO, system: UpdateSystem = localUpdateSystem()): Promise<number> {
  let options;
  try { options = flags(args); }
  catch {
    io.err("Invalid argument for warden update.");
    io.err(usage);
    return 1;
  }
  if (options.help) { printHelp(io); return 0; }

  const ui: Ui = io.ui ?? plainUi();
  const fail = ui.tty ? io.out : io.err;
  // The text labels have different widths. Fill the short ones, so that every row uses the same columns.
  const badge = (status: Health["status"]) => cells(statusBadge(ui, status).prefix);
  const widest = Math.max(...(["ok", "info", "warn", "fail"] as const).map(badge));
  const row = (status: Health["status"], source: string, detail: string, out = io.out) => {
    const fill = " ".repeat(iconOnly(ui) ? 0 : widest - badge(status));
    const { prefix } = statusBadge(ui, status);
    for (const line of healthRow(ui, { source, status, detail: safe(detail) }, COLUMN, ui.width - fill.length)) {
      const text = line.replaceAll(HARD_SPACE, " ");
      out(text.startsWith(prefix) ? prefix + fill + text.slice(prefix.length) : fill + text);
    }
  };
  const note = (text: string, out = io.out) => { for (const line of wrap(safe(text), ui.width - 2)) out(`  ${ui.tone("dim", line)}`); };
  const next = (commands: readonly string[], out = io.out) => {
    const arrow = ui.glyphs.arrow;
    // A pipe gets each command on one line.
    for (const c of commands.map(safe)) for (const [i, line] of (ui.tty ? commandLines(c, ui.width - 5 - cells(arrow)) : [c]).entries()) {
      out(`    ${i ? " ".repeat(cells(arrow)) : ui.tone("gold", arrow)} ${ui.tone("goldLight", line)}`);
    }
  };
  const lines = (texts: readonly string[], out = io.out) => { for (const text of texts.map(safe)) out(`    ${ui.tone("dim", clip(text, ui.width - 4, ui.glyphs.more))}`); };
  const explain = (stop: Stop) => {
    row("fail", stop.source, stop.message, fail);
    if (stop.output.length) lines(stop.output, fail);
    fail("");
    note(stop.advice, fail);
    next(stop.commands, fail);
    fail("");
  };

  const { check, "dry-run": dry, "no-restart": noRestart } = options;
  const warden = updater(system);
  // Without this, Ctrl-C leaves the copy of the commit with its node_modules/ in the temporary folder.
  const signals = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
  // npm must end first: it could go on with the install, or write in the folder after the cleanup.
  const interrupted = (signal: keyof typeof signals) => void warden.stop().then(() => {
    try { warden.cleanup(); } catch { /* the folder stays */ }
    process.exit(signals[signal]);
  });
  for (const signal of Object.keys(signals)) process.on(signal, interrupted);
  io.out("");
  io.out(`  ${ui.bold(ui.tone("gold", `warden update${check ? " --check" : dry ? " --dry-run" : ""}`))}  ${ui.tone("dim", `v${WARDEN_VERSION}`)}`);
  io.out("");
  try {
    const dir = await warden.locate(options.dir);
    row("ok", "Checkout", hard(warden.shown(dir)));

    if (check) {
      const c = await warden.compare(dir, await warden.peek(dir));
      const problems = [...await warden.gitProblems(dir), ...warden.hazards(dir), ...warden.installProblems(dir)];
      row("info", "Current", dots(ui, c.old.slice(0, 7), `v${c.version}`));
      row(c.behind ? "warn" : "ok", "Available", dots(ui, c.next.slice(0, 7), `v${c.nextVersion}`, "origin/main"));
      if (c.ahead) row(c.behind ? "warn" : "info", "Local", `${count(c.ahead, "local commit")} not on origin/main`);
      if (c.invalid) row("warn", "New commit", `cannot be installed: ${c.invalid}`);
      for (const p of problems) row("warn", p.source, p.message);
      io.out("");
      if (!c.behind) note("Up to date. The checkout has every commit of origin/main.");
      else {
        io.out(`  ${ui.bold(`${count(c.behind, "commit")} behind`)}`);
        lines([...c.log, ...(c.behind > c.log.length ? [`and ${c.behind - c.log.length} more`] : [])]);
        io.out("");
        if (problems.length || c.ahead || c.invalid) note("warden update stops until you solve the rows with a warning.");
        else { note("Install the new commits:"); next([`warden update${options.dir === undefined ? "" : ` --dir ${warden.shown(dir)}`}${noRestart ? " --no-restart" : ""}`]); }
      }
      io.out("");
      return 0;
    }

    const old = await warden.read(dir, "rev-parse", "HEAD");
    await warden.unchanged(dir, old, dry === true);
    const to = warden.target(dir);
    const commands = (list: readonly ServiceStatus[]) => list.map((s) => warden.printed(s.restart));
    /** The restart commands for services that pass the checks now, after an error. A failed query gives no command. */
    const eligible = () => {
      try { return system.service.inspect(to.root).filter((s) => s.state === "running"); }
      catch { return []; }
    };
    const retry = () => noRestart ? [] : commands(eligible());
    let restarts: ServiceStatus[] = [];
    let running: ServiceStatus[] = [];
    let services: ServiceStatus[] = [];
    let others: string[] = [];
    /** They use the checkout, but the update installs somewhere else. */
    let stale: string[] = [];
    /** Services with a standard name that run the checkout, when the update installs somewhere else. */
    let built: ServiceStatus[] = [];
    /** What must be known before the first change. */
    const prepare = () => {
      warden.writable(to);
      services = system.service.inspect(to.root);
      running = services.filter((s) => s.state === "running");
      restarts = noRestart ? [] : running;
      others = strangers(system, to.root, services);
      stale = to.prefix === undefined ? [] : strangers(system, dir, services).filter((label) => !others.includes(label));
      const programs = ["dist/cli.js", "dist/funnel-proxy.js"].map((name) => canonical(join(dir, name)));
      built = to.prefix === undefined ? [] : services.filter((s) => s.state === "program" && s.program !== undefined && programs.includes(canonical(s.program)));
    };
    const titles = (list: readonly ServiceStatus[]) => list.map((s) => s.title).join(", ");
    const skipped = () => {
      if (noRestart && running.length) row("info", "Restart", "skipped, --no-restart");
      for (const s of services) {
        if (s.state === "running" || (s.state === "missing" && (s.name !== "server" || others.length))) continue;
        row(s.state === "stopped" || s.state === "missing" ? "info" : "warn", "Restart", `${s.title}: skipped, ${reason(s, warden.shown)}`);
      }
      for (const label of others) row("warn", "Restart", `${label}: skipped, its owner is not confirmed`);
      for (const label of stale) row("info", "Restart", `${label}: skipped, it uses ${warden.shown(dir)}`);
    };

    if (dry) {
      prepare();
      row("ok", "Local files", "main, no local changes");
      row("info", "Fetch", hard(warden.printed(["git", ...FETCH])));
      const dryPlan = warden.steps(dir, old, retry);
      for (const step of dryPlan.list) row("info", step.source, hard(step.command()));
      for (const command of commands(restarts)) row("info", "Restart", hard(command));
      skipped();
      io.out("");
      note(`Dry run. Nothing is changed. ${to.prefix === undefined ? "The commands run in the checkout." : "The update builds in TEMP/source, so it keeps dist/ and node_modules/ in the checkout."} The update stops after the fetch when there are no new commits.`);
      note(`The fetch gives COMMIT and VERSION. TEMP is a temporary folder. ${dryPlan.npmNote}`);
      io.out("");
      return 0;
    }

    await warden.fetch(dir);
    const c = await warden.compare(dir, REMOTE);
    await warden.unchanged(dir, old, c.behind > 0);
    if (c.ahead && c.behind) {
      throw new Stop("Branch", `main has diverged from origin/main: ${count(c.ahead, "local commit")}, ${c.behind} behind`,
        "Warden only moves main forward. Keep your commits on another branch and make main match origin/main yourself, then run warden update again.",
        [`git -C ${warden.shown(dir)} log --oneline origin/main..main`]);
    }
    if (!c.behind) {
      row("ok", "Up to date", dots(ui, c.old.slice(0, 7), `v${c.version}`));
      if (c.ahead) row("info", "Local", `${count(c.ahead, "local commit")} not on origin/main`);
      const link = await warden.linkIn(dir, old);
      const dangers = [...warden.hazards(dir), ...(link ? [new Stop("Commit", `${c.old.slice(0, 7)} cannot be built: ${link}`, "")] : [])];
      for (const d of dangers) row("warn", d.source, d.message);
      io.out("");
      note(`Nothing was built or restarted. This compares the checkout, not the installed copy. ${dangers.length
        ? "A build by hand is not safe now. If you pulled by hand, or an earlier update stopped, solve the rows with a warning. Then run warden update again. It shows the commands to finish."
        : "If you pulled by hand, or an earlier update stopped, finish it:"}`);
      if (!dangers.length) next([to.manual, ...retry()]);
      io.out("");
      return 0;
    }
    if (c.invalid) {
      throw new Stop("New commit", `${c.next.slice(0, 7)} cannot be installed: ${c.invalid}`, "The checkout and the installed Warden were not changed. Wait for a fixed commit on origin/main, or check that origin is the Warden repository.",
        [`git -C ${warden.shown(dir)} log -1 --stat origin/main`]);
    }
    prepare();
    row("ok", "Fetch", `${count(c.behind, "new commit")}, v${c.nextVersion}`);
    const plan = warden.steps(dir, old, retry, { commit: c.next, version: c.nextVersion });
    for (const step of plan.list) {
      const busy = spinner(ui, step.doing);
      let detail: string;
      try { detail = await step.run(); } finally { busy.stop(); }
      row("ok", step.source, detail);
    }

    if (restarts.length) {
      const busy = spinner(ui, "Restarting the service");
      let problems: { title: string; problem: string }[];
      try { problems = await system.service.restart(restarts, to.root); }
      catch (error) { problems = restarts.map(({ title }) => ({ title, problem: message(error) })); }
      finally { busy.stop(); }
      const failed = restarts.filter((s) => problems.some((p) => p.title === s.title));
      const good = restarts.filter((s) => !failed.includes(s));
      if (good.length) row("ok", "Restart", `${titles(good)}: running the new code`);
      if (failed.length) {
        // Another process can change a service during the update. Show the restart only for a service that still passes the checks.
        const safeNow = new Set(eligible().map((s) => s.name));
        const again = failed.filter((s) => safeNow.has(s.name));
        throw new Stop("Restart", `${titles(failed)}: not restarted`, `The new Warden is installed (before: ${old.slice(0, 7)}). ${again.length ? "Check the service, then restart it by hand:" : "Check what the service runs before you start it:"}`,
          ["warden doctor service", ...failed.map((s) => warden.printed(again.includes(s) ? s.restart : s.show))], problems.flatMap((p) => safe(p.problem).split("\n")));
      }
    }
    skipped();
    const after: { text: string; commands: string[] }[] = [];
    const has = (state: ServiceStatus["state"]) => services.filter((s) => s.state === state);
    if (noRestart && running.length) after.push({ text: "The service still runs the old code. Load the new code:", commands: commands(eligible()) });
    if (has("stopped").some((s) => s.name === "server")) {
      // Another process can change the service during the update. "warden service start" can also start other services and change their files.
      let start: string[][] = [];
      try { start = system.service.inspect(to.root).find((s) => s.name === "server" && s.state === "stopped")?.start ?? []; } catch { /* no command */ }
      if (start.length) after.push({ text: "Start the server when you need it:", commands: start.map((argv) => warden.printed(argv)) });
    }
    if (others.length) after.push({ text: `The update found active services that run this Warden, but it cannot confirm who owns them: ${others.join(", ")}. They can still run the old code. Check the program and WARDEN_HOME, then restart them yourself.`, commands: [] });
    // Only macOS has a service that can exist without the server: the bridge.
    else if (platform() === "darwin" ? services.every((s) => s.state === "missing") : has("missing").some((s) => s.name === "server")) after.push({ text: "No Warden service is installed, so there is nothing to restart.", commands: [] });
    if (has("other").length) after.push({ text: "Check WARDEN_HOME and WARDEN_SERVICE_PREFIX.", commands: [] });
    const elsewhere = has("program").filter((s) => !built.includes(s));
    if (elsewhere.length) after.push({ text: `This update did not change the program of: ${titles(elsewhere)}. Update that copy of Warden from its own folder.`, commands: [] });
    if (built.length || stale.length) {
      // "warden update" in the checkout finds no new commit now, so it would build nothing.
      const [danger] = warden.hazards(dir, dir);
      const text = `These services use the checkout, and this update did not build it: ${[...built.map((s) => s.title), ...stale].join(", ")}. If one of them runs Warden, it keeps the old code in dist/.`;
      after.push(danger ? { text: `${text} A build in the checkout is not safe now: ${danger.message}. Solve this before you build it.`, commands: [] }
        : { text: `${text} To update them, stop these services and build the checkout with the command below. Then start them again yourself.`, commands: [warden.manualFor(dir)] });
    }
    const unclear = [...has("unverified"), ...has("unknown")];
    if (unclear.length) after.push({ text: `The update cannot confirm what these services run: ${titles(unclear)}. Check the program and WARDEN_HOME before you restart them:`, commands: unclear.map((s) => warden.printed(s.show)) });
    io.out("");
    io.out(`  ${ui.bold(`Warden is updated to v${c.nextVersion} (${c.next.slice(0, 7)}).`)}`);
    for (const { text, commands } of after) { note(text); next(commands); }
    io.out("");
    return 0;
  } catch (error) {
    explain(error instanceof Stop ? error : new Stop("Update", message(error), "Run warden update --check to see the state of the checkout."));
    return 1;
  } finally {
    for (const signal of Object.keys(signals)) process.off(signal, interrupted);
    // An error here must not hide the result of the update.
    try { warden.cleanup(); }
    catch (error) { row("warn", "Cleanup", `cannot delete ${warden.temps.join(", ")}: ${message(error)}`, fail); }
  }
}
