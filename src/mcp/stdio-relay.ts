import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isInitializeRequest, isJSONRPCErrorResponse, isJSONRPCNotification, isJSONRPCRequest, isJSONRPCResultResponse, type JSONRPCMessage, type RequestId } from "@modelcontextprotocol/sdk/types.js";
import { isTailnetIPv4 } from "../transports/listen.js";

/**
 * A relay between a local stdio client and the MCP address of a self-hosted Warden. It gives no approval, and it changes only
 * the IDs of the requests of Warden. It passes each notification of Warden on, also from the standalone GET stream.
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

const isEventStream = (response: Response): boolean => response.headers.get("content-type")?.split(";")[0]!.trim().toLowerCase() === "text/event-stream";

/** A request of the client. */
interface ClientCall {
  id: RequestId;
  /** The session that can have it. None: it did not leave the relay, or Warden refused it unread. */
  session?: StreamableHTTPClientTransport;
  /** The client has an answer or an error, or it cancelled the request. This is final: nothing goes to Warden or to the client after it. */
  done: boolean;
  /** Closes the POST and its response stream. */
  stream: AbortController;
}

/** Warden does not know the session. It refused the message before it read it, so the message can go again. */
const isUnknownSession = (error: unknown): boolean => error instanceof StreamableHTTPError && error.code === 404;

