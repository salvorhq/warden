import type { AuditEntry } from "../audit.js";
import type { ClearRule, PendingItemRow, PendingRequest } from "../pending.js";
import type { WriteState } from "../executions.js";
import type { ApprovalItem, ItemAnswer, WardenResponse } from "../types.js";
import type { CallContext } from "./context.js";

/**
 * A connector is a value (refactor plan 3.7). It supplies its tools, the mapping from a call to the things that its policy judges,
 * its provider calls and its rendering. It holds no approval store, no audit log and no resolver. It reaches them only through
 * the Call that the lifecycle gives to each tool handler, so it cannot skip a claim, an audit entry or the purpose check.
 * There is no base class. A new connector is one module that builds this value and registers it.
 */
export interface Connector<Op = unknown> {
  /** The route key: the lifecycle stores it with each pending payload and finds the connector again by it. */
  readonly id: string;
  /** The `source` field of this connector's audit entries and write commands. The vault has none. */
  readonly source?: string;
  /**
   * True: this connector asks the lifecycle for the purpose check. False: Call.purpose() throws for this connector.
   * False for Notion and Granola: they use rules and approvals only (plan decision 9). A change needs a new decision.
   */
  readonly needsPurpose: boolean;
  /** The MCP tools of this connector. Each handler runs through Lifecycle.run, so it ends with a committed audit entry. */
  readonly tools: readonly ConnectorTool[];
  available(): boolean;
  /** The pending payload of this connector. The approval store keeps it as opaque JSON. */
  readonly payload: PayloadCodec<Op>;
  /** check_request and approve_request for a request of this connector. The answer has the check_request shape. */
  resume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<unknown>;
  /** The owner's side: the text for the local queue, and the current rules for an owner answer. */
  readonly owner: OwnerView<Op>;
}

export interface ConnectorTool {
  name: string;
  /** The transport checked the input shape (MCP input schema). The handler validates the values. */
  handler(ctx: CallContext, input: never): Promise<unknown>;
}

export interface PayloadCodec<Op> {
  /** The version of the payload that this connector writes now. */
  readonly version: number;
  /**
   * Reads a row from before the opaque payload: the `operation` column then held the connector's own JSON, or NULL.
   * Returns the payload when this connector wrote that row, else null. It must not claim a row of another connector.
   * `request`: the stored request, so a connector can check that its items fit the payload.
   */
  adopt(stored: unknown, request?: PendingRequest): Op | null;
  /**
   * Checks a new request before the lifecycle stores it. It throws when the approval items do not fit the payload,
   * such as a query approval that does not have its one generic item. Nothing is stored then.
   */
  check?(payload: Op, items: ApprovalItem[]): void;
  /**
   * Optional, for a payload that holds content, such as the text of a message: the same payload without the content. The store
   * keeps this form when no item of the request can be used any more: denied, withdrawn, expired or claimed. read() must accept it.
   * The store keeps null instead when read() cannot read the payload.
   * The content goes at the claim, before the provider call, and the purpose and the task ID stay. `finished` and `clear` take the
   * content only after the call. A connector uses only one of `clean`, `finished` and `clear`.
   */
  clean?(payload: Op): Op;
  /**
   * The payload that stays when the request is finished: denied, expired, withdrawn, or delivered with a final result. It must
   * hold no private content, and read() must accept it. The purpose and the task ID go too, as for `clear`.
   * Without `clean`, `finished` and `clear` the store keeps the full payload, as before.
   */
  finished?(payload: Op): unknown;
  /**
   * Only with `finished`, for a connector of reads. true: the delivery and the removal of the content are one step. When the
   * removal fails, or the content is still there after it, the whole delivery rolls back, no data leaves, and the request stays open. Absent: the next sweep removes the content.
   */
  readonly clearsWithDelivery?: true;
  /** Reads a payload that this connector wrote in the envelope. Returns null when it cannot read that version: the request then fails closed. */
  read(version: number, payload: unknown, request?: PendingRequest): Op | null;
  /**
   * Optional: what stays of a request after it is finished (PendingStore.clearFinished). The payload that stays must hold no
   * content, and read() must still take it, so that the finished request shows. Absent: the request stays as it is.
   */
  clear?: ClearRule;
}

export interface OwnerView<Op> {
  /**
   * What the owner list and `warden approval show` print. It must not hold private content that the prompt did not show.
   * One exception: the name of the list that a hosted Superlist read asks for. The prompt goes through the agent, so it has only the
   * ID. The owner view shows the name with the full ID while the request is open. The name goes when the request closes (`finished`).
   * `writeState`: the state of the provider call of this request. undefined: there is none.
   */
  summary(request: PendingRequest, op: Op, writeState?: () => WriteState | undefined): OwnerSummary;
  /**
   * The first step of an owner answer. It throws when `resource` names an item that this request cannot answer alone.
   * The lifecycle then checks the agent and the selection, records the answers and writes the audit entry, in one transaction.
   */
  review(request: PendingRequest, op: Op, answer: ItemAnswer, resource: string | undefined): OwnerReview;
  /**
   * Optional, for the approval page of the hosted profile: the names of the request, read again from the upstream with
   * the owner's token at render time. It writes nothing. null: nothing to add. A stored request holds no such name.
   * The read checks the current connector access first, and stops when `signal` aborts (the page deadline).
   */
  display?(request: PendingRequest, op: Op, signal?: AbortSignal): Promise<string | null>;
}

