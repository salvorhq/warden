import type { AuditLog } from "../audit.js";
import { AuthorizationRefused, compareFingerprint, sameFingerprint, UpstreamError, type Fingerprint, type UpstreamMcp, type UpstreamSession } from "../upstream/mcp.js";
import { autoAcceptable, toolChangeEntry } from "../upstream/trust.js";
import { review } from "./connect.js";
import type { NotionConnectorView, NotionCredentialSource } from "../ports/connector-credentials.js";
import { NOTION_ALLOWLIST, upstreamArgs, upstreamFor } from "./mapping.js";
import { NotionFormatError, parseComments, parseFetch, parsePeople, parseSearch, parseWrite } from "./parse.js";
import type { NotionCall, NotionMeta, NotionTool, Person, SearchHit } from "./types.js";

export class NotionBlockedError extends Error { constructor(m: string) { super(m); this.name = "NotionBlockedError"; } }

/**
 * The tool check inside write() failed before the write request was sent (review RR-MAJ-2). Notion made no change, so the
 * flow treats it like a refusal: the approval stays usable. `cause` is the original error, which the flow maps to its answer.
 */
export class NotionToolCheckError extends Error {
  constructor(cause: unknown) { super("The Notion tool check failed before the write was sent.", { cause }); this.name = "NotionToolCheckError"; }
}

/** The connected workspace is not the one of the call, or Warden cannot tell. The request with the call was not sent. */
export class NotionWorkspaceError extends AuthorizationRefused { constructor() { super("The Notion workspace changed."); this.name = "NotionWorkspaceError"; } }

/** The ID of the connected workspace, or of the sign-in when Notion gave no workspace ID. null: not known. */
export const notionIdentityOf = (view: Pick<NotionConnectorView, "workspace" | "connection"> | null): string | null =>
  view?.workspace?.id ? `workspace:${view.workspace.id}` : view?.connection ? `connection:${view.connection}` : null;

/** A blocked tool, a 429 or another workspace: Notion refused, or Warden stopped, before any change. */
export const refusedBeforeWrite = (error: unknown) => (error instanceof UpstreamError && error.status === 429) || error instanceof NotionBlockedError || error instanceof NotionWorkspaceError;

/** The calls that the flow needs. A test can replace this whole interface. */
export interface NotionSource {
  /** The Warden tools that work now: each needs one of its upstream names in the pinned tool list. */
  tools(): ReadonlySet<NotionTool>;
  search(query: string): Promise<SearchHit[]>;
  /**
   * Title, type and parent chain. The text is dropped at once. `fresh` skips any cache: every policy decision passes it,
   * so a page that moved below a denied page is denied at once. Names for the web page can come from the cache.
   */
  metadata(id: string, fresh?: boolean): Promise<NotionMeta>;
  fetch(id: string): Promise<{ meta: NotionMeta; content: string }>;
  comments(id: string): Promise<string>;
  /** `identity`: the workspace of the read, as for write(). It also keeps the people of two workspaces apart in the cache. */
  people(teams: boolean, query: string | null, identity?: string | null): Promise<Person[]>;
  /** Check the tool pin and the tool, without a call that changes anything. A write runs this before it uses up its approval. */
  prepare(tool: NotionTool): Promise<void>;
  /**
   * Run one write. Returns the IDs that Notion names in its answer. `identity`: the workspace of the change (notionIdentityOf). Each
   * request, also of a retry, must have a token of it, or the write stops with NotionWorkspaceError. Absent: the hosted profile.
   */
  write(call: NotionCall, identity?: string | null): Promise<string[]>;
}

/**
 * the hosted Notion MCP server. Caches metadata and people for a few minutes, for names only.
 * Search and every lookup for a policy decision go to Notion each time (review of PR #14): a cached parent chain could be old.
 */
