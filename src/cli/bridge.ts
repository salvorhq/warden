/** warden bridge: connects this Mac to Hosted Warden, so its agents can read WhatsApp and Beeper through the owner's rules. */
import { existsSync } from "node:fs";
import { platform } from "node:os";
import { parseArgs } from "node:util";
import { BRIDGE_DISCONNECT_PATH, BridgeError, type BridgeErrorCode } from "../bridge/protocol.js";
import { parseBridgeToken, validDeviceLabel } from "../bridge/validate.js";
import { localBeeper } from "../bridge/local/beeper.js";
import { BridgeClient, type Connect, type LinkState } from "../bridge/local/client.js";
import { runDaemon, WAKE_SIGNAL } from "../bridge/local/daemon.js";
import {
  BridgeFileError, bridgeFiles, bridgeOrigin, deviceExists, loadDevice, PAIRED_ALREADY, PRODUCTION_ORIGIN, removeDevice, runningDaemon, saveDevice, takePairLock,
  type BridgeDevice, type BridgeFiles,
} from "../bridge/local/device.js";
import { Dispatcher } from "../bridge/local/dispatch.js";
import { isPaused, localAccess, setDisconnecting, setPaused } from "../bridge/local/policy.js";
import { publicStatus, readStatus, type BridgeState } from "../bridge/local/status.js";
import { localWhatsApp, type WhatsAppLocal } from "../bridge/local/whatsapp.js";
import { loadConfig, transcribeConfig, wardenHome } from "../config.js";
import { textLimits } from "../ports/attachment-text.js";
import { localPaths } from "../ports/paths.js";
import { paths } from "../setup/paths.js";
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
}

const DEFAULT_LABEL = "Mac Studio";
const STOP_WAIT_MS = 10_000;

/** Plain words for the fixed error codes. No other error text reaches the terminal. */
const PROBLEMS: Partial<Record<BridgeErrorCode, string>> = Object.freeze({
  UNSUPPORTED_VERSION: "Hosted Warden needs a newer bridge. Install the current version of Warden.",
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
  unpaired: "not paired", connecting: "connecting", online: "online", offline: "offline", paused: "paused", revoked: "revoked", replaced: "replaced",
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
    const onMac = () => { if ((deps.platform ?? platform)() !== "darwin") throw new Error("The bridge requires macOS."); };
    switch (sub) {
      case "pair": onMac(); return pair(io, files, { origin: bridgeOrigin(values.url ?? PRODUCTION_ORIGIN, staging), label: values.label ?? DEFAULT_LABEL, disabled, staging }, whatsapp, deps);
      case "start": onMac(); return start(io, files, { disabled, staging }, whatsapp, deps);
      case "status": return status(io, files, loadDevice(files, staging), { disabled, json: values.json === true }, whatsapp);
      case "disconnect": return disconnect(io, files, staging, values["local-only"] === true);
      default: return pause(io, files, sub === "pause", disabled);
    }
  };
}
export const bridge: Command = bridgeCommand();

