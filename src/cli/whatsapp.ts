/** warden whatsapp check and enable: the reader, its socket and its macOS access. */
import { platform } from "node:os";
import { connectWhatsApp, readerInstalled, readerSpec } from "../setup/connect.js";
import { installLaunchdService, launchdRunning } from "../setup/services.js";
import { plainView, type RichView } from "../setup/wizard-view.js";
import { doctorRows } from "./doctor.js";
import { guided, terminal } from "./interactive.js";
import { fitAgentText, text } from "./list-views.js";
import type { Prompter } from "./prompts.js";
import { join } from "node:path";
import { loadConfig, wardenHome } from "../config.js";
import { WhatsAppSource, socketTransport } from "../messages/whatsapp.js";
import { identityNote, lastGoodCdhash, readerCdhash, saveGoodCdhash } from "../reader/identity.js";
import { UNKNOWN, type Command, type Ctx, type IO } from "./shared.js";
import { paths } from "../setup/paths.js";

export async function enableWhatsApp(ctx: Ctx, wizard?: { prompt: Prompter; view: RichView }): Promise<number> {
  const { io } = ctx;
  if (platform() !== "darwin") { io.err("WhatsApp requires macOS."); return 1; }
  const enable = async (prompter?: Prompter, view?: RichView) => {
    const config = loadConfig();
    const safe = (write: IO["out"]) => (line: string) => {
      for (const part of fitAgentText(line, io.ui?.width ?? 80)) write(part);
    };
    const plainIo = { out: safe(io.out), err: safe(io.err) };
    const result = await connectWhatsApp({
      view: view ? readerView(view) : plainView(plainIo.out), prompter, plainIo, readerBuilt: readerInstalled,
      rustHint: "Install Rust from https://rustup.rs. Run warden whatsapp enable again.",
      readerRunning: () => launchdRunning(paths.serviceLabel("whatsapp")),
      startReader: async () => {
        await installLaunchdService(readerSpec({ home: wardenHome() }, config), { start: true, quiet: true });
        return true;
      },
      run: (_args, checkIo) => check(checkIo),
      health: only => doctorRows(only, config, ctx.openManaged),
    });
    return result.state === "connected" ? 0 : 1;
  };
  if (wizard) return enable(wizard.prompt, wizard.view);
  const tty = terminal(io);
  return tty ? guided(tty, "warden whatsapp enable", enable) : enable();
}

export const whatsapp: Command = async (sub, rest, ctx) => {
  const { io } = ctx;
  if (sub === "enable" && !rest.length) return enableWhatsApp(ctx);
  if (sub !== "check" || rest.length) return UNKNOWN;
  return check(io);
};

/** Keep paths and reader diagnostics inside the setup rail. */
function readerView(view: RichView): RichView {
  const lines = (line: string) => fitAgentText(line, view.ui.width - 3);
  return {
    ...view,
    notes: notes => view.notes(notes.flatMap(lines)),
    step: (mark, title, detail) => view.step(mark, lines(title).join("\n"), detail && lines(detail).join("\n")),
    health: rows => view.health(rows.map(row => ({ ...row, source: text(row.source),
      detail: fitAgentText(row.detail, Math.max(12, view.ui.width - 32)).join("\n"), fix: row.fix && text(row.fix) }))),
  };
}

async function check(io: IO): Promise<number> {
  // the check runs inside warden-whatsapp-reader, so it tests that program's Full Disk Access.
  const socket = paths.whatsappSocket(loadConfig());
  const result = await new WhatsAppSource(socketTransport(socket)).check();
  const reader = paths.reader();
  // whatsapp-reader.json is not in Paths version 1. It needs a contract change (paths-port.md rule 7), so it stays here for now.
  const statePath = join(wardenHome(), "whatsapp-reader.json");
  const cdhash = readerCdhash(reader);
  if (result.ok) {
    if (cdhash) saveGoodCdhash(statePath, cdhash);
    io.out(`ok: the WhatsApp schema matches.\nchats: ${result.chats}\ntext messages: ${result.textMessages}\nlast message: ${result.lastMessageAt ?? "-"}`);
    return 0;
  }
  io.err([`not available (${result.cause}): ${result.detail}`, `socket: ${socket}`, ...identityNote(cdhash, lastGoodCdhash(statePath), reader),
    "Run warden doctor whatsapp for the exact fix."].join("\n"));
  return 1;
}