/** Resolves when the client closes its side, or when `stop` aborts. */
export async function runStdioRelay({ local, url, token, log, reconnect, restartMs = RESTART_MS }: StdioRelayOptions, stop?: AbortSignal): Promise<void> {
  let remote: StreamableHTTPClientTransport | undefined;
  let initialize: JSONRPCMessage | undefined;
  let restarting: Promise<void> | undefined;
  let ended = false;
  /** The requests of the client that are not done. */
  const calls = new Map<RequestId, ClientCall>();
  /**
   * The open requests of Warden, such as a form, by the ID that the client sees. Each session of Warden counts its IDs from zero,
   * so an answer to an old form could else answer another form of a new session. An answer goes only to the session that asked.
   */
  const asked = new Map<RequestId, { session: StreamableHTTPClientTransport; id: RequestId }>();
  /** The new session of a restart, until it takes the place of the old one. */
  let starting: StreamableHTTPClientTransport | undefined;

  const toClient = (message: JSONRPCMessage) => { if (!ended) void local.send(message).catch(() => log("The client does not read any more.")); };
  const newCall = (id: RequestId): ClientCall => {
    const call: ClientCall = { id, done: false, stream: new AbortController() };
    calls.set(id, call);
    return call;
  };
  const finish = (call: ClientCall) => { call.done = true; if (calls.get(call.id) === call) calls.delete(call.id); };
  const refuse = (call: ClientCall, message: string) => {
    if (call.done) return;
    finish(call);
    toClient({ jsonrpc: "2.0", id: call.id, error: { code: -32000, message } });
  };
  /** The session is over, so nobody waits for the answers to its requests. The client can close their forms. */
  const forgetAsked = (session: StreamableHTTPClientTransport) => {
    for (const [requestId, request] of [...asked]) if (request.session === session) {
      asked.delete(requestId);
      toClient({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId, reason: "The session of Warden ended." } });
    }
  };

  /** The open requests of the relay itself, in all sessions. Their answers do not reach the client. `signal`: the cancellation of the call that a ping is for. */
  const own = new Map<RequestId, { answered: (message: JSONRPCMessage) => void; signal?: AbortSignal }>();

  /**
   * The SDK gives a request back when its response stream starts, and it does not say which request a broken stream had. So the relay
   * watches each stream. When one ends with no answer, the client gets an error. The call is never sent again, because it can have run.
   * Warden gives its events no ID, so the SDK cannot continue such a stream.
   */
  const fetchWatched: typeof fetch = async (input, init) => {
    // An answer of the client to a request of Warden has an ID too, but no method. It is no call.
    const { id, method } = init?.method === "POST" && typeof init.body === "string" ? JSON.parse(init.body) as { id?: RequestId; method?: string } : {};
    const call = id === undefined || method === undefined ? undefined : calls.get(id);
    const signal = call?.stream.signal ?? (id === undefined ? undefined : own.get(id)?.signal);
    if (!signal) return fetchNoRedirect(input, init);
    const response = await fetchNoRedirect(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
    if (!response.body || !isEventStream(response)) return response;
    const check = () => {
      // A ping whose stream is over gets no answer any more.
      if (!call) return void own.delete(id!);
      if (ended || call.done) return;
      log("Warden did not answer.");
      refuse(call, NO_ANSWER);
    };
    return new Response(watched(response.body, () => { setTimeout(check, LAST_BYTES_MS).unref(); }), { status: response.status, statusText: response.statusText, headers: response.headers });
  };

  /** The waits before a new try of the GET stream. */
  const initialMs = reconnect?.initialMs ?? 1000, maxMs = reconnect?.maxMs ?? 30_000, growth = 1.5;
  /** The SDK opens a GET stream again only after it was open one time. So the first GET of a session is tried here until Warden answers it. */
  const fetchFirstGet = async (input: Parameters<typeof fetch>[0], init: RequestInit): Promise<Response> => {
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetchNoRedirect(input, init);
        // Every other status is final: 404 starts a new session, and 405 means that there is no stream.
        if (response.status < 500 && response.status !== 408 && response.status !== 429) return response;
        await response.body?.cancel();
      } catch (error) { if (init.signal?.aborted) throw error; }
      await sleep(Math.min(initialMs * growth ** attempt, maxMs), undefined, init.signal ? { signal: init.signal } : {});
    }
  };

  const connect = async (): Promise<StreamableHTTPClientTransport> => {
    let firstGet = true;
    const session = new StreamableHTTPClientTransport(url, {
      fetch: (input, init) => {
        if (init?.method !== "GET" || !firstGet) return fetchWatched(input, init);
        firstGet = false;
        return fetchFirstGet(input, init);
      },
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      // The GET stream comes back after a restart of Warden, however long it takes.
      reconnectionOptions: { initialReconnectionDelay: initialMs, maxReconnectionDelay: maxMs, reconnectionDelayGrowFactor: growth, maxRetries: Number.MAX_SAFE_INTEGER },
    });
    session.onmessage = (message) => {
      if (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) {
        if (isJSONRPCResultResponse(message) && typeof message.result.protocolVersion === "string") session.setProtocolVersion(message.result.protocolVersion);
        const answered = message.id === undefined ? undefined : own.get(message.id);
        if (answered) { own.delete(message.id!); return answered.answered(message); }
        if (message.id !== undefined) {
          const call = calls.get(message.id);
          // MCP: a cancelled request gets no answer. One that is not here is cancelled, or it has its answer or its error already.
          if (call?.session !== session) return;
          finish(call);
        }
      } else if (isJSONRPCRequest(message)) {
        // A session that ended can still have a message on its way.
        if (session !== remote && session !== starting) return;
        const requestId = ownId();
        asked.set(requestId, { session, id: message.id });
        return toClient({ ...message, id: requestId });
      } else if (message.method === "notifications/cancelled") {
        const id = (message.params as { requestId?: RequestId } | undefined)?.requestId;
        const requestId = [...asked].find(([, request]) => request.session === session && request.id === id)?.[0];
        // The client does not have this request, or it answered it.
        if (requestId === undefined) return;
        asked.delete(requestId);
        return toClient({ ...message, params: { ...message.params, requestId } });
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
      const answer = new Promise<JSONRPCMessage>((resolve) => { own.set(id, { answered: resolve }); });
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
      try { await Promise.race([start(), late]); } catch (error) { own.delete(id); forgetAsked(session); await endSession(session); throw error; } finally { clearTimeout(timer); starting = undefined; }
      remote = session;
      forgetAsked(old);
      await old.close();
      log("Warden started a new session.");
      // The answers of the old session cannot arrive any more. Warden keeps a request to the owner.
      for (const call of [...calls.values()]) if (call.session === old) refuse(call, NO_ANSWER);
      toClient(LIST_CHANGED);
    })().finally(() => { restarting = undefined; });
  };

  /**
   * A ping before each request finds a restart, or a connection that Warden closed. A ping can go again. A call cannot,
   * because nobody knows if Warden started it. When the client cancels the call, its ping ends too.
   */
  const reach = async (call: ClientCall): Promise<void> => {
    for (let attempt = 0; ; attempt++) {
      await restarting?.catch(() => undefined);
      if (ended) throw new Error("The relay stopped.");
      if (call.done) throw new Error("The call is over.");
      const session = remote!;
      const ping = ownId();
      own.set(ping, { answered: () => undefined, signal: call.stream.signal });
      try { return await session.send({ jsonrpc: "2.0", id: ping, method: "ping" }); } catch (error) {
        own.delete(ping);
        if (call.done) throw error;
        if (error instanceof StreamableHTTPError && !isUnknownSession(error) || attempt >= RETRY_MS.length) throw error;
        if (isUnknownSession(error)) try { return await restart(session); } catch { /* The next ping tries again. */ }
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS[attempt]));
      }
    }
  };

  const deliver = async (message: JSONRPCMessage, call?: ClientCall): Promise<void> => {
    try {
      if (call && !isInitializeRequest(message)) await reach(call);
      const send = async () => {
        // Each wait before this line can see the end of the client, a cancellation, or the error of the call.
        if (ended || call?.done) return;
        const session = remote!;
        if (call) call.session = session;
        try { await session.send(message); } catch (error) {
          if (call && isUnknownSession(error)) call.session = undefined;
          throw error;
        }
      };
      const first = remote!;
      try { await send(); } catch (error) {
        if (isInitializeRequest(message) || !isUnknownSession(error) || call?.done) throw error;
        await restart(first);
        await send();
      }
    } catch (error) {
      // MCP: a cancelled request gets no answer. An answer that came before the error stands.
      if (ended || call?.done) return;
      const refused = error instanceof StreamableHTTPError && error.code === 401;
      log(refused ? "Warden does not accept the token." : "Warden did not answer.");
      if (call) refuse(call, refused ? "Warden does not accept the token of this connection. Tell the owner."
        : `Warden cannot be reached now. ${call.session ? "The call can have run. Check for a pending request before you send it again." : "The call did not run. Try again later."}`);
    }
  };

  /** Sends an answer of the client to the session that asked, one time. It never goes to another session. */
  const answer = (message: JSONRPCMessage, id: RequestId | undefined): void => {
    const request = id === undefined ? undefined : asked.get(id);
    if (!request) return log("An answer of the client had no open request.");
    asked.delete(id!);
    void request.session.send({ ...message, id: request.id } as JSONRPCMessage).catch(() => log("Warden did not take an answer of the client."));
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
      order = (async () => { const old = remote; remote = await connect(); if (old) { forgetAsked(old); await old.close(); } await deliver(message, isJSONRPCRequest(message) ? newCall(message.id) : undefined); })().catch(() => log("The session did not start."));
      return;
    }
    if (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) return answer(message, message.id);
    if (isJSONRPCNotification(message) && message.method === "notifications/cancelled") {
      const cancelled = calls.get((message.params as { requestId?: RequestId } | undefined)?.requestId ?? "");
      if (cancelled) {
        finish(cancelled);
        // The request did not leave the relay, and now it never does. Warden has nothing to cancel. An open ping for it ends.
        if (!cancelled.session) return cancelled.stream.abort();
        // Warden sends no answer to a cancelled request and can leave its stream open. So the relay closes it, after Warden got the cancellation.
        void order.then(() => within(deliver(message), STOP_MS)).finally(() => cancelled.stream.abort());
        return;
      }
    }
    const call = isJSONRPCRequest(message) ? newCall(message.id) : undefined;
    // Every message waits for the initialize, and then for no other message: a call can wait for the owner.
    void order.then(() => ended || call?.done ? undefined : remote ? deliver(message, call) : call && refuse(call, "Send initialize first."));
  };
  await local.start();
  await closed;
  // A session that starts now learns that the relay stopped, and it ends itself. One that hangs is closed.
  await within(Promise.all([order, restarting?.catch(() => undefined)]), STOP_MS);
  if (starting) await endSession(starting);
  if (remote) await endSession(remote);
  await local.close();
}
