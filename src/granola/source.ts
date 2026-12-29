import type { AuditLog } from "../audit.js";
import { compareFingerprint, sameFingerprint, UpstreamError, UpstreamMcp, type Fingerprint, type UpstreamSession } from "../upstream/mcp.js";
import { autoAcceptable, toolChangeEntry } from "../upstream/trust.js";
import type { GranolaCredentialSource } from "../ports/connector-credentials.js";
import { addFolderNames, mergeDuplicates, mergeFolders } from "./duplicates.js";
import { GranolaFormatError, GranolaPageError, parseAnswer, parseFolderPage, parseMeetingPage, parseTranscriptPage, refusePrivateNotes, withName } from "./parse.js";
import { GRANOLA_ALLOWLIST, type FolderInfo, type MeetingDetail, type MeetingMeta, type ReadMeeting } from "./types.js";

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
/**
 * The ways to count a transcript. Granola does not say if it counts code points or UTF-16 units, or if the end of a list page includes the line break
 * after its last line. One way must fit every offset and the total of a transcript.
 */
const TRANSCRIPT_COUNTS: ReadonlyArray<{ size: (text: string) => number; lineBreak: number }> = [0, 1].flatMap((lineBreak) => [
  { size: (text: string) => text.length, lineBreak }, { size: (text: string) => [...text].length, lineBreak },
]);

const day = (iso: string | null) => (iso ? iso.slice(0, 10) : null);

