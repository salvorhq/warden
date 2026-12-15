import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { documentType, mediaType } from "../src/attachments.js";
import { parseConfig, transcribeConfig } from "../src/config.js";
import { SANDBOX_EXEC, sandboxProfile, type SandboxPolicy } from "../src/extract/sandbox.js";
import { commandLine, ffmpegArgs, removeStaleJobs, stepSandbox, transcribe, TRANSCRIBE_DEFAULTS, transcribeQueue, whisperArgs, type TranscribeConfig } from "../src/extract/transcribe.js";
import { startHttp } from "../src/http.js";
import type { MessageResponse } from "../src/messages/types.js";
import type { ApprovalPrompt } from "../src/types.js";
import { buildWhatsAppFixture, CHATS, MEDIA_BYTES, MEDIA_MESSAGES, VOICE_MESSAGES, type FixtureMessage } from "./fixtures/whatsapp.js";
import { FakeApprover, makeApp, StubResolver, tempDb, testConfig } from "./helpers.js";
import { startTestReader } from "./helpers/reader.js";

/** The ffmpeg and whisper-cli programs here are fake shell scripts. The transcript is fictional. No model runs. */
const TRANSCRIPT = ["Hello, this is a fictional voice note.", "The boat leaves at nine."];
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "warden-voice-test-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let counter = 0;
function fakes() {
  const dir = join(scratch, `set-${++counter}`);
  const log = join(dir, "log");
  const tmp = join(dir, "tmp");
  mkdirSync(log, { recursive: true });
  mkdirSync(tmp);
  const script = (name: string, body: string) => {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const ffmpeg = script("ffmpeg", `printf '%s\\n' "$@" > "${log}/ffmpeg.args"
env > "${log}/ffmpeg.env"
prev=""; for a in "$@"; do if [ "$prev" = "-i" ]; then in="$a"; fi; prev="$a"; out="$a"; done
cp "$in" "$out"`);
  const record = `echo call >> "${log}/whisper.calls"
printf '%s\\n' "$@" > "${log}/whisper.args"
env > "${log}/whisper.env"
pwd > "${log}/whisper.cwd"`;
  const whisper = script("whisper-cli", `${record}\n${TRANSCRIPT.map((line) => `echo " ${line}"`).join("\n")}`);
  const hang = script("whisper-hang", `${record}\necho $$ > "${log}/hang.pid"\nexec /bin/sleep 30`);
  const fail = script("whisper-fail", `${record}\necho " partial words"\nexit 1`);
  const slow = script("whisper-slow", `${record}\necho start >> "${log}/order"\n/bin/sleep 0.3\necho end >> "${log}/order"\necho " slow"`);
  const model = join(dir, "ggml-fictional.bin");
  writeFileSync(model, "fictional model bytes");
  const config = (over: Partial<TranscribeConfig> = {}): TranscribeConfig =>
    ({ ...TRANSCRIBE_DEFAULTS, whisperCli: whisper, ffmpeg, model, sandbox: false, timeoutMs: 10_000, ...over });
  const read = (name: string) => existsSync(join(log, name)) ? readFileSync(join(log, name), "utf8") : "";
  const calls = () => read("whisper.calls").split("\n").filter(Boolean).length;
  return { dir, log, tmp, ffmpeg, whisper, hang, fail, slow, model, config, read, calls, script, leftovers: () => readdirSync(tmp) };
}

const opus = MEDIA_BYTES.opus;
const OGG = "audio/ogg";

describe("audio types", () => {
  it("WhatsApp lists opus, ogg, m4a, mp3, aac and wav as audio; email does not", () => {
    for (const [name, type] of [["voice-1.opus", OGG], ["a.ogg", OGG], ["a.m4a", "audio/mp4"], ["a.mp3", "audio/mpeg"], ["a.aac", "audio/aac"], ["a.WAV", "audio/wav"]]) {
      expect(mediaType(name!, "")).toBe(type);
      expect(documentType(name!, type!)).toBeNull();
    }
    expect(documentType("voice.bin", "audio/ogg")).toBeNull();
    expect(mediaType("voice.bin", "audio/ogg")).toBeNull();
  });
});

describe("transcription config", () => {
  it("has safe defaults: not installed, sandbox on", () => {
    expect(testConfig().attachments.transcribe).toEqual({ whisper_cli: null, ffmpeg: "/opt/homebrew/bin/ffmpeg", model: null, language: "auto",
      threads: 4, timeout_ms: 120_000, max_seconds: 900, max_queue: 4, sandbox: true });
    expect(transcribeConfig(testConfig())).toEqual(TRANSCRIBE_DEFAULTS);
  });

  it("expands ~/ and keeps absolute paths", () => {
    const c = transcribeConfig(testConfig("attachments: { transcribe: { whisper_cli: /opt/homebrew/bin/whisper-cli, model: ~/.config/warden/models/ggml-base.bin } }"));
    expect(c.whisperCli).toBe("/opt/homebrew/bin/whisper-cli");
    expect(c.model).toMatch(/^\/.+\/\.config\/warden\/models\/ggml-base\.bin$/);
    expect(transcribeConfig(testConfig("attachments: { transcribe: { max_queue: 0 } }")).maxQueue).toBe(0);
  });

  it("accepts the bounds and refuses values outside them, unknown keys and relative paths", () => {
    const parse = (t: string) => () => testConfig(`attachments: { transcribe: { ${t} } }`);
    for (const ok of ["threads: 1", "threads: 16", "timeout_ms: 1000", "timeout_ms: 600000", "max_seconds: 1", "max_seconds: 3600", "max_queue: 0", "max_queue: 64",
      "language: nl", "language: pt", "language: auto", "sandbox: false", "whisper_cli: null", "model: null"]) expect(parse(ok)).not.toThrow();
    for (const bad of ["threads: 0", "threads: 17", "threads: 2.5", "timeout_ms: 999", "timeout_ms: 600001", "max_seconds: 0", "max_seconds: 3601", "max_queue: -1", "max_queue: 65", "max_queue: 1.5",
      "language: Dutch", "language: \"en; rm\"", "sandbox: maybe", "whisper_cli: whisper-cli", "ffmpeg: bin/ffmpeg", "model: ./m.bin",
      "ffmpeg: null", "url: https://api.example.com"]) expect(parse(bad), bad).toThrow(/Invalid config/);
    expect(() => parseConfig('bind: ["127.0.0.1"]\nattachments: { transcribe: { whisper_cli: "" } }')).toThrow(/Invalid config/);
  });
});

describe("transcribe pipeline", () => {
  it("decodes with ffmpeg, reads the whisper-cli output and removes the temp folder", async () => {
    const f = fakes();
    const got = await transcribe(OGG, opus, f.config(), 200_000, { tmpRoot: f.tmp });
    expect(got).toEqual({ status: "ok", chars: TRANSCRIPT.join("\n").length, truncated: false, text: TRANSCRIPT.join("\n") });
    const ffArgs = f.read("ffmpeg.args").trimEnd().split("\n");
    const work = ffArgs[ffArgs.indexOf("-i") + 1]!.slice(0, -"/in.ogg".length);
    expect(work.startsWith(join(f.tmp, "warden-voice-"))).toBe(true);
    expect(ffArgs).toEqual(ffmpegArgs(join(work, "in.ogg"), join(work, "out.wav"), "ogg", f.config()));
    expect(ffArgs).toEqual(["-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file", "-f", "ogg", "-i", join(work, "in.ogg"),
      "-t", "900", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", join(work, "out.wav")]);
    expect(f.read("whisper.args").trimEnd().split("\n")).toEqual(["-m", f.model, "-f", join(work, "out.wav"), "-l", "auto", "-nt", "-np", "-t", "4"]);
    expect(f.read("whisper.cwd").trim()).toBe(work);
    expect(f.leftovers()).toEqual([]);
  });

  it("passes language, threads and max_seconds", () => {
    const c: TranscribeConfig = { ...TRANSCRIBE_DEFAULTS, model: "/m.bin", language: "nl", threads: 8, maxSeconds: 60 };
    expect(ffmpegArgs("/t/in.ogg", "/t/out.wav", "ogg", c)).toContain("60");
    expect(whisperArgs("/t/out.wav", c)).toEqual(["-m", "/m.bin", "-f", "/t/out.wav", "-l", "nl", "-nt", "-np", "-t", "8"]);
  });

  it("gives unavailable when whisper_cli or the model is not set or missing, and starts nothing", async () => {
    const f = fakes();
    const spy = spawnSpy();
    for (const over of [{ whisperCli: null }, { model: null }, { model: join(f.dir, "missing.bin") }, { whisperCli: join(f.dir, "missing-cli") },
      { ffmpeg: join(f.dir, "missing-ffmpeg") }, { model: f.dir }] as Array<Partial<TranscribeConfig>>) {
      expect(await transcribe(OGG, opus, f.config(over), 1000, { spawn: spy.impl, tmpRoot: f.tmp })).toEqual({ status: "unavailable", chars: 0, truncated: false });
    }
    expect(spy.calls).toEqual([]);
    expect(f.leftovers()).toEqual([]);
  });

  it("gives unsupported for a type that is not audio", async () => {
    const f = fakes();
    const spy = spawnSpy();
    expect(await transcribe("application/pdf", opus, f.config(), 1000, { spawn: spy.impl })).toEqual({ status: "unsupported", chars: 0, truncated: false });
    expect(spy.calls).toEqual([]);
  });

  it("kills a child that runs past the timeout and removes the temp folder", async () => {
    const f = fakes();
    const started = Date.now();
    expect(await transcribe(OGG, opus, f.config({ whisperCli: f.hang, timeoutMs: 2000 }), 1000, { tmpRoot: f.tmp })).toEqual({ status: "timeout", chars: 0, truncated: false });
    expect(Date.now() - started).toBeLessThan(5000);
    const pid = Number(f.read("hang.pid"));
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(f.leftovers()).toEqual([]);
  });

  it("the timeout covers the whole pipeline, also a slow ffmpeg", async () => {
    const f = fakes();
    const slowFfmpeg = f.script("ffmpeg-hang", `echo $$ > "${f.log}/ffhang.pid"\nexec /bin/sleep 30`);
    expect(await transcribe(OGG, opus, f.config({ ffmpeg: slowFfmpeg, timeoutMs: 2000 }), 1000, { tmpRoot: f.tmp })).toMatchObject({ status: "timeout" });
    expect(() => process.kill(Number(f.read("ffhang.pid")), 0)).toThrow();
    expect(f.calls()).toBe(0);
    expect(f.leftovers()).toEqual([]);
  });

  it("a failing whisper-cli or ffmpeg gives failed, never partial text", async () => {
    const f = fakes();
    expect(await transcribe(OGG, opus, f.config({ whisperCli: f.fail }), 1000, { tmpRoot: f.tmp })).toEqual({ status: "failed", chars: 0, truncated: false });
    const noWav = f.script("ffmpeg-nowav", "exit 0");
    expect(await transcribe(OGG, opus, f.config({ ffmpeg: noWav }), 1000, { tmpRoot: f.tmp })).toEqual({ status: "failed", chars: 0, truncated: false });
    const bad = f.script("ffmpeg-bad", "exit 1");
    expect(await transcribe(OGG, opus, f.config({ ffmpeg: bad }), 1000, { tmpRoot: f.tmp })).toEqual({ status: "failed", chars: 0, truncated: false });
    expect(f.calls()).toBe(1);
    expect(f.leftovers()).toEqual([]);
  });

  it("an abort kills the child and gives failed", async () => {
    const f = fakes();
    const controller = new AbortController();
    const running = transcribe(OGG, opus, f.config({ whisperCli: f.hang }), 1000, { tmpRoot: f.tmp, signal: controller.signal });
    await waitFor(() => f.read("hang.pid") !== "");
    controller.abort();
    expect(await running).toMatchObject({ status: "failed" });
    expect(() => process.kill(Number(f.read("hang.pid")), 0)).toThrow();
    expect(f.leftovers()).toEqual([]);
  });

  it("runs ffmpeg and whisper-cli with a clean environment and no shell", async () => {
    const f = fakes();
    const saved = { NODE_OPTIONS: process.env.NODE_OPTIONS, WARDEN_FICTIONAL_TOKEN: process.env.WARDEN_FICTIONAL_TOKEN };
    process.env.NODE_OPTIONS = "--require /nonexistent/fictional.js";
    process.env.WARDEN_FICTIONAL_TOKEN = "tok_fictional_secret";
    const spy = spawnSpy();
    try { expect(await transcribe(OGG, opus, f.config(), 1000, { tmpRoot: f.tmp, spawn: spy.impl })).toMatchObject({ status: "ok" }); }
    finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    for (const name of ["ffmpeg.env", "whisper.env"]) {
      const env = f.read(name);
      expect(env).toContain("PATH=/usr/bin:/bin\n");
      expect(env).toMatch(new RegExp(`HOME=${f.tmp}/warden-voice-[^/]+/home\\n`));
      expect(env).not.toContain("NODE_OPTIONS");
      expect(env).not.toContain("tok_fictional_secret");
    }
    expect(spy.calls.map((c) => [c.command, c.options.env, c.options.shell])).toEqual([
      [f.ffmpeg, expect.objectContaining({ PATH: "/usr/bin:/bin" }), false], [f.whisper, expect.objectContaining({ PATH: "/usr/bin:/bin" }), false],
    ]);
    expect(spy.calls.every((c) => Object.keys(c.options.env as object).sort().join() === "HOME,PATH")).toBe(true);
  });

  it("forces the demuxer of the checked type before -i, allows only the file protocol and never reads stdin", async () => {
    const f = fakes();
    for (const [type, extension, demuxer] of [[OGG, "ogg", "ogg"], ["audio/mp4", "m4a", "mov"], ["audio/mpeg", "mp3", "mp3"], ["audio/aac", "aac", "aac"], ["audio/wav", "wav", "wav"]]) {
      expect(await transcribe(type!, opus, f.config(), 1000, { tmpRoot: f.tmp })).toMatchObject({ status: "ok" });
      const args = f.read("ffmpeg.args").trimEnd().split("\n");
      const input = args.indexOf("-i");
      expect(args[input + 1]!.endsWith(`/in.${extension}`)).toBe(true);
      expect(args.slice(0, input)).toEqual(["-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file", "-f", demuxer]);
      expect(args.filter((a) => a === "-i" || a === "-f")).toEqual(["-f", "-i"]);
    }
  });

  it("builds a deny-default profile for each step: exec only the program, write only the job folder, no network", () => {
    const f = fakes();
    const job = realpathSync(f.tmp);
    const policy = stepSandbox(f.whisper, job, [f.model]);
    // Not a Homebrew program: it reads only the folder of its real binary, not the folder above it.
    expect(policy).toEqual({ exec: [f.whisper], read: [f.dir, job], readLiteral: ["/", f.model], write: [job] });
    const profile = sandboxProfile(policy);
    expect(profile.split("\n").slice(0, 2)).toEqual(["(version 1)", "(deny default)"]);
    expect(profile).not.toContain("allow default");
    expect(profile).toContain(`(allow process-exec (literal "${f.whisper}"))`);
    expect(profile).toContain(`(allow file-write* (subpath "${job}"))`);
    expect(profile).toContain("(deny network*)");
    expect(profile).not.toMatch(/allow network/);
    expect(commandLine("/opt/x/bin/prog", ["-a"], { exec: ["/opt/x/bin/prog"], read: [], write: [] }, f.config({ sandbox: true }), "/fake/sandbox-exec"))
      .toEqual(["/fake/sandbox-exec", ["-p", '(version 1)\n(deny default)\n(allow process-exec (literal "/opt/x/bin/prog"))\n(allow sysctl-read)\n(deny network*)\n', "/opt/x/bin/prog", "-a"]]);
    expect(commandLine("/bin/prog", ["-a"], policy, f.config({ sandbox: false }))).toEqual(["/bin/prog", ["-a"]]);
  });

  it.skipIf(!existsSync(FFMPEG))("lets the real ffmpeg exec only its real path, and read only its package and the packages it loads", () => {
    const policy = stepSandbox(FFMPEG, "/private/tmp/job");
    const real = realpathSync(FFMPEG);
    expect(policy.exec).toEqual([real]);
    if (/\/Cellar\//.test(real)) {
      expect(policy.read[0]).toBe(real.slice(0, real.indexOf("/bin/")));
      expect(policy.read.at(-1)).toBe("/private/tmp/job");
      expect(policy.read).not.toContain("/opt/homebrew/Cellar");
      expect(policy.read).not.toContain("/opt/homebrew/opt");
    }
  });

  it("a Homebrew program reads only its package, the packages of the libraries it loads and the job folder", () => {
    const P = "/opt/fictional-brew";
    const PROGRAM = `${P}/Cellar/ffmpeg/7.1_4/bin/ffmpeg`;
    const REAL: Record<string, string> = {
      [`${P}/bin/ffmpeg`]: PROGRAM,
      [`${P}/opt/opus/lib/libopus.0.dylib`]: `${P}/Cellar/opus/1.5.2/lib/libopus.0.dylib`,
    };
    const realpath = (path: string): string => REAL[path] ?? path;
    const otool = (file: string) => file === PROGRAM
      ? `${file}:\n\t${P}/opt/opus/lib/libopus.0.dylib (compatibility version 1.0.0, current version 1.0.0)\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1.0.0)\n`
      : `${file}:\n`;
    const policy = stepSandbox(`${P}/bin/ffmpeg`, "/private/tmp/job", [], { otool, realpath, home: "/Users/fictional" });
    expect(policy).toEqual({ exec: [PROGRAM], read: [`${P}/Cellar/ffmpeg/7.1_4`, `${P}/Cellar/opus/1.5.2`, "/private/tmp/job"],
      readLiteral: ["/", `${P}/opt/opus`], write: ["/private/tmp/job"] });
    // Another program reads only the folder of its binary; otool does not run.
    const never = () => { throw new Error("otool must not run"); };
    expect(stepSandbox("/Users/fictional/tools/bin/whisper-cli", "/private/tmp/job", ["/m.bin"], { otool: never, realpath: (p) => p, home: "/Users/fictional" }))
      .toEqual({ exec: ["/Users/fictional/tools/bin/whisper-cli"], read: ["/Users/fictional/tools/bin", "/private/tmp/job"], readLiteral: ["/", "/m.bin"], write: ["/private/tmp/job"] });
    // Never the home folder, a top-level folder or a shared root.
    for (const program of ["/Users/fictional/whisper-cli", "/bin/whisper-cli", "/usr/local/whisper-cli"]) {
      expect(() => stepSandbox(program, "/private/tmp/job", [], { otool: never, realpath: (p) => p, home: "/Users/fictional" }), program).toThrow(/No safe read folder/);
    }
  });

  it("when otool fails, transcribe fails closed and no program starts", async () => {
    const f = fakes();
    // A fictional Cellar layout, so homebrewReadSet runs otool on the fake ffmpeg.
    const bin = join(f.dir, "brew", "Cellar", "ffmpeg", "7.1_4", "bin");
    mkdirSync(bin, { recursive: true });
    const ffmpeg = join(bin, "ffmpeg");
    writeFileSync(ffmpeg, readFileSync(f.ffmpeg), { mode: 0o755 });
    const spy = spawnSpy();
    const otool = () => { throw new Error("ENOENT /usr/bin/otool"); };
    // sandboxExec must exist for the check before the queue; the fake ffmpeg stands in for it, and it never runs.
    expect(await transcribe(OGG, opus, f.config({ ffmpeg, sandbox: true }), 1000, { tmpRoot: f.tmp, spawn: spy.impl, sandboxExec: f.ffmpeg, otool }))
      .toEqual({ status: "failed", chars: 0, truncated: false });
    expect(spy.calls).toEqual([]);
    expect(f.read("ffmpeg.args")).toBe("");
    expect(f.calls()).toBe(0);
    expect(f.leftovers()).toEqual([]);
  });

  it("fails closed when the sandbox is on and sandbox-exec is missing: no program starts", async () => {
    const f = fakes();
    const spy = spawnSpy();
    expect(await transcribe(OGG, opus, f.config({ sandbox: true }), 1000, { tmpRoot: f.tmp, spawn: spy.impl, sandboxExec: join(f.dir, "no-sandbox-exec") }))
      .toEqual({ status: "failed", chars: 0, truncated: false });
    expect(spy.calls).toEqual([]);
    expect(f.calls()).toBe(0);
    expect(f.read("ffmpeg.args")).toBe("");
    expect(f.leftovers()).toEqual([]);
  });

  it("cuts the transcript at max_chars", async () => {
    const f = fakes();
    expect(await transcribe(OGG, opus, f.config(), 10, { tmpRoot: f.tmp })).toEqual({ status: "ok", chars: 10, truncated: true, text: "Hello, thi" });
    const flood = f.script("whisper-flood", `i=0; while [ $i -lt 2000 ]; do echo " fictional words fictional words"; i=$((i+1)); done`);
    const got = await transcribe(OGG, opus, f.config({ whisperCli: flood }), 1000, { tmpRoot: f.tmp });
    expect(got).toMatchObject({ status: "ok", chars: 1000, truncated: true });
    expect(f.leftovers()).toEqual([]);
  });

  it("runs at most one transcription at a time", async () => {
    const f = fakes();
    const c = f.config({ whisperCli: f.slow });
    const results = await Promise.all([1, 2, 3].map(() => transcribe(OGG, opus, c, 1000, { tmpRoot: f.tmp })));
    expect(results.map((r) => r.text)).toEqual(["slow", "slow", "slow"]);
    expect(f.read("order").trim().split("\n")).toEqual(["start", "end", "start", "end", "start", "end"]);
  });

  it("max_queue: with one job running and max_queue jobs waiting, the next job gets busy and starts nothing", async () => {
    const f = fakes();
    const running = new AbortController();
    const spy = spawnSpy();
    const first = transcribe(OGG, opus, f.config({ whisperCli: f.hang, maxQueue: 1 }), 1000, { tmpRoot: f.tmp, spawn: spy.impl, signal: running.signal });
    await waitFor(() => f.read("hang.pid") !== "");
    const second = transcribe(OGG, opus, f.config({ maxQueue: 1 }), 1000, { tmpRoot: f.tmp, spawn: spy.impl });
    expect(transcribeQueue()).toEqual({ running: true, waiting: 1 });
    const spawned = spy.calls.length;
    expect(await transcribe(OGG, opus, f.config({ maxQueue: 1 }), 1000, { tmpRoot: f.tmp, spawn: spy.impl })).toEqual({ status: "busy", chars: 0, truncated: false });
    // max_queue 0: no job waits.
    expect(await transcribe(OGG, opus, f.config({ maxQueue: 0 }), 1000, { tmpRoot: f.tmp, spawn: spy.impl })).toMatchObject({ status: "busy" });
    expect(spy.calls.length).toBe(spawned);
    running.abort();
    expect(await first).toMatchObject({ status: "failed" });
    expect(await second).toMatchObject({ status: "ok" });
    expect(transcribeQueue()).toEqual({ running: false, waiting: 0 });
    expect(f.leftovers()).toEqual([]);
  });

  it("an aborted waiting job leaves the queue and gives failed", async () => {
    const f = fakes();
    const running = new AbortController();
    const first = transcribe(OGG, opus, f.config({ whisperCli: f.hang, maxQueue: 1 }), 1000, { tmpRoot: f.tmp, signal: running.signal });
    await waitFor(() => f.read("hang.pid") !== "");
    const waiter = new AbortController();
    const spy = spawnSpy();
    const queued = transcribe(OGG, opus, f.config({ maxQueue: 1 }), 1000, { tmpRoot: f.tmp, spawn: spy.impl, signal: waiter.signal });
    expect(transcribeQueue().waiting).toBe(1);
    waiter.abort();
    expect(await queued).toEqual({ status: "failed", chars: 0, truncated: false });
    expect(transcribeQueue().waiting).toBe(0);
    // The place is free again: the next job waits instead of getting busy.
    const next = transcribe(OGG, opus, f.config({ maxQueue: 1 }), 1000, { tmpRoot: f.tmp, spawn: spy.impl });
    expect(transcribeQueue().waiting).toBe(1);
    running.abort();
    expect(await first).toMatchObject({ status: "failed" });
    expect(await next).toMatchObject({ status: "ok" });
    expect(spy.calls.map((c) => c.command)).toEqual([f.ffmpeg, f.whisper]);
  });

  it("the deadline starts at enqueue: a job whose timeout passes in the queue gives timeout and starts nothing", async () => {
    const f = fakes();
    const running = new AbortController();
    const first = transcribe(OGG, opus, f.config({ whisperCli: f.hang }), 1000, { tmpRoot: f.tmp, signal: running.signal });
    await waitFor(() => f.read("hang.pid") !== "");
    const spy = spawnSpy();
    const started = Date.now();
    expect(await transcribe(OGG, opus, f.config({ timeoutMs: 300 }), 1000, { tmpRoot: f.tmp, spawn: spy.impl })).toEqual({ status: "timeout", chars: 0, truncated: false });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(spy.calls).toEqual([]);
    expect(transcribeQueue()).toEqual({ running: true, waiting: 0 });
    running.abort();
    expect(await first).toMatchObject({ status: "failed" });
    expect(f.leftovers()).toEqual([]);
  });
});

const FFMPEG = "/opt/homebrew/bin/ffmpeg";
const REAL_RUN = existsSync(SANDBOX_EXEC) && existsSync(FFMPEG);
/** /bin/sh on macOS reads /private/var/select/sh and runs bash. Only the shell-script fakes need these rules. */
const SHELL: Partial<SandboxPolicy> = { exec: ["/bin/sh", "/bin/bash"], readLiteral: ["/bin/sh", "/bin/bash", "/private/var/select/sh"] };

/** Runs a command without blocking the event loop, so a test server in this process can answer. */
function exitCode(command: string, args: string[], cwd?: string): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env: { PATH: "/usr/bin:/bin" }, stdio: "ignore" });
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code));
  });
}

