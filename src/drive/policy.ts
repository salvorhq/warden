import { applyPurpose } from "../policy.js";
import type { RuleRow, RuleStore } from "../rules.js";
import type { DriveOperationName, DriveOptIn, RuleOperation } from "../messages/types.js";
import type { ResourceDecision, RuleDecision, RuleSource } from "../types.js";
import { ALL_DRIVE, FOLDER_URI, fileUri, folderUri } from "./uri.js";

const WRITES = new Set<DriveOperationName>(["create", "update", "move"]);
export const isWrite = (op: DriveOperationName): boolean => WRITES.has(op);
/** Only DriveEditPolicy reads these rules. Here they give no access and close nothing. */
export const isOptIn = (op: RuleOperation): op is DriveOptIn => op === "copy" || op === "restore";

/**
 * What one Drive call touches.
 * `levels` are the folders above the thing that the call reads or changes, nearest first. Level 0 is the file's direct parents.
 * For a folder (list, create, a call on a folder itself) level 0 is that folder. The next level holds its parents, and so on to the root.
 * `dest` is the same for the target folder of a move. Both places must be allowed.
 * `each` holds one chain for each current parent of a moved file. Every chain must have access on its own, so no parent of a move is left out.
 * `search` marks a search. It has no place: Warden checks each result file instead.
 * `unresolved` means that Warden could not read the whole chain. The call is then denied.
 * `orphan` marks a file with no parent that the owner can see, such as a file in "Shared with me".
 * `shared` marks a call below a folder that someone else owns and shared with the owner (not a shared drive), at any level.
 */
export interface DriveTarget {
  file?: string; levels: string[][]; each?: string[][][]; dest?: string[][]; search?: boolean; unresolved?: boolean; orphan?: boolean; shared?: boolean;
}
export interface DriveDecisionInput { agent: string; operation: DriveOperationName; target: DriveTarget; purposeFit: number | null }

interface Found { row: RuleRow; source: "agent" | "all"; decision: RuleDecision }
interface Grant extends Found { resource: string; viaAll: boolean }
/** A rule on the place that is not a deny but names only other operations. It closes the place for this operation. */
const CLOSED = "closed" as const;

/**
 * Without a rule, an agent has no access to Google Drive.
 * 1. A deny rule on the file, on any folder of the chain or on all of Drive wins. It can be the agent's rule or a rule for all agents.
 * 2. Access: the agent reaches a file only when a rule that is not a deny covers a folder above it, the nearest first, or covers all of Drive.
 *    A folder rule covers its subfolders. A file rule never gives access. The nearest folder level with a rule decides. In one level, "ask" wins over "allow".
 *    A subfolder with its own rule keeps it under a parent without one.
 *    A folder rule that names only other operations closes the folder for this operation: a read-only folder under a
 *    read-write folder denies writes. A rule for a copy or a restore closes nothing. Warden does not look further up. The agent's own rules on the folder come before the rules for all agents.
 * 3. No rule in the chain and no rule on all of Drive means deny.
 * 4. A rule on the file itself, if one exists, then decides between allow and ask.
 * Writes (create, update, move) are stricter: only an allow rule with that exact operation on a folder allows a write without a question.
 * Any other allow, such as an allow for all of Drive or a file, asks instead.
 * For a move, every current parent of the file and the target folder must each have access. One parent without access denies the move.
 * A file with no visible folder gets access only from a rule on all of Drive, and that rule never lets it through without a question.
 * The same holds below a folder that someone else shared with the owner: other people can put files there. Such a call asks.
 * A search is allowed to start when a rule covers all of Drive or any folder. The flow then keeps only the files that pass this decision.
 */
export class DrivePolicy {
  constructor(private readonly rules: Pick<RuleStore, "find" | "allFor" | "list">, private readonly purposeFitMin: number) {}

  /**
   * The rule that applies to one resource, for one agent ID or '*'. A rule for this operation wins over a rule for '*'.
   * A deny is left to step 1. A rule that is not a deny but names only other operations gives CLOSED, not "no rule".
   * A write allow that is not exact and on a folder becomes ask.
   */
  private pick(who: string, resource: string, op: DriveOperationName): Pick<Found, "row" | "decision"> | typeof CLOSED | undefined {
    const rows = this.rules.allFor(who, resource, "owner");
    const row = rows.find((r) => r.operation === op) ?? rows.find((r) => r.operation === "*");
    if (!row) return rows.some((r) => r.decision !== "deny" && !isOptIn(r.operation)) ? CLOSED : undefined;
    if (row.decision === "deny") return undefined;
    const weak = row.decision === "allow" && isWrite(op) && (row.operation !== op || !FOLDER_URI.test(resource));
    return { row, decision: weak ? "ask" : row.decision };
  }
  private level(agent: string, resource: string, op: DriveOperationName): Found | typeof CLOSED | undefined {
    const own = this.pick(agent, resource, op);
    if (own === CLOSED) return CLOSED;
    if (own) return { ...own, source: "agent" };
    const all = this.pick("*", resource, op);
    return all === CLOSED ? CLOSED : all ? { ...all, source: "all" } : undefined;
  }
  /** Only a rule that gives access. CLOSED and no rule both give undefined. */
  private open(agent: string, resource: string, op: DriveOperationName): Found | undefined {
    const found = this.level(agent, resource, op);
    return found === CLOSED ? undefined : found;
  }

