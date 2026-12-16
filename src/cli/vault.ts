/** warden vault set, import, list and clear: the owner's private values. */
import { readFileSync } from "node:fs";
import { parseCliValue } from "../vault.js";
import { UNKNOWN, type Command } from "./shared.js";

export const vault: Command = async (sub, rest, { io, openManaged }) => {
  if (!["clear", "import", "list", "set"].includes(sub ?? "")) return UNKNOWN;
  const { app } = openManaged();
  if (sub === "set" && rest[0] && rest[1] !== undefined) {
    app.vault.set(rest[0], parseCliValue(rest.slice(1).join(" ")));
    io.out(`Set ${rest[0]}.`);
    return 0;
  }
  if (sub === "import" && rest[0]) {
    io.out(`Imported ${app.vault.importYaml(readFileSync(rest[0], "utf8"))} values.`);
    return 0;
  }
  if (sub === "clear" && rest[0]) {
    app.vault.clear(rest[0]);
    io.out(`Cleared ${rest[0]}.`);
    return 0;
  }
  if (sub === "list") {
    for (const r of app.vault.all()) io.out(`${r.key.padEnd(26)} ${r.sensitivity.padEnd(6)} ${r.hasValue ? "set" : "-"}\t${r.uri}`);
    return 0;
  }
  return UNKNOWN;
};