async function pair(io: IO, files: BridgeFiles, target: { origin: string; label: string; disabled: boolean; staging: boolean }, whatsapp: () => WhatsAppLocal, deps: BridgeCommandDeps): Promise<number> {
  if (!validDeviceLabel(target.label)) throw new Error("The label must have 1 to 64 characters and no control characters.");
  if (deviceExists(files)) throw new Error(PAIRED_ALREADY);
  if (isPaused(files, target.disabled)) throw new Error(problem("BRIDGE_PAUSED"));
  const local = whatsapp();
  const beeper = localBeeper(files);
  // One source is enough: a Mac can serve only Beeper.
  if (!(await local.source.available()) && !beeper.ready()) {
    io.err("The WhatsApp reader is not available. Run these commands, then pair again.\n  warden setup --connect whatsapp\n  warden whatsapp check\nTo use only Beeper, run these commands, then pair again.\n  warden bridge beeper connect\n  warden bridge beeper accounts <id>...");
    return 1;
  }
  let token: string;
  try { token = await askSecret(io, "Device token", "Run warden bridge pair in a terminal."); }
  catch (error) { if (!(error instanceof CancelledError)) throw error; io.err("Stopped. Nothing changed."); return 130; }
  const ids = parseBridgeToken(token);
  if (!ids) throw new Error("This is not a device token. Copy the token from Integrations in Hosted Warden.");
  const device: BridgeDevice = { origin: target.origin, ...ids, label: target.label, token };
  const access = localAccess(files, target.disabled);
  const client = new BridgeClient({ device, bridgeVersion: WARDEN_VERSION, dispatcher: new Dispatcher({ whatsapp: local, beeper, access }), access, staging: target.staging, connect: deps.connect });
  // From here to the saved file, no other pair or disconnect command runs. The prompt is before it, so an open prompt blocks nobody.
  const lock = takePairLock(files);
  try {
    // Another pair command can finish while this one waits for the token.
    if (deviceExists(files)) throw new BridgeFileError(PAIRED_ALREADY);
    // The client saves the credentials before it closes the connection. An error of the save keeps its own text.
    try { await client.pair(deps.stop ?? new AbortController().signal, () => saveDevice(files, device)); }
    catch (error) { throw error instanceof BridgeError ? new Error(problem(error.code)) : error; }
  } finally { lock.release(); }
  io.out(`Paired as ${device.label}.\nRun warden bridge start to connect.`);
  return 0;
}

async function start(io: IO, files: BridgeFiles, env: { disabled: boolean; staging: boolean }, whatsapp: () => WhatsAppLocal, deps: BridgeCommandDeps): Promise<number> {
  const unpaired = () => new Error("This Mac is not paired. Run warden bridge pair first.");
  // Before the lock, because the lock makes the bridge folder.
  if (!deviceExists(files)) throw unpaired();
  let running: ReturnType<typeof runDaemon>;
  // From the read of the device to the daemon lock, no disconnect command runs. After that, a disconnect command stops the daemon first.
  const lock = takePairLock(files);
  try {
    const device = loadDevice(files, env.staging);
    if (!device) throw unpaired();
    const local = whatsapp();
    io.out(`Warden bridge for ${device.label}. Press Ctrl+C to stop.`);
    let shown: LinkState | undefined;
    // No await here: runDaemon takes the daemon lock before it gives its promise.
    running = runDaemon({ files, device, bridgeVersion: WARDEN_VERSION, whatsapp: local, beeper: localBeeper(files), ...env, connect: deps.connect, stop: deps.stop, signals: deps.signals,
      onState: (state) => { if (state !== shown) io.out(`${localTime(new Date(), false)}  ${STATES[state]}`); shown = state; } });
  } finally { lock.release(); }
  const end = await running;
  if (!end.error) return 0;
  io.err(problem(end.error));
  if (end.state === "revoked") io.err("Run warden bridge disconnect, then pair again.");
  return 1;
}

async function status(io: IO, files: BridgeFiles, device: BridgeDevice | null, options: { disabled: boolean; json: boolean }, whatsapp: () => WhatsAppLocal): Promise<number> {
  let reader = false;
  try { reader = await whatsapp().source.available(); } catch { /* No setup on this Mac: the reader is not available. */ }
  const s = publicStatus(new Date(), { device, saved: readStatus(files), daemon: runningDaemon(files), paused: isPaused(files, options.disabled), reader });
  const beeper = await beeperStatus(files);
  if (beeper) s.beeper = beeper;
  if (options.json) { io.out(JSON.stringify(s, null, 2)); return 0; }
  const rows: [string, string][] = [["State", STATES[s.state]], ...(s.paired ? [["Device", s.device!], ["Server", s.origin!]] as [string, string][] : []), ["WhatsApp reader", s.reader],
    ...(s.beeper ? [["Beeper", `${s.beeper.state}, ${s.beeper.accounts} ${s.beeper.accounts === 1 ? "account" : "accounts"} chosen`]] as [string, string][] : [])];
  if (s.paired) rows.push(["Last connected", s.lastConnectedAt ? localTime(new Date(s.lastConnectedAt)) : "never"], ["Last error", s.lastError ? problem(s.lastError) : "none"]);
  io.out(rows.map(([name, value]) => `${`${name}:`.padEnd(17)}${value}`).join("\n"));
  if (!s.paired) io.out("Run warden bridge pair to connect this Mac.");
  return 0;
}

