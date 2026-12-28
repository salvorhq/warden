import { accountScope, addrUri, domainOf, domainUri } from "../messages/email/uri.js";
import type { LabelStore } from "../messages/labels.js";
import type { RuleOperation } from "../messages/types.js";
import { applyPurpose } from "../policy.js";
import type { RuleStore } from "../rules.js";
import type { ResourceDecision, RuleSource } from "../types.js";
import type { RawItem } from "./edit-api.js";
import { ownersOf, RULE_OP, uriOf, type DriveEditTool, type Place, type Places } from "./edit-file.js";
import type { DrivePolicy, DriveTarget } from "./policy.js";
import { ALL_DRIVE, fileUri, FOLDER_MIME, folderUri } from "./uri.js";

export interface DriveEditInput {
  agent: string; tool: DriveEditTool; account: string; places: Places;
  /** The owner of the file, the owner of the destination folder and the person who gets access. */
  people: string[];
  /** Somebody other than the owner gets or can get access through this change (isExposed). */
  exposed: boolean;
  /** A deny rule covers an item inside the folder (blockedInside). */
  blocked: boolean;
  purposeFit: number | null;
}
type Level = { resource: string; own: RuleSource; all: RuleSource; person?: true };

const targetOf = (p: Place): DriveTarget => ({ ...(p.folder ? {} : { file: p.id }), levels: p.levels, orphan: p.orphan, shared: p.foreign, unresolved: p.unresolved });

/**
 * The rules for a trash, a restore, a copy and a share. One order for all four tools:
 * 1. A chain of folders that Warden cannot read denies the call.
 * 2. A deny wins at every level, for the agent or for all agents: the file, each folder above it, all of Drive, the Google account,
 *    the owner and the person who gets access (address, domain and label). A deny for the operation, for reads or for '*' counts.
 *    For a copy, a deny on the destination folder and on each folder above it counts too.
 * 3. Access: the agent needs the same access as for the other Drive tools (DrivePolicy). Without a rule there is none. A copy needs
 *    access to read the file and to add to the destination folder. A share needs access to read and to change the file.
 *    A trash and a restore need access to change the file.
 * 4. The floor: a trash, a share, a copy into a shared folder, a restore of a file that is shared, and a change of a folder with an
 *    item that a deny rule covers always ask. No rule can allow them.
 * 5. Only the opt-in of the owner can allow: an allow for 'copy' on the destination folder of a copy, together with a file that
 *    the agent can read without a question, and an allow for 'restore' on each direct folder of a restored file. The agent's own
 *    rule comes before the rule for all agents. A rule for another operation (also 'create', 'update' and '*'), on a folder further
 *    up or on all of Drive never does. An ask for the same kind of change on the file, or for 'create' or 'update' on the folder, asks.
 */
export class DriveEditPolicy {
  constructor(private readonly rules: Pick<RuleStore, "find">, private readonly labels: Pick<LabelStore, "labelsOf">, private readonly drive: DrivePolicy, private readonly purposeFitMin: number) {}

  /** The first deny rule that names the call. undefined: there is none. `places` can be incomplete before Warden reads the file. */
  denied(i: Pick<DriveEditInput, "agent" | "tool" | "account" | "places" | "people">): ResourceDecision | undefined {
    const { file, dest } = i.places;
    const op = RULE_OP[i.tool];
    const domains = [...new Set(i.people.map((p) => domainUri(domainOf(p))))];
    const labels = [...new Set([...i.people.map(addrUri), ...domains].flatMap((uri) => this.labels.labelsOf(uri)))];
    const at = (p: Place): Level[] => [...new Set([fileUri(p.id), ...(p.folder ? [folderUri(p.id)] : []), ...p.levels.flat().map(folderUri)])]
      .map((resource) => ({ resource, own: "owner-agent", all: "owner-all" }));
    const common: Level[] = [
      { resource: ALL_DRIVE, own: "owner-agent-source", all: "owner-all-source" },
      { resource: accountScope(i.account), own: "owner-agent-account", all: "owner-all-account" },
      ...i.people.map((p): Level => ({ resource: addrUri(p), own: "owner-agent", all: "owner-all", person: true })),
      ...domains.map((uri): Level => ({ resource: uri, own: "owner-agent-domain", all: "owner-all-domain", person: true })),
      ...labels.map((label): Level => ({ resource: `label:${label}`, own: "owner-agent-label", all: "owner-all-label", person: true })),
    ];
    // A deny for a change or a move also stops the trash and the restore: both change the file, and both take it out of its folder or put it back.
    // A deny for the trash stops the restore too.
    const source: RuleOperation[] = i.tool === "gdrive_copy_file" || i.tool === "gdrive_share_file" ? [op, "read", "*"] : [...new Set<RuleOperation>([op, "delete", "update", "move", "read", "*"])];
    const into: RuleOperation[] = i.tool === "gdrive_copy_file" ? [op, "create", "read", "*"] : [];
    const parts: Array<[Level[], RuleOperation[]]> = [[at(file), source], ...(dest ? [[at(dest), into] as [Level[], RuleOperation[]]] : []), [common, [...new Set([...source, ...into])]]];
    for (const who of [i.agent, "*"]) for (const [levels, operations] of parts) for (const level of levels) for (const operation of operations) {
      const row = this.rules.find(who, level.resource, "owner", operation);
      if (row?.decision !== "deny") continue;
      const ruleSource = who === "*" ? level.all : level.own;
      // The audit keeps the reason, and it holds no address. The number names the rule.
      return { resource: uriOf(file), kind: "deny", ruleSource,
        reason: `rule: deny (${ruleSource} ${level.person ? `rule ${row.id} on a person of the file` : level.resource}${operation === "*" ? "" : ` ${operation}`})` };
    }
    return undefined;
  }

