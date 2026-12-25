/**
 * Connect one source from setup. Each source runs the same command that the owner can run by hand, then doctor checks it.
 * A source that fails gives a result with the reason. It never stops the rest of setup.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { CancelledError, type Prompter } from "../cli/prompts.js";
import type { IO } from "../cli/shared.js";
import { clean } from "../cli/ui.js";
import type { ServiceSpec } from "./services.js";
import { loadConfig, loadEnv, type Config } from "../config.js";
import type { Health } from "../doctor.js";
import { loopbackCallbackUrl } from "../google/redirect.js";
import { ACCOUNT_ID, normalizeAddress } from "../messages/email/uri.js";
import { paths } from "./paths.js";
import { googleAccountId, type Source } from "./plan.js";
import type { RichView, SetupView } from "./wizard-view.js";

export interface SourceResult { id: Source["id"]; state: "connected" | "failed" | "skipped"; /** Why, in one line. */ detail?: string }

export interface ConnectDeps {
  home: string;
  view: SetupView;
  /** Only with a person at the terminal. Without it, a missing answer skips the source. */
  prompter?: Prompter;
  /** Where a command writes without the wizard. It never asks: without the wizard, a sign-in waits only for the browser. */
  plainIo: IO;
  /** One line from a person at the keyboard when the output is plain. Unset when nobody can answer: an open pipe would wait forever. */
  ask?: (question: string) => Promise<string>;
  googleAddress?: string;
  /** Run a warden command in this process. */
  run: (argv: string[], io: IO) => Promise<number>;
  /** The doctor rows of one source. */
  health: (only: Source["id"]) => Promise<Health[]>;
  /** The Google accounts that Warden has now. */
  googleAccounts: () => { id: string; address: string }[];
  /** Save values in .env and restart the server, which reads .env only at its start. */
  saveEnv: (values: Record<string, string>) => Promise<void>;
  openUrl: (url: string) => void | Promise<void>;
  /** The sign-in page cannot open here: an SSH session, or Linux without a desktop. */
  remote: boolean;
  /** Install and start the WhatsApp reader service. False when setup skips the services. */
  startReader: () => Promise<boolean>;
  readerBuilt: () => boolean;
  readerRunning?: () => boolean;
  buildReader?: () => Promise<{ ok: boolean; output: string }>;
  hasCargo?: () => boolean;
  verbose?: boolean;
}

export const readerAccessSteps = (path: string): string[] => [
  "Open System Settings > Privacy & Security > Full Disk Access.",
  `Click "+", press Cmd+Shift+G, enter ${path} and turn it on.`,
];

/** True when this process cannot show a browser to the person at the keyboard. */
export function isRemote(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): boolean {
  if (env.SSH_CONNECTION || env.SSH_TTY) return true;
  return platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY;
}

/** A free account ID for the address: the name before the @, with the domain when another account has that name. */
export function freeAccountId(address: string, accounts: readonly { id: string }[]): string {
  const taken = new Set(accounts.map((a) => a.id));
  const short = googleAccountId(address);
  if (ACCOUNT_ID.test(short) && !taken.has(short)) return short;
  const long = address.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "google";
  if (!taken.has(long)) return long;
  for (let i = 2; ; i++) {
    const suffix = `-${i}`;
    const id = long.slice(0, 32 - suffix.length) + suffix;
    if (!taken.has(id)) return id;
  }
}

/** Run a script without its output on the screen. The caller shows the output when the script fails. */
export function quietRun(command: string, args: string[], verbose = false): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", verbose ? "inherit" : "pipe", verbose ? "inherit" : "pipe"], env: process.env });
    let output = "";
    const keep = (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(-8000); };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    child.once("error", (error) => resolve({ ok: false, output: error.message }));
    child.once("close", (code) => resolve({ ok: code === 0, output }));
  });
}

/**
 * The output of a connect command in the wizard: the sign-in link and its instructions show at once. The rest waits, and shows only
 * when the command fails or with --verbose. A link prints without the rail, so a terminal can open it and a copy is whole.
 */
