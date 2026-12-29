import type { EmailPolicy } from "../messages/email/policy.js";
import { accountScope, addrUri, ALL_EMAIL, domainOf, domainUri } from "../messages/email/uri.js";
import type { LabelStore } from "../messages/labels.js";
import type { RuleOperation } from "../messages/types.js";
import { applyPurpose, NEW_DRAFT_REASON } from "../policy.js";
import type { RuleRow, RuleStore } from "../rules.js";
import type { ResourceDecision, RuleSource } from "../types.js";

export type GmailTool =
  | "gmail_create_draft" | "gmail_update_draft" | "gmail_delete_draft" | "gmail_send_draft"
  | "gmail_send_message" | "gmail_modify_labels" | "gmail_trash_message";

/** The rule operations that can name a Gmail write. */
export type GmailWriteOperation = "create" | "update" | "move" | "delete";

/**
 * The rule operation of each tool. A send has none: no rule can name it, so a rule for every operation ('*') denies it, or a deny of reads.
 */
export const GMAIL_OPERATION: Readonly<Record<GmailTool, GmailWriteOperation | null>> = {
  gmail_create_draft: "create", gmail_update_draft: "update", gmail_modify_labels: "move",
  gmail_delete_draft: "delete", gmail_trash_message: "delete", gmail_send_draft: null, gmail_send_message: null,
};

/** The floor: no rule can allow these tools. The owner answers each call. */
export const ALWAYS_ASK: ReadonlySet<GmailTool> = new Set<GmailTool>(["gmail_send_message", "gmail_send_draft", "gmail_trash_message", "gmail_delete_draft"]);

/** The start of a rule resource that names one address (addrUri). */
const ADDRESS_RULE = addrUri("");

/** From, To and Cc of a message, as a read of it counts them: `participants` has no address of the owner (EmailPolicy.readable). */
export interface MailReaders { addresses: string[]; participants: string[] }

export interface GmailDecisionInput {
  agent: string;
  tool: GmailTool;
  account: string;
  /**
   * Every address that the call names: all recipients, and the people of the message or draft. The addresses of the owner are
   * in it too, because a deny rule on one of them counts. null: a header that Warden cannot read.
   */
  people: string[] | null;
  /** The people of the thread now, and of each original message. null: a header that Warden cannot read. Absent: there is no such message. */
  originals?: string[] | null;
  /** true: the mailbox holds the message, the reply or the forward already, so an ask for reads of `originals` does not count. */
  saved?: boolean;
  /** The addresses of the owner. A rule that asks about people does not ask about them, as for reads. A deny rule still counts. */
  own: ReadonlySet<string>;
  /**
   * gmail_create_draft only, for a reply or a forward: who decides about a read of the saved draft, and about a read of each message
   * that its subject or its text comes from. null: a read never gives this message, because Warden cannot read its From, To or Cc.
   */
  copy?: { draft: MailReaders; sources: Array<MailReaders | null> };
  /** true: the approval cannot show the whole text of the email or draft. */
  partial?: boolean;
  /** gmail_update_draft only. true: the draft is a plain text without attachments, this agent created it through Warden, and only this agent changed it. */
  ownDraft?: boolean;
  purposeFit: number | null;
  /** true: `purposeFit` is null because this product has no purpose check (Resolver.noPurposeCheck). Only a new draft reads it: steps 7 and 8, and an exact allow rule. */
  noPurposeCheck?: boolean;
}

/** `unread`: no rule names a person of the email. Warden refuses it only because it cannot read an address. */
export type GmailDecision = ResourceDecision & { unread?: true };

