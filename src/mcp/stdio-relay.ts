import { randomUUID } from "node:crypto";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isInitializeRequest, isJSONRPCErrorResponse, isJSONRPCNotification, isJSONRPCRequest, isJSONRPCResultResponse, type JSONRPCMessage, type RequestId } from "@modelcontextprotocol/sdk/types.js";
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
/** The most time that the end of the relay waits for a session that starts, and for the end of a session. */
const STOP_MS = 1000;
/** The time from the end of a response stream to the check that its answer came. The SDK can still parse the last bytes then. */
const LAST_BYTES_MS = 100;
const NO_ANSWER = "The connection to Warden stopped during this call. The call can have run. Check for a pending request before you send it again.";
/** Tells when a body ends, breaks or is not read any more. It changes no byte. */
function watched(body: ReadableStream<Uint8Array>, over: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (!done) return controller.enqueue(value);
        controller.close();
      } catch (error) { controller.error(error); }
      over();
    },
    cancel: (reason) => { over(); return reader.cancel(reason); },
  });
}
const within = (work: Promise<unknown>, ms: number): Promise<unknown> => {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([work.catch(() => undefined), new Promise((resolve) => { timer = setTimeout(resolve, ms); })]).finally(() => clearTimeout(timer));
};
/** Ends the session at Warden too, when it has an ID, so Warden does not keep it. */
const endSession = async (session: StreamableHTTPClientTransport): Promise<void> => {
  await within(session.terminateSession(), STOP_MS);
  await session.close();
};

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
  /** The requests that Warden accepted and did not answer yet, with the session that has them. `cancelled`: a late answer does not go to the client. */
  const open = new Map<RequestId, { session: StreamableHTTPClientTransport; cancelled: boolean }>();
  /** The requests of the client that the relay still handles. `sent`: it can be at Warden. `cancelled`: it must not go there any more. */
  const active = new Map<RequestId, { sent: boolean; cancelled: boolean }>();
  /** The new session of a restart, until it takes the place of the old one. */
  let starting: StreamableHTTPClientTransport | undefined;

  const toClient = (message: JSONRPCMessage) => { if (!ended) void local.send(message).catch(() => log("The client does not read any more.")); };
  const refuse = (id: RequestId, message: string) => { open.delete(id); toClient({ jsonrpc: "2.0", id, error: { code: -32000, message } }); };

  /** The open requests of the relay itself, in all sessions. Their answers do not reach the client. */
  const own = new Map<RequestId, (message: JSONRPCMessage) => void>();

  /**
   * The SDK gives a request back when its response stream starts, and it does not say which request a broken stream had. So the relay
   * watches each stream. When one ends with no answer, the client gets an error. The call is never sent again, because it can have run.
   * Warden gives its events no ID, so the SDK cannot continue such a stream.
   */
  const fetchWatched: typeof fetch = async (input, init) => {
    const response = await fetchNoRedirect(input, init);
    if (init?.method !== "POST" || typeof init.body !== "string" || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return response;
    const { id } = JSON.parse(init.body) as { id?: RequestId };
    const request = id === undefined ? undefined : open.get(id);
    if (id === undefined || !request) return response;
    const check = () => {
      if (ended || open.get(id) !== request) return;
      if (request.cancelled) open.delete(id); else { log("Warden did not answer."); refuse(id, NO_ANSWER); }
    };
    return new Response(watched(response.body, () => { setTimeout(check, LAST_BYTES_MS).unref(); }), { status: response.status, statusText: response.statusText, headers: response.headers });
  };

  const connect = async (): Promise<StreamableHTTPClientTransport> => {
    const session = new StreamableHTTPClientTransport(url, {
      fetch: fetchWatched,
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      // The GET stream comes back after a restart of Warden, however long it takes.
      reconnectionOptions: { initialReconnectionDelay: reconnect?.initialMs ?? 1000, maxReconnectionDelay: reconnect?.maxMs ?? 30_000, reconnectionDelayGrowFactor: 1.5, maxRetries: Number.MAX_SAFE_INTEGER },
    });
    session.onmessage = (message) => {
      if (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) {
        if (isJSONRPCResultResponse(message) && typeof message.result.protocolVersion === "string") session.setProtocolVersion(message.result.protocolVersion);
        const answered = message.id === undefined ? undefined : own.get(message.id);
        if (answered) { own.delete(message.id!); return answered(message); }
        if (message.id !== undefined) {
          const request = open.get(message.id);
          open.delete(message.id);
          // MCP: a cancelled request gets no answer. One that is not open is cancelled, or it has its answer or its error already.
          if (!request || request.cancelled) return;
        }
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
    if (ended) return Promise.reject(new Error("The relay stopped."));
    if (remote !== old) return restarting ?? Promise.resolve();
    return restarting ??= (async () => {
      if (!initialize) throw new Error("No session.");
      const id = ownId();
      const answer = new Promise<JSONRPCMessage>((resolve) => { own.set(id, resolve); });
      const session = starting = await connect();
      let timer: NodeJS.Timeout | undefined;
      // One time limit for all steps. The close below then stops the request that hangs.
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No answer.")), restartMs); });
      const start = async () => {
        await session.send({ ...initialize, id } as JSONRPCMessage);
        if (!isJSONRPCResultResponse(await answer)) throw new Error("Refused.");
        if (ended) throw new Error("The relay stopped.");
        await session.send(INITIALIZED);
        // The client can close during each step. This session then has no use, and nothing goes to it.
        if (ended) throw new Error("The relay stopped.");
      };
      try { await Promise.race([start(), late]); } catch (error) { own.delete(id); await endSession(session); throw error; } finally { clearTimeout(timer); starting = undefined; }
      remote = session;
      await old.close();
      log("Warden started a new session.");
      // The answers of the old session cannot arrive any more. Warden keeps a request to the owner.
      for (const [id, { session: owner, cancelled }] of [...open]) if (owner === old) cancelled ? open.delete(id) : refuse(id, NO_ANSWER);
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
      if (ended) throw new Error("The relay stopped.");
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

  const deliver = async (message: JSONRPCMessage, state = { sent: false, cancelled: false }): Promise<void> => {
    const id = isJSONRPCRequest(message) ? message.id : undefined;
    try {
      if (id !== undefined && !isInitializeRequest(message)) await reach();
      const send = async () => {
        // Each wait before this line can see the end of the client or a cancellation.
        if (ended || state.cancelled) return;
        const session = remote!;
        if (id !== undefined) open.set(id, { session, cancelled: false });
        state.sent = true;
        try { await session.send(message); } catch (error) {
          if (isUnknownSession(error)) { state.sent = false; if (id !== undefined) open.delete(id); }
          throw error;
        }
      };
      const first = remote!;
      try { await send(); } catch (error) {
        if (isInitializeRequest(message) || !isUnknownSession(error) || state.cancelled) throw error;
        await restart(first);
        await send();
      }
    } catch (error) {
      // MCP: a cancelled request gets no answer.
      if (state.cancelled && id !== undefined) open.delete(id);
      if (ended || state.cancelled) return;
      const refused = error instanceof StreamableHTTPError && error.code === 401;
      log(refused ? "Warden does not accept the token." : "Warden did not answer.");
      // An answer that came before the error stands.
      if (id === undefined || state.sent && !open.has(id)) return;
      refuse(id, refused ? "Warden does not accept the token of this connection. Tell the owner."
        : `Warden cannot be reached now. ${state.sent ? "The call can have run. Check for a pending request before you send it again." : "The call did not run. Try again later."}`);
    }
  };

  let order: Promise<unknown> = Promise.resolve();
  const closed = new Promise<void>((resolve) => {
    const end = () => { ended = true; resolve(); };
    local.onclose = end;
    stop?.addEventListener("abort", end, { once: true });
    if (stop?.aborted) end();
  });
  local.onerror = () => log("The client sent a message that is not valid.");
  local.onmessage = (message) => {
    if (isInitializeRequest(message)) {
      initialize = message;
      order = (async () => { const old = remote; remote = await connect(); await old?.close(); await deliver(message); })().catch(() => log("The session did not start."));
      return;
    }
    if (isJSONRPCNotification(message) && message.method === "notifications/cancelled") {
      const cancelledId = (message.params as { requestId?: RequestId } | undefined)?.requestId ?? "";
      const request = active.get(cancelledId);
      if (request) request.cancelled = true;
      // The POST of a request can be over before its answer, so this mark stays until the answer comes.
      const waiting = open.get(cancelledId);
      if (waiting) waiting.cancelled = true;
      // The request did not leave the relay, and now it never does. Warden has nothing to cancel.
      if (request && !request.sent) return;
    }
    const state = { sent: false, cancelled: false };
    const id = isJSONRPCRequest(message) ? message.id : undefined;
    if (id !== undefined) active.set(id, state);
    // Every message waits for the initialize, and then for no other message: a call can wait for the owner.
    void order.then(() => ended || state.cancelled ? undefined : remote ? deliver(message, state) : id !== undefined ? refuse(id, "Send initialize first.") : undefined)
      .finally(() => { if (id !== undefined && active.get(id) === state) active.delete(id); });
  };
  await local.start();
  await closed;
  // A session that starts now learns that the relay stopped, and it ends itself. One that hangs is closed.
  await within(Promise.all([order, restarting?.catch(() => undefined)]), STOP_MS);
  if (starting) await endSession(starting);
  if (remote) await endSession(remote);
  await local.close();
}
