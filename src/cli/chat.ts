/** warden chat and warden label: WhatsApp chats and the owner's labels. Never message text. */
import { parseArgs } from "node:util";
import type { App } from "../app.js";
import { CHAT_URI, LABEL_NAME } from "../messages/types.js";
import { UNKNOWN, type Command } from "./shared.js";

async function requireMessages(app: App): Promise<void> {
  if (!(await app.messageSource.available())) throw new Error("The WhatsApp source is not available. Run warden whatsapp check.");
}

/** Spec §11: a name with more than one match fails and lists the candidates. */
async function resolveOneChat(app: App, nameOrUri: string): Promise<string> {
  await requireMessages(app);
  const matches = await app.messageSource.resolveChat(nameOrUri);
  if (!matches.length) throw new Error("No chat matches.");
  if (matches.length > 1) throw new Error(`Several chats match. Use a chat URI:\n${matches.map((c) => `${c.uri}\t${c.name}`).join("\n")}`);
  return matches[0]!.uri;
}

export const chat: Command = async (sub, rest, { io, openManaged }) => {
  if (!["label", "list", "unlabel"].includes(sub ?? "")) return UNKNOWN;
  const { app } = openManaged();
  if (sub === "list") {
    const { values, positionals } = parseArgs({
      args: rest, allowPositionals: true,
      options: { recent: { type: "boolean" }, label: { type: "string" }, archived: { type: "boolean" } },
    });
    if (positionals.length) return UNKNOWN;
    if (values.label !== undefined && !LABEL_NAME.test(values.label)) throw new Error("Use a-z, 0-9 and - for the label name.");
    await requireMessages(app);
    const inLabel = values.label !== undefined ? new Set(app.labels.chatsOf(values.label)) : null;
    const cutoff = Date.now() - 7 * 86_400_000;
    const chats = (await app.messageSource.listChats({ includeArchived: Boolean(values.archived) || inLabel !== null }))
      .filter((chat) => !inLabel || inLabel.has(chat.uri))
      .filter((chat) => !values.recent || (chat.lastMessageAt !== null && Date.parse(chat.lastMessageAt) >= cutoff));
    // Never message text: URI, name, kind, labels, last message time, archived flag.
    for (const chat of chats) {
      io.out([chat.uri, chat.name, chat.kind, app.labels.labelsOf(chat.uri).join(",") || "-", chat.lastMessageAt ?? "-", chat.archived ? "archived" : ""]
        .join("\t").trimEnd());
    }
    if (!chats.length) io.out("No chats match.");
    return 0;
  }
  if ((sub === "label" || sub === "unlabel") && rest.length === 2) {
    const [chatArg, label] = rest as [string, string];
    if (!LABEL_NAME.test(label)) throw new Error("Use a-z, 0-9 and - for the label name.");
    if (sub === "label") {
      const chat = await resolveOneChat(app, chatArg);
      app.labels.add(chat, label);
      io.out(`Added ${chat} to label "${label}".`);
      return 0;
    }
    const chat = CHAT_URI.test(chatArg) ? chatArg : await resolveOneChat(app, chatArg);
    if (app.labels.remove(chat, label)) { io.out(`Removed ${chat} from label "${label}".`); return 0; }
    io.err(`${chat} does not have label "${label}".`);
    return 1;
  }
  return UNKNOWN;
};

export const label: Command = async (sub, rest, { io, openManaged }) => {
  if (!["list"].includes(sub ?? "")) return UNKNOWN;
  const { app } = openManaged();
  if (sub === "list" && !rest.length) {
    const labels = app.labels.list();
    for (const label of labels) io.out(`${label.name}\t${label.chats} chats`);
    if (!labels.length) io.out("No labels.");
    return 0;
  }
  return UNKNOWN;
};
