import type { AuditLog } from "../audit.js";
import { compareFingerprint, UpstreamError, UpstreamMcp, type Fingerprint } from "../upstream/mcp.js";
import { autoAcceptable, toolChangeEntry } from "../upstream/trust.js";
import type { GranolaCredentialSource } from "../ports/connector-credentials.js";
import { GranolaFormatError, parseAnswer, parseFolders, parseMeetings, parseTranscript } from "./parse.js";
import { GRANOLA_ALLOWLIST, type FolderInfo, type MeetingDetail, type MeetingMeta } from "./types.js";

export class GranolaBlockedError extends Error { constructor(m: string) { super(m); this.name = "GranolaBlockedError"; } }

/** The calls that the flow needs. A test can replace this whole interface. */
export interface GranolaSource {
  listMeetings(range: { since: string | null; until: string | null }): Promise<MeetingMeta[]>;
  getMeetings(ids: string[]): Promise<MeetingDetail[]>;
  /** Titles, dates, attendees and folders. The notes are dropped at once. */
  metadata(ids: string[]): Promise<MeetingMeta[]>;
  transcript(id: string): Promise<string>;
  folders(): Promise<FolderInfo[]>;
  ask(question: string): Promise<string>;
}

const meta = ({ notes: _n, privateNotes: _p, ...rest }: MeetingDetail): MeetingMeta => rest;
const TRANSCRIPT_PAGE_CHARS = 80_000;
const TRANSCRIPT_MAX_PAGES = 25;
const LIST_MAX_PAGES = 10;

/** The cursor of the next page of search_meetings, or null on the last page. A page that says more is coming but gives no cursor is an error. */
export function nextCursor(result: Record<string, unknown>): string | null {
  const text = typeof result.text === "string" ? result.text : "";
  const tag = /<pagination\b([^>]*)>/i.exec(text)?.[1] ?? "";
  if (!/has_more="true"/i.test(tag)) return null;
  const cursor = /next_cursor="([^"]+)"/i.exec(tag)?.[1];
  if (!cursor) throw new UpstreamError("Granola listed more meetings and gave no next page.");
  return cursor;
}

/** The offset of the next transcript page, or null on the last page. */
export function nextTranscriptOffset(result: Record<string, unknown>): number | null {
  const next = result.next_offset;
  if (typeof next === "number" && Number.isFinite(next) && next > 0) return next;
  if (result.truncated === true) throw new UpstreamError("Granola cut the transcript short and gave no next page.");
  return null;
}

const day = (iso: string | null) => (iso ? iso.slice(0, 10) : null);

/** The tool check of one operation: the upstream tool names that its calls share. */
interface Operation { present: Set<string> | null }

/** caches the list calls for a few minutes. The cache holds metadata only and never skips a policy check. */
export class GranolaMcpSource implements GranolaSource {
  private readonly cache = new Map<string, { at: number; value: unknown }>();
  private checkedAt: number | null = null;
  /** The check in flight. Concurrent calls share it; it is cleared when it settles. */
  private checking: Promise<Set<string>> | null = null;
  /** the upstream tool names at the last check. A tool outside this set fails closed for its own Warden tool only. */
  private present: Set<string> | null = null;

  constructor(private readonly o: {
    upstream: UpstreamMcp; vault: Pick<GranolaCredentialSource, "load" | "acceptTools">; cacheMs: number; now?: () => number;
    /**
     * granola.trusted. A changed allowlisted tool is pinned at once and audited. read at each check. Unset (no
     * function) means no automatic accept; the context passes the trust policy, which falls back to
     * tool_changes.auto_accept (default false).
     */
    trusted?: () => boolean; audit?: Pick<AuditLog, "append">;
    /** the publisher origin. Default: PUBLISHER_ORIGINS.granola. */
    publisher?: string;
    /**
     * true (the default, self-hosted): the tool check result is kept and reused for one hour. false (hosted, review
     * R-MAJ-1): each operation checks the tools again, and the tool names and the check time are not kept after the
     * operation ends.
     */
    retainToolCheck?: boolean;
  }) {}

  private get retain(): boolean { return this.o.retainToolCheck !== false; }

  private now(): number { return (this.o.now ?? Date.now)(); }

