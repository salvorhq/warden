import { describe, expect, it } from "vitest";
import type { AuditEntry } from "../src/audit.js";
import { activityGroups, BURST_GAP_MS, BURST_MIN_SIZE, burstKey, burstSummary, groupActivity } from "../src/web/activity.js";
import { auditPage, spanText } from "../src/web/pages.js";
import { toolChangeEntry, trustEntry } from "../src/upstream/trust.js";

// bursts of repeat entries with no request_id and no task_id fold into one group. Fictional data only.

const NOW = Date.parse("2026-11-12T12:00:00Z");
const MIN = 60_000;
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const transcript = (msAgo: number, over: Partial<AuditEntry> = {}): AuditEntry => ({
  ts: at(msAgo), agent: "grokbot", tool: "granola_get_transcript", question: null, purpose: "Prepare a summary", task_id: null, jev: null,
  items: [{ resource: "granola:meeting:fictional-1", rule: "allow granola", decision: "allow", outcome: "returned" }],
  approval_path: "none", weak: false, status: "ok", request_id: null, source: "granola", args: { title: "Fictional standup" } as never, ...over,
});
const blocked = (msAgo: number, over: Partial<AuditEntry> = {}) =>
  transcript(msAgo, { items: [{ resource: "granola:meeting:fictional-1", rule: "deny granola", decision: "deny", outcome: "denied" }], status: "rejected", ...over });
// a historical GAIA capture entry. Warden no longer writes it, but old audit logs hold it and must still read well.
const capture = (msAgo: number, tool: "claude-code" | "codex" = "claude-code"): AuditEntry => ({
  ts: at(msAgo), agent: "warden-memory", tool: "memory_capture", question: null, purpose: null, task_id: null, jev: null, items: [],
  approval_path: "none", weak: false, status: "ok", request_id: null, source: "memory",
  memory: { event: "edit", category: "memory", tool, kind: "notes", index: false, root: "~/.fictional", path: ".fictional/notes/secret-plan.md",
    project: null, machine: "m-1", version: 1, capture_method: "file", content_hmac: null, file_mtime: null, redactions: [] } as never,
});

/** Rows newest first, as the page gets them. */
const rows = (entries: AuditEntry[]) => entries.map((entry, i) => ({ seq: 1000 - i, entry }));
const shape = (entries: AuditEntry[]) => activityGroups(rows(entries)).map((g) => `${g.kind}:${g.rows.length}`);

