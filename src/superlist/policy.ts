import { RuleSnapshot, type RuleReader } from "../rule-snapshot.js";
import type { RuleRow } from "../rules.js";
import type { Decision, RuleDecision } from "../types.js";
import { ALL_SUPERLIST, INBOX, listUri, type Place, type SuperlistOp } from "./types.js";

type Source = Decision["ruleSource"];
type Hit = { decision: RuleDecision; source: Source };
const STEPS: ReadonlyArray<[agent: string | null, kind: "owner" | "grant", source: Source]> = [
  [null, "owner", "owner-agent"], [null, "grant", "grant"], ["*", "owner", "owner-all"],
];
const uriOf = (own: string) => (own === "inbox" ? INBOX : listUri(own));
const isPlaceRule = (r: RuleRow) => r.resource === INBOX || r.resource.startsWith("superlist:list:");

/**
 * The rules for Superlist. The targets are one list, the inbox, and `superlist:*`.
 *
 * - A rule on a list covers its tasks and every list below it.
 * - A deny wins at any level and for any agent scope.
 * - Otherwise the nearest level with a rule decides: the list, the list above it, then `superlist:*`. No rule: ask.
 * - Superlist does not say in which list a task is, when it is read by its ID or found by a search. Any deny on a list or
 *   on the inbox then denies the task, and any "ask" there prevents an allow. A list with unknown lists above it is the same.
 * - A new task: only an allow with the operation `create` on the exact list, or on the inbox, can skip the question.
 *   A rule for any operation, a rule on a list above and `superlist:*` can deny a new task, but never allow it.
 * - `writes` false: hosted Warden, where the owner has Write off. Each new task is then denied, also with an allow rule.
 */
export class SuperlistPolicy {
  constructor(private readonly rules: RuleReader, private readonly writes: () => boolean = () => true) {}

  /** This policy with the rules of now, read once. Use it for one synchronous phase, never across an await. */
  snapshot(): SuperlistPolicy { return new SuperlistPolicy(new RuleSnapshot(this.rules), this.writes); }

  /** The rules on one target. A deny for any operation wins over an exact allow of the same agent. */
  private hits(agent: string, resource: string, op: SuperlistOp): Hit[] {
    return STEPS.flatMap(([who, kind, source]) => {
      const exact = this.rules.find(who ?? agent, resource, kind, op);
      const any = this.rules.find(who ?? agent, resource, kind, "*");
      const row = any?.decision === "deny" ? any : exact ?? (op === "create" ? undefined : any);
      return row ? [{ decision: row.decision, source }] : [];
    });
  }

  /** A rule that could cover a thing whose place Warden does not know: any list, and the inbox when its own list is unknown too. */
  private possible(agent: string, op: SuperlistOp, decision: RuleDecision, place: Place): Hit | null {
    if (place.above !== null) return null;
    const row = this.rules.list().find((r) => (r.agent === agent || r.agent === "*") && r.decision === decision && isPlaceRule(r)
      && (place.own === null || r.resource !== INBOX) && (r.operation === op || r.operation === "*"));
    return row ? { decision, source: row.agent === "*" ? "owner-all" : row.source === "grant" ? "grant" : "owner-agent" } : null;
  }

  private levels(place: Place): string[] {
    return [...(place.own === null ? [] : [uriOf(place.own)]), ...(place.above ?? []).map(listUri)];
  }

  denied(agent: string, op: SuperlistOp, place: Place): Decision | null {
    for (const resource of [...this.levels(place), ALL_SUPERLIST]) {
      const deny = this.hits(agent, resource, op).find((h) => h.decision === "deny");
      if (deny) return { kind: "deny", ruleSource: deny.source, reason: `rule: deny (${deny.source})` };
    }
    const deny = this.possible(agent, op, "deny", place);
    return deny ? { kind: "deny", ruleSource: deny.source, reason: `rule: deny (${deny.source}, the list is unknown)` } : null;
  }

  /** A read or a search result at one place. */
  read(agent: string, op: "search" | "read", place: Place): Decision {
    const deny = this.denied(agent, op, place);
    if (deny) return deny;
    for (const [n, resource] of this.levels(place).entries()) {
      const hit = this.hits(agent, resource, op)[0];
      if (hit) return { kind: hit.decision, ruleSource: hit.source, reason: `rule: ${hit.decision} (${hit.source}, ${n === 0 ? "this list" : "a list above it"})` };
    }
    const ask = this.possible(agent, op, "ask", place);
    if (ask) return { kind: "ask", ruleSource: ask.source, reason: `rule: ask (${ask.source}, the list is unknown)` };
    return this.all(agent, op);
  }

  /** `superlist:*` only. */
  all(agent: string, op: "search" | "read"): Decision {
    const hits = this.hits(agent, ALL_SUPERLIST, op);
    const hit = hits.find((h) => h.decision === "deny") ?? hits[0];
    if (!hit) return { kind: "ask", ruleSource: "default", reason: "rule: ask (default)" };
    return { kind: hit.decision, ruleSource: hit.source, reason: `rule: ${hit.decision} (${hit.source}, all of Superlist)` };
  }

  /** A new task in one list or in the inbox. */
  create(agent: string, place: Place): Decision {
    if (!this.writes()) return { kind: "deny", ruleSource: "default", reason: "Superlist is read-only" };
    const deny = this.denied(agent, "create", place);
    if (deny) return deny;
    const hit = place.own === null ? undefined : this.hits(agent, uriOf(place.own), "create")[0];
    if (hit?.decision === "allow") return { kind: "allow", ruleSource: hit.source, reason: `rule: allow (${hit.source}, exact create rule)` };
    return { kind: "ask", ruleSource: "default", reason: "rule: ask (every change asks)" };
  }

  /** True when a rule on a list can change a decision, so the lists above a list matter. */
  needsParents(agent: string, op: SuperlistOp): boolean {
    return this.rules.list().some((r) => (r.agent === agent || r.agent === "*") && r.resource.startsWith("superlist:list:") && (r.operation === op || r.operation === "*"));
  }
}
