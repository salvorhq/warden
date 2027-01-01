/** warden bridge: connects this Mac to Hosted Warden, so its agents can read WhatsApp and Beeper through the owner's rules. */
import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { platform } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { BRIDGE_DISCONNECT_PATH, BridgeError, type BridgeErrorCode } from "../bridge/protocol.js";
import { parseBridgeToken, validDeviceLabel } from "../bridge/validate.js";
import { localBeeper } from "../bridge/local/beeper.js";
import { BridgeClient, type Connect, type LinkState } from "../bridge/local/client.js";
import { runDaemon, WAKE_SIGNAL } from "../bridge/local/daemon.js";
import {
  BridgeBusyError, BridgeFileError, bridgeFiles, bridgeLabels, bridgeOrigin, BridgeSetupError, deviceExists, hasTokenCopies, isLasting, loadDevice, loadServiceRecord, newPairId, PAIRED_ALREADY, PRODUCTION_ORIGIN, readRevocation, recordRevoked, removeDevice, removeServiceRecords, restoreServiceRecord, runningDaemon, daemonOwner, saveDevice, saveReplaced, saveServiceRecord, takeCommandLock, takePairLock,
  type BridgeDevice, type BridgeFiles, type BridgePair,
} from "../bridge/local/device.js";
import { Dispatcher } from "../bridge/local/dispatch.js";
import { isPaused, localAccess, readPause, setDisconnecting, setPaused } from "../bridge/local/policy.js";
import { daemonPause, liveStatus, publicStatus, readStatus, type BridgeState } from "../bridge/local/status.js";
import { localWhatsApp, type WhatsAppLocal } from "../bridge/local/whatsapp.js";
import { loadConfig, transcribeConfig, wardenHome } from "../config.js";
import { stableNodePath } from "../node-path.js";
import { textLimits } from "../ports/attachment-text.js";
import { localPaths } from "../ports/paths.js";
import { paths } from "../setup/paths.js";
import {
  captureBridge, disarmBridge, finishRetirement, inspectBridge, installBridgeService, launchctlPrint, launchdJob, removeCapturedBridge, retireBridgeService, SERVICE_GENERATION, stopCapturedBridge, takeFolderLock, type BridgeService, type LaunchdHost,
} from "../setup/bridge-service.js";
import { launchdPlistPath, type ServiceSpec } from "../setup/services.js";
import { holdLock, releaseAfter } from "../process-lock.js";
import { WARDEN_VERSION } from "../version.js";
import { askSecret, beeperStatus, bridgeBeeper } from "./bridge-beeper.js";
import { CancelledError } from "./prompts.js";
import { sleep, UNKNOWN, type Command, type IO } from "./shared.js";

export const BRIDGE_ACTIONS: readonly string[] = Object.freeze(["pair", "start", "status", "disconnect", "pause", "resume", "beeper"]);

/** Tests replace these. The product has no option for any of them. */
export interface BridgeCommandDeps {
  platform?: () => string;
  connect?: Connect;
  whatsapp?: () => WhatsAppLocal;
  stop?: AbortSignal;
  signals?: Pick<NodeJS.EventEmitter, "on" | "off">;
  launchd?: LaunchdHost;
}

const DEFAULT_LABEL = "Mac Studio";
const STOP_WAIT_MS = 10_000;
/** How often a pair looks for its new daemon: 15 seconds in all. */
const READY_CHECKS = 60;
/** The service starts it to unload itself after a revocation. It is not a command for the owner, so no help shows it. */
const FINISH_RETIREMENT = "finish-retirement";

/** Plain words for the fixed error codes. No other error text reaches the terminal. */
const PROBLEMS: Partial<Record<BridgeErrorCode, string>> = Object.freeze({
  UNSUPPORTED_VERSION: "Hosted Warden needs a newer bridge. Run warden update.",
  BRIDGE_OFFLINE: "The bridge cannot connect to Hosted Warden.",
  BRIDGE_REVOKED: "Hosted Warden does not accept this token.",
  BRIDGE_REPLACED: "Another bridge process uses this device now.",
  BRIDGE_PAUSED: "The bridge is paused. Run warden bridge resume.",
  SOURCE_UNAVAILABLE: "This Mac has nothing to serve. Hosted Warden does not support Beeper yet, or no Beeper account is on (warden bridge beeper accounts).",
  PROTOCOL_ERROR: "Hosted Warden sent an answer that the bridge does not accept.",
  PAYLOAD_TOO_LARGE: "A message was too large.",
  BRIDGE_BUSY: "Hosted Warden sent too many requests. The bridge connects again in a few minutes.",
});
const problem = (code: BridgeErrorCode): string => PROBLEMS[code] ?? `The bridge stopped (${code}).`;

const STATES: Record<BridgeState, string> = Object.freeze({
  unpaired: "not paired", unknown: "unknown", connecting: "connecting", online: "online", offline: "offline", paused: "paused", revoked: "revoked", replaced: "replaced",
});