function commandIo(d: ConnectDeps, view: RichView): { io: IO; problems: string[] } {
  const problems: string[] = [];
  return {
    problems,
    io: {
      out: (text) => {
        for (const line of clean(text).split("\n")) {
          if (/^https?:\/\/\S+$/.test(line.trim())) view.copy([line.trim()]);
          else if (d.verbose || /\b(open this link|sign-in|signing in|browser|paste)\b/i.test(line)) view.notes([line.trim()]);
        }
      },
      err: (text) => { problems.push(...clean(text).split("\n").map((l) => l.trim()).filter(Boolean)); },
      openUrl: d.openUrl,
      ...(d.prompter ? { prompt: async (question: string, signal?: AbortSignal) => {
        try {
          // The address of a sign-in holds the authorization code, so it never shows. An empty line asks again, except at the end of the input.
          for (;;) {
            const pasted = await d.prompter!.password({ message: question.replace(/:\s*$/, ""), empty: "waits for the browser", ...(signal ? { signal } : {}) });
            if (pasted || d.prompter!.finished) return pasted;
          }
        }
        // Ctrl-C at a sign-in stops this source, not setup.
        catch (error) { throw error instanceof CancelledError ? new Error("You stopped the sign-in.") : error; }
      } } : { noInput: true }),
    },
  };
}

/**
 * Make sure that .env has the Google client. The background service reads only that file, so a client that is only in the shell of the
 * owner is not enough: the sign-in would work, and the service could not renew it. False when the owner has no client yet,
 * or when nobody can answer and the client is only in the shell.
 */
async function googleClientReady(d: ConnectDeps): Promise<boolean> {
  const secrets = loadEnv(d.home);
  // A shell value wins over the file. Remove it from this process, so the sign-in uses the same client as the service.
  const useSaved = () => { delete process.env.GOOGLE_CLIENT_ID; delete process.env.GOOGLE_CLIENT_SECRET; return true; };
  if (secrets.peekFile("GOOGLE_CLIENT_ID") && secrets.peekFile("GOOGLE_CLIENT_SECRET")) return useSaved();
  const shell = { id: secrets.peek("GOOGLE_CLIENT_ID")?.trim(), secret: secrets.peek("GOOGLE_CLIENT_SECRET")?.trim() };
  if (!d.prompter || !d.view.rich) {
    if (shell.id && shell.secret) {
      d.view.say(`Your Google client is only in your shell. The background service cannot read it, so it could not renew the sign-in. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to ${paths.env(d.home)}, or run warden setup in a terminal to save them.`);
      return false;
    }
    // Without a client, the command itself names what is missing.
    return true;
  }
  const view = d.view as RichView;
  if (shell.id && shell.secret && await d.prompter.confirm({ message: "Save the Google client from your shell for Warden?",
    hint: "The background service cannot read your shell. Warden saves the client ID and secret in its private .env file.", initial: true })) {
    await d.saveEnv({ GOOGLE_CLIENT_ID: shell.id, GOOGLE_CLIENT_SECRET: shell.secret });
    return useSaved();
  }
  view.step("active", "Google needs an OAuth client that belongs to you");
  view.notes(["1. Open the Google Cloud credentials page:"]);
  view.copy(["https://console.cloud.google.com/apis/credentials"]);
  view.notes(['2. Create an OAuth client ID of the type "Web application".', "3. Add this authorized redirect URI:"]);
  view.copy([loopbackCallbackUrl(loadConfig(paths.config(d.home)).email.paste_port)]);
  view.notes(["4. In the same project, enable the Gmail API, the Google Calendar API and the Google Drive API."]);
  const oneWord = (value: string) => /\s/.test(value) ? "Paste one value without spaces." : undefined;
  const id = await d.prompter.text({ message: "Google client ID", empty: "skip Google for now", validate: oneWord });
  if (!id) return false;
  const secret = await d.prompter.password({ message: "Google client secret", empty: "skip Google for now", validate: oneWord });
  if (!secret) return false;
  await d.saveEnv({ GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: secret });
  return useSaved();
}

/**
 * The connect command of a source, or the reason why there is none.
 *
 * Without a person at the terminal (--defaults, a pipe or CI), nothing waits for an answer:
 *   - a missing Google address or a computer without a browser fails at once
 *   - a sign-in in the browser has a time limit, and a command never reads stdin (IO.noInput)
 */
