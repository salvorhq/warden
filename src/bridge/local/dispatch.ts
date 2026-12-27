/**
 * The dispatcher of the local bridge. The order is fixed: the static read-only list, the arguments, the deadline, the
 * pause switch and the chat policy. Only then does it touch the WhatsApp reader. The pause switch and the policy decide
 * again after each wait, before the reader gets the request and before an answer leaves. The deadline decides after the
 * policy, as the last step before the reader. A pause during a request ends it, also when the owner resumed since. An
 * answer that fails holds a fixed code and nothing else.
 */
import { chatOfMessage, type ChatRef, type DigestEntry, type Message } from "../../messages/types.js";
import { BRIDGE_ERRORS, BridgeError, NEGOTIATED_LIMITS, type BridgeErrorCode, type NegotiatedLimits, type ProviderCapability, type RpcResponse } from "../protocol.js";
import { encodeMessage, parseOperation, remainingMs, utf8Bytes, validateWhatsAppResult, type RequestEnvelope } from "../validate.js";
import { WHATSAPP_CAPABILITY, type WhatsAppOperation, type WhatsAppResult } from "../whatsapp-contract.js";
import { permits, watchPause, type ChatPolicy, type LocalAccess } from "./policy.js";
import { readAttachment, type OperationRun, type WhatsAppLocal } from "./whatsapp.js";

export interface DispatchDeps {
  whatsapp: WhatsAppLocal;
  access: LocalAccess;
  /** The wall clock for the absolute deadline. */
  now?: () => number;
}

export function errorMessage(id: string, code: BridgeErrorCode): string {
  return encodeMessage({ v: 1, type: "rpc_response", id, ok: false, error: { code, retryable: BRIDGE_ERRORS[code] } } satisfies RpcResponse);
}

export class Dispatcher {
  readonly capabilities: readonly ProviderCapability[] = [WHATSAPP_CAPABILITY];
  constructor(private readonly deps: DispatchDeps) {}

  /** The encoded answer to one request. It never throws. The caller stops it with `stop`. `limits`: those of the handshake. */
  async handle(request: RequestEnvelope, stop: AbortSignal, limits: Pick<NegotiatedLimits, "maxMessageBytes" | "maxAttachmentBytes"> = NEGOTIATED_LIMITS): Promise<string> {
    const accepted = performance.now();
    const paused = watchPause(this.deps.access);
    const policy = (): ChatPolicy => { if (paused()) throw new BridgeError("BRIDGE_PAUSED"); return this.deps.access.policy(); };
    try {
      const { args } = parseOperation(request.provider, request.tool, request.args);
      const ms = remainingMs(args, request.deadlineMs, (this.deps.now ?? Date.now)());
      let end = accepted + ms;
      const deadline = new AbortController();
      const start = () => setTimeout(() => deadline.abort(new BridgeError("DEADLINE_EXCEEDED")), Math.max(end - performance.now(), 0));
      let timer = start();
      try {
        const signal = AbortSignal.any([stop, deadline.signal]);
        const left = () => end - performance.now();
        // The timer cancels a wait. A busy process runs it late, so the clock decides at each step.
        const check = () => { signal.throwIfAborted(); if (left() <= 0) throw new BridgeError("DEADLINE_EXCEEDED"); };
        const within = (total: number) => { end = Math.min(end, accepted + total); clearTimeout(timer); timer = start(); check(); };
        const response = (result: WhatsAppResult): RpcResponse => ({ v: 1, type: "rpc_response", id: request.id, ok: true, result });
        const room = (result: WhatsAppResult) => limits.maxMessageBytes - utf8Bytes(JSON.stringify(response(result)));
        const result = await untilAborted(signal, () => this.run(args, { signal, left, check, within, room, maxAttachmentBytes: limits.maxAttachmentBytes }, policy));
        const text = encodeMessage(response(result), limits.maxMessageBytes);
        check();
        return text;
      } finally { clearTimeout(timer); }
    } catch (error) {
      // Any other error comes from the reader or the extractor. Its text can hold a path or a name, so it stays here.
      return errorMessage(request.id, error instanceof BridgeError ? error.code : "SOURCE_UNAVAILABLE");
    }
  }

