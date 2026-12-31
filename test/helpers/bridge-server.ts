/** A test-only stand-in for the bridge routes of Hosted Warden. It binds a free port of 127.0.0.1 only. */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import type { Connect } from "../../src/bridge/local/client.js";
import { BRIDGE_DISCONNECT_PATH, BRIDGE_PROVIDERS_HEADER, BRIDGE_WS_PATH, NEGOTIATED_LIMITS, PING, PONG, type HelloAckMessage, type HelloMessage, type NegotiatedLimits } from "../../src/bridge/protocol.js";
import { BRIDGE_PROVIDERS, decodeFrame, encodeMessage, encodeRequest, parseClientMessage, validateBeeperResult, validateWhatsAppResult, type ResponseEnvelope } from "../../src/bridge/validate.js";
import type { BeeperOperation, BeeperResults, BeeperTool } from "../../src/bridge/beeper-contract.js";
import type { WhatsAppOperation, WhatsAppResults, WhatsAppTool } from "../../src/bridge/whatsapp-contract.js";
import { DEVICE_ID, TENANT, TOKEN } from "./bridge.js";

export interface Peer { socket: WebSocket; hello: HelloMessage; request: IncomingMessage }

/** `providers`: the value of the provider header, for example of a server that knows only beeper/2. `old`: a server from before Beeper. It names no provider in the upgrade, and it refuses each hello with another provider. */
export async function bridgeServer(options: { old?: boolean; providers?: string; limits?: Partial<NegotiatedLimits>; ack?: Partial<HelloAckMessage> } = {}) {
  let token: string | null = TOKEN;
  let refuse: { status: number; headers?: Record<string, string> } | null = null;
  let pings = 0;
  const peers: Peer[] = [];
  const upgrades: IncomingMessage[] = [];
  const closes: number[] = [];
  const waiting = new Map<string, (response: ResponseEnvelope) => void>();
  const arrivals = new Set<() => void>();
  const wake = () => { for (const check of [...arrivals]) check(); };
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  if (!options.old) sockets.on("headers", (headers) => headers.push(`${BRIDGE_PROVIDERS_HEADER}: ${options.providers ?? BRIDGE_PROVIDERS}`));
  const http = createServer((req, res) => {
    const known = token !== null && req.headers.authorization === `Bearer ${token}`;
    if (req.method !== "POST" || req.url !== BRIDGE_DISCONNECT_PATH) { res.writeHead(404).end(); return; }
    if (refuse) { res.writeHead(refuse.status).end(); return; }
    if (known) { token = null; for (const peer of peers) peer.socket.close(4001); }
    res.writeHead(known ? 204 : 401).end();
  });
  http.on("upgrade", (req, socket, head) => {
    upgrades.push(req);
    wake();
    const status = refuse?.status ?? (req.url === BRIDGE_WS_PATH && token !== null && req.headers.authorization === `Bearer ${token}` ? 101 : 401);
    if (status !== 101) {
      const headers = Object.entries(refuse?.headers ?? {}).map(([k, v]) => `${k}: ${v}\r\n`).join("");
      socket.end(`HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Length: 0\r\n${headers}\r\n`);
      return;
    }
    sockets.handleUpgrade(req, socket, head, (ws) => {
      ws.on("close", (code) => { closes.push(code); wake(); });
      ws.on("message", (data, isBinary) => {
        const message = parseClientMessage(decodeFrame(data as Buffer, isBinary));
        if (message.type === "ping") { pings++; ws.send(PONG); wake(); }
        else if (message.type === "hello" && options.old && message.capabilities.some((c) => c.provider !== "whatsapp")) ws.close(1002);
        else if (message.type === "hello") {
          ws.send(encodeMessage({ v: 1, type: "hello_ack", tenantId: TENANT, deviceId: DEVICE_ID, connectionId: randomBytes(16).toString("hex"), limits: { ...NEGOTIATED_LIMITS, ...options.limits }, ...options.ack } satisfies HelloAckMessage));
          if (message.mode === "start") peers.push({ socket: ws, hello: message, request: req });
          wake();
        } else { waiting.get(message.response.id)?.(message.response); waiting.delete(message.response.id); }
      });
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;

  /** Waits until `ready` is true after some event of the server. */
  const until = (ready: () => boolean, ms = 5_000) => new Promise<void>((resolve, reject) => {
    const check = () => { if (!ready()) return; clearTimeout(timer); arrivals.delete(check); resolve(); };
    const timer = setTimeout(() => { arrivals.delete(check); reject(new Error("The bridge server saw no such event.")); }, ms);
    arrivals.add(check);
    check();
  });
  const send = (tool: WhatsAppTool, args: WhatsAppOperation, ms = 10_000) => {
    const id = randomBytes(16).toString("hex");
    const answer = new Promise<ResponseEnvelope>((resolve) => waiting.set(id, resolve));
    peers.at(-1)!.socket.send(encodeRequest({ id, provider: "whatsapp", tool, args, deadlineMs: Date.now() + ms } as Parameters<typeof encodeRequest>[0]));
    return { id, answer };
  };
  const sendBeeper = (tool: BeeperTool, args: BeeperOperation, ms = 10_000) => {
    const id = randomBytes(16).toString("hex");
    const answer = new Promise<ResponseEnvelope>((resolve) => waiting.set(id, resolve));
    peers.at(-1)!.socket.send(encodeRequest({ id, provider: "beeper", tool, args, deadlineMs: Date.now() + ms } as Parameters<typeof encodeRequest>[0]));
    return { id, answer };
  };
  return {
    port, peers, upgrades, closes, until, send, sendBeeper,
    async beeper<A extends BeeperOperation>(tool: BeeperTool, args: A): Promise<BeeperResults[A["op"]]> {
      const response = await sendBeeper(tool, args).answer;
      if (!response.ok) throw new Error(response.error.code);
      return validateBeeperResult(args, response.result);
    },
    get pings() { return pings; },
    set refuse(value: typeof refuse) { refuse = value; },
    /** The server knows the token again, as after a new pair. */
    restore() { token = TOKEN; },
    revoke() { token = null; for (const peer of peers) peer.socket.close(4001); },
    /** One request with its checked result. */
    async call<A extends WhatsAppOperation>(tool: WhatsAppTool, args: A): Promise<WhatsAppResults[A["op"]]> {
      const response = await send(tool, args).answer;
      if (!response.ok) throw new Error(response.error.code);
      return validateWhatsAppResult(args, response.result);
    },
    /** The product URL, sent to this server. Only the address changes. */
    connect: ((url, socketOptions) => new WebSocket(`ws://127.0.0.1:${port}${new URL(url).pathname}`, socketOptions)) as Connect,
    fetch: ((url: string | URL | Request, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${new URL(String(url)).pathname}`, init)) as typeof fetch,
    close: () => new Promise<void>((resolve) => { for (const socket of sockets.clients) socket.terminate(); http.closeAllConnections(); http.close(() => resolve()); }),
  };
}
export { PING };
