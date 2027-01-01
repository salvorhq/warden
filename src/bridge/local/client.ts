/**
 * The outbound connection of the local bridge. It opens no listener. One client holds at most one WebSocket. It sends
 * the device token in the Authorization header only, follows no redirect and never repeats an interrupted request.
 */
import WebSocket, { type ClientOptions, type RawData } from "ws";
import { BRIDGE_CLOSE, BRIDGE_LIMITS, BRIDGE_PROVIDERS_HEADER, BRIDGE_TIMEOUTS, BRIDGE_WS_PATH, BridgeError, PING, type BridgeErrorCode, type BridgeMode, type HelloMessage, type NegotiatedLimits, type ProviderCapability } from "../protocol.js";
import { BEEPER_CAPABILITY, isBeeperWrite } from "../beeper-contract.js";
import { announcedCapabilities, decodeFrame, encodeMessage, parseServerMessage, utf8Bytes, type RequestEnvelope } from "../validate.js";
import { bridgeOrigin, type BridgeDevice } from "./device.js";
import { errorMessage, type Dispatcher } from "./dispatch.js";
import { watchPause, type PauseSwitch } from "./policy.js";

/** Tests replace it to reach a loopback server. The product has no option for it. */
export type Connect = (url: string, options: ClientOptions) => WebSocket;

export type LinkState = "connecting" | "online" | "offline" | "paused" | "revoked" | "replaced";
export interface ClientEnd { state: "offline" | "revoked" | "replaced"; error: BridgeErrorCode | null }

export interface ClientDeps {
  device: BridgeDevice;
  bridgeVersion: string;
  dispatcher: Pick<Dispatcher, "handle" | "capabilities">;
  /** The pause switch of the owner. */
  access: PauseSwitch;
  /** The owner turned the staging server on in the configuration of this Mac. Default: production only. */
  staging?: boolean;
  /** `cause`: "server" when Hosted Warden, and not the owner, paused the bridge. */
  onState?(state: LinkState, error: BridgeErrorCode | null, cause?: "server"): void;
  connect?: Connect;
  random?: () => number;
}

/** How one connection ended. `retry`: the client can connect again. `hold`: only after the owner resumes. `stableMs`: how long it was ready. */
type Ended = { retry: boolean; hold?: boolean; state: "offline" | "revoked" | "replaced"; error: BridgeErrorCode | null; stableMs: number; retryAfterMs: number };

const MAX_BACKOFF_MS = 60_000;
const MAX_RETRY_AFTER_MS = 300_000;
const STABLE_MS = 60_000;
/** How often a running client reads the pause switch. The pause command also wakes it. */
const PAUSE_POLL_MS = 1_000;
const CLOSE_WAIT_MS = 2_000;
/** The longest time from the arrival of a request to its deadline. Its ID stays at least that long. */
const REQUEST_ID_MS = BRIDGE_TIMEOUTS.audioMs + BRIDGE_LIMITS.deadlineSkewMs;
/** The most request IDs in memory: about 1 MB. */
export const MAX_REQUEST_IDS = 10_000;

/** The end that a close code of the server gives when the client must not connect again, or null for each other code. */
function terminalEnd(code: number): Pick<Ended, "retry" | "state" | "error"> | null {
  switch (code) {
    case BRIDGE_CLOSE.revoked: return { retry: false, state: "revoked", error: "BRIDGE_REVOKED" };
    case BRIDGE_CLOSE.replaced: return { retry: false, state: "replaced", error: "BRIDGE_REPLACED" };
    case BRIDGE_CLOSE.unsupportedVersion: return { retry: false, state: "offline", error: "UNSUPPORTED_VERSION" };
    case BRIDGE_CLOSE.protocol: return { retry: false, state: "offline", error: "PROTOCOL_ERROR" };
    default: return null;
  }
}

/** Exponential backoff with full jitter. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  return Math.floor(random() * Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(attempt, 16)));
}

/** Seconds or an HTTP date, from 0 to five minutes. Anything else counts as 0. */
export function retryAfterMs(value: string | string[] | undefined, now = Date.now()): number {
  if (typeof value !== "string") return 0;
  const ms = /^\d{1,9}$/.test(value.trim()) ? Number(value) * 1_000 : Date.parse(value) - now;
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS) : 0;
}

/** The WebSocket address of a permitted server. Any other origin throws, so the token never goes there. */
export function socketUrl(origin: string, staging = false): string {
  return `${bridgeOrigin(origin, staging).replace(/^https:/, "wss:")}${BRIDGE_WS_PATH}`;
}