export class NotionMcpSource implements NotionSource {
  private readonly cache = new Map<string, { at: number; value: unknown }>();
  private checkedAt: number | null = null;
  /** Goes up when a tool check starts and when a kept result is ended. Only the check that holds the latest number keeps its result. */
  private checkSeq = 0;
  /** The check in flight, in the retained mode only. Concurrent calls share it; it is cleared when it settles or when clearCheck() runs. */
  private checking: Promise<void> | null = null;
  /**
   * True after the hourly check found a changed tool. The Connections page shows it. With retainToolCheck false it
   * stays false: the operation that finds the change fails, and the next operation checks again.
   */
  blocked = false;

  constructor(private readonly o: {
    upstream: UpstreamMcp; vault: Pick<NotionCredentialSource, "load" | "acceptTools" | "authorization">; cacheMs: number; now?: () => number;
    /**
     * notion.trusted. A changed allowlisted tool is pinned at once and audited. read at each check. Unset (no
     * function) means no automatic accept; the context passes the trust policy, which falls back to
     * tool_changes.auto_accept (default false).
     */
    trusted?: () => boolean; audit?: Pick<AuditLog, "append">;
    /** the publisher origin. Default: PUBLISHER_ORIGINS.notion. */
    publisher?: string;
    /**
     * true (the default, self-hosted): the result of the tool check (the check time and `blocked`) is kept and reused
     * for one hour. false (hosted, review R-MAJ-1): each operation checks the tools again, and no check result is kept
     * after the operation ends. tools() needs no kept state in either mode: it reads only the stored pin.
     */
    retainToolCheck?: boolean;
  }) {}

  private get retain(): boolean { return this.o.retainToolCheck !== false; }

  private now(): number { return (this.o.now ?? Date.now)(); }

  private offered(): Set<string> {
    try {
      const pinned = this.o.vault.load()?.fingerprint;
      return new Set(Object.keys(pinned?.tools ?? {}).filter((name) => NOTION_ALLOWLIST.includes(name)));
    } catch { return new Set(); }
  }

  /**
   * The Warden tools of the stored pin (load().fingerprint). It reads no check result, so the hosted availability is
   * the same without kept state. A changed upstream tool still blocks each call through ready().
   */
  tools(): ReadonlySet<NotionTool> {
    const offered = this.offered();
    return new Set((["notion_search", "notion_fetch", "notion_get_comments", "notion_get_users", "notion_get_teams", "notion_create_pages",
      "notion_update_page", "notion_move_page", "notion_duplicate_page", "notion_create_comment", "notion_create_database",
      "notion_update_database", "notion_delete_page"] as NotionTool[]).filter((tool) => upstreamFor(tool, offered) !== null));
  }

