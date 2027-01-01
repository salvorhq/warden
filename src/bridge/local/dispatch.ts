/**
 * The dispatcher of the local bridge. The order is fixed: the static read-only list, the arguments, the deadline, the
 * pause switch and the chat policy. Only then does it touch the WhatsApp reader or Beeper (./beeper.ts). The pause switch and the policy decide
 * again after each wait, before the reader gets the request and before an answer leaves. The deadline decides after the
 * policy, as the last step before the reader. A pause during a request ends it, also when the owner resumed since. An
 * answer that fails holds a fixed code and nothing else.
 * A Beeper write is different after its one call to Beeper began: no deadline and no pause hides its result, because Beeper can have
 * the message already. An answer without a known result says so, and it can never be tried again.
 */
import { chatOfMessage, type ChatRef, type DigestEntry, type Message } from "../../messages/types.js";
import { parseBeeperChat } from "../../beeper/uri.js";
import { BEEPER_CAPABILITY, BEEPER_WRITE_CAPABILITY, isBeeperWrite, type BeeperDraftReceipt, type BeeperOperation, type BeeperResult, type BeeperSent, type BeeperWriteOperation } from "../beeper-contract.js";
import { BRIDGE_ERRORS, BridgeError, NEGOTIATED_LIMITS, type BridgeErrorCode, type NegotiatedLimits, type ProviderCapability, type RpcResponse } from "../protocol.js";
import { encodeMessage, parseBeeperOperation, parseOperation, remainingMs, utf8Bytes, validateBeeperResult, validateWhatsAppResult, type RequestEnvelope } from "../validate.js";
import { WHATSAPP_CAPABILITY, type WhatsAppOperation, type WhatsAppResult } from "../whatsapp-contract.js";
import { readBeeper, writeBeeper, type BeeperLocal } from "./beeper.js";
import { permits, watchPause, type ChatPolicy, type LocalAccess } from "./policy.js";
import { readAttachment, type OperationRun, type WhatsAppLocal } from "./whatsapp.js";

export interface DispatchDeps {
  whatsapp: WhatsAppLocal;
  /** Absent: this process has no Beeper. */
  beeper?: BeeperLocal | undefined;
  access: LocalAccess;
  /** The wall clock for the absolute deadline. */
  now?: () => number;
}

/** The codes that tell the result of a write that began. */
const WRITE_RESULTS: ReadonlySet<BridgeErrorCode> = new Set(["WRITE_REFUSED", "DRAFT_EXISTS", "SEND_OUTCOME_UNKNOWN", "DRAFT_OUTCOME_UNKNOWN"]);

/** The largest result that this write can have. A message ID has at most 500 characters, each with at most 3 bytes in JSON. */
function largestResult(args: BeeperWriteOperation): BeeperDraftReceipt | BeeperSent {
  const hash = "0".repeat(64);
  return args.op === "createDraft" ? { chat: args.chat, accountId: parseBeeperChat(args.chat)!.account, hasDraft: true, draftFingerprint: hash, participantsHash: hash }
    : { sent: true, chat: args.chat, messageId: "\uffff".repeat(500) };
}

export function errorMessage(id: string, code: BridgeErrorCode): string {
  return encodeMessage({ v: 1, type: "rpc_response", id, ok: false, error: { code, retryable: BRIDGE_ERRORS[code] } } satisfies RpcResponse);
}

export class Dispatcher {
  constructor(private readonly deps: DispatchDeps) {}

  /** What this Mac can serve now, with the newest version of Beeper (announcedCapabilities in ../validate.ts). A Mac without the WhatsApp reader whose owner connected Beeper, now or before, never serves WhatsApp. While the owner has the Beeper writes off on this Mac, Beeper is the read-only version, which every server with Beeper knows. */
  get capabilities(): readonly ProviderCapability[] {
    const { whatsapp, beeper } = this.deps;
    const beeperOnly = beeper?.used() === true && whatsapp.setUp?.() === false;
    const connection = beeper?.serving() ?? null;
    return [...(beeperOnly ? [] : [WHATSAPP_CAPABILITY]), ...(connection === null ? [] : [{ ...(beeper!.writesOn() ? BEEPER_WRITE_CAPABILITY : BEEPER_CAPABILITY), connection }])];
  }