async function commandFor(source: Source, d: ConnectDeps): Promise<string[] | { skip: string } | { fail: string }> {
  // The tailnet route brings the sign-in back from a browser on another computer.
  if (d.remote && !d.prompter && !(source.id === "google" && loadConfig(paths.config(d.home)).email.callback_url))
    return { fail: `no browser can open here. In a terminal, run warden setup --connect ${source.id}` };
  const paste = d.remote && d.prompter ? ["--paste"] : [];
  if (source.id !== "google") return [source.id, "connect", ...paste];
  if (!await googleClientReady(d)) return d.prompter ? { skip: "no Google client yet" } : { fail: "the Google client is not saved in .env" };
  const typed = d.googleAddress ?? (d.prompter ? await d.prompter.text({ message: "Google address", empty: "skip Google for now",
    validate: (value) => normalizeAddress(value) ? undefined : "Enter a full address, such as you@example.com." }) : await d.ask?.("  Google address: "));
  if (!typed) return d.prompter ? { skip: "no address given" } : { fail: "no address given. Add --google-address you@example.com" };
  const address = normalizeAddress(typed) ?? typed;
  const accounts = d.googleAccounts();
  const known = accounts.find((a) => a.address === address);
  // An account that Warden knows signs in again. The Gmail API is the tested path, so setup uses it for a new account.
  return known ? ["google", "reconsent", known.id, ...paste] : ["google", "connect", address, "--id", freeAccountId(address, accounts), "--path", "api", ...paste];
}

/** Every row is there, and none says "never connected" or "failed". */
const connected = (rows: readonly Health[]): boolean => rows.length > 0 && !rows.some((r) => r.unset || r.status === "fail");

export async function connectSource(source: Source, d: ConnectDeps): Promise<SourceResult> {
  const { view, prompter } = d;
  const rich = view.rich ? view as RichView : undefined;
  if (rich) { rich.say(""); rich.section(source.label); }
  for (;;) {
    const result = source.id === "whatsapp" ? await connectWhatsApp(d) : await signIn(source, d);
    if (result.state !== "failed" || !prompter) return result;
    if (!await prompter.confirm({ message: `${source.label} is not connected. Try again?`, initial: false, yes: "Try again", no: "Skip it for now" })) return result;
  }
}

async function signIn(source: Source, d: ConnectDeps): Promise<SourceResult> {
  const { view } = d;
  const rich = view.rich ? view as RichView : undefined;
  try {
    const argv = await commandFor(source, d);
    if ("fail" in argv) throw new Error(argv.fail);
    if (!Array.isArray(argv)) {
      if (rich) rich.step("warn", `${source.label} skipped`, argv.skip);
      else view.say(`${source.label} is not connected: ${argv.skip}.`);
      return { id: source.id, state: "skipped", detail: argv.skip };
    }
    if (!argv.includes("--paste")) view.say(`Opening the browser to sign in to ${source.label}...`);
    if (!rich) {
      let last: string | undefined;
      const code = await d.run(argv, { ...d.plainIo, err: (text) => { last = clean(text).trim() || last; d.plainIo.err(text); }, openUrl: d.openUrl, noInput: true });
      return code === 0 ? { id: source.id, state: "connected" } : { id: source.id, state: "failed", detail: last ?? "the sign-in did not finish" };
    }
    const { io, problems } = commandIo(d, rich);
    const code = await d.run(argv, io);
    const busy = rich.busy(`Checking ${source.label}...`);
    let rows: Health[];
    try { rows = await d.health(source.id); } finally { busy.stop(); }
    // The rows cover every Google account. Only the account of this sign-in counts. A command that fails is never a success, also
    // when it stored a new account: the plain path reports the same.
    const account = source.id !== "google" ? undefined : argv[1] === "connect" ? argv[argv.indexOf("--id") + 1] : argv[2];
    const mine = account === undefined ? rows : rows.filter((r) => r.source.endsWith(` ${account}`));
    if (code === 0 && connected(mine)) {
      rich.step("done", `${source.label} is connected`);
      rich.health(mine);
      return { id: source.id, state: "connected" };
    }
    const detail = problems.at(-1) ?? mine.find((r) => r.status === "fail")?.detail ?? "the sign-in did not finish";
    rich.step("fail", `${source.label} is not connected`);
    rich.notes(problems.length ? problems.slice(-4) : [detail]);
    return { id: source.id, state: "failed", detail };
  } catch (error) {
    if (error instanceof CancelledError) throw error;
    const detail = clean((error as Error).message);
    if (rich) rich.step("fail", `${source.label} is not connected`, detail); else view.say(`${source.label} is not connected: ${detail}`);
    return { id: source.id, state: "failed", detail };
  }
}

export const serviceBase = (opts: { home: string }) =>
  ({ home: opts.home, prefix: process.env.WARDEN_SERVICE_PREFIX?.trim() || "", cwd: paths.packageRoot(), keepAlive: true });

/** The WhatsApp reader as a service (macOS). */
export function readerSpec(opts: { home: string }, config: Config): ServiceSpec {
  return { ...serviceBase(opts), label: paths.serviceLabel("whatsapp"), args: [paths.reader(), "--db", paths.whatsappDb(config), "--socket", paths.whatsappSocket(config)] };
}