  /** The grant for one place: the nearest folder level with a rule, then all of Drive. A closed folder in that level denies. */
  private grant(agent: string, levels: string[][], op: DriveOperationName): Grant | undefined {
    for (const level of levels) {
      const ruled = level.map((id) => ({ resource: folderUri(id), found: this.level(agent, folderUri(id), op) })).filter((f) => f.found !== undefined);
      if (ruled.some((f) => f.found === CLOSED)) return undefined;
      const found = ruled as Array<{ resource: string; found: Found }>;
      if (found.length) {
        const pick = found.find((f) => f.found.decision === "ask") ?? found[0]!;
        return { ...pick.found, resource: pick.resource, viaAll: false };
      }
    }
    const all = this.open(agent, ALL_DRIVE, op);
    return all ? { ...all, resource: ALL_DRIVE, viaAll: true } : undefined;
  }

  /** Full Drive access for this agent and operation: a rule on all of Drive that is not a deny and covers the operation. */
  fullDrive(agent: string, op: DriveOperationName): boolean {
    return this.open(agent, ALL_DRIVE, op) !== undefined;
  }

  /** True when the owner has any Drive deny rule for this agent or for all agents. With Full Drive access, it can leave files out. */
  hasDeny(agent: string): boolean {
    return this.rules.list().some((r) => r.source === "owner" && (r.agent === agent || r.agent === "*") && r.resource.startsWith("gdrive:") && r.decision === "deny");
  }

  decide(i: DriveDecisionInput): ResourceDecision {
    const { agent, operation: op, target } = i;
    const first = target.levels[0];
    const resource = target.file ? fileUri(target.file) : first?.length === 1 ? folderUri(first[0]!) : ALL_DRIVE;
    const result = (kind: ResourceDecision["kind"], ruleSource: RuleSource, why: string): ResourceDecision =>
      applyPurpose({ resource, kind, ruleSource, reason: `rule: ${kind} (${ruleSource}${why})` }, i.purposeFit, this.purposeFitMin);
    const via = (g: { row: RuleRow; source: "agent" | "all"; resource?: string }, all: boolean): [RuleSource, string] => [
      all ? (g.source === "agent" ? "owner-agent-source" : "owner-all-source") : g.source === "agent" ? "owner-agent" : "owner-all",
      `${g.resource && g.resource !== resource ? ` ${g.resource}` : ""}${g.row.operation === "*" ? "" : ` ${g.row.operation}`}`];

    if (target.unresolved) return result("deny", "default", "; the folders above could not be read");
    // 1. Deny wins at every level, also for a folder far above the file.
    const folders = [...new Set([...target.levels.flat(), ...(target.each ?? []).flat(2), ...(target.dest ?? []).flat()])].map(folderUri);
    for (const res of [...(target.file ? [fileUri(target.file)] : []), ...folders, ALL_DRIVE]) {
      for (const who of [agent, "*"]) {
        // A specific-operation allow must not hide a deny for '*' on the same resource.
        const row = [this.rules.find(who, res, "owner", op), this.rules.find(who, res, "owner", "*")].find((r) => r?.decision === "deny");
        if (row) {
          const [src, why] = via({ row, source: who === "*" ? "all" : "agent", resource: res }, res === ALL_DRIVE);
          return result("deny", src, why);
        }
      }
    }
    // A search has no place. It may start when any rule gives access. Warden then checks every file that it finds.
    if (target.search) return this.searchStart(agent, op, result, via);
    // 2. Access: every place of the call needs a grant. For a move, each current parent is a place of its own.
    const places = [...(target.each?.length ? target.each : [target.levels]), ...(target.dest ? [target.dest] : [])];
    const grants = places.map((levels) => this.grant(agent, levels, op));
    if (grants.some((g) => g === undefined)) return result("deny", "default", "; no access: no folder above allows this operation");
    let decision: RuleDecision = grants.some((g) => g!.decision === "ask") ? "ask" : "allow";
    let [src, why] = via(grants.find((g) => g!.decision === decision)!, grants.every((g) => g!.viaAll));
    // A file with no visible folder never passes without a question: other people can put such files in the owner's view.
    if (target.orphan && !target.levels.length && decision === "allow") { decision = "ask"; why += "; no visible folder"; }
    // The same below a folder that someone else shared with the owner.
    if (target.shared && decision === "allow") { decision = "ask"; why += "; shared with you"; }
    // 3. A rule on the file itself decides between allow and ask. It cannot give access.
    if (target.file) {
      const own = this.open(agent, fileUri(target.file), op);
      if (own) {
        decision = own.decision;
        [src, why] = via({ ...own, resource: fileUri(target.file) }, false);
      }
    }
    return result(decision, src, why);
  }

  private searchStart(agent: string, op: DriveOperationName, result: (k: ResourceDecision["kind"], s: RuleSource, w: string) => ResourceDecision,
    via: (g: { row: RuleRow; source: "agent" | "all" }, all: boolean) => [RuleSource, string]): ResourceDecision {
    const all = this.open(agent, ALL_DRIVE, op);
    if (all) { const [src, why] = via(all, true); return result(all.decision, src, why); }
    const folderRules = this.rules.list().filter((r) => r.source === "owner" && (r.agent === agent || r.agent === "*") && FOLDER_URI.test(r.resource) &&
      (r.operation === "*" || r.operation === op) && r.decision !== "deny");
    if (!folderRules.length) return result("deny", "default", "; no access: no Drive folder is allowed");
    const own = folderRules.find((r) => r.decision === "allow") ?? folderRules[0]!;
    const [src, why] = via({ row: own, source: own.agent === "*" ? "all" : "agent" }, false);
    return result(own.decision, src, why);
  }

  requiresApproval(i: DriveDecisionInput): boolean {
    return this.decide(i).kind !== "allow";
  }
}
