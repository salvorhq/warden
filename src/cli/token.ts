/** warden token: show and replace the tokens of agents, the web app and the shared Funnel proxy. */
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { serviceLabel } from "../config.js";
import { revokeAllDevices } from "../device-pairing.js";
import { privateWrite, savedToken } from "../token-files.js";
import { ensureWebToken, rotateWebToken } from "../web/auth.js";
import { UNKNOWN, type Command, type Ctx } from "./shared.js";
import { paths } from "../setup/paths.js";

/** "web" and "funnel" name the web app token and the shared Funnel token. Any other word is an agent ID. */
export const token: Command = async (sub, rest, ctx) => {
  const [target, ...more] = rest;
  if (!target) return UNKNOWN;
  if (sub === "show" && target === "web") return more.length ? UNKNOWN : showWebToken(ctx, false);
  if (sub === "rotate" && target === "web") return more.length ? UNKNOWN : showWebToken(ctx, true);
  if (sub === "rotate" && target === "funnel") return more.length ? UNKNOWN : rotateFunnelToken(ctx);
  if (sub === "rotate") return more.length || target.startsWith("-") ? UNKNOWN : rotateAgentToken(target, ctx);
  if (sub === "show" && target !== "funnel") return await showAgentToken(rest, ctx);
  return UNKNOWN;
};

/** Replace an agent token and save the new one to its token file. */
function rotateAgentToken(id: string, { io, openManaged }: Ctx): number {
  const { app } = openManaged();
    const path = paths.agentToken(id);
  const bridge = paths.funnelUpstreamToken();
  if (existsSync(bridge) && app.agents.verify(readFileSync(bridge, "utf8").trim())?.id === id) {
    throw new Error("This agent serves the shared proxy. Use warden token rotate funnel for public token replacement.");
  }
  app.db.transaction(() => privateWrite(path, app.agents.rotate(id) + "\n")).immediate();
  io.out(`Token saved to ${path}. The old token no longer works. Reconnect the client.`);
  return 0;
}

/** Copy the saved agent token to the clipboard. --print prints it. */
async function showAgentToken(rest: string[], { io, openManaged }: Ctx): Promise<number> {
  const { app } = openManaged();
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { print: { type: "boolean" } } });
  if (positionals.length !== 1) throw new Error("Usage: warden token show <agent-id> [--print]");
  const id = positionals[0]!;
  const { token } = savedToken(id);
  if (app.agents.verify(token)?.id !== id) throw new Error("The saved token is not current.");
  if (values.print) {
    io.err("Warning: the token below is secret. Do not paste it into chat or logs. Clear the terminal scrollback after use.");
    io.out(token);
    return 0;
  }
  // Over SSH, pbcopy would fill the clipboard of the Mac, not of the computer in front of the owner.
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY)
    throw new Error(`This is an SSH session. The clipboard of this Mac does not reach your computer. Run warden token show ${id} --print.`);
  const result = spawnSync("pbcopy", [], { input: token, stdio: ["pipe", "ignore", "ignore"] });
  if (result.error || result.status !== 0)
    throw new Error(`The token could not reach the clipboard (pbcopy failed). Run warden token show ${id} --print to print it.`);
  io.out("Token copied. Paste it into the connector's authentication field. Clear the clipboard after use.");
  return 0;
}

/**
 * Print the web access token. With rotate, replace it first: every web session and every paired iPhone ends.
 * The new file alone already stops each iPhone, so an unreadable config or database does not stop the rotation. The command
 * then fails and does not print the token: the owner runs it again, and the next rotation revokes the same iPhones.
 */
function showWebToken({ io, openManaged }: Ctx, rotate: boolean): number {
  const token = rotate ? rotateWebToken() : ensureWebToken().token;
  if (rotate) {
    io.err("The old token and every web session no longer work.");
    try { if (revokeAllDevices(openManaged().app.db)) io.err("The paired iPhones no longer work. Pair them again on the Devices page."); }
    catch (error) {
      io.err(`Error: Warden could not revoke the paired iPhones in its database: ${error instanceof Error ? error.message : "unknown error"}`);
      io.err("The rotation is not complete. The new token already stops these iPhones. Correct the error, then run warden token rotate web again.");
      return 1;
    }
  }
  io.out(token);
  return 0;
}

/** Replace the shared Funnel token and restart the proxy. The old file comes back when the restart fails. */
function rotateFunnelToken({ io }: Ctx): number {
  const path = paths.funnelToken();
  const old = readFileSync(path, "utf8");
  privateWrite(path, randomBytes(32).toString("hex") + "\n");
  const restarted = spawnSync("launchctl", ["kickstart", "-k", `gui/${process.getuid!()}/${serviceLabel("proxy")}`], { stdio: "ignore" });
  if (restarted.status !== 0) {
    privateWrite(path, old);
    throw new Error("The proxy did not restart. The token file was restored.");
  }
  io.out(`Shared token replaced: ${path}. Native client tokens remain valid.`);
  return 0;
}
