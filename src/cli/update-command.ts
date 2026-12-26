/**
 * What does the command of a service start? This file reads no shell language, no quotes and no variables. It knows only a verified entry
 * point of Warden: a list of arguments with known ends that starts a file of a Warden package, directly, with Node.js or with the command
 * file of setup. Every other command is "unclear", also when its program has a name such as cli.js: a program that this file does not read
 * can change its folder, set another data folder or start Warden.
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonical, walk } from "./update-paths.js";

export interface ServiceCommand {
  /** The program and its arguments. */
  args: readonly string[];
  /** The folder in which it starts. undefined: not known. */
  folder: string | undefined;
  /**
   * exact: each item of args is one argument. joined: systemd showed the arguments with a space between them, so items beside each other can
   * be one argument with a space. Only the program is then sure. unknown: args is only a list of words from the command.
   */
  ends: "exact" | "joined" | "unknown";
  /** The second item of args is only the name that the program gets, and no argument. */
  named?: true;
}

/** The programs of Warden that open its data folder. Only a name: it proves nothing. */
export const PROGRAM = /(?:(?:^|[\s/"'])(?:cli|funnel-proxy)\.js|ensure-funnel\.mjs|bin\/warden)(?![\w.-])/;
/** The files of a Warden package that a service of Warden starts. None of them changes its folder or its data folder. */
const ENTRY = new Set(["dist/cli.js", "dist/funnel-proxy.js", "scripts/ensure-funnel.mjs", "scripts/check-reboot.mjs"]);
/** The reader of WhatsApp messages. It is a compiled program that starts no other one. */
const READER = "warden-whatsapp-reader";
const NODE = /^node(?:js)?(?:[-@]?\d[\d.]*)?$/;
/** Options of Node.js that load no file and take no other word. Every other option makes the command unclear. */
const NODE_FLAG = /^--(?:no-warnings|no-deprecation|enable-source-maps|max-old-space-size=\d+)$/;
/** The limits for one command. A longer one is unclear. */
const MAX_ARGS = 500;
const MAX_JOINED = 40;
const MAX_CHARACTERS = 20_000;
/** No system opens a longer path. This also keeps the walk along a path fast. */
const MAX_PATH = 4096;
/** The largest command file of Warden. Setup writes five short lines. */
const MAX_FILE = 64 * 1024;
/** The largest script that the update reads. */
const MAX_SCRIPT = 1024 * 1024;

const within = (path: string, dir: string) => path === dir || path.startsWith(join(dir, sep));

/** What is at a path. native: a compiled program. other: also something that this user cannot read. */
function look(path: string): "missing" | "native" | "other" {
  try {
    if (!statSync(path).isFile()) return "other";
    const file = openSync(path, "r");
    try {
      const start = Buffer.alloc(4);
      readSync(file, start, 0, 4, 0);
      // ELF, and the forms of Mach-O.
      return /^(?:7f454c46|feedfac[ef]|c[ef]faedfe|cafebab[ef])$/.test(start.toString("hex")) ? "native" : "other";
    } finally { closeSync(file); }
  } catch (error) { return /^(?:ENOENT|ENOTDIR)$/.test((error as NodeJS.ErrnoException).code ?? "") ? "missing" : "other"; }
}

type Inside = (path: string) => boolean;
/** Node.js removes ".." from the text of a path before it follows a link, and the system does not. Look at both. */
const everywhere = (path: string) => [...new Set([...walk(path).visited, ...(/\/\.\.(?:\/|$)/.test(path) ? walk(resolve(path)).visited : []), canonical(path)])];
const insideOf = (dir: string): Inside => (path) => everywhere(path).some((at) => within(at, dir));

/** The package.json in a folder. A link can lead to a private file, so it reads only a file that has this name itself. */
const manifestOf = (dir: string): { name?: unknown; scripts?: unknown } | null | undefined => {
  const path = join(dir, "package.json");
  if (!existsSync(path)) return undefined;
  const file = canonical(path);
  try { return basename(file) === "package.json" ? JSON.parse(readFileSync(file, "utf8")) as { name?: unknown; scripts?: unknown } | null : undefined; } catch { return undefined; }
};
const packageName = (dir: string): unknown => manifestOf(dir)?.name;
/** Is a path in the folder of any Warden? The answer for each folder stays in memory, so use a new check for each look at the services. */
export function inWarden(): Inside {
  const known = new Map<string, boolean>();
  const check = (dir: string): boolean => {
    let found = known.get(dir);
    if (found === undefined) known.set(dir, found = packageName(dir) === "@salvorhq/warden" || (dir !== dirname(dir) && check(dirname(dir))));
    return found;
  };
  return (path) => everywhere(path).some(check);
}
/**
 * The path leads to an entry point of a Warden package. The name of the file alone is not enough: any program can have it. A build that stopped
 * can leave the package without the file. Then nothing starts, and the next build makes the file of Warden again.
 */
function isEntry(path: string): boolean {
  const real = canonical(path);
  const root = dirname(dirname(real));
  return ENTRY.has(relative(root, real)) && packageName(root) === "@salvorhq/warden" && look(real) !== "native";
}

/** A path in single quotes, as quote() in scripts/setup.mjs writes it. */
const QUOTED = String.raw`'((?:[^'\n]|'\\'')*)'`;
const COMMAND_FILE = new RegExp(String.raw`^#!/bin/sh\n# Warden MCP command\n(?:export WARDEN_HOME=${QUOTED}\n)?(?:export WARDEN_SERVICE_PREFIX=${QUOTED}\n)?exec ${QUOTED} ${QUOTED} "\$@"\n$`);
export interface CommandFile { node: string; cli: string; home: string | undefined }
function textOf(path: string, limit: number): string | undefined {
  if (!isAbsolute(path)) return undefined;
  try {
    const found = statSync(path);
    return found.isFile() && found.size <= limit ? readFileSync(path, "utf8") : undefined;
  } catch { return undefined; }
}
/** The command file that setup writes. This only reads it. undefined: another file, also one that differs in one character. */
export function commandFile(path: string): CommandFile | undefined {
  const [home, , node, cli] = (COMMAND_FILE.exec(textOf(path, MAX_FILE) ?? "")?.slice(1) ?? []).map((part: string | undefined) => part?.replaceAll("'\\''", "'"));
  if (!node || !cli || [home, node, cli].some((path) => path !== undefined && !isAbsolute(path))) return undefined;
  return { node, cli, home };
}

/** "WARDEN_HOME=/data", "process.env.WARDEN_HOME = x" and "WARDEN_HOME: x". Not "$WARDEN_HOME", which only reads it. */
const SETS_HOME = /(?<![\w${])WARDEN_HOME["'\]]*\s*(?:=(?!=)|:(?!-))/;
const isCommandText = (text: string) => text.includes("# Warden MCP command") && text.includes("WARDEN_HOME");
const setsHome = (text: string) => SETS_HOME.test(text) || isCommandText(text);
/** A script that sets WARDEN_HOME itself, in a form that setup does not write. The update does not know which folder that is. */
export const setsDataFolder = (path: string): boolean => { const text = scriptText(path); return text !== undefined && setsHome(text); };

/** A variable, a home folder for a shell, a line break or an operator. Only the name of an existing file can have an operator in it, such as "/srv/R&D". It does not open the file. */
const isComplex = (word: string, part: boolean) => /[$`\n\r\0]|^~/.test(word)
  // A part of an argument, such as "/srv/R&D" of "/srv/R&D 2/cli.js", has no file. No shell reads it here, and systemd only knows ";".
  || (part ? /;$/.test(word) : /[;&|<>()]/.test(word) && !(isAbsolute(word) && existsSync(word)));

/**
 * A script without its comments. A comment starts nothing. The first line can name the program that reads the script. This reads no shell
 * language: it removes a comment behind a command only when no other sign in the line can give "#" another meaning.
 */
const withoutComments = (text: string) => text.split("\n").filter((line, i) => i === 0 || !/^\s*(?:#|\/\/)/.test(line))
  .map((line, i) => i === 0 || /["'`\\${}]/.test(line) ? line : line.replace(/\s#.*$/, "")).join("\n");

export type Use = "runs" | "unclear" | undefined;
/** runs: the command starts a file in the folder. undefined: it starts Warden from another folder. unclear: every other command. */
export function judge(command: ServiceCommand, inside: Inside): Use {
  const { args, folder, ends } = command;
  const [program, ...rest] = args;
  if (!program || ends === "unknown" || args.length > (ends === "joined" ? MAX_JOINED : MAX_ARGS) || args.reduce((sum, arg) => sum + arg.length, 0) > (ends === "joined" ? MAX_PATH : MAX_CHARACTERS) || args.some((arg) => arg.length > MAX_PATH) || args.some((arg) => isComplex(arg, ends === "joined"))) return "unclear";
  if (isAbsolute(program) && inside(program)) return "runs";
  if (NODE.test(program) || (isAbsolute(program) && NODE.test(basename(program)))) {
    // A link can give a shell or a version manager this name, and a script can have it too.
    if (isAbsolute(program) && (!NODE.test(basename(canonical(program))) || look(program) === "other")) return "unclear";
    return script({ ...command, args: rest }, inside);
  }
  if (!isAbsolute(program)) return "unclear";
  if (isEntry(program)) return undefined;
  const file = commandFile(program);
  if (file) return judge({ args: [file.node, file.cli, ...rest], folder, ends }, inside);
  return basename(program) === READER && look(program) === "native" ? undefined : "unclear";
}

/** The arguments of Node.js. */
function script({ args: all, folder, ends }: ServiceCommand, inside: Inside): Use {
  const args = all.slice(all.findIndex((arg) => !NODE_FLAG.test(arg)));
  const [first] = args;
  if (!first || first.startsWith("-") || (folder === undefined && !isAbsolute(first))) return "unclear";
  // Without clear ends, the script can have one or more of the next words in its name.
  const paths = (ends === "exact" ? [first] : args.map((_, i) => args.slice(0, i + 1).join(" "))).map((path) => isAbsolute(path) ? path : `${folder}/${path}`);
  if (paths.some(inside)) return "runs";
  const found = paths.filter((path) => look(path) !== "missing" || isEntry(path));
  return found.length && found.every(isEntry) ? undefined : "unclear";
}

/** The program is Warden itself and nothing changes its folder, so a relative path of the service starts from the folder of the command. */
export const keepsFolder = (command: ServiceCommand): boolean => command.folder !== undefined && judge(command, () => false) === undefined;

/**
 * The command starts Warden itself, without a shell, a script or another program before it. So nothing changes the environment, and the data
 * folder that the service manager shows is the one that Warden uses. The service managers can find a program without a path in more than
 * one folder, so its path must be complete.
 */
export const startsWarden = (command: ServiceCommand): boolean =>
  isAbsolute(command.args[0] ?? "") && judge(command, () => false) === undefined && !command.args.some((arg) => arg.startsWith("--home"));

const mode = (path: string): number | undefined => { try { const found = statSync(path); return found.isFile() ? found.mode : undefined; } catch { return undefined; } };
/** The user can start this file. It does not open the file. */
const isProgram = (path: string) => ((mode(path) ?? 0) & 0o111) !== 0;
/** A name for a script. It says nothing about the text, and nothing opens a file only because of its name. */
const SCRIPT = /\.(?:[cm]?[jt]sx?|sh|bash|zsh|fish|command|py|rb|pl)$/i;
const SHELL = /^(?:ba|z|da|a|k|mk|c|tc)?sh$|^(?:fish|su)$/;

/**
 * The words before the program or the script. flag: a word that stands alone. value: an option whose value is the next word. Every other
 * option ends the search: the word after it can be its value, and that can be a private file.
 */
interface Start { flag: RegExp; value?: RegExp }
interface Launcher extends Start {
  /** It takes "NAME=value" before the program. */
  sets?: true;
  /** The number of words before the program, such as the time of timeout. */
  words?: number;
  /** The program comes only after this word. */
  sub?: string;
  /** An option that changes the working folder. */
  moves?: RegExp;
  /** It does not know "--" as the end of its options. */
  noEnd?: true;
}
const NOTHING = /^(?!)/;
/** A value such as a number, the name of a user or "pipefail". */
const SHORT = /^[\w.+-]+$/;
/** They start the program that comes after their own options. */
const LAUNCHERS: Record<string, Launcher> = {
  env: { flag: /^(?:-|-[iv]+|--ignore-environment|--debug|--unset=.*|--chdir=.*)$/, value: /^(?:-u|--unset|-P|-C|--chdir)$/, sets: true, moves: /^(?:-C|--chdir)/ },
  exec: { flag: /^-[cl]+$/, value: /^-a$/ },
  command: { flag: /^-p$/ }, nohup: { flag: NOTHING }, busybox: { flag: NOTHING, noEnd: true }, time: { flag: /^-[lp]+$/ },
  nice: { flag: /^(?:-n?-?\d+|--adjustment=.*)$/, value: /^(?:-n|--adjustment)$/ },
  ionice: { flag: /^-(?:t|[cn]\d)$/, value: /^-[cn]$/ },
  chrt: { flag: /^-[rfbio]$/, words: 1 },
  caffeinate: { flag: /^-[dimsu]+$/, value: /^-[tw]$/ },
  setsid: { flag: /^(?:-[cfw]+|--ctty|--fork|--wait)$/ },
  sudo: { flag: /^(?:-[EHnkbSP]+|--chdir=.*|--user=.*|--group=.*)$/, value: /^(?:-[ugDC]|--user|--group|--chdir)$/, sets: true, moves: /^(?:-D|--chdir)/ },
  doas: { flag: /^-n$/, value: /^-[uC]$/ },
  timeout: { flag: /^(?:-v|--(?:foreground|preserve-status|verbose|signal=.*|kill-after=.*))$/, value: /^(?:-[ks]|--signal|--kill-after)$/, words: 1 },
  stdbuf: { flag: /^(?:-[ioe].+|--(?:input|output|error)=.*)$/, value: /^-[ioe]$/ },
  arch: { flag: /^-(?:arm64e?|x86_64h?|i386)$/, value: /^-(?:arch|d|e)$/, noEnd: true },
  flock: { flag: /^(?:-[nesxuFo]+|--(?:nonblock|nb|exclusive|shared|close|no-fork|timeout=.*|wait=.*))$/, value: /^(?:-[wE]|--timeout|--wait|--conflict-exit-code)$/, words: 1 },
  "dumb-init": { flag: /^(?:-[cv]+|--single-child|--verbose|--)$/, value: /^(?:-r|--rewrite)$/ }, tini: { flag: /^-(?:[gsv]+|-)$/, value: /^-[pe]$/ },
  "systemd-inhibit": { flag: /^--(?:what|who|why|mode)=.*$/ },
  // The package manager can have a version, such as "pnpm@9".
  corepack: { flag: NOTHING },
  npx: { flag: /^(?:-y|--yes|--no|--no-install|--)$/, value: /^(?:-p|--package)$/ },
  uv: { flag: NOTHING, sub: "run" }, poetry: { flag: NOTHING, sub: "run" }, pipenv: { flag: NOTHING, sub: "run" },
};
interface Runtime extends Start {
  names: RegExp;
  /** An option whose value is a file with code. */
  loads?: RegExp;
  /** A word that can come before the script. */
  sub?: RegExp;
}
const VERSION = String.raw`[-@]?[\d.]*$`;
const RUNTIMES: Runtime[] = [
  { names: new RegExp(`^node(?:js)?${VERSION}`), loads: /^(?:-r|--require|--import|--loader|--experimental-loader)$/,
    flag: /^--(?!(?:eval|print|check|test|run)=)(?:no-[\w-]+|enable-source-maps|preserve-symlinks(?:-main)?|expose-gc|inspect(?:-brk)?|watch|permission|experimental-(?:strip-types|transform-types|vm-modules|sqlite|require-module)|trace-(?:warnings|uncaught|deprecation)|use-(?:system|openssl|bundled)-ca|[\w-]+=.*)$/,
    value: /^(?:--env-file|--env-file-if-exists|--conditions|-C|--title|--watch-path|--max-old-space-size)$/ },
  { names: /^bun$/, flag: /^(?:-b|--(?!(?:eval|print)=)(?:bun|smol|watch|hot|silent|no-[\w-]+|[\w-]+=.*))$/, value: /^(?:--env-file|--cwd|--config)$/, loads: /^(?:-r|--preload|--require|--import)$/, sub: /^run$/ },
  { names: /^deno$/, flag: /^(?:-[Aq]|--(?:(?:allow|deny)-[\w-]+|no-[\w-]+|unstable[\w-]*|watch|cached-only|quiet|[\w-]+=.*))$/, value: /^(?:-c|--config|--import-map|--cert)$/, sub: /^(?:run|serve)$/ },
  { names: /^(?:tsx|ts-node)$/, flag: /^--(?!(?:eval|print)=)(?:no-[\w-]+|enable-source-maps|[\w-]+=.*)$/, value: /^(?:--tsconfig|--env-file|--project)$/, loads: /^(?:-r|--require|--import)$/, sub: /^watch$/ },
  { names: new RegExp(`^(?:python|pypy)${VERSION}`), flag: /^-(?:[bBdEiIOPqsSuvx]+|[WX].+)$/, value: /^-[WX]$/ },
  { names: new RegExp(`^ruby${VERSION}`), flag: /^-(?:[wvU]+|W\d?|[Ir].+)$/, value: /^-[Ir]$/ },
  { names: new RegExp(`^perl${VERSION}`), flag: /^-(?:[wWtTX]+|[IMm].+)$/, value: /^-I$/ },
  { names: new RegExp(`^php${VERSION}`), flag: /^-(?:[qn]|d.+)$/, value: /^-[dc]$/ },
  { names: /^osascript$/, flag: NOTHING, value: /^-l$/ },
];
/** They start a command from the "scripts" of a package.json. */
const PACKAGE_RUNNER = /^(?:npm|pnpm|yarn|bun)(?:@[\w.+-]+)?$/;

/** The environment of a service: "NAME=value". inherited: the service manager gives it to every service, so it says nothing about one of them. */
export interface Environment { own: readonly string[]; inherited?: readonly string[] | undefined }
const NO_ENVIRONMENT: Environment = { own: [] };
const pairs = (entries: readonly string[] = []) => entries.map((entry): [string, string] => { const at = entry.indexOf("="); return at < 0 ? [entry, ""] : [entry.slice(0, at), entry.slice(at + 1)]; });

/** What a command runs as code. files: its programs and scripts. shell: a shell reads the file. texts: commands from a package.json. */
interface Code { files: { path: string; shell: boolean; folder: string | undefined }[]; texts: string[] }

/**
 * Finds the files that a command runs as code: its program, and the script of a shell or of a language. Other arguments can name private
 * files, such as a database or a config. So a file is only in the list when the words before it leave no doubt about its position. Its name and
 * its permissions prove nothing.
 */
function addCode({ args, folder, ends, named }: ServiceCommand, code: Code, environment: Environment): void {
  const exact = ends === "exact";
  const [program = ""] = args;
  const rest = args.slice(named ? 2 : 1);
  const full = (path: string) => path.length > MAX_PATH ? [] : isAbsolute(path) ? [path] : folder === undefined || !path ? [] : [`${folder}/${path}`];
  // Without clear ends, the script can have one or more of the next words in its name.
  const addScript = (i: number, shell = false) => { for (const path of (exact ? [rest[i] ?? ""] : rest.slice(i, i + MAX_JOINED).map((_, n) => rest.slice(i, i + n + 1).join(" "))).flatMap(full)) code.files.push({ path, shell, folder }); };
  const addText = (i: number) => {
    // Without clear ends, the quotes of the text are lost. A word with a space or an operator in it had some.
    if (exact || rest.slice(i).every((word) => word === "&&" || /^(?:\d?>&\d|&>>?|\|)$/.test(word) || !/[\s;&|]/.test(word))) addCodeInText(exact ? rest[i] ?? "" : rest.slice(i).join(" "), folder, code, environment);
  };
  if (program.includes("/")) for (const path of full(program)) code.files.push({ path, shell: false, folder });
  const name = basename(program);

  const launcher = Object.hasOwn(LAUNCHERS, name) ? LAUNCHERS[name]! : undefined;
  if (launcher) {
    let at = folder;
    let words = launcher.words ?? 0;
    let sub = launcher.sub;
    // After "--", no word is an option.
    let ended = false;
    // Without clear ends, a value can have a space in it. Then the next words are a part of it. A number or the name of a user has none.
    let unsure = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      const split = name === "env" && !ended ? /^(?:-[iv]*S|--split-string(?:=|$))([^]*)$/.exec(arg) : null;
      if (split) {
        // env makes arguments of this text, and they come before the next words. Only plain words are clear.
        const text = (split[1] || (rest[++i] ?? "")).trim();
        return unsure || !PLAIN_WORDS.test(text) ? undefined : addCode({ args: ["env", ...text.split(/[ \t]+/), ...rest.slice(i + 1)], folder: at, ends }, code, environment);
      }
      const takes = !ended && (launcher.value?.test(arg) ?? false);
      if (!ended && arg === "--" && !launcher.noEnd) ended = true;
      else if (takes || (!ended && launcher.flag.test(arg)) || (launcher.sets && /^\w+=/.test(arg))) {
        if (!exact && (takes ? !SHORT.test(rest[i + 1] ?? "") : arg.includes("="))) unsure = true;
        if (!ended && launcher.moves?.test(arg)) {
          const to = takes ? rest[i + 1] ?? "" : arg.slice(arg.indexOf("=") + 1);
          at = isAbsolute(to) ? to : at === undefined || !to ? undefined : `${at}/${to}`;
        }
        if (takes) i++;
      } else if (name === "flock" && arg === "-c" && words === 0 && !unsure) return addText(i + 1);
      else if (arg.startsWith("-")) return;
      else if (sub !== undefined) { if (arg !== sub) return; sub = undefined; }
      else if (words > 0) words--;
      // Something must start, so the last word that is no option is the program.
      else return unsure && rest.slice(i + 1).some((word) => !word.startsWith("-")) ? undefined : addCode({ args: rest.slice(i), folder: at, ends }, code, environment);
    }
    return;
  }

  if (SHELL.test(name)) {
    const su = name === "su";
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) return /[soO]/.test(arg) || rest[i + 1]?.startsWith("-") ? undefined : addText(i + 1);
      if (su ? /^(?:-[sgGw]|--shell)$/.test(arg) : /^(?:[-+][a-zA-Z]*[oO]|--rcfile|--init-file)$/.test(arg)) { if (!exact && !SHORT.test(rest[i + 1] ?? "")) return; i++; }
      else if (su && (/^-[lmp]*$/.test(arg) || arg === "--login" || !arg.startsWith("-"))) continue;
      else if (!su && arg === "--") return addScript(i + 1, true);
      // With "-s", the shell reads its commands from another place, and each word is an argument.
      else if (!su && (/^[-+][abefhiklmnpruvxBCEHP]+$/.test(arg) || /^--(?:login|norc|noprofile|posix|no-config|no-rcs)$/.test(arg))) continue;
      else return su || /^[-+]/.test(arg) ? undefined : addScript(i, true);
    }
    return;
  }

  if (PACKAGE_RUNNER.test(name)) addPackageScripts(rest, folder, code, environment);
  const runtime = RUNTIMES.find(({ names }) => names.test(name));
  if (!runtime) return;
  let sub = runtime.sub;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    const [option = "", value] = /^(--?[\w-]+)=(.*)$/.exec(arg)?.slice(1) ?? [arg];
    // Node.js starts a command of package.json only with this option.
    if (option === "--run" && NODE.test(name)) return addPackageScripts([value ?? rest[i + 1] ?? ""], folder, code, environment);
    if (runtime.loads?.test(option)) {
      for (const path of full(value ?? rest[++i] ?? "")) code.files.push({ path, shell: false, folder });
      if (!exact) return;
    } else if (runtime.value?.test(arg)) { if (!exact) return; i++; }
    else if (runtime.flag.test(arg)) { if (!exact && arg.includes("=")) return; }
    else if (arg === "--") return addScript(i + 1);
    else if (arg.startsWith("-")) return;
    else if (sub?.test(arg)) sub = undefined;
    else return addScript(i);
  }
}

/**
 * The commands that a package manager starts by their name in the nearest package.json. A package.json is no private file. The words after "--"
 * go to the command, so they count only when no word before it is the name of one, as in "npm run -- start".
 */
function addPackageScripts(args: readonly string[], folder: string | undefined, code: Code, environment: Environment): void {
  const at = args.findIndex((arg) => /^(?:--prefix|--dir|--cwd|-C)(?:=|$)/.test(arg));
  const given = at < 0 ? undefined : /=(.*)$/.exec(args[at]!)?.[1] ?? args[at + 1];
  let dir = given === undefined ? folder : isAbsolute(given) ? given : folder === undefined ? undefined : join(folder, given);
  if (dir === undefined) return;
  while (!existsSync(join(dir, "package.json")) && dir !== dirname(dir)) dir = dirname(dir);
  const scripts = manifestOf(dir)?.scripts;
  if (typeof scripts !== "object" || scripts === null) return;
  const end = args.indexOf("--");
  const head = end < 0 ? args : args.slice(0, end);
  const words = head.some((arg) => Object.hasOwn(scripts, arg)) ? head : args;
  for (const [name, text] of Object.entries(scripts)) {
    if (typeof text !== "string" || !words.includes(name.replace(/^(?:pre|post)(?=.)/, "")) && !words.includes(name) || code.texts.includes(text) || code.texts.length > MAX_FILES) continue;
    code.texts.push(text);
    addCodeInText(text, dir, code, environment);
  }
}

/** A whole word in quotes, or a value after "NAME=", without any sign that has a meaning in quotes or outside them. A space stays a part of the word. */
const PLAIN_QUOTES = /(?<=^|[\s;&|<>])(\w+=)?(["'])([^"'\\$`;&|<>()#~\n\0]+)\2(?=$|[\s;&|<>])/g;
const PLAIN_WORDS = /^[^\s"'\\$`;&|<>()#]+(?:[ \t]+[^\s"'\\$`;&|<>()#]+)*$/;
/**
 * The input or the output of a command is a file or another output, such as ">>/srv/app.log 2>&1", "</dev/null" or ">> \"$HOME/app.log\"". This
 * starts nothing, and nothing opens the file. A digit is a part of it only behind a space. "<<", "<(" and "$(" stay, so they are not clear.
 */
const REDIRECTION = /(?:(?<=\s)\d)?(?:>&\d|(?:&?(?<![<>])>>?|(?<![<>])<)[ \t]*(?:"[^"'\\`()\n]+"|[^\s"'\\`;&|<>()#]+))(?=$|[\s;&|<>])/g;
/**
 * The same for the text that a shell gets. This does not read shell language. Only a text without any quote, variable or other sign has clear
 * positions: one or more lists of plain words, with "&&", ";", "|" or a line break between them. In every other text, no position is clear, so
 * the update opens no file that it names. Four forms are also clear: a variable of the service as the program, "$@" at the end of a line, quotes
 * around a whole plain word, and a file or another output for the input and the output.
 */
function addCodeInText(text: string, folder: string | undefined, code: Code, environment: Environment): void {
  if (text.length > MAX_CHARACTERS) return;
  const values = new Map(pairs([...environment.inherited ?? [], ...environment.own]));
  const clear = text.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n").trim()
    // First the words in quotes, then the files. So a quote around more than one word stays, and the text is not clear.
    .replace(PLAIN_QUOTES, (_, name: string | undefined, _quote, word: string) => (name ?? "") + word.replace(/\s/g, "\0"))
    .replace(REDIRECTION, " ")
    .replace(/[ \t]+"\$@"[ \t]*$/gm, "")
    .replace(/^(exec[ \t]+)?("?)\$(?:\{(\w+)\}|(\w+))\2(?=[\s|]|$)/, (all, exec: string | undefined, _, a?: string, b?: string) => {
      const value = values.get(a ?? b!) ?? "";
      return isAbsolute(value) && PLAIN_WORDS.test(value) && !/\s/.test(value) ? `${exec ?? ""}${value}` : all;
    });
  const parts = clear.split(/&&|[;|\n]/).map((part) => part.trim()).filter(Boolean);
  if (!parts.every((part) => PLAIN_WORDS.test(part))) return;
  let at = folder;
  for (const part of parts) {
    const words = part.split(/[ \t]+/).map((word) => word.replace(/^~(?=\/)/, () => homedir()).replaceAll("\0", " "));
    const args = words.slice(words.findIndex((word) => !/^\w+=/.test(word)));
    if (args[0] === "cd") at = args.length !== 2 ? undefined : isAbsolute(args[1]!) ? args[1] : at === undefined ? undefined : `${at}/${args[1]}`;
    else if (!/^\w+=/.test(args[0]!)) addCode({ args: args.slice(0, MAX_ARGS), folder: at, ends: "exact" }, code, environment);
  }
}

/** The text of a script. undefined: a compiled program, a large file, no file, or a file of Warden itself. */
function scriptText(path: string): string | undefined {
  const text = commandFile(path) || isEntry(path) ? undefined : textOf(path, MAX_SCRIPT);
  return text?.includes("\0") ? undefined : text;
}
/** The most files that one command can lead to. */
const MAX_FILES = 50;
/** The code that a command starts, also when a script of plain commands starts another script. */
function codeOf(command: ServiceCommand, environment: Environment): { paths: string[]; texts: string[] } {
  const code: Code = { files: [], texts: [] };
  addCode(command, code, environment);
  const texts: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < code.files.length && seen.size < MAX_FILES; i++) {
    const { path, shell, folder } = code.files[i]!;
    if (seen.has(path)) continue;
    seen.add(path);
    const text = scriptText(path);
    if (text === undefined) continue;
    texts.push(text);
    if (shell || /^#![ \t]*(?:\/\S+\/)?(?:env[ \t]+(?:-S[ \t]*)?)?(?:\S+\/)?(?:ba|z|da|a|k|mk)?sh(?:[ \t]|\r?\n)/.test(text)) addCodeInText(text, folder, code, environment);
  }
  return { paths: [...seen], texts: [...texts, ...code.texts] };
}

/** The command files of Warden that a command starts. The program can have any name, because --bin-dir and a link can change it. */
export const commandFiles = (command: ServiceCommand, environment = NO_ENVIRONMENT): CommandFile[] => codeOf(command, environment).paths.flatMap((path) => commandFile(path) ?? []);

/** Programs that only copy files. They open no data of Warden, also when they copy its folder. */
const COPY = /^(?:rsync|cp|ditto)$/;
/** The options of rsync that start another program, also in a short form. */
const COPY_STARTS = /^(?:-(?!-)[^=]*e|--(?:rs|da|ea|config))/;
export const onlyCopies = ({ args: [program = "", ...rest], ends }: ServiceCommand): boolean =>
  ends !== "unknown" && isAbsolute(program) && COPY.test(basename(program)) && look(program) === "native"
  && !rest.some((arg) => arg.includes("$") || (basename(program) === "rsync" && COPY_STARTS.test(arg)));

/** The database that a verified reader of WhatsApp messages opens. Nothing opens it here. Without clear ends, it is one of these paths. */
export function readerDatabases(command: ServiceCommand): string[] {
  const { args, ends } = command;
  if (basename(args[0] ?? "") !== READER || !startsWarden(command)) return [];
  return args.flatMap((arg, i) => {
    if (arg !== "--db" || i === 0) return [];
    if (ends === "exact") return args.slice(i + 1, i + 2);
    const rest = args.slice(i + 1);
    const end = rest.indexOf("--socket");
    return rest.slice(0, end < 0 ? undefined : end).map((_, n, all) => all.slice(0, n + 1).join(" "));
  });
}

const WORD_END = /[\s"'`;&|<>()=:,]+/;
/** "~/x" and "$HOME/x" name a place in the home folder. */
const fromHome = (word: string) => word.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, () => homedir());

/**
 * The paths that the words of a command can name, also the words in a shell command. It reads no shell language: this only looks for a sign of
 * Warden. The arguments of the WhatsApp reader are the database of another app and a socket, so nothing looks at them.
 */
export function pathsIn({ args: all, folder }: ServiceCommand): string[] {
  const args = basename(all[0] ?? "") === READER ? all.slice(0, 1) : all;
  const words = new Set([...args, ...args.flatMap((arg) => arg.slice(0, MAX_CHARACTERS).split(WORD_END))].map(fromHome).filter((word) => word.includes("/") && word.length <= MAX_PATH).slice(0, MAX_ARGS));
  return [...(folder === undefined ? [] : [folder]), ...[...words].flatMap((word) => isAbsolute(word) ? [word] : folder === undefined ? [] : [`${folder}/${word}`])];
}

/** The commands of a service. Without them, the arguments count from each folder. */
export interface ServiceCommands { args: readonly string[]; folders: readonly string[]; commands?: readonly ServiceCommand[] | undefined }
const commandsOf = ({ args, folders, commands }: ServiceCommands): readonly ServiceCommand[] =>
  commands ?? (folders.length ? folders : [undefined]).map((folder) => ({ args, folder, ends: "exact" }));

export function usesFolder(service: ServiceCommands, dir: string): Use {
  const found = commandsOf(service).map((command) => judge(command, insideOf(dir)));
  return found.includes("runs") ? "runs" : found.find(Boolean);
}
/** The words of a command that is not simple have the folder in them, and not only a longer path such as "/srv/warden-old". Only for a message: this proves nothing. */
export const mentions = (service: ServiceCommands, dir: string): boolean => usesFolder(service, dir) !== undefined
  && service.args.some((arg) => arg.split(dir).some((after, i, all) => i > 0 && /(?:^|[\s"'`=:(;&|])$/.test(all[i - 1]!) && /^(?:$|[/\s"'`:;&|)])/.test(after)));

/** The command starts a script that sets another data folder than the service. */
export const hidesDataFolder = (command: ServiceCommand, environment = NO_ENVIRONMENT): boolean => codeOf(command, environment).texts.some((text) => SETS_HOME.test(withoutComments(text)) || isCommandText(text));
const usesWarden = (command: ServiceCommand, inside: Inside): boolean => judge(command, inside) === "runs" || pathsIn(command).some(inside);
/** The word "warden", but not "vaultwarden". */
const NAME = /(?<![a-z])warden(?![a-z])/i;
/**
 * A word in a command that is the name of the Warden command, with or without a relative path, or a variable such as $WARDEN_BIN. It can be
 * anywhere in a shell command. This reads no shell language, so a word with another meaning also counts.
 */
const COMMAND_WORD = /(?:^|[\s"'`;&|<>(){}\\])(?:[^\s"'`;&|<>(){}\\/][^\s"'`;&|<>(){}\\]*\/)?warden(?:-whatsapp-reader)?(?=$|[\s"'`;&|<>(){}\\])|(?<![a-z])WARDEN_[A-Z]/i;
/** The arguments of Warden in a service. They are a sign when a variable hides the program. */
const SERVE = /(?<![\w-])(?:service|web)["'`]?[\s,]+["'`]?serve(?![\w-])/;
/** The words after these programs are names of other computers. */
const REMOTE = /^(?:ssh|autossh|mosh|scp|sftp)$/;

/** The name of the Warden command as a word in a script or in a variable, also at the end of a path, but not in a web address. */
const TEXT_WORD = /(?:^|[\s"'`;&|<>(){}[\],=:\\])(?:[^\s"'`;&|<>(){}[\],=:\\]*(?<!\/)\/)?warden(?:-whatsapp-reader)?(?=$|[\s"'`;&|<>(){}[\],@\\])/m;
/** A variable such as $WARDEN_BIN. A client of Warden uses the last four, and a script that only reads WARDEN_HOME starts nothing. */
const TEXT_VARIABLE = /(?<![A-Za-z])WARDEN_(?!HOME|URL|TOKEN|HOST|PORT)[A-Z]/;
/** The most paths in one script that the update looks at. */
const MAX_WORDS = 5000;
type Named = (path: string) => boolean;
const looksLikeWarden = (path: string, named: Named) => named(path) && (SCRIPT.test(path) || basename(path) === "warden" || isProgram(path));
/** A text that names the Warden command or a program of Warden. It opens no file that the text names. */
function namesWarden(text: string, inside: Inside, named: Named): boolean {
  const code = withoutComments(text);
  const plain = [homedir(), canonical(homedir())].reduce((rest, home) => home === "/" ? rest : rest.replaceAll(home, "~"), code);
  return TEXT_WORD.test(plain) || TEXT_VARIABLE.test(plain) || SERVE.test(plain)
    || [...new Set([code, ...code.split(WORD_END)].map(fromHome).filter((word) => isAbsolute(word) && word.length <= MAX_PATH && !word.includes("\n")))].slice(0, MAX_WORDS).some((path) => inside(path) || looksLikeWarden(path, named));
}

/** They say where the service runs or what it looks for, not what it starts. */
const NO_PROGRAM = /^(?:PATH|PWD|OLDPWD|HOME|WARDEN_HOME|WARDEN_SERVICE_PREFIX)$/;
/** The name of a user, a computer or a database can also be "warden". */
const ONLY_NAME = /(?:USER|LOGNAME|NAME|HOST|DATABASE|DB|LABEL|GROUP|TITLE)$/i;
/** A variable of the service names a program of Warden. An inherited one, or only a name, counts when the command or its script uses it. */
function environmentNames(command: ServiceCommand, texts: readonly string[], environment: Environment, inside: Inside, named: Named): boolean {
  const used = new Set([...command.args, ...texts].flatMap((text) => [...text.matchAll(/\$\{?(\w+)|\benv(?:iron)?(?:\.|\[["'])(\w+)/g)].map((m) => m[1] ?? m[2]!)));
  const names = ([name, value]: [string, string]) => !NO_PROGRAM.test(name) && namesWarden(value, inside, named);
  return pairs(environment.own).some((pair) => (used.has(pair[0]) || pair[1].includes("/") || !ONLY_NAME.test(pair[0])) && names(pair))
    || pairs(environment.inherited).some((pair) => used.has(pair[0]) && names(pair));
}

/**
 * The service belongs to Warden, so the update must know its data folder: its name says so, the program or a script that it starts has the
 * name in its path, its command, a script or a variable names Warden, or it uses a path in a Warden package. This only finds a sign. It proves
 * no data folder. The home folder of the user does not count, because the user can also have this name.
 */
export const belongsToWarden = (label: string, command: ServiceCommand, inside: Inside, environment = NO_ENVIRONMENT): boolean => {
  const homes = [homedir(), canonical(homedir())];
  const named = (path: string) => NAME.test(homes.reduce((rest, at) => within(rest, at) ? rest.slice(at.length) : rest, path));
  if (NAME.test(label) || usesWarden(command, inside) || pathsIn(command).some((path) => looksLikeWarden(path, named))) return true;
  if (!REMOTE.test(basename(command.args[0] ?? "")) && (command.args.some((arg) => COMMAND_WORD.test(arg)) || (/[$`]/.test(command.args.join(" ")) && SERVE.test(command.args.join(" "))))) return true;
  const { paths, texts } = codeOf(command, environment);
  return [command.args[0] ?? "", ...paths].some((path) => named(path) || (isAbsolute(path) && inside(path))) || texts.some((text) => namesWarden(text, inside, named))
    || environmentNames(command, texts, environment, inside, named);
};
