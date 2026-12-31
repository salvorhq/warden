/**
 * The wire protocol between Hosted Warden and the local bridge on the owner's Mac: message types, limits, error codes
 * and close codes. This file is portable. It has no Node module, no socket and no state, so the hosted entry can load
 * it. The validators are in ./validate.ts. The operations are in ./whatsapp-contract.ts and ./beeper-contract.ts.
 */
import type { BeeperArgs, BeeperResult, BeeperTool } from "./beeper-contract.js";
import type { WhatsAppArgs, WhatsAppResult, WhatsAppTool } from "./whatsapp-contract.js";

export const BRIDGE_PROTOCOL_VERSION = 1;
/** The path of the WebSocket route and of the device revocation route on the Hosted Warden origin. */
export const BRIDGE_WS_PATH = "/bridge/v1/ws";
export const BRIDGE_DISCONNECT_PATH = "/bridge/v1/disconnect";
/**
 * The header of the 101 response with the providers that the server accepts in hello (BRIDGE_PROVIDERS in ./validate.ts). An
 * earlier server does not send it, and an earlier Mac ignores it.
 */
export const BRIDGE_PROVIDERS_HEADER = "warden-bridge-providers";

/** Every byte limit counts encoded UTF-8 bytes, never the length of a JavaScript string. */
export const BRIDGE_LIMITS = Object.freeze({
  /** hello and hello_ack. */
  maxHandshakeBytes: 8_192,
  maxRequestBytes: 245_760,
  /** The shortest WhatsApp request: listChats with a deadline of 13 digits. The server can set no lower request limit. */
  minRequestBytes: 188,
  /** Any complete WebSocket message. */
  maxMessageBytes: 1_048_576,
  /** The raw bytes of one attachment. */
  maxAttachmentBytes: 524_288,
  /** 4 * ceil(maxAttachmentBytes / 3). */
  maxAttachmentBase64: 699_052,
  /** A message or digest result, before the MCP answer repeats it as text and as structured content. */
  maxResultBytes: 458_752,
  /** The final WhatsApp MCP response, with its JSON-RPC envelope and SSE frame. */
  maxMcpResponseBytes: 1_048_576,
  maxInflight: 4,
  heartbeatMs: 30_000,
  deadPeerMs: 90_000,
  /** The Mac sends hello, and the server answers it, within this time. */
  helloMs: 5_000,
  /** The clock tolerance of the absolute deadline of a request. The end of a Beeper approval has none. */
  deadlineSkewMs: 5_000,
  maxProviders: 16,
  maxTools: 32,
  maxLabelChars: 64,
});

/** The longest time of one request. */
export const BRIDGE_TIMEOUTS = Object.freeze({ rpcMs: 15_000, textMs: 30_000, audioMs: 135_000 });

export const BRIDGE_CLOSE = Object.freeze({
  normal: 1000, protocol: 1002, tooLarge: 1009, serverFailure: 1011,
  replaced: 4000, revoked: 4001, unsupportedVersion: 4002, paused: 4003,
} as const);

/** Each error code, and whether the caller can try again. */
export const BRIDGE_ERRORS = Object.freeze({
  INVALID_REQUEST: false,
  UNSUPPORTED_VERSION: false,
  FORBIDDEN_OPERATION: false,
  LOCAL_POLICY_DENIED: false,
  BRIDGE_PAUSED: false,
  BRIDGE_OFFLINE: true,
  BRIDGE_REVOKED: false,
  BRIDGE_REPLACED: false,
  BRIDGE_RESTARTED: true,
  BRIDGE_BUSY: true,
  DEADLINE_EXCEEDED: true,
  SOURCE_UNAVAILABLE: true,
  PAYLOAD_TOO_LARGE: false,
  ATTACHMENT_TOO_LARGE: false,
  PROTOCOL_ERROR: false,
  // The codes of a Beeper write. Only a connection with beeper/3 can give them. None can be tried again with the same approval.
  /** The chat has a draft already. Nothing changed. */
  DRAFT_EXISTS: false,
  /** The draft is gone, or it is another one now. Nothing was sent. */
  DRAFT_CHANGED: false,
  /** The people in the chat are not the ones of the approval. Nothing was sent. */
  PARTICIPANTS_CHANGED: false,
  /** Beeper did not give each participant, so nobody can check who gets the message. Nothing was sent. */
  PARTICIPANTS_INCOMPLETE: false,
  /** The chat is a part of a merged chat, or nobody can write in it. Nothing was written. */
  CHAT_NOT_WRITABLE: false,
  APPROVAL_REQUIRED: false,
  APPROVAL_EXPIRED: false,
  CONTENT_HASH_MISMATCH: false,
  /** The Mac used this approval or this request ID already. */
  REPLAY_DETECTED: false,
  /** Beeper refused the write, or it got no request. Nothing was written, and the approval is used. */
  WRITE_REFUSED: false,
  /** Beeper can have sent the message. Never send it again. */
  SEND_OUTCOME_UNKNOWN: false,
  /** Beeper can have written the draft. */
  DRAFT_OUTCOME_UNKNOWN: false,
} as const);
export type BridgeErrorCode = keyof typeof BRIDGE_ERRORS;