describe("activityGroups", () => {
  it("names the constants", () => {
    expect(BURST_GAP_MS).toBe(5 * 60 * 1000);
    expect(BURST_MIN_SIZE).toBe(2);
  });

  it("joins at a gap of exactly 5 minutes and breaks at 5 minutes and 1 ms", () => {
    expect(shape([transcript(0), transcript(BURST_GAP_MS)])).toEqual(["burst:2"]);
    expect(shape([transcript(0), transcript(BURST_GAP_MS + 1)])).toEqual(["single:1", "single:1"]);
    // Each gap counts on its own: three entries 5 minutes apart span 10 minutes and still join.
    expect(shape([transcript(0), transcript(5 * MIN), transcript(10 * MIN)])).toEqual(["burst:3"]);
  });

  it("breaks on a different agent, tool, source or memory source type", () => {
    expect(shape([transcript(0), transcript(MIN, { agent: "claude-code" })])).toEqual(["single:1", "single:1"]);
    expect(shape([transcript(0), transcript(MIN, { tool: "granola_get_meeting" })])).toEqual(["single:1", "single:1"]);
    expect(shape([transcript(0, { tool: "get_messages", source: "email" }), transcript(MIN, { tool: "get_messages", source: "whatsapp" })]))
      .toEqual(["single:1", "single:1"]);
    expect(shape([capture(0), capture(MIN, "codex")])).toEqual(["single:1", "single:1"]);
    expect(shape([capture(0), capture(MIN), capture(2 * MIN)])).toEqual(["burst:3"]);
  });

  it("never joins a blocked call with an allowed one, or a waiting one with a done one", () => {
    expect(shape([transcript(0), blocked(MIN)])).toEqual(["single:1", "single:1"]);
    expect(shape([blocked(0), blocked(MIN)])).toEqual(["burst:2"]);
    const pending = transcript(MIN, { items: [{ resource: "granola:meeting:fictional-1", rule: "ask", decision: "ask", outcome: "pending" }] });
    expect(shape([transcript(0), pending])).toEqual(["single:1", "single:1"]);
    expect(shape([transcript(0), transcript(MIN, { status: "not_available" })])).toEqual(["single:1", "single:1"]);
  });

  it("does not use per-entry details in the key", () => {
    expect(burstKey(transcript(0))).toBe(burstKey(transcript(MIN, { args: { title: "Another meeting" } as never, purpose: "Other" })));
  });

  it("keeps id groups as, and they come first", () => {
    const req = (msAgo: number, tool: AuditEntry["tool"]) => transcript(msAgo, { tool, request_id: "req-1" });
    const list = [req(0, "owner_decision"), transcript(MIN), transcript(2 * MIN), req(3 * MIN, "granola_get_transcript")];
    const groups = activityGroups(rows(list));
    expect(groups.map((g) => `${g.kind}:${g.rows.length}`)).toEqual(["id:2", "burst:2"]);
    expect(groups[0]!.rows.map((r) => r.entry.tool)).toEqual(["owner_decision", "granola_get_transcript"]);
    // The id groups are the same as groupActivity makes.
    const idOnly = groupActivity(rows(list)).filter((g) => g.length > 1);
    expect(idOnly.map((g) => g.map((r) => r.seq))).toEqual([groups[0]!.rows.map((r) => r.seq)]);
    // A task_id groups too, and it never joins a burst.
    const task = transcript(0, { task_id: "t-1" });
    expect(shape([task, transcript(MIN), transcript(2 * MIN, { task_id: "t-1" })])).toEqual(["id:2", "single:1"]);
  });

  it("breaks a burst at an entry with an id between two burst entries", () => {
    expect(shape([transcript(0), transcript(MIN, { request_id: "req-2" }), transcript(2 * MIN)])).toEqual(["single:1", "single:1", "single:1"]);
  });

  it("breaks a burst at any other entry between, and keeps the order newest first", () => {
    const list = [transcript(0), transcript(MIN), capture(2 * MIN), capture(3 * MIN), transcript(4 * MIN), blocked(5 * MIN), transcript(6 * MIN), transcript(7 * MIN)];
    const groups = activityGroups(rows(list));
    expect(groups.map((g) => `${g.kind}:${g.rows.length}`)).toEqual(["burst:2", "burst:2", "single:1", "single:1", "burst:2"]);
    expect(groups.flatMap((g) => g.rows.map((r) => r.seq))).toEqual(rows(list).map((r) => r.seq));
  });

  it("splits a run in two at a gap over 5 minutes", () => {
    const list = [transcript(0), transcript(MIN), transcript(2 * MIN), transcript(9 * MIN), transcript(10 * MIN), transcript(11 * MIN)];
    expect(shape(list)).toEqual(["burst:3", "burst:3"]);
  });

  it("keeps single entries single, and works on old entries with no optional fields", () => {
    expect(shape([])).toEqual([]);
    expect(shape([transcript(0)])).toEqual(["single:1"]);
    const old = (msAgo: number): AuditEntry => ({ ts: at(msAgo), agent: "old-agent", tool: "ask", question: "q", purpose: null, task_id: null, jev: null,
      items: [], approval_path: "none", weak: false, status: "ok", request_id: null });
    expect(shape([old(0), old(MIN)])).toEqual(["burst:2"]);
  });

  it("folds rule changes of one type", () => {
    const rule = (msAgo: number, action: "create" | "delete"): AuditEntry => ({ ts: at(msAgo), agent: "owner", tool: "rule_change", question: null, purpose: null,
      task_id: null, jev: null, items: [], approval_path: "owner", weak: false, status: action === "create" ? "rule_created" : "rule_deleted", request_id: null,
      rule: { action, id: 1, ...(action === "create" ? { after: {} } : { before: {} }) } as never });
    expect(shape([rule(0, "create"), rule(MIN, "create"), rule(2 * MIN, "delete")])).toEqual(["burst:2", "single:1"]);
    expect(burstSummary([rule(0, "create"), rule(MIN, "create")])).toBe("You added 2 rules");
  });

  it("folds trust changes of one upstream and flag, and breaks on another upstream", () => {
    const trust = (msAgo: number, upstream: "granola" | "notion", trusted = true) => trustEntry({ upstream, trusted, by: "config" }, at(msAgo));
    expect(shape([trust(0, "granola"), trust(MIN, "granola")])).toEqual(["burst:2"]);
    expect(burstKey(trust(0, "granola"))).toBe(burstKey(trust(MIN, "granola")));
    expect(shape([trust(0, "granola"), trust(MIN, "notion")])).toEqual(["single:1", "single:1"]);
    expect(shape([trust(0, "granola"), trust(MIN, "granola", false)])).toEqual(["single:1", "single:1"]);
    // The upstream in the key breaks the burst even when the source is the same.
    expect(shape([trust(0, "granola"), { ...trust(MIN, "notion"), source: "granola" }])).toEqual(["single:1", "single:1"]);
  });

  it("folds tool changes of one upstream and flag, and breaks on another upstream", () => {
    const change = (msAgo: number, upstream: "granola" | "notion", auto_accepted = true) => toolChangeEntry({ upstream, origin: "https://fictional.example",
      changed: ["fictional_tool"], hashes: { fictional_tool: { before: "a", after: "b" } }, hidden_new: [], missing: [], auto_accepted }, at(msAgo));
    expect(shape([change(0, "granola"), change(MIN, "granola")])).toEqual(["burst:2"]);
    expect(burstKey(change(0, "granola"))).toBe(burstKey(change(MIN, "granola")));
    expect(shape([change(0, "granola"), change(MIN, "notion")])).toEqual(["single:1", "single:1"]);
    expect(shape([change(0, "granola"), change(MIN, "granola", false)])).toEqual(["single:1", "single:1"]);
    expect(shape([change(0, "granola"), { ...change(MIN, "notion"), source: "granola" }])).toEqual(["single:1", "single:1"]);
  });
});

