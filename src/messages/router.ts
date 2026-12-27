import { assertReplySpace, type CallContext, type HeldDelivery, type ReplyBytes } from "../application/context.js";
import { BRIDGE_LIMITS } from "../bridge/protocol.js";
import type { ApprovalPrompt, ApprovalResult, Approver } from "../types.js";
import type { EmailDigestInput, EmailFlow, EmailReadInput, EmailSearchInput } from "./email/flow.js";
import { EMAIL_MESSAGE_URI, EMAIL_THREAD_URI, isEmailResource } from "./email/uri.js";
import type { DigestInput, MessageFlow, ReadInput, SearchInput } from "./flow.js";
import { compactPending, longestRefusal, tooLargeRefusal } from "./reply-limit.js";
import { newestFirst } from "./time.js";
import { CHAT_URI, MAX_CANDIDATES, MESSAGE_URI, type Category, type MessageResponse, type SourceName } from "./types.js";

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

/** A complete email URI: a correspondent, a domain, a message or a thread. */
const isEmailUri = (value: string): boolean => value.startsWith("email://") && (isEmailResource(value) || EMAIL_MESSAGE_URI.test(value) || EMAIL_THREAD_URI.test(value));

/**
 * The argument of get_messages that selects the source. A name can hold any text, also "@", so a full message URI counts
 * before it. An exact chat URI counts first. A prefix alone makes no URI: "email://Team" is a name.
 */
export function sourceSelector(chat: string | undefined, around: string | undefined): string | undefined {
  if (chat !== undefined && (CHAT_URI.test(chat) || isEmailUri(chat))) return chat;
  return around !== undefined && (MESSAGE_URI.test(around) || EMAIL_MESSAGE_URI.test(around)) ? around : chat ?? around;
}