/** An error with a fixed code. Its message is the code: never a path, an SQL error or the text of a reader error. */
export class BridgeError extends Error {
  readonly retryable: boolean;
  constructor(readonly code: BridgeErrorCode) {
    super(code);
    this.name = "BridgeError";
    this.retryable = BRIDGE_ERRORS[code];
  }
}

export interface ProviderCapability {
  readonly provider: string;
  readonly version: number;
  /** false only for beeper/3 (BEEPER_WRITE_CAPABILITY). */
  readonly readOnly: boolean;
  readonly tools: readonly string[];
  /** Beeper only, and always there: the connection of the owner on this Mac (./beeper-contract.ts). */
  readonly connection?: string | undefined;
}

export type BridgeMode = "pair" | "start";

export interface HelloMessage {
  v: 1;
  type: "hello";
  bridgeVersion: string;
  deviceLabel: string;
  mode: BridgeMode;
  /** Empty: the Mac serves nothing now, so the owner removed each provider of an earlier hello. */
  capabilities: ProviderCapability[];
}

export interface NegotiatedLimits {
  maxMessageBytes: number;
  maxRequestBytes: number;
  maxAttachmentBytes: number;
  maxInflight: number;
  heartbeatMs: number;
  deadPeerMs: number;
}

export interface HelloAckMessage {
  v: 1;
  type: "hello_ack";
  tenantId: string;
  deviceId: string;
  connectionId: string;
  limits: NegotiatedLimits;
}

export interface PingMessage { v: 1; type: "ping" }
export interface PongMessage { v: 1; type: "pong" }
/** The exact heartbeat strings. The Durable Object answers a ping without waking, so it compares the exact text. */
export const PING = '{"v":1,"type":"ping"}';
export const PONG = '{"v":1,"type":"pong"}';

/** The arguments belong to the tool: a request with another combination is not valid. */
export type RpcRequest = {
  [T in WhatsAppTool]: { v: 1; type: "rpc_request"; id: string; provider: "whatsapp"; tool: T; args: WhatsAppArgs<T>; deadlineMs: number }
}[WhatsAppTool] | {
  [T in BeeperTool]: { v: 1; type: "rpc_request"; id: string; provider: "beeper"; tool: T; args: BeeperArgs<T>; deadlineMs: number }
}[BeeperTool];

export interface RpcErrorBody { code: BridgeErrorCode; retryable: boolean }
export type RpcResponse =
  | { v: 1; type: "rpc_response"; id: string; ok: true; result: WhatsAppResult | BeeperResult }
  | { v: 1; type: "rpc_response"; id: string; ok: false; error: RpcErrorBody };

/** A message from the Mac, and a message from Hosted Warden. */
export type ClientMessage = HelloMessage | PingMessage | RpcResponse;
export type ServerMessage = HelloAckMessage | PongMessage | RpcRequest;

/** The limits that the server announces in hello_ack. */
export const NEGOTIATED_LIMITS: Readonly<NegotiatedLimits> = Object.freeze({
  maxMessageBytes: 1_048_576, maxRequestBytes: 245_760, maxAttachmentBytes: 524_288, maxInflight: 4, heartbeatMs: 30_000, deadPeerMs: 90_000,
});
