import { randomUUID } from "node:crypto";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isInitializeRequest, isJSONRPCErrorResponse, isJSONRPCRequest, isJSONRPCResultResponse, type JSONRPCMessage, type RequestId } from "@modelcontextprotocol/sdk/types.js";
import { isTailnetIPv4 } from "../transports/listen.js";

/**
 * A relay between a local stdio client and the MCP address of a self-hosted Warden. It changes no message, and it gives no
 * approval. It passes each notification of Warden on, also from the standalone GET stream.
 * Warden forgets its sessions when it restarts. The relay then opens a new session with the initialize request of the client,
 * and it tells the client that the tool list may have changed.
 */
export interface StdioRelayOptions {
  /** The client side, not started yet. */
  local: Transport;
  url: URL;
  token: string;
  /** Fixed words only. No message, no address and no token. */
  log: (line: string) => void;
  /** Tests replace the times of the GET stream. */
  reconnect?: { initialMs: number; maxMs: number };
  /** The most time for a new session after a restart of Warden, with all its requests. Tests make it shorter. */
  restartMs?: number;
}

const LIST_CHANGED: JSONRPCMessage = { jsonrpc: "2.0", method: "notifications/tools/list_changed" };
const INITIALIZED: JSONRPCMessage = { jsonrpc: "2.0", method: "notifications/initialized" };
/** The ID of a request that the relay sends itself. Each one is new and random, so it is never the ID of another open request, also not one of the client. */
const ownId = (): string => `warden-relay-${randomUUID()}`;
/**
 * Warden never redirects its MCP address. A redirect could take the token, or the same call, to another place. The SDK replaces
 * requestInit.redirect and follows a redirect in the same origin, so the rule is here, for each POST, GET and DELETE.
 */
const fetchNoRedirect: typeof fetch = (input, init) => fetch(input, { ...init, redirect: "error" });
const RESTART_MS = 10_000;
/** The waits between the pings, while Warden restarts. */
const RETRY_MS = [50, 250, 1000];

/**
 * The address must protect the token: HTTPS, or HTTP to this computer or to a Tailscale address (Tailscale encrypts it).
 * The error text does not repeat the address, because it can hold a password.
 */
export function relayUrl(value: string | undefined): URL {
  let url: URL;
  try { url = new URL(value ?? ""); } catch { throw new Error("Give the MCP address of Warden, such as --url http://100.64.0.1:7410/mcp"); }
  if (url.username || url.password || url.search || url.hash) throw new Error("The address must have no password, no query and no fragment.");
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || isTailnetIPv4(url.hostname) || url.hostname.endsWith(".ts.net");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new Error("Use HTTPS. HTTP works only for this computer or a Tailscale address.");
  return url;
}

/** Warden does not know the session. It refused the message before it read it, so the message can go again. */
const isUnknownSession = (error: unknown): boolean => error instanceof StreamableHTTPError && error.code === 404;

