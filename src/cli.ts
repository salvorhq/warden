#!/usr/bin/env node
/**
 * The warden command: warden <noun> <action> [arguments] [flags]. Some commands also work without an action.
 * Each noun lives in src/cli/<noun>.ts. A word that is not a command prints one "Unknown command" line and the usage.
 */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { App } from "./app.js";
import { WARDEN_VERSION } from "./version.js";
import { agent } from "./cli/agent.js";
import { approve } from "./cli/approve-interactive.js";
import { approval } from "./cli/approval.js";
import { audit } from "./cli/audit.js";
import { beeper, BEEPER_ACTIONS } from "./cli/beeper.js";
import { bridge, BRIDGE_ACTIONS } from "./cli/bridge.js";
import { chat, label } from "./cli/chat.js";
import { connect } from "./cli/connect.js";
import { data } from "./cli/data.js";
import { doctor } from "./cli/doctor.js";
import { email } from "./cli/email.js";
import { feedback } from "./cli/feedback.js";
import { funnel } from "./cli/funnel.js";
import { google } from "./cli/google.js";
import { granola } from "./cli/granola.js";
import { usageText } from "./cli/help.js";
import { terminal } from "./cli/interactive.js";
import { fitAgentText } from "./cli/list-views.js";
import { mcp } from "./cli/mcp.js";
import { notion } from "./cli/notion.js";
import { rule } from "./cli/rule.js";
import { service } from "./cli/service.js";
import { open, UNKNOWN, type Command, type IO } from "./cli/shared.js";
import { superlist } from "./cli/superlist.js";
import { token } from "./cli/token.js";
import { trust } from "./cli/trust.js";
import { createUi } from "./cli/ui.js";
import { runUninstall } from "./cli/uninstall.js";
import { runUpdate } from "./cli/update.js";
import { vault } from "./cli/vault.js";
import { web } from "./cli/web.js";
import { whatsapp } from "./cli/whatsapp.js";
import { paths } from "./setup/paths.js";

export { serveConfig } from "./cli/service.js";
export { serveRoute } from "./cli/shared.js";
export { trustLines } from "./cli/trust.js";
export { initHome } from "./setup/init.js";

/** Every noun and its command. doctor takes an optional source instead of an action. */
const NOUNS: Readonly<Record<string, Command>> = {
  agent, approval, approve, audit, beeper, bridge, chat, connect, data, doctor, email, feedback, funnel, google, granola, label, mcp, notion, rule, service, superlist, token,
  trust, vault, web, whatsapp,
};

/** The words for the Unknown command line. A vault value can be secret, so only "vault <action>" is shown. No control characters. */
function shownWords(argv: string[]): string {
  // A pasted token can stand at any place after the noun.
  if (argv[0] === "bridge") return ["warden", "bridge", ...argv.slice(1, 2).filter((word) => BRIDGE_ACTIONS.includes(word))].join(" ");
  if (argv[0] === "mcp") return "warden mcp";
  if (argv[0] === "beeper") return ["warden", "beeper", ...argv.slice(1, 2).filter((word) => BEEPER_ACTIONS.includes(word))].join(" ");
  const words = ["vault", "connect", "approve"].includes(argv[0]!) ? argv.slice(0, 2) : argv;
  return ["warden", ...words].join(" ").replace(/[^\x20-\x7e]/g, "?");
}

export async function runCli(argv: string[], io: IO = { out: console.log, err: console.error, ui: createUi({ stream: process.stdout }) }): Promise<number> {
  const [cmd, sub, ...rest] = argv;
  const apps: App[] = [];
  const openManaged = () => { const result = open(); apps.push(result.app); return result; };
  try {
    switch (cmd) {
      case undefined:
      case "help":
      case "--help":
      case "-h":
        io.out(usageText(io.ui?.tty ? io.ui : undefined)); return 0;
      case "--version":
      case "-V":
        io.out(`warden ${WARDEN_VERSION}`); return 0;
      case "uninstall":
        return await runUninstall(argv.slice(1), io);
      case "update":
        return await runUpdate(argv.slice(1), io);
      case "setup": {
        const result = spawnSync(process.execPath, [paths.script("setup.mjs"), ...argv.slice(1)], { stdio: "inherit" });
        return result.status ?? 1;
      }
    }
    const command = Object.hasOwn(NOUNS, cmd) ? NOUNS[cmd] : undefined;
    if (command) {
      const code = await command(sub, rest, { io, openManaged, apps });
      if (code !== UNKNOWN) return code;
    }
  } catch (e) {
    const interactive = ((cmd === "agent" && sub === "add" && !rest.length) ||
      (cmd === "approval" && sub === undefined)) && terminal(io);
    if (interactive || cmd === "approve" || cmd === "connect" || (cmd === "whatsapp" && sub === "enable")) {
      for (const line of fitAgentText(e instanceof Error ? e.message : "The command failed.", io.ui?.width ?? 80)) io.err(line);
    } else io.err((e as Error).message);
    return 1;
  } finally {
    for (const app of apps) app.close();
  }
  io.err(`Unknown command: ${shownWords(argv)}`);
  // stderr can be a terminal when stdout is not, and the other way round.
  io.err(usageText(io.ui && process.stderr.isTTY ? createUi({ stream: process.stderr }) : undefined));
  return 1;
}

// realpath: "npm link" runs the bin through a symlink.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  runCli(process.argv.slice(2)).then((code) => process.exit(code));
}