export function socketOptions(token: string): ClientOptions {
  return { headers: { Authorization: `Bearer ${token}` }, followRedirects: false, rejectUnauthorized: true, perMessageDeflate: false, handshakeTimeout: 10_000, maxPayload: BRIDGE_LIMITS.maxMessageBytes };
}

/** The capabilities as text to compare, without the switch for the Beeper writes: Beeper is always the read-only version. */
const withoutWriteSwitch = (list: readonly ProviderCapability[]): string =>
  JSON.stringify(list.map((c) => c.provider === BEEPER_CAPABILITY.provider ? { ...BEEPER_CAPABILITY, connection: c.connection } : c));

const bytesOf = (data: RawData): Uint8Array => Array.isArray(data) ? Buffer.concat(data) : data instanceof ArrayBuffer ? new Uint8Array(data) : data;

export class BridgeClient {
  private readonly wakers = new Set<() => void>();
  /** Each request ID that arrived, on any connection of this client, and the time after which it can go. The oldest is first. */
  private readonly requestIds = new Map<string, number>();
  /**
   * No connection opens before this time, also after a wake signal or a pause: the server asked for the wait (Retry-After),
   * or a full list could not keep the ID of a request whose deadline can still be open.
   */
  private closedUntil = 0;
  private shown?: LinkState;
  constructor(private readonly deps: ClientDeps) {}

  /**
   * Keeps the ID of a request that arrived, also after its answer. An ID goes only when the list is full and no deadline
   * of its request can still be open. False: the list is full of IDs that must stay. The request must not run, and the
   * connection must end: nobody could see a repeat of this ID, so the client takes no request until its deadline is over.
   */
  private remember(id: string): boolean {
    const now = performance.now();
    if (this.requestIds.size >= MAX_REQUEST_IDS) {
      const [oldest, until] = this.requestIds.entries().next().value!;
      if (until >= now) { this.closeFor(REQUEST_ID_MS); return false; }
      this.requestIds.delete(oldest);
    }
    this.requestIds.set(id, now + REQUEST_ID_MS);
    return true;
  }

  /** It never makes an earlier wait shorter. */
  private closeFor(ms: number): void { this.closedUntil = Math.max(this.closedUntil, performance.now() + ms); }

  /** Reads the pause switch now, and ends a wait. The daemon calls it when a command signals the process. */
  poke(): void { for (const wake of [...this.wakers]) wake(); }

  /**
   * Proves the credentials and the capability, calls `save`, then closes with 1000. It takes no request. After the save the
   * pair is complete, also when the connection is lost. Only a server that revokes or replaces the device during the close still
   * makes it fail. An error of the save is the error of the pair.
   */
  async pair(stop: AbortSignal, save: () => void): Promise<void> {
    // The owner can pause while the pair command waits for the token.
    if (this.deps.access.paused()) throw new BridgeError("BRIDGE_PAUSED");
    let saved: { error?: unknown } | undefined;
    const end = await this.connection("pair", stop, () => { try { save(); saved = {}; } catch (error) { saved = { error }; } });
    if (!saved) throw new BridgeError(end.error ?? "BRIDGE_OFFLINE");
    if ("error" in saved) throw saved.error;
    if (end.error === "BRIDGE_REVOKED" || end.error === "BRIDGE_REPLACED") throw new BridgeError(end.error);
  }