describe("burstSummary", () => {
  const many = (n: number, make: (msAgo: number) => AuditEntry) => Array.from({ length: n }, (_, i) => make(i * MIN));

  it("counts the things for the common tools", () => {
    expect(burstSummary(many(24, transcript))).toBe("Grokbot read 24 Granola transcripts");
    expect(burstSummary(many(31, capture))).toBe("GAIA captured 31 changes to memory files");
    expect(burstSummary(many(3, (t) => transcript(t, { tool: "gcal_get_event", source: "gcal" })))).toBe("Grokbot opened 3 events in your calendar");
    expect(burstSummary(many(4, (t) => transcript(t, { tool: "gdrive_read_file", source: "gdrive" })))).toBe("Grokbot read 4 files in your Google Drive");
    expect(burstSummary(many(2, (t) => transcript(t, { tool: "notion_fetch", source: undefined })))).toBe("Grokbot read 2 Notion pages");
  });

  it("counts the calls for searches and message reads, and never names a sender", () => {
    const read = (t: number) => transcript(t, { tool: "get_messages", source: "email", args: { from: "rita@agency.example" } as never });
    expect(burstSummary(many(6, read))).toBe("Grokbot read your email 6 times");
    expect(burstSummary(many(5, (t) => transcript(t, { tool: "search_messages", source: "whatsapp" })))).toBe("Grokbot searched your WhatsApp 5 times");
    expect(burstSummary(many(2, (t) => transcript(t, { tool: "gcal_list_events", source: "gcal", args: { calendar: "Family" } as never }))))
      .toBe("Grokbot read your calendar 2 times");
    expect(burstSummary(many(6, read))).not.toContain("rita");
  });

  it("says \"your\" once for a message source, known or not", () => {
    for (const tool of ["get_messages", "search_messages"] as const) {
      for (const src of [undefined, "fictional-source"]) {
        const line = burstSummary(many(3, (t) => transcript(t, { tool, source: src as never })));
        expect(line.match(/your messages/g)).toHaveLength(1);
        expect(line).not.toContain("your your");
      }
    }
    expect(burstSummary(many(3, (t) => transcript(t, { tool: "get_messages", source: undefined })))).toBe("Grokbot read your messages 3 times");
    expect(burstSummary(many(2, (t) => transcript(t, { tool: "search_messages", source: "email" })))).toBe("Grokbot searched your email 2 times");
  });

  it("says blocked, waiting and failed calls", () => {
    expect(burstSummary(many(5, blocked))).toBe("Grokbot was blocked 5 times trying to read a Granola transcript");
    const pending = (t: number) => transcript(t, { items: [{ resource: "granola:x", rule: "ask", decision: "ask", outcome: "pending" }] });
    expect(burstSummary(many(3, pending))).toBe("Grokbot asked 3 times to read a Granola transcript");
    expect(burstSummary(many(2, (t) => transcript(t, { status: "not_available" })))).toBe("Grokbot tried 2 times to read a Granola transcript");
  });

  it("falls back to the tool name when it has no plural", () => {
    expect(burstSummary(many(3, (t) => transcript(t, { tool: "submit_feedback", source: undefined })))).toBe("Grokbot: 3 Submit feedback calls");
    expect(burstSummary(many(2, (t) => transcript(t, { tool: "notion_get_users", source: undefined })))).toBe("Grokbot: 2 Notion get users calls");
  });

  it("never puts a path, a title or a purpose in the line", () => {
    const line = burstSummary(many(3, capture)) + burstSummary(many(3, transcript));
    for (const detail of ["secret-plan", ".fictional", "Fictional standup", "Prepare a summary", "fictional-1"]) expect(line).not.toContain(detail);
  });
});

