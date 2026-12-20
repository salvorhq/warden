import { statement } from "../store/sqlite/statements.js";
import type { SqlDatabase } from "../ports/sql.js";
import { CHAT_URI, LABEL_NAME } from "./types.js";
import { EMAIL_ADDR_URI, EMAIL_DOMAIN_URI, isEmailResource } from "./email/uri.js";

/** Spec §6: a label is a name and a set of chat URIs. Labels never hold message text. */
export class LabelStore {
  constructor(private readonly db: SqlDatabase) {}

  add(chat: string, label: string): void {
    if (!LABEL_NAME.test(label)) throw new Error("Use a-z, 0-9 and - for the label name.");
    const email = (EMAIL_ADDR_URI.test(chat) || EMAIL_DOMAIN_URI.test(chat)) && isEmailResource(chat);
    if (!CHAT_URI.test(chat) && !email) throw new Error("Invalid chat URI.");
    const now = new Date().toISOString();
    this.db.transaction(() => {
      statement(this.db, "INSERT OR IGNORE INTO labels (name, created_at) VALUES (?, ?)").run(label, now);
      statement(this.db, "INSERT OR IGNORE INTO chat_labels (label, chat, created_at) VALUES (?, ?, ?)").run(label, chat, now);
    })();
  }

  /** The label stays when its last chat goes; rules can still name it. */
  remove(chat: string, label: string): boolean {
    return statement(this.db, "DELETE FROM chat_labels WHERE label = ? AND chat = ?").run(label, chat).changes > 0;
  }

  labelsOf(chat: string): string[] {
    return (statement(this.db, "SELECT label FROM chat_labels WHERE chat = ? ORDER BY label").all(chat) as Array<{ label: string }>).map((r) => r.label);
  }

  chatsOf(label: string): string[] {
    return (statement(this.db, "SELECT chat FROM chat_labels WHERE label = ? ORDER BY chat").all(label) as Array<{ chat: string }>).map((r) => r.chat);
  }

  list(): Array<{ name: string; chats: number }> {
    return statement(this.db,
      "SELECT l.name AS name, COUNT(c.chat) AS chats FROM labels l LEFT JOIN chat_labels c ON c.label = l.name GROUP BY l.name ORDER BY l.name",
    ).all() as Array<{ name: string; chats: number }>;
  }
}
