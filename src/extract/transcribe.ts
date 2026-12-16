import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { safeInstallFolder, type TextResult } from "./run.js";
import { homebrewReadSet, SANDBOX_EXEC, sandboxed, sandboxProfile, type OtoolRunner, type SandboxPolicy } from "./sandbox.js";

/** local transcription with ffmpeg and whisper.cpp. Nothing leaves the Mac. */
export interface TranscribeConfig {
  /** Absolute paths. whisperCli or model null means transcription is not installed. */
  whisperCli: string | null;
  ffmpeg: string;
  model: string | null;
  language: string;
  threads: number;
  timeoutMs: number;
  maxSeconds: number;
  /** The most jobs that wait for the one transcription slot. A job over the cap gets "busy". */
  maxQueue: number;
  sandbox: boolean;
}
/** The defaults of attachments.transcribe in the config. */
export const TRANSCRIBE_DEFAULTS: TranscribeConfig = {
  whisperCli: null, ffmpeg: "/opt/homebrew/bin/ffmpeg", model: null, language: "auto", threads: 4, timeoutMs: 120_000, maxSeconds: 900, maxQueue: 4, sandbox: true,
};

/**
 * ffmpeg reads only the input file (protocol "file"), with the demuxer of the checked type.
 * It never guesses the format from the content, so an HLS playlist or an ffconcat list cannot make it open other files or URLs.
 */
const INPUTS: Record<string, { extension: string; demuxer: string }> = {
  "audio/ogg": { extension: "ogg", demuxer: "ogg" },
  "audio/mp4": { extension: "m4a", demuxer: "mov" },
  "audio/mpeg": { extension: "mp3", demuxer: "mp3" },
  "audio/aac": { extension: "aac", demuxer: "aac" },
  "audio/wav": { extension: "wav", demuxer: "wav" },
};

const isFile = (path: string | null): path is string => {
  try { return path !== null && statSync(path).isFile(); } catch { return false; }
};

/** The ffmpeg arguments: decode at most maxSeconds of the forced demuxer to 16 kHz mono PCM. */
export function ffmpegArgs(input: string, output: string, demuxer: string, config: TranscribeConfig): string[] {
  return ["-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file", "-f", demuxer, "-i", input,
    "-t", String(config.maxSeconds), "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", output];
}
/** The whisper-cli arguments: plain text on stdout, no timestamps, no progress. */
export function whisperArgs(wav: string, config: TranscribeConfig): string[] {
  return ["-m", config.model ?? "", "-f", wav, "-l", config.language, "-nt", "-np", "-t", String(config.threads)];
}

/**
 * The Homebrew ffmpeg 7.1 loads 57 Homebrew libraries directly, and they load more down to depth 4 (jpeg-xl loads
 * little-cms2): 90 binaries in 70 packages. The caps of node (two levels and 32 packages) stop it, so a step follows
 * the full closure, up to these caps. Measured on macOS 26 with ffmpeg 7.1_4.
 */
const MAX_STEP_BINARIES = 256;
const MAX_STEP_DEPTH = 16;
/** ffmpeg 7.1 needs 70 packages. */
const MAX_STEP_PACKAGES = 128;

export interface StepSandboxOptions {
  /** Tests only. The defaults are the real otool, realpathSync and the real home folder. */
  otool?: OtoolRunner; realpath?: (path: string) => string; home?: string;
}

/**
 * The deny-default sandbox for one step. The program may exec only its real path, read only the job folder,
 * the given files and the folders it needs to load, and write only in the job folder. No network.
 * A Homebrew program reads its own Cellar package and the packages of the Homebrew libraries it loads (homebrewReadSet).
 * Another program reads only the folder of its real binary, and never the home folder, a parent of it or a shared root.
 * Throws when otool fails or no safe folder exists: the job fails closed and no program starts.
 * The sandbox compares real paths, so all paths here are real paths, and Warden starts the real path of the program.
 */
export function stepSandbox(program: string, job: string, files: string[] = [], options: StepSandboxOptions = {}): SandboxPolicy {
  const real = (options.realpath ?? realpathSync)(program);
  const brew = homebrewReadSet(real, { otool: options.otool, realpath: options.realpath, maxBinaries: MAX_STEP_BINARIES, maxPackages: MAX_STEP_PACKAGES, maxDepth: MAX_STEP_DEPTH });
  const folder = dirname(real);
  if (!brew && !safeInstallFolder(folder, options.home ?? realpathSync(homedir()))) throw new Error(`No safe read folder for ${real}.`);
  return {
    exec: [real],
    read: [...brew?.read ?? [folder], job],
    // dyld does not start a program without a read of the root folder. It opens a Homebrew library through its opt link.
    readLiteral: ["/", ...brew?.readLiteral ?? [], ...files],
    write: [job],
  };
}

