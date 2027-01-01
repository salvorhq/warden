/**
 * The one file-mode rule for secret files (refactor plan, section 2.9 and Phase 2).
 *
 * Rule: a secret file has mode 0600.
 * - "refuse": the file is not used when its mode is not exactly 0600. These are the checks that main had before
 *   Phase 2 (agent token files, the web token, the web session key, the web sessions file, the funnel tokens).
 * - "warn": the file is used, and the Logger gets one "secret_file_mode" event when the group or others have any
 *   access. Phase 2 adds this for the files that had no check before. It does not refuse and it does not chmod.
 *
 * A later phase can change a "warn" to "refuse" here, in one place. Never change a "refuse" to "warn".
 */
import { statSync } from "node:fs";
import { basename } from "node:path";
import type { Logger } from "./logger.js";

export type SecretFileKind =
  | "agent_token" | "web_token" | "web_session_key" | "web_sessions" | "funnel_token"
  | "google_token" | "upstream_key" | "upstream_credentials" | "beeper_credentials" | "webhook_key" | "env";

export const SECRET_FILE_MODE = 0o600;

export type SecretFileRule =
  | { kind: SecretFileKind; onBad: "refuse"; message: string }
  | { kind: SecretFileKind; onBad: "warn"; logger: Logger };

const octal = (mode: number) => `0${mode.toString(8).padStart(3, "0")}`;

/**
 * Checks the mode of one secret file. Returns true when the mode passes.
 * "refuse" throws an Error with the given message when the mode is not 0600.
 * "warn" logs and returns false when the group or others have access. The event holds the kind, the file name and
 * the mode. It holds no content.
 * A missing file throws the error of statSync, as the checks on main did.
 */
export function checkSecretFile(path: string, rule: SecretFileRule): boolean {
  const mode = statSync(path).mode & 0o777;
  if (rule.onBad === "refuse") {
    if (mode !== SECRET_FILE_MODE) throw new Error(rule.message);
    return true;
  }
  if ((mode & 0o077) === 0) return true;
  rule.logger.event("secret_file_mode", { kind: rule.kind, file: basename(path), mode: octal(mode), wanted: octal(SECRET_FILE_MODE), action: "warn" });
  return false;
}

/** False only when the file is confirmed absent. It throws when Warden cannot tell, such as for a folder without access. */
export function filePresent(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * A cheap signature of one file from stat only: inode, size, modification time, change time and mode.
 * A write through privateWrite makes a new inode, and a chmod changes the change time, so the stamp changes.
 * null: the file does not exist or cannot be read.
 */
export function statStamp(path: string): string | null {
  try {
    const s = statSync(path, { bigint: true });
    return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.mode & 0o777n}`;
  } catch { return null; }
}
