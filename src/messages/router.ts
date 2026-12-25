import type { CallContext } from "../application/context.js";
import type { ApprovalPrompt, ApprovalResult, Approver } from "../types.js";
import type { EmailDigestInput, EmailFlow, EmailReadInput, EmailSearchInput } from "./email/flow.js";
import type { DigestInput, MessageFlow, ReadInput, SearchInput } from "./flow.js";
import type { Category, MessageResponse, SourceName } from "./types.js";

type Extra = { source?: SourceName; account?: string; categories?: Category[] };
type Flow<S, R, D> = { search(ctx: CallContext, i: S): Promise<MessageResponse>; read(ctx: CallContext, i: R): Promise<MessageResponse>;
  digest(ctx: CallContext, i: D): Promise<MessageResponse> };

/** Client tool calls have a time limit, so one call shows at most one inline prompt. */
class PromptOnce implements Approver {
  private used = false;
  constructor(private readonly inner: Approver) {}
  get path() { return this.inner.path; }
  async request(prompt: ApprovalPrompt, options?: Parameters<Approver["request"]>[1]): Promise<ApprovalResult> {
    if (this.used) return { kind: "pending" };
    this.used = true;
    return this.inner.request(prompt, options);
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

/** the message tools serve several sources. Each source keeps its own approval. */
export class MessageRouter {
  constructor(private readonly d: {
    whatsapp: Flow<SearchInput, ReadInput, DigestInput> | MessageFlow;
    email: Flow<EmailSearchInput, EmailReadInput, EmailDigestInput> | EmailFlow;
    whatsappEnabled: () => boolean | Promise<boolean>;
    emailEnabled: () => boolean;
    /** The clock of the lifecycle. Default: the system clock. */
    now?: () => Date;
  }) {}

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
    // One call has one sync_wait_seconds. The next source gets only the time that the source before it left.
    const startedAt = (this.d.now ?? (() => new Date()))().getTime();
    const shared: CallContext = { ...ctx, approver: new PromptOnce(ctx.approver), startedAt };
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
}
