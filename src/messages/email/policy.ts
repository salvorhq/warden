import { applyPurpose } from "../../policy.js";
import type { RuleRow, RuleStore } from "../../rules.js";
import type { ResourceDecision, RuleDecision, RuleSource } from "../../types.js";
import type { LabelStore } from "../labels.js";
import type { Operation } from "../types.js";
import {
  accountScope, addrUri, ALL_EMAIL, domainOf, domainUri, EMAIL_ADDR_URI, EMAIL_DOMAIN_URI, isEmailResource,
} from "./uri.js";

const STRICT: Record<RuleDecision, number> = { deny: 0, ask: 1, allow: 2 };
/** Each kind of read gives the text of a message. */
const READS: readonly Operation[] = ["read", "search", "digest"];
type Step = [() => RuleRow | undefined, RuleSource];

export interface EmailDecisionInput { agent: string; operation: Operation; account: string; purposeFit: number | null }

/** Email spec §7. The first match wins. A rule for '*' matches every operation. */
export class EmailPolicy {
  constructor(
    private readonly rules: Pick<RuleStore, "find" | "findFor" | "list">,
    private readonly labels: Pick<LabelStore, "labelsOf" | "chatsOf">,
    private readonly purposeFitMin: number,
  ) {}

  private strictestLabel(who: string, members: string[], op: Operation): RuleRow | undefined {
    const names = [...new Set(members.flatMap((m) => this.labels.labelsOf(m)))];
    return names.map((name) => this.rules.findFor(who, `label:${name}`, "owner", op))
      .filter((row): row is RuleRow => row !== undefined)
      .sort((a, b) => STRICT[a.decision] - STRICT[b.decision])[0];
  }

  private run(resource: string, steps: Step[], purposeFit: number | null): ResourceDecision {
    for (const [find, ruleSource] of steps) {
      const row = find();
      if (!row) continue;
      const via = row.resource === resource ? "" : ` ${row.resource}`;
      const op = row.operation === "*" ? "" : ` ${row.operation}`;
      return applyPurpose({ resource, kind: row.decision, ruleSource, reason: `rule: ${row.decision} (${ruleSource}${via}${op})` }, purposeFit, this.purposeFitMin);
    }
    return applyPurpose({ resource, kind: "ask", ruleSource: "default", reason: "rule: ask (default)" }, purposeFit, this.purposeFitMin);
  }

  private accountSteps(agent: string, op: Operation, account: string): { agent: Step[]; all: Step[] } {
    const acct = accountScope(account);
    return {
      agent: [[() => this.rules.findFor(agent, acct, "owner", op), "owner-agent-account"], [() => this.rules.findFor(agent, ALL_EMAIL, "owner", op), "owner-agent-source"]],
      all: [[() => this.rules.findFor("*", acct, "owner", op), "owner-all-account"], [() => this.rules.findFor("*", ALL_EMAIL, "owner", op), "owner-all-source"]],
    };
  }

  correspondent(i: EmailDecisionInput & { address: string }): ResourceDecision {
    const { agent, operation: op } = i;
    const addr = addrUri(i.address);
    const dom = domainUri(domainOf(i.address));
    const acct = this.accountSteps(agent, op, i.account);
    const later: Step[] = [
      [() => this.rules.findFor(agent, dom, "owner", op), "owner-agent-domain"],
      [() => this.strictestLabel(agent, [addr, dom], op), "owner-agent-label"],
      ...acct.agent,
      [() => this.rules.findFor("*", addr, "owner", op), "owner-all"],
      [() => this.rules.findFor("*", dom, "owner", op), "owner-all-domain"],
      [() => this.strictestLabel("*", [addr, dom], op), "owner-all-label"],
      ...acct.all,
    ];
    // a grant applies only when no owner deny at steps 3–11 applies.
    const ownerDeny = later.some(([find]) => find()?.decision === "deny");
    return this.run(addr, [
      [() => this.rules.findFor(agent, addr, "owner", op), "owner-agent"],
      [() => (ownerDeny ? undefined : this.rules.find(agent, addr, "grant", op)), "grant"],
      ...later,
    ], i.purposeFit);
  }

  domain(i: EmailDecisionInput & { domain: string }): ResourceDecision {
    const { agent, operation: op } = i;
    const dom = domainUri(i.domain);
    const acct = this.accountSteps(agent, op, i.account);
    return this.run(dom, [
      [() => this.rules.findFor(agent, dom, "owner", op), "owner-agent-domain"],
      [() => this.strictestLabel(agent, [dom], op), "owner-agent-label"],
      ...acct.agent,
      [() => this.rules.findFor("*", dom, "owner", op), "owner-all-domain"],
      [() => this.strictestLabel("*", [dom], op), "owner-all-label"],
      ...acct.all,
    ], i.purposeFit);
  }

