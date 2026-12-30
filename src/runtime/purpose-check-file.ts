/**
 * The latest result of the purpose check, in <home>/run/purpose-check.json. The server writes it. The web app and
 * warden doctor are other processes and read it. It holds a fixed reason and times, and no text of the provider.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Paths } from "../ports/paths.js";
import { parsePurposeCheck, PURPOSE_CHECK_WORDS, type PurposeCheckResult, type PurposeCheckState } from "../resolver/purpose-check.js";
import { privateWrite } from "../token-files.js";

export const purposeCheckFile = (paths: Pick<Paths, "runDir">): string => join(paths.runDir, "purpose-check.json");

/** "none": no check has run yet. "unreadable": the file is there, but it is not a state that Warden wrote. */
export function readPurposeCheck(file: string): PurposeCheckState | "none" | "unreadable" {
  try {
    return parsePurposeCheck(JSON.parse(readFileSync(file, "utf8"))) ?? "unreadable";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "none" : "unreadable";
  }
}

/**
 * Records each result. The check that ends last wins. `log` gets one line when the check starts to fail, changes its
 * reason or works again, and one line when the file cannot be written.
 */
export function purposeCheckRecorder(file: string, log: (line: string) => void, now: () => Date = () => new Date()): (result: PurposeCheckResult) => void {
  const stored = readPurposeCheck(file);
  let last = typeof stored === "string" ? null : stored;
  let written = true;
  // A log that fails must not stop the write of the state.
  const tell = (line: string) => { try { log(line); } catch { /* The state file still gets the result. */ } };
  return (result) => {
    const at = now().toISOString();
    const before = last?.status === "failing" ? last : null;
    last = result.ok ? { version: 1, status: "ok", checked_at: at }
      : { version: 1, status: "failing", reason: result.reason, checked_at: at, failing_since: before?.failing_since ?? at };
    if (!result.ok && before?.reason !== result.reason) tell(`The purpose check is failing: ${PURPOSE_CHECK_WORDS[result.reason]}.`);
    else if (result.ok && before) tell("The purpose check works again.");
    try {
      privateWrite(file, JSON.stringify(last) + "\n");
      written = true;
    } catch {
      if (written) tell("Warden could not save the state of the purpose check.");
      written = false;
    }
  };
}