/** AM/PM in the time zone of this Mac, with plain spaces. */
const localTime = (at: Date, withDate = true): string =>
  at.toLocaleString("en-US", { ...(withDate ? { dateStyle: "medium" } : {}), timeStyle: "short" }).replace(/[\u00a0\u202f]/g, " ");

function reader(): WhatsAppLocal {
  const config = loadConfig();
  const socket = paths.whatsappSocket(config);
  // The same sign of a setup as in src/app.ts: the reader program. A socket in the config can belong to a reader in another folder.
  return { ...localWhatsApp(socket, { textLimits: textLimits(config.attachments.text), transcribe: transcribeConfig(config) }), setUp: () => existsSync(localPaths().readerBinary) || existsSync(socket) };
}

export function bridgeCommand(deps: BridgeCommandDeps = {}): Command {
  const whatsapp = deps.whatsapp ?? reader;
  return async (sub, rest, { io }) => {
    if (sub === FINISH_RETIREMENT && rest.length === 1 && (deps.platform ?? platform)() === "darwin") { await finishRetirement(bridgeLabel(), paths.home(), rest[0]!, deps.launchd); return 0; }
    if (!sub || !BRIDGE_ACTIONS.includes(sub)) return UNKNOWN;
    if (sub === "beeper") return bridgeBeeper(io, bridgeFiles(wardenHome()), rest);
    let values: { url?: string; label?: string; json?: boolean; "local-only"?: boolean };
    // The message of parseArgs repeats the argument, and an argument can hold a token by mistake.
    try {
      values = parseArgs({ args: rest, allowPositionals: false, options: sub === "pair" ? { url: { type: "string" }, label: { type: "string" } }
        : sub === "status" ? { json: { type: "boolean" } } : sub === "disconnect" ? { "local-only": { type: "boolean" } } : {} }).values;
    } catch { return UNKNOWN; }
    const files = bridgeFiles(wardenHome());
    // The staging server needs an explicit setting on this Mac. A server or a token can never select it.
    const staging = process.env["WARDEN_BRIDGE_ENV"] === "staging";
    const disabled = process.env["WARDEN_BRIDGE_DISABLED"] === "1";
    const mac = (deps.platform ?? platform)() === "darwin";
    const onMac = () => { if (!mac) throw new Error("The bridge requires macOS."); };
    switch (sub) {
      case "pair": onMac(); return pair(io, files, { origin: bridgeOrigin(values.url ?? PRODUCTION_ORIGIN, staging), label: values.label ?? DEFAULT_LABEL, disabled, staging }, whatsapp, deps);
      case "start": onMac(); return start(io, files, { disabled, staging }, process.env["WARDEN_BRIDGE_SERVICE"] === "1" ? { generation: process.env[SERVICE_GENERATION] ?? "" } : null, whatsapp, deps);
      case "status": return status(io, files, staging, { disabled, json: values.json === true, mac }, whatsapp);
      case "disconnect": return disconnect(io, files, staging, values["local-only"] === true, mac ? deps.launchd ?? {} : null);
      default: return pause(io, files, sub === "pause", disabled, mac);
    }
  };
}
export const bridge: Command = bridgeCommand();

/* ---------- The background service (macOS) ---------- */

const bridgeLabel = (): string => paths.serviceLabel("bridge");

/** The token is not here: the service reads it from the private device file. */
function bridgeSpec(staging: boolean, generation: string): ServiceSpec {
  return {
    label: bridgeLabel(), args: [stableNodePath(), paths.cli(), "bridge", "start"], home: paths.home(), prefix: process.env["WARDEN_SERVICE_PREFIX"]?.trim() || "",
    cwd: paths.packageRoot(), keepAlive: "on-failure", runAtLoad: true, env: { WARDEN_BRIDGE_SERVICE: "1", [SERVICE_GENERATION]: generation, ...(staging ? { WARDEN_BRIDGE_ENV: "staging" } : {}) },
  };
}

/**
 * Records the service, installs it, and waits until its daemon has the lock and saved a status for this device. The record comes
 * before the first change, so a crash never leaves a service that no command can find. After a failure, also of the record, the
 * earlier service state is back. The caller holds the command lock.
 */
