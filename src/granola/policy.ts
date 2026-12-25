import type { RuleOperation } from "../messages/types.js";
import { RuleSnapshot, type RuleReader } from "../rule-snapshot.js";
import type { Decision, RuleDecision } from "../types.js";
import { ALL_GRANOLA, folderUri, meetingUri, type GranolaOp } from "./types.js";

/**
 * `transcript`, `digest` and `private_notes` need an exact rule. A `*` rule can still deny them.
 * an owner `*` rule also covers `transcript`. A grant `*` rule does not.
 * Order: a deny at any level wins. Then the meeting rule, then the folder rules (the strictest one),
 * then the rule for all of Granola, then the default.
 * On one resource, a deny for all agents or for any operation also wins over an allow or an ask of the agent.
 * Unknown folders (null) can be any folder that has a rule: a folder deny denies, and a folder ask stops an allow.
 */
const EXACT_ONLY = new Set<string>(["transcript", "digest", "private_notes"]);

export class GranolaPolicy {
  constructor(private readonly rules: RuleReader) {}

  /** This policy with the rules of now, read once. Use it for one synchronous phase, never across an await. */
  snapshot(): GranolaPolicy { return new GranolaPolicy(new RuleSnapshot(this.rules)); }

  private lookup(agent: string, resource: string, op: string): Hit | null {
    const steps: Array<[string, "owner" | "grant", Decision["ruleSource"]]> = [
      [agent, "owner", "owner-agent"], [agent, "grant", "grant"], ["*", "owner", "owner-all"],
    ];
    const hits: Hit[] = [];
    for (const [who, kind, source] of steps) {
      const exact = this.rules.find(who, resource, kind, op as RuleOperation);
      if (exact) hits.push({ decision: exact.decision, source });
      const any = this.rules.find(who, resource, kind, "*");
      if (any && (!EXACT_ONLY.has(op) || any.decision === "deny" || (op === "transcript" && kind === "owner"))) hits.push({ decision: any.decision, source });
    }
    return hits.find((h) => h.decision === "deny") ?? hits[0] ?? null;
  }

  /** The strictest result that any folder with a rule could give. */
  private anyFolder(agent: string, op: string): Hit | null {
    const folders = new Set(this.rules.list().map((r) => r.resource).filter((resource) => resource.startsWith(folderUri(""))));
    return strictest([...folders].map((resource) => this.lookup(agent, resource, op)));
  }

  /** The decision for one meeting. `folders` are the IDs of the folders that hold it, or null when Warden does not know them. */
  meeting(agent: string, op: GranolaOp | "private_notes", id: string, folders: readonly string[] | null): Decision {
    const levels = [
      { name: "meeting", hit: this.lookup(agent, meetingUri(id), op) },
      { name: "folder", hit: strictest((folders ?? []).map((f) => this.lookup(agent, folderUri(f), op))) },
      { name: "all", hit: this.lookup(agent, ALL_GRANOLA, op) },
    ];
    const deny = levels.find((l) => l.hit?.decision === "deny");
    const chosen = deny ?? levels.find((l) => l.hit);
    const possible = folders === null && !deny ? this.anyFolder(agent, op) : null;
    if (possible && (possible.decision === "deny" || (possible.decision === "ask" && chosen?.hit?.decision === "allow"))) {
      return { kind: possible.decision, ruleSource: possible.source, reason: `rule: ${possible.decision} (${possible.source}, the folders are unknown)` };
    }
    if (!chosen?.hit) return { kind: op === "private_notes" ? "deny" : "ask", ruleSource: "default", reason: `rule: ${op === "private_notes" ? "deny" : "ask"} (default)` };
    return { kind: chosen.hit.decision, ruleSource: chosen.hit.source, reason: `rule: ${chosen.hit.decision} (${chosen.hit.source}, ${chosen.name})` };
  }

  /** A folder listing entry. The rules of one folder decide. */
  folder(agent: string, id: string): Decision {
    const hit = strictest([this.lookup(agent, folderUri(id), "search")]);
    const all = this.lookup(agent, ALL_GRANOLA, "search");
    const chosen = hit?.decision === "deny" || all?.decision === "deny" ? { decision: "deny" as const, source: (hit?.decision === "deny" ? hit : all)!.source } : hit ?? all;
    if (!chosen) return { kind: "ask", ruleSource: "default", reason: "rule: ask (default)" };
    return { kind: chosen.decision, ruleSource: chosen.source, reason: `rule: ${chosen.decision} (${chosen.source})` };
  }

  /** Private notes leave Warden only when an exact rule allows them. */
  privateNotesAllowed(agent: string, id: string, folders: readonly string[] | null): boolean {
    return this.meeting(agent, "private_notes", id, folders).kind === "allow";
  }

  /** granola_ask is OFF until the owner writes a digest rule. */
  digest(agent: string): Decision {
    const hit = this.lookup(agent, ALL_GRANOLA, "digest");
    if (!hit) return { kind: "deny", ruleSource: "default", reason: "rule: deny (default, off)" };
    return { kind: hit.decision, ruleSource: hit.source, reason: `rule: ${hit.decision} (${hit.source})` };
  }

  /** The answer of granola_ask cannot honour a deny rule on one folder or meeting. */
  hasDenyRule(agent: string): boolean {
    return this.rules.list().some((r) => r.decision === "deny" && (r.agent === agent || r.agent === "*") && r.resource.startsWith("granola:") && r.resource !== ALL_GRANOLA);
  }
}

type Hit = { decision: RuleDecision; source: Decision["ruleSource"] };
const RANK: Record<RuleDecision, number> = { deny: 0, ask: 1, allow: 2 };
function strictest(hits: Array<Hit | null>): Hit | null {
  return hits.filter((h): h is Hit => h !== null).sort((a, b) => RANK[a.decision] - RANK[b.decision])[0] ?? null;
}