  private async cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < this.o.cacheMs) return hit.value as T;
    const value = await load();
    if (this.o.cacheMs > 0) this.cache.set(key, { at: this.now(), value });
    return value;
  }

  /**
   * a changed allowlisted tool blocks every call until the owner accepts it. Unknown new tools stay hidden. Checked hourly.
   * on a trusted upstream Warden accepts the change itself, unless an allowlisted tool is missing.
   */
  private async ready(session: UpstreamSession): Promise<void> {
    this.pinned();
    // Hosted: each operation checks the tools on its own session. Concurrent operations never share a check.
    if (!this.retain) return this.check(session);
    if (this.checkedAt !== null && this.now() - this.checkedAt < 3_600_000) return;
    return this.sharedCheck(session);
  }

  /** Join the check in flight, or start one. clearCheck() can already have replaced it when it settles, so it clears only itself. */
  private sharedCheck(session: UpstreamSession): Promise<void> {
    if (this.checking) return this.checking;
    const run: Promise<void> = this.check(session).finally(() => { if (this.checking === run) this.checking = null; });
    return this.checking = run;
  }

  private pinned(): Fingerprint {
    const credentials = this.o.vault.load();
    if (!credentials) throw new NotionBlockedError("Notion is not connected.");
    if (!credentials.fingerprint) throw new NotionBlockedError("Notion tools are not checked yet. Run warden notion check --accept.");
    return credentials.fingerprint;
  }

  private async check(session: UpstreamSession): Promise<void> {
    const verify = this.startCheck();
    return verify(await session.fingerprint());
  }

  /**
   * Start a tool check, before tools/list is sent. A kept result ends here, so it does not outlive a check that fails.
   * The pin of this moment is the one that the check expects.
   */
  private startCheck(): (current: Fingerprint) => Promise<void> {
    const seq = this.clearCheck();
    const expected = this.pinned();
    return async (current) => {
      try { return await this.verify(current, expected, seq); }
      // A check that is still in flight can hold an older tool list, so it must not keep its result either.
      catch (error) { this.clearCheck(); throw error; }
    };
  }

  /**
   * End the kept result. A check that started before this moment can still pass, but it does not keep its result, and no
   * new operation joins it.
   */
  private clearCheck(): number {
    this.checkedAt = null;
    this.checking = null;
    return ++this.checkSeq;
  }

  /** Compare the tools of a session with the pin. It throws when a call must not be sent. */
  private async verify(current: Fingerprint, expected: Fingerprint, seq: number): Promise<void> {
    const stored = this.pinned();
    // Another check or the owner accepted new tools after this one started. This tool list can be older than that pin.
    if (!sameFingerprint(stored, expected)) throw new NotionBlockedError("The accepted Notion tools changed during the check. Try again.");
    // Hosted keeps no check result: `blocked` is set only in the retained mode. The error blocks the operation itself.
    // Only the latest check clears it.
    const block = (value: boolean) => { if (this.retain && (value || this.checkSeq === seq)) this.blocked = value; };
    const { blocked } = compareFingerprint(stored, current, NOTION_ALLOWLIST);
    const change = blocked.length && this.o.audit && this.o.trusted?.()
      ? autoAcceptable("notion", stored, current, NOTION_ALLOWLIST, this.o.upstream.url, this.o.publisher) : null;
    block(blocked.length > 0 && !change);
    if (blocked.length > 0 && !change) throw new NotionBlockedError("A Notion tool changed. Run warden notion check, then --accept.");
    if (change) {
      // The tools changed, so a result that a newer check kept must not serve calls during the pin write.
      this.checkedAt = null;
      // The same write as warden notion check --accept. The review lists new tools as hidden; offered() never shows them.
      // Audit first, then the pin (review RR-MAJ-1). A pin is never saved without its accept entry. If the entry
      // cannot be written, the old pin stays and the call blocks. If the pin write fails, the call blocks and the next
      // check finds the change again: an extra accept entry is possible, a pin without an entry is not.
      try { this.o.audit!.append(toolChangeEntry(change, new Date(this.now()).toISOString())); }
      catch (error) { block(true); throw error; }
      await this.o.vault.acceptTools({ fingerprint: current, review: review(current, current, this.now()) }, { fingerprint: stored });
      // The pin is new now. A result that a newer check kept during the write belongs to the old pin.
      if (this.checkSeq !== seq) this.clearCheck();
    }
    if (this.retain && this.checkSeq === seq) this.checkedAt = this.now();
  }

  async prepare(tool: NotionTool): Promise<void> {
    await this.o.upstream.session((session) => this.ready(session));
    if (!upstreamFor(tool, this.offered())) throw new NotionBlockedError("Notion does not offer this tool.");
  }

  /** The tool check and the upstream name of a call. It sends nothing that changes Notion. */
  private async upstreamName(tool: NotionTool, session: UpstreamSession): Promise<string> {
    await this.ready(session);
    const name = upstreamFor(tool, this.offered());
    if (!name) throw new NotionBlockedError("Notion does not offer this tool.");
    return name;
  }

  /**
   * Send a checked call. A retry on a new MCP session checks the tools of that session first. `rechecking` gets true when
   * that check starts and false when it passed, so a write can tell a failed check from a failure of the call itself.
   */
  private send(session: UpstreamSession, name: string, call: NotionCall, rechecking: (now: boolean) => void = () => {}): Promise<Record<string, unknown>> {
    return session.call(name, upstreamArgs(call, name), () => {
      rechecking(true);
      const verify = this.startCheck();
      return async (current) => {
        await verify(current);
        if (!(name in current.tools)) throw new NotionBlockedError("Notion does not offer this tool.");
        rechecking(false);
      };
    });
  }

  /** The tool check, then the call, on one MCP session. */
  private async call(call: NotionCall, identity?: string | null): Promise<Record<string, unknown>> {
    return this.o.upstream.session(async (session) => {
      const name = await this.upstreamName(call.tool, session);
      return this.send(session, name, call);
    }, identity === undefined ? undefined : () => this.tokenFor(identity));
  }

  async search(query: string): Promise<SearchHit[]> {
    return parseSearch(await this.call({ tool: "notion_search", query, limit: 0 }));
  }

  async fetch(id: string): Promise<{ meta: NotionMeta; content: string }> {
    const result = parseFetch(await this.call({ tool: "notion_fetch", id }), id);
    if (this.o.cacheMs > 0) this.cache.set(`meta:${id}`, { at: this.now(), value: result.meta });
    return result;
  }

  async metadata(id: string, fresh = false): Promise<NotionMeta> {
    if (fresh) return (await this.fetch(id)).meta;
    return this.cached(`meta:${id}`, async () => (await this.fetch(id)).meta);
  }

  async comments(id: string): Promise<string> {
    return parseComments(await this.call({ tool: "notion_get_comments", id }));
  }

  async people(teams: boolean, query: string | null, identity?: string | null): Promise<Person[]> {
    // The cache answers with no request, so the check of the workspace comes before it.
    if (identity !== undefined) { this.pinned(); this.belongs(identity); }
    return this.cached(`people:${JSON.stringify([identity ?? null, teams, query])}`, async () =>
      parsePeople(await this.call(teams ? { tool: "notion_get_teams", query } : { tool: "notion_get_users", query }, identity), teams));
  }

  private belongs(identity: string | null): void {
    if (identity === null || notionIdentityOf(this.o.vault.load()) !== identity) throw new NotionWorkspaceError();
  }
  /** The token of one request, only when it belongs to the workspace of the call. */
  private async tokenFor(identity: string | null): Promise<string> {
    // First with no request: a refresh of the token of another workspace has no use here.
    this.belongs(identity);
    const found = await this.o.vault.authorization?.();
    if (!found || notionIdentityOf(found.view) !== identity) throw new NotionWorkspaceError();
    return found.token;
  }

  async write(call: NotionCall, identity?: string | null): Promise<string[]> {
    try {
      // The tool check runs again here when the source keeps no check result (hosted). A failure of it comes before the write
      // request, so it is a refusal and not an unknown outcome. A failure of the write request itself stays unknown.
      return parseWrite(await this.o.upstream.session(async (session) => {
        let name: string;
        try { name = await this.upstreamName(call.tool, session); }
        catch (error) { throw refusedBeforeWrite(error) ? error : new NotionToolCheckError(error); }
        // A retry starts only after Notion refused the first request with a 401 or a 429. While the new session is not checked,
        // no second request was sent, so a failure is a refusal too.
        let rechecking = false;
        try { return await this.send(session, name, call, (now) => { rechecking = now; }); }
        catch (error) { throw rechecking ? new NotionToolCheckError(error) : error; }
      }, identity === undefined ? undefined : () => this.tokenFor(identity)));
    }
    // A write can move a page or change a title. The next decision must read the new facts.
    finally { this.cache.clear(); }
  }
}

export { NotionFormatError, UpstreamError };