async function installBridge(files: BridgeFiles, device: BridgeDevice, staging: boolean, host: LaunchdHost): Promise<void> {
  const generation = randomBytes(16).toString("hex");
  const spec = bridgeSpec(staging, generation);
  const { label } = spec;
  const programs = [{ node: spec.args[0]!, cli: spec.args[1]! }];
  const earlier = loadServiceRecord(files);
  saveServiceRecord(files, { label, generation, state: "installing", programs: [...programs, ...(earlier?.label === label ? earlier.programs : [])] });
  const failed = (reason: string) => new Error(`launchd loaded ${label}, but ${reason}. See ${join(paths.logs(), `${label}.log`)}.`);
  const install = () => installBridgeService(spec, host, async () => {
    let pid: number | null = null;
    for (let check = 0; check < READY_CHECKS; check++) {
      const job = launchdJob(label, host);
      const ours = job.generation === generation && job.running ? job.pid : null;
      // The process ended, also when launchd started another one already.
      if (pid !== null && job.state !== "unknown" && ours !== pid) throw failed("it does not run");
      pid ??= ours;
      if (ours !== null && ready(files, device, ours)) return saveServiceRecord(files, { label, generation, state: "installed", programs });
      await sleep(host.pollMs ?? 250);
    }
    throw failed(pid === null ? "it does not run" : "it is not ready");
  });
  try { await install(); }
  catch (error) {
    // While a part of the new service can still be there, its record stays too.
    const { job, generation: inFile, owner } = inspectBridge(label, paths.home(), host);
    if (owner !== "unknown" && job.generation !== generation && inFile !== generation) {
      // A record that stays only names a label that Warden checks before each change.
      try { restoreServiceRecord(files, earlier); } catch { /* The error of the installation is the one that counts. */ }
    }
    throw error;
  }
}

const READY: readonly LinkState[] = ["connecting", "online", "offline", "paused"];
function ready(files: BridgeFiles, device: BridgeDevice, pid: number): boolean {
  const live = liveStatus(new Date(), readStatus(files), daemonOwner(files), device.deviceId);
  return live !== null && live.pid === pid && READY.includes(live.state);
}

/** True only when launchd has no bridge job of this Warden folder, and no file can start one at the next login. */
const serviceGone = (host: LaunchdHost): boolean => ["none", "other"].includes(inspectBridge(bridgeLabel(), paths.home(), host).owner);

/** One Warden folder has one bridge service. After a disconnect that did not complete, the recorded one can have another label. */
function refuseSecondService(files: BridgeFiles, host: LaunchdHost): void {
  const label = loadServiceRecord(files)?.label;
  if (!label || label === bridgeLabel() || captureBridge(label, paths.home(), host).owner !== "ours") return;
  throw new Error(`This Warden folder already has the bridge service ${label}. Run warden bridge disconnect first.`);
}

/** False only when the path does not exist. Another error throws. */
const there = (path: string): boolean => statSync(path, { throwIfNoEntry: false }) !== undefined;

const COPY_LEFT = "An earlier pair did not complete, and it left a copy of its token on this Mac. Run warden bridge disconnect first.";

/** Hosted Warden took the device, and ended its use while the pair closed its connection. The caller holds the pair lock. */
async function endedPair(files: BridgeFiles, device: BridgeDevice, code: BridgeErrorCode, deps: BridgeCommandDeps): Promise<Error> {
  const next = "Warden did not install the bridge service. Run warden bridge disconnect, then pair again with a new token.";
  let note = "";
  if (code === "BRIDGE_REVOKED") {
    const result = recordRevoked(files, device.deviceId);
    if (result !== "saved") note = `\n${unsavedRevocation(files, result === "removed")}`;
  } else {
    // A service of an earlier pair can still have its file.
    try { saveReplaced(files, device.deviceId); } catch { note = `\n${UNSAVED_REPLACEMENT}\n${await disarm(files, device, deps)}`.trimEnd(); }
  }
  return new Error(`${problem(code)}${note}\n${next}`);
}

const unsavedRevocation = (files: BridgeFiles, removed: boolean): string => removed ? "Warden could not save the revocation of this device, so it removed the token from this Mac."
  : `Caution: Warden could not save the revocation of this device, and it could not remove the token. A later start can try to connect again.\nMake sure that you can write in ${files.dir} and that the disk is not full. Then run warden bridge disconnect.`;
const UNSAVED_REPLACEMENT = "Caution: Warden could not save that another process uses this device.";

const DISARMED = "Warden removed the file of the bridge service, so the next login does not start it.";

/**
 * Nothing on this Mac says that Hosted Warden revoked this device or that another process uses it, so the next login must not start
 * the service. The token stays. After a replacement, the owner can start the bridge again. Returns what the owner must know. "": this Warden folder has no service file.
 */
async function disarm(files: BridgeFiles, pair: BridgePair, deps: BridgeCommandDeps, stopped = false, revoked = false): Promise<string> {
  const signals = deps.signals ?? process;
  const stopping = new AbortController();
  const stop = () => stopping.abort();
  if (stopped) stop();
  signals.on("SIGTERM", stop);
  let label = bridgeLabel();
  const remove = () => disarmBridge(label, paths.home(), pair, deps.launchd, stopping.signal);
  try {
    let removed = await remove();
    // This terminal can have another WARDEN_SERVICE_PREFIX than the pair.
    const recorded = loadServiceRecord(files)?.label;
    if (recorded && recorded !== label) { label = recorded; removed = await remove() || removed; }
    if (removed && revoked) return DISARMED;
    return removed ? `${DISARMED} This Mac stays paired. To connect without a loaded service, run warden bridge start. To install the service again, run warden bridge disconnect, then pair again with a new token.` : "";
  } catch (error) {
    return `Caution: Warden could not remove the file of the bridge service. The next login can start the service, and it can then connect again. ${(error as Error).message}\nDelete ${launchdPlistPath(label, deps.launchd?.userHome)}, or run warden bridge disconnect.`;
  } finally { signals.off("SIGTERM", stop); }
}