/** Resolves when the client closes its side, or when `stop` aborts. */
export async function runStdioRelay({ local, url, token, log, reconnect, restartMs = RESTART_MS }: StdioRelayOptions, stop?: AbortSignal): Promise<void> {
  let remote: StreamableHTTPClientTransport | undefined;
  let initialize: JSONRPCMessage | undefined;
  let restarting: Promise<void> | undefined;
  let ended = false;
  /** The requests that Warden accepted and did not answer yet, with the session that has them. */
  const open = new Map<RequestId, StreamableHTTPClientTransport>();

  const toClient = (message: JSONRPCMessage) => { if (!ended) void local.send(message).catch(() => log("The client does not read any more.")); };
  const refuse = (id: RequestId, message: string) => { open.delete(id); toClient({ jsonrpc: "2.0", id, error: { code: -32000, message } }); };

  /** The open requests of the relay itself, in all sessions. Their answers do not reach the client. */
  const own = new Map<RequestId, (message: JSONRPCMessage) => void>();

  const connect = async (): Promise<StreamableHTTPClientTransport> => {
    const session = new StreamableHTTPClientTransport(url, {
      fetch: fetchNoRedirect,
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      // The GET stream comes back after a restart of Warden, however long it takes.
      reconnectionOptions: { initialReconnectionDelay: reconnect?.initialMs ?? 1000, maxReconnectionDelay: reconnect?.maxMs ?? 30_000, reconnectionDelayGrowFactor: 1.5, maxRetries: Number.MAX_SAFE_INTEGER },
    });
    session.onmessage = (message) => {
      if (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) {
        if (isJSONRPCResultResponse(message) && typeof message.result.protocolVersion === "string") session.setProtocolVersion(message.result.protocolVersion);
        const answered = message.id === undefined ? undefined : own.get(message.id);
        if (answered) { own.delete(message.id!); return answered(message); }
        if (message.id !== undefined) open.delete(message.id);
      }
      toClient(message);
    };
    // The GET stream finds a restart also when the client sends nothing.
    session.onerror = (error) => { if (isUnknownSession(error) && session === remote) void restart(session).catch(() => undefined); };
    await session.start();
    return session;
  };

  /** A new session in place of `old`. Calls that fail together share one restart. */
  const restart = (old: StreamableHTTPClientTransport): Promise<void> => {
    if (remote !== old) return restarting ?? Promise.resolve();
    return restarting ??= (async () => {
      if (!initialize) throw new Error("No session.");
      const id = ownId();
      const answer = new Promise<JSONRPCMessage>((resolve) => { own.set(id, resolve); });
      const session = await connect();
      let timer: NodeJS.Timeout | undefined;
      // One time limit for all steps. The close below then stops the request that hangs.
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No answer.")), restartMs); });
      const start = async () => {
        await session.send({ ...initialize, id } as JSONRPCMessage);
        if (!isJSONRPCResultResponse(await answer)) throw new Error("Refused.");
        await session.send(INITIALIZED);
      };
      try { await Promise.race([start(), late]); } catch (error) { own.delete(id); await session.close(); throw error; } finally { clearTimeout(timer); }
      remote = session;
      await old.close();
      log("Warden started a new session.");
      // The answers of the old session cannot arrive any more. Warden keeps a request to the owner.
      for (const [id, owner] of [...open]) if (owner === old) refuse(id, "The connection to Warden stopped during this call. The call can have run. Check for a pending request before you send it again.");
      toClient(LIST_CHANGED);
    })().finally(() => { restarting = undefined; });
  };

  /**
   * A ping before each request finds a restart, or a connection that Warden closed. A ping can go again. A call cannot,
   * because nobody knows if Warden started it.
   */
  const reach = async (): Promise<void> => {
    for (let attempt = 0; ; attempt++) {
      await restarting?.catch(() => undefined);
      const session = remote!;
      const ping = ownId();
      own.set(ping, () => undefined);
      try { return await session.send({ jsonrpc: "2.0", id: ping, method: "ping" }); } catch (error) {
        own.delete(ping);
        if (error instanceof StreamableHTTPError && !isUnknownSession(error) || attempt >= RETRY_MS.length) throw error;
        if (isUnknownSession(error)) try { return await restart(session); } catch { /* The next ping tries again. */ }
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS[attempt]));
      }
    }
  };

  const deliver = async (message: JSONRPCMessage): Promise<void> => {
    const id = isJSONRPCRequest(message) ? message.id : undefined;
    let sent = false;
    try {
      if (id !== undefined && !isInitializeRequest(message)) await reach();
      const send = async () => {
        const session = remote!;
        if (id !== undefined) open.set(id, session);
        sent = true;
        try { await session.send(message); } catch (error) {
          if (isUnknownSession(error)) { sent = false; if (id !== undefined) open.delete(id); }
          throw error;
        }
      };
      const first = remote!;
      try { await send(); } catch (error) {
        if (isInitializeRequest(message) || !isUnknownSession(error)) throw error;
        await restart(first);
        await send();
      }
    } catch (error) {
      const refused = error instanceof StreamableHTTPError && error.code === 401;
      log(refused ? "Warden does not accept the token." : "Warden did not answer.");
      // An answer that came before the error stands.
      if (id === undefined || sent && !open.has(id)) return;
      refuse(id, refused ? "Warden does not accept the token of this connection. Tell the owner."
        : `Warden cannot be reached now. ${sent ? "The call can have run. Check for a pending request before you send it again." : "The call did not run. Try again later."}`);
    }
  };

  let order: Promise<unknown> = Promise.resolve();
  const closed = new Promise<void>((resolve) => {
    local.onclose = resolve;
    stop?.addEventListener("abort", () => resolve(), { once: true });
    if (stop?.aborted) resolve();
  });
  local.onerror = () => log("The client sent a message that is not valid.");
  local.onmessage = (message) => {
    if (isInitializeRequest(message)) {
      initialize = message;
      order = (async () => { const old = remote; remote = await connect(); await old?.close(); await deliver(message); })().catch(() => log("The session did not start."));
      return;
    }
    // Every message waits for the initialize, and then for no other message: a call can wait for the owner.
    void order.then(() => remote ? deliver(message) : isJSONRPCRequest(message) ? refuse(message.id, "Send initialize first.") : undefined);
  };
  await local.start();
  await closed;
  ended = true;
  await remote?.terminateSession().catch(() => undefined);
  await remote?.close();
  await local.close();
}
