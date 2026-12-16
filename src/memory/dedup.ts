import { statement } from "../store/sqlite/statements.js";
import type Database from "better-sqlite3";
import type { AuditLog } from "../audit.js";
import type { JevResolver } from "../resolver/jev.js";
import { redact } from "./redact.js";
import { FORGOTTEN } from "./store.js";

/**
 * duplicate and conflict proposals. Warden splits the current memory items into short claims, picks pairs from
 * different items that share words, and asks a judge whether each pair states the same claim, conflicting claims or
 * unrelated claims. Warden only PROPOSES groups. It never merges, rewrites or deletes an item, it keeps both sources
 * of a conflict, and it never treats the newest claim as the true one.
 *
 * Privacy: the Jev judge sends the claim text (after redaction) to OpenRouter. That is a new outbound data flow, so
 * it is off unless the owner sets memory.dedup.enabled in config.yaml.
 */

export interface PairJudgement { same: number | null; conflict: number | null }

export interface DuplicateJudge {
  readonly model: string | null;
  judge(pairs: Array<{ a: string; b: string }>): Promise<PairJudgement[]>;
}

const BATCH = 10;

/** The Jev judge: two nouls for each pair, ten pairs in one request. */
export class JevDuplicateJudge implements DuplicateJudge {
  model: string | null = null;
  constructor(private readonly jev: Pick<JevResolver, "nouls">, private readonly configuredModel: string) {}

  async judge(pairs: Array<{ a: string; b: string }>): Promise<PairJudgement[]> {
    const out: PairJudgement[] = [];
    for (let start = 0; start < pairs.length; start += BATCH) {
      const batch = pairs.slice(start, start + BATCH);
      const questions: Record<string, string> = {};
      batch.forEach((_p, i) => {
        questions[`same_${i}`] = `Do state.pairs[${i}].a and state.pairs[${i}].b state the same claim, so that one of them repeats the other?`;
        questions[`conflict_${i}`] = `Do state.pairs[${i}].a and state.pairs[${i}].b make claims that contradict each other, so that both cannot be true?`;
      });
      const { answers, model } = await this.jev.nouls({ pairs: batch }, questions);
      this.model = model ?? this.configuredModel;
      batch.forEach((_p, i) => out.push({ same: answers[`same_${i}`] ?? null, conflict: answers[`conflict_${i}`] ?? null }));
    }
    return out;
  }
}

export interface Claim { file_id: number; version_id: number; text: string; source_tool: string; path: string; project: string | null }

const STOP = new Set(("the a an and or but of to in on at for with by from is are was were be been it this that these those as not no " +
  "use uses used always never only all any each when then than so do does did can will would should must have has had you your " +
  "we our they their he she his her its i me my").split(" "));
const words = (text: string) => new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w)));

/** One claim per Markdown bullet or line. Headings, code fences, empty lines and forgotten text are not claims. */
export function claimsOf(content: string, maxChars: number): string[] {
  const out: string[] = [];
  let fence = false;
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("```")) { fence = !fence; continue; }
    if (fence || !line || line.startsWith("#") || line.includes(FORGOTTEN)) continue;
    const text = line.replace(/^(?:[-*+]|\d+[.)])\s+/, "").replace(/^\[[ xX]\]\s+/, "").trim();
    if (text.length < 15 || words(text).size < 3) continue;
    out.push(text.length > maxChars ? `${text.slice(0, maxChars - 3)}...` : text);
  }
  return out;
}

/** Pairs of claims from different items that share words. The best overlap first. Exact repeats count too. */
export function candidatePairs(claims: Claim[], maxPairs: number): Array<{ a: Claim; b: Claim; overlap: number }> {
  const sets = claims.map((c) => words(c.text));
  const pairs: Array<{ a: Claim; b: Claim; overlap: number }> = [];
  for (let i = 0; i < claims.length; i++) {
    for (let j = i + 1; j < claims.length; j++) {
      if (claims[i]!.file_id === claims[j]!.file_id) continue;
      const a = sets[i]!;
      const b = sets[j]!;
      let shared = 0;
      for (const w of a) if (b.has(w)) shared++;
      const overlap = shared / (a.size + b.size - shared);
      if (shared >= 3 || overlap >= 0.3) pairs.push({ a: claims[i]!, b: claims[j]!, overlap });
    }
  }
  return pairs.sort((x, y) => y.overlap - x.overlap).slice(0, maxPairs);
}

export interface DedupResult {
  items: number; claims: number; pairs: number; same: number; conflict: number; unrelated: number; failed: number;
  model: string | null; audit_seq: number | null; dry_run: boolean;
}

export interface DedupGroup {
  id: number; relation: "same" | "conflict"; status: string; score: number | null; model: string | null; created_at: string;
  members: Array<{ file_id: number; version_id: number; claim: string; source_tool: string; path: string; project: string | null; machine_label: string }>;
}

/** Same or conflict needs this probability. Below it, the pair is unrelated and Warden stores nothing. */
const THRESHOLD = 0.7;

export class MemoryDedup {
  constructor(private readonly db: Database.Database, private readonly audit: AuditLog, private readonly now: () => Date = () => new Date()) {}