async function pair(io: IO, files: BridgeFiles, target: { origin: string; label: string; disabled: boolean; staging: boolean }, whatsapp: () => WhatsAppLocal, deps: BridgeCommandDeps): Promise<number> {
  if (!validDeviceLabel(target.label)) throw new Error("The label must have 1 to 64 characters and no control characters.");
  if (deviceExists(files)) throw new Error(PAIRED_ALREADY);
  if (hasTokenCopies(files)) throw new Error(COPY_LEFT);
  if (isPaused(files, target.disabled)) throw new Error(problem("BRIDGE_PAUSED"));
  const local = whatsapp();
  // An uninstall can run while the prompt is open.
  const warden = [join(wardenHome(), "config.yaml"), paths.cli()].filter(there);
  const beeper = localBeeper(files);
  // One source is enough: a Mac can serve only Beeper.
  if (!(await local.source.available()) && !beeper.ready()) {
    io.err("The WhatsApp reader is not available. Run these commands, then pair again.\n  warden whatsapp enable\n  warden whatsapp check\nTo use only Beeper, run these commands, then pair again.\n  warden bridge beeper connect\n  warden bridge beeper accounts <id>...");
    return 1;
  }
  let token: string;
  try { token = await askSecret(io, "Device token", "Run warden bridge pair in a terminal."); }
  catch (error) { if (!(error instanceof CancelledError)) throw error; io.err("Stopped. Nothing changed."); return 130; }
  const ids = parseBridgeToken(token);
  if (!ids) throw new Error("This is not a device token. Copy the token from Integrations in Hosted Warden.");
  const device: BridgeDevice = { origin: target.origin, ...ids, label: target.label, token, pairId: newPairId() };
  const access = localAccess(files, target.disabled);
  const client = new BridgeClient({ device, bridgeVersion: WARDEN_VERSION, dispatcher: new Dispatcher({ whatsapp: local, beeper, access }), access, staging: target.staging, connect: deps.connect });
  // From here to the end, no other pair or disconnect command runs. The prompt is before it, so an open prompt blocks nobody.
  return await holdLock(holdCommand(files, deps.launchd ?? {}), async () => {
    if (!warden.every(there)) throw new Error("Warden was removed from this Mac while this command ran. Nothing changed.");
    refuseSecondService(files, deps.launchd ?? {});
    await holdLock(takePairLock(files), async () => {
      // Another pair command can finish while this one waits for the token.
      if (deviceExists(files)) throw new BridgeFileError(PAIRED_ALREADY);
      // A disconnect after this pair would revoke only the new token, and nobody would hear about the earlier one.
      if (hasTokenCopies(files)) throw new BridgeFileError(COPY_LEFT);
      // A daemon keeps its token in memory, also when its device file is gone. A start needs the pair lock, so no new one comes now.
      if (runningDaemon(files) !== null) throw new Error("A bridge process of an earlier pair still runs on this Mac. Run warden bridge disconnect first.");
      // The client saves the credentials before it closes the connection. An error of the save keeps its own text.
      let saved = false;
      try { await client.pair(deps.stop ?? new AbortController().signal, () => { saveDevice(files, device); saved = true; }); }
      catch (error) { throw !(error instanceof BridgeError) ? error : saved ? await endedPair(files, device, error.code, deps) : new Error(problem(error.code)); }
    });
    io.out(`Paired as ${device.label}.`);
    // The pair lock is free here, because the start command of the service takes it. The command lock still keeps a disconnect out.
    if (loadDevice(files, target.staging)?.deviceId !== device.deviceId) {
      io.err("The pair of this Mac changed, so Warden did not install the bridge service. Run warden bridge status.");
      return 1;
    }
    try { await installBridge(files, device, target.staging, deps.launchd ?? {}); }
    catch (error) {
      io.err(`The bridge service did not start. ${(error as Error).message}\nThis Mac is paired. ${serviceGone(deps.launchd ?? {}) ? "You can still run warden bridge start and keep the terminal open."
        : `This Warden folder can still have a bridge service, so do not start another bridge yet. To inspect the service, run ${launchctlPrint(bridgeLabel())}. Its file is ${launchdPlistPath(bridgeLabel(), deps.launchd?.userHome)}.`}`);
      return 1;
    }
    io.out("The bridge service is installed and running in the background. You can close this terminal.\nRun warden bridge status to check it.");
    return 0;
  });
}

/** macOS only. No other pair or disconnect command and no uninstall runs until the release. */
function holdCommand(files: BridgeFiles, launchd: LaunchdHost): { release(): void } {
  const folder = takeFolderLock(wardenHome(), launchd.userHome);
  try {
    const command = takeCommandLock(files);
    return { release: () => { try { command.release(); } catch (error) { throw releaseAfter(folder, error); } folder.release(); } };
  } catch (error) { throw releaseAfter(folder, error); }
}