  /**
   * The items inside a folder that a deny rule of step 2 covers: a rule on the item, on a folder between it and the changed folder,
   * or on its owner. `items` has each folder before the items in it. The rules on the changed folder and above it are in `denied`.
   */
  blockedInside(i: Pick<DriveEditInput, "agent" | "tool" | "account">, items: RawItem[]): RawItem[] {
    const closed = new Set<string>();
    return items.filter(({ file, parent }) => {
      const folder = file.mimeType === FOLDER_MIME;
      const place: Place = { id: file.id, folder, levels: [], unresolved: false, orphan: false, foreign: false, exposed: true };
      const blocked = closed.has(parent) || this.denied({ ...i, places: { file: place, dest: null }, people: ownersOf([file]) }) !== undefined;
      if (blocked && folder) closed.add(file.id);
      return blocked;
    });
  }

  decide(i: DriveEditInput): ResourceDecision {
    const { agent, tool, places: { file, dest }, purposeFit } = i;
    const resource = uriOf(file);
    if (file.unresolved || dest?.unresolved) return { resource, kind: "deny", ruleSource: "default", reason: "rule: deny (default; the folders above could not be read)" };
    const denied = this.denied(i);
    if (denied) return denied;

    const [source, into] = [targetOf(file), dest && targetOf(dest)];
    const needs = [
      ...(tool === "gdrive_copy_file" || tool === "gdrive_share_file" ? [this.drive.decide({ agent, operation: "read", target: source, purposeFit })] : []),
      this.drive.decide({ agent, operation: into ? "create" : "update", target: into ?? source, purposeFit }),
    ];
    const closed = needs.find((d) => d.kind === "deny");
    if (closed) return { ...closed, resource };

    const ask = (why: string): ResourceDecision => ({ resource, kind: "ask", ruleSource: "default", reason: `rule: ask (default; ${why})` });
    if (tool === "gdrive_trash_file" || tool === "gdrive_share_file") return ask("this change of a Drive file always asks");
    if (i.blocked) return ask("a deny rule covers an item in this folder");
    if (i.exposed) return ask(tool === "gdrive_copy_file" ? "other people can have access to the destination folder" : "other people can have access to the file");

    // The agent must be able to read the source of a copy without a question. This also counts the purpose.
    if (tool === "gdrive_copy_file" && needs[0]!.kind === "ask") return { ...needs[0]!, resource };
    const op = RULE_OP[tool];
    const base = into ? "create" : "update";
    const folders = dest ? [dest.id] : file.levels[0] ?? [];
    const asks = (target: string, operations: RuleOperation[]) => [agent, "*"].some((who) => operations.some((o) => this.rules.find(who, target, "owner", o)?.decision === "ask"));
    if (asks(fileUri(file.id), [op, base, "*"]) || folders.some((id) => asks(folderUri(id), [base]))) return ask("a rule asks about this change");
    const optIns = folders.map((id) => this.rules.find(agent, folderUri(id), "owner", op) ?? this.rules.find("*", folderUri(id), "owner", op));
    if (!optIns.length || optIns.some((row) => row?.decision !== "allow")) return ask("no rule allows this change in this exact folder");
    const row = optIns[0]!;
    const ruleSource = row.agent === "*" ? "owner-all" : "owner-agent";
    return applyPurpose({ resource, kind: "allow", ruleSource, reason: `rule: allow (${ruleSource} ${row.resource} ${op})` }, purposeFit, this.purposeFitMin);
  }
}
