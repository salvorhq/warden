/** warden data migrate: copy an older install into this data folder. */
import { parseArgs } from "node:util";
import { migrateHome } from "../migrate.js";
import { UNKNOWN, type Command } from "./shared.js";
import { paths } from "../setup/paths.js";

export const data: Command = async (sub, rest, { io, openManaged }) => {
  if (sub !== "migrate") return UNKNOWN;
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { from: { type: "string" } } });
  if (!values.from || positionals.length) throw new Error("Use warden data migrate --from <old WARDEN_HOME>.");
  const result = await migrateHome(values.from, paths.home());
  if (result.moved) io.out(`The files of the new install moved to ${result.moved}.`);
  io.out(`Copied ${result.copied.length} item(s) and the database from ${values.from} to ${paths.home()}.`);
  io.out(`Agents: ${result.agents}. Rules: ${result.rules}. Audit entries: ${result.auditEntries}.`);
  if (result.droppedCallback) io.out(`Removed the old email.callback_url (${result.droppedCallback}). Google sign-in uses the loopback address until you run warden google setup --write-config.`);
  if (result.keptAutoAccept.length) io.out(`Kept auto-accept of tool changes for ${result.keptAutoAccept.join(", ")}, as in the old install (config.yaml).`);
  io.out(result.chainOk ? "ok: the audit chain is intact" : `BROKEN at entry ${result.brokenAt}`);
  io.out("Next: run warden setup to install the services for this folder.");
  return result.chainOk ? 0 : 2;
};
