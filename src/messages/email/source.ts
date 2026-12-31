import type { Config } from "../../config.js";
import { NeedsReconnectError, ScopeError, TokenRefusalError } from "../../google/oauth.js";
import type { GoogleTokenFailure } from "../../ports/google-tokens.js";
import { UpstreamError } from "../../upstream/mcp.js";
import { SourceUnavailableError } from "../types.js";
import type { EmailAccountRow, EmailAccountStore } from "./accounts.js";
import { errorChain } from "./check.js";
import { MCP_UNITS, OriginUnresolvedError, OverBudgetError, type DraftOriginSource, type Spend } from "./draft-origins.js";
import { mcpOrigins } from "./gmail-mcp.js";
import { GmailHttpError } from "../../gmail/api.js";
import type { Addr, AttachmentBytes, AttachmentRef, GmailAdapter, MessageBody, MessageMeta, MessageSnapshot, PartReadOptions, SnapshotPart, ThreadMeta } from "./adapter.js";

export class AccountFailure extends Error {
  constructor(readonly account: string, readonly kind: "needs_reconnect" | "unavailable" | "transient", detail: string) {
    super(detail);
    this.name = "AccountFailure";
  }
}
/** `threads`: each thread with all of its messages, also the ones with unreadable people. Only the check of a draft uses them. */
export interface Collected { account: string; messages: MessageMeta[]; spam: Set<string>; threads: ThreadMeta[] }

function statusOf(error: unknown): number | undefined {
  for (const e of errorChain(error)) {
    if (e instanceof UpstreamError && e.status) return e.status;
    const m = /HTTP (\d{3})/.exec((e as Error).message ?? "");
    if (m) return Number(m[1]);
  }
  return undefined;
}

/** Email spec §4.4. Reads live; keeps no copy. Each account fails alone (spec §12). */
export class EmailSource {
  readonly name = "email";
  constructor(private readonly d: {
    accounts: EmailAccountStore;
    adapterFor: (account: EmailAccountRow) => GmailAdapter;
    /** attachment bytes always use the Gmail API. Default: adapterFor. */
    attachmentAdapterFor?: (account: EmailAccountRow) => GmailAdapter;
    ensureReady: (account: EmailAccountRow) => Promise<void>;
    ownerAliases: () => string[];
    config: Config["email"];
    /**
     * The hosted profile: true when the stored token of the account holds the Gmail read scope. An account without it
     * is not a Gmail account, also with the status "ok". Absent (self-hosted): the status alone decides, as before.
     */
    gmailScope?: (accountId: string) => boolean;
    /**
     * The hosted profile: the meaning of a failed read (tokenFailureOf). Only "reconnect" sets the shared
     * needs_reconnect (review M10). Absent (self-hosted): the core credential errors set it, as before.
     */
    tokenFailure?: (error: unknown) => GoogleTokenFailure;
    /**
     * The hosted profile: the check of the original email of a draft uses the path of the account alone, so an account on the MCP path
     * sends no Gmail API request for it. Absent (self-hosted): the check uses the Gmail API on both paths, as before.
     */
    mcpOnly?: boolean;
    /**
     * The hosted profile: true when the audit log of this owner proves that Warden created this draft in this account as a new email
     * (createdAlone in src/gmail/origins.ts). Absent: nothing proves it, so a draft without a RAW needs the owner.
     */
    createdAlone?: (account: EmailAccountRow, draftId: string, threadId: string) => boolean;
    /**
     * The hosted profile: the original emails that the audit log of this owner records for a draft of this account (recordedOriginals in src/gmail/origins.ts).
     * null: the log is not readable. Absent: there is no log.
     */
    recordedOriginals?: (account: EmailAccountRow, draftId: string, threadId: string) => string[] | null;
  }) {}

  private usable(a: EmailAccountRow): boolean {
    return a.status === "ok" && !(a.path === "mcp" && a.tool_blocked) && (!this.d.gmailScope || this.d.gmailScope(a.id));
  }
  available(): boolean { return this.d.accounts.list().some((a) => this.usable(a)); }
  /** Inclusive rows support policy/identity checks, never source reads. */
  accountsInScope(ids: string[] | null, opts: { includeUnavailable?: boolean } = {}): EmailAccountRow[] {
    return this.d.accounts.list().filter((a) => (opts.includeUnavailable || this.usable(a)) && (!ids || ids.includes(a.id)));
  }
  owners(): Set<string> {
    return new Set([...this.d.accounts.addresses(), ...this.d.ownerAliases().map((a) => a.toLowerCase())]);
  }
  participants(m: MessageMeta): string[] {
    if (!m.participantsValid) throw new Error("Invalid participant metadata");
    const owners = this.owners();
    return [...new Set([m.from, ...m.to, ...m.cc, ...(m.bcc ?? [])].filter((a): a is Addr => a !== null).map((a) => a.address).filter((a) => !owners.has(a)))];
  }
  /** The sender of received mail, or the first recipient of sent mail and drafts. Never a person who is only in Bcc. */
  main(m: MessageMeta): Addr | null {
    const owners = this.owners();
    if (m.from && !owners.has(m.from.address)) return m.from;
    return [...m.to, ...m.cc].find((a) => !owners.has(a.address)) ?? null;
  }