async function start(io: IO, files: BridgeFiles, env: { disabled: boolean; staging: boolean }, service: { generation: string } | null, whatsapp: () => WhatsAppLocal, deps: BridgeCommandDeps): Promise<number> {
  try { return await startDaemon(io, files, env, service, whatsapp, deps); }
  catch (error) {
    // launchd would start the service every 10 seconds, and each start would meet the same problem.
    if (!service || !(error instanceof BridgeSetupError || isLasting(error))) throw error;
    io.err((error as Error).message);
    io.err("A new start cannot repair this problem, so the bridge service stops. Correct the problem, then run warden service start.");
    return 0;
  }
}

/** The reader, or an error that says whether the owner must repair the configuration. */
function openReader(whatsapp: () => WhatsAppLocal): WhatsAppLocal {
  try { return whatsapp(); }
  catch (error) {
    // Only an error of the system has a number. Without one, the configuration is absent or not valid.
    if ((error as NodeJS.ErrnoException).errno !== undefined) throw error;
    throw new BridgeSetupError((error as Error).message, { cause: error });
  }
}

async function startDaemon(io: IO, files: BridgeFiles, env: { disabled: boolean; staging: boolean }, service: { generation: string } | null, whatsapp: () => WhatsAppLocal, deps: BridgeCommandDeps): Promise<number> {
  // launchd starts the service again after each exit code that is not 0. An end that a new start cannot repair gives 0.
  const over = (reason: string): number => { io.out(`${reason} The bridge service stops.`); return 0; };
  const revoked = async (stopped = false): Promise<number> => {
    io.err(problem("BRIDGE_REVOKED"));
    // The command that stopped this process can wait for its end with the lock of the service. The next start then removes the service.
    if (service && !stopped) await retire(io, service.generation, deps);
    io.err("Run warden bridge disconnect, then pair again.");
    return 0;
  };
  const replaced = () => over("Two processes must not use one device. Stop the other one, then run warden service start.");
  const unpaired = () => new Error("This Mac is not paired. Run warden bridge pair first.");
  // Before the lock, because the lock makes the bridge folder.
  if (!deviceExists(files)) { if (service) return over("This Mac is not paired."); throw unpaired(); }
  let running: ReturnType<typeof runDaemon> | undefined;
  const halt = new AbortController();
  let unreleased: Error | undefined;
  let unrecorded = false;
  let started: BridgePair | undefined;
  // From the read of the device to the daemon lock, no disconnect command runs. After that, a disconnect command stops the daemon first.
  const lock = takePairLock(files);
  try {
    const device = loadDevice(files, env.staging);
    if (!device) { if (service) return over("This Mac is not paired."); throw unpaired(); }
    started = device;
    // An earlier start of the service can leave its plist, and then each login starts it again. It must not connect.
    if (service) {
      const revocation = readRevocation(files, device);
      // Nothing proves a revocation, so the service stays. After an error that can pass, launchd starts it again.
      if (revocation.state === "unreadable") throw revocation.error;
      if (revocation.state === "revoked") return await revoked();
      if (revocation.state === "replaced") { io.err(problem("BRIDGE_REPLACED")); return replaced(); }
    }
    const local = openReader(whatsapp);
    io.out(service ? `Warden bridge service for ${device.label}.` : `Warden bridge for ${device.label}. Press Ctrl+C to stop.`);
    let shown: LinkState | undefined;
    // No await here: runDaemon takes the daemon lock before it gives its promise.
    running = runDaemon({ files, device, bridgeVersion: WARDEN_VERSION, whatsapp: local, beeper: localBeeper(files), ...env, automatic: service !== null, connect: deps.connect, stop: deps.stop ? AbortSignal.any([deps.stop, halt.signal]) : halt.signal, signals: deps.signals,
      onUnsaved: (removed) => {
        // The service removes itself after a revocation. A bridge in a terminal must do it here, or the next login connects with the revoked token.
        if (!service && !removed) unrecorded = true;
        io.err(`${unsavedRevocation(files, removed)}${service && !removed ? ` To check that the service stopped, run ${launchctlPrint(bridgeLabel())}.` : ""}`);
      },
      onReplacedUnsaved: () => { unrecorded = true; io.err(UNSAVED_REPLACEMENT); },
      onUnreleased: (error) => io.err(error.message),
      onState: (state) => { if (state !== shown) io.out(`${localTime(new Date(), service !== null)}  ${STATES[state]}`); shown = state; } });
  } finally {
    // An end or an error from above stays the result, because the process ends now and its lock is then the one of a dead process.
    try { lock.release(); } catch (error) { unreleased = error as Error; halt.abort(); if (!running) io.err(unreleased.message); }
  }
  let end: Awaited<typeof running>;
  try { end = await running; }
  catch (error) { if (unreleased) io.err(unreleased.message); if (service && error instanceof BridgeBusyError) return over(error.message); throw error; }
  // A daemon that kept the pair lock would keep each disconnect out, so it stopped. An end that the server confirmed stays the result.
  if (unreleased) { if (!end.error) throw unreleased; io.err(unreleased.message); }
  if (unrecorded && started) { const note = await disarm(files, started, deps, end.stopped, end.state === "revoked"); if (note) io.err(note); }
  if (!end.error) return 0;
  if (service && end.error === "BRIDGE_REVOKED") return await revoked(end.stopped);
  io.err(problem(end.error));
  if (service && end.error === "BRIDGE_REPLACED") return replaced();
  // A new start meets the same server, so only the owner can repair these. The status keeps the error.
  if (service && (end.error === "UNSUPPORTED_VERSION" || end.error === "PROTOCOL_ERROR")) return over("After you run warden update, run warden service start.");
  if (end.state === "revoked") io.err("Run warden bridge disconnect, then pair again.");
  return 1;
}