async function countingServer() {
  let hits = 0;
  const server = createServer((_req, res) => { hits++; res.statusCode = 404; res.end(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as { port: number }).port, hits: () => hits, close: () => new Promise((resolve) => server.close(resolve)) };
}

describe.skipIf(!REAL_RUN)("the real ffmpeg under the deny-default sandbox", () => {
  const on = { ...TRANSCRIBE_DEFAULTS, sandbox: true };
  let tone: Buffer;
  beforeAll(() => {
    // A fictional one-second tone, made here. No real audio.
    const dir = mkdtempSync(join(scratch, "tone-"));
    const made = spawnSync(FFMPEG, ["-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "libopus", join(dir, "tone.ogg")]);
    expect(made.status).toBe(0);
    tone = readFileSync(join(dir, "tone.ogg"));
  });
  const job = () => mkdtempSync(join(scratch, "job-"));

  it("converts a fictional opus file to wav in the job folder", () => {
    const dir = job();
    writeFileSync(join(dir, "in.ogg"), tone);
    const [command, args] = commandLine(realpathSync(FFMPEG), ffmpegArgs(join(dir, "in.ogg"), join(dir, "out.wav"), "ogg", on), stepSandbox(FFMPEG, dir), on);
    expect(command).toBe(SANDBOX_EXEC);
    expect(args[1]).toContain("(deny default)");
    expect(spawnSync(command, args, { cwd: dir, env: { PATH: "/usr/bin:/bin", HOME: dir } }).status).toBe(0);
    const wav = readFileSync(join(dir, "out.wav"));
    expect(wav.subarray(0, 4).toString("latin1")).toBe("RIFF");
    expect(wav.subarray(8, 12).toString("latin1")).toBe("WAVE");
    // One second of 16 kHz mono 16-bit PCM is 32000 bytes.
    expect(wav.length).toBeGreaterThan(30_000);
  });

  it("under the same profile, ffmpeg cannot write outside the job folder or open a TCP connection", async () => {
    const dir = job();
    const policy = stepSandbox(FFMPEG, dir);
    const server = await countingServer();
    try {
      const outside = join(scratch, `outside-${counter}.wav`);
      const write = ["-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", "sine=duration=0.1", outside];
      const real = realpathSync(FFMPEG);
      expect(await exitCode(...commandLine(real, write, policy, on), dir)).not.toBe(0);
      expect(existsSync(outside)).toBe(false);
      const fetch = ["-nostdin", "-loglevel", "error", "-i", `http://127.0.0.1:${server.port}/fictional.ogg`, join(dir, "net.wav")];
      expect(await exitCode(...commandLine(real, fetch, policy, on), dir)).not.toBe(0);
      expect(server.hits()).toBe(0);
      // Controls: without the sandbox, the same commands write the file and reach the server, so the checks above are real.
      expect(await exitCode(FFMPEG, write, dir)).toBe(0);
      expect(existsSync(outside)).toBe(true);
      await exitCode(FFMPEG, fetch, dir);
      expect(server.hits()).toBeGreaterThan(0);
    } finally { await server.close(); }
  });

  it("an HLS playlist or an ffconcat list named .ogg fails with the forced demuxer and the file protocol only", async () => {
    const dir = job();
    const server = await countingServer();
    try {
      writeFileSync(join(dir, "sibling.ogg"), tone);
      const list = Buffer.from("ffconcat version 1.0\nfile sibling.ogg\n");
      const playlist = Buffer.from(`#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nhttp://127.0.0.1:${server.port}/fictional.ts\n#EXT-X-ENDLIST\n`);
      writeFileSync(join(dir, "list.ogg"), list);
      writeFileSync(join(dir, "playlist.ogg"), playlist);
      // Control: when ffmpeg guesses the format, the list makes it read another file.
      expect(await exitCode(FFMPEG, ["-nostdin", "-loglevel", "error", "-i", join(dir, "list.ogg"), join(dir, "guess.wav")], dir)).toBe(0);
      for (const name of ["list", "playlist"]) {
        expect(await exitCode(FFMPEG, ffmpegArgs(join(dir, `${name}.ogg`), join(dir, `${name}.wav`), "ogg", on), dir)).not.toBe(0);
        expect(existsSync(join(dir, `${name}.wav`))).toBe(false);
      }
      // Through the pipeline, with the sandbox off, so only the arguments stop it.
      const f = fakes();
      for (const bytes of [list, playlist]) {
        expect(await transcribe(OGG, bytes, f.config({ ffmpeg: FFMPEG }), 1000, { tmpRoot: f.tmp })).toEqual({ status: "failed", chars: 0, truncated: false });
      }
      expect(f.calls()).toBe(0);
      expect(server.hits()).toBe(0);
      expect(f.leftovers()).toEqual([]);
    } finally { await server.close(); }
  });

  it("the transcript path runs the real ffmpeg and a fake whisper-cli, each under its own profile", async () => {
    const f = fakes();
    const outside = join(f.log, "escape");
    // The fake reads the wav that the sandboxed ffmpeg wrote, and tries to write outside the job folder.
    const fake = f.script("whisper-sandboxed", `echo escape > "${outside}"\nif [ -s out.wav ]; then echo " sandboxed words"; else exit 3; fi`);
    const spy = spawnSpy();
    expect(await transcribe(OGG, tone, f.config({ ffmpeg: FFMPEG, whisperCli: fake, sandbox: true }), 1000, { tmpRoot: f.tmp, spawn: spy.impl, sandboxExtra: SHELL }))
      .toEqual({ status: "ok", chars: "sandboxed words".length, truncated: false, text: "sandboxed words" });
    expect(spy.calls.map((c) => [c.command, c.args[0], c.args[2]])).toEqual([[SANDBOX_EXEC, "-p", realpathSync(FFMPEG)], [SANDBOX_EXEC, "-p", fake]]);
    for (const c of spy.calls) {
      expect(c.args[1]).toMatch(/^\(version 1\)\n\(deny default\)\n/);
      expect(c.args[1]).toContain("(deny network*)");
    }
    // Only the whisper step may read the model.
    expect(spy.calls[0]!.args[1]).not.toContain(f.model);
    expect(spy.calls[1]!.args[1]).toContain(`(literal "${f.model}")`);
    expect(existsSync(outside)).toBe(false);
    expect(f.leftovers()).toEqual([]);
  });
});

function spawnSpy() {
  const calls: Array<{ command: string; args: string[]; options: SpawnOptions }> = [];
  return { calls, impl: (command: string, args: string[], options: SpawnOptions): ChildProcess => { calls.push({ command, args, options }); return spawn(command, args, options); } };
}

/** The WhatsApp flow with a voice note. */
const BIG_VOICE: FixtureMessage = { chat: "marta", id: "VN9", minutesAgo: 5, text: null, type: 3,
  media: { path: "Media/447700900001@s.whatsapp.net/v/9/long-voice.m4a", size: 2048, bytes: Buffer.alloc(2048, "fictional ") } };
const purpose = "Plan a fictional boat trip";
const files = (r: MessageResponse) => r.chats.flatMap((c) => c.messages.flatMap((m) => m.attachments ?? []));
const handle = (r: MessageResponse, name: string) => files(r).find((a) => a.name === name)!.id!;

const closers: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });

async function setup(f: ReturnType<typeof fakes> | null, extra = "", whisper = f?.whisper) {
  const fixture = buildWhatsAppFixture();
  for (const m of [...VOICE_MESSAGES, BIG_VOICE]) fixture.addMessage(m);
  const { source } = await startTestReader(fixture.path);
  const transcribeYaml = f ? `transcribe: { whisper_cli: "${whisper}", ffmpeg: "${f.ffmpeg}", model: "${f.model}", sandbox: false }` : "";
  const config = testConfig(`attachments: { ${[transcribeYaml, extra].filter(Boolean).join(", ")} }`);
  let clock: Date | undefined;
  const app = buildApp(config, tempDb(), new StubResolver({}), () => clock ?? new Date(), { messageSource: source, whatsappEnabled: () => true });
  app.agents.add("codex"); app.agents.add("other-agent");
  const ctx = (agent = "codex", approver = new FakeApprover("none")) => ({ agent: app.agents.get(agent)!, approver });
  const allow = () => new FakeApprover("elicitation", (prompt: ApprovalPrompt) =>
    ({ kind: "answered", answers: Object.fromEntries(prompt.items.map((item) => [item.uri, "allow_once"])) }));
  return { app, config, ctx, allow, advance: (minutes: number) => { clock = new Date((clock ?? new Date()).getTime() + minutes * 60_000); } };
}

describe("get_attachment with format text on a voice note", () => {
  it("lists the voice note, and returns the transcript after the message approval with no second prompt", async () => {
    const f = fakes();
    const s = await setup(f);
    const approver = s.allow();
    const r = await s.app.messages.read(s.ctx("codex", approver), { chat: CHATS.marta, purpose });
    expect(approver.prompts).toHaveLength(1);
    expect(files(r).filter((a) => a.type.startsWith("audio/")).map(({ name, type, size }) => ({ name, type, size }))).toEqual([
      { name: "long-voice.m4a", type: "audio/mp4", size: 2048 }, { name: "voice-1.opus", type: OGG, size: opus.length },
    ]);
    const got = await s.app.attachments.get(s.ctx(), handle(r, "voice-1.opus"), { format: "text" });
    expect(got).toMatchObject({ status: "ok", attachment: { name: "voice-1.opus", type: OGG, size: opus.length },
      text: { status: "ok", truncated: false, text: TRANSCRIPT.join("\n") } });
    expect(approver.prompts).toHaveLength(1);
    expect(f.calls()).toBe(1);
    // Without format, the bytes come back as before, and nothing is transcribed.
    const bytes = await s.app.attachments.get(s.ctx(), handle(r, "voice-1.opus"));
    expect(bytes.status === "ok" && bytes.data.equals(opus) && bytes.text === undefined).toBe(true);
    expect(f.calls()).toBe(1);
  });

  it("gives unavailable when transcription is not configured", async () => {
    const s = await setup(null);
    const r = await s.app.messages.read(s.ctx("codex", s.allow()), { chat: CHATS.marta, purpose });
    expect(await s.app.attachments.get(s.ctx(), handle(r, "voice-1.opus"), { format: "text" }))
      .toMatchObject({ status: "ok", text: { status: "unavailable", chars: 0, truncated: false } });
    expect(s.app.audit.tail(1)[0]!.entry.args).toMatchObject({ format: "text", text_status: "unavailable", text_kind: "transcript" });
  });

  it("a file over the size cap gives too_large and starts no transcriber", async () => {
    const f = fakes();
    const s = await setup(f, "max_bytes: 1024");
    const r = await s.app.messages.read(s.ctx("codex", s.allow()), { chat: CHATS.marta, purpose });
    expect(await s.app.attachments.get(s.ctx(), handle(r, "long-voice.m4a"), { format: "text" })).toEqual({ status: "too_large", size: 2048 });
    expect(f.calls()).toBe(0);
  });

  it("another agent, a deny rule and an expired id get not_available and start no transcriber", async () => {
    const f = fakes();
    const s = await setup(f);
    const r = await s.app.messages.read(s.ctx("codex", s.allow()), { chat: CHATS.marta, purpose });
    const id = handle(r, "voice-1.opus");
    expect(await s.app.attachments.get(s.ctx("other-agent"), id, { format: "text" })).toEqual({ status: "not_available" });
    s.app.rules.setOwnerRule("codex", CHATS.marta, "deny");
    expect(await s.app.attachments.get(s.ctx(), id, { format: "text" })).toEqual({ status: "not_available" });
    s.app.rules.setOwnerRule("codex", CHATS.marta, "ask");
    s.advance(61);
    expect(await s.app.attachments.get(s.ctx(), id, { format: "text" })).toEqual({ status: "not_available" });
    expect(f.calls()).toBe(0);
  });

  it("a deny rule set during the transcription blocks the transcript", async () => {
    const f = fakes();
    const late = f.script("whisper-late", `echo call >> "${f.log}/whisper.calls"\n/bin/sleep 0.3\necho " too late"`);
    const s = await setup(f, "", late);
    const r = await s.app.messages.read(s.ctx("codex", s.allow()), { chat: CHATS.marta, purpose });
    const pending = s.app.attachments.get(s.ctx(), handle(r, "voice-1.opus"), { format: "text" });
    await waitFor(() => f.calls() === 1);
    s.app.rules.setOwnerRule("codex", CHATS.marta, "deny");
    expect(await pending).toEqual({ status: "not_available" });
    expect(s.app.audit.tail(1)[0]!.entry).toMatchObject({ status: "not_available", note: "denied" });
  });

  it("one audit entry with text_kind transcript, and no name, transcript or URI", async () => {
    const f = fakes();
    const s = await setup(f);
    const r = await s.app.messages.read(s.ctx("codex", s.allow()), { chat: CHATS.marta, purpose });
    const before = s.app.audit.tail(100).length;
    await s.app.attachments.get(s.ctx(), handle(r, "voice-1.opus"), { format: "text" });
    const rows = s.app.audit.tail(100);
    expect(rows.length - before).toBe(1);
    const entry = rows[rows.length - 1]!.entry;
    expect(entry).toMatchObject({ tool: "get_attachment", status: "ok", note: "returned", source: "whatsapp" });
    expect(entry.args).toEqual({ type: OGG, size: opus.length, format: "text", text_status: "ok", text_chars: TRANSCRIPT.join("\n").length, text_kind: "transcript" });
    const text = JSON.stringify(entry);
    for (const word of ["voice-1", "fictional voice note", "boat leaves", "whatsapp://", "VN1"]) expect(text).not.toContain(word);
  });

  it("over MCP, format text gives the transcript and never the bytes", async () => {
    const f = fakes();
    const s = await setup(f);
    const token = s.app.agents.add("claude-code").token;
    const http = await startHttp(s.app, s.config, { port: 0 });
    const client = new Client({ name: "test", version: "1" }, { capabilities: { elicitation: { form: {} } } });
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      const key = Object.keys((req.params as { requestedSchema: { properties: Record<string, unknown> } }).requestedSchema.properties)[0]!;
      return { action: "accept", content: { [key]: "allow_once" } } as never;
    });
    closers.push(() => http.close(), () => client.close().catch(() => {}));
    await client.connect(new StreamableHTTPClientTransport(new URL(http.urls[0]!), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const read = await client.callTool({ name: "get_messages", arguments: { source: "whatsapp", chat: CHATS.marta, purpose } });
    const id = handle(read.structuredContent as unknown as MessageResponse, "voice-1.opus");
    const got = await client.callTool({ name: "get_attachment", arguments: { id, format: "text" } });
    const meta = { status: "ok", untrusted: true, attachment: { name: "voice-1.opus", type: OGG, size: opus.length }, size: opus.length,
      max_bytes: 10 * 1024 * 1024, text: { status: "ok", chars: TRANSCRIPT.join("\n").length, truncated: false } };
    expect(got.structuredContent).toEqual(meta);
    expect(got.content).toEqual([{ type: "text", text: JSON.stringify(meta) }, { type: "text", text: TRANSCRIPT.join("\n") }]);
    expect(JSON.stringify(got)).not.toContain(opus.toString("base64"));
    const tools = await client.listTools();
    const description = tools.tools.find((t) => t.name === "get_attachment")!.description!;
    expect(description).toContain("transcript");
    expect(description).toContain("unavailable when transcription is not installed");
  });
});

describe("start-up cleanup of old job folders", () => {
  it("removes old job folders of this user, and keeps new ones, other names, files and links", () => {
    const root = mkdtempSync(join(scratch, "root-"));
    const old = (Date.now() - 10 * 60_000) / 1000;
    const make = (name: string, age: "old" | "new", kind: "dir" | "file" = "dir") => {
      const path = join(root, name);
      if (kind === "dir") { mkdirSync(path); writeFileSync(join(path, "in.ogg"), "fictional audio"); } else writeFileSync(path, "fictional");
      if (age === "old") utimesSync(path, old, old);
      return path;
    };
    const stale = make("warden-voice-Ab12Cd", "old");
    const fresh = make("warden-voice-Ef34Gh", "new");
    const test = make("warden-voice-test-Ij56Kl", "old");
    const file = make("warden-voice-Mn78Op", "old", "file");
    const target = make("target", "old");
    symlinkSync(target, join(root, "warden-voice-Qr90St"));
    expect(removeStaleJobs(root, 120_000)).toBe(1);
    expect(existsSync(stale)).toBe(false);
    for (const kept of [fresh, test, file, target]) expect(existsSync(kept)).toBe(true);
    expect(lstatSync(join(root, "warden-voice-Qr90St")).isSymbolicLink()).toBe(true);
    expect(removeStaleJobs(join(root, "missing"), 120_000)).toBe(0);
  });

  it("buildApp removes job folders older than the transcribe timeout", () => {
    const root = mkdtempSync(join(scratch, "root-"));
    const stale = join(root, "warden-voice-Uv12Wx");
    const fresh = join(root, "warden-voice-Yz34Ab");
    mkdirSync(stale); mkdirSync(fresh);
    const t = (Date.now() - 3000) / 1000;
    utimesSync(stale, t, t);
    utimesSync(fresh, Date.now() / 1000, Date.now() / 1000);
    buildApp(testConfig("attachments: { transcribe: { timeout_ms: 1000 } }"), tempDb(), new StubResolver({}), undefined, { transcribeTmpRoot: root });
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });
});

describe("caption search and a deny rule", () => {
  const term = "lighthouse";
  const now = new Date("2026-10-13T12:00:00Z");
  async function captionApp() {
    const fixture = buildWhatsAppFixture({ now });
    for (const m of MEDIA_MESSAGES) fixture.addMessage(m);
    fixture.addMessage({ chat: "marta", id: "CAP1", minutesAgo: 2, text: null, type: 1,
      media: { path: "Media/447700900001@s.whatsapp.net/c/9/cap-1.jpg", title: "Fictional lighthouse at dusk", size: MEDIA_BYTES.jpg.length, bytes: MEDIA_BYTES.jpg } });
    const reader = await startTestReader(fixture.path);
    closers.push(() => reader.close());
    const app = makeApp({}, () => now, { messageSource: reader.source });
    const agent = app.agents.add("caption-agent", { approvalMode: "native" }).agent;
    const ctx = { agent, approver: new FakeApprover("none") };
    const search = vi.spyOn(reader.source, "search");
    const count = vi.spyOn(reader.source, "countMatches");
    return { app, agent, ctx, search, count };
  }
  const chatsOf = (reply: { chats?: Array<{ messages: Array<{ text: string }> }> | null }) => JSON.stringify(reply.chats ?? []);

  it("finds a caption through Warden, and never in a chat with a deny rule", async () => {
    const open = await captionApp();
    open.app.rules.setOwnerRule(open.agent.id, "whatsapp:*", "allow", "search");
    expect(chatsOf(await open.app.messages.search(open.ctx, { query: term, purpose }))).toContain("Fictional lighthouse at dusk");

    const denied = await captionApp();
    denied.app.rules.setOwnerRule(denied.agent.id, "whatsapp:*", "allow", "search");
    denied.app.rules.setOwnerRule(denied.agent.id, CHATS.marta, "deny");
    const reply = await denied.app.messages.search(denied.ctx, { query: term, purpose });
    expect(reply.pending).toBeNull();
    expect(chatsOf(reply)).not.toContain("lighthouse");
    expect(reply.chats).toEqual([]);
    // The reader never gets the denied chat in a scope, for a search or a count.
    for (const spy of [denied.search, denied.count]) {
      for (const [filter] of spy.mock.calls) {
        expect(Array.isArray(filter.chats)).toBe(true);
        expect(filter.chats).not.toContain(CHATS.marta);
      }
    }
  });

  it("an approval for a query that matches only a denied caption looks the same as one with no match", async () => {
    const replies: unknown[] = [];
    for (const query of [term, "fictionalnomatchterm"]) {
      const s = await captionApp();
      s.app.rules.setOwnerRule(s.agent.id, CHATS.marta, "deny");
      const reply = await s.app.messages.search(s.ctx, { query, purpose });
      expect(reply.pending).not.toBeNull();
      const approved = await s.app.warden.approveRequest(s.ctx, reply.pending!.request_id, "allow_once");
      expect(chatsOf(approved)).not.toContain("lighthouse");
      for (const spy of [s.search, s.count]) for (const [filter] of spy.mock.calls) expect(filter.chats).not.toContain(CHATS.marta);
      replies.push(JSON.parse(JSON.stringify({ reply, approved }).replace(/req_[A-Za-z0-9_-]+/g, "request-id").replaceAll(query, "QUERY")));
    }
    expect(replies[0]).toEqual(replies[1]);
  });
});

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  if (!check()) throw new Error("Timed out.");
}
