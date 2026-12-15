import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { extractText, nodeInstall, packageScope, safeInstallFolder, TEXT_DEFAULTS, WORKER_PATH, workerSandbox } from "../src/extract/run.js";
import { cellarPackage, homebrewReadSet, MAX_OTOOL, MAX_PACKAGES, OTOOL, SANDBOX_EXEC, sandboxed, sandboxProfile, sbplString } from "../src/extract/sandbox.js";

/** the sandbox-exec profile for child processes that parse untrusted files. */
const HAS_SANDBOX = existsSync(SANDBOX_EXEC);
const HAS_OTOOL = existsSync(OTOOL);
const BREW_NODE = cellarPackage(realpathSync(process.execPath));
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "warden-sandbox-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("sandbox profile", () => {
  it("escapes a backslash and a double quote in SBPL strings", () => {
    expect(sbplString("/plain/path")).toBe('"/plain/path"');
    expect(sbplString('/we"ird\\dir (x)')).toBe('"/we\\"ird\\\\dir (x)"');
    expect(sbplString('/end\\')).toBe('"/end\\\\"');
  });

  it("refuses relative paths and control characters", () => {
    expect(() => sbplString("relative/path")).toThrow(/absolute/);
    expect(() => sbplString("/new\nline")).toThrow(/control/);
    expect(() => sbplString("/nul\0byte")).toThrow(/control/);
    expect(() => sandboxProfile({ exec: [], read: ["node_modules"], write: [] })).toThrow(/absolute/);
    expect(() => sandboxProfile({ exec: ['/bin/x")(allow network*)("'], read: [], write: [] })).not.toThrow();
  });

  it("denies by default, never allows the network and allows only the listed paths", () => {
    const profile = sandboxProfile({ exec: ["/opt/x/bin/node"], read: ["/data/lib/", "/data/lib"], readLiteral: ["/"], write: [] });
    expect(profile).toBe([
      "(version 1)",
      "(deny default)",
      '(allow process-exec (literal "/opt/x/bin/node"))',
      '(allow file-read* (literal "/") (subpath "/data/lib"))',
      '(allow file-read-metadata (literal "/") (literal "/data"))',
      "(allow sysctl-read)",
      "(deny network*)",
      "",
    ].join("\n"));
    const writer = sandboxProfile({ exec: [], read: [], write: ["/tmp/out"] });
    expect(writer).toContain('(allow file-write* (subpath "/tmp/out"))');
    expect(writer).not.toContain("process-exec");
  });

  it("an injected quote cannot close the string and add a rule", () => {
    const profile = sandboxProfile({ exec: ['/bin/x")(allow network*)("'], read: [], write: [] });
    expect(profile).toContain('(literal "/bin/x\\")(allow network*)(\\"")');
    expect(profile.split("\n").filter((l) => l.startsWith("(allow network"))).toEqual([]);
  });

  it("wraps a command for sandbox-exec", () => {
    expect(sandboxed("/bin/cat", ["a", "b"], "(version 1)")).toEqual([SANDBOX_EXEC, ["-p", "(version 1)", "/bin/cat", "a", "b"]]);
    expect(sandboxed("/bin/cat", [], "(version 1)", "/custom/sandbox-exec")[0]).toBe("/custom/sandbox-exec");
  });
});