  /** The encoded answer to one request. It never throws. The caller stops it with `stop`. `limits`: those of the handshake. `beeperVersion`: the version of Beeper in the hello. Without it, Beeper is read-only. */
  async handle(request: RequestEnvelope, stop: AbortSignal, limits: Pick<NegotiatedLimits, "maxMessageBytes" | "maxAttachmentBytes"> = NEGOTIATED_LIMITS, beeperVersion: number = BEEPER_CAPABILITY.version): Promise<string> {
    const accepted = performance.now();
    const paused = watchPause(this.deps.access);
    const open = () => { if (paused()) throw new BridgeError("BRIDGE_PAUSED"); };
    const policy = (): ChatPolicy => { open(); return this.deps.access.policy(); };
    /** The write whose call to Beeper began. */
    let write: "createDraft" | "sendDraft" | "sendMessage" | undefined;
    try {
      const beeper = request.provider === BEEPER_CAPABILITY.provider ? parseBeeperOperation(request.tool, request.args).args : null;
      const whatsapp = beeper ? null : parseOperation(request.provider, request.tool, request.args).args;
      const args = (beeper ?? whatsapp)!;
      if (beeper && isBeeperWrite(beeper) && beeperVersion < BEEPER_WRITE_CAPABILITY.version) throw new BridgeError("FORBIDDEN_OPERATION");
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
        const response = (result: WhatsAppResult | BeeperResult): RpcResponse => ({ v: 1, type: "rpc_response", id: request.id, ok: true, result });
        const room = (result: WhatsAppResult) => limits.maxMessageBytes - utf8Bytes(JSON.stringify(response(result)));
        // After the write, a limit of the server must not hide its result. So an answer that could be too large stops the write before it begins.
        if (beeper && isBeeperWrite(beeper)) encodeMessage(response(largestResult(beeper)), limits.maxMessageBytes);
        const result = await untilAborted<WhatsAppResult | BeeperResult>(signal, () => beeper ? this.beeper(beeper, signal, () => { check(); open(); }, beeperVersion, (op) => { write = op; }) : this.run(whatsapp!, { signal, left, check, within, room, maxAttachmentBytes: limits.maxAttachmentBytes }, policy), () => write !== undefined);
        const text = encodeMessage(response(result), limits.maxMessageBytes);
        if (!write) check();
        return text;
      } finally { clearTimeout(timer); }
    } catch (error) {
      // Any other error comes from the reader or the extractor. Its text can hold a path or a name, so it stays here.
      const code = error instanceof BridgeError ? error.code : "SOURCE_UNAVAILABLE";
      return errorMessage(request.id, !write || WRITE_RESULTS.has(code) ? code : write === "createDraft" ? "DRAFT_OUTCOME_UNKNOWN" : "SEND_OUTCOME_UNKNOWN");
    }
  }

  /** One Beeper operation. It checks the pause, the policy and the connection itself, before and after each call to Beeper. */
  private async beeper(args: BeeperOperation, signal: AbortSignal, check: () => void, version: number, began: (op: "createDraft" | "sendDraft" | "sendMessage") => void): Promise<BeeperResult> {
    check();
    if (!this.deps.beeper) throw new BridgeError("SOURCE_UNAVAILABLE");
    if (isBeeperWrite(args)) {
      const written = await writeBeeper(this.deps.beeper, args, { signal, check, now: this.deps.now ?? Date.now, began: () => began(args.op) });
      return validateBeeperResult(args, written);
    }
    const result = await readBeeper(this.deps.beeper, args, { signal, check }, version);
    check();
    return checked(() => validateBeeperResult(args, result));
  }

  /** `policy`: the chat policy now. It throws after a pause since the request arrived. */
  private async run(args: WhatsAppOperation, run: OperationRun, policy: () => ChatPolicy): Promise<WhatsAppResult> {
    const found = await this.read(args, run, policy);
    run.check();
    // The owner can change the policy or pause the bridge during the read.
    const result = allowed(args, found, policy());
    return checked(() => validateWhatsAppResult(args, result));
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

/** The result after its check. A result outside its request is a fault of the source, not of the protocol. */
function checked<T>(validate: () => T): T {
  try { return validate(); }
  catch (error) {
    if (error instanceof BridgeError && error.code === "PAYLOAD_TOO_LARGE") throw error;
    throw new BridgeError("SOURCE_UNAVAILABLE");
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

/** The reader cannot stop a query, so a late answer is dropped here. `begun`: a write began, so its own result is the answer. The signal ends its call too. */
async function untilAborted<T>(signal: AbortSignal, work: () => Promise<T>, begun: () => boolean): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => { abort = () => { if (!begun()) reject(signal.reason as Error); }; });
  signal.addEventListener("abort", abort, { once: true });
  try { return await Promise.race([work(), stopped]); }
  finally { signal.removeEventListener("abort", abort); }
}