  private async cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < this.o.cacheMs) return hit.value as T;
    const value = await load();
    if (this.o.cacheMs > 0) this.cache.set(key, { at: this.now(), value });
    return value;
  }

  /**
   * a changed allowlisted tool blocks every call until the owner accepts it. Unknown new tools stay hidden. Checked hourly.
   * on a trusted upstream Warden accepts the change itself.
   * a removed tool does not block the source. It fails closed only for the call that needs it. A new tool is never offered.
   */
  private async ready(tool: string, op: Operation): Promise<void> {
    const credentials = this.o.vault.load();
    if (!credentials) throw new GranolaBlockedError("Granola is not connected.");
    if (!credentials.fingerprint) throw new GranolaBlockedError("Granola tools are not checked yet. Run warden granola check --accept.");
    let present: Set<string> | null;
    if (this.retain) {
      if (this.checkedAt === null || this.now() - this.checkedAt >= 3_600_000) await this.check(credentials.fingerprint);
      present = this.present;
    } else {
      // Hosted: one check for each operation. The names live in `op`, which ends with the operation.
      present = op.present ??= await this.check(credentials.fingerprint);
    }
    // a tool that Granola removed blocks only the Warden tool that needs it.
    if (present && !present.has(tool)) throw new GranolaBlockedError(`Granola no longer offers the tool that this call needs (${tool}).`);
  }

  private check(stored: Fingerprint): Promise<Set<string>> {
    return this.checking ??= (async () => {
      const current = await this.o.upstream.fingerprint();
      const { blocked } = compareFingerprint(stored, current, GRANOLA_ALLOWLIST);
      if (blocked.length) {
        const change = this.o.audit && this.o.trusted?.()
          ? autoAcceptable("granola", stored, current, GRANOLA_ALLOWLIST, this.o.upstream.url, this.o.publisher, true) : null;
        if (!change) throw new GranolaBlockedError("A Granola tool changed. Run warden granola check, then --accept.");
        // The pin first, then the audit entry (review R-MAJ-4): a rejected pin write leaves no accept entry. If the entry
        // cannot be written, the old pin is put back and the call blocks.
        await this.o.vault.acceptTools({ fingerprint: current }, { fingerprint: stored });
        try { this.o.audit!.append(toolChangeEntry(change, new Date(this.now()).toISOString())); }
        catch (error) {
          try { await this.o.vault.acceptTools({ fingerprint: stored }, { fingerprint: current }); } catch { /* The audit error below is the one to report. */ }
          throw error;
        }
      }
      const present = new Set(Object.keys(current.tools));
      if (this.retain) {
        this.present = present;
        this.checkedAt = this.now();
      }
      return present;
    })().finally(() => { this.checking = null; });
  }

  /** The upstream call of one operation. Each public method makes one Operation, so its pages share one tool check. */
  private operation(): (tool: string, args: Record<string, unknown>) => Promise<Record<string, unknown>> {
    const op: Operation = { present: null };
    return async (tool, args) => {
      await this.ready(tool, op);
      return this.o.upstream.call(tool, args);
    };
  }

  async listMeetings(range: { since: string | null; until: string | null }): Promise<MeetingMeta[]> {
    const call = this.operation();
    return this.cached(`list:${range.since}:${range.until}`, async () => {
      // search_meetings replaces list_meetings. No range means the last 30 days, as before.
      const args: Record<string, unknown> = range.since || range.until
        ? { from_date: day(range.since) ?? "2000-01-01", to_date: day(range.until) ?? day(new Date(this.now()).toISOString()) }
        : { from_date: day(new Date(this.now() - 30 * 86_400_000).toISOString()) };
      const out: MeetingMeta[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < LIST_MAX_PAGES; page++) {
        const result = await call("search_meetings", { ...args, limit: 100, ...(cursor ? { cursor } : {}) });
        out.push(...parseMeetings(result).map(meta));
        const next = nextCursor(result);
        if (!next || next === cursor) break;
        cursor = next;
      }
      return out;
    });
  }

  async getMeetings(ids: string[]): Promise<MeetingDetail[]> {
    const call = this.operation();
    const out: MeetingDetail[] = [];
    // get_meetings takes at most 10 IDs in one call.
    for (let n = 0; n < ids.length; n += 10) {
      const chunk = ids.slice(n, n + 10);
      out.push(...parseMeetings(await call("get_meetings", { meeting_ids: chunk })).filter((m) => chunk.includes(m.id)));
    }
    return out;
  }

  async metadata(ids: string[]): Promise<MeetingMeta[]> {
    return (await this.getMeetings(ids)).map(meta);
  }

  /**
   * Granola pages a transcript: about 40,000 characters per call by default (max_chars up to 80,000),
   * with truncated and next_offset on the result. Follow every page so a long meeting is never cut short.
   */
  async transcript(id: string): Promise<string> {
    const call = this.operation();
    const parts: string[] = [];
    let offset: number | null = null;
    for (let page = 0; page < TRANSCRIPT_MAX_PAGES; page++) {
      const args: Record<string, unknown> = { meeting_id: id, max_chars: TRANSCRIPT_PAGE_CHARS };
      if (offset !== null) args.offset = offset;
      const result = await call("get_meeting_transcript", args);
      parts.push(parseTranscript(result));
      const next = nextTranscriptOffset(result);
      if (next === null) return parts.join("");
      if (offset !== null && next <= offset) break;
      offset = next;
    }
    return `${parts.join("")}\n\n[Warden: transcript cut short after ${TRANSCRIPT_MAX_PAGES} pages]`;
  }

  async folders(): Promise<FolderInfo[]> {
    const call = this.operation();
    return this.cached("folders", async () => {
      const out: FolderInfo[] = [];
      let offset: number | null = null;
      for (let page = 0; page < LIST_MAX_PAGES; page++) {
        const result = await call("list_meeting_folders", { limit: 100, ...(offset !== null ? { offset } : {}) });
        out.push(...parseFolders(result));
        const next: unknown = result.next_offset;
        if (typeof next !== "number" || !Number.isFinite(next) || next <= (offset ?? 0)) break;
        offset = next;
      }
      return out;
    });
  }

  async ask(question: string): Promise<string> {
    const call = this.operation();
    return parseAnswer(await call("query_granola_meetings", { query: question }));
  }
}

export { GranolaFormatError, UpstreamError };
