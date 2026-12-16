#!/usr/bin/env node
// npm pack and npm publish run this first, so the tarball always holds freshly compiled code.
import { spawnSync } from "node:child_process";
import { chmodSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const result = spawnSync("npm", ["run", "build"], { cwd: repo, stdio: "inherit" });
if (result.status !== 0) { console.error("prepack: the build failed."); process.exit(1); }
chmodSync(join(repo, "dist", "cli.js"), 0o755);

// tsc does not delete output for a source file that no longer exists. Stop rather than ship a stale file.
const stale = [];
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (entry.name.endsWith(".js")) {
      const source = join(repo, "src", relative(join(repo, "dist"), path)).replace(/\.js$/, ".ts");
      if (!existsSync(source)) stale.push(relative(repo, path));
    }
  }
};
walk(join(repo, "dist"));
if (stale.length) { console.error(`prepack: dist/ holds files with no source. Delete dist/ and pack again:\n  ${stale.join("\n  ")}`); process.exit(1); }