  private async guard<T>(account: EmailAccountRow, work: () => Promise<T>): Promise<T> {
    try {
      await this.d.ensureReady(account);
      const ready = (): EmailAccountRow => {
        const current = this.d.accounts.get(account.id);
        if (!current || current.status !== "ok" || current.path !== account.path || current.address !== account.address
          || current.created_at !== account.created_at || (current.path === "mcp" && current.tool_blocked)) {
          throw new SourceUnavailableError("The email account is not ready.");
        }
        return current;
      };
      const before = ready();
      const value = await work();
      if (ready().tool_fingerprint !== before.tool_fingerprint) throw new SourceUnavailableError("The email tool pin changed during the read.");
      return value;
    }
    catch (error) {
      const current = this.d.accounts.get(account.id);
      const sameAccount = current?.path === account.path && current.address === account.address && current.created_at === account.created_at;
      const credential = this.d.tokenFailure ? this.d.tokenFailure(error) === "reconnect"
        : errorChain(error).some((e) => e instanceof NeedsReconnectError || e instanceof ScopeError || e instanceof TokenRefusalError);
      if (credential) {
        if (sameAccount) this.d.accounts.setStatus(account.id, "needs_reconnect", "The token check failed.");
        throw new AccountFailure(account.id, "needs_reconnect", "The token check failed.");
      }
      const now = this.d.accounts.get(account.id);
      if (sameAccount && now?.status === "needs_reconnect") throw new AccountFailure(account.id, "needs_reconnect", "The token check failed.");
      const status = statusOf(error);
      if (account.path === "mcp" && status === 403) {
        if (sameAccount) this.d.accounts.setStatus(account.id, "unavailable", "mcp_refused: run warden google path <id> api");
        throw new AccountFailure(account.id, "unavailable", "Gmail MCP refused the account");
      }
      if (error instanceof SourceUnavailableError || error instanceof UpstreamError) {
        throw new AccountFailure(account.id, "transient", status ? `HTTP ${status}` : "upstream failure");
      }
      throw new AccountFailure(account.id, "transient", "upstream failure");
    }
  }

  /** `draftQuery`: the query for the list of drafts of the MCP path, when it is another one. */
  async collect(account: EmailAccountRow, q: string, opts: { withSpam: boolean; draftQuery?: string }): Promise<Collected> {
    return this.guard(account, async () => {
      const adapter = this.d.adapterFor(account);
      const messages: MessageMeta[] = [];
      const all: ThreadMeta[] = [];
      let threads = 0;
      let pageToken: string | undefined;
      for (let page = 0; page < this.d.config.max_pages && threads < this.d.config.max_threads; page++) {
        const r = await adapter.search(q, { pageSize: Math.min(50, this.d.config.max_threads - threads), ...(opts.draftQuery === undefined ? {} : { draftQuery: opts.draftQuery }), ...(pageToken ? { pageToken } : {}) });
        threads += r.threads.length; all.push(...r.threads);
        for (const t of r.threads) messages.push(...t.messages.filter((m) => m.participantsValid));
        if (!r.next) break;
        pageToken = r.next;
      }
      const spam = adapter.marksSpam || !opts.withSpam || !adapter.spamThreadIds
        ? new Set<string>() : await adapter.spamThreadIds(q, this.d.config.max_pages);
      const unique = [...new Map(messages.map((m) => [m.id, m])).values()].sort((a, b) => b.at.localeCompare(a.at));
      return { account: account.id, messages: unique, spam, threads: all };
    });
  }

  async spamThreadIds(account: EmailAccountRow, q: string): Promise<Set<string>> {
    return this.guard(account, async () => {
      const adapter = this.d.adapterFor(account);
      return adapter.marksSpam || !adapter.spamThreadIds ? new Set<string>()
        : adapter.spamThreadIds(q, this.d.config.max_pages);
    });
  }

  /** `messages`: the ones that Warden can deliver. `all`: the whole thread, for the check of a draft only. */
  async thread(account: EmailAccountRow, threadId: string): Promise<{ messages: MessageMeta[]; all: MessageMeta[] }> {
    return this.guard(account, async () => {
      const all = (await this.d.adapterFor(account).thread(threadId))?.messages ?? [];
      return { messages: all.filter((m) => m.participantsValid).sort((a, b) => b.at.localeCompare(a.at)), all };
    });
  }

