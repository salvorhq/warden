import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { privateWrite } from "../token-files.js";

/**
 * macOS ties Full Disk Access to the reader's code signature. A rebuild gives a new CDHash,
 * so the grant no longer applies. warden whatsapp check compares the CDHash with the last good one.
 */
export function parseCdhash(codesignOutput: string): string | null {
  return /^CDHash=([0-9a-f]{40,64})$/m.exec(codesignOutput)?.[1] ?? null;
}

export function readerCdhash(path: string): string | null {
  if (!existsSync(path)) return null;
  const result = spawnSync("codesign", ["-dvvv", path], { encoding: "utf8" });
  return parseCdhash(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
}

export function lastGoodCdhash(statePath: string): string | null {
  try { return (JSON.parse(readFileSync(statePath, "utf8")) as { cdhash?: unknown }).cdhash as string ?? null; } catch { return null; }
}

export function saveGoodCdhash(statePath: string, cdhash: string): void {
  privateWrite(statePath, JSON.stringify({ cdhash, checked_at: new Date().toISOString() }) + "\n");
}

/** The extra lines for a failed check. */
export function identityNote(current: string | null, lastGood: string | null, readerPath: string): string[] {
  if (current === null) return [`The reader program is missing: ${readerPath}. Run npm run build:reader.`];
  if (lastGood !== null && lastGood !== current) {
    return [
      "The reader program changed since the last good check. Its code signature is new.",
      `Give Full Disk Access again to ${readerPath}, then run warden service restart.`,
    ];
  }
  return [`Give Full Disk Access to ${readerPath}, then run warden service restart.`];
}