  /** Connects and reconnects until `stop`, or until the server ends the use of this device. */
  async run(stop: AbortSignal): Promise<ClientEnd> {
    let attempt = 0;
    let error: BridgeErrorCode | null = null;
    while (!stop.aborted) {
      if (this.deps.access.paused()) {
        this.state("paused", "BRIDGE_PAUSED");
        while (!stop.aborted && this.deps.access.paused()) await this.sleep(PAUSE_POLL_MS, stop);
        attempt = 0;
        error = null;
        continue;
      }
      // A poke ends a sleep, so the clock decides.
      const closed = this.closedUntil - performance.now();
      if (closed > 0) {
        // The owner resumed, and the client still waits.
        if (this.shown === "paused") this.state("offline", null);
        await this.sleep(Math.ceil(closed), stop);
        continue;
      }
      this.state("connecting", error);
      const end = await this.connection("start", stop);
      if (end.retryAfterMs > 0) this.closeFor(end.retryAfterMs);
      // An end that the server confirmed counts also after a stop. The stop can come from a lock error, and a new start would connect again.
      if (stop.aborted && end.error !== "BRIDGE_REVOKED" && end.error !== "BRIDGE_REPLACED") break;
      // The server ended the use of this device. A pause at the same time must not hide that.
      if (!end.retry) { this.state(end.state, end.error); return { state: end.state, error: end.error }; }
      if (this.deps.access.paused()) continue;
      if (end.error === "BRIDGE_PAUSED" && !end.hold) {
        // A pause of this Mac ended the connection, and the owner resumed already. The client connects again as after each resume.
        attempt = 0;
        error = null;
        continue;
      }
      if (end.hold) {
        // The server reports a local pause, but this Mac has no pause flag. Wait for the resume command, which wakes the client.
        this.state("paused", end.error, "server");
        await this.sleep(null, stop);
        attempt = 0;
        error = null;
        continue;
      }
      this.state(end.state, end.error);
      if (end.stableMs >= STABLE_MS) attempt = 0;
      error = end.error;
      // A wake signal ends only the backoff. The loop then waits for the rest of Retry-After.
      await this.sleep(Math.max(backoffMs(attempt++, this.deps.random), end.retryAfterMs), stop);
    }
    this.state("offline", null);
    return { state: "offline", error: null };
  }

  private state(state: LinkState, error: BridgeErrorCode | null, cause?: "server"): void { this.shown = state; this.deps.onState?.(state, error, cause); }