  /**
   * The lookups for the original email of a draft: through the Gmail API on both paths, or with `mcpOnly` through the path of the
   * account. null: this account cannot do them.
   * A refusal that a retry does not change ends one lookup only. It never changes the status of the account.
   */
  origins(account: EmailAccountRow): DraftOriginSource | null {
    const adapter = (this.d.mcpOnly ? this.d.adapterFor : this.d.attachmentAdapterFor ?? this.d.adapterFor)(account);
    const own = adapter.origins?.();
    // Only Warden Cloud uses the lookups that have replyHeaders().
    if (!own || own.replyHeaders && !this.d.mcpOnly) return null;
    const source = account.path === "mcp" && !this.d.mcpOnly ? mcpOrigins(own) : own;
    const run = async <T>(work: () => Promise<T>): Promise<T> => {
      const answer = await this.guard(account, async () => {
        try { return { value: await work() }; }
        catch (error) {
          if (error instanceof OverBudgetError || error instanceof OriginUnresolvedError) return { ended: error };
          if (!(error instanceof GmailHttpError)) throw error;
          const { status = 0, limited } = error;
          if (!limited && status >= 400 && status < 500 && status !== 401 && status !== 408) return { ended: new OriginUnresolvedError() };
          // Without its status: the guard reads each 403 as a refusal of the MCP account.
          throw status === 403 ? new SourceUnavailableError("Gmail limited the lookup.") : error;
        }
      });
      if ("ended" in answer) throw answer.ended;
      return answer.value;
    };
    const { replyHeaders, search, message, content } = source;
    if (replyHeaders) {
      // The guard can open a session for its check of the tools. So the units are checked before it too.
      const priced = async <T>(units: number, spend: Spend, work: () => Promise<T>): Promise<T> => { spend(units, true); return run(work); };
      return { headers: (draft, spend) => priced(MCP_UNITS.draft, spend, () => source.headers(draft, spend)),
        replyHeaders: (draft, spend) => priced(MCP_UNITS.draft, spend, () => replyHeaders(draft, spend)),
        thread: (id, spend) => priced(MCP_UNITS.thread, spend, () => source.thread(id, spend)),
        createdAlone: (draft) => {
          // A log that Warden cannot read proves nothing.
          try { return draft.id.startsWith("d-") && this.d.createdAlone?.(account, draft.id.slice(2), draft.threadId) === true; } catch { return false; }
        },
        recordedOriginals: (draft) => {
          // A log that Warden cannot read can record an original.
          try { return this.d.recordedOriginals ? draft.id.startsWith("d-") ? this.d.recordedOriginals(account, draft.id.slice(2), draft.threadId) : null : []; } catch { return null; }
        },
        ...(message ? { message: (id, spend) => priced(MCP_UNITS.message, spend, () => message(id, spend)) } : {}),
        ...(content ? { content: (draft, spend) => priced(MCP_UNITS.draft, spend, () => content(draft, spend)) } : {}),
        ...(search ? { search: (id, spend) => priced(MCP_UNITS.search, spend, () => search(id, spend)) } : {}),
        byMessageId: (id, spend) => run(() => source.byMessageId(id, spend)), drafts: (page, spend) => run(() => source.drafts(page, spend)) };
    }
    return { headers: (draft, spend) => run(() => source.headers(draft, spend)), byMessageId: (id, spend) => run(() => source.byMessageId(id, spend)),
      thread: (id, spend) => run(() => source.thread(id, spend)), drafts: (page, spend) => run(() => source.drafts(page, spend)) };
  }

  async threadOf(account: EmailAccountRow, messageId: string): Promise<string | null> {
    return this.guard(account, () => this.d.adapterFor(account).threadOf(messageId));
  }

  async body(account: EmailAccountRow, messageId: string): Promise<MessageBody | null> {
    return this.guard(account, () => this.d.adapterFor(account).body(messageId));
  }

  /** One current read of a message, through the Gmail API path (the hosted attachment fetch). */
  async snapshot(account: EmailAccountRow, messageId: string): Promise<MessageSnapshot | null> {
    return this.guard(account, async () => {
      const adapter = (this.d.attachmentAdapterFor ?? this.d.adapterFor)(account);
      if (!adapter.snapshot) throw new SourceUnavailableError("This account path cannot read a message snapshot.");
      return adapter.snapshot(messageId);
    });
  }

  /** The bytes of one part of a snapshot, through the Gmail API path. */
  async partBytes(account: EmailAccountRow, messageId: string, part: SnapshotPart, maxBytes: number, opts?: PartReadOptions): Promise<AttachmentBytes | null> {
    return this.guard(account, async () => {
      const adapter = (this.d.attachmentAdapterFor ?? this.d.adapterFor)(account);
      if (!adapter.partBytes) throw new SourceUnavailableError("This account path cannot read attachments.");
      return opts ? adapter.partBytes(messageId, part, maxBytes, opts) : adapter.partBytes(messageId, part, maxBytes);
    });
  }

  async attachment(account: EmailAccountRow, messageId: string, ref: AttachmentRef, maxBytes: number): Promise<AttachmentBytes | null> {
    return this.guard(account, async () => {
      const adapter = (this.d.attachmentAdapterFor ?? this.d.adapterFor)(account);
      if (!adapter.attachment) throw new SourceUnavailableError("This account path cannot read attachments.");
      return adapter.attachment(messageId, ref, maxBytes);
    });
  }
}
