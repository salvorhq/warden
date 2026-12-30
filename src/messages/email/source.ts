import type { Config } from "../../config.js";
import { NeedsReconnectError, ScopeError, TokenRefusalError } from "../../google/oauth.js";
import type { GoogleTokenFailure } from "../../ports/google-tokens.js";
import { UpstreamError } from "../../upstream/mcp.js";
import { SourceUnavailableError } from "../types.js";
import type { EmailAccountRow, EmailAccountStore } from "./accounts.js";
import { errorChain, usesMcp } from "./check.js";
import type { Addr, AttachmentBytes, AttachmentRef, DraftRevision, GmailAdapter, MessageBody, MessageMeta, MessageSnapshot, PartReadOptions, SnapshotPart } from "./adapter.js";

export class AccountFailure extends Error {
  constructor(readonly account: string, readonly kind: "needs_reconnect" | "unavailable" | "transient", detail: string) {
    super(detail);
    this.name = "AccountFailure";
  }
}
export interface Collected { account: string; messages: MessageMeta[]; spam: Set<string> }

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
     * The hosted profile: every account uses the Gmail MCP path, also a row with the path "api", and attachmentAdapterFor
     * gives the file parts that the MCP path does not have. Absent (self-hosted): the path of the row, as before.
     */
    mcpOnly?: boolean;
  }) {}

  private usable(a: EmailAccountRow): boolean {
    return a.status === "ok" && !(usesMcp(this.d, a) && a.tool_blocked) && (!this.d.gmailScope || this.d.gmailScope(a.id));
  }
  /** The path that Warden uses for this account now. The hosted profile uses MCP also for a row with the path "api". */
  pathOf(a: EmailAccountRow): "mcp" | "api" { return usesMcp(this.d, a) ? "mcp" : "api"; }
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
    return [...new Set([m.from, ...m.to, ...m.cc].filter((a): a is Addr => a !== null).map((a) => a.address).filter((a) => !owners.has(a)))];
  }
  /** The sender of received mail, or the first recipient of sent mail and drafts. */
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
          || current.created_at !== account.created_at || (usesMcp(this.d, current) && current.tool_blocked)) {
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
      if (usesMcp(this.d, account) && status === 403) {
        if (sameAccount) this.d.accounts.setStatus(account.id, "unavailable", this.d.mcpOnly ? "mcp_refused" : "mcp_refused: run warden google path <id> api");
        throw new AccountFailure(account.id, "unavailable", "Gmail MCP refused the account");
      }
      if (error instanceof SourceUnavailableError || error instanceof UpstreamError) {
        throw new AccountFailure(account.id, "transient", status ? `HTTP ${status}` : "upstream failure");
      }
      throw new AccountFailure(account.id, "transient", "upstream failure");
    }
  }

  async collect(account: EmailAccountRow, q: string, opts: { withSpam: boolean }): Promise<Collected> {
    return this.guard(account, async () => {
      const adapter = this.d.adapterFor(account);
      const messages: MessageMeta[] = [];
      let threads = 0;
      let pageToken: string | undefined;
      for (let page = 0; page < this.d.config.max_pages && threads < this.d.config.max_threads; page++) {
        const r = await adapter.search(q, { pageSize: Math.min(50, this.d.config.max_threads - threads), ...(pageToken ? { pageToken } : {}) });
        threads += r.threads.length;
        for (const t of r.threads) messages.push(...t.messages.filter((m) => m.participantsValid));
        if (!r.next) break;
        pageToken = r.next;
      }
      const spam = adapter.marksSpam || !opts.withSpam || !adapter.spamThreadIds
        ? new Set<string>() : await adapter.spamThreadIds(q, this.d.config.max_pages);
      const unique = [...new Map(messages.map((m) => [m.id, m])).values()].sort((a, b) => b.at.localeCompare(a.at));
      return { account: account.id, messages: unique, spam };
    });
  }

  async spamThreadIds(account: EmailAccountRow, q: string): Promise<Set<string>> {
    return this.guard(account, async () => {
      const adapter = this.d.adapterFor(account);
      return adapter.marksSpam || !adapter.spamThreadIds ? new Set<string>()
        : adapter.spamThreadIds(q, this.d.config.max_pages);
    });
  }

  async thread(account: EmailAccountRow, threadId: string): Promise<MessageMeta[]> {
    return this.guard(account, async () => ((await this.d.adapterFor(account).thread(threadId))?.messages ?? [])
      .filter((m) => m.participantsValid).sort((a, b) => b.at.localeCompare(a.at)));
  }

  async threadOf(account: EmailAccountRow, messageId: string): Promise<string | null> {
    return this.guard(account, () => this.d.adapterFor(account).threadOf(messageId));
  }

  async body(account: EmailAccountRow, messageId: string, draft?: DraftRevision): Promise<MessageBody | null> {
    return this.guard(account, async () => {
      const adapter = this.d.adapterFor(account);
      const body = await (draft ? adapter.body(messageId, draft) : adapter.body(messageId));
      // PENDING JAY'S DECISION (HAR-136 Gap #1: Gmail attachment bytes — no Gmail MCP tool)
      // The hosted attachment handles need the file parts of the message, and only the Gmail API gives them. The text
      // comes from MCP. A failure here leaves the attachments listed without a handle, and the message stays readable.
      if (!this.d.mcpOnly || !this.d.attachmentAdapterFor || !body?.attachments.length || body.files || messageId.startsWith("d-")) return body;
      const api = await this.d.attachmentAdapterFor(account).body(messageId).catch(() => null);
      return api?.attachments.length ? { ...body, attachments: api.attachments, parts: api.parts, revisions: api.revisions, files: api.files } : body;
    });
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