/** What the calls of one operation share: the MCP session, and the upstream tool names of the tool check. */
interface Operation { session: UpstreamSession; present: Set<string> | null }
type Call = (tool: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** caches the folder list for a few minutes. Meetings are never cached: their folders decide what may leave, so each check reads them again. */
export class GranolaMcpSource implements GranolaSource {
  private readonly cache = new Map<string, { at: number; value: unknown }>();
  private checkedAt: number | null = null;
  /** Goes up when a tool check starts and when a kept result is ended. Only the check that holds the latest number keeps its result. */
  private checkSeq = 0;
  /** The check in flight, in the retained mode only. Concurrent calls share it; it is cleared when it settles or when clearCheck() runs. */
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
    this.pinned();
    let present: Set<string> | null;
    if (this.retain) {
      // A check that did not keep its result still gives its own tool names to the operations that waited for it.
      if (this.checkedAt === null || this.now() - this.checkedAt >= 3_600_000) present = await this.sharedCheck(op.session);
      else present = this.present;
    } else {
      // Hosted: one check for each operation, on its own session. Concurrent operations never share it.
      // The names live in `op`, which ends with the operation.
      present = op.present ??= await this.check(op.session);
    }
    this.offers(tool, present);
  }

  /** Join the check in flight, or start one. clearCheck() can already have replaced it when it settles, so it clears only itself. */
  private sharedCheck(session: UpstreamSession): Promise<Set<string>> {
    if (this.checking) return this.checking;
    const run: Promise<Set<string>> = this.check(session).finally(() => { if (this.checking === run) this.checking = null; });
    return this.checking = run;
  }

  private pinned(): Fingerprint {
    const credentials = this.o.vault.load();
    if (!credentials) throw new GranolaBlockedError("Granola is not connected.");
    if (!credentials.fingerprint) throw new GranolaBlockedError("Granola tools are not checked yet. Run warden granola check --accept.");
    return credentials.fingerprint;
  }

  private offers(tool: string, present: Set<string> | null): void {
    // a tool that Granola removed blocks only the Warden tool that needs it.
    if (present && !present.has(tool)) throw new GranolaBlockedError(`Granola no longer offers the tool that this call needs (${tool}).`);
  }

  private async check(session: UpstreamSession): Promise<Set<string>> {
    const verify = this.startCheck();
    return verify(await session.fingerprint());
  }

  /**
   * Start a tool check, before tools/list is sent. A kept result ends here, so it does not outlive a check that fails.
   * The pin of this moment is the one that the check expects.
   */
  private startCheck(): (current: Fingerprint) => Promise<Set<string>> {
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
  private async verify(current: Fingerprint, expected: Fingerprint, seq: number): Promise<Set<string>> {
    const stored = this.pinned();
    // Another check or the owner accepted new tools after this one started. This tool list can be older than that pin.
    if (!sameFingerprint(stored, expected)) throw new GranolaBlockedError("The accepted Granola tools changed during the check. Try again.");
    const { blocked } = compareFingerprint(stored, current, GRANOLA_ALLOWLIST);
    if (blocked.length) {
      const change = this.o.audit && this.o.trusted?.()
        ? autoAcceptable("granola", stored, current, GRANOLA_ALLOWLIST, this.o.upstream.url, this.o.publisher, true) : null;
      if (!change) throw new GranolaBlockedError("A Granola tool changed. Run warden granola check, then --accept.");
      // The tools changed, so a result that a newer check kept must not serve calls during the pin write.
      this.checkedAt = null;
      // Audit first, then the pin (review RR-MAJ-1). A pin is never saved without its accept entry. If the entry
      // cannot be written, the old pin stays and the call blocks. If the pin write fails, the call blocks and the next
      // check finds the change again: an extra accept entry is possible, a pin without an entry is not.
      this.o.audit!.append(toolChangeEntry(change, new Date(this.now()).toISOString()));
      await this.o.vault.acceptTools({ fingerprint: current }, { fingerprint: stored });
      // The pin is new now. A result that a newer check kept during the write belongs to the old pin.
      if (this.checkSeq !== seq) this.clearCheck();
    }
    const present = new Set(Object.keys(current.tools));
    if (this.retain && this.checkSeq === seq) {
      this.present = present;
      this.checkedAt = this.now();
    }
    return present;
  }

  /**
   * Run one operation. Each public method makes one Operation, so its pages share one tool check and one MCP session.
   * Each call passes the tool check first, on the same session. A retry on a new session checks the tools of that one.
   */
  private operation<T>(work: (call: Call) => Promise<T>): Promise<T> {
    return this.o.upstream.session((session) => {
      const op: Operation = { session, present: null };
      return work(async (tool, args) => {
        await this.ready(tool, op);
        return session.call(tool, args, () => {
          const verify = this.startCheck();
          return async (current) => {
            op.present = await verify(current);
            this.offers(tool, op.present);
          };
        });
      });
    });
  }

  /** Every meeting of one call, from all its pages. A page that Warden cannot read fails the whole call: the missing part can hold a copy that disagrees. `names` gets the folder names of the pages. */
  private async allPages(call: Call, tool: string, args: Record<string, unknown>, names: Map<string, string>): Promise<ReadMeeting[]> {
    const out: ReadMeeting[] = [];
    const totals: number[] = [];
    const sent = new Set<string>();
    for (let cursor: string | null = null, page = 0; page < LIST_MAX_PAGES; page++) {
      const read = parseMeetingPage(await call(tool, { ...args, ...(cursor !== null ? { cursor } : {}) }));
      out.push(...read.meetings);
      addFolderNames(names, read.folderNames);
      if (read.total !== null) totals.push(read.total);
      cursor = read.cursor;
      if (cursor === null) {
        if (totals.some((total) => total !== out.length)) throw new GranolaPageError("Granola did not list every meeting.");
        return out;
      }
      if (sent.has(cursor)) throw new GranolaPageError("Granola repeated a page of the meeting list.");
      sent.add(cursor);
    }
    throw new GranolaPageError("Granola listed more meetings than Warden can read.");
  }

  async listMeetings(range: { since: string | null; until: string | null }): Promise<MeetingMeta[]> {
    return this.operation(async (call) => {
      // search_meetings replaces list_meetings. No range means the last 30 days, as before.
      const args: Record<string, unknown> = range.since || range.until
        ? { from_date: day(range.since) ?? "2000-01-01", to_date: day(range.until) ?? day(new Date(this.now()).toISOString()) }
        : { from_date: day(new Date(this.now() - 30 * 86_400_000).toISOString()) };
      const names = new Map<string, string>();
      return mergeDuplicates(await this.allPages(call, "search_meetings", { ...args, limit: 100 }, names), names).map(meta);
    });
  }

  async getMeetings(ids: string[]): Promise<MeetingDetail[]> {
    return this.operation(async (call) => {
      const out: ReadMeeting[] = [];
      const names = new Map<string, string>();
      // get_meetings takes at most 10 IDs in one call.
      for (let n = 0; n < ids.length; n += 10) {
        const chunk = ids.slice(n, n + 10);
        out.push(...(await this.allPages(call, "get_meetings", { meeting_ids: chunk }, names)).filter((m) => chunk.includes(m.id)));
      }
      return mergeDuplicates(out, names);
    });
  }

  async metadata(ids: string[]): Promise<MeetingMeta[]> {
    return (await this.getMeetings(ids)).map(meta);
  }

  /**
   * Granola pages a transcript: about 40,000 characters per call by default (max_chars up to 80,000),
   * with truncated and next_offset on the result. Follow every page so a long meeting is never cut short.
   * A transcript that Warden cannot read to its end is an error, so the approval stays usable.
   * A page that names another meeting is an error too, so its text never comes back under this approval.
   */
  async transcript(id: string): Promise<string> {
    return this.operation(async (call) => {
      let transcript = "";
      let total: number | null = null;
      let counts = TRANSCRIPT_COUNTS;
      /** Where the line break after the last list page must be, or null when the last page was text. */
      let breakAt: number | null = null;
      for (let offset: number | null = null, page = 0; page < TRANSCRIPT_MAX_PAGES; page++) {
        const read = parseTranscriptPage(await call("get_meeting_transcript", { meeting_id: id, max_chars: TRANSCRIPT_PAGE_CHARS, ...(offset !== null ? { offset } : {}) }), id);
        // A text page can end inside a word. A list page holds whole lines.
        transcript += read.lines && transcript && read.text ? `\n${read.text}` : read.text;
        // A way to count that includes a line break after a list page fits only when the next page gives that line break.
        if (breakAt !== null && transcript[breakAt] !== "\n") counts = counts.filter(({ lineBreak }) => !lineBreak);
        if (!counts.length) throw new GranolaPageError("The pages of the transcript do not follow each other.");
        if (read.total !== null && total !== null && read.total !== total) throw new GranolaPageError("Granola gave two totals for one transcript.");
        total ??= read.total;
        if (total !== null && (read.offset ?? offset ?? 0) > total) throw new GranolaPageError("Granola gave a transcript page after the end of the transcript.");
        if (read.offset === null) {
          // Two pages can split a tag, so no page alone shows it.
          refusePrivateNotes(transcript);
          if (total !== null && !counts.some(({ size }) => size(transcript) === total)) throw new GranolaPageError("Granola did not give the whole transcript.");
          return transcript;
        }
        // Without text, an offset can only skip a part. The line break of an empty list page must not hide that.
        if (!read.text) throw new GranolaPageError("Granola gave an empty page before the end of the transcript.");
        if (read.offset <= (offset ?? 0)) throw new GranolaPageError("Granola repeated a page of the transcript.");
        // The next page starts where this one ends, by one way to count for all pages. Another offset is a gap or an overlap.
        const next = read.offset;
        counts = counts.filter(({ size, lineBreak }) => size(transcript) + (read.lines ? lineBreak : 0) === next);
        if (!counts.length) throw new GranolaPageError("The pages of the transcript do not follow each other.");
        breakAt = read.lines ? transcript.length : null;
        offset = read.offset;
      }
      throw new GranolaPageError("Granola gave a longer transcript than Warden can read.");
    });
  }

  async folders(): Promise<FolderInfo[]> {
    return this.cached("folders", () => this.operation(async (call) => {
      const out: ReturnType<typeof parseFolderPage>["folders"] = [];
      const totals: number[] = [];
      /** The entries of all pages, with the copies of a folder. The total counts them too. */
      let entries = 0;
      for (let offset: number | null = null, page = 0; page < LIST_MAX_PAGES; page++) {
        const read = parseFolderPage(await call("list_meeting_folders", { limit: 100, ...(offset !== null ? { offset } : {}) }));
        out.push(...read.folders);
        entries += read.rows;
        if (read.total !== null) totals.push(read.total);
        if (read.offset === null) {
          if (totals.some((total) => total !== entries)) throw new GranolaPageError("Granola did not list every folder.");
          return mergeFolders(out).map(withName);
        }
        if (read.offset <= (offset ?? 0)) throw new GranolaPageError("Granola repeated a page of the folder list.");
        // The offset counts the entries, also the copies of a folder. Another offset is a gap or an overlap.
        if (read.offset !== (offset ?? 0) + read.rows) throw new GranolaPageError("The pages of the folder list do not follow each other.");
        offset = read.offset;
      }
      throw new GranolaPageError("Granola listed more folders than Warden can read.");
    }));
  }

  async ask(question: string): Promise<string> {
    return parseAnswer(await this.operation((call) => call("query_granola_meetings", { query: question })));
  }
}

export { GranolaFormatError, GranolaPageError, UpstreamError };