/** The server ended the use of this device, so the service removes itself. Exit code 0 follows, so launchd starts nothing again, also when this fails. */
async function retire(io: IO, generation: string, deps: BridgeCommandDeps): Promise<void> {
  // SIGTERM ends the wait for the lock of the service, because the command that holds the lock can be the one that stops this
  // job. After the signal, this process changes nothing more.
  const signals = deps.signals ?? process;
  const stopped = new AbortController();
  const stop = () => stopped.abort();
  signals.on("SIGTERM", stop);
  try {
    const { plist, bootout } = await retireBridgeService(bridgeLabel(), paths.home(), generation, [process.execPath, paths.cli(), "bridge", FINISH_RETIREMENT, generation], deps.launchd, stopped.signal);
    if (plist) io.out("The bridge service is removed.");
    if (bootout === "failed") io.err("Warden could not unload the bridge service. It ends now, and launchd forgets it when you log out.");
  } catch (error) { if (!stopped.signal.aborted || error !== stopped.signal.reason) io.err(`Warden could not remove the bridge service. ${(error as Error).message}`); }
  finally { signals.off("SIGTERM", stop); }
}

/** The variable in this terminal and the variable in the process of the bridge can differ. Only the second one pauses a bridge that runs. */
const TERMINAL_DISABLED = "WARDEN_BRIDGE_DISABLED=1 in this terminal pauses only a bridge that you start here. It does not pause the background service.";
const DAEMON_UNKNOWN = "A bridge process runs, but Warden cannot verify whether its environment pauses it. Wait a minute, then run warden bridge status again. To stop all access now, run warden bridge pause.";
const DAEMON_UNPAIRED = "This Mac has no saved pair, but a bridge process still runs and can have access. Run warden bridge disconnect to stop it.";
const CONTROLS_UNKNOWN = "Warden cannot verify the pause controls of the bridge. Run warden bridge status again. If the state stays unknown, run warden bridge pause to stop all access, or warden bridge resume to permit it.";
const DAEMON_DISABLED = "The bridge process runs with WARDEN_BRIDGE_DISABLED=1, so it stays paused. Remove the variable from its environment, then start the bridge again.";

async function status(io: IO, files: BridgeFiles, staging: boolean, options: { disabled: boolean; json: boolean; mac: boolean }, whatsapp: () => WhatsAppLocal): Promise<number> {
  let reader = false;
  try { reader = await whatsapp().source.available(); } catch { /* No setup on this Mac: the reader is not available. */ }
  const beeper = await beeperStatus(files);
  // A pair can complete during the check of the reader or of Beeper, so the device comes after it, together with the state of the daemon.
  const device = loadDevice(files, staging);
  let unread: string | undefined;
  const [now, daemon, saved] = [new Date(), daemonOwner(files), readStatus(files, () => { if (options.mac) unread = "Warden cannot read the saved status of the bridge. Run warden bridge status again."; })];
  // The daemon can fail to save its last status, but not to record the end of this device.
  const record = options.mac && device ? readRevocation(files, device) : null;
  if (record?.state === "unreadable") unread ??= record.error.message;
  const environment = daemonPause(daemon, liveStatus(now, saved, daemon, device?.deviceId ?? null));
  const pause = readPause(files, options.mac);
  const unverified = pause.check === "unknown";
  // Another system has no background service, so the variable of the terminal counts there.
  if (pause.check === "absent" && (options.mac ? environment === "on" : options.disabled)) pause.check = "confirmed";
  const s = publicStatus(now, { device, saved, daemon, pause, reader, mac: options.mac, end: record?.state === "revoked" || record?.state === "replaced" ? record.state : null });
  // The status that nobody can read can say that Hosted Warden ended the use of this device.
  if (unread && s.state === "offline") s.state = "unknown";
  if (beeper) s.beeper = beeper;
  if (options.json) { io.out(JSON.stringify(s, null, 2)); return 0; }
  const rows: [string, string][] = [["State", STATES[s.state]], ...(s.paired ? [["Device", s.device!], ["Server", s.origin!]] as [string, string][] : []), ["WhatsApp reader", s.reader],
    ...(s.beeper ? [["Beeper", `${s.beeper.state}, ${s.beeper.accounts} ${s.beeper.accounts === 1 ? "account" : "accounts"} chosen, writes ${s.beeper.writes ? "on" : "off"}`]] as [string, string][] : [])];
  if (s.paired) rows.push(["Last connected", s.lastConnectedAt ? localTime(new Date(s.lastConnectedAt)) : unread ? "unknown" : "never"], ["Last error", s.lastError ? problem(s.lastError) : unread ? "unknown" : "none"]);
  io.out(rows.map(([name, value]) => `${`${name}:`.padEnd(17)}${value}`).join("\n"));
  if (options.mac && !s.paired && daemon) { io.out(DAEMON_UNPAIRED); return 0; }
  if (!s.paired) io.out("Run warden bridge pair to connect this Mac.");
  else if (unread) io.out(unread);
  if (unverified) { io.out(CONTROLS_UNKNOWN); return 0; }
  if (!options.mac) return 0;
  if (environment === "on") io.out(DAEMON_DISABLED);
  else if (environment === "unknown") io.out(DAEMON_UNKNOWN);
  else if (options.disabled) io.out(TERMINAL_DISABLED);
  return 0;
}

