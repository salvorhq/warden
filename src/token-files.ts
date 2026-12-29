import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { localPaths, type Paths } from "./ports/paths.js";
import { checkSecretFile } from "./ports/secret-files.js";

/** The paths that the agent token files need. The default is for the process edge only (the CLI). */
type TokenPaths = Pick<Paths, "tokenFile" | "legacyTokenFile">;

/** Names that "warden token" and the token files use for something else. An agent with one of them could not show or replace its token. */
export const RESERVED_TOKEN_NAMES: readonly string[] = Object.freeze(["web", "funnel", "funnel-upstream"]);

export function tokenPath(id: string, paths: TokenPaths = localPaths()): string {
  return paths.tokenFile(id);
}

export function privateWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

/** The same as privateWrite, but after an error the temporary file stays. It is for a record whose temporary file has the same effect. */
export function privateWriteKept(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try { writeFileSync(fd, content); } finally { closeSync(fd); }
  renameSync(temporary, path);
}

/** Deletes a file and waits for the disk, so a power loss cannot bring it back after a later database commit. */
export function removeDurably(path: string): void {
  rmSync(path, { force: true });
  let folder: number | undefined;
  try { folder = openSync(dirname(path), "r"); fsyncSync(folder); } catch { /* No folder, or a file system that cannot sync one. */ }
  finally { if (folder !== undefined) closeSync(folder); }
}

export function savedToken(id: string, paths: TokenPaths = localPaths()): { path: string; token: string } {
  const canonical = paths.tokenFile(id);
  const legacy = paths.legacyTokenFile(id);
  const path = existsSync(canonical) ? canonical : !["funnel", "funnel-upstream"].includes(id) ? legacy : canonical;
  if (!existsSync(path)) throw new Error("No saved token exists for this agent. Use warden token rotate <agent-id> to save a new token.");
  checkSecretFile(path, { kind: "agent_token", onBad: "refuse", message: "The token file must use mode 0600." });
  return { path, token: readFileSync(path, "utf8").trim() };
}