describe("the node install folder", () => {
  const home = "/Users/fic";
  const folders = (execPath: string, realExec = execPath, h = home) => nodeInstall({ execPath, realExec, home: h }).read;

  it("refuses the home folder, a parent of it, the root and the shared roots", () => {
    expect(folders("/Users/fic/bin/node")).toEqual(["/Users/fic/bin"]);
    expect(folders("/Users/fic/bin/node", "/Users/fic/bin/node", "/Users/fic/work/me")).toEqual(["/Users/fic/bin"]);
    expect(folders("/bin/node")).toEqual(["/bin"]);
    expect(folders("/Users/bin/node")).toEqual(["/Users/bin"]);
    expect(folders("/var/bin/node")).toEqual(["/var/bin"]);
    expect(folders("/private/var/bin/node")).toEqual(["/private/var/bin"]);
    expect(folders("/usr/local/bin/node")).toEqual(["/usr/local/bin"]);
    // The binary's own folder and the folder of its real path, when they differ.
    expect(folders("/opt/tools/node", "/usr/local/bin/node")).toEqual(["/usr/local/bin", "/opt/tools"]);
    for (const folder of ["/", "/Users", "/private", "/var", "/opt", "/usr/local", "/opt/homebrew", "/private/tmp", home, "/Users/fic/work"])
      expect(safeInstallFolder(folder, "/Users/fic/work/me")).toBe(false);
  });

  it.runIf(process.platform === "darwin")("compares paths without case on macOS", () => {
    expect(folders("/users/FIC/bin/node")).toEqual(["/users/FIC/bin"]);
    expect(safeInstallFolder("/USERS", home)).toBe(false);
  });

  it("allows a safe prefix and a deep custom prefix", () => {
    expect(folders("/usr/local/opt/node/bin/node")).toEqual(["/usr/local/opt/node"]);
    expect(folders("/Users/fic/.local/share/mise/installs/node/24.5.0/bin/node")).toEqual(["/Users/fic/.local/share/mise/installs/node/24.5.0"]);
    expect(folders("/srv/tools/node-24/bin/node")).toEqual(["/srv/tools/node-24"]);
  });

  it("allows the toolcache node of GitHub Actions, which is below the home folder", () => {
    const runner = "/Users/runner";
    const node = `${runner}/hostedtoolcache/node/24.21.0/arm64/bin/node`;
    const otool = () => { throw new Error("otool runs only on a Cellar program"); };
    expect(nodeInstall({ execPath: node, realExec: node, home: runner, otool })).toEqual({ read: [`${runner}/hostedtoolcache/node/24.21.0/arm64`], readLiteral: [] });
    expect(sandboxProfile({ exec: [node], read: nodeInstall({ execPath: node, realExec: node, home: runner, otool }).read, write: [] }))
      .not.toContain(`(subpath ${sbplString(runner)})`);
  });
});