/** The command for one step. With the sandbox on, the program runs inside the profile. */
export function commandLine(program: string, args: string[], policy: SandboxPolicy, config: TranscribeConfig, sandboxExec = SANDBOX_EXEC): [string, string[]] {
  return config.sandbox ? sandboxed(program, args, sandboxProfile(policy), sandboxExec) : [program, args];
}

const JOB_PREFIX = "warden-voice-";
/** mkdtemp adds six characters. Other folders with the same start (such as test folders) do not match. */
const JOB_FOLDER = /^warden-voice-[A-Za-z0-9]{6}$/;

/**
 * Removes job folders that a crash or a kill left behind: folders in root named like a job folder,
 * owned by this user, and older than maxAgeMs. Best effort: an error skips the folder. Returns the number removed.
 */
export function removeStaleJobs(root: string, maxAgeMs: number, now = Date.now()): number {
  let removed = 0;
  let names: string[];
  try { names = readdirSync(root); } catch { return 0; }
  const uid = process.getuid?.();
  for (const name of names) {
    if (!JOB_FOLDER.test(name)) continue;
    try {
      const path = join(root, name);
      const stat = lstatSync(path);
      if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid) || now - stat.mtimeMs <= maxAgeMs) continue;
      rmSync(path, { recursive: true, force: true });
      removed++;
    } catch { /* best effort */ }
  }
  return removed;
}

/**
 * The transcription slot of one context. At most one transcription runs at a time. Others wait, up to config.maxQueue.
 * Each Warden context has its own slot.
 */
export class TranscribeSlots {
  private running = false;
  private readonly waiting: Array<() => void> = [];