export interface OwnerReview {
  /** The pending items that the answer covers. */
  selected: PendingItemRow[];
  /** The answer for each selected item under the current rules. A current deny rule defeats "allow_once". */
  answers(): Record<string, ItemAnswer>;
  /** The connector's part of the "owner_decision" audit entry, and the counts for the caller. `changed`: the items that took the answer. */
  record(changed: string[], answers: Record<string, ItemAnswer>): {
    entry: Pick<AuditEntry, "question" | "items"> & Partial<Pick<AuditEntry, "source" | "args">>;
    result: { changed: number; denied: number };
  };
}

/**
 * The fields that connectors add to a check_request answer. It is empty here. Each connector module adds its own fields
 * by declaration merging, so a new connector needs no edit in this file.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface CheckFields {}
/** The answer of check_request and approve_request: the base answer, and the fields of the connector that owns the request. */
export type CheckResponse = WardenResponse & Partial<CheckFields>;

/**
 * A connector result in the check_request shape, for a connector whose own status words are not those of check_request:
 * the status stays "ok" or becomes "not_available", and the connector's fields ride along.
 */
export const checkShape = <R extends { status: string }>(result: R): Omit<R, "status"> & { status: "ok" | "not_available"; chats: [] } =>
  ({ ...result, status: result.status === "ok" ? "ok" : "not_available", chats: [] });

/** The exact content of a write that waits for the owner. The approval pages show it in full, with its line breaks. */
export interface OutgoingText {
  kind: "draft" | "send";
  account: string;
  chat: string;
  /** Only when the name does not tell the chat apart, such as when another chat of the account has the same name. */
  chat_id: string | null;
  /** Every participant that the source gave, without the owner. `participants_total` counts the owner too. */
  participants: string[];
  participants_total: number;
  text: string;
}

/** A request about chats, in parts for the approval pages. Presentation only: the text of a write is in `outgoing`. */
export interface ChatRequest {
  kind: "chats" | "search" | "messages" | "draft" | "send";
  /** true: the send is of a draft that Warden wrote. */
  fromDraft: boolean;
  /** The network and the user of each account. Empty after the end of the request. */
  accounts: string[];
  /** The name in quotes. null: the request names no chat, or it is over. */
  chat: string | null;
  /** null: no chat. `sameName`: another chat of the account has the same name. "alike": it can have the same details too, or Warden could not check. */
  details: { type: "single" | "group"; lastActivity: string | null; sameName: "distinct" | "alike" | null } | null;
  /** The names without the owner. `total` counts the owner too. It is 0 when the request names no chat. */
  participants: string[];
  total: number;
  /** The search words in quotes. */
  query: string | null;
  after: string | null;
  before: string | null;
  older: boolean;
  /** What an approval of a list gives to the agent. */
  gives: string | null;
}
/** A symbol keeps these parts out of the CLI JSON. */
export const CHAT_REQUEST = Symbol("chat request");

/** A rule on the displayed item cannot cover the call. A symbol keeps this hint out of the CLI JSON. */
export const NO_EXACT_RULE = Symbol("no exact rule");

/** An item as the owner sees it. "outcome_unknown": Warden used the approval, and it does not know if the provider made the change. */
export type OwnerItem = Omit<PendingItemRow, "state"> & { state: PendingItemRow["state"] | "outcome_unknown" };

/** One request in the owner's queue. The key order of the value is the printed order. */
/** The approval of a calendar or Drive change as rows. `question` of the summary has the same text. `title`: the heading of the rows in the web app. Default: "Event". */
export interface EditCard {
  headline: string;
  rows: Array<[label: string, value: string]>;
  title?: string;
  // Presentation only. Keep boundaries intact even if a guest name contains punctuation or an address.
  display?: {
    action: string;
    calendar: string;
    account: string;
    changes: Array<[field: string, before: string, after: string]>;
    guests: string[];
    nextGuests: string[];
    notify: boolean;
  };
}
/** The card on an owner summary. A symbol keeps it out of the CLI JSON. It is here so the web app shows it without the calendar or Drive code. */
export const EDIT_CARD = Symbol("calendar edit card");

export interface OwnerSummary extends Pick<PendingRequest, "id" | "agent" | "approval_mode" | "question" | "purpose" | "task_id" | "created_at" | "expires_at"> {
  /** The call in public words: its name and its audit arguments. Null for a vault request. */
  operation: { op: string; args: unknown } | null;
  /** Two keys of the old printed shape. A connector that printed them before keeps them, always null. */
  granola?: null;
  notion?: null;
  items: OwnerItem[];
  /** Only while a request with exact text waits. */
  outgoing?: OutgoingText;
  /** Set by the lifecycle when no registered connector can read the request. The owner can only deny it. */
  unreadable?: true;
  [NO_EXACT_RULE]?: boolean;
  [CHAT_REQUEST]?: ChatRequest;
  [EDIT_CARD]?: EditCard;
}

/** A connector of any payload type, for the registry. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyConnector = Connector<any>;
