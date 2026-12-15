import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";

/**
 * a macOS sandbox (Seatbelt) for child processes that parse untrusted files.
 * Node's permission model does not block the network, so the kernel sandbox does that work.
 * The profile denies everything, then allows only the listed programs and paths. It never allows the network.
 */
export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

export interface SandboxPolicy {
  /** Programs the process may exec, as literal paths. Give the real path and the path that is started. */
  exec: string[];
  /** Folders (and their content) that the process may read. */
  read: string[];
  /** Single files or folders (not their content) that the process may read. */
  readLiteral?: string[];
  /** Folders (and their content) that the process may write. */
  write: string[];
}

/** An SBPL string literal: a backslash and a double quote get a backslash. Paths must be absolute and free of control characters. */
export function sbplString(path: string): string {
  if (!isAbsolute(path)) throw new Error(`Sandbox paths must be absolute: ${JSON.stringify(path)}`);
  if (/[\x00-\x1f\x7f]/.test(path)) throw new Error("Sandbox paths must not contain control characters.");
  return `"${path.replace(/[\\"]/g, "\\$&")}"`;
}

/** No trailing slash: a subpath with one does not match the folder itself. */
const clean = (path: string): string => isAbsolute(path) ? normalize(path).replace(/(.)\/+$/, "$1") : path;
const filters = (kind: "literal" | "subpath", paths: string[]): string[] =>
  [...new Set(paths.map(clean))].map((path) => `(${kind} ${sbplString(path)})`);

/** The parent folders of each path. Node resolves real paths, so it must stat (not list or read) each parent. */
function parents(paths: string[]): string[] {
  const out = new Set<string>();
  for (const path of paths) for (let dir = dirname(clean(path)); !out.has(dir); dir = dirname(dir)) { out.add(dir); if (dir === "/") break; }
  return [...out];
}

/** Builds a deny-by-default profile. The macOS sandbox compares real paths, so resolve symlinks first. */
export function sandboxProfile(policy: SandboxPolicy): string {
  const literal = policy.readLiteral ?? [];
  const read = [...filters("literal", literal), ...filters("subpath", policy.read)];
  const lines = ["(version 1)", "(deny default)"];
  if (policy.exec.length) lines.push(`(allow process-exec ${filters("literal", policy.exec).join(" ")})`);
  if (read.length) lines.push(`(allow file-read* ${read.join(" ")})`);
  const stat = parents([...literal, ...policy.read, ...policy.write]);
  if (stat.length) lines.push(`(allow file-read-metadata ${filters("literal", stat).join(" ")})`);
  if (policy.write.length) lines.push(`(allow file-write* ${filters("subpath", policy.write).join(" ")})`);
  lines.push("(allow sysctl-read)", "(deny network*)");
  return `${lines.join("\n")}\n`;
}

/** Wraps a command so that it runs inside the profile. */
export function sandboxed(command: string, args: string[], profile: string, sandboxExec = SANDBOX_EXEC): [string, string[]] {
  return [sandboxExec, ["-p", profile, command, ...args]];
}

/** Runs `otool -L` on a binary and returns its output. Injectable for tests. */
export type OtoolRunner = (path: string) => string;
export const OTOOL = "/usr/bin/otool";
const runOtool: OtoolRunner = (path) =>
  execFileSync(OTOOL, ["-L", path], { encoding: "utf8", env: {}, timeout: 5000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });

/**
 * The most Homebrew binaries (the program and its libraries) that homebrewReadSet runs otool on. Above it, it fails closed.
 * This caps the cost, not the profile: one package can ship many libraries. Homebrew node 26 loads 94 binaries, and 72 of
 * them are abseil.
 */
export const MAX_OTOOL = 256;
/** The most Cellar packages that homebrewReadSet allows. Above it, it fails closed. This caps the width of the profile. */
export const MAX_PACKAGES = 32;
const brewCache = new Map<string, Pick<SandboxPolicy, "read" | "readLiteral">>();

/** The Homebrew prefix and the Cellar package folder of a real path, or null when the path is not in a Cellar package. */
export function cellarPackage(realPath: string): { prefix: string; folder: string } | null {
  const match = /^(\/.*?)\/Cellar\/([^/]+)\/([^/]+)\//.exec(realPath);
  return match ? { prefix: match[1]!, folder: `${match[1]}/Cellar/${match[2]}/${match[3]}` } : null;
}

