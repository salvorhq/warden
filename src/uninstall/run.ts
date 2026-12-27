import { basename, join } from "node:path";
import { noAnswer, takeFolderLock } from "../setup/bridge-service.js";
import { DataChangedError, DataEntryError, removeData, removeTemp, SharedFolderError } from "./data.js";
import { keptEntries, keychainNote, sharedFolderNotice, type Plan } from "./plan.js";
import type { System } from "./ports.js";
import { applyEdit } from "./profiles.js";
import { removeProgram } from "./program.js";
import { bridgeService, holdBridge, labels, mayHaveToken, pairedSince, stopProcesses, stopServices, type Report } from "./services.js";

const dataChanged = "The data folder changed after the plan was made. Run warden uninstall again.";

function removalFailure(path: string, data: Plan["data"], error: unknown): string {
  const cause = (error instanceof DataEntryError ? error.cause : error) as NodeJS.ErrnoException | undefined;
  // The folder recheck can fail before the removal loop. Report only a planned top-level name.
  const name = cause?.path?.startsWith(path + "/") ? cause.path.slice(path.length + 1).split("/", 1)[0] : undefined;
  const entry = error instanceof DataEntryError ? error.entry : data.entries?.remove.find(item => item.name === name)?.name;
  const code = cause?.code;
  return `Could not remove ${entry ?? basename(path)}: ${code && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : "UNKNOWN"}`;
}

/** Says why a lock stays, because the uninstall command does not show the text of an error. False: the release failed. */
function release(lock: { release(): void }, out: (line: string) => void): boolean {
  try { lock.release(); return true; } catch (error) { out((error as Error).message); return false; }
}

export async function execute(s: System, plan: Plan, out: (line: string) => void): Promise<number> {
  if (s.platform !== "darwin") return await remove(s, plan, out);
  // No pair or disconnect command runs until the data and the program are gone.
  let lock: ReturnType<typeof takeFolderLock>;
  try { lock = takeFolderLock(s.layout.data, s.home); }
  catch (error) { out((error as Error).message); out("Nothing was changed."); return 1; }
  let released = false;
  let code = 1;
  try { code = await check(s, plan, out); } finally { released = release(lock, out); }
  return released ? code : 1;
}

async function check(s: System, plan: Plan, out: (line: string) => void): Promise<number> {
  let paired: Awaited<ReturnType<typeof pairedSince>>;
  try { paired = await pairedSince(s, plan.bridge); }
  catch (error) { out(`Cannot check the bridge service. ${(error as Error).message}`); out("Nothing was changed."); return 1; }
  if (paired === "unknown") { out(noAnswer(labels(s)[0]!)); out("Nothing was changed."); return 1; }
  if (paired === "paired") { out("The bridge of this Mac was paired after the plan was made. Nothing was changed. Run warden uninstall again."); return 1; }
  if (paired === "changed") { out("The bridge service of this Mac changed after the plan was made. Nothing was changed. Run warden uninstall again."); return 1; }
  return await remove(s, plan, out);
}

async function remove(s: System, plan: Plan, out: (line: string) => void): Promise<number> {
  const failures = [...plan.failures];
  const fail = (line: string) => { failures.push(line); out(line); };
  const report = { out, fail };
  const { skip, bridge } = await stopServices(s, plan.jobs, report);
  if (skip) out("Warning: skipped the process sweep to protect other installs.");
  else {
    try { await stopProcesses(s, plan.pids, report); }
    catch { fail("Could not check the process list again."); }
  }

  const unconfirmed = "launchd did not confirm that the bridge service stopped";
  let hold = bridge ? holdBridge(s) : unconfirmed;
  if (typeof hold !== "string") {
    // The service can come back after the first check. From here on, a new bridge process cannot take its lock.
    let service: Awaited<ReturnType<typeof bridgeService>> = "unknown";
    try { service = await bridgeService(s); } catch { /* No answer. */ }
    if (service !== "none") {
      release(hold, out);
      hold = service === "ours" ? "a bridge service of this Warden folder is still there" : unconfirmed;
    }
  }
  if (typeof hold === "string") {
    out(`Uninstall stopped, because ${hold}.`);
    for (const line of failures) out("  " + line);
    out(`Kept ${s.layout.data}, the warden program and the shell files.`);
    out("Correct the problem, then run warden uninstall again.");
    return 1;
  }
  let released = false;
  let code = 1;
  try { code = removeFiles(s, plan, failures, report); } finally { released = release(hold, out); }
  return released ? code : 1;
}

function removeFiles(s: System, plan: Plan, failures: string[], { out, fail }: Report): number {
  const report = { out, fail };
  const path = s.layout.data;
  let dataResult = `Kept ${path}`;
  if (plan.data.action === "none") dataResult = `Nothing to remove at ${path}`;
  if (plan.data.action === "unlink" || plan.data.action === "remove") {
    try {
      removeData(s, plan.data);
      if (plan.data.entries?.kept.length) {
        dataResult = `Kept ${path}. ${keptEntries(plan.data.entries.kept)}`;
      } else dataResult = plan.data.target ? `Removed link ${path}. Left ${plan.data.target} in place.` : `Removed ${path}`;
    } catch (error) {
      if (error instanceof SharedFolderError) {
        const notice = sharedFolderNotice(path, error.names);
        dataResult = `Refused to remove ${path}. ${dataChanged}`;
        out(notice.list);
        for (const step of notice.steps) out(step);
      } else dataResult = error instanceof DataChangedError ? dataChanged : removalFailure(path, plan.data, error);
      failures.push(dataResult);
    }
  }
  out(dataResult);
  // The command that removes the token must stay as long as the token can. With --keep-data, the owner chose to keep both.
  if (plan.data.action !== "keep" && mayHaveToken(s)) {
    out("Uninstall stopped, because a file with the bridge token can still be on this Mac.");
    for (const line of failures) out("  " + line);
    out("Kept the warden program and the shell files.");
    out(`To revoke this Mac and remove the token, run warden bridge disconnect. If the token stays, delete it by hand in ${join(path, "bridge")}, and revoke this Mac in Integrations in Hosted Warden.`);
    out("Then run warden uninstall again.");
    return 1;
  }

  const backups: string[] = [];
  for (const edit of plan.edits) {
    try {
      applyEdit(edit);
      backups.push(edit.backup);
      out(`Edited ${edit.path}. Backup: ${edit.backup}`);
    } catch { fail(`Could not edit ${edit.path}. Check ${edit.backup}.`); }
  }
  for (const file of plan.temp) {
    try { removeTemp(s, file); out(`Removed ${file.path}`); }
    catch { fail(`Could not remove ${file.path}.`); }
  }
  if (plan.linger) {
    if (!/^[A-Za-z0-9._-]+$/.test(s.username) || s.username.startsWith("-")) fail("Invalid username for loginctl.");
    else if (s.run("loginctl", ["disable-linger", s.username]).status !== 0) {
      fail(`Could not disable linger. Run sudo loginctl disable-linger ${s.username}`);
    } else out(`Disabled linger for ${s.username}.`);
  }
  removeProgram(s, plan.app, report);

  out(failures.length ? "Uninstall finished with failures." : "Uninstall complete.");
  for (const line of failures) out("  " + line);
  out(dataResult);
  for (const backup of backups) out(`Backup: ${backup}`);
  out("Open a new shell.");
  if (s.platform === "darwin") out(keychainNote);
  for (const line of plan.manual) out(line);
  out("To reinstall Warden, run ./install.sh from the Warden checkout.");
  return failures.length ? 1 : 0;
}