/** WhatsApp (macOS): build the reader when it is missing, start its service, give it Full Disk Access, then check it. */
export async function connectWhatsApp(d: Pick<ConnectDeps, "view" | "prompter" | "readerBuilt" | "readerRunning" | "startReader" | "buildReader" |
  "hasCargo" | "verbose" | "run" | "plainIo" | "health"> & { rustHint?: string }): Promise<SourceResult> {
  const { view, prompter } = d;
  const rich = view.rich ? view as RichView : undefined;
  const fail = (title: string, notes: string[] = []): SourceResult => {
    if (rich) { rich.step("fail", title); if (notes.length) rich.notes(notes); } else { view.say(title); view.notes(notes); }
    return { id: "whatsapp", state: "failed", detail: title };
  };
  try {
    const isNew = !d.readerBuilt();
    if (isNew) {
      if (!(d.hasCargo ?? hasCargo)()) {
        const detail = "WhatsApp needs Rust (cargo) to build its reader";
        const how = d.rustHint ?? "Install Rust from https://rustup.rs, then run warden setup again.";
        if (rich) { rich.step("warn", detail); rich.notes([how]); } else view.say(`${detail}. ${how}`);
        return { id: "whatsapp", state: "skipped", detail: "needs Rust" };
      }
      const text = "Building the WhatsApp reader. This takes a few minutes...";
      if (!rich) view.say(text); else if (!rich.ui.animate || d.verbose) rich.notes([text]);
      const busy = d.verbose ? undefined : rich?.busy(text);
      let built: { ok: boolean; output: string };
      try { built = await (d.buildReader ?? (() => quietRun(process.execPath, [paths.script("build-reader.mjs")], d.verbose)))(); } finally { busy?.stop(); }
      if (!built.ok || !d.readerBuilt()) return fail("The reader build failed. The other parts of Warden still work.", clean(built.output).trim().split("\n").slice(-12));
      if (rich) rich.step("done", "The WhatsApp reader is built");
      if (!await d.startReader()) {
        const detail = "the reader needs the background services";
        if (rich) rich.step("warn", "WhatsApp is not connected", detail); else view.say(`WhatsApp is not connected: ${detail}.`);
        return { id: "whatsapp", state: "skipped", detail };
      }
    } else if (!d.readerRunning?.()) {
      // An existing reader can answer the check even without launchd.
      try { await d.startReader(); }
      catch (error) { if (error instanceof CancelledError) throw error; }
    }
    if (!rich || !prompter) {
      if (isNew) { view.say(`Give Full Disk Access to ${paths.reader()}, then run warden whatsapp check.`); return { id: "whatsapp", state: "skipped", detail: "needs Full Disk Access" }; }
      const code = await d.run(["whatsapp", "check"], d.plainIo);
      return { id: "whatsapp", state: code === 0 ? "connected" : "failed" };
    }
    const check = async (): Promise<Health[]> => {
      const busy = rich.busy("Checking the WhatsApp reader...");
      try { await d.run(["whatsapp", "check"], { out: () => {}, err: () => {} }); return await d.health("whatsapp"); } finally { busy.stop(); }
    };
    // A new reader never has the access yet, so ask first. An old one can work already.
    let rows = isNew ? [] : await check();
    if (!connected(rows)) {
      rich.step("active", "Give the reader Full Disk Access");
      rich.notes(readerAccessSteps(paths.reader()));
      if (!await prompter.confirm({ message: "Is Full Disk Access on for warden-whatsapp-reader?", initial: true, yes: "Yes, check it", no: "Later" })) {
        rich.step("warn", "WhatsApp waits for Full Disk Access", "finish with: warden doctor whatsapp");
        return { id: "whatsapp", state: "skipped", detail: "needs Full Disk Access" };
      }
      // macOS gives the access to a program when it starts.
      await d.startReader();
      rows = await check();
    }
    const ok = connected(rows);
    rich.step(ok ? "done" : "fail", ok ? "WhatsApp is connected" : "WhatsApp is not connected");
    rich.health(rows);
    return { id: "whatsapp", state: ok ? "connected" : "failed", ...(ok ? {} : { detail: rows.find((r) => r.status === "fail")?.detail }) };
  } catch (error) {
    if (error instanceof CancelledError) throw error;
    return fail(clean((error as Error).message));
  }
}

function hasCargo(): boolean {
  const result = spawnSync("cargo", ["--version"], { stdio: "ignore" });
  return !result.error && result.status === 0;
}

export const readerInstalled = (): boolean => existsSync(paths.reader());