export function mergeResponses(parts: MessageResponse[]): MessageResponse {
  const chats = parts.flatMap((p) => p.chats.map((c) => ({ ...c, source: c.source ?? (p.source as SourceName) })))
    .sort((a, b) => newestFirst(a.last_at, b.last_at));
  // The router gives each source its share before the delivery, so the audit entries match. This cut only guards the limit.
  const candidates = parts.flatMap((p) => (p.candidates ?? []).map((c) => ({ ...c, source: c.source ?? (p.source as SourceName) }))).slice(0, MAX_CANDIDATES);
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
    /**
     * Hosted with a bridge: the response limit of WhatsApp counts for the whole answer. WhatsApp then runs last, so it
     * measures its answer together with the other ones before it claims an approval. A source that is ready delivers only when all are ready. The function is for a call that has
     * no CallContext.replyBytes. Each other source keeps room for the refusal of WhatsApp. Absent: the sources run in the order of the list.
     */
    whatsappReplyBytes?: ReplyBytes;
  }) {}

  private async sources(extra: Extra, selector?: string): Promise<SourceName[]> {
    if (extra.source) return [extra.source];
    if (selector?.startsWith("whatsapp://")) return ["whatsapp"];
    if (selector && (isEmailUri(selector) || selector.includes("@"))) return ["email"];
    // Preserve legacy WhatsApp authorization without any router availability check.
    if (!this.d.emailEnabled()) return ["whatsapp"];
    const list: SourceName[] = [];
    if (await this.d.whatsappEnabled()) list.push("whatsapp");
    list.push("email");
    return list.length ? list : ["whatsapp"];
  }

  /** WhatsApp has a part in the answer of a call with these arguments, and its response limit counts (hosted with a bridge). */
  async limited(extra: Extra, selector?: string): Promise<boolean> {
    return this.d.whatsappReplyBytes !== undefined && (await this.sources(extra, selector)).includes("whatsapp");
  }

  /**
   * Several sources: each one reads its data in turn, and no one delivers before the last one is ready. All deliveries then run
   * with no wait between them. A rule, an account or an approval that changed during the read of another source counts, and
   * each approval and each audit entry says what the combined answer holds.
   */
  private async run(ctx: CallContext, list: SourceName[], call: (ctx: CallContext, s: SourceName) => Promise<MessageResponse>): Promise<MessageResponse> {
    if (list.length === 1) return call(ctx, list[0]!);
    // One call has one sync_wait_seconds. The next source gets only the time that the source before it left.
    const startedAt = (this.d.now ?? (() => new Date()))().getTime();
    const shared: CallContext = { ...ctx, approver: new PromptOnce(ctx.approver), startedAt };
    const measure = this.d.whatsappReplyBytes && (ctx.replyBytes ?? this.d.whatsappReplyBytes);
    const replyLimit = BRIDGE_LIMITS.maxMcpResponseBytes;
    const order = measure ? [...list.filter((s) => s !== "whatsapp"), ...list.filter((s) => s === "whatsapp")] : list;
    const parts = new Map<SourceName, MessageResponse>();
    const held = new Map<SourceName, { preview?: MessageResponse; candidates(): number; deliver(): void; drop(error: unknown): void }>();
    /** The most candidates of the source that measures or delivers now. */
    let room = MAX_CANDIDATES;
    // The answer keeps the order of the list.
    const merged = (all: ReadonlyMap<SourceName, MessageResponse>) => mergeResponses(list.flatMap((s) => all.get(s) ?? []));
    // A source that did not answer yet counts with its longest refusal, so it always has room for a refusal. A source that waits
    // for its delivery also counts with the answer that it has now.
    const floors = new Map(list.map((s) => [s, longestRefusal(s)]));
    const bytes = (source: SourceName, r: MessageResponse): number => {
      const previews = [...held].flatMap(([s, h]): Array<[SourceName, MessageResponse]> => h.preview ? [[s, h.preview]] : []);
      return Math.max(...(previews.length ? [previews, []] : [[]]).map((now) => measure!(merged(new Map([...floors, ...now, ...parts, [source, r]])))));
    };
    if (measure) assertReplySpace(ctx, measure(merged(floors)), replyLimit);

    /** Runs one source until it answers, or until its delivery waits. */
    const start = (source: SourceName): { answer: Promise<MessageResponse>; ready: Promise<unknown> } => {
      let waits!: () => void;
      const waiting = new Promise<void>((resolve) => { waits = resolve; });
      const together = <R extends object>(delivery: HeldDelivery<R>): Promise<R> => new Promise<R>((resolve, reject) => {
        let preview: MessageResponse | undefined;
        // The last source has no later one that must measure its room.
        if (measure && source !== order.at(-1)) {
          floors.set(source, delivery.floor as MessageResponse);
          try { preview = delivery.preview() as MessageResponse; } catch { /* The delivery fails in the same way, and its refusal has room. */ }
        }
        const candidates = () => {
          if (!delivery.clarifies) return 0;
          try { return (delivery.preview() as MessageResponse).candidates?.length ?? 0; } catch { return 0; /* The delivery fails in the same way. */ }
        };
        held.set(source, { ...(preview ? { preview } : {}), candidates, drop: reject, deliver: () => {
          held.delete(source);
          try {
            const response = delivery.deliver();
            parts.set(source, response as MessageResponse);
            resolve(response);
          } catch (error) { reject(error); }
        } });
        waits();
      });
      const answer = call({ ...shared, together, maxCandidates: () => room, ...(measure ? { replyBytes: (r: object) => bytes(source, r as MessageResponse), replyLimit } : {}) }, source);
      return { answer, ready: Promise.race([answer, waiting]) };
    };
    /** An answer that no delivery measured holds no data. */
    const settle = (source: SourceName, part: MessageResponse): void => {
      if (parts.has(source)) return;
      parts.set(source, measure && bytes(source, part) > replyLimit ? { ...tooLargeRefusal(source), pending: part.pending && compactPending(part.pending) } : part);
    };

    const answers = new Map<SourceName, Promise<MessageResponse>>();
    try {
      for (const source of order) {
        const { answer, ready } = start(source);
        answers.set(source, answer);
        await ready;
        if (!held.has(source)) settle(source, await answer);
      }
    } catch (error) {
      // No combined answer leaves. A source that waits delivers nothing, and its audit entry says so.
      for (const { drop } of held.values()) drop(error);
      await Promise.allSettled(answers.values());
      throw error;
    }
    // No await between the first delivery and the last one.
    // All candidates share one limit. Each source keeps an equal share for its own, and the rest goes to the one that delivers first.
    const share = Math.floor(MAX_CANDIDATES / order.length);
    const reserved = new Map(order.slice(1).map((s) => [s, Math.min(share, held.get(s)?.candidates() ?? 0)]));
    for (const source of order) {
      reserved.delete(source);
      const used = [...parts.values()].reduce((sum, part) => sum + (part.candidates?.length ?? 0), 0);
      room = MAX_CANDIDATES - used - [...reserved.values()].reduce((sum, count) => sum + count, 0);
      held.get(source)?.deliver();
    }
    const all = await Promise.all(order.map((source) => answers.get(source)!));
    order.forEach((source, index) => settle(source, all[index]!));
    return merged(parts);
  }

  async search(ctx: CallContext, input: SearchInput & Extra): Promise<MessageResponse> {
    return this.run(ctx, await this.sources(input, input.chat), (c, s) =>
      s === "email" ? this.d.email.search(c, input as EmailSearchInput) : this.d.whatsapp.search(c, strip(input) as SearchInput));
  }
  async read(ctx: CallContext, input: ReadInput & Extra): Promise<MessageResponse> {
    return this.run(ctx, await this.sources(input, sourceSelector(input.chat, input.around)), (c, s) =>
      s === "email" ? this.d.email.read(c, input as EmailReadInput) : this.d.whatsapp.read(c, strip(input) as ReadInput));
  }
  async digest(ctx: CallContext, input: DigestInput & Extra): Promise<MessageResponse> {
    return this.run(ctx, await this.sources(input), (c, s) =>
      s === "email" ? this.d.email.digest(c, input as EmailDigestInput) : this.d.whatsapp.digest(c, strip(input) as DigestInput));
  }
}