describe("Homebrew read set", () => {
  const P = "/opt/fake";
  const NODE = `${P}/Cellar/node/24.0.0/bin/node`;
  const otoolOut = (file: string, names: string[]) => `${file}:\n${names.map((n) => `\t${n} (compatibility version 1.0.0, current version 1.0.0)`).join("\n")}\n`;
  const REAL: Record<string, string> = {
    [`${P}/opt/libuv/lib/libuv.1.dylib`]: `${P}/Cellar/libuv/1.51.0/lib/libuv.1.dylib`,
    [`${P}/opt/openssl@3/lib/libssl.3.dylib`]: `${P}/Cellar/openssl@3/3.6.2/lib/libssl.3.dylib`,
    [`${P}/opt/openssl@3/lib/libcrypto.3.dylib`]: `${P}/Cellar/openssl@3/3.6.2/lib/libcrypto.3.dylib`,
    [`${P}/opt/zstd/lib/libzstd.1.dylib`]: `${P}/Cellar/zstd/1.5.7_1/lib/libzstd.1.5.7.dylib`,
    [`${P}/opt/deep/lib/libdeep.dylib`]: `${P}/Cellar/deep/1.0/lib/libdeep.dylib`,
    [`${P}/lib/libplain.dylib`]: `${P}/Cellar/plain/2.0/lib/libplain.dylib`,
  };
  const realpath = (path: string): string => { const real = REAL[path] ?? (path.startsWith(`${P}/Cellar/`) ? path : undefined); if (!real) throw new Error(`ENOENT ${path}`); return real; };
  const TREE: Record<string, string[]> = {
    [NODE]: [`${P}/opt/libuv/lib/libuv.1.dylib`, `${P}/opt/openssl@3/lib/libssl.3.dylib`, "/usr/lib/libc++.1.dylib", "/System/Library/Frameworks/Security.framework/Versions/A/Security", "@rpath/libx.dylib"],
    [REAL[`${P}/opt/libuv/lib/libuv.1.dylib`]!]: [`${P}/opt/libuv/lib/libuv.1.dylib`, `${P}/lib/libplain.dylib`],
    [REAL[`${P}/opt/openssl@3/lib/libssl.3.dylib`]!]: [`${P}/opt/openssl@3/lib/libssl.3.dylib`, `${P}/Cellar/openssl@3/3.6.2/lib/libcrypto.3.dylib`, `${P}/opt/zstd/lib/libzstd.1.dylib`],
    // Depth 2: listed, but otool does not run on it.
    [REAL[`${P}/opt/zstd/lib/libzstd.1.dylib`]!]: [`${P}/opt/deep/lib/libdeep.dylib`],
  };

  it("allows the program's package, the packages of its Homebrew libraries one level down, and their opt links", () => {
    const calls: string[] = [];
    const otool = (file: string) => { calls.push(file); return otoolOut(file, TREE[file] ?? []); };
    const set = homebrewReadSet(NODE, { otool, realpath })!;
    expect(set.read).toEqual([
      `${P}/Cellar/node/24.0.0`, `${P}/Cellar/libuv/1.51.0`, `${P}/Cellar/openssl@3/3.6.2`, `${P}/Cellar/plain/2.0`, `${P}/Cellar/zstd/1.5.7_1`,
    ]);
    expect(set.readLiteral).toEqual([`${P}/opt/libuv`, `${P}/opt/openssl@3`, `${P}/lib/libplain.dylib`, `${P}/opt/zstd`]);
    // The fake realpath finds @rpath/libx.dylib next to the binary, in the node package, so otool follows it too.
    expect(calls).toEqual([NODE, `${P}/Cellar/libuv/1.51.0/lib/libuv.1.dylib`, `${P}/Cellar/openssl@3/3.6.2/lib/libssl.3.dylib`, `${P}/Cellar/node/24.0.0/bin/libx.dylib`]);
    expect(set.read.join()).not.toMatch(/deep|\/usr\/lib|\/System/);
  });

  it("follows a loader-relative library in the package, and the full closure when maxDepth allows", () => {
    // jpeg-xl loads libjxl_cms by @rpath, and libjxl_cms loads little-cms2: the real ffmpeg needs depth 3.
    const PROGRAM = `${P}/Cellar/ffmpeg/7.1/bin/ffmpeg`;
    const JXL = `${P}/Cellar/jpeg-xl/0.11.1/lib/libjxl.0.11.dylib`;
    const CMS = `${P}/Cellar/jpeg-xl/0.11.1/lib/libjxl_cms.0.11.dylib`;
    const LCMS = `${P}/Cellar/little-cms2/2.16/lib/liblcms2.2.dylib`;
    const links: Record<string, string> = { [`${P}/opt/jpeg-xl/lib/libjxl.0.11.dylib`]: JXL, [`${P}/opt/little-cms2/lib/liblcms2.2.dylib`]: LCMS, [CMS]: CMS };
    const resolve = (path: string): string => { const real = links[path] ?? (path === PROGRAM ? path : undefined); if (!real) throw new Error(`ENOENT ${path}`); return real; };
    const tree: Record<string, string[]> = {
      [PROGRAM]: [`${P}/opt/jpeg-xl/lib/libjxl.0.11.dylib`, "@rpath/libmissing.dylib"],
      [JXL]: ["@rpath/libjxl_cms.0.11.dylib"],
      [CMS]: [`${P}/opt/little-cms2/lib/liblcms2.2.dylib`],
    };
    const otool = (file: string) => otoolOut(file, tree[file] ?? []);
    expect(homebrewReadSet(PROGRAM, { otool, realpath: resolve })!.read).not.toContain(`${P}/Cellar/little-cms2/2.16`);
    expect(homebrewReadSet(PROGRAM, { otool, realpath: resolve, maxDepth: 16 })).toEqual({
      read: [`${P}/Cellar/ffmpeg/7.1`, `${P}/Cellar/jpeg-xl/0.11.1`, `${P}/Cellar/little-cms2/2.16`], readLiteral: [`${P}/opt/jpeg-xl`, `${P}/opt/little-cms2`],
    });
    expect(() => homebrewReadSet(PROGRAM, { otool, realpath: resolve, maxDepth: 16, maxBinaries: 2 })).toThrow(/too many/);
  });

  it("returns null outside a Cellar package and fails closed when otool or a library fails", () => {
    expect(homebrewReadSet("/usr/local/bin/node", { otool: () => { throw new Error("not called"); } })).toBeNull();
    expect(() => homebrewReadSet(NODE, { otool: () => { throw new Error("ENOENT /usr/bin/otool"); }, realpath })).toThrow(/otool/);
    expect(() => homebrewReadSet(NODE, { otool: (f) => otoolOut(f, [`${P}/opt/gone/lib/libgone.dylib`]), realpath })).toThrow(/ENOENT/);
    const outside = (path: string) => path === `${P}/lib/libodd.dylib` ? "/elsewhere/libodd.dylib" : path;
    expect(() => homebrewReadSet(NODE, { otool: (f) => otoolOut(f, [`${P}/lib/libodd.dylib`]), realpath: outside })).toThrow(/outside a Cellar/);
    const many = (f: string) => f === NODE ? otoolOut(f, Array.from({ length: 70 }, (_, i) => `${P}/Cellar/lib${i}/1.0/lib/lib${i}.dylib`)) : otoolOut(f, []);
    expect(() => homebrewReadSet(NODE, { otool: many, realpath })).toThrow(/too many/);
  });

  it("caps packages, not libraries: one package with many libraries passes, too many packages fail closed", () => {
    // Homebrew node 26 loads 72 abseil libraries. The binaries pass the old cap of 64, the packages do not.
    const abseil = Array.from({ length: 80 }, (_, i) => `${P}/opt/abseil/lib/libabsl_${i}.2508.0.0.dylib`);
    const links = (path: string): string => {
      const absl = /^\/opt\/fake\/opt\/abseil\/lib\/(.+)$/.exec(path)?.[1];
      return absl ? `${P}/Cellar/abseil/20250814.1/lib/${absl}` : realpath(path);
    };
    // Each abseil library loads the others, as the real ones do.
    const otool = (f: string) => otoolOut(f, f === NODE ? [...abseil, `${P}/opt/libuv/lib/libuv.1.dylib`] : f.includes("/abseil/") ? abseil.slice(0, 10) : []);
    const set = homebrewReadSet(NODE, { otool, realpath: links })!;
    expect(abseil.length + 1).toBeGreaterThan(64);
    expect(set.read).toEqual([`${P}/Cellar/node/24.0.0`, `${P}/Cellar/abseil/20250814.1`, `${P}/Cellar/libuv/1.51.0`]);
    expect(set.readLiteral).toEqual([`${P}/opt/abseil`, `${P}/opt/libuv`]);
    // MAX_PACKAGES packages in all (the program's own counts) pass. One more fails.
    const packages = (n: number) => (f: string) => f === NODE ? otoolOut(f, Array.from({ length: n }, (_, i) => `${P}/Cellar/lib${i}/1.0/lib/lib${i}.dylib`)) : otoolOut(f, []);
    expect(homebrewReadSet(NODE, { otool: packages(MAX_PACKAGES - 1), realpath })!.read).toHaveLength(MAX_PACKAGES);
    expect(() => homebrewReadSet(NODE, { otool: packages(MAX_PACKAGES), realpath })).toThrow(/too many packages/);
    // The binary cap still bounds the otool runs.
    const libs = Array.from({ length: MAX_OTOOL }, (_, i) => `${P}/opt/abseil/lib/libabsl_${i}.dylib`);
    expect(() => homebrewReadSet(NODE, { otool: (f) => otoolOut(f, f === NODE ? libs : []), realpath: links })).toThrow(/too many libraries/);
  });

  it.skipIf(!BREW_NODE)("a Homebrew node with a failing otool gives failed and starts no worker", async () => {
    let spawned = 0;
    const spawnSpy = ((command: string, args: string[], options: never) => { spawned++; return spawn(command, args, options); }) as never;
    const result = await extractText("text/plain", Buffer.from("fictional"), { ...TEXT_DEFAULTS, sandbox: true },
      { sandboxExec: process.execPath, spawn: spawnSpy, otool: () => { throw new Error("otool is missing"); } });
    expect(result).toEqual({ status: "failed", chars: 0, truncated: false });
    expect(spawned).toBe(0);
  });
});