  /** Ends after `ms`, at a poke or at `stop`. null: no timer, so only a poke or `stop` ends it. */
  private sleep(ms: number | null, stop: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.wakers.delete(done); stop.removeEventListener("abort", done); resolve(); };
      const timer = ms === null ? undefined : setTimeout(done, ms);
      this.wakers.add(done);
      stop.addEventListener("abort", done, { once: true });
      if (stop.aborted) done();
    });
  }

  /** One WebSocket from its upgrade to its end. `paired` runs after the acknowledgment of a pair, before the close. It throws only for a server that is not permitted, before any connection. */
  private connection(mode: BridgeMode, stop: AbortSignal, paired?: () => void): Promise<Ended> {
    const { device, dispatcher } = this.deps;
    // Each attempt checks the server again, whatever gave the device to this client.
    const url = socketUrl(device.origin, this.deps.staging);
    return new Promise((resolve) => {
      // One connection never lives through a pause, so no request and no result of it does.
      const paused = watchPause(this.deps.access);
      const work = new AbortController();
      const active = new Set<string>();
      /** The IDs of the active Beeper writes. */
      const writes = new Set<string>();
      let limits: NegotiatedLimits | null = null;
      let readyAt = 0;
      let ended = false;
      let heartbeat: NodeJS.Timeout | undefined;
      let peer: NodeJS.Timeout | undefined;
      let closing: NodeJS.Timeout | undefined;
      let poll: NodeJS.Timeout | undefined;
      let socket: WebSocket;
      /** The providers that the server named in the upgrade. */
      let offer: unknown;
      /** The capabilities in the hello of this connection. */
      let announced: readonly ProviderCapability[] = [];
      const capabilities = () => announcedCapabilities(dispatcher.capabilities, offer);

      /** The first call decides. Nothing leaves this connection after it. */
      const finish = (end: Partial<Ended>, code?: number) => {
        if (ended) return;
        ended = true;
        for (const timer of [heartbeat, peer, poll]) clearTimeout(timer);
        this.wakers.delete(checkPause);
        stop.removeEventListener("abort", onStop);
        work.abort(new BridgeError(end.error ?? "BRIDGE_OFFLINE"));
        const result: Ended = { retry: true, state: "offline", error: null, retryAfterMs: 0, stableMs: limits ? performance.now() - readyAt : 0, ...end };
        // The close code of the server can cross with a close of this side. A terminal code still wins over a new connection.
        const done = (received?: number) => {
          clearTimeout(closing);
          // A stop has no error, and the server can end the use of this device at the same time.
          const terminal = received === undefined ? null : terminalEnd(received);
          // A confirmed end of this device also wins over an error that this side found, but never over an earlier revocation.
          const confirmed = terminal !== null && terminal.state !== "offline" && result.error !== "BRIDGE_REVOKED";
          resolve(terminal && (result.retry || !result.error || confirmed) ? { ...result, ...terminal } : result);
        };
        if (socket.readyState === WebSocket.CLOSED) return done();
        socket.once("close", (received: number) => done(received));
        closing = setTimeout(() => { socket.terminate(); done(); }, CLOSE_WAIT_MS);
        if (code !== undefined && socket.readyState === WebSocket.OPEN) socket.close(code);
        else if (socket.readyState !== WebSocket.CLOSING) socket.terminate();
      };
      const onStop = () => finish({ retry: false }, BRIDGE_CLOSE.normal);
      /** True when a pause ended the connection, also a pause that is over. */
      const checkPause = (): boolean => {
        if (!paused()) return false;
        finish({ error: "BRIDGE_PAUSED" }, BRIDGE_CLOSE.paused);
        return true;
      };
      /** The owner connected or disconnected Beeper, changed the accounts from none to some or from some to none, or turned the Beeper writes on or off. Only a new hello can tell the server. */
      const checkOwner = () => {
        if (checkPause() || !limits) return;
        if (JSON.stringify(capabilities()) === JSON.stringify(announced)) return;
        // Only the switch for the writes changed. Beeper can have the message of an active write already, so its answer goes out first, and a later
        // poll connects again. A write that did not call Beeper yet reads the switch itself (writeBeeper).
        // This compares what the Mac has, not what the server accepts: with the switch off, a server that names only beeper/3 gets no Beeper at all.
        if (writes.size && withoutWriteSwitch(dispatcher.capabilities) === withoutWriteSwitch(announced)) return;
        finish({}, BRIDGE_CLOSE.normal);
      };
      /**
       * True when the request is for Beeper and the Beeper connection of this Mac is not the one in the hello. The poll can be late,
       * and until the next hello the server still applies the rules of the old connection. So each Beeper request checks it itself.
       * The switch for the writes does not change the connection, whatever versions the server names. The dispatcher refuses a write while it is off.
       */
      const outdated = (request: RequestEnvelope): boolean => {
        if (request.provider !== BEEPER_CAPABILITY.provider) return false;
        const connection = (list: readonly ProviderCapability[]) => list.find((c) => c.provider === request.provider)?.connection;
        return connection(dispatcher.capabilities) !== connection(announced);
      };
      /** No data leaves the Mac. The client connects again, and the new hello tells the server. */
      const refuseOutdated = (request: RequestEnvelope) => {
        socket.send(errorMessage(request.id, "SOURCE_UNAVAILABLE"));
        finish({}, BRIDGE_CLOSE.normal);
      };
      const violation = (error: unknown) => {
        const code = error instanceof BridgeError ? error.code : "PROTOCOL_ERROR";
        if (code === "PAYLOAD_TOO_LARGE") finish({ error: code }, BRIDGE_CLOSE.tooLarge);
        else if (code === "UNSUPPORTED_VERSION") finish({ retry: false, error: code }, BRIDGE_CLOSE.unsupportedVersion);
        else finish({ retry: false, error: "PROTOCOL_ERROR" }, BRIDGE_CLOSE.protocol);
      };
      const alive = (ms: number) => { clearTimeout(peer); peer = setTimeout(() => finish({ error: "BRIDGE_OFFLINE" }), ms); };

      const answer = async (request: RequestEnvelope, agreed: NegotiatedLimits) => {
        const write = request.provider === BEEPER_CAPABILITY.provider && isBeeperWrite(request.args as { op: string });
        active.add(request.id);
        if (write) writes.add(request.id);
        let text = await dispatcher.handle(request, work.signal, agreed, announced.find((c) => c.provider === BEEPER_CAPABILITY.provider)?.version);
        active.delete(request.id);
        writes.delete(request.id);
        if (ended) return;
        const refused = outdated(request);
        // The pause check is the last step before the answer leaves the Mac.
        if (checkPause()) return;
        // The result of a write goes out, also when the owner disconnected Beeper since: "try again" could send the message two times.
        if (refused && !write) return refuseOutdated(request);
        if (utf8Bytes(text) > agreed.maxMessageBytes) text = errorMessage(request.id, "PAYLOAD_TOO_LARGE");
        socket.send(text);
        if (refused) finish({}, BRIDGE_CLOSE.normal);
      };

      const onMessage = (data: RawData, isBinary: boolean) => {
        if (ended) return;
        try {
          const message = parseServerMessage(decodeFrame(bytesOf(data), isBinary, limits?.maxMessageBytes), limits ?? undefined);
          if (!limits) {
            if (message.type !== "hello_ack" || message.tenantId !== device.tenantId || message.deviceId !== device.deviceId) throw new BridgeError("PROTOCOL_ERROR");
            // A paused Mac accepts no acknowledgment, so a pair does not complete.
            if (checkPause()) return;
            limits = message.limits;
            readyAt = performance.now();
            if (mode === "pair") { paired?.(); return finish({ retry: false }, BRIDGE_CLOSE.normal); }
            alive(limits.deadPeerMs);
            heartbeat = setInterval(() => socket.send(PING), limits.heartbeatMs);
            this.state("online", null);
            return;
          }
          if (message.type === "hello_ack") throw new BridgeError("PROTOCOL_ERROR");
          alive(limits.deadPeerMs);
          if (message.type === "pong" || checkPause()) return;
          const { request } = message;
          // Each request has its own ID. A repeated one is a protocol error during the request, after its answer and on a later connection.
          if (this.requestIds.has(request.id)) throw new BridgeError("PROTOCOL_ERROR");
          const kept = this.remember(request.id);
          if (!kept || active.size >= limits.maxInflight) socket.send(errorMessage(request.id, "BRIDGE_BUSY"));
          if (!kept) return finish({ error: "BRIDGE_BUSY" }, BRIDGE_CLOSE.serverFailure);
          if (active.size >= limits.maxInflight) return;
          if (!announced.some((c) => c.provider === request.provider)) return socket.send(errorMessage(request.id, "FORBIDDEN_OPERATION"));
          if (outdated(request)) return refuseOutdated(request);
          void answer(request, limits);
        } catch (error) { violation(error); }
      };

      try { socket = (this.deps.connect ?? ((address, options) => new WebSocket(address, options)))(url, socketOptions(device.token)); }
      catch { return resolve({ retry: true, state: "offline", error: "BRIDGE_OFFLINE", retryAfterMs: 0, stableMs: 0 }); }
      socket.on("upgrade", (response) => { offer = response.headers[BRIDGE_PROVIDERS_HEADER]; });
      socket.on("open", () => {
        // The hello of a pair activates the token, so a pause stops it too.
        if (ended || checkPause()) return;
        const list = capabilities();
        // The server supports nothing that this Mac has, and a hello would end the use of this device. A pair also needs a provider.
        if (!list || (mode === "pair" && !list.length)) return finish({ error: "SOURCE_UNAVAILABLE" }, BRIDGE_CLOSE.normal);
        announced = list;
        alive(BRIDGE_LIMITS.helloMs);
        socket.send(encodeMessage({ v: 1, type: "hello", bridgeVersion: this.deps.bridgeVersion, deviceLabel: device.label, mode, capabilities: list } satisfies HelloMessage, BRIDGE_LIMITS.maxHandshakeBytes));
      });
      socket.on("message", onMessage);
      socket.on("unexpected-response", (request, response) => {
        const status = response.statusCode ?? 0;
        response.resume();
        if (status === 401 || status === 403) finish({ retry: false, state: "revoked", error: "BRIDGE_REVOKED" });
        else if (status === 429 || status >= 500) finish({ error: "BRIDGE_OFFLINE", retryAfterMs: retryAfterMs(response.headers["retry-after"]) });
        // A redirect, or an answer that this protocol does not have.
        else finish({ retry: false, error: "PROTOCOL_ERROR" });
        request.destroy();
      });
      // The text of a socket error stays here. A close event follows it, except when the message was too large to read.
      socket.on("error", (error) => {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        if (code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") finish({ error: "PAYLOAD_TOO_LARGE" }, BRIDGE_CLOSE.tooLarge);
        else if (code.startsWith("WS_ERR_")) violation(new BridgeError("PROTOCOL_ERROR"));
        else finish({ error: "BRIDGE_OFFLINE" });
      });
      socket.on("close", (code) => {
        const terminal = terminalEnd(code);
        if (terminal) finish(terminal);
        else if (code === BRIDGE_CLOSE.paused) finish({ hold: true, error: "BRIDGE_PAUSED" });
        else finish({ error: code === BRIDGE_CLOSE.tooLarge ? "PAYLOAD_TOO_LARGE" : "BRIDGE_OFFLINE" });
      });
      this.wakers.add(checkPause);
      poll = setInterval(checkOwner, PAUSE_POLL_MS);
      stop.addEventListener("abort", onStop, { once: true });
      if (stop.aborted) onStop();
    });
  }
}
