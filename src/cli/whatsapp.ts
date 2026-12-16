/** warden whatsapp check: the reader, its socket and its macOS access. */
import { join } from "node:path";
import { loadConfig, wardenHome } from "../config.js";
import { WhatsAppSource, socketTransport } from "../messages/whatsapp.js";
import { identityNote, lastGoodCdhash, readerCdhash, saveGoodCdhash } from "../reader/identity.js";
import { UNKNOWN, type Command } from "./shared.js";
import { paths } from "../setup/paths.js";

export const whatsapp: Command = async (sub, rest, { io }) => {
  if (sub !== "check" || rest.length) return UNKNOWN;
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
};