function signalDaemon(files: BridgeFiles, signal: NodeJS.Signals): void {
  const pid = runningDaemon(files);
  if (pid === null) return;
  try { process.kill(pid, signal); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw new Error("Warden cannot signal the bridge process.", { cause: error }); }
}

function daemonEnvironment(files: BridgeFiles): ReturnType<typeof daemonPause> {
  const daemon = daemonOwner(files);
  let deviceId: string | null = null;
  // Only the ID is necessary, so the server does not matter. Without a valid device, nothing proves the state.
  try { deviceId = loadDevice(files, true)?.deviceId ?? null; } catch { /* unknown */ }
  return daemonPause(daemon, liveStatus(new Date(), readStatus(files), daemon, deviceId));
}

function pause(io: IO, files: BridgeFiles, on: boolean, disabled: boolean, mac: boolean): number {
  // The files decide. The signal only makes the daemon read them sooner. A resume can come before the daemon gets the signal
  // of the pause: the pause generation then still ends the work from before the pause.
  setPaused(files, on, mac);
  signalDaemon(files, WAKE_SIGNAL);
  // The pause of a disconnect ends only when no other command holds the pair lock. This resume then ended only the pause of the owner.
  if (!on && isPaused(files)) io.out("The bridge stays paused, because another warden bridge command did not end. If the bridge is still paired after that command ends, run warden bridge resume again.");
  else if (on) io.out("The bridge is paused. No data leaves this Mac.");
  else if (!mac) io.out(disabled ? "The pause flag is removed. WARDEN_BRIDGE_DISABLED=1 still stops the bridge." : "The bridge can connect again.");
  else {
    const environment = daemonEnvironment(files);
    if (environment === "off") io.out(`The bridge can connect again.${disabled ? `\n${TERMINAL_DISABLED}` : ""}`);
    else io.out(`The pause flag is removed. ${environment === "on" ? DAEMON_DISABLED : DAEMON_UNKNOWN}`);
  }
  return 0;
}

/** Returns whether a process ran. It throws when Warden cannot confirm the end of the process. */
async function stopDaemon(files: BridgeFiles): Promise<boolean> {
  if (runningDaemon(files) === null) return false;
  signalDaemon(files, "SIGTERM");
  for (const end = performance.now() + STOP_WAIT_MS; runningDaemon(files) !== null; await sleep(100)) {
    if (performance.now() > end) throw new Error("The bridge process does not stop.");
  }
  return true;
}

/**
 * The one service that a disconnect changes, as it is now. The label of the pair counts, also when this terminal has another
 * WARDEN_SERVICE_PREFIX. It throws when Warden cannot be sure about each label that this folder can have.
 */
function captureService(io: IO, files: BridgeFiles, host: LaunchdHost): BridgeService {
  const record = loadServiceRecord(files);
  const found = bridgeLabels(record, bridgeLabel()).map((label) => captureBridge(label, paths.home(), host));
  const ours = found.filter(({ owner }) => owner === "ours");
  if (ours.length > 1) throw new Error(`This Warden folder has two bridge services, ${ours.map(({ label }) => label).join(" and ")}, so Warden changes neither. For the one that you do not use, run launchctl bootout gui/${process.getuid!()}/<label>, and delete its file in ~/Library/LaunchAgents. Then try again.`);
  const service = ours[0] ?? found[0]!;
  if (service.owner !== "ours") return service;
  if (service.label !== bridgeLabel()) io.out(`This Mac was paired with another WARDEN_SERVICE_PREFIX. Its bridge service is ${service.label}, and not ${bridgeLabel()}. Warden uses ${service.label}.`);
  if (record?.label === service.label && record.state === "installing") io.out(`The last pair did not complete the installation of ${service.label}.`);
  else if (record?.label === service.label && service.text !== null && service.generation !== record.generation) io.out(`The file of ${service.label} is not the one from the last pair, but it belongs to this Warden folder.`);
  return service;
}

