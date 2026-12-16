#!/usr/bin/env node
// only the compiled Rust reader gets Full Disk Access.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runtimeHome = resolve(process.env.WARDEN_HOME ?? join(homedir(), ".config", "warden"));
// a checkout builds into reader/target. An npm install folder can be shared or read-only, so it builds under WARDEN_HOME.
const packaged = !existsSync(join(repo, "src"));
const targetDir = packaged ? join(runtimeHome, "build", "reader-target") : join(repo, "reader", "target");

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: repo, encoding: "utf8", ...options });
  if (result.error || result.status !== 0) throw new Error(`${command} failed. ${result.stderr ?? ""}`.trim());
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid()) {
    throw new Error(`Use a directory that you own: ${path}`);
  }
  chmodSync(path, 0o700);
}

/** A hash of everything that goes into the reader binary. The same source gives the same hash. */
function sourceHash() {
  const root = join(repo, "reader");
  const files = ["Cargo.toml", "Cargo.lock", "build.rs"];
  const walk = (dir) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const rel = join(dir, entry.name);
      if (entry.isDirectory()) walk(rel); else files.push(rel);
    }
  };
  walk("src");
  const hash = createHash("sha256");
  for (const rel of files.sort()) { hash.update(rel + "\0"); hash.update(readFileSync(join(root, rel))); hash.update("\0"); }
  return hash.digest("hex");
}

/**
 * The signing identity. A certificate identity gives a designated requirement of identifier + certificate,
 * so Full Disk Access survives rebuilds. Ad-hoc signing ties the grant to one cdhash: every new build loses it.
 */
function signingIdentity() {
  if (process.env.WARDEN_SIGNING_IDENTITY) return process.env.WARDEN_SIGNING_IDENTITY;
  const file = join(runtimeHome, "signing-identity");
  return existsSync(file) ? readFileSync(file, "utf8").trim() || null : null;
}

function main() {
  if (process.platform !== "darwin") throw new Error("The reader install needs macOS.");
  const cargo = spawnSync("cargo", ["--version"], { stdio: "ignore" });
  if (cargo.error || cargo.status !== 0) {
    // Rust is needed only for the optional WhatsApp reader. Stop with a clear message and no error.
    console.log("Rust (cargo) is not installed, so the WhatsApp reader is not built. The rest of Warden works without it.\n" +
      "To add the reader: install Rust from https://rustup.rs, then run warden setup again (or npm run build:reader in a checkout).");
    return;
  }
  const force = process.argv.includes("--force");
  privateDirectory(runtimeHome);
  const binDirectory = join(runtimeHome, "bin");
  privateDirectory(binDirectory);
  const target = join(binDirectory, "warden-whatsapp-reader");
  const stampPath = join(binDirectory, "warden-whatsapp-reader.source");
  const hash = sourceHash();
  const identity = signingIdentity();
  const stamp = `${hash} ${identity ?? "adhoc"}`;
  // The installed reader is replaced only when its source or signing identity changes. Restarts never touch it.
  if (!force && existsSync(target) && existsSync(stampPath) && readFileSync(stampPath, "utf8").trim() === stamp) {
    console.log(`The reader is unchanged (source ${hash.slice(0, 12)}). Nothing installed.`);
    return;
  }
  // The build ID is the source hash, so the same source gives the same binary.
  run("cargo", ["build", "--release", "--locked", "--manifest-path", join(repo, "reader", "Cargo.toml")], {
    env: { ...process.env, WARDEN_READER_BUILD_ID: hash.slice(0, 16), CARGO_TARGET_DIR: targetDir },
    stdio: "inherit",
  });
  const staging = mkdtempSync(join(binDirectory, ".reader-"));
  try {
    const output = join(staging, "warden-whatsapp-reader");
    copyFileSync(join(targetDir, "release", "warden-whatsapp-reader"), output);
    chmodSync(output, 0o700);
    const libraries = run("otool", ["-L", output]).split("\n").slice(1).map(line => line.trim()).filter(Boolean);
    if (libraries.some(line => !line.startsWith("/usr/lib/") && !line.startsWith("/System/Library/"))) {
      throw new Error("The reader links a library outside the macOS system folders.");
    }
    // Hardened runtime disables DYLD injection and unsigned executable memory.
    run("codesign", ["--sign", identity ?? "-", "--identifier", "dev.warden.whatsapp-reader", "--options", "runtime", "--timestamp=none", "--force", output]);
    const requirement = run("codesign", ["-d", "-r-", output]);
    if (identity && /cdhash/.test(requirement)) throw new Error("The signed reader still has a cdhash requirement. Check the signing identity.");
    run("codesign", ["--verify", "--strict", output]);
    const signature = run("codesign", ["-dvvv", output]);
    const cdhash = /^CDHash=([0-9a-f]{40,64})$/m.exec(signature)?.[1];
    if (!cdhash || !signature.includes("Identifier=dev.warden.whatsapp-reader")) {
      throw new Error("The reader signature could not be verified.");
    }
    renameSync(output, target);
    writeFileSync(stampPath, stamp + "\n", { mode: 0o600 });
    console.log(`Installed ${target}\nCDHash: ${cdhash}\nSigned by: ${identity ?? "ad-hoc"}`);
    if (identity) console.log("If this reader already has Full Disk Access under this identity, it keeps it. A grant made for an older ad-hoc build does not count: run warden doctor whatsapp, which shows the fix. Then run warden service restart.");
    else console.log("Ad-hoc signature: the Full Disk Access grant is tied to this one build. Give it Full Disk Access, then run warden service restart. Set a signing identity to stop this (see README).");
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

try { main(); }
catch (error) { console.error(`Reader build stopped: ${error.message}`); process.exitCode = 1; }