/** The install names in `otool -L` output, without the first line (the file name). */
function installNames(output: string): string[] {
  return output.split("\n").slice(1).map((line) => /^\s+(.+?) \(compatibility version /.exec(line)?.[1]).filter((name): name is string => !!name);
}

/** The real path of a loader-relative library in the folder of the binary or in ../lib, or null when neither exists. */
function besideBinary(binary: string, name: string, realpath: (path: string) => string): string | null {
  for (const path of [join(dirname(binary), name), join(dirname(binary), "..", "lib", name)]) {
    try { return realpath(path); } catch { /* next */ }
  }
  return null;
}

/**
 * the reads that a Homebrew program needs: its own Cellar package folder, the Cellar package folder of each
 * Homebrew library it loads, and of each Homebrew library those load (one level more). dyld opens a library through its
 * `<prefix>/opt/<name>` link, so the link itself is a literal read. /usr/lib and /System come from the dyld shared cache
 * and stay closed. Returns null when the program is not in a Cellar package. Throws when otool fails, a library does not
 * resolve into a Cellar package, or the libraries pass the cap: the caller fails closed and does not widen the profile.
 * Cached per real path when the default otool runs. maxBinaries, maxPackages and maxDepth change the caps for a program that
 * needs more (ffmpeg). A cached set was made with the caps of its first call: each real path has one caller.
 */
export function homebrewReadSet(realProgramPath: string, options: { otool?: OtoolRunner; realpath?: (path: string) => string; maxBinaries?: number; maxPackages?: number; maxDepth?: number } = {}): Pick<SandboxPolicy, "read" | "readLiteral"> | null {
  const own = cellarPackage(realProgramPath);
  if (!own) return null;
  const cached = options.otool ? undefined : brewCache.get(realProgramPath);
  if (cached) return { read: [...cached.read], readLiteral: [...cached.readLiteral!] };
  const otool = options.otool ?? runOtool;
  const realpath = options.realpath ?? realpathSync;
  const { prefix } = own;
  const read = new Set([own.folder]);
  const literal = new Set<string>();
  const seen = new Set([realProgramPath]);
  const allow = (folder: string): void => {
    read.add(folder);
    if (read.size > (options.maxPackages ?? MAX_PACKAGES)) throw new Error("A Homebrew program loads too many packages.");
  };
  let level = [realProgramPath];
  // Depth 0 is the program, depth 1 its libraries. The libraries of depth 1 are added, and otool stops there.
  for (let depth = 0; depth < (options.maxDepth ?? 2) && level.length; depth++) {
    const next: string[] = [];
    for (const binary of level) {
      for (const name of installNames(otool(binary))) {
        const local = /^@(?:rpath|loader_path)\/(.+)$/.exec(name)?.[1];
        if (local) {
          // A library that the binary loads from its own package (Homebrew sets @loader_path/../lib). Follow its libraries too.
          const found = besideBinary(binary, local, realpath);
          if (!found || cellarPackage(found)?.prefix !== prefix) continue;
          allow(cellarPackage(found)!.folder);
          if (seen.has(found)) continue;
          seen.add(found);
          if (seen.size > (options.maxBinaries ?? MAX_OTOOL)) throw new Error("A Homebrew program loads too many libraries.");
          next.push(found);
          continue;
        }
        if (!name.startsWith(`${prefix}/`)) continue;
        const real = realpath(name);
        const pkg = cellarPackage(real);
        if (!pkg || pkg.prefix !== prefix) throw new Error(`A Homebrew library is outside a Cellar package: ${name}`);
        allow(pkg.folder);
        const [top, link] = name.slice(prefix.length + 1).split("/");
        if (top === "opt" && link) literal.add(`${prefix}/opt/${link}`);
        else if (top !== "Cellar") literal.add(name);
        if (seen.has(real)) continue;
        seen.add(real);
        if (seen.size > (options.maxBinaries ?? MAX_OTOOL)) throw new Error("A Homebrew program loads too many libraries.");
        next.push(real);
      }
    }
    level = next;
  }
  const result = { read: [...read], readLiteral: [...literal] };
  if (!options.otool) brewCache.set(realProgramPath, result);
  return { read: [...result.read], readLiteral: [...result.readLiteral] };
}
