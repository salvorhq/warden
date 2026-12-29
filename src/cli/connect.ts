import { platform } from "node:os";
import { TokenRefusalError } from "../google/oauth.js";
import { freeAccountId, isRemote } from "../setup/connect.js";
import type { RichView } from "../setup/wizard-view.js";
import type { Source } from "../setup/plan.js";
import { beeper } from "./beeper.js";
import { google } from "./google.js";
import { granola } from "./granola.js";
import { guided, terminal } from "./interactive.js";
import { fitAgentText, text } from "./list-views.js";
import { notion } from "./notion.js";
import { CancelledError, Prompter } from "./prompts.js";
import { browserOpener, UNKNOWN, type Command, type Ctx, type IO } from "./shared.js";
import { superlist } from "./superlist.js";
import { enableWhatsApp, whatsapp } from "./whatsapp.js";

export function chooseSource(prompt: Prompter, macos: boolean) {
  return prompt.select<Source["id"] | "beeper">({ message: "Choose an integration", options: [
    { value: "google", label: "Google", hint: "Gmail, Calendar, Drive" },
    { value: "granola", label: "Granola", hint: "Meeting notes" },
    { value: "notion", label: "Notion", hint: "Pages and databases" },
    { value: "superlist", label: "Superlist", hint: "Lists and tasks" },
    { value: "beeper", label: "Beeper", hint: "Telegram, Signal, Slack and more" },
    { value: "whatsapp", label: "WhatsApp", hint: macos ? "Chats on this Mac" : "macOS only", disabled: !macos },
  ] });
}

async function googleArgs(prompt: Prompter, accounts: { id: string; address: string }[]) {
  const { ACCOUNT_ID, normalizeAddress } = await import("../messages/email/uri.js");
  const typed = await prompt.text({ message: "Google address", required: true, display: text,
    validate: value => normalizeAddress(value) ? undefined : "Enter an address such as you@example.com." });
  const address = normalizeAddress(typed)!;
  const known = accounts.find(a => a.address === address);
  if (known) return { action: "reconsent", args: [known.id] };
  const id = await prompt.text({ message: "Account ID", initial: freeAccountId(address, accounts), display: text,
    validate: value => !ACCOUNT_ID.test(value) ? "Use up to 32 letters a-z, digits or hyphens. Start with a letter or digit."
      : accounts.some(a => a.id === value) ? "This ID already exists. Enter another ID." : undefined });
  return { action: "connect", args: [address, "--id", id, "--path", "api"] };
}

const sources = { google, granola, notion, superlist };

