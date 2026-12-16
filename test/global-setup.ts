import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Build project code before test HOME isolation. Never install or run the production reader. */
export default function setup(): void {
  // The extract worker cannot import its libraries through a linked node_modules folder (test/extract-symlink.test.ts).
  if (lstatSync(fileURLToPath(new URL("../node_modules", import.meta.url))).isSymbolicLink()) {
    console.warn("[warden tests] node_modules is a symbolic link. 12 sandboxed text-extraction tests fail in this layout. Run npm ci in this folder.");
  }
  execFileSync("cargo", ["build", "--locked", "--manifest-path", fileURLToPath(new URL("../reader/Cargo.toml", import.meta.url))], {
    stdio: "pipe",
    env: { ...process.env, CARGO_TARGET_DIR: fileURLToPath(new URL("../reader/target", import.meta.url)) },
    timeout: 180_000,
  });
}