function signalDaemon(files: BridgeFiles, signal: NodeJS.Signals): void {
  const pid = runningDaemon(files);
  if (pid === null) return;
  try { process.kill(pid, signal); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw new Error("Warden cannot signal the bridge process.", { cause: error }); }
}

function pause(io: IO, files: BridgeFiles, on: boolean, disabled: boolean): number {
  // The files decide. The signal only makes the daemon read them sooner. A resume can come before the daemon gets the signal
  // of the pause: the pause generation then still ends the work from before the pause.
  setPaused(files, on);
  signalDaemon(files, WAKE_SIGNAL);
  // The pause of a disconnect ends only when no other command holds the pair lock. This resume then ended only the pause of the owner.
  if (!on && isPaused(files)) io.out("The bridge stays paused, because another warden bridge command did not end. If the bridge is still paired after that command ends, run warden bridge resume again.");
  else io.out(on ? "The bridge is paused. No data leaves this Mac." : disabled ? "The pause flag is removed. WARDEN_BRIDGE_DISABLED=1 still stops the bridge." : "The bridge can connect again.");
  return 0;
}

async function stopDaemon(files: BridgeFiles): Promise<void> {
  signalDaemon(files, "SIGTERM");
  for (const end = performance.now() + STOP_WAIT_MS; runningDaemon(files) !== null; await sleep(100)) {
    if (performance.now() > end) throw new Error("The bridge process does not stop. The bridge stays paused, and the credentials stay on this Mac.");
  }
}

async function disconnect(io: IO, files: BridgeFiles, staging: boolean, localOnly: boolean): Promise<number> {
  // The lock comes before the check of the device: a pair command that runs now can still save one.
  const lock = takePairLock(files);
  try { return await disconnectLocked(io, files, staging, localOnly); } finally { lock.release(); }
}

async function disconnectLocked(io: IO, files: BridgeFiles, staging: boolean, localOnly: boolean): Promise<number> {
  if (!deviceExists(files)) { io.out("This Mac is not paired."); return 0; }
  // Access stops first, whatever happens to the credentials after that. This pause has its own flag, because the owner can
  // pause the bridge while this command runs, and that pause must stay. Only a complete disconnect ends its own pause. After
  // a failure or a crash the flag stays as it is, so there is no moment in which a resume can end the pause of this command.
  // A resume after this command removes the flag.
  setDisconnecting(files, true);
  await stopDaemon(files);
  if (!localOnly && !(await revoke(io, loadDevice(files, staging)!))) {
    io.err("Hosted Warden did not confirm. The token can still be valid.\nThe bridge stays paused, and the credentials stay on this Mac.\nRun warden bridge disconnect again, or revoke the device in Integrations.");
    return 1;
  }
  removeDevice(files);
  setDisconnecting(files, false);
  io.out(localOnly ? "The credentials are removed from this Mac.\nCaution: the token is still valid in Hosted Warden. Revoke the device in Integrations." : "The device is revoked, and its credentials are removed from this Mac.");
  return 0;
}

/** True when Hosted Warden no longer accepts the token. A 401 says the same: the token was revoked before. */
async function revoke(io: IO, device: BridgeDevice): Promise<boolean> {
  try {
    const response = await (io.fetch ?? fetch)(`${device.origin}${BRIDGE_DISCONNECT_PATH}`, { method: "POST", headers: { Authorization: `Bearer ${device.token}` }, redirect: "manual", signal: AbortSignal.timeout(10_000) });
    await response.body?.cancel();
    return response.ok || response.status === 401;
  } catch { return false; }
}
