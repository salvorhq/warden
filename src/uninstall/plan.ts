import { join } from "node:path";
import { insideFolder, inspectData, tempFiles } from "./data.js";
import { scanClients } from "./mcp-scan.js";
import type { System } from "./ports.js";
import { planEdits } from "./profiles.js";
import { program } from "./program.js";
import { bridgeState, mayHaveToken, processes, services } from "./services.js";

export const keychainNote = "Warden keeps no Keychain items.";

export function sharedFolderNotice(path: string, names: string[]) {
  const more = names.length > 20 ? ` and ${names.length - 20} more` : "";
  return {
    list: `Unknown entries: ${names.slice(0, 20).join(", ")}${more}`,
    steps: [
      `Remove Warden's own entries by hand from ${path} or move the other files away.`,
      "Then run warden uninstall again. To keep the folder, use --keep-data.",
    ],
  };
}

export function buildPlan(s: System, keepData: boolean, disableLinger: boolean) {
  const kept: string[] = [];
  const manual: string[] = [];
  const warnings: string[] = [];
  const failures: string[] = [];
  const jobs = services(s, kept, failures, warnings);
  const bridge = bridgeState(s, jobs.owned);
  if (bridge.device === "unreadable") failures.push("Cannot check the bridge device file.");
  let pids = new Map<number, string>();
  if (jobs.shared) warnings.push(`Warning: skipped the process sweep. Another service uses this program: ${jobs.shared}`);
  else if (jobs.skip) warnings.push("Skipped the process check because another install may own a service.");
  else {
    try { pids = processes(s); }
    catch { failures.push("Could not list Warden processes."); }
  }
  const { data: path } = s.layout;
  let data: ReturnType<typeof inspectData>;
  try { data = inspectData(s, keepData); }
  catch { data = { action: "refuse", reason: "cannot inspect the folder" }; }
  const copies = [...(data.copies ?? [])].map(name => join(path, name));
  const protectedFolders = data.action === "refuse" || data.action === "keep" ? [path] : copies;
  const canChange = (file: string, recursive = false) => {
    try {
      if (!protectedFolders.some(dir => insideFolder(dir, file) || (recursive && insideFolder(file, dir)))) return true;
      kept.push(file);
    } catch { failures.push(`Cannot check whether ${file} overlaps the data folder.`); }
    return false;
  };
  if (data.action === "refuse") {
    failures.push(`Refused to remove ${path}. Reason: ${data.reason}.`);
    const unknown = data.entries?.unknown;
    if (unknown?.length) {
      const notice = sharedFolderNotice(path, unknown);
      kept.push(notice.list);
      manual.push(...notice.steps);
    } else {
      manual.push("Check WARDEN_HOME before you remove any files.");
      manual.push("To remove Warden by hand, follow the steps under Uninstall in docs/install.md.");
    }
  }
  jobs.owned = jobs.owned.filter(job => canChange(job.path));
  if (data.action === "keep" || data.action === "refuse") kept.push(path);
  if (data.target) kept.push(`Link target ${data.target} stays in place.`);
  if (data.action === "remove" && data.entries?.kept.length) {
    kept.push(path, keptEntries(data.entries.kept));
  }
  for (const copy of copies) {
    kept.push(`${copy} (older copy made by warden data migrate, delete by hand if you no longer need it)`);
  }
  for (const db of data.databases ?? []) {
    manual.push(`Warning: db_path ${db.path} is NOT removed (${db.source}). Check this path by hand.`);
  }
  const databases = data.databases?.map(db => db.path) ?? [];
  if (data.whatsapp) databases.push(data.whatsapp);
  const edits = planEdits(s, warnings, failures, databases).filter(edit => canChange(edit.path) && canChange(edit.target));
  manual.push(...scanClients(s));
  let temp: ReturnType<typeof tempFiles> = [];
  try { temp = tempFiles(s, data).filter(file => canChange(file.path, file.pack)); }
  catch { failures.push("Could not inspect installer temp files."); }
  const linger = disableLinger && s.platform === "linux";
  if (disableLinger && !linger) warnings.push("--disable-linger is Linux only. Warden ignored it.");
  if (!disableLinger && s.platform === "linux") kept.push("User linger. Use --disable-linger to turn it off.");
  const app = program(s, kept, failures, warnings, canChange);
  if (data.funnel) manual.push(data.funnel);
  manual.push("Revoke connector access in Google account permissions, Notion connections, Granola and Superlist.");
  if (bridge.device !== "absent" || bridge.services.length || mayHaveToken(s)) {
    manual.push("Open Integrations in Hosted Warden and revoke this Mac. The uninstall does not revoke its bridge token.");
  }
  if (s.platform === "darwin" && data.reader) {
    manual.push("Remove Full Disk Access for warden-whatsapp-reader in System Settings, Privacy and Security.");
  }
  return { jobs, bridge, pids, data, edits, temp, linger, app, kept, manual, warnings, failures };
}

export function keptEntries(names: string[]) {
  const noun = names.length === 1 ? "entry" : "entries";
  return `Kept ${names.length} ${noun}: ${names.join(", ")}`;
}

export type Plan = ReturnType<typeof buildPlan>;

export function printPlan(s: System, plan: Plan, dry: boolean, out: (line: string) => void) {
  const { jobs, pids, data, edits, temp, linger, app } = plan;
  out(dry ? "Dry run: nothing is changed." : "Uninstall plan");
  function group(action: string, lines: string[]) {
    out(`Warden ${dry ? "would" : "will"} ${action}`);
    for (const line of lines.length ? lines : ["Nothing"]) out("  " + line);
  }
  out("The process sweep matches the program path only.");
  out("It cannot identify a second install that you started by hand in a terminal.");
  group("stop", [...jobs.owned.map(job => job.label), ...[...pids.keys()].map(pid => `Process ${pid}`)]);
  group("remove", [
    ...jobs.owned.filter(job => !job.noFile).map(job => job.path),
    ...(data.action === "unlink" ? [s.layout.data + " (link only)"] : []),
    ...(data.entries?.remove.map(item => join(s.layout.data, item.name)) ?? []),
    ...(data.action === "remove" && !data.entries?.kept.length ? [s.layout.data + " (if empty)"] : []),
    ...temp.map(file => file.path), ...app.packages.map(pkg => pkg.display), ...app.commands,
  ]);
  group("edit", [
    ...edits.flatMap(edit => [
      `${edit.path} (backup ${edit.backup})`,
      ...edit.removed.map(line => "  Remove: " + (line || "(blank line)")),
    ]),
    ...(linger ? [`Disable linger for ${s.username}`] : []),
  ]);
  if (s.platform === "linux" && jobs.owned.length) out(`Warden ${dry ? "would" : "will"} run systemctl --user daemon-reload`);
  out(`Warden ${dry ? "would" : "will"} check PATH for another warden command`);
  group("keep", plan.kept);
  group("leave these steps for you", plan.manual);
  for (const line of [...plan.warnings, ...plan.failures]) out(line);
  if (dry && s.platform === "darwin") out(keychainNote);
}
