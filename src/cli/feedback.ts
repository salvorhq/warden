/** warden feedback list, show and export: messages and attachments that agents sent to the owner. */
import { writeFileSync } from "node:fs";
import { UNKNOWN, type Command } from "./shared.js";

export const feedback: Command = async (sub, rest, { io, openManaged }) => {
  if (!["export", "list", "show"].includes(sub ?? "")) return UNKNOWN;
  const { app } = openManaged();
  if (sub === "list" && rest.length <= 1) {
    for (const row of app.feedback.list(Number(rest[0] ?? 20))) io.out(JSON.stringify(row));
    return 0;
  }
  if (sub === "show" && rest.length === 1) {
    const feedback = app.feedback.get(rest[0]!);
    if (!feedback) throw new Error("No feedback has that ID.");
    io.out(JSON.stringify(feedback, null, 2));
    return 0;
  }
  if (sub === "export" && rest.length === 2) {
    const attachment = app.feedback.attachment(rest[0]!);
    if (!attachment) throw new Error("No attachment has that ID.");
    // The owner selects the path. Never use the submitted filename or overwrite an existing file.
    writeFileSync(rest[1]!, attachment.data, { mode: 0o600, flag: "wx" });
    io.out(`Exported ${attachment.size_bytes} bytes.`);
    return 0;
  }
  return UNKNOWN;
};