  account(i: EmailDecisionInput): ResourceDecision {
    const acct = this.accountSteps(i.agent, i.operation, i.account);
    return this.run(accountScope(i.account), [...acct.agent, ...acct.all], i.purposeFit);
  }

  /** a deny for any participant removes the message. "ask" participants need the query approval. */
  message(i: EmailDecisionInput & { participants: string[]; approved: boolean }): { verdict: "deliver" | "deny" | "ask"; decisions: ResourceDecision[] } {
    const decisions = i.participants.length
      ? i.participants.map((address) => this.correspondent({ ...i, address }))
      : [this.account(i)];
    if (decisions.some((d) => d.kind === "deny")) return { verdict: "deny", decisions };
    if (i.approved || decisions.every((d) => d.kind === "allow")) return { verdict: "deliver", decisions };
    return { verdict: "ask", decisions };
  }

  /** Spec §7.4. An "ask" rule on an email target, or on a label with email members (or none), needs approval. */
  requiresQueryApproval(i: Omit<EmailDecisionInput, "account"> & { accounts: string[] }): boolean {
    if (i.accounts.some((account) => this.account({ ...i, account }).kind !== "allow")) return true;
    return this.rules.list().some((row) => row.source === "owner" && (row.agent === i.agent || row.agent === "*") &&
      isEmailResource(row.resource) && this.labelCoversEmail(row.resource) &&
      this.rules.findFor(row.agent, row.resource, "owner", i.operation)?.decision === "ask");
  }
  /**
   * True when at least one kind of read gives this message to the agent without a question, with the rules of now. These are the
   * checks of EmailFlow: first for the query and then for the message. A query for one address or one domain of the message needs
   * a permission for that one only. Each other query, and each digest, needs the one for the account (requiresQueryApproval).
   * `addresses`: From, To and Cc. `participants`: the same without the owner, as EmailSource.participants gives them.
   */
  readable(i: Omit<EmailDecisionInput, "operation"> & { addresses: string[]; participants: string[] }): boolean {
    return READS.some((operation) => {
      const input = { agent: i.agent, operation, account: i.account, purposeFit: i.purposeFit };
      if (this.message({ ...input, participants: i.participants, approved: false }).verdict !== "deliver") return false;
      if (!this.requiresQueryApproval({ agent: i.agent, operation, purposeFit: i.purposeFit, accounts: [i.account] })) return true;
      return operation !== "digest" && i.addresses.some((address) =>
        this.correspondent({ ...input, address }).kind === "allow" || this.domain({ ...input, domain: domainOf(address) }).kind === "allow");
    });
  }
  /** True when a rule of the owner denies this kind of read for some address, domain or label. */
  deniesPeople(agent: string, operation: Operation): boolean {
    return this.rules.list().some((row) => row.source === "owner" && row.decision === "deny" && (row.agent === agent || row.agent === "*") &&
      (row.operation === "*" || row.operation === operation) && (row.resource.startsWith("email://") || row.resource.startsWith("label:")));
  }
  private labelCoversEmail(resource: string): boolean {
    if (!resource.startsWith("label:")) return true;
    const members = this.labels.chatsOf(resource.slice(6));
    return members.length === 0 || members.some((m) => m.startsWith("email://"));
  }

  /** Spec §8: values for the negative Gmail filter. The post-filter still checks every participant. */
  deniedTargets(agent: string, operation: Operation, account: string): string[] {
    const rows = this.rules.list();
    const members = new Set<string>();
    for (const row of rows) {
      if (row.resource.startsWith("email://")) members.add(row.resource);
      if (row.source === "owner" && row.resource.startsWith("label:")) for (const m of this.labels.chatsOf(row.resource.slice(6))) members.add(m);
    }
    const input = { agent, operation, account, purposeFit: 1 };
    const addressRules = [...members].filter((uri) => EMAIL_ADDR_URI.test(uri)).map((uri) => EMAIL_ADDR_URI.exec(uri)![1]!);
    const out: string[] = [];
    for (const uri of members) {
      const addr = EMAIL_ADDR_URI.exec(uri)?.[1];
      if (addr && this.correspondent({ ...input, address: addr }).kind === "deny") out.push(addr);
      const domain = EMAIL_DOMAIN_URI.exec(uri)?.[1];
      if (domain && this.domain({ ...input, domain }).kind === "deny" &&
          !addressRules.some((a) => domainOf(a) === domain && this.correspondent({ ...input, address: a }).kind !== "deny")) out.push(domain);
    }
    return [...new Set(out)];
  }
}