  /**
   * A release function, "busy" when the queue is full, "aborted" when the signal fires first, or "timeout" when the
   * deadline passes first. An aborted or timed-out job leaves the queue.
   */
  take(maxQueue: number, signal: AbortSignal | undefined, deadline: number): Promise<(() => void) | "busy" | "aborted" | "timeout"> {
    if (signal?.aborted) return Promise.resolve("aborted");
    const take = (): () => void => {
      this.running = true;
      let done = false;
      return () => { if (done) return; done = true; this.running = false; this.waiting.shift()?.(); };
    };
    if (!this.running) return Promise.resolve(take());
    if (this.waiting.length >= maxQueue) return Promise.resolve("busy");
    return new Promise((resolve) => {
      const leave = (outcome: "aborted" | "timeout"): void => {
        const at = this.waiting.indexOf(start);
        if (at >= 0) this.waiting.splice(at, 1);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve(outcome);
      };
      const abort = (): void => leave("aborted");
      const start = (): void => { clearTimeout(timer); signal?.removeEventListener("abort", abort); resolve(take()); };
      const timer = setTimeout(() => leave("timeout"), Math.max(deadline - Date.now(), 0));
      this.waiting.push(start);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  /** Whether a transcription runs, and the number of waiting jobs. */
  get state(): { running: boolean; waiting: number } { return { running: this.running, waiting: this.waiting.length }; }
}

/** The slot of a caller that has no context: a test or a script that calls transcribe directly. A Warden context passes its own. */
const standaloneSlots = new TranscribeSlots();

/** Tests only: whether a transcription of the callers without a context runs, and the number of waiting jobs. */
export const transcribeQueue = (): { running: boolean; waiting: number } => standaloneSlots.state;

export interface TranscribeOptions {
  signal?: AbortSignal;
  /** The slot of the context. Default: the slot of the callers without a context. */
  slots?: TranscribeSlots;
  /** Tests only. */
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  sandboxExec?: string;
  tmpRoot?: string;
  /** Tests only: more rules for each step, for example the shell that runs a fake program. */
  sandboxExtra?: Partial<SandboxPolicy>;
  otool?: OtoolRunner;
}

const result = (status: TextResult["status"]): TextResult => ({ status, chars: 0, truncated: false });

/** Transcribes one audio file. It never falls back to a network service. */
export async function transcribe(type: string, bytes: Buffer, config: TranscribeConfig, maxChars: number, options: TranscribeOptions = {}): Promise<TextResult> {
  // The deadline starts at enqueue: time in the queue counts.
  const deadline = Date.now() + config.timeoutMs;
  const input = INPUTS[type];
  if (!input) return result("unsupported");
  if (!isFile(config.whisperCli) || !isFile(config.model) || !isFile(config.ffmpeg)) return result("unavailable");
  // Fail closed: without the sandbox, no program starts. The owner can turn the sandbox off on purpose.
  const sandboxExec = options.sandboxExec ?? SANDBOX_EXEC;
  if (config.sandbox && !existsSync(sandboxExec)) return result("failed");
  const release = await (options.slots ?? standaloneSlots).take(config.maxQueue, options.signal, deadline);
  if (release === "busy" || release === "timeout") return result(release);
  if (release === "aborted") return result("failed");
  try {
    if (options.signal?.aborted) return result("failed");
    return await pipeline(input, bytes, config, maxChars, deadline, { ...options, sandboxExec });
  } catch {
    return result("failed");
  } finally { release(); }
}

async function pipeline(input: { extension: string; demuxer: string }, bytes: Buffer, config: TranscribeConfig, maxChars: number, deadline: number,
  options: TranscribeOptions & { sandboxExec: string }): Promise<TextResult> {
  // mkdtemp makes the folder with mode 0700. The sandbox compares real paths (/var is a link to /private/var).
  const dir = realpathSync(mkdtempSync(join(options.tmpRoot ?? tmpdir(), JOB_PREFIX)));
  try {
    const home = join(dir, "home");
    mkdirSync(home, { mode: 0o700 });
    const source = join(dir, `in.${input.extension}`);
    const wav = join(dir, "out.wav");
    writeFileSync(source, bytes, { mode: 0o600 });
    const model = realpathSync(config.model!);
    // A clean environment: no NODE_OPTIONS, no tokens, no inherited variables.
    const env = { PATH: "/usr/bin:/bin", HOME: home };
    // Both profiles are made before any program starts. When one throws (otool fails), the job fails closed.
    const policy = (program: string, files: string[] = []): SandboxPolicy =>
      config.sandbox ? withExtra(stepSandbox(program, dir, files, { otool: options.otool }), options.sandboxExtra) : { exec: [], read: [], write: [] };
    const policies = { ffmpeg: policy(config.ffmpeg), whisper: policy(config.whisperCli!, [model]) };
    // sandbox-exec cannot follow a link that the profile does not let it read, so start the real path.
    const run = (program: string, args: string[], stepPolicy: SandboxPolicy, maxStdout: number) =>
      step(commandLine(realpathSync(program), args, stepPolicy, config, options.sandboxExec), { dir, env, deadline, maxStdout, options });
    const decoded = await run(config.ffmpeg, ffmpegArgs(source, wav, input.demuxer, config), policies.ffmpeg, 0);
    // ffmpeg has no stdout pipe, so it never gives "full".
    if (!("stdout" in decoded)) return result(decoded.status);
    if (!isFile(wav)) return result("failed");
    // UTF-8 needs at most 3 bytes for one UTF-16 unit. Add room for line ends and spaces.
    const maxStdout = maxChars * 4 + 1024;
    const heard = await run(config.whisperCli!, whisperArgs(wav, { ...config, model }), policies.whisper, maxStdout);
    if (!("stdout" in heard)) return result(heard.status);
    const text = heard.stdout.toString("utf8").split("\n").map((line) => line.trim()).filter(Boolean).join("\n");
    const truncated = heard.status === "full" || text.length > maxChars;
    const cut = text.length > maxChars ? text.slice(0, maxChars) : text;
    return { status: "ok", chars: cut.length, truncated, text: cut };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function withExtra(policy: SandboxPolicy, extra: Partial<SandboxPolicy> | undefined): SandboxPolicy {
  if (!extra) return policy;
  return { exec: [...policy.exec, ...extra.exec ?? []], read: [...policy.read, ...extra.read ?? []],
    readLiteral: [...policy.readLiteral ?? [], ...extra.readLiteral ?? []], write: [...policy.write, ...extra.write ?? []] };
}

type Step = { status: "done" | "full"; stdout: Buffer } | { status: "failed" | "timeout" };

/** Runs one program with no shell. The deadline covers the whole pipeline. */
function step([command, args]: [string, string[]], s: { dir: string; env: Record<string, string>; deadline: number; maxStdout: number; options: TranscribeOptions }): Promise<Step> {
  return new Promise<Step>((resolve) => {
    const left = s.deadline - Date.now();
    if (left <= 0) { resolve({ status: "timeout" }); return; }
    let child: ChildProcess;
    try {
      child = (s.options.spawn ?? nodeSpawn)(command, args, { cwd: s.dir, env: s.env, stdio: ["ignore", s.maxStdout > 0 ? "pipe" : "ignore", "ignore"], shell: false, windowsHide: true });
    } catch { resolve({ status: "failed" }); return; }
    let outcome: Step["status"] | null = null;
    const chunks: Buffer[] = [];
    let size = 0;
    const stop = (status: Step["status"]): void => {
      outcome ??= status;
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    };
    const timer = setTimeout(() => stop("timeout"), left);
    const abort = (): void => stop("failed");
    s.options.signal?.addEventListener("abort", abort, { once: true });
    if (s.options.signal?.aborted) abort();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (outcome) return;
      const room = s.maxStdout - size;
      size += chunk.length;
      // The text is long enough. Keep the start and stop the program.
      if (chunk.length > room) { chunks.push(chunk.subarray(0, Math.max(room, 0))); stop("full"); }
      else chunks.push(chunk);
    });
    child.on("error", () => stop("failed"));
    child.on("close", (code) => {
      clearTimeout(timer);
      s.options.signal?.removeEventListener("abort", abort);
      const status = outcome ?? (code === 0 ? "done" : "failed");
      resolve(status === "done" || status === "full" ? { status, stdout: Buffer.concat(chunks) } : { status });
    });
  });
}