// Only fixed local diagnostics may pass through. Provider errors can contain private data.
function localProblem(error: Error): string | undefined {
  const message = error.message;
  if (message.startsWith("GOOGLE_CLIENT_ID")) return "Run warden google setup before you sign in.";
  const existing = /^Account "([a-z0-9][a-z0-9-]{0,31})" exists\. Run warden google disconnect \1 first\.$/.exec(message);
  if (existing) return "This account ID already exists. Run warden google disconnect " + existing[1] + " first.";
  const refusal = error instanceof TokenRefusalError && error.cause instanceof Error ? error.cause.message : message;
  if (/^You signed in as [^\s@]+@[^\s@]+, not [^\s@]+@[^\s@]+\. Nothing was (?:stored|changed)\.$/.test(refusal)) {
    if (error instanceof TokenRefusalError) {
      return "You signed in with the wrong Google account. The new Google grant may still be active. Check Warden's access in that account.";
    }
    return "You signed in with the wrong Google account. Try again with the requested account.";
  }
  if ("code" in error && error.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
    const flag = /^Unknown option '(-{1,2}[\w-]+)'/.exec(message)?.[1];
    return flag ? "Unknown option " + flag + "." : "Unknown option.";
  }
  if ("code" in error && error.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") return "Invalid option value. Check --id and --path.";
  if (/^Timed out after \d+ minutes? waiting for the pasted redirect URL or code; run the command again\.$/.test(message)) {
    return "The sign-in timed out. Run the command again.";
  }
  if (/^No sign-in arrived in (?:\d+ minutes|time\. Run warden (?:granola|notion|superlist) connect again)\.$/.test(message)) return message;
  if ([
    "Usage: warden google connect <address> --id <id> [--path api|mcp] [--paste]",
    "Google refused the sign-in.",
    "--path must be mcp or api.", "Invalid account ID.", "Use a-z, 0-9 and - for the account ID (at most 32 characters).",
    "No sign-in arrived. Run warden doctor, or add --paste.", "This sign-in expired or was used.",
    "Nothing was pasted.", "Paste the full address from the address bar, not only the code.",
    "Invalid sign-in callback.", "The pasted text is not a valid address.", "The pasted text is not a sign-in code.",
    "The pasted address does not match the callback address.", "The pasted address does not match the redirect address.",
    "The pasted address belongs to another sign-in.", "The pasted address belongs to another sign-in (state does not match).",
    "The address has no sign-in code.", "The pasted address has no sign-in code.",
  ].includes(message)) return message;
}

async function signIn(source: keyof typeof sources, action: string, args: string[], ctx: Ctx, wizard?: { prompt: Prompter; view: RichView }) {
  const { io } = ctx;
  const tty = terminal(io);
  const hidden = wizard?.prompt ?? (tty && !io.prompt ? new Prompter(tty.input, tty.ui, true) : undefined);
  // A sign-in link has to stay intact for the browser. The callback address must never appear.
  const output = (write: IO["out"], view?: RichView) => (line: string) => {
    const safe = text(line);
    if (/^https?:\/\/\S+$/.test(safe)) {
      if (view) view.copy([safe]);
      else write(safe);
    } else if (view) view.notes(fitAgentText(safe, view.ui.width - 3));
    else for (const part of fitAgentText(safe, tty?.ui.width ?? 80)) write(part);
  };
  const signInIo: IO = { ...io, out: output(io.out, wizard?.view), err: output(io.err) };
  if (wizard && !args.includes("--paste")) signInIo.openUrl = browserOpener(io);
  if (hidden) signInIo.prompt = (question, signal) =>
    hidden.password({ message: text(question), signal, required: true });
  try {
    const code = await sources[source](action, args, { ...ctx, io: signInIo });
    if (code === UNKNOWN && source !== "google" && args.some(arg => arg.startsWith("-") && arg !== "--paste")) {
      io.err("Unknown option. Use --paste to enter the callback address.");
      return 1;
    }
    return code;
  } catch (error) {
    if (error instanceof CancelledError) {
      if (wizard) throw error;
      io.err("Sign-in stopped.");
      return 130;
    }
    const problem = error instanceof Error ? localProblem(error) : undefined;
    io.err(problem ?? "Could not connect. Run warden doctor " + source + " for details.");
    return 1;
  } finally { if (!wizard) hidden?.close(); }
}

export const connect: Command = async (sub, rest, ctx) => {
  const { io } = ctx;
  if (sub !== undefined) {
    if (sub === "whatsapp") return whatsapp("enable", rest, ctx);
    if (sub === "beeper") return beeper("connect", rest, ctx);
    if (!Object.hasOwn(sources, sub)) return UNKNOWN;
    return signIn(sub as keyof typeof sources, "connect", rest, ctx);
  }
  const tty = terminal(io);
  if (!tty) {
    io.err("Interactive setup requires a terminal. Use warden google connect,\nwarden granola connect, warden notion connect, warden superlist connect or warden whatsapp enable.");
    return 1;
  }
  let next = false;
  const done = await guided(tty, "warden connect", async (prompt, view) => {
    const source = await chooseSource(prompt, platform() === "darwin");
    if (source === "whatsapp") return enableWhatsApp(ctx, { prompt, view });
    // It has its own prompts, so it starts after this one closed the terminal.
    if (source === "beeper") { next = true; return 0; }
    const opened = source === "google" ? ctx.openManaged() : undefined;
    const { action, args } = opened ? await googleArgs(prompt, opened.app.emailAccounts.list()) : { action: "connect", args: [] };
    if (isRemote()) args.push("--paste");
    const code = await signIn(source, action, args, { ...ctx, openManaged: () => opened ?? ctx.openManaged() }, { prompt, view });
    return code === UNKNOWN ? 1 : code;
  });
  return next ? beeper("connect", [], ctx) : done;
};