/** `launchd`: null on a system without launchd. */
async function disconnect(io: IO, files: BridgeFiles, staging: boolean, localOnly: boolean, launchd: LaunchdHost | null): Promise<number> {
  // The locks come before the check of the device: a pair command that runs now can still save one, or install its service.
  const locked = () => holdLock(takePairLock(files), () => disconnectLocked(io, files, staging, localOnly, launchd));
  return await (launchd ? holdLock(holdCommand(files, launchd), locked) : locked());
}

async function disconnectLocked(io: IO, files: BridgeFiles, staging: boolean, localOnly: boolean, launchd: LaunchdHost | null): Promise<number> {
  // Without a device file, a service or a process can still be there, and a process keeps its token in memory. So the steps are the same.
  const paired = deviceExists(files);
  if (!paired) io.out("This Mac is not paired.");
  // Another system has no background service, so nothing can be left.
  if (!paired && !launchd) return 0;
  const copies = !paired && hasTokenCopies(files);
  // Access stops first, whatever happens to the credentials after that. This pause has its own flag, because the owner can
  // pause the bridge while this command runs, and that pause must stay. Only a complete disconnect ends its own pause. After
  // a failure or a crash the flag stays as it is, so there is no moment in which a resume can end the pause of this command.
  // A resume after this command removes the flag.
  setDisconnecting(files, true);
  let stays = paired ? "The bridge stays paused, and the credentials stay on this Mac." : "The bridge stays paused.";
  const kept = (error: unknown) => new Error(`${(error as Error).message}\n${stays}`, { cause: error });
  let service: BridgeService | null = null;
  let stopped = false;
  let ran = false;
  try {
    // Each step below gets this one reference. A step fails when the service is not the captured one any more.
    service = launchd && captureService(io, files, launchd);
    // The service goes before the daemon, so launchd cannot start a new daemon in between.
    stopped = service !== null && await stopCapturedBridge(service, launchd!);
    ran = await stopDaemon(files);
  } catch (error) { throw kept(error); }
  const device = paired && !localOnly ? loadDevice(files, staging)! : null;
  if (device && !(await revoke(io, device, launchd !== null))) {
    io.err(`Hosted Warden did not confirm. The token can still be valid.\n${stays}\nRun warden bridge disconnect again, or revoke the device in Integrations.`);
    if (stopped) io.err(`The bridge service is stopped. To use the bridge again, run warden bridge resume, then warden service start${service!.label === bridgeLabel() ? "" : ` with WARDEN_SERVICE_PREFIX=${service!.label.slice(0, -".bridge".length)}`}.`);
    return 1;
  }
  // The record comes before the removal of the service. When that fails, a later resume must not connect a device that is revoked.
  const recorded = device && launchd ? recordRevoked(files, device.deviceId) : "saved";
  if (recorded !== "saved") {
    io.err(unsavedRevocation(files, recorded === "removed"));
    if (recorded === "removed") stays = "The bridge stays paused. Run warden bridge disconnect again.";
  }
  // The last check and the removal of the service come before the credentials go away. This holds the lock of the label until its end.
  let removed = false;
  try {
    try { removed = service !== null && await removeCapturedBridge(service, launchd!); } catch (error) { throw kept(error); }
    removeDevice(files, launchd !== null);
    if (launchd) removeServiceRecords(files);
    setDisconnecting(files, false);
  } catch (error) {
    // The next disconnect can find no trace of the token, so this one says it.
    if (paired ? localOnly : ran || copies) io.err("Caution: the token can still be valid in Hosted Warden. Revoke the device in Integrations.");
    throw error;
  }
  if (!paired) {
    if (removed) io.out("The bridge service is removed.");
    if (copies) io.out("A pair that did not complete left a copy of its token. It is removed from this Mac.");
    if (ran) io.out("The bridge process is stopped.");
    if (ran || copies) io.out("Caution: its token can still be valid in Hosted Warden. Revoke the device in Integrations.");
  } else io.out(localOnly ? `The credentials and the local status${removed ? " are removed from this Mac, and the bridge service is stopped and removed" : " are removed from this Mac"}.\nCaution: the token is still valid in Hosted Warden. Revoke the device in Integrations.` : "The device is revoked, and its credentials are removed from this Mac.");
  return 0;
}

/** True when Hosted Warden no longer accepts the token. A 401 says the same: the token was revoked before. */
async function revoke(io: IO, device: BridgeDevice, mac: boolean): Promise<boolean> {
  let response: Response;
  try {
    response = await (io.fetch ?? fetch)(`${device.origin}${BRIDGE_DISCONNECT_PATH}`, { method: "POST", headers: { Authorization: `Bearer ${device.token}` }, redirect: "manual", signal: AbortSignal.timeout(10_000) });
  } catch { return false; }
  // The status is the answer of Hosted Warden. On macOS, an error of the body changes nothing in it. Another system keeps its earlier rule.
  try { await response.body?.cancel(); } catch { if (!mac) return false; }
  return response.ok || response.status === 401;
}
