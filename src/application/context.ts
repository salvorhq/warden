import type { AgentRow } from "../agents.js";
import type { Approver } from "../types.js";

/** One tool call of one agent. The transport builds it. */
export interface CallContext {
  agent: AgentRow;
  approver: Approver;
  signal?: AbortSignal;
  /** false: the transport cannot keep a call open for the owner's answer, such as one stateless HTTP request. */
  hold?: boolean;
  /**
   * false: a call that changes something returns its pending request at once. It opens no form and it does not wait for the
   * owner, because a client can stop a long call and then lose the request ID (HAR-125). Self-hosted MCP sessions set it.
   */
  changesWait?: boolean;
  /**
   * The start of a call that asks several sources in turn, in milliseconds on the clock of the lifecycle. All sources then share
   * one sync_wait_seconds. Absent: the call asks one source.
   */
  startedAt?: number;
  /**
   * The end of the short hold (src/approval-hold.ts), in milliseconds on performance.now(). A call that would return its pending request
   * at once waits for the owner until then. All sources of one call share it. Absent: such a call returns at once. Self-hosted MCP sessions set it.
   */
  holdUntil?: number;
  /** The tool and the arguments of a read as the agent gave them, without the purpose and the task ID (Call.ask). Absent: no reuse of a waiting read. */
  readIdentity?: string;
  isAuthorized?: () => boolean;
  /**
   * The size in bytes of the final MCP response with this answer: the request ID of the call and the transport frame
   * count too. A source with a response limit measures its answer before it claims an approval.
   */
  replyBytes?: ReplyBytes;
  /** The most bytes of `replyBytes` for a source with no limit of its own, when its answer is a part of an answer that has one. */
  replyLimit?: number;
  /**
   * The answer is a part of a combined answer of several sources. A source that has its data ready hands over its delivery
   * and waits. All deliveries then run one after the other with no wait between them, so each one reads the current rules
   * right before the combined answer leaves. Absent: the source delivers at once.
   */
  together?: <R extends object>(held: HeldDelivery<R>) => Promise<R>;
  /** The most candidates that this source can put into a combined answer now. Read it inside the delivery. Absent: the limit of one answer. */
  maxCandidates?: () => number;
  /** The transport must answer without the request ID of the client. The call throws a ReplySpaceError after it. */
  replyRefused?: () => void;
}
/** One delivery that waits for the other sources of a combined answer. */
export interface HeldDelivery<R extends object> {
  /** The delivery transaction: the current rules, the claim and the audit entry. It is synchronous. */
  deliver(): R;
  /** The answer that deliver() would give now. It changes nothing. A later source uses it to measure its own room. */
  preview(): R;
  /** The largest refusal that this source can still give, with the short form of its request. It must always have room. */
  floor: R;
  /** The answer can hold candidates, which share one limit with those of the other sources. */
  clarifies: boolean;
}
/** The answer is the one that the tool handler returns, before its presentation. */
export type ReplyBytes = (response: object) => number;

/** The same call, when a layer above the source puts the answer into a larger one. `shape` makes that larger answer. */
export function shapedReply<R extends object>(ctx: CallContext, shape: (response: R) => object, fallback?: ReplyBytes): CallContext {
  const measure = ctx.replyBytes ?? fallback;
  return measure ? { ...ctx, replyBytes: (response) => measure(shape(response as R)) } : ctx;
}

/** An answer is over the response limit. The transaction of the call rolls back, so nothing is delivered. */
export class ReplyTooLargeError extends Error {}
/** The request ID leaves no room for the smallest answer. The message names no data. */
export class ReplySpaceError extends Error {
  constructor() { super("The request ID is too long."); }
}
/** The first step of a call with a response limit, before any read or any request to the owner. `bytes`: the size with its longest refusal. */
export function assertReplySpace(ctx: CallContext, bytes: number, limit: number): void {
  if (bytes <= limit) return;
  ctx.replyRefused?.();
  throw new ReplySpaceError();
}

export function assertAuthorized(ctx: CallContext): void {
  if (ctx.signal?.aborted || ctx.isAuthorized?.() === false) throw new Error("The call is no longer authorized");
}

/**
 * The approval path of this call. Every request is in the owner's queue, so a path always exists. The client adds a form when it
 * supports forms. Without a form, an agent with chat approval (an explicit choice of the owner) asks in its chat.
 */
export function approvalPath(ctx: CallContext): "elicitation" | "chat" | "owner" {
  if (ctx.approver.path === "elicitation") return "elicitation";
  return ctx.approver.path === "chat" && ctx.agent.chat_approval ? "chat" : "owner";
}

/** The approval path of a change. Without a wait, only the owner's own answer in Warden counts. */
export const changePath = (ctx: CallContext): ReturnType<typeof approvalPath> => ctx.changesWait === false ? "owner" : approvalPath(ctx);
/** The form as a place for the owner's answer to a change, for a refusal text. Without a wait, a change shows no form. */
export const changeFormWords = (ctx: CallContext): string => ctx.changesWait === false ? "" : " or in a form";

/** True for an approval that can still deliver. "approved_always" stays valid for old rows. No code writes it. */
export const approved = (state: string): boolean => state === "approved_once" || state === "approved_always";
export const textWithin = (value: unknown, max: number): boolean => typeof value === "string" && value.trim().length > 0 && value.length <= max;
export const intWithin = (value: unknown, max: number): boolean => typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= max;
