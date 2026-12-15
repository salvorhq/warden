import type { CalendarResponse } from "../calendar/flow.js";
import type { CallContext } from "../core.js";
import type { DriveResponse } from "../drive/flow.js";
import type { PendingRequest, PendingStore } from "../pending.js";
import type { ApprovalPrompt, ApprovalResult, Approver } from "../types.js";
import type { EmailDigestInput, EmailFlow, EmailReadInput, EmailSearchInput } from "./email/flow.js";
import type { DigestInput, MessageFlow, ReadInput, SearchInput } from "./flow.js";
import { isEmailOperation, type Category, type MessageResponse, type SourceName } from "./types.js";

type Extra = { source?: SourceName; account?: string; categories?: Category[] };
type Flow<S, R, D> = { search(ctx: CallContext, i: S): Promise<MessageResponse>; read(ctx: CallContext, i: R): Promise<MessageResponse>;
  digest(ctx: CallContext, i: D): Promise<MessageResponse>; resume(ctx: CallContext, id: string, a?: "allow_once" | "deny"): Promise<MessageResponse> };

/** Client tool calls have a time limit, so one call shows at most one inline prompt. */
class PromptOnce implements Approver {
  private used = false;
  constructor(private readonly inner: Approver) {}
  get path() { return this.inner.path; }
  async request(prompt: ApprovalPrompt): Promise<ApprovalResult> {
    if (this.used) return { kind: "pending" };
    this.used = true;
    return this.inner.request(prompt);
  }
}

const strip = <T extends Extra>(input: T): Omit<T, keyof Extra> => {
  const { source: _s, account: _a, categories: _c, ...rest } = input;
  return rest;
};

export function mergeResponses(parts: MessageResponse[]): MessageResponse {
  const chats = parts.flatMap((p) => p.chats.map((c) => ({ ...c, source: c.source ?? (p.source as SourceName) })))
    .sort((a, b) => (b.last_at ?? "").localeCompare(a.last_at ?? ""));
  const candidates = parts.flatMap((p) => (p.candidates ?? []).map((c) => ({ ...c, source: c.source ?? (p.source as SourceName) })));
  const pendings = parts.map((p) => p.pending).filter((p): p is NonNullable<MessageResponse["pending"]> => p !== null);
  const status = parts.some((p) => p.status === "ok") ? "ok"
    : parts.some((p) => p.status === "clarify") ? "clarify"
    : parts.some((p) => p.status === "resolver_unavailable") ? "resolver_unavailable" : "not_available";
  const message = parts.map((p) => p.message).filter((m): m is string => !!m).join("\n") || null;
  return { status, source: "mixed", untrusted: true, chats, ...(candidates.length ? { candidates } : {}),
    pending: pendings[0] ?? null, ...(pendings.length > 1 ? { more_pending: pendings.slice(1) } : {}), message };
}

/** What a resume route returns: the check_request shape, or a Calendar or Drive result whose status words and fields pass through unchanged. */
export type ResumeResponse = MessageResponse | CalendarResponse | DriveResponse;

/**
 * Shared connector prep: one connector's part of check_request and approve_request.
 * `owns` looks at the stored request. `resume` runs the connector's own resume and returns the check_request shape.
 */
export interface ResumeRoute {
  /** A short name, such as "granola". One route for each name. */
  id: string;
  owns(request: PendingRequest): boolean;
  resume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<ResumeResponse>;
}

/** A connector result in the check_request shape: the status words stay "ok" or "not_available", and the connector's fields ride along. */
export function asResumeResponse(r: { status: string }): MessageResponse {
  return { ...r, status: r.status === "ok" ? "ok" : "not_available", chats: [] } as unknown as MessageResponse;
}

/** the message tools serve several sources. Each source keeps its own approval. */
export class MessageRouter {
  constructor(private readonly d: {
    whatsapp: Flow<SearchInput, ReadInput, DigestInput> | MessageFlow;
    email: Flow<EmailSearchInput, EmailReadInput, EmailDigestInput> | EmailFlow;
    whatsappEnabled: () => boolean | Promise<boolean>;
    emailEnabled: () => boolean;
    pending: Pick<PendingStore, "get">;
  }) {}

  /**
   * Shared connector prep: resume routing lives here, in one place. Each connector registers one route (app.ts).
   * Routes run in registration order, before the email and WhatsApp flows.
   */
  private readonly routes: ResumeRoute[] = [];

  register(route: ResumeRoute): this {
    if (this.routes.some((r) => r.id === route.id)) throw new Error(`A resume route for ${route.id} exists already.`);
    this.routes.push(route);
    return this;
  }

  /** True when a connector route or a message flow resumes this request. Other requests are vault requests (core.ts). */
  owns(request: PendingRequest): boolean {
    return request.operation !== null || this.routes.some((r) => r.owns(request));
  }

  private async sources(extra: Extra, selector?: string): Promise<SourceName[]> {
    if (extra.source) return [extra.source];
    if (selector?.startsWith("whatsapp://")) return ["whatsapp"];
    if (selector && (selector.startsWith("email://") || selector.includes("@"))) return ["email"];
    // Preserve legacy WhatsApp authorization without any router availability check.
    if (!this.d.emailEnabled()) return ["whatsapp"];
    const list: SourceName[] = [];
    if (await this.d.whatsappEnabled()) list.push("whatsapp");
    list.push("email");
    return list.length ? list : ["whatsapp"];
  }

  private async run(ctx: CallContext, list: SourceName[], call: (ctx: CallContext, s: SourceName) => Promise<MessageResponse>): Promise<MessageResponse> {
    if (list.length === 1) return call(ctx, list[0]!);
    const shared: CallContext = { ...ctx, approver: new PromptOnce(ctx.approver) };
    const parts: MessageResponse[] = [];
    for (const source of list) parts.push(await call(shared, source));
    return mergeResponses(parts);
  }

  async search(ctx: CallContext, input: SearchInput & Extra): Promise<MessageResponse> {
    return this.run(ctx, await this.sources(input, input.chat), (c, s) =>
      s === "email" ? this.d.email.search(c, input as EmailSearchInput) : this.d.whatsapp.search(c, strip(input) as SearchInput));
  }
  async read(ctx: CallContext, input: ReadInput & Extra): Promise<MessageResponse> {
    return this.run(ctx, await this.sources(input, input.chat ?? input.around), (c, s) =>
      s === "email" ? this.d.email.read(c, input as EmailReadInput) : this.d.whatsapp.read(c, strip(input) as ReadInput));
  }
  async digest(ctx: CallContext, input: DigestInput & Extra): Promise<MessageResponse> {
    return this.run(ctx, await this.sources(input), (c, s) =>
      s === "email" ? this.d.email.digest(c, input as EmailDigestInput) : this.d.whatsapp.digest(c, strip(input) as DigestInput));
  }
  async resume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<ResumeResponse> {
    const request = this.d.pending.get(requestId);
    const route = request && this.routes.find((r) => r.owns(request));
    if (route) return route.resume(ctx, requestId, answer);
    const op = request?.operation;
    return op && isEmailOperation(op) ? this.d.email.resume(ctx, requestId, answer) : this.d.whatsapp.resume(ctx, requestId, answer);
  }
}