describe("the package scope of the worker", () => {
  it("lists package.json in each folder up to the package root, as single files", () => {
    const has = new Set(["/srv/app/package.json"]);
    expect(packageScope("/srv/app/dist/extract", (path) => has.has(path)))
      .toEqual(["/srv/app/dist/extract/package.json", "/srv/app/dist/package.json", "/srv/app/package.json"]);
    expect(packageScope("/a/b", () => false)).toEqual(["/a/b/package.json", "/a/package.json", "/package.json"]);
  });

  it("the worker profile allows the repo package.json as a literal, not the repo folder", () => {
    const repo = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
    const profile = sandboxProfile(workerSandbox(WORKER_PATH));
    expect(profile).toContain(`(literal ${sbplString(join(repo, "package.json"))})`);
    expect(profile).not.toContain(`(subpath ${sbplString(repo)})`);
  });
});

describe.skipIf(!HAS_SANDBOX)("sandbox-exec on this Mac", () => {
  it("reads a path with a quote and a backslash, and nothing beside it", () => {
    const dir = join(scratch, 'we"ird\\dir (x)');
    mkdirSync(dir);
    writeFileSync(join(dir, "inside.txt"), "fictional inside");
    writeFileSync(join(scratch, "outside.txt"), "fictional outside");
    const profile = sandboxProfile({ exec: ["/bin/cat"], read: [dir], readLiteral: ["/"], write: [] });
    const run = (file: string) => { const [command, args] = sandboxed("/bin/cat", [file], profile); return spawnSync(command, args, { encoding: "utf8" }); };
    expect(run(join(dir, "inside.txt")).stdout).toBe("fictional inside");
    const outside = run(join(scratch, "outside.txt"));
    expect(outside.status).not.toBe(0);
    expect(outside.stdout).toBe("");
  });

  /** A node child under the worker profile, without Node's own permission flags, so only the sandbox blocks it. */
  async function probe(useSandbox: boolean, port: number, target: string, read: string): Promise<{ connect: string; write: string; read: string }> {
    const dir = mkdtempSync(join(scratch, "probe-"));
    const script = join(dir, "probe.mjs");
    writeFileSync(script, `import { connect } from "node:net";
import { readFileSync, writeFileSync } from "node:fs";
const [port, target, other] = process.argv.slice(2);
const net = await new Promise((resolve) => {
  const socket = connect(Number(port), "127.0.0.1");
  socket.once("connect", () => { socket.destroy(); resolve("connected"); });
  socket.once("error", (error) => resolve(error.code ?? "error"));
  setTimeout(() => { socket.destroy(); resolve("no_answer"); }, 3000).unref();
});
let write = "wrote";
try { writeFileSync(target, "fictional"); } catch (error) { write = error.code; }
let read = "read";
try { readFileSync(other); } catch (error) { read = error.code; }
process.stdout.write(JSON.stringify({ connect: net, write, read }));
`);
    const args = ["--openssl-config=/dev/null", script, String(port), target, read];
    const [command, argv] = useSandbox ? sandboxed(process.execPath, args, sandboxProfile(workerSandbox(script))) : [process.execPath, args];
    const child = spawn(command, argv, { env: {}, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
    await new Promise((resolve) => child.on("close", resolve));
    return JSON.parse(out) as { connect: string; write: string; read: string };
  }

  it("a sandboxed node child cannot open a TCP connection to 127.0.0.1, write a file in tmpdir or read the repo", async () => {
    let accepted = 0;
    const server: Server = createServer((socket) => { accepted++; socket.destroy(); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const repoFile = fileURLToPath(new URL("../package.json", import.meta.url));

      // Control: the same probe without the sandbox connects, writes and reads.
      const openTarget = join(scratch, "control.txt");
      expect(await probe(false, port, openTarget, repoFile)).toEqual({ connect: "connected", write: "wrote", read: "read" });
      expect(existsSync(openTarget)).toBe(true);
      expect(accepted).toBe(1);

      const target = join(realpathSync(tmpdir()), `warden-sandbox-probe-${process.pid}-${Date.now()}.txt`);
      const seen = await probe(true, port, target, repoFile);
      expect(seen.connect).toBe("EPERM");
      expect(seen.write).toBe("EPERM");
      expect(seen.read).toBe("EPERM");
      expect(existsSync(target)).toBe(false);
      expect(accepted).toBe(1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  /** A file in a Cellar package that node does not load, or null. */
  function otherCellarFile(): string | null {
    if (!BREW_NODE) return null;
    const allowed = new Set(workerSandbox(process.argv[1] ?? "/").read);
    const cellar = `${BREW_NODE.prefix}/Cellar`;
    const folders = (dir: string) => readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    for (const name of folders(cellar)) for (const version of folders(join(cellar, name))) {
      const folder = join(cellar, name, version);
      const receipt = join(folder, "INSTALL_RECEIPT.json");
      if (!allowed.has(folder) && existsSync(receipt)) return receipt;
    }
    return null;
  }
  const OTHER = HAS_OTOOL ? otherCellarFile() : null;

  it.skipIf(!HAS_OTOOL || !BREW_NODE)("the profile allows node's own Cellar package and the packages it loads, not all of Cellar or opt", () => {
    const profile = sandboxProfile(workerSandbox(process.argv[1] ?? "/"));
    expect(profile).toContain(`(subpath ${sbplString(BREW_NODE!.folder)})`);
    expect(profile).not.toContain(`(subpath ${sbplString(`${BREW_NODE!.prefix}/Cellar`)})`);
    expect(profile).not.toContain(`(subpath ${sbplString(`${BREW_NODE!.prefix}/opt`)})`);
    expect(profile).not.toContain(`(literal ${sbplString(`${BREW_NODE!.prefix}/Cellar`)}) (subpath`);
  });

  it.skipIf(!HAS_OTOOL || !OTHER)("a sandboxed node child cannot read a file in another Cellar package", async () => {
    const port = 9; // No listener needed: the probe only reports the connect result.
    expect((await probe(false, port, join(scratch, "c2.txt"), OTHER!)).read).toBe("read");
    const seen = await probe(true, port, join(scratch, "s2.txt"), OTHER!);
    expect(seen.read).toBe("EPERM");
    expect(seen.connect).toBe("EPERM");
  });

  it.skipIf(!HAS_OTOOL)("the narrowed sandbox still extracts a docx-sized text with the real node", async () => {
    const limits = { ...TEXT_DEFAULTS, sandbox: true };
    expect(await extractText("text/csv", Buffer.from("item,cost\nboots,80\n"), limits)).toMatchObject({ status: "ok", text: "item,cost\nboots,80" });
  });
});
