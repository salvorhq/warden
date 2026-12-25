/**
 * Connect one source from setup. Each source runs the same command that the owner can run by hand, then doctor checks it.
 * A source that fails gives a result with the reason. It never stops the rest of setup.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { CancelledError, type Prompter } from "../cli/prompts.js";
import type { IO } from "../cli/shared.js";
import { clean } from "../cli/ui.js";
import { loadConfig, loadEnv } from "../config.js";
import type { Health } from "../doctor.js";
import { loopbackCallbackUrl } from "../google/redirect.js";
import { normalizeAddress } from "../messages/email/uri.js";
import { paths } from "./paths.js";
import { googleAccountId, type Source } from "./plan.js";
import type { RichView, SetupView } from "./wizard-view.js";

export interface SourceResult { id: Source["id"]; state: "connected" | "failed" | "skipped"; /** Why, in one line. */ detail?: string }

export interface ConnectDeps {
  home: string;
  view: SetupView;
  /** Only with a person at the terminal. Without it, a missing answer skips the source. */
  prompter?: Prompter;
  /** Where a command writes and asks without the wizard. */
  plainIo: IO;
  googleAddress?: string;
  /** Run a warden command in this process. */
  run: (argv: string[], io: IO) => Promise<number>;
  /** The doctor rows of one source. */
  health: (only: Source["id"]) => Promise<Health[]>;
  /** The Google accounts that Warden has now. */
  googleAccounts: () => { id: string; address: string }[];
  saveEnv: (values: Record<string, string>) => void;
  openUrl: (url: string) => void | Promise<void>;
  /** The sign-in page cannot open here: an SSH session, or Linux without a desktop. */
  remote: boolean;
  /** Install and start the WhatsApp reader service. False when setup skips the services. */
  startReader: () => Promise<boolean>;
  readerBuilt: () => boolean;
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
  if (short && !taken.has(short)) return short;
  const long = address.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
  if (!taken.has(long)) return long;
  for (let i = 2; ; i++) { const id = `${long.slice(0, 29)}-${i}`; if (!taken.has(id)) return id; }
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
        try { return await d.prompter!.text({ message: question.replace(/:\s*$/, ""), ...(signal ? { signal } : {}) }); }
        // Ctrl-C at a sign-in stops this source, not setup.
        catch (error) { throw error instanceof CancelledError ? new Error("You stopped the sign-in.") : error; }
      } } : {}),
    },
  };
}

/** Ask for the Google client when .env has none. False when the owner has none yet. */
async function googleClientReady(d: ConnectDeps): Promise<boolean> {
  const secrets = loadEnv(d.home);
  if (secrets.peek("GOOGLE_CLIENT_ID") && secrets.peek("GOOGLE_CLIENT_SECRET")) return true;
  if (!d.prompter || !d.view.rich) return false;
  const view = d.view as RichView;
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
  d.saveEnv({ GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: secret });
  return true;
}

/** The connect command of a source, or the reason why there is none. */
async function commandFor(source: Source, d: ConnectDeps): Promise<string[] | { skip: string }> {
  const paste = d.remote && d.prompter ? ["--paste"] : [];
  if (source.id !== "google") return [source.id, "connect", ...paste];
  // Setup without a terminal keeps going: the command itself names the missing client.
  if (d.prompter && !await googleClientReady(d)) return { skip: "no Google client yet" };
  const typed = d.googleAddress ?? (d.prompter ? await d.prompter.text({ message: "Google address", empty: "skip Google for now",
    validate: (value) => normalizeAddress(value) ? undefined : "Enter a full address, such as you@example.com." }) : await d.plainIo.prompt?.("  Google address: "));
  if (!typed) return { skip: "no address given" };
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
    if (!Array.isArray(argv)) {
      if (rich) rich.step("warn", `${source.label} skipped`, argv.skip);
      else view.say(`${source.label} is not connected: ${argv.skip}.`);
      return { id: source.id, state: "skipped", detail: argv.skip };
    }
    if (!argv.includes("--paste")) view.say(`Opening the browser to sign in to ${source.label}...`);
    if (!rich) {
      const code = await d.run(argv, { ...d.plainIo, openUrl: d.openUrl });
      return { id: source.id, state: code === 0 ? "connected" : "failed" };
    }
    const { io, problems } = commandIo(d, rich);
    const code = await d.run(argv, io);
    const busy = rich.busy(`Checking ${source.label}...`);
    let rows: Health[];
    try { rows = await d.health(source.id); } finally { busy.stop(); }
    // The rows cover every Google account. Only the account of this sign-in counts. A new account that Warden stored is connected,
    // also when its first check found something to fix.
    const account = source.id !== "google" ? undefined : argv[1] === "connect" ? argv[argv.indexOf("--id") + 1] : argv[2];
    const mine = account === undefined ? rows : rows.filter((r) => r.source.endsWith(` ${account}`));
    if (connected(mine) && (code === 0 || argv[1] === "connect" && account !== undefined)) {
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
    if (rich) rich.step("fail", `${source.label} is not connected`, detail); else view.say(detail);
    return { id: source.id, state: "failed", detail };
  }
}

/** WhatsApp (macOS): build the reader when it is missing, start its service, give it Full Disk Access, then check it. */
async function connectWhatsApp(d: ConnectDeps): Promise<SourceResult> {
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
        const how = "Install Rust from https://rustup.rs, then run warden setup again.";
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
    }
    if (isNew && !await d.startReader()) {
      const detail = "the reader needs the background services";
      if (rich) rich.step("warn", "WhatsApp is not connected", detail); else view.say(`WhatsApp is not connected: ${detail}.`);
      return { id: "whatsapp", state: "skipped", detail };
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