  /** The current (not forgotten, not deleted) claims of every item. Session transcripts are not claims. */
  claims(maxChars: number): { items: number; claims: Claim[] } {
    const rows = statement(this.db, `SELECT f.id AS file_id, v.id AS version_id, v.content, f.tool, f.path, f.project FROM memory_files f
      JOIN memory_versions v ON v.id = (SELECT id FROM memory_versions WHERE file_id = f.id AND event != 'delete' ORDER BY version DESC LIMIT 1)
      WHERE f.deleted = 0 AND f.kind != 'session' AND v.content IS NOT NULL AND v.content != ? ORDER BY f.id`).all(FORGOTTEN) as Array<{
      file_id: number; version_id: number; content: string; tool: string; path: string; project: string | null;
    }>;
    const claims: Claim[] = [];
    for (const r of rows) {
      for (const text of claimsOf(r.content, maxChars)) {
        // The stored text is redacted already. A second pass keeps a secret out of the request if a rule changed.
        claims.push({ file_id: r.file_id, version_id: r.version_id, text: redact(text).text, source_tool: r.tool, path: r.path, project: r.project });
      }
    }
    return { items: rows.length, claims };
  }

  /** Propose groups. dryRun counts the pairs and calls no judge. */
  async propose(judge: DuplicateJudge | null, opts: { maxPairs: number; maxClaimChars: number; dryRun?: boolean }): Promise<DedupResult> {
    const { items, claims } = this.claims(opts.maxClaimChars);
    // A pair that was proposed before (also one that the owner dismissed) is not sent again.
    const byGroup = new Map<number, string[]>();
    for (const m of statement(this.db, "SELECT group_id, version_id, claim FROM memory_dedup_members").all() as Array<{ group_id: number; version_id: number; claim: string }>) {
      byGroup.set(m.group_id, [...(byGroup.get(m.group_id) ?? []), `${m.version_id}:${m.claim}`]);
    }
    const known = new Set([...byGroup.values()].map((k) => k.sort().join("\u0001")));
    const key = (a: Claim, b: Claim) => [`${a.version_id}:${a.text}`, `${b.version_id}:${b.text}`].sort().join("\u0001");
    const pairs = candidatePairs(claims, Number.MAX_SAFE_INTEGER).filter((p) => !known.has(key(p.a, p.b))).slice(0, opts.maxPairs);
    const result: DedupResult = { items, claims: claims.length, pairs: pairs.length, same: 0, conflict: 0, unrelated: 0, failed: 0, model: null, audit_seq: null, dry_run: !!opts.dryRun };
    if (opts.dryRun || !pairs.length) return result;
    if (!judge) throw new Error("No duplicate judge.");
    const judged = await judge.judge(pairs.map((p) => ({ a: p.a.text, b: p.b.text })));
    result.model = judge.model;
    const now = this.now().toISOString();
    const groups: Array<{ relation: "same" | "conflict"; score: number; a: Claim; b: Claim }> = [];
    pairs.forEach((p, i) => {
      const j = judged[i];
      if (!j || (j.same === null && j.conflict === null)) { result.failed++; return; }
      // A conflict wins over "same": two claims that disagree must stay visible as a conflict.
      if ((j.conflict ?? 0) >= THRESHOLD) { result.conflict++; groups.push({ relation: "conflict", score: j.conflict!, ...p }); }
      else if ((j.same ?? 0) >= THRESHOLD) { result.same++; groups.push({ relation: "same", score: j.same!, ...p }); }
      else result.unrelated++;
    });
    return this.db.transaction(() => {
      const { seq } = this.audit.append({
        ts: now, agent: "warden-memory", tool: "memory_dedup", question: null, purpose: null, task_id: null, jev: null, items: [],
        approval_path: "owner", weak: false, status: "ok", request_id: null, source: "memory",
        memory_dedup: { model: result.model, items, pairs: pairs.length, same: result.same, conflict: result.conflict, unrelated: result.unrelated, failed: result.failed },
      });
      const group = statement(this.db, "INSERT INTO memory_dedup_groups (relation, score, model, created_at, audit_seq) VALUES (?, ?, ?, ?, ?)");
      const member = statement(this.db, "INSERT OR IGNORE INTO memory_dedup_members (group_id, file_id, version_id, claim) VALUES (?, ?, ?, ?)");
      for (const g of groups) {
        const id = Number(group.run(g.relation, g.score, result.model, now, seq).lastInsertRowid);
        member.run(id, g.a.file_id, g.a.version_id, g.a.text);
        member.run(id, g.b.file_id, g.b.version_id, g.b.text);
      }
      return { ...result, audit_seq: seq };
    }).immediate();
  }

  /** The proposals, newest first. fileId: only the groups of that item. */
  groups(opts: { fileId?: number; status?: string } = {}): DedupGroup[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (opts.fileId !== undefined) { where.push("g.id IN (SELECT group_id FROM memory_dedup_members WHERE file_id = ?)"); params.push(opts.fileId); }
    if (opts.status) { where.push("g.status = ?"); params.push(opts.status); }
    const groups = statement(this.db, `SELECT * FROM memory_dedup_groups g ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY g.id DESC`)
      .all(...params) as Array<Omit<DedupGroup, "members">>;
    const members = statement(this.db, `SELECT m.file_id, m.version_id, m.claim, f.tool AS source_tool, f.path, f.project, COALESCE(x.label, f.machine) AS machine_label
      FROM memory_dedup_members m JOIN memory_files f ON f.id = m.file_id LEFT JOIN memory_machines x ON x.id = f.machine WHERE m.group_id = ? ORDER BY m.file_id`);
    return groups.map((g) => ({ ...g, members: members.all(g.id) as DedupGroup["members"] }));
  }

  /** The owner marks a proposal. Nothing else changes: no merge, no delete. */
  setStatus(groupId: number, status: "dismissed" | "confirmed" | "proposed"): void {
    const r = statement(this.db, "UPDATE memory_dedup_groups SET status = ? WHERE id = ?").run(status, groupId);
    if (!r.changes) throw new Error(`No proposal with id ${groupId}.`);
  }
}