  /** `policy`: the chat policy now. It throws after a pause since the request arrived. */
  private async run(args: WhatsAppOperation, run: OperationRun, policy: () => ChatPolicy): Promise<WhatsAppResult> {
    const found = await this.read(args, run, policy);
    run.check();
    // The owner can change the policy or pause the bridge during the read.
    const result = allowed(args, found, policy());
    try { return validateWhatsAppResult(args, result); }
    catch (error) {
      if (error instanceof BridgeError && error.code === "PAYLOAD_TOO_LARGE") throw error;
      throw new BridgeError("SOURCE_UNAVAILABLE");
    }
  }

  /** Waits for the reader. The owner can pause the bridge or change the policy during the wait, so the caller asks the policy again. */
  private async ready(run: OperationRun): Promise<void> {
    run.check();
    const available = await this.deps.whatsapp.source.available();
    run.check();
    if (!available) throw new BridgeError("SOURCE_UNAVAILABLE");
  }

  /** Each scope comes from the policy two times: before the wait, so a denied request never touches the reader, and right before the read. The policy can take time, so the deadline is checked after it. */
  private async read(args: WhatsAppOperation, run: OperationRun, policy: () => ChatPolicy): Promise<WhatsAppResult> {
    const { source } = this.deps.whatsapp;
    const permitted = (chats: readonly string[]) => { const now = policy(); return chats.filter((chat) => permits(now, chat)); };
    const direct = (chat: string) => { if (!permits(policy(), chat)) throw new BridgeError("LOCAL_POLICY_DENIED"); };
    switch (args.op) {
      case "listChats":
        policy();
        await this.ready(run);
        policy();
        run.check();
        return source.listChats({ includeArchived: args.includeArchived });
      case "search": {
        if (!permitted(args.filter.chats).length) return [];
        await this.ready(run);
        const chats = permitted(args.filter.chats);
        if (!chats.length) return [];
        run.check();
        return source.search({ ...args.filter, chats });
      }
      case "read":
        direct(args.chat);
        await this.ready(run);
        direct(args.chat);
        run.check();
        return source.read(args.chat, args.range);
      case "since": {
        if (!permitted(args.chats).length) return [];
        await this.ready(run);
        const chats = permitted(args.chats);
        if (!chats.length) return [];
        run.check();
        return source.since(args.time, { includeArchived: args.includeArchived, perChat: args.perChat, chats });
      }
      case "attachment": {
        const chat = chatOfMessage(args.message)!;
        direct(chat);
        await this.ready(run);
        direct(chat);
        run.check();
        return readAttachment(this.deps.whatsapp, args, run);
      }
      default: return args satisfies never;
    }
  }
}

/** The part of a result that the policy permits now. A list loses the denied chats. A direct read fails. */
function allowed(args: WhatsAppOperation, result: WhatsAppResult, policy: ChatPolicy): WhatsAppResult {
  switch (args.op) {
    case "listChats": return (result as ChatRef[]).filter((chat) => permits(policy, chat.uri));
    case "search": return (result as Message[]).filter((message) => permits(policy, message.chat));
    case "since": return (result as DigestEntry[]).filter((entry) => permits(policy, entry.chat.uri));
    case "read": if (!permits(policy, args.chat)) throw new BridgeError("LOCAL_POLICY_DENIED"); return result;
    case "attachment": if (!permits(policy, chatOfMessage(args.message)!)) throw new BridgeError("LOCAL_POLICY_DENIED"); return result;
  }
}

/** The reader cannot stop a query, so a late answer is dropped here. */
async function untilAborted<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => { abort = () => reject(signal.reason as Error); });
  signal.addEventListener("abort", abort, { once: true });
  try { return await Promise.race([work(), stopped]); }
  finally { signal.removeEventListener("abort", abort); }
}
