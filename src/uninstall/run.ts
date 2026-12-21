import { basename } from "node:path";
import { DataChangedError, DataEntryError, removeData, removeTemp, SharedFolderError } from "./data.js";
import { keptEntries, keychainNote, sharedFolderNotice, type Plan } from "./plan.js";
import type { System } from "./ports.js";
import { applyEdit } from "./profiles.js";
import { removeProgram } from "./program.js";
import { stopProcesses, stopServices } from "./services.js";

const dataChanged = "The data folder changed after the plan was made. Run warden uninstall again.";

function removalFailure(path: string, data: Plan["data"], error: unknown): string {
  const cause = (error instanceof DataEntryError ? error.cause : error) as NodeJS.ErrnoException | undefined;
  // The folder recheck can fail before the removal loop. Report only a planned top-level name.
  const name = cause?.path?.startsWith(path + "/") ? cause.path.slice(path.length + 1).split("/", 1)[0] : undefined;
  const entry = error instanceof DataEntryError ? error.entry : data.entries?.remove.find(item => item.name === name)?.name;
  const code = cause?.code;
  return `Could not remove ${entry ?? basename(path)}: ${code && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : "UNKNOWN"}`;
}

export async function execute(s: System, plan: Plan, out: (line: string) => void): Promise<number> {
  const failures = [...plan.failures];
  const fail = (line: string) => { failures.push(line); out(line); };
  const report = { out, fail };
  const skip = stopServices(s, plan.jobs, report);
  if (skip) out("Warning: skipped the process sweep to protect other installs.");
  else {
    try { await stopProcesses(s, plan.pids, report); }
    catch { fail("Could not check the process list again."); }
  }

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