/**
 * Gmail writes use the email rules, but in a stricter way than reads:
 * 1. A deny for the operation, for reads or for '*' wins at every level: address, domain, label, account and all email, for the
 *    agent or for all agents. No allow rule comes before it, also not one that is closer (EmailPolicy has another order for reads).
 *    Every recipient, every person of the thread and every person of an original message counts, also an address of the owner.
 * 2. The four tools of the floor always ask.
 * 3. Only a rule that names the exact operation on this one account can allow. A '*' rule, a read rule, and an allow on an
 *    address, a domain, a label or all email never allow a write.
 * 4. An ask rule on an address, a domain or a label still asks. No rule means "ask", but not for a new draft (7).
 * 5. No rule allows a change when Warden cannot show the whole text that the change is about. This is not for a new draft: a cut
 *    forward has all that Warden saves, its last line says that it is cut, and a deny looks at the people, who are never cut.
 * 6. A rule allows gmail_update_draft only for a draft of the same agent (GmailDecisionInput.ownDraft). Each other draft asks.
 * 7. gmail_create_draft sends nothing, so it passes when only the default would ask: ruleSource "default", kind "allow". The agent
 *    gets only IDs, so an original message that it cannot read without a question is no reason to ask. Each ask rule of the owner for
 *    'create' or '*' still asks: on the account, all email, or an address, a domain or a label of any person that a deny counts, also
 *    of the owner. The purpose check can still ask too: a low score, and a check that
 *    is unavailable. A product without a purpose check has nothing to wait for, so there this default passes, and so does an
 *    exact allow rule for new drafts. No other tool does that.
 * 8. A reply or a forward copies text of the original message into the draft, and the people of the draft decide who reads it. So a
 *    new draft asks when this agent could read the draft without a question, but not the original message (GmailDecisionInput.copy).
 *    EmailPolicy.readable has the checks of a real read. A later read of the draft checks the original message again (EmailFlow).
 */
export class GmailWritePolicy {
  constructor(
    private readonly rules: Pick<RuleStore, "find" | "list">,
    private readonly labels: Pick<LabelStore, "labelsOf">,
    private readonly reads: Pick<EmailPolicy, "message" | "readable">,
    private readonly purposeFitMin: number,
  ) {}

  /** Each resource that covers the call, with the rule source of a match for the agent and for all agents. The account is last. */
  private levels(i: GmailDecisionInput, addresses: string[]): Array<{ resource: string; own: RuleSource; all: RuleSource }> {
    const domains = [...new Set(addresses.map((address) => domainUri(domainOf(address))))];
    const named = [...addresses.map(addrUri), ...domains];
    const labels = [...new Set(named.flatMap((uri) => this.labels.labelsOf(uri)))];
    return [
      ...addresses.map((address) => ({ resource: addrUri(address), own: "owner-agent" as const, all: "owner-all" as const })),
      ...domains.map((resource) => ({ resource, own: "owner-agent-domain" as const, all: "owner-all-domain" as const })),
      ...labels.map((label) => ({ resource: `label:${label}`, own: "owner-agent-label" as const, all: "owner-all-label" as const })),
      { resource: ALL_EMAIL, own: "owner-agent-source" as const, all: "owner-all-source" as const },
      { resource: accountScope(i.account), own: "owner-agent-account" as const, all: "owner-all-account" as const },
    ];
  }