describe("Activity page with bursts", () => {
  const list = [
    ...Array.from({ length: 24 }, (_, i) => transcript(i * MIN)),
    transcript(30 * MIN, { request_id: "req-9", tool: "owner_decision", status: "decision_recorded" }),
    capture(40 * MIN),
  ];
  const render = (view: "grouped" | "flat") => auditPage(rows(list), { kind: "all", agent: "", limit: 100, view }, ["grokbot"], { ok: true }, NOW).html;

  it("shows the count, the span and the summary in the burst header, behind a details element", () => {
    const page = render("grouped");
    const bursts = page.match(/<li class="entry thread burst">[\s\S]*?<\/details><\/li>/g) ?? [];
    expect(bursts).toHaveLength(1);
    const burst = bursts[0]!;
    expect(burst).toContain("<details><summary>");
    expect(burst).toContain('<span class="what">Grokbot read 24 Granola transcripts</span>');
    expect(burst).toContain('<span class="count">24 entries</span>');
    expect(burst).toMatch(/<span class="span"><time datetime="2026-11-12T11:37:00.000Z"[^>]*>23 min ago<\/time> to <time datetime="2026-11-12T12:00:00.000Z"[^>]*>just now<\/time><\/span><span>23 min<\/span>/);
    expect(burst.match(/<li class="entry"><a href="\/audit\/\d+">/g)).toHaveLength(24);
    expect(burst).not.toContain("Fictional standup");
    // The id entry and the capture stay single rows: one entry each.
    expect(page.match(/<li class="entry"><a href="\/audit\/\d+">/g)).toHaveLength(26);
    expect(page).toContain('<p class="view-switch"><span>View</span>');
  });

  it("says under 1 min without over, and shows one label when both ends read the same", () => {
    // A short burst just now, then a burst whose ends both read "2h ago". Hours do not depend on the time zone.
    const short = [transcript(0), transcript(20_000)];
    const old = [transcript(120 * MIN), transcript(123 * MIN)];
    const page = auditPage(rows([...short, ...old]), { kind: "all", agent: "", limit: 100, view: "grouped" }, ["grokbot"], { ok: true }, NOW).html;
    const bursts = page.match(/<li class="entry thread burst">[\s\S]*?<\/details><\/li>/g) ?? [];
    expect(bursts).toHaveLength(2);
    expect(bursts[0]).toMatch(/<span class="span"><time [^>]*>just now<\/time><\/span><span>under 1 min<\/span>/);
    expect(bursts[1]).toMatch(/<span class="span"><time datetime="2026-11-12T10:00:00.000Z"[^>]*>2h ago<\/time><\/span><span>3 min<\/span>/);
    expect(page).not.toContain("over under");
    expect(page).not.toMatch(/2h ago<\/time> to /);
  });

  it("rounds the span down and says over only past the whole minutes", () => {
    const span = (ms: number) => spanText(rows([transcript(0), transcript(ms)]));
    expect(span(59_000)).toBe("under 1 min");
    expect(span(MIN)).toBe("1 min");
    expect(span(MIN + 1)).toBe("over 1 min");
    expect(span(5 * MIN)).toBe("5 min");
    expect(span(5 * MIN + 30_000)).toBe("over 5 min");
    expect(span(60 * MIN)).toBe("1h");
    expect(span(90 * MIN)).toBe("1h 30 min");
    expect(span(90 * MIN + 1)).toBe("over 1h 30 min");
  });

  it("keeps the flat view flat", () => {
    const flat = render("flat");
    expect(flat).not.toContain("<details>");
    expect(flat).not.toContain("thread");
    expect(flat.match(/<li class="entry"><a href="\/audit\/\d+">/g)).toHaveLength(26);
    expect(flat.match(/Grokbot read a Granola transcript/g)).toHaveLength(24);
  });
});
