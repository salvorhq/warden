/**
 * The optional WhatsApp bridge of a hosted context (TenantPorts.whatsappBridge). The hosted repository implements it
 * over the WebSocket of the owner's Mac. The core reads WhatsApp only through this port, and it never sees the socket.
 * It has no part of the local bridge (src/bridge/local/), so the hosted bundle can load it.
 */
import type { MessageSource } from "../messages/types.js";
import type { TextResult } from "./attachment-text.js";

/** The text of one attachment, made on the owner's Mac. The bytes stay there. */
export type BridgeAttachmentText = { name: string; type: string; size: number; text: TextResult } | { tooLarge: number } | null;

export interface HostedWhatsAppBridge {
  /**
   * Its methods fail with a SourceUnavailableError or a BridgeError (src/bridge/protocol.ts). The code of a BridgeError
   * selects the fixed text for the agent, also when it is the `cause` of a SourceUnavailableError.
   */
  readonly source: MessageSource;
  /** The device of this context: 32 lowercase hexadecimal characters. Each pair gives a new ID, so it also names the pair. */
  readonly deviceId: string;
  /** The largest attachment in bytes. The core never asks for more than BRIDGE_LIMITS.maxAttachmentBytes. */
  readonly maxAttachmentBytes: number;
  /** A device is paired. It stays true while the Mac is offline. No request to the Mac. */
  paired(): boolean;
  /** This device is still the paired one: not revoked and not replaced by a new pair. It stays true while the Mac is offline. */
  current(): boolean;
  attachmentText(message: string, item: number, maxBytes: number): Promise<BridgeAttachmentText>;
}
