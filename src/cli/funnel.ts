/** warden funnel check: test agent auth through the public Funnel route. */
import { spawnSync } from "node:child_process";
import { paths } from "../setup/paths.js";
import { UNKNOWN, type Command } from "./shared.js";

export const funnel: Command = async (sub, rest) => {
  if (sub !== "check") return UNKNOWN;
  const result = spawnSync(process.execPath, [paths.script("check-funnel.mjs"), ...rest], { stdio: "inherit" });
  return result.status ?? 1;
};
