import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { buildPlan, printPlan } from "../uninstall/plan.js";
import { localSystem, type System } from "../uninstall/ports.js";
import { ascii } from "../uninstall/redact.js";
import { execute } from "../uninstall/run.js";
import type { IO } from "./shared.js";

const usage = "Usage: warden uninstall [--dry-run] [--yes | -y] [--keep-data] [--disable-linger]";

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return await rl.question(question); }
  finally { rl.close(); }
}

function flags(args: string[]) {
  return parseArgs({
    args, strict: true, allowPositionals: false,
    options: {
      help: { type: "boolean", short: "h" },
      "dry-run": { type: "boolean" }, yes: { type: "boolean", short: "y" },
      "keep-data": { type: "boolean" }, "disable-linger": { type: "boolean" },
    },
  }).values;
}

export async function runUninstall(args: string[], io: IO, deps?: System): Promise<number> {
  let options;
  try { options = flags(args); }
  catch {
    io.err("Invalid argument for warden uninstall.");
    io.err(usage);
    return 1;
  }
  if (options.help) {
    io.out(usage);
    io.out("Remove Warden, its services and its data from this computer.");
    io.out("  --dry-run          Show the plan without changes.");
    io.out("  --yes, -y          Skip the confirmation prompt.");
    io.out("  --keep-data        Keep the Warden data folder.");
    io.out("  --disable-linger   Turn off user linger on Linux.");
    return 0;
  }
  const platform = deps?.platform ?? process.platform;
  if (platform !== "linux" && platform !== "darwin") {
    io.err("warden uninstall supports only Linux and macOS.");
    return 1;
  }
  const dry = !!options["dry-run"];
  const interactive = !!io.prompt || (deps?.interactive ?? !!(process.stdin.isTTY && process.stdout.isTTY));
  if (!options.yes && !dry && !interactive) {
    io.err("warden uninstall needs a terminal to ask first. Run it again with --yes to continue without asking, or with --dry-run to see the plan.");
    return 1;
  }
  try {
    const system = deps ?? localSystem(interactive);
    const escapedHome = system.home.replace(/[^a-zA-Z0-9/]/g, "\\$&");
    const home = new RegExp(`(^|[ (])${escapedHome}(?=/|$|[ .)])`, platform === "darwin" ? "gi" : "g");
    const out = (line: string) => io.out(ascii(line.replace(home, "$1~")));
    const plan = buildPlan(system, !!options["keep-data"], !!options["disable-linger"]);
    printPlan(system, plan, dry, out);
    if (dry) return plan.data.action === "refuse" ? 1 : 0;
    if (!options.yes) {
      let answer: string;
      try { answer = await (io.prompt ?? ask)("Remove Warden from this computer? [y/N] "); }
      catch { answer = ""; }
      if (!/^(y|yes)$/i.test(answer.trim())) {
        io.out("Cancelled. Nothing was changed.");
        return 1;
      }
    }
    return await execute(system, plan, out);
  } catch {
    io.err("Could not complete the uninstall. Check the service prefix and file permissions.");
    return 1;
  }
}
