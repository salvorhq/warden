/** warden beeper: connects Warden to the Beeper API on this machine, and closes a send whose result is not known. */
import { parseArgs } from "node:util";
import { accountNames } from "../beeper/account-names.js";
import { DEFAULT_BEEPER_URL } from "../beeper/api.js";
import { openSends } from "../beeper/records.js";
import { parseBeeperChat } from "../beeper/uri.js";
import type { BeeperAccountChoice, BeeperPart } from "../ports/beeper.js";
import { oneLine } from "../text.js";
import { CancelledError, Prompter, type InStream } from "./prompts.js";
import { TOOL_SET_HINT, UNKNOWN, type Command, type IO } from "./shared.js";
import { createUi } from "./ui.js";

export const BEEPER_ACTIONS: readonly string[] = Object.freeze(["accounts", "connect", "disconnect", "resolve", "status"]);

/** Runs one question in a terminal. Without a terminal, `ask` gets no answer and the caller uses its other way. */
async function inTerminal<T>(io: IO, ask: (prompt: Prompter) => Promise<T>): Promise<T | undefined> {
  const input = io.in ?? process.stdin as InStream;
  if (!input.isTTY || io.noInput) return undefined;
  const prompt = new Prompter(input, io.ui ?? createUi({ stream: process.stderr }), true);
  try { return await ask(prompt); } finally { prompt.close(); }
}

/** The token from the hidden prompt, or from a pipe. It never comes from the arguments, and it is never printed. */
async function askToken(io: IO): Promise<string> {
  if (io.noInput) throw new Error("Run warden connect beeper in a terminal.");
  const typed = await inTerminal(io, (prompt) => prompt.password({ message: "Beeper token", required: true }));
  if (typed !== undefined) return typed.trim();
  let text = "";
  for await (const chunk of io.in ?? process.stdin) {
    text += String(chunk);
    if (text.length > 8_192) break;
  }
  return text.trim();
}

async function choose(io: IO, beeper: BeeperPart, accounts: BeeperAccountChoice[]): Promise<number> {
  if (!accounts.length) { io.out("Beeper has no connected account. Add one in Beeper, then run warden beeper accounts."); return 0; }
  const names = accountNames(accounts);
  const chosen = await inTerminal(io, (prompt) => prompt.multiselect({ message: "Choose the accounts that agents can use",
    options: accounts.map((a) => ({ value: a.id, label: names.get(a.id)!, hint: oneLine(a.id, 60) })), initial: accounts.filter((a) => a.selected).map((a) => a.id) }));
  if (chosen === undefined) {
    for (const a of accounts) io.out(`${a.selected ? "on " : "off"}  ${a.id}  ${names.get(a.id)!}`);
    io.out("To choose accounts, run warden beeper accounts <id>... To choose none, add --none.");
    return 0;
  }
  return save(io, beeper, chosen, accounts[0]!.connection);
}
async function save(io: IO, beeper: BeeperPart, ids: readonly string[], connection?: string): Promise<number> {
  const count = await beeper.admin.select(ids, connection);
  io.out(count ? `Agents can use ${count} Beeper ${count === 1 ? "account" : "accounts"}. Your rules still apply, and every send asks you.` : "No Beeper account is chosen. The beeper_* tools are off.");
  io.out(TOOL_SET_HINT);
  return 0;
}

export const beeper: Command = async (sub, rest, { io, openManaged }) => {
  if (!sub || !BEEPER_ACTIONS.includes(sub)) return UNKNOWN;
  let values: { url?: string; none?: boolean; json?: boolean; sent?: boolean; "not-sent"?: boolean };
  let names: string[];
  // The message of parseArgs repeats the argument, and an argument can hold a token by mistake.
  try {
    ({ values, positionals: names } = parseArgs({ args: rest, allowPositionals: sub === "accounts" || sub === "resolve",
      options: sub === "connect" ? { url: { type: "string" } } : sub === "accounts" ? { none: { type: "boolean" } } : sub === "status" ? { json: { type: "boolean" } }
        : sub === "resolve" ? { sent: { type: "boolean" }, "not-sent": { type: "boolean" } } : {} }));
  } catch { return UNKNOWN; }
  const { app } = openManaged();
  const part = app.beeper;
  if (!part) throw new Error("This Warden has no Beeper integration.");
  try {
    switch (sub) {
      case "connect": {
        const { state, problem } = part.status();
        if (problem) throw new Error(`${problem.detail}. ${problem.fix}`);
        if (state !== "not_connected") throw new Error("Beeper is connected already. Run warden beeper disconnect first.");
        const accounts = await part.admin.connect({ url: values.url ?? DEFAULT_BEEPER_URL, token: await askToken(io) });
        const { app: name, version } = part.status();
        io.out(`Connected to ${oneLine([name, version].filter(Boolean).join(" "), 100)}. No account is on until you choose it.`);
        return await choose(io, part, accounts);
      }
      case "accounts": {
        if (values.none && names.length) return UNKNOWN;
        return values.none || names.length ? await save(io, part, names) : await choose(io, part, await part.admin.accounts());
      }
      case "disconnect": {
        const { rules } = await part.admin.disconnect();
        io.out(`Beeper is disconnected. Warden deleted its token and ${rules} Allow ${rules === 1 ? "rule" : "rules"} for Beeper, and ended each open Beeper request. Deny rules stay.`);
        io.out("Remove the token in Beeper too.");
        io.out(TOOL_SET_HINT);
        return 0;
      }
      case "resolve": {
        const id = names[0];
        if (names.length !== 1 || !id || !!values.sent === !!values["not-sent"]) return UNKNOWN;
        if (!openSends(app.executions).some((e) => e.command_id === id)) throw new Error("No open Beeper send has this ID. Run warden beeper status.");
        if (!app.executions.reconcile(id, values.sent ? "applied" : "not_applied")) throw new Error("This send can still be in progress. Try again in 10 minutes.");
        io.out("Saved. Warden can send to this chat again.");
        return 0;
      }
      default: {
        const status = part.status();
        const open = openSends(app.executions).map((e) => ({ id: e.command_id, tool: e.tool, chat: parseBeeperChat(e.resource)?.chat ?? "?", at: e.updated_at }));
        if (values.json) { io.out(JSON.stringify({ ...status, open }, null, 2)); return 0; }
        io.out(status.state === "ok" ? `Beeper is connected: ${oneLine([status.app, status.version].filter(Boolean).join(" "), 100)} at ${status.url}`
          : status.problem ? `${status.problem.detail}. ${status.problem.fix}`
          : status.state === "unreadable" ? "Warden cannot read its Beeper token. Run warden beeper disconnect, then warden connect beeper." : "Beeper is not connected. Run warden connect beeper.");
        if (status.state === "ok") {
          io.out(status.accounts.length ? `Accounts: ${[...accountNames(status.accounts).values()].join(", ")}` : "No account is chosen. Run warden beeper accounts.");
          if (!status.drafts) io.out("Drafts are off. They need Beeper 4.2.808 or later.");
        }
        for (const e of open) {
          io.out(`Result not known: ${e.tool} ${e.id} in chat ${oneLine(e.chat, 200)}, ${new Date(e.at).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }).replace(/[\u00a0\u202f]/g, " ")}`);
          io.out(`  Look at the chat in Beeper. Then run warden beeper resolve ${e.id} --sent or --not-sent.`);
        }
        return 0;
      }
    }
  } catch (error) {
    if (!(error instanceof CancelledError)) throw error;
    io.err("Stopped.");
    return 130;
  }
};