  decide(i: GmailDecisionInput): GmailDecision {
    const resource = accountScope(i.account);
    const op = GMAIL_OPERATION[i.tool];
    const names: RuleOperation[] = op ? [op, "*"] : ["*"];
    const others = (people: string[]) => people.filter((address) => !i.own.has(address));
    const levels = this.levels(i, others(i.people ?? []));
    const matches = (decision: "deny" | "ask", at = levels, operations = names): { row: RuleRow; source: RuleSource } | undefined => {
      for (const who of [i.agent, "*"]) for (const level of at) for (const name of operations) {
        const row = this.rules.find(who, level.resource, "owner", name);
        if (row?.decision === decision) return { row, source: who === "*" ? level.all : level.own };
      }
      return undefined;
    };
    const result = (kind: "allow" | "ask" | "deny", ruleSource: RuleSource, why: string): ResourceDecision =>
      applyPurpose({ resource, kind, ruleSource, reason: `rule: ${kind} (${why})` }, i.purposeFit, this.purposeFitMin);
    // The audit keeps this text, and the audit holds no address. The number names the rule.
    const target = (row: RuleRow) => row.resource.startsWith(ADDRESS_RULE) ? `rule ${row.id} on one email address` : row.resource;
    const words = (row: RuleRow, source: RuleSource) => `${source} ${target(row)}${row.operation === "*" ? "" : ` ${row.operation}`}`;

    const denies: RuleOperation[] = [...names, "read"];
    const everyone = this.levels(i, [...new Set([...(i.people ?? []), ...(i.originals ?? [])])]);
    const deny = matches("deny", everyone, denies);
    if (deny) return result("deny", deny.source, words(deny.row, deny.source));
    // People that Warden cannot read can hide an address that a rule denies.
    const unread = i.people === null || i.originals === null;
    if (unread && this.deniesPeople(i.agent, denies)) return { ...result("deny", "default", "a rule denies some people, and Warden cannot read the people of this email"), unread: true };

    if (ALWAYS_ASK.has(i.tool) || !op) return result("ask", "default", "Gmail always asks for this change");
    // For a new draft, an ask on a person of the original message counts too. No question about that message comes after it.
    const asked = i.tool === "gmail_create_draft" ? this.levels(i, others([...new Set([...(i.people ?? []), ...(i.originals ?? [])])])) : levels;
    const ask = matches("ask", asked.filter((level) => level.resource !== resource && level.resource !== ALL_EMAIL));
    if (ask) return result("ask", ask.source, words(ask.row, ask.source));
    // Every deny of reads is found above, so this answer is "allow" or "ask".
    const unasked = i.tool !== "gmail_create_draft" && i.originals && !i.saved &&
      this.reads.message({ agent: i.agent, operation: "read", account: i.account, purposeFit: 1, participants: others(i.originals), approved: false }).verdict !== "deliver";
    if (unread || unasked) return result("ask", "default", "the original message needs approval");
    // The purpose of a later read is not known, so the best score counts for the draft and for the original. A product without a purpose check gives no
    // score, so there each read asks.
    const readable = (mail: MailReaders) => this.reads.readable({ agent: i.agent, account: i.account, purposeFit: i.noPurposeCheck === true ? null : 1, ...mail });
    if (i.copy && readable(i.copy.draft) && !i.copy.sources.every((mail) => mail !== null && readable(mail))) return result("ask", "default", "the agent could read the original message in the draft");
    if (i.partial && i.tool !== "gmail_create_draft") return result("ask", "default", "Warden cannot show the whole text");
    /** An allow for a new draft. Without a purpose check in this product, there is no score to wait for. */
    const allowDraft = (ruleSource: RuleSource, reason: string): ResourceDecision => i.noPurposeCheck === true && i.purposeFit === null
      ? { resource, kind: "allow", ruleSource, reason: `${reason}; this Warden has no purpose check` }
      : applyPurpose({ resource, kind: "allow", ruleSource, reason }, i.purposeFit, this.purposeFitMin);
    // Only the exact operation on this exact account. The rule of the agent wins over the rule for all agents.
    for (const [who, source] of [[i.agent, "owner-agent-account"], ["*", "owner-all-account"]] as const) {
      const row = this.rules.find(who, resource, "owner", op);
      if (!row) continue;
      // An ask rule of this agent for all of its email is closer than an allow for every agent.
      const own = who === "*" && row.decision === "allow" ? matches("ask", levels.slice(-2)) : undefined;
      if (own && own.row.agent === i.agent) return result("ask", own.source, words(own.row, own.source));
      if (row.decision === "allow" && i.tool === "gmail_update_draft" && !i.ownDraft) return result("ask", "default", "a rule covers only an unchanged plain-text draft that the same agent created");
      if (row.decision === "allow" && i.tool === "gmail_create_draft") return allowDraft(source, `rule: allow (${words(row, source)})`);
      return result(row.decision, source, words(row, source));
    }
    if (i.tool === "gmail_create_draft") {
      const set = matches("ask", everyone);
      if (set) return result("ask", set.source, words(set.row, set.source));
      return allowDraft("default", NEW_DRAFT_REASON);
    }
    return result("ask", "default", "default");
  }

  /** A deny rule on an address, a domain or a label. */
  private deniesPeople(agent: string, operations: RuleOperation[]): boolean {
    return this.rules.list().some((row) => row.source === "owner" && row.decision === "deny" && (row.agent === agent || row.agent === "*") &&
      operations.includes(row.operation) && (row.resource.startsWith("email://") || row.resource.startsWith("label:")));
  }
}
