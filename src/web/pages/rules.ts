import { connectInfo } from "./connections-core.js";
import type { AgentIdentity } from "../../agent-clients.js";
import { CalendarPolicy } from "../../calendar/policy.js";
import { ALL_CALENDARS, calendarUri, EVENT_URI } from "../../calendar/uri.js";
import { DrivePolicy, isOptIn, type DriveTarget } from "../../drive/policy.js";
import { ALL_DRIVE, FILE_URI, fileUri, FOLDER_URI, folderUri } from "../../drive/uri.js";
import { ALL_BEEPER, isBeeperResource } from "../../beeper/uri.js";
import { GranolaPolicy } from "../../granola/policy.js";
import { ALL_GRANOLA } from "../../granola/types.js";
import { ALL_EMAIL, domainOf, domainUri, EMAIL_ADDR_URI, EMAIL_DOMAIN_URI } from "../../messages/email/uri.js";
import { ALL_CHATS, type CalendarOperationName, type DriveOperationName, type RuleOperation } from "../../messages/types.js";
import { SUPERLIST_RULE_OPERATIONS } from "../../superlist/hosted/types.js";
import { ALL_NOTION, WRITE_OPS, type NotionOp } from "../../notion/types.js";
import { removalVersion, ruleDigest, ruleVersion, type RuleRow, type RuleStore } from "../../rules.js";
import type { Sensitivity } from "../../types.js";
import { ALL_SUPERLIST } from "../../superlist/types.js";
import { glyph, html, raw, type Raw } from "../html-core.js";
import { CONNECTOR_IDS, CONNECTOR_NAME, connectorIds, SERVICE_NAME, type ConnectorId, type ServiceId } from "../services.js";
import { GMAIL_TARGET_ASK, kindOf, ruleAgent, TARGET_FORM, takesOperation, type TargetKind } from "../targets.js";
import { agentNames, DECISION_PHRASE, deniesGmailWrites, formTargets, newGmailPhrases, ruleSentence, ruleTarget, targetPhrase, verbPhrase, verbSourceOf, verbTable, when, type AgentNamer, type ChatNames, type VerbSource } from "../words.js";
import { notice } from "./notice.js";
import { addButton, agentIcon, csrfField, detailHeading, dialogHeading, flow, info, overflow, pill, selected, serviceChip, status, table, who } from "./shared.js";

/* ---------- Rules ---------- */

const OPERATIONS = [["*", "Any kind of request"], ["search", "Searching"], ["read", "Opening and reading"], ["digest", "Getting a digest"], ["transcript", "Reading transcripts"], ["private_notes", "Reading private notes"],
  ["create", "Adding (Notion pages, calendar events, Drive files or Gmail drafts)"], ["update", "Changing (Notion or Drive files)"], ["move", "Moving (Notion or Drive files)"], ["comment", "Commenting (Notion)"], ["delete", "Deleting (Notion)"],
  ["copy", "Copying (Drive files into one folder)"], ["restore", "Restoring from the trash (Drive files in one folder)"]] as const;
/**
 * The labels of self-hosted Warden, which can also change a calendar event, move a Drive file to the trash write to Gmail and
 * add Superlist tasks. The one for "delete" says that no rule can allow it in Calendar, Drive or Gmail.
 */
const SELF_HOSTED_LABEL: Partial<Record<string, string>> = {
  create: "Adding (Notion pages, calendar events, Drive files, Gmail drafts or Superlist tasks)", update: "Changing (Notion, calendar events, Drive files or Gmail drafts)",
  move: "Moving (Notion or Drive files), or changing Gmail labels",
  delete: "Deleting (Notion, calendar events and Gmail with Deny or Ask only, or moving Drive files to the trash with Deny only)",
};
/** The label of a hosted service that offers Superlist. */
const HOSTED_CREATE_LABEL = "Adding (Notion pages, calendar events, Drive files, Gmail drafts or Superlist tasks)";
/** A change. Only a rule for that exact change can allow it. */
const isChange = (op: string): boolean => WRITE_OPS.has(op as NotionOp) || op === "copy" || op === "restore";
/**
 * The choices for a rule on `resource`. Without it: the add form, for every source. The hosted service has no opt-in for Drive.
 * A rule there can name one change of Gmail: a new draft. A saved value stays.
 * In Superlist, an agent can only search, read and add a task. A rule on another kind has no effect. So the edit form has only the kinds
 * that exist, and the add form marks the others (`mark`): its script takes them away for Superlist (app.js). The server checks it again.
 * `beeper`: the words for drafts (operationName).
 */
const operationOptions = (value: string, hosted: boolean, resource?: string, mark = false, beeper: "only" | "also" | "none" = "none") => {
  const id = hosted && resource !== undefined ? connectorOf(resource) : null;
  return OPERATIONS.filter(([o]) => !(hosted && isOptIn(o)) && (id !== "gmail" || o === value || o === "create" || !isChange(o)) && (id !== "superlist" || SUPERLIST_RULE_OPERATIONS.includes(o)))
    .map(([o, label]) => html`<option value="${o}"${mark && !SUPERLIST_RULE_OPERATIONS.includes(o) ? raw(" data-not-superlist") : ""}${selected(value === o)}>${operationName(o, (!hosted ? SELF_HOSTED_LABEL[o] : o !== "create" ? undefined : id === "superlist" ? "Adding tasks" : mark ? HOSTED_CREATE_LABEL : undefined) ?? label, beeper)}</option>`);
};
/** The words for a saved rule on a calendar, on Google Drive or on Gmail that names a change. */
const CALENDAR_LABEL: Partial<Record<string, string>> = { update: "Changing calendar events", delete: "Deleting calendar events" };
const DRIVE_LABEL: Partial<Record<string, string>> = { delete: "Moving Drive files to the trash", copy: "Copying Drive files", restore: "Restoring Drive files from the trash" };
const GMAIL_LABEL: Partial<Record<string, string>> = { create: "Saving new drafts", update: "Changing drafts", move: "Changing labels", delete: "Trash and deleting drafts" };
/** The same changes of Gmail inside a sentence, for a warning about the Allow rules that can apply. */
const GMAIL_WORD: Partial<Record<string, string>> = { create: "saving new drafts", update: "changing drafts", move: "changing labels" };

const GMAIL_WRITES = ["create", "update", "move"] as const;

/** The label of one operation. Beeper has only drafts to add, and a page without Beeper does not name it. */
const operationName = (op: string, label: string, beeper: "only" | "also" | "none"): string =>
  op !== "create" || beeper === "none" ? label : beeper === "only" ? "Writing drafts" : "Adding (Notion pages, calendar events, Drive files, Gmail drafts, Superlist tasks or Beeper drafts)";

/** The default of a vault item, by its sensitivity (config.defaults). It decides when no rule does (SqlitePolicy). undefined: Warden does not know the item. */
export type VaultDefaultOf = (uri: string) => { sensitivity: Sensitivity; decision: Decision } | undefined;

/** The defaults of one Warden. The page and the commit of a removal (RuleChanges) read the same ones. */
export const vaultDefaultOf = (app: { vault: { getMeta(uri: string): { sensitivity: Sensitivity } | undefined }; vaultDefaults: Readonly<Record<Sensitivity, Decision>> }): VaultDefaultOf => (uri) => {
  const sensitivity = app.vault.getMeta(uri)?.sensitivity;
  return sensitivity && { sensitivity, decision: app.vaultDefaults[sensitivity] };
};

interface RuleFormValues { agent: string; decision: string; operation: string; note: string }
type Decision = "allow" | "deny" | "ask";
const asDecision = (value: string): Decision => (value === "deny" || value === "ask" ? value : "allow");

const decisionSelect = (value: string) => html`<label class="word"><span class="sr">What Warden does</span><select name="decision">${(["allow", "deny", "ask"] as const).map((d) => html`<option value="${d}"${selected(value === d)}>${DECISION_PHRASE[d]}</option>`)}</select></label>`;
const agentSelect = (value: string, agents: string[], nameOf: AgentNamer) => html`<label class="word"><span class="sr">Which agent</span><select name="agent">
<option value="*"${selected(value === "*" || value === "")}>any agent</option>${[...new Set([...agents, ...(value && value !== "*" ? [value] : [])])].map((a) => html`<option value="${a}"${selected(value === a)}>${nameOf(a)}</option>`)}</select></label>`;
/** the verb between the agent and the target. app.js changes it when the decision, the operation or the target type changes. */
const verbGlue = (decision: string, operation: string, vault: boolean, source: VerbSource | null, hosted: boolean) =>
  html`<span class="glue" id="verb" data-verbs="${JSON.stringify(verbTable(hosted))}"${vault ? raw(" data-vault") : ""}${source ? raw(` data-source="${source}"`) : ""}>${verbPhrase(asDecision(decision), vault ? "*" : operation, vault, source)}</span>`;

function extraFields(rule: RuleFormValues, withOperation: boolean, hosted: boolean, resource: string): Raw {
  return html`<label><span>Note <span class="optional">(optional)</span></span><input name="note" value="${rule.note}" maxlength="200" placeholder="A reminder for yourself, such as Bank"></label>
${withOperation ? html`<details class="more options"${rule.operation !== "*" ? raw(" open") : ""}><summary>More options</summary>
<label id="op-field">Only apply when the agent is <select name="operation">${operationOptions(rule.operation, hosted, resource, false, connectorOf(resource) === "beeper" ? "only" : "none")}</select></label></details>`
    : html`<input type="hidden" name="operation" value="*">`}`;
}

const noteText = (r: RuleRow) => r.note ? ` Note: ${r.note}.` : "";
/** The target types whose words hold the ID itself, when the target has no name (targetPhrase). */
const ID_IN_WORDS: ReadonlySet<TargetKind> = new Set<TargetKind>(["email-address", "email-domain", "email-account", "gcal-calendar", "whatsapp-chat", "label", "vault"]);
/** The ID of the target, when its words do not show it already, such as the ID of a Drive folder. Never the whole address. */
function targetId(r: RuleRow, names?: ChatNames): string {
  const id = r.resource.replace(/^[a-z]+:(?:\/\/[a-z]+\/|[a-z]+:)?/, "").replace(/@s\.whatsapp\.net$|:\*$/, "");
  // An ID can be a word of the sentence, such as "folder". So only the name, or the words of a type that holds the ID, count.
  const name = names?.get(r.resource)?.name;
  const shown = name !== undefined ? name === id : ID_IN_WORDS.has(kindOf(r.resource)) && targetPhrase(r.resource).includes(id);
  // The sentence always names a private detail, in words. An ID of Beeper says nothing to the owner.
  return id === "*" || isVault(r) || isBeeperResource(r.resource) || shown ? "" : ` Target ID: ${id}.`;
}
/** `after`: what the removal changes (afterRemoval), for the question. The target and the note tell apart two rules with the same sentence, such as two folders without a name. */
const removalQuestion = (r: RuleRow, nameOf: AgentNamer, names?: ChatNames, after = "", hosted = false) =>
  `Delete this rule? ${ruleSentence(r, names, nameOf, hosted)}.${targetId(r, names)}${noteText(r)}${after ? ` ${after}` : ""}`;
/** The rule and the effect that the question shows. When one of them changes before the answer, the server asks again. */
const versionField = (r: RuleRow, index: RuleIndex) => html`<input type="hidden" name="version" value="${index.versionOf(r)}">`;
export type RuleSource = ConnectorId | "connections";
export const ruleReturn = (source?: RuleSource, ok?: string) => {
  const page = source === "connections" ? "/connections" : "/rules";
  const query = new URLSearchParams();
  if (ok) query.set("ok", ok);
  if (source && source !== "connections") query.set("connector", source);
  return query.size ? `${page}?${query}` : page;
};
/** The number of each form on the Rules page. The Add rule form and the Drive forms can be older than the page. */
interface RulesOpened { page?: string; add?: string; drive?: string }
/** The connection counter of this page, or of the approval request behind it (RuleInput.opened). The hosted pages have no such field. */
const openedField = (opened?: string) => opened === undefined ? "" : html`<input type="hidden" name="opened" value="${opened}">`;
const sourceField = (source?: RuleSource) => source === "connections" ? html`<input type="hidden" name="drive_from" value="/connections">`
  : source ? html`<input type="hidden" name="connector" value="${source}">` : "";
function ruleActions(r: RuleRow, csrf: string, index: RuleIndex, names: ChatNames | undefined, after: Removal, source?: RuleSource, switchOnly = false): Raw {
  const sentence = ruleSentence(r, names, index.nameOf, index.hosted);
  const ask = removalAsk(r, after, index.nameOf, names, index.hosted);
  const query = source === "connections" ? "?drive_from=/connections" : source ? `?connector=${source}` : "";
  return overflow(sentence, html`${!switchOnly && r.source === "owner" ? html`<a href="/rules/${r.id}/edit${query}">Edit</a>` : ""}
<form method="post" action="/rules/${r.id}/delete" class="inline" data-confirm-style="danger" data-confirm="${ask.question}">${csrfField(csrf)}${versionField(r, index)}${sourceField(source)}
${switchOnly ? html`<button class="danger">${ask.label}</button>` : html`<button class="danger" aria-label="Delete rule: ${sentence}">Delete</button>`}</form>`);
}

/** A rule on all of Drive that the owner turned on, for any kind of request. Its removal turns the access off. */
const fullDriveSwitch = (r: RuleRow) => r.source === "owner" && r.resource === ALL_DRIVE && r.decision !== "deny" && r.operation === "*";
/** The question and the button of that removal. */
const fullDriveRemoval = (r: RuleRow, after: Removal, nameOf: AgentNamer) => ({
  question: `${after.off ? `Turn off full Drive access for ${r.agent === "*" ? "Any agent" : nameOf(r.agent)}?` : `Remove this rule? ${ruleSentence(r, undefined, nameOf)}.`}${noteText(r)}${after.text ? ` ${after.text}` : ""}`,
  label: after.off ? "Turn off" : "Remove rule",
});

/** The question and the button of each removal: on the Custom rules form, on the Drive access form and on the confirmation page. */
const removalAsk = (r: RuleRow, after: Removal, nameOf: AgentNamer, names?: ChatNames, hosted = false): { question: string; label: string } =>
  fullDriveSwitch(r) ? fullDriveRemoval(r, after, nameOf) : { question: removalQuestion(r, nameOf, names, after.text, hosted), label: "Delete rule" };

/** The question before full Drive access, for the modal and for the confirmation page. */
export const fullDriveQuestion = (agent: string, nameOf: AgentNamer): string => `Give ${agent === "*" ? "any agent" : nameOf(agent)} access to all of your Google Drive?`;
/** That question for each agent that a form can choose, for app.js. */
const fullDriveQuestions = (agents: string[], nameOf: AgentNamer): string => JSON.stringify(Object.fromEntries(agents.filter(Boolean).map((a) => [a, fullDriveQuestion(a, nameOf)])));

/** The question before a rule goes away, for the confirmation page. The forms of the Rules page ask the same one. `now`: the rule in words, with its note.
 *  The words and `version` both come from `rule` and `rules`. A newer copy of it in `rules` is not used: the owner confirms exactly the rule in the question. */
export function ruleRemoval(rule: RuleRow, rules: RuleRow[], names?: ChatNames, vaultDefault?: VaultDefaultOf, known: readonly (string | AgentIdentity)[] = [], hosted = false): { question: string; label: string; now: string; version: string } {
  // The index finds a rule by its object, so this object takes the place of its copy in the list.
  const index = new RuleIndex(rules.map((r) => r.id === rule.id ? rule : r), names, [...known, rule.agent], vaultDefault);
  index.hosted = hosted;
  const after = afterRemoval(index, rule, names);
  const now = `${ruleSentence(rule, names, index.nameOf, hosted)}.${noteText(rule)}`;
  return { now, version: index.versionOf(rule), ...removalAsk(rule, after, index.nameOf, names, hosted) };
}

/**
 * The versions of the removals of these rules (removalVersion), for the forms and for the commit. The effect is the text of
 * afterRemoval with the ID of each agent and the address of each target: a new name or a failed name lookup is no change.
 * The text names only a few rules, so `affected` is in it too: every rule that the removal affects.
 */
export function removalVersions(rules: RuleRow[], vaultDefault?: VaultDefaultOf): (rule: RuleRow) => string {
  const names: ChatNames = new Map(rules.map((r) => [r.resource, { name: r.resource, kind: "folder" }]));
  const index = new RuleIndex(rules, names, [], vaultDefault, (agent) => agent);
  return (rule) => {
    const { off, text, affected } = afterRemoval(index, rule, names);
    return removalVersion(rule, JSON.stringify([off, text, affected]));
  };
}

const DRIVE_OPS: readonly DriveOperationName[] = ["search", "read", "create", "update", "move"];

const CALENDAR_OPS: readonly CalendarOperationName[] = ["search", "read", "create"];
/** The opt-ins that a Deny for another kind of request in Drive also stops. */
const DENY_STOPS: Partial<Record<RuleOperation, readonly Op[]>> = { read: ["copy", "restore"], create: ["copy"], update: ["restore"], move: ["restore"], delete: ["restore"] };
const DRIVE_READS: readonly DriveOperationName[] = ["search", "read"];
const DRIVE_WORD: Partial<Record<Op, string>> = { search: "searching", read: "reading", create: "adding files", update: "changing files", move: "moving files", copy: "copying files", restore: "restoring files from the trash" };
const inWords = (words: readonly string[]): string => (words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : words.join(""));
const driveWords = (ops: readonly Op[]): string => inWords(ops.map((op) => DRIVE_WORD[op] ?? op));

/** The decision for each kind of request. null: no rule opens it and no rule blocks it, so it is closed. */
type DriveByOperation = Map<DriveOperationName, Decision | null>;
/** "mixed": the kinds of request do not get the same decision, so no single word is true for all of them. */
type DriveSummary = Decision | "mixed" | null;

/** One file, or the folders above a place, the nearest first. No level: all of Drive. */
type DrivePlace = Pick<DriveTarget, "file" | "levels">;

/** `affected`: every rule and agent behind `text`, for the version. The text names only the first ones. */
interface Removal { off: boolean; text: string; affected: string[] }
const NO_EFFECT: Removal = { off: false, text: "", affected: [] };

type Op = Exclude<RuleOperation, "*">;
const OP_WORD: Record<Op, string> = { search: "searching", read: "reading", digest: "getting a digest", transcript: "reading transcripts", private_notes: "reading private notes",
  create: "adding", update: "changing", move: "moving", comment: "commenting", delete: "deleting", copy: "copying", restore: "restoring" };
const OP_ORDER = Object.keys(OP_WORD) as Op[];

/** The resource that covers all of one integration. */
const ALL_OF: Record<ConnectorId, string> = { gmail: ALL_EMAIL, "google-calendar": ALL_CALENDARS, "google-drive": ALL_DRIVE, notion: ALL_NOTION, granola: ALL_GRANOLA, superlist: ALL_SUPERLIST, whatsapp: ALL_CHATS, beeper: ALL_BEEPER };
/** The integrations where a Deny on all of it, or for any agent, wins over every Allow rule (see each policy). */
const DENY_WINS: ReadonlySet<ConnectorId> = new Set(["google-calendar", "google-drive", "notion", "superlist", "beeper"]);
/** The kinds of request that a rule for any kind covers. A change needs a rule for that exact change. */
const ANY_KIND: Record<ConnectorId, readonly Op[]> = { gmail: ["search", "read", "digest"], "google-calendar": ["search", "read"], "google-drive": ["search", "read"], notion: ["search", "read"], superlist: ["search", "read"],
  granola: ["search", "read", "transcript"], whatsapp: ["search", "read", "digest"], beeper: ["search", "read"] };
/** A target with nothing inside it. A rule on one of them never applies to another one. */
const LEAF: ReadonlySet<string> = new Set(["Drive file rule", "Google calendar rule", "Google calendar event rule", "email address rule", "WhatsApp chat rule", "Granola meeting rule", "Drive copy or restore rule", "Beeper chat rule"]);
/** The target types that decide about a whole search in Gmail and WhatsApp. */
const WIDE_KINDS: ReadonlySet<TargetKind> = new Set<TargetKind>(["email-all", "email-account", "whatsapp-all"]);
const RULE_NOUN: Partial<Record<TargetKind, string>> = { "email-address": "email address rule", "email-domain": "email domain rule", "email-account": "email account rule", "whatsapp-chat": "WhatsApp chat rule",
  "granola-folder": "Granola folder rule", "granola-meeting": "Granola meeting rule", "notion-page": "Notion page rule", "notion-database": "Notion database rule", "superlist-list": "Superlist list rule", "superlist-inbox": "Superlist inbox rule", "gcal-calendar": "Google calendar rule",
  "gdrive-folder": "Drive folder rule", "gdrive-file": "Drive file rule", "beeper-chat": "Beeper chat rule", "beeper-account": "Beeper account rule", label: "label rule" };
const OPT_IN_NOUN = "Drive copy or restore rule";
const nounOf = (r: RuleRow, id: ConnectorId): string => EVENT_URI.test(r.resource) ? "Google calendar event rule" : id === "google-drive" && r.decision !== "deny" && isOptIn(r.operation) ? OPT_IN_NOUN : RULE_NOUN[kindOf(r.resource)] ?? `${r.operation === "*" ? "general" : "operation"} rule for all of ${CONNECTOR_NAME[id]}`;

/** The integrations that read the label rules (EmailPolicy, MessagePolicy). The page does not know which chats and addresses have a label. */
const LABEL_READERS: readonly ConnectorId[] = ["gmail", "whatsapp"];
/** The integrations whose policy reads a rule. A policy reads only the owner rules on a label. */
const readersOf = (r: RuleRow): readonly ConnectorId[] => {
  const id = connectorOf(r.resource);
  return id ? [id] : r.source === "owner" && kindOf(r.resource) === "label" ? LABEL_READERS : [];
};
const isVault = (r: RuleRow): boolean => kindOf(r.resource) === "vault";
/** An Ask rule on this target makes each query ask. WhatsApp counts every label (MessagePolicy). Gmail does not (EmailPolicy). */
const countsAsAsk = (r: RuleRow, id: ConnectorId): boolean => id === "whatsapp" || kindOf(r.resource) !== "label";
/** The domain of an email address rule. No other domain rule applies to that address. */
const domainOfRule = (r: RuleRow | undefined): string | undefined => {
  const address = r && EMAIL_ADDR_URI.exec(r.resource)?.[1];
  return address ? domainUri(domainOf(address)) : undefined;
};
/** A rule on one Granola folder or meeting. */
const insideGranola = (r: RuleRow): boolean => connectorOf(r.resource) === "granola" && r.resource !== ALL_GRANOLA;

/**
 * The kinds of request that an Allow rule can let pass without a question. An Allow for a change counts only on an exact
 * target: on all of an integration, or on a Drive file, Warden still asks.
 */
function passes(r: RuleRow, id: ConnectorId): readonly Op[] {
  if (r.operation === "*") return ANY_KIND[id];
  // A label rule can name a kind of request that its integrations do not have.
  if (kindOf(r.resource) === "label") return ANY_KIND[id].filter((op) => op === r.operation);
  const write = isChange(r.operation);
  // No rule allows a deletion of a calendar event (CalendarEditPolicy) or a move of a Drive file to the trash (DriveEditPolicy).
  if ((id === "google-calendar" || id === "google-drive") && r.operation === "delete") return [];
  // Gmail: only a rule on one account can allow a change of drafts or labels. No rule allows a deletion.
  if (write && id === "gmail" && (r.operation === "delete" || kindOf(r.resource) !== "email-account")) return [];
  return write && (r.resource === ALL_OF[id] || FILE_URI.test(r.resource) || kindOf(r.resource) === "beeper-account") ? [] : [r.operation];
}

/** In Beeper, a Deny for reading also blocks drafts (BeeperPolicy). */
const blocksDrafts = (resource: string, ops: ReadonlySet<RuleOperation>): boolean => ops.has("read") && connectorOf(resource) === "beeper";

/** Rules of one kind that open the same kinds of request. `digests`: the sum of ruleDigest for each agent. `digest`: the sum of all of them. */
interface Tally { noun: string; source: RuleRow["source"]; ops: readonly Op[]; count: number; agents: Map<string, number>; named: string[]; digest: bigint; digests: Map<string, bigint> }
/** `nameOf`: the names of the agents on this page. `agents` and `named` can stop early. `affected` covers every rule in the count. */
interface AllowRules { affected: string[]; count: number; nouns: Map<string, number>; ops: Op[]; agents: string[]; named: string[]; nameOf: AgentNamer; hosted: boolean }
/**
 * `drop`: a rule that goes away or changes. `removed`: nothing replaces it, so an Allow rule that it does not hide, or that
 * needs its access, is not in the answer. `beside`: a rule that stays and decides before the rules for any agent on its
 * target. `ops`: these kinds of request only. `noun`: these kinds of rule only, by name and by source. `denied`: a Deny on the
 * same target replaces `drop`, so only the query approval can go away.
 */
interface AllowQuery { drop?: RuleRow | undefined; removed?: boolean; denied?: boolean; beside?: RuleRow; ops?: readonly Op[] | undefined; noun?: ((noun: string, source: RuleRow["source"]) => boolean) | undefined }
/** A Drive rule that needs the access of another rule: a file rule, and an opt-in to a copy or a restore. */
const isFileRule = (noun: string): boolean => noun === RULE_NOUN["gdrive-file"] || noun === OPT_IN_NOUN;
/** A Drive rule that gives access. A file rule, and a rule for a copy or a restore, never does (DrivePolicy). */
const givesAccess = (r: RuleRow): boolean => r.decision !== "deny" && !isOptIn(r.operation) && (r.resource === ALL_DRIVE || FOLDER_URI.test(r.resource));
/** An Ask rule hides this Allow rule on the same target. The agent's own rule, and a rule for the exact kind of request, come first. */
const hides = (ask: RuleRow, r: RuleRow): boolean => (r.agent === ask.agent && r.source === ask.source ? r.operation === "*" : ask.agent !== "*");
/** An owner rule that decides about a whole search in Gmail or WhatsApp. */
const isWide = (r: RuleRow): boolean => r.source === "owner" && WIDE_KINDS.has(kindOf(r.resource));
/** The rules of one agent that decide before its label rules (EmailPolicy, MessagePolicy), so a label rule never hides them. */
const BEFORE_LABEL: ReadonlySet<string | undefined> = new Set([RULE_NOUN["email-address"], RULE_NOUN["email-domain"], RULE_NOUN["whatsapp-chat"]]);
/** The Ask rules on one type of target that a new rule for one kind of request replaces. */
interface Replaced { count: number; named: string[] }
/** No text names more agents or targets than this, so its length does not grow with the number of rules. */
const NAMED = 3;

/**
 * The rules of one page, indexed in one pass by integration and agent. A question about one rule reads the rules on the
 * same target and a few counts, never the whole list, so a page takes a time in proportion to the number of rules.
 */
class RuleIndex {
  /** The words of a Gmail rule: the hosted service only reads Gmail. */
  hosted = false;
  private readonly rows = new Map<string, RuleRow[]>();
  private readonly byResource = new Map<string, RuleRow[]>();
  private readonly marks = new Map<string, string>();
  private readonly answers = new Map<string, DriveByOperation>();
  /** The Allow rules by integration and agent. The agent "" has the rules of every agent. */
  private readonly allowed = new Map<string, Map<string, Tally>>();
  /** The Allow rules on one email domain, by domain and agent. */
  private readonly byDomain = new Map<string, Map<string, Tally>>();
  /** The Ask rules for any kind of request in Gmail and WhatsApp, by target type, agent and kind of request without a rule of its own. */
  private readonly asks = new Map<string, Replaced>();
  /** The kinds of request that an Allow rule opens on all of Gmail, an email account or all of WhatsApp, by integration and agent. */
  private readonly wideAllows = new Set<string>();
  /** The agents with an Allow rule of their own in wideAllows, by integration and kind of request. */
  private readonly wideAgents = new Map<string, Set<string>>();
  /** How many Ask rules make Warden ask about each query (requiresQueryApproval), by integration, agent and kind of request. No label rules in Gmail: there a label counts only with an email address in it or with nothing in it, and the page does not know that. */
  private readonly queryAsks = new Map<string, number>();
  /** The rules on one calendar event, by agent and calendar. */
  private readonly events = new Map<string, RuleRow[]>();
  /** How many Deny rules on one Granola folder or meeting each agent has. */
  private readonly granolaDenials = new Map<string, number>();
  /** The agents with an Ask rule on a Drive folder, and how many each has. */
  private readonly askFolders = new Map<string, number>();
  private askFolderCount = 0;
  /** The sum of ruleDigest of these Ask rules, by agent. The agent "" has the rules of every agent. */
  private readonly askFolderDigests = new Map<string, bigint>();
  private readonly digests = new Map<RuleRow, bigint>();
  /** allDriveDigest, computed one time. */
  private allDrive: string | undefined;
  /** How many rules give access to Drive, by agent. The agent "" has the rules of every agent. */
  private readonly grants = new Map<string, number>();
  /** The kinds of request that the Deny rules name, by target type and agent. */
  private readonly denials = new Map<string, Set<RuleOperation>>();
  private readonly reachable = new Map<Tally, Pick<Tally, "count" | "agents" | "digest">>();
  /** A Drive file has a rule for any agent that is not a Deny. */
  sharedFileRule = false;
  /** The effect of each removal (afterRemoval). Both rule lists of the page show it. */
  readonly removals = new Map<RuleRow, Removal>();
  /** Each agent with a Drive rule. */
  readonly agents: string[];

  /** The name of each agent. Two agents with the same name get their agent ID too. */
  readonly nameOf: AgentNamer;

  private versions: ((r: RuleRow) => string) | undefined;

  /** `known`: the agents that the page names next to the agents of the rules. `defaultOf`: the defaults of the vault items. `nameOf`: these names, not the ones of the agents. */
  constructor(private readonly all: RuleRow[], private readonly names?: ChatNames, known: readonly (string | AgentIdentity)[] = [], private readonly defaultOf: VaultDefaultOf = () => undefined, nameOf?: AgentNamer) {
    this.nameOf = nameOf ?? agentNames([...known, ...all.map((r) => r.agent)]);
    const used: Array<[RuleRow, ConnectorId]> = [];
    const agents = new Set<string>();
    for (const r of all) {
      const readers = readersOf(r);
      const id = readers[0];
      // A vault rule belongs to no integration. Only its own item needs it (vaultAllow).
      if (isVault(r)) {
        push(this.rows, `${r.agent} ${r.resource}`, r);
        continue;
      }
      // The policies of Drive, Calendar and Beeper read the owner rules only.
      if (!id || (r.source !== "owner" && (id === "google-drive" || id === "google-calendar" || id === "beeper"))) continue;
      for (const reader of readers) used.push([r, reader]);
      push(this.rows, `${r.agent} ${r.resource}`, r);
      push(this.byResource, r.resource, r);
      if (id === "google-drive") agents.add(r.agent);
      const calendar = EVENT_URI.exec(r.resource)?.[1];
      if (calendar) push(this.events, `${r.agent} ${calendar}`, r);
    }
    this.agents = [...agents];
    for (const [key, rows] of this.rows) this.marks.set(key, mark(rows));
    for (const [r, id] of used) {
      if (r.agent === "*" && r.decision !== "deny" && FILE_URI.test(r.resource)) this.sharedFileRule = true;
      if (givesAccess(r)) for (const who of [r.agent, ""]) this.grants.set(who, (this.grants.get(who) ?? 0) + 1);
      if (r.decision === "allow") {
        for (const [who, ops] of [[r.agent, this.open(r, id)], ["", this.open(r, id, true)]] as const) {
          this.count(this.allowed, `${id} ${who}`, r, id, ops);
          if (EMAIL_DOMAIN_URI.test(r.resource)) this.count(this.byDomain, `${r.resource} ${who}`, r, id, ops);
          if (isWide(r)) for (const op of ops) {
            // The rule of the same agent for this exact kind of request decides, so this Allow opens nothing here.
            if (r.operation !== op && this.find(r.agent, r.resource, "owner", op)) continue;
            this.wideAllows.add(`${id} ${who} ${op}`);
            if (who && who !== "*") this.wideAgents.set(`${id} ${op}`, (this.wideAgents.get(`${id} ${op}`) ?? new Set<string>()).add(who));
          }
        }
      } else if (r.decision === "ask" && FOLDER_URI.test(r.resource) && !isOptIn(r.operation)) {
        this.askFolders.set(r.agent, (this.askFolders.get(r.agent) ?? 0) + 1);
        this.askFolderCount++;
        for (const who of [r.agent, ""]) this.askFolderDigests.set(who, (this.askFolderDigests.get(who) ?? 0n) + this.digestOf(r));
      } else if (r.decision === "deny") {
        const key = `${kindOf(r.resource)} ${r.agent}`;
        this.denials.set(key, (this.denials.get(key) ?? new Set<RuleOperation>()).add(r.operation));
        if (insideGranola(r)) this.granolaDenials.set(r.agent, (this.granolaDenials.get(r.agent) ?? 0) + 1);
      }
      if (countsAsAsk(r, id)) for (const op of this.askedOps(r, id)) {
        const key = `${id} ${r.agent} ${op}`;
        this.queryAsks.set(key, (this.queryAsks.get(key) ?? 0) + 1);
      }
      // A label has two integrations, but its rule counts one time.
      if (r.decision === "ask" && r.operation === "*" && r.source === "owner" && id === readersOf(r)[0] && LABEL_READERS.includes(id)) this.countAsk(r, id);
    }
  }

  /** The version of the removal of one rule (removalVersions). One index serves every form of the page. */
  versionOf(r: RuleRow): string {
    return (this.versions ??= removalVersions(this.all, this.defaultOf))(r);
  }

  private digestOf(r: RuleRow): bigint {
    let found = this.digests.get(r);
    if (found === undefined) this.digests.set(r, found = ruleDigest(r));
    return found;
  }

  private countAsk(r: RuleRow, id: ConnectorId): void {
    const own = new Set(this.rowsOf(r.agent, r.resource).filter((x) => x.source === "owner").map((x) => x.operation));
    for (const op of ANY_KIND[id]) {
      if (own.has(op)) continue;
      const key = `${kindOf(r.resource)} ${r.agent} ${op}`;
      let found = this.asks.get(key);
      if (!found) this.asks.set(key, found = { count: 0, named: [] });
      found.count++;
      if (found.named.length < NAMED) found.named.push(r.resource);
    }
  }

  /** The kinds of query that an Ask rule makes Warden ask about, and that no other rule of the same agent on the same target decides. */
  private askedOps(r: RuleRow, id: ConnectorId): readonly Op[] {
    if (r.decision !== "ask" || r.source !== "owner" || !LABEL_READERS.includes(id)) return [];
    const own = this.rowsOf(r.agent, r.resource).filter((x) => x.source === "owner" && x.id !== r.id);
    return ANY_KIND[id].filter((op) => (r.operation === "*" ? !own.some((x) => x.operation === op) : r.operation === op));
  }
  /**
   * The kinds of query that need no approval for an agent ("*": for any agent) when an Ask rule goes away, if an Allow rule covers
   * them. This does not depend on the rule that decides about one target: each Ask rule of the agent, or for any agent, counts.
   */
  private freed(ask: RuleRow, id: ConnectorId, agent: string): readonly Op[] {
    const itself = countsAsAsk(ask, id) ? 1 : 0;
    const asks = (who: string, op: Op) => this.queryAsks.get(`${id} ${who} ${op}`) ?? 0;
    // Without the rule for one kind of request, an Ask for any kind on the same target still asks.
    const stays = ask.operation !== "*" && this.rowsOf(ask.agent, ask.resource).some((x) => x.source === "owner" && x.operation === "*" && x.decision === "ask");
    return stays ? [] : this.askedOps(ask, id).filter((op) => asks("*", op) + (agent === "*" ? 0 : asks(agent, op)) - (agent === "*" && ask.agent !== "*" ? 0 : itself) <= 0);
  }

  private count(into: Map<string, Map<string, Tally>>, where: string, r: RuleRow, id: ConnectorId, ops: readonly Op[]): void {
    if (!ops.length) return;
    let tallies = into.get(where);
    if (!tallies) into.set(where, tallies = new Map());
    const noun = nounOf(r, id);
    const key = `${noun} ${r.source} ${ops.join(",")}`;
    let t = tallies.get(key);
    if (!t) tallies.set(key, t = { noun, source: r.source, ops, count: 0, agents: new Map(), named: [], digest: 0n, digests: new Map() });
    t.count++;
    t.digest += this.digestOf(r);
    t.digests.set(r.agent, (t.digests.get(r.agent) ?? 0n) + this.digestOf(r));
    t.agents.set(r.agent, (t.agents.get(r.agent) ?? 0) + 1);
    if (t.named.length <= NAMED && this.names?.has(r.resource) && !t.named.includes(r.resource)) t.named.push(r.resource);
  }

  private rowsOf(agent: string, resource: string, drop?: RuleRow): RuleRow[] {
    const rows = this.rows.get(`${agent} ${resource}`) ?? [];
    return drop?.agent === agent && drop.resource === resource ? rows.filter((r) => r.id !== drop.id) : rows;
  }
  /** The rules on one resource that count for an agent. "*": the rules of every agent. */
  private rowsFor(agent: string, resource: string): RuleRow[] {
    return agent === "*" ? this.byResource.get(resource) ?? [] : [...this.rowsOf(agent, resource), ...this.rowsOf("*", resource)];
  }
  /** The kinds of request that a Deny on one resource blocks, for one agent ID. */
  private denied(agent: string, resource: string, drop?: RuleRow): Set<RuleOperation> {
    const ops = new Set(this.rowsOf(agent, resource, drop).filter((r) => r.decision === "deny").map((r) => r.operation));
    if (blocksDrafts(resource, ops)) ops.add("create");
    return ops;
  }
  /** What an Allow rule lets pass next to the Deny rules on the same target. `wide`: and next to its agent's Deny on all of the integration. */
  private open(r: RuleRow, id: ConnectorId, wide = false, drop?: RuleRow): readonly Op[] {
    const ops = passes(r, id);
    if (!DENY_WINS.has(id)) return ops;
    const walls = [this.denied(r.agent, r.resource, drop), this.denied("*", r.resource, drop), ...(wide && r.agent !== "*" ? [this.denied(r.agent, ALL_OF[id], drop)] : [])];
    return through(ops, walls);
  }

  /** Without `drop`, a rule still gives this agent access to Drive ("": any agent has access). */
  private keepsAccess(agent: string, drop: RuleRow): boolean {
    const left = (who: string) => (this.grants.get(who) ?? 0) - (givesAccess(drop) && (who === "" || who === drop.agent) ? 1 : 0) > 0;
    return left(agent) || left("*");
  }
  /**
   * The agents whose Drive file rules can still apply without `drop`, a rule for any agent: a file rule needs access from a
   * folder rule or from a rule on all of Drive. Without a rule for any agent the answer does not depend on `drop`, so it is computed once.
   */
  private reached(t: Tally, drop: RuleRow): Pick<Tally, "count" | "agents" | "digest"> {
    if (this.keepsAccess("*", drop)) return t;
    let found = this.reachable.get(t);
    if (!found) {
      const agents = new Map([...t.agents].filter(([who]) => this.keepsAccess(who === "*" ? "" : who, drop)));
      this.reachable.set(t, found = { count: [...agents.values()].reduce((sum, n) => sum + n, 0), agents, digest: [...agents.keys()].reduce((sum, who) => sum + (t.digests.get(who) ?? 0n), 0n) });
    }
    return found;
  }

  /** A rule on all of Drive names one kind of request, for this agent or for any agent. */
  hasDriveOperationRule(agent: string): boolean {
    return [...new Set([agent, "*"])].some((who) => this.rowsOf(who, ALL_DRIVE).some((r) => r.operation !== "*"));
  }

  /** The agents that a rule for any agent also affects, and that can get another result than "any agent": the ones with a Drive rule here or on all of Drive. */
  nearAgents(resource: string): { agents: string[]; more: boolean } {
    const own = new Set((this.byResource.get(resource) ?? []).map((r) => r.agent));
    if (resource === ALL_DRIVE) return { agents: [...new Set(["*", ...own])], more: false };
    const wide = new Set<string>();
    let more = false;
    for (const r of this.byResource.get(ALL_DRIVE) ?? []) {
      if (own.has(r.agent) || r.agent === "*" || wide.has(r.agent)) continue;
      if (wide.size === 10) { more = true; break; }
      wide.add(r.agent);
    }
    return { agents: [...new Set(["*", ...own, ...wide])], more };
  }

  /**
   * The Allow rules of one integration that can apply to an agent ("*": to any agent), now or after `drop` goes away. The
   * page does not know which folder or page is inside which, so a rule in the answer can apply, but does not always apply.
   * null: no Allow rule can apply.
   */
  allows(id: ConnectorId, agent: string, { drop, removed = false, denied = false, beside, ops: wanted, noun }: AllowQuery = {}): AllowRules | null {
    const anyone = agent === "*";
    const walls = DENY_WINS.has(id) ? [this.denied("*", ALL_OF[id], drop), ...(anyone ? [] : [this.denied(agent, ALL_OF[id], drop)])] : [];
    const leaf = drop && LEAF.has(nounOf(drop, id)) ? nounOf(drop, id) : undefined;
    const needsAccess = id === "google-drive" && removed && drop && givesAccess(drop) ? drop : undefined;
    // Without access, no file rule of this agent applies.
    const noFiles = needsAccess !== undefined && !this.keepsAccess(anyone ? "" : agent, needsAccess);
    // The counts do not know `drop` or `beside`, so the rules on that target leave the counts and get an answer of their own.
    const on = drop ?? beside;
    const counts = (r: RuleRow) => !denied && r.id !== drop?.id && !(beside && !anyone && r.agent === "*") && !(removed && drop?.decision === "ask" && !hides(drop, r));
    // An Ask rule for any agent does not hide an agent's own Allow rule on the same target, but it asks about each query.
    const asked = (r: RuleRow): readonly Op[] => (drop?.decision === "ask" && drop.agent === "*" && r.agent !== "*" && isWide(r)
      ? this.freed(drop, id, r.agent).filter((op) => r.operation === op || !this.rowsOf(r.agent, r.resource).some((x) => x.source === "owner" && x.operation === op)) : []);
    const local = on ? this.rowsFor(agent, on.resource).filter((r) => r.decision === "allow") : [];
    const gone = new Map<string, Map<string, number>>();
    const goneDigests = new Map<string, Map<string, bigint>>();
    for (const r of local) {
      const key = `${nounOf(r, id)} ${r.source} ${this.open(r, id, anyone).join(",")}`;
      const by = gone.get(key) ?? new Map<string, number>();
      gone.set(key, by.set(r.agent, (by.get(r.agent) ?? 0) + 1));
      const digests = goneDigests.get(key) ?? new Map<string, bigint>();
      goneDigests.set(key, digests.set(r.agent, (digests.get(r.agent) ?? 0n) + this.digestOf(r)));
    }
    const found: AllowRules = { affected: [], count: 0, nouns: new Map(), ops: [], agents: [], named: [], nameOf: this.nameOf, hosted: this.hosted };
    const add = (t: Pick<Tally, "noun" | "source" | "ops">, count: number, digest: bigint, agents: Iterable<string>, named: string[]) => {
      const ops = through(t.ops, walls).filter((op) => !wanted || wanted.includes(op));
      if (!ops.length || count <= 0 || (noun && !noun(t.noun, t.source)) || (noFiles && isFileRule(t.noun))) return;
      found.affected.push(`${t.noun} ${t.source} ${ops.join(",")} ${digest}`);
      found.count += count;
      found.nouns.set(t.noun, (found.nouns.get(t.noun) ?? 0) + count);
      found.ops = OP_ORDER.filter((op) => found.ops.includes(op) || ops.includes(op));
      for (const who of agents) {
        if (found.agents.length > NAMED) break;
        if (!found.agents.includes(who)) found.agents.push(who);
      }
      for (const uri of named) if (!found.named.includes(uri)) found.named.push(uri);
    };
    for (const r of local) {
      const open = this.open(r, id, anyone, drop);
      add({ noun: nounOf(r, id), source: r.source, ops: counts(r) ? open : through(asked(r), [new Set(OP_ORDER.filter((op) => !open.includes(op)))]) }, 1, this.digestOf(r), [r.agent], this.names?.has(r.resource) ? [r.resource] : []);
    }
    // For a rule on one email address, only the rules on its own domain count.
    const domain = domainOfRule(drop);
    const label = drop !== undefined && !anyone && drop.agent === agent && kindOf(drop.resource) === "label";
    // A Deny of one agent on all of the integration blocks the rules for any agent.
    const wheres = anyone ? [""] : denied && drop && drop.resource === ALL_OF[id] ? [agent] : [agent, "*"];
    const tallies = wheres.flatMap((where) => [
      ...[...this.allowed.get(`${id} ${where}`) ?? []].filter(([, t]) => (!domain || t.noun !== RULE_NOUN["email-domain"]) && !(label && where === agent && t.source === "owner" && BEFORE_LABEL.has(t.noun))),
      ...(domain ? this.byDomain.get(`${domain} ${where}`) ?? [] : []),
    ]);
    for (const [key, t] of tallies) {
      if (t.noun === leaf) continue;
      if (needsAccess && anyone && isFileRule(t.noun)) {
        const { count, agents, digest } = this.reached(t, needsAccess);
        add(t, count, digest, agents.has("*") ? ["*"] : agents.keys(), t.named);
        continue;
      }
      const less = gone.get(key);
      const left = (who: string) => (t.agents.get(who) ?? 0) - (less?.get(who) ?? 0);
      const minus = [...(less ?? [])].reduce((sum, [who, n]) => sum + (t.agents.has(who) ? n : 0), 0);
      const minusDigest = [...(goneDigests.get(key) ?? [])].reduce((sum, [who, n]) => sum + (t.agents.has(who) ? n : 0n), 0n);
      const agents = left("*") > 0 ? ["*"] : [];
      if (!agents.length) for (const who of t.agents.keys()) {
        if (agents.length > NAMED) break;
        if (left(who) > 0) agents.push(who);
      }
      add(t, t.count - minus, t.digest - minusDigest, agents, t.named.filter((uri) => uri !== drop?.resource));
    }
    return found.count ? found : null;
  }

  /**
   * The Allow rules that let a query pass without an approval when a Deny on the same target replaces an Ask rule. `only`: the
   * Deny is for this kind of request, so the Ask rule stays for the other kinds.
   */
  freedByDeny(id: ConnectorId, ask: RuleRow, only?: Op): AllowRules | null {
    if (id === "google-calendar") return this.freedCalendar(ask, only);
    const wide = new Set([...WIDE_KINDS].map((kind) => RULE_NOUN[kind]));
    const noun = (name: string, source: RuleRow["source"]) => source === "owner" && (wide.has(name) || name.endsWith(` for all of ${CONNECTOR_NAME[id]}`));
    const ops = this.freed(ask, id, ask.agent).filter((op) => !only || op === only);
    return ops.length ? this.allows(id, ask.agent, { drop: ask, denied: true, ops, noun }) : null;
  }

  /**
   * The same for Calendar. An Ask rule on one event makes Warden ask about each request to its calendar, so a Deny on that
   * event can let the other events pass. A Deny on a calendar closes the calendar, so it opens nothing. CalendarPolicy decides.
   */
  private freedCalendar(ask: RuleRow, only?: Op): AllowRules | null {
    const calendar = EVENT_URI.exec(ask.resource)?.[1];
    const operation: RuleOperation = only ?? "*";
    const here = this.rowsOf(ask.agent, ask.resource);
    // Warden refuses a second rule with the same key.
    if (!calendar || ask.source !== "owner" || ask.decision !== "ask" || here.some((r) => r.id !== ask.id && r.operation === operation)) return null;
    const ops = CALENDAR_OPS.filter((op) => !only || op === only);
    if (!ops.length) return null;
    const after: RuleRow[] = [...here.filter((r) => only || r.id !== ask.id), { ...ask, operation, decision: "deny" }];
    const targets = [calendarUri(calendar), ALL_CALENDARS];
    const policyOf = (who: string, changed: boolean) => {
      const rowsOf = (agent: string, resource: string) => (changed && agent === ask.agent && resource === ask.resource ? after : this.rowsOf(agent, resource));
      const find = (agent: string, resource: string, _source: string, op: RuleOperation = "*") => rowsOf(agent, resource).find((r) => r.operation === op);
      return new CalendarPolicy({ find, findFor: (agent, resource, source, op) => find(agent, resource, source, op) ?? find(agent, resource, source),
        list: () => [...new Set([who, "*"])].flatMap((agent) => this.events.get(`${agent} ${calendar}`) ?? []) }, 0);
    };
    // An agent without a rule on the calendar gets the same result as "any agent".
    const agents = ask.agent !== "*" ? [ask.agent] : [...new Set(["*", ...targets.flatMap((resource) => (this.byResource.get(resource) ?? []).map((r) => r.agent))])];
    const found: AllowRules = { affected: [], count: 0, nouns: new Map(), ops: [], agents: [], named: [], nameOf: this.nameOf, hosted: this.hosted };
    const rules = new Set<RuleRow>();
    for (const agent of agents) {
      const [before, then] = [policyOf(agent, false), policyOf(agent, true)];
      const freed = ops.filter((operation) => { const query = { agent, operation, calendar, purposeFit: 1 }; return before.requiresApproval(query) && !then.requiresApproval(query); });
      if (!freed.length) continue;
      found.agents.push(agent);
      found.ops = OP_ORDER.filter((op) => found.ops.includes(op) || freed.some((x) => x === op));
      // The first rule that allows the request decides: the agent's own rules, then the rules for any agent.
      const near = [...new Set([agent, "*"])].flatMap((x) => targets.flatMap((resource) => this.rowsOf(x, resource)));
      for (const op of freed) {
        const rule = near.find((r) => r.decision === "allow" && passes(r, "google-calendar").includes(op));
        if (rule) rules.add(rule);
      }
    }
    for (const r of rules) {
      const noun = nounOf(r, "google-calendar");
      found.affected.push(`${this.digestOf(r)}`);
      found.count++;
      found.nouns.set(noun, (found.nouns.get(noun) ?? 0) + 1);
      if (this.names?.has(r.resource) && !found.named.includes(r.resource)) found.named.push(r.resource);
    }
    return found.count ? found : null;
  }

  /** The owner's Ask rule of one agent for any kind of request on one resource. A rule for one kind of request comes before it. */
  askOn(agent: string, resource: string): RuleRow | undefined {
    return this.rowsOf(agent, resource).find((r) => r.source === "owner" && r.operation === "*" && r.decision === "ask");
  }

  /**
   * The Allow rules for private notes in Granola. A meeting that passes without a question brings its private notes too, when
   * a rule allows them (privateNotesAllowed). `target`: the folder or the meeting, when the page knows it. GranolaPolicy decides.
   */
  notes(agent: string, target: string, drop?: RuleRow): AllowRules | null {
    const [, kind, key = ""] = target.split(":");
    const d = this.granola().meeting(agent, "private_notes", kind === "meeting" ? key : "", kind === "folder" ? [key] : []);
    // An agent can have its own rule instead of a Deny for any agent.
    if (agent !== "*" && d.kind === "deny" && d.ruleSource !== "default") return null;
    // A rule for reading never hides a rule for private notes, so this is not a question about the removal.
    return this.allows("granola", agent, { drop, ops: ["private_notes"] });
  }
  /**
   * The kinds of request that a Deny on all of Granola leaves open for an agent, without `drop`. That Deny wins over each narrower rule.
   * Private notes leave only with the notes, so a Deny for reading closes them too. undefined: no limit, for another integration.
   */
  leftOpen(id: ConnectorId, agent: string, drop?: RuleRow): readonly Op[] | undefined {
    if (id !== "granola") return undefined;
    const walls = [agent, "*"].map((who) => this.denied(who, ALL_GRANOLA, drop));
    return through(OP_ORDER, walls).filter((op) => op !== "private_notes" || !walls.some((wall) => wall.has("read")));
  }
  /** Reading passes without a question on all of Granola for this agent. */
  readsGranola(agent: string): boolean { return this.granola().meeting(agent, "read", "", []).kind === "allow"; }
  private readonly find = (who: string, resource: string, source: string, operation = "*") => this.rowsOf(who, resource).find((x) => x.source === source && x.operation === operation);
  private granola(): GranolaPolicy { return new GranolaPolicy({ find: this.find } as unknown as RuleStore); }

  /**
   * The kinds of request where a new Ask or Allow rule can hide a Deny on its own target. An agent's own rule hides the rule
   * for any agent, and a rule for one kind of request hides the rule for any kind. The form does not know the exact folder or
   * address, so a Deny on any target of that type counts. Where a Deny always wins, a new rule hides none. A label rule can only
   * activate an older permission, and a label Deny for any agent blocks that next to the agent's own rule too.
   */
  uncovers(id: ConnectorId, kind: TargetKind, agent: string, operation: RuleOperation): readonly Op[] {
    if (DENY_WINS.has(id) || id === "granola") return [];
    const denies = (who: string, op: RuleOperation) => this.denials.get(`${kind} ${who}`)?.has(op) ?? false;
    // On all of the integration the exact target is known, so the agent's own rules there count too.
    const own = kind === ALL_KIND[id] ? this.rowsOf(agent, ALL_OF[id]).filter((r) => r.source === "owner") : [];
    return (operation === "*" ? ANY_KIND[id] : [operation]).filter((op) => {
      if (own.some((r) => r.operation === op)) return false;
      const any = own.find((r) => r.operation === "*");
      if (any && (any.decision === "deny" || ANY_KIND[id].includes(op))) return operation !== "*" && any.decision === "deny";
      return (operation !== "*" && denies(agent, "*")) || (agent !== "*" && kind !== "label" && (denies("*", "*") || denies("*", op)));
    });
  }

  /**
   * The Ask rules that a new Allow or Deny for one kind of request can replace, on one type of target in Gmail or WhatsApp.
   * An Ask on one target makes Warden ask about each search of all of the integration (requiresQueryApproval), so without
   * it other results can pass too. That needs an Allow rule on all of the integration or on an account. The new rule replaces
   * one Ask rule. In WhatsApp each other Ask rule for the agent, also on a label, keeps the approval (MessagePolicy). A new
   * rule for any agent counts for each agent with such an Allow rule, next to the Ask rules of that agent.
   */
  replacedAsks(id: ConnectorId, kind: TargetKind, agent: string, op: Op, decision: Decision): Replaced | undefined {
    const wide = (decision === "allow" && WIDE_KINDS.has(kind)) || (agent === "*" ? [""] : [agent, "*"]).some((who) => this.wideAllows.has(`${id} ${who} ${op}`));
    const asks = (who: string) => this.queryAsks.get(`${id} ${who} ${op}`) ?? 0;
    if (id === "whatsapp") {
      if (asks("*") + (agent === "*" ? 0 : asks(agent)) > 1) return undefined;
      // The agent's own rule on all of WhatsApp decides before an Allow rule for any agent.
      const own = agent === "*" ? undefined : this.find(agent, ALL_CHATS, "owner", op) ?? this.find(agent, ALL_CHATS, "owner");
      if (own && own.decision !== "allow" && !(decision === "allow" && WIDE_KINDS.has(kind))) return undefined;
      // Without an Allow rule for any agent, only the agents with their own Allow rule can lose the approval.
      const anyone = (decision === "allow" && WIDE_KINDS.has(kind)) || this.wideAllows.has(`${id} * ${op}`);
      if (agent === "*" && !anyone && ![...this.wideAgents.get(`${id} ${op}`) ?? []].some((who) => asks("*") + asks(who) <= 1)) return undefined;
    }
    return wide ? this.asks.get(`${kind} ${agent} ${op}`) : undefined;
  }

  /**
   * The digest Allow rules that a Deny on one Granola folder or meeting blocks alone. Granola answers a question from all the
   * meetings, so one Deny on any of them blocks the answer (granola_ask in GranolaFlow). GranolaPolicy decides about the digest.
   */
  digestsAfter(r: RuleRow): AllowRules | null {
    if (r.decision !== "deny" || !insideGranola(r)) return null;
    const denials = (who: string) => (this.granolaDenials.get(who) ?? 0) - (who === r.agent ? 1 : 0);
    if (denials("*") > 0) return null;
    const find = this.find;
    const policy = this.granola();
    const passes = (who: string) => (who === "*" || denials(who) <= 0) && policy.digest(who).kind === "allow";
    // Only the last Deny for any agent comes here, so one page reads this list one time.
    const agents = r.agent !== "*" ? [r.agent] : [...new Set(["*", ...(this.byResource.get(ALL_GRANOLA) ?? []).map((x) => x.agent)])];
    const open = agents.filter(passes);
    if (!open.length) return null;
    const exact = (who: string) => find(who, ALL_GRANOLA, "owner", "digest") ?? find(who, ALL_GRANOLA, "grant", "digest") ?? find("*", ALL_GRANOLA, "owner", "digest");
    const rules = new Set(open.map((who) => exact(who)!));
    return { affected: [...open, ...[...rules].map((rule) => `${this.digestOf(rule)}`)], count: rules.size, nouns: new Map([[nounOf([...rules][0]!, "granola"), rules.size]]), ops: ["digest"], agents: open, named: [], nameOf: this.nameOf, hosted: this.hosted };
  }

  /**
   * The Allow rule on the same vault item that decides for the agent of the rule `r` when `r` goes away or gets another agent.
   * The order is the one of SqlitePolicy: the agent's own rule, its older permission, the rule for any agent. A rule for any
   * agent comes last, so it hides no Allow rule.
   */
  vaultAllow(r: RuleRow): AllowRules | null {
    if (r.agent === "*" || r.source !== "owner" || r.decision === "allow") return null;
    const next = this.find(r.agent, r.resource, "grant") ?? this.find("*", r.resource, "owner");
    return next?.decision === "allow" ? { affected: [`${this.digestOf(next)}`], count: 1, nouns: new Map([["Vault item rule", 1]]), ops: [], agents: [r.agent], named: [], nameOf: this.nameOf, hosted: this.hosted } : null;
  }

  /**
   * The Allow default of the vault item that decides when the rule `r` goes away or gets another agent, and no other rule does
   * (SqlitePolicy). A rule for any agent leaves the default to each agent without a rule of its own.
   */
  vaultDefault(r: RuleRow): ReturnType<VaultDefaultOf> {
    if (r.source !== "owner" || r.decision === "allow") return undefined;
    if (r.agent !== "*" && (this.find(r.agent, r.resource, "grant") ?? this.find("*", r.resource, "owner"))) return undefined;
    const found = this.defaultOf(r.resource);
    return found?.decision === "allow" ? found : undefined;
  }

  /** Another Drive folder has an Ask rule that can apply to this agent ("*": to any agent), without the rule `r`. */
  asksInFolder(agent: string, r: RuleRow): boolean {
    const here = FOLDER_URI.test(r.resource) ? this.rowsFor(agent, r.resource).filter((x) => x.decision === "ask" && givesAccess(x)).length : 0;
    return (agent === "*" ? this.askFolderCount : (this.askFolders.get(agent) ?? 0) + (this.askFolders.get("*") ?? 0)) > here;
  }

  /** Every Ask rule on a Drive folder that asksInFolder counts, as the sum of ruleDigest. */
  asksInFolderDigest(agent: string, r: RuleRow): string {
    const sum = (who: string) => this.askFolderDigests.get(who) ?? 0n;
    const here = FOLDER_URI.test(r.resource) ? this.rowsFor(agent, r.resource).filter((x) => x.decision === "ask" && givesAccess(x)) : [];
    return `${here.reduce((left, x) => left - this.digestOf(x), agent === "*" ? sum("") : sum(agent) + sum("*"))}`;
  }
  /** Every rule on all of Drive, as the sum of ruleDigest. nearAgents stops after some agents, and the version must not. */
  allDriveDigest(): string {
    return this.allDrive ??= `${(this.byResource.get(ALL_DRIVE) ?? []).reduce((sum, r) => sum + this.digestOf(r), 0n)}`;
  }

  /** The decisions on one resource for one agent: its own rules, then the rules for any agent. */
  private markOf(agent: string, resource: string, drop?: RuleRow): string {
    const one = (who: string) => (drop?.agent === who && drop.resource === resource ? mark(this.rowsOf(who, resource, drop)) : this.marks.get(`${who} ${resource}`) ?? "");
    return `${one(agent)}|${one("*")}`;
  }

  /**
   * What an agent gets in one place of Drive, by the rules that apply now or without `drop`, for each kind of request.
   * DrivePolicy decides, as for a real call, so the page cannot say something else than Warden does. It reads only the
   * rules on the place. Places with the same decisions share one answer.
   */
  at(agent: string, place: DrivePlace, drop?: RuleRow): DriveByOperation {
    const resources = [ALL_DRIVE, ...place.levels.flat().map(folderUri), ...(place.file ? [fileUri(place.file)] : [])];
    const key = `${place.file ? "file" : ""}/${resources.map((resource) => this.markOf(agent, resource, drop)).join("/")}`;
    const known = this.answers.get(key);
    if (known) return known;
    const allFor = (who: string, resource: string) => this.rowsOf(who, resource, drop);
    const list = () => [...new Set([agent, "*"])].flatMap((who) => resources.flatMap((resource) => allFor(who, resource)));
    const policy = new DrivePolicy({ list, allFor, find: (who, resource, _source, operation = "*") => allFor(who, resource).find((r) => r.operation === operation) }, 0);
    const answer: DriveByOperation = new Map(DRIVE_OPS.map((operation) => {
      const d = policy.decide({ agent, operation, target: place, purposeFit: 1 });
      return [operation, d.kind === "deny" && d.ruleSource === "default" ? null : d.kind];
    }));
    this.answers.set(key, answer);
    return answer;
  }
}
const mark = (rows: RuleRow[]): string => rows.map((r) => `${r.operation}:${r.decision}`).join(",");
const push = (map: Map<string, RuleRow[]>, key: string, r: RuleRow): void => {
  const rows = map.get(key);
  if (rows) rows.push(r);
  else map.set(key, [r]);
};
const through = (ops: readonly Op[], walls: Array<Set<RuleOperation>>): readonly Op[] => ops.filter((op) => !walls.some((wall) => wall.has("*") || wall.has(op)));
const indexOf = (rules: RuleRow[] | RuleIndex): RuleIndex => (rules instanceof RuleIndex ? rules : new RuleIndex(rules));

/** "1 Drive file rule and 2 Drive folder rules" */
const nounsOf = (found: AllowRules): string => inWords([...found.nouns].map(([noun, n]) => `${n} ${n === 1 ? noun : noun.replace("rule", "rules")}`));

/**
 * The warning about the Allow rules that can apply after a change. "": no Allow rule can apply.
 * A vault rule has no kinds of request, so its text names none.
 * `already`: some of them can apply before the change too, so the text does not say that the change is the cause.
 */
function mayAllow(found: AllowRules | null, id: ConnectorId | "vault", agent: string, names?: ChatNames, already = false): string {
  if (!found) return "";
  const who = agent !== "*" ? found.nameOf(agent) : found.agents.includes("*") ? "any agent" : found.agents.length > NAMED ? "several agents" : inWords(found.agents.map(found.nameOf));
  const named = found.named.slice(0, NAMED).map((uri) => targetPhrase(uri, names));
  const ops = id === "google-drive" ? driveWords(found.ops) : inWords(found.ops.map((op) => (id === "gmail" && !found.hosted ? GMAIL_WORD[op] : undefined) ?? OP_WORD[op]));
  const rules = found.count === 1 ? "1 Allow rule" : `${found.count} Allow rules`;
  return `${already ? `${rules} can` : `This can let ${rules}`} take effect for ${who} without your approval: ${nounsOf(found)}${named.length ? `, such as ${inWords(named)}` : ""}.${ops ? ` Without a question: ${ops}.` : ""}`;
}

/** The warning about the Allow default of the vault item of the rule `r`. "": the default does not decide, or it is no Allow. */
function defaultAllows(rules: RuleIndex, r: RuleRow): string {
  const found = rules.vaultDefault(r);
  return found ? `This can let the default for ${found.sensitivity} sensitivity details take effect for ${r.agent === "*" ? "any agent without its own rule" : rules.nameOf(r.agent)} without your approval: ${DECISION_LABEL[found.decision]}.` : "";
}

/** The warning about each Allow rule that can apply without the rule `r` (mayAllow), in every integration that reads `r`, or on its vault item. `affected` gets all of these rules. */
function uncovered(rules: RuleIndex, r: RuleRow, agent: string, names?: ChatNames, query: Pick<AllowQuery, "removed" | "ops"> = {}, affected: string[] = []): string {
  // On another agent, the moved vault rule comes before every other rule on the item, so it hides them.
  if (isVault(r)) {
    if (agent !== r.agent) return "";
    const found = rules.vaultAllow(r);
    affected.push(...found?.affected ?? []);
    return mayAllow(found, "vault", agent, names) || defaultAllows(rules, r);
  }
  return readersOf(r).map((id, n) => {
    // Each integration reads the label rules, but the text names them one time.
    const found = rules.allows(id, agent, { ...query, drop: r, noun: n ? (noun) => noun !== RULE_NOUN.label : undefined });
    const notes = id === "granola" && found?.ops.includes("read") && query.ops && !query.ops.includes("private_notes") ? rules.notes(agent, r.resource, r) : null;
    affected.push(...found?.affected ?? [], ...notes?.affected ?? []);
    return [mayAllow(found, id, agent, names), mayAllow(notes, id, agent, names)];
  }).flat().filter(Boolean).join(" ");
}

/** The same for all of Drive, or for one folder. */
const driveByOperation = (rules: RuleIndex, agent: string, folder?: string): DriveByOperation =>
  rules.at(agent, { levels: folder ? [[folder.slice("gdrive:folder:".length)]] : [] });

/**
 * One word for all kinds of request. "allow": searching and reading pass without a question, and no change is closed (a
 * change can still ask). "ask": what is open passes only with an approval, and no rule blocks a part. "deny": a rule blocks
 * it and nothing is open. "mixed": anything else that is open, such as an allowed search with a blocked read.
 */
function driveSummary(by: DriveByOperation): DriveSummary {
  const found = [...by.values()];
  if (!found.some((d) => d === "allow" || d === "ask")) return found.includes("deny") ? "deny" : null;
  if (DRIVE_READS.every((op) => by.get(op) === "allow") && found.every((d) => d === "allow" || d === "ask")) return "allow";
  return found.includes("allow") || found.includes("deny") ? "mixed" : "ask";
}
export const driveDecision = (rules: RuleRow[] | RuleIndex, agent: string, folder?: string): DriveSummary => driveSummary(driveByOperation(indexOf(rules), agent, folder));

/** The widest access to all of Drive that any agent has. */
export function fullDriveAccess(rules: RuleRow[] | RuleIndex, agents: string[]): DriveSummary {
  const drive = indexOf(rules);
  const found = [...new Set(["*", ...agents, ...drive.agents])].map((agent) => driveDecision(drive, agent));
  return (["allow", "mixed", "ask", "deny"] as const).find((kind) => found.includes(kind)) ?? null;
}

/**
 * What the other rules change for the kinds of request that this rule names. `now`: the color of the row.
 * A change to a file asks under a plain allow too (DrivePolicy), so only a question about searching or reading counts.
 * `except`: the Allow rules that can pass without the approval that an Ask rule promises, or "".
 */
function driveEffect(rules: RuleIndex, r: RuleRow, folder?: string): { now: Decision; note: string; except: string } {
  const by = driveByOperation(rules, r.agent, folder);
  const ops = DRIVE_OPS.filter((op) => r.operation === "*" || r.operation === op);
  // A copy needs access to add files, and a restore needs access to change them (DriveEditPolicy).
  if (r.decision === "allow" && isOptIn(r.operation) && by.get(r.operation === "copy" ? "create" : "update") === null) return { now: r.decision, note: " It needs another rule that gives access to the folder.", except: "" };
  if (r.decision === "deny" || !ops.length) return { now: r.decision, note: "", except: "" };
  const closed = ops.filter((op) => by.get(op) === "deny" || by.get(op) === null);
  if (closed.length === ops.length) return { now: "deny", note: " Another rule blocks this now.", except: "" };
  const asks = r.decision === "allow" ? ops.filter((op) => DRIVE_READS.includes(op) && by.get(op) === "ask") : [];
  const opens = r.decision === "ask" ? ops.filter((op) => by.get(op) === "allow") : [];
  // The nearest folder with a rule decides, so a rule on all of Drive does not count in a folder with an Ask rule.
  const passing = r.decision === "ask" ? rules.allows("google-drive", r.agent, { beside: r, ops: [...ops.filter((op) => !closed.includes(op)), ...(r.operation === "*" ? ["copy", "restore"] as const : [])], noun: folder ? (noun) => !noun.includes(" for all of ") : undefined }) : null;
  return {
    except: passing ? `, except where a custom Allow rule applies: ${nounsOf(passing)}` : "",
    now: closed.length || asks.length ? "ask" : r.decision,
    note: `${closed.length ? ` Another rule blocks ${driveWords(closed)} now.` : ""}${asks.length ? ` Another rule makes Warden ask you about ${driveWords(asks)}.` : ""}${opens.length ? ` Another rule allows ${driveWords(opens)} without a question.` : ""}`,
  };
}

const DRIVE_RANK = { closed: 0, ask: 1, allow: 2 } as const;
const driveRank = (d: Decision | null | undefined): number => DRIVE_RANK[d === "allow" || d === "ask" ? d : "closed"];

/** The words for the access that a rule can cover: all of Drive, one folder or one file. */
const DRIVE_ACCESS = { all: ["full Drive access", "a part of Drive access"], folder: ["access to this folder", "a part of the access to this folder"], file: ["access to this file", "a part of the access to this file"] } as const;

/**
 * What changes after the owner removes a rule, for each control that deletes one. An agent's own rule hides the rule for
 * any agent, one kind of request hides "any kind", and a deny hides every other rule. So a removal can give more access.
 * `off`: nothing stays open in this place of Drive for the agent of the rule. `text`: what stays, or what can grow, or "".
 * A Drive rule gets the access of its own place, and a warning about the other Allow rules that can apply then. For every
 * other integration, each Deny or Ask gets the warning, on all of it or on one target.
 */
function afterRemoval(rules: RuleIndex, r: RuleRow, names?: ChatNames): Removal {
  let found = rules.removals.get(r);
  if (!found) rules.removals.set(r, found = removalOf(rules, r, names));
  return found;
}
function removalOf(rules: RuleIndex, r: RuleRow, names?: ChatNames): Removal {
  const id = connectorOf(r.resource);
  if (r.source !== "owner") return NO_EFFECT;
  // Only a Drive rule for one kind of request that is not a Deny also closes the other kinds (DrivePolicy).
  // An Ask for any kind of request never applies to a change in Notion or Superlist (NotionPolicy, SuperlistPolicy), so its removal opens no change.
  // It never applies to private notes in Granola either (GranolaPolicy), so they count only next to a read.
  const open = r.decision !== "ask" || r.operation !== "*" ? undefined : id === "notion" || id === "superlist" ? ANY_KIND[id] : id === "granola" ? OP_ORDER.filter((op) => op !== "private_notes") : undefined;
  // A Deny for reading in Gmail also stops each change there (GmailWritePolicy), and one in a calendar stops each change of an
  // event there (CalendarEditPolicy). A Deny for another kind of request in Drive can also stop a copy or a restore (DriveEditPolicy).
  // The hosted service makes none of them.
  const writes: readonly Op[] = rules.hosted || r.decision !== "deny" || r.operation === "*" ? []
    : id === "google-drive" ? DENY_STOPS[r.operation] ?? []
    : r.operation !== "read" ? [] : readersOf(r).includes("gmail") ? GMAIL_WRITES : connectorOf(r.resource) === "google-calendar" ? ["update"] : blocksDrafts(r.resource, new Set([r.operation])) ? ["create"] : [];
  const ops = open ?? (r.operation === "*" || (id === "google-drive" && r.decision !== "deny" && !isOptIn(r.operation)) ? undefined : [r.operation, ...writes]);
  // A digest needs its own check: a Deny on one folder or meeting for any kind of request blocks it.
  const inner = r.decision === "deny" && insideGranola(r);
  const wanted = inner ? (ops ?? OP_ORDER).filter((op) => op !== "digest") : ops;
  const affected: string[] = [];
  const digests = inner ? rules.digestsAfter(r) : null;
  const warning = [uncovered(rules, r, r.agent, names, { removed: true, ops: wanted }, affected), mayAllow(digests, "granola", r.agent, names)].filter(Boolean).join(" ");
  affected.push(...digests?.affected ?? []);
  if (id !== "google-drive") return r.decision !== "allow" ? { off: false, text: warning, affected: affected.sort() } : NO_EFFECT;
  const folder = FOLDER_URI.exec(r.resource)?.[1];
  const file = FILE_URI.exec(r.resource)?.[1];
  const place: DrivePlace = { levels: folder ? [[folder]] : [], ...(file ? { file } : {}) };
  // The rule for any agent also counts for each agent with rules of its own.
  const near = r.agent === "*" ? rules.nearAgents(r.resource) : { agents: [r.agent], more: false };
  const nameOf = (agent: string) => (agent === "*" ? "Any agent" : rules.nameOf(agent));
  const gains = (agent: string): boolean => {
    const before = rules.at(agent, place);
    const after = rules.at(agent, place, r);
    return DRIVE_OPS.some((op) => driveRank(after.get(op)) > driveRank(before.get(op)));
  };
  const accessOf = (agent: string): { closed: boolean; what: string; comma: string; detail: string } => {
    const after = rules.at(agent, place, r);
    const whole = driveSummary(after);
    // Without every kind of request, an "ask" is not full access.
    const summary = whole === "ask" && [...after.values()].some((d) => d !== "ask") ? "mixed" : whole;
    const list = (d: Decision) => DRIVE_OPS.filter((op) => after.get(op) === d);
    // An exact folder rule can let a change pass without a question. Then the text names the kinds of request.
    const named = summary === "mixed" || (summary === "allow" && list("allow").some((op) => !DRIVE_READS.includes(op)));
    // Any other Allow rule, such as a file rule, can still let a request pass. Then no text promises an approval.
    const asks = !rules.allows("google-drive", agent, { drop: r });
    const [full, part] = DRIVE_ACCESS[file ? "file" : folder ? "folder" : "all"];
    return {
      closed: summary === null || summary === "deny",
      what: summary === "allow" ? `${full} without a question` : summary === "ask" ? `${full}${asks ? ", only with your approval each time" : ""}` : part,
      comma: summary === "ask" && asks ? "," : "",
      detail: !named ? "" : `${list("allow").length ? ` Without a question: ${driveWords(list("allow"))}.` : ""}${asks && list("ask").length ? ` Only with your approval: ${driveWords(list("ask"))}.` : ""}`,
    };
  };
  const own = accessOf(r.agent);
  const text: string[] = [];
  const more = new Map(near.agents.filter(gains).map((agent) => [agent, accessOf(agent)]));
  for (const [agent, a] of more) {
    affected.push(`${agent} ${a.what}${a.detail}`);
    // An agent that gets the same as any agent needs no sentence of its own.
    const any = agent === "*" ? undefined : more.get("*");
    if (any?.what === a.what && any.detail === a.detail) continue;
    text.push(`This gives ${nameOf(agent)} more access: ${a.what}, from another rule.${a.detail}`);
  }
  if (!more.size && r.decision !== "deny") {
    if (!own.closed) text.push(`${nameOf(r.agent)} keeps ${own.what}${own.comma} from another rule.${own.detail}`);
    // The rule for any agent is gone. An agent with a rule of its own does not lose its access.
    else for (const agent of near.agents) if (agent !== "*" && !accessOf(agent).closed) text.push(`${nameOf(agent)} keeps its access from its own rule.`);
  }
  if (near.more) {
    text.push("Other agents with a rule for all of Google Drive can get more access too.");
    affected.push(rules.allDriveDigest());
  }
  // An Ask rule of a folder gives access too. Only a Deny, or a rule for one kind of request, can hide it.
  const asksToo = (r.decision === "deny" || r.operation !== "*") && !isOptIn(r.operation) && rules.asksInFolder(r.agent, r);
  if (asksToo) affected.push(rules.asksInFolderDigest(r.agent, r));
  if (warning) text.push(warning);
  else if (asksToo) text.push(`This can give ${r.agent === "*" ? "an agent" : rules.nameOf(r.agent)} more access to a Google Drive folder that has an Ask rule.`);
  return { off: own.closed, text: text.join(" "), affected: affected.sort() };
}
/** Full Drive status and the text for an empty folder list. */
const FULL_DRIVE: Record<Decision | "mixed" | "off", { tag: string; tone: string; noFolder: string }> = {
  allow: { tag: "On", tone: "deny", noFolder: "No folder has its own rule. Full Drive access is on, so an agent can use your Google Drive without a question." },
  mixed: { tag: "Partly on", tone: "ask", noFolder: "No folder has its own rule. Your rules open only some kinds of request, or treat them differently. See the rules for all of Google Drive below." },
  ask: { tag: "Ask me", tone: "ask", noFolder: "No folder has its own rule. An agent can use your Google Drive only when you approve the request." },
  deny: { tag: "Blocked", tone: "ok", noFolder: "No folder is allowed. Your rules block Google Drive." },
  off: { tag: "Off", tone: "ok", noFolder: "No folder is allowed. No agent can use your Google Drive." },
};

const folderNames = (names: ChatNames) => [...names].filter(([resource, v]) => FOLDER_URI.test(resource) && v.kind === "folder").map(([, v]) => v.name);

// A rule with one kind of request keeps its own sentence. Another deny rule can block what this rule opens.
function driveSentence(r: RuleRow, effect: ReturnType<typeof driveEffect>, nameOf: AgentNamer, names: ChatNames, words: Record<Decision, string>): string {
  return `${r.operation === "*" ? words[r.decision] : ruleSentence(r, names, nameOf)}${effect.except}.${effect.note}`;
}

function folderSentence(r: RuleRow, effect: ReturnType<typeof driveEffect>, nameOf: AgentNamer, names: ChatNames): string {
  const agent = r.agent === "*" ? "Any agent" : nameOf(r.agent);
  const what = targetPhrase(r.resource, names);
  return driveSentence(r, effect, nameOf, names, {
    allow: `${agent} can use ${what}, and the folders inside it`,
    ask: `${agent} can use ${what}, and the folders inside it, only when you approve the request`,
    deny: `${agent} can never use ${what}, or the folders inside it`,
  });
}

/**
 * the Google Drive access section. Without a rule an agent has no access to Drive.
 * "Allow a folder" makes an allow rule for the folder (any kind of request). It covers the folder and every subfolder.
 * "Full Drive access" makes an allow rule for all of Drive. It is off until the owner turns it on.
 * `readOnly`: this page has no form for the access, such as the hosted Integrations page. The section shows the access and names the Rules page.
 */
export function driveAccess(rules: RuleRow[], agents: string[], csrf: string, names: ChatNames = new Map(), state: DriveForm = { agent: "*", folder: "" }, drive?: RuleIndex, identities: readonly (string | AgentIdentity)[] = [], readOnly = false, source?: RuleSource, opened?: string): Raw {
  // After an error, the state has the value of the form as it came in.
  state = { ...state, agent: ruleAgent(state.agent) };
  drive ??= new RuleIndex(rules, names, [...identities, ...agents, state.agent]);
  const owner = rules.filter((r) => r.source === "owner");
  const folders = owner.filter((r) => FOLDER_URI.test(r.resource));
  const full = owner.filter((r) => r.resource === ALL_DRIVE);
  const level = fullDriveAccess(drive, agents) ?? "off";
  const access = FULL_DRIVE[level];
  // A file rule can still let a request pass without the approval.
  const excepted = !folders.length && level === "ask" && full.some((r) => driveEffect(drive, r).except);
  const noFolder = excepted ? access.noFolder.replace(/\.$/, ", except where a custom Allow rule applies.") : access.noFolder;
  const known = folderNames(names);
  const ruleItemOf = (r: RuleRow, text: string, now: Decision, action: Raw) => {
    const update = source !== "connections";
    return html`<tr${update ? html` data-name-key="${ruleVersion(r)}"` : ""}>
<th scope="row">${who(r.agent, drive.nameOf)}</th>
<td><span class="dot ${now}" aria-hidden="true"></span> ${update && FOLDER_URI.test(r.resource) ? html`<span data-folder-name>${text}</span>` : text}</td>
${readOnly ? "" : html`<td><div class="actions">${action}</div></td>`}</tr>`;
  };
  const accessTable = (label: string, rows: Raw[]) => html`<div class="scroll-x scroll" role="group" aria-label="${label}">
<table class="matrix drive-table"><thead><tr><th>Agent</th><th>Access</th>${readOnly ? "" : html`<th>Actions</th>`}</tr></thead>
<tbody>${rows}</tbody></table></div>`;
  const folderItem = (r: RuleRow) => {
    const effect = driveEffect(drive, r, r.resource);
    const after = afterRemoval(drive, r, names);
    return ruleItemOf(r, folderSentence(r, effect, drive.nameOf, names), effect.now, ruleActions(r, csrf, drive, names, after, source));
  };
  const fullItem = (r: RuleRow) => {
    const effect = driveEffect(drive, r);
    const agent = r.agent === "*" ? "any agent" : drive.nameOf(r.agent).toLowerCase();
    const after = afterRemoval(drive, r, names);
    const text = driveSentence(r, effect, drive.nameOf, names, {
      allow: `Full Drive access is on for ${agent}`,
      ask: `Full Drive access needs your approval each time for ${agent}`,
      deny: `All of Google Drive is blocked for ${agent}`,
    });
    return ruleItemOf(r, text, effect.now, ruleActions(r, csrf, drive, names, after, source, fullDriveSwitch(r)));
  };
  return html`<section class="panel drive-access" aria-labelledby="drive-title">
<div class="panel-head"><div class="info-title"><h2 id="drive-title">Google Drive access</h2>
${info("drive-info", "Google Drive access", html`<p>${folders.length || full.length ? "An agent can use only what your rules open." : readOnly ? "Agents have no access to your Google Drive without a rule." : "Agents have no access to your Google Drive until you allow a folder here."} An allowed folder includes every folder inside it.
A folder that you do not allow stays closed, and so do its subfolders, unless you allow a subfolder too. Changes to files still ask you, unless a custom rule allows that exact change in a folder.</p>
<p class="hint">A rule for one file never opens it. It only changes what Warden does with a file inside an allowed folder.</p>${readOnly ? CHANGE_ON_RULES : ""}`)}</div></div>
${readOnly ? "" : html`<form method="post" action="/drive/access/folder" class="builder">${csrfField(csrf)}${openedField(opened)}
${sourceField(source)}
<h3>Allow a folder</h3>
<div class="sentence">
${agentSelect(state.agent, agents, drive.nameOf)}
<label class="word grow"><span class="sr">Folder name or link</span><input name="folder" value="${state.folder}" placeholder="Folder name or link, such as Finance" list="drive-folders" autocomplete="off"></label>
<datalist id="drive-folders">${known.map((n) => html`<option value="${n}">`)}</datalist>
</div>
<div class="form-actions"><button class="ghost">Allow this folder</button></div>
</form>`}
${folders.length ? accessTable("Folder access", folders.map(folderItem)) : html`<p class="muted empty">${noFolder}</p>`}
<section id="drive-full">
<div class="panel-head"><div class="info-title"><h3>Full Drive access <span class="tag ${access.tone}">${access.tag}</span></h3>
${info("drive-full-info", "Full Drive access", html`<p>This is an option. It is off by default. When it is on, the agent can reach every file and folder in your Google Drive, including shared drives and files that others shared with you.
Folders that you block with a “never” rule stay blocked. Changes to files still ask you, unless a custom rule allows that exact change in a folder.</p>`)}</div></div>
${full.length ? accessTable("Full Drive access", full.map(fullItem)) : ""}
${readOnly ? "" : html`<form method="post" action="/drive/access/full" class="inline-form" data-confirm-style="danger" data-confirm-agents="${fullDriveQuestions(["*", ...agents, state.agent], drive.nameOf)}">${csrfField(csrf)}${openedField(opened)}
${sourceField(source)}${agentSelect(state.agent, agents, drive.nameOf)}
<button class="danger">Turn on full Drive access</button>
</form>`}
</section>
</section>`;
}

/** For the info panel of a page that shows the Drive access without a form. */
const CHANGE_ON_RULES = html`<p class="hint">To change this access, open <a href="/rules?connector=google-drive">Rules</a>.</p>`;

export interface DriveForm { agent: string; folder: string }

/** the connector of a rule target, for the Rules page filter. Labels and vault items belong to no connector. */
const CONNECTOR_OF_KIND: Array<[string, ConnectorId]> = [["email-", "gmail"], ["gcal-", "google-calendar"], ["gdrive-", "google-drive"], ["notion-", "notion"], ["granola-", "granola"], ["superlist-", "superlist"], ["whatsapp-", "whatsapp"], ["beeper-", "beeper"]];
const connectorOfKind = (kind: string): ConnectorId | null => CONNECTOR_OF_KIND.find(([prefix]) => kind.startsWith(prefix))?.[1] ?? null;
export const connectorOf = (resource: string): ConnectorId | null => connectorOfKind(kindOf(resource));
const readersOfKind = (kind: TargetKind): readonly ConnectorId[] => (kind === "label" ? LABEL_READERS : CONNECTOR_IDS.filter((id) => connectorOfKind(kind) === id));
/** The first target type in the rule form when the page shows one connector. */
const FIRST_KIND: Record<ConnectorId, string> = { gmail: "email-address", "google-calendar": "gcal-calendar", "google-drive": "gdrive-folder", notion: "notion-page", granola: "granola-folder", superlist: "superlist-list", whatsapp: "whatsapp-chat", beeper: "beeper-chat" };

// Keep the exact selector for the existing resolver. A generic query is not a grant to an entire service.
function ruleDefaults(query?: URLSearchParams, connector?: ConnectorId) {
  const fromRequest = query?.get("open") === "add";
  const resource = fromRequest ? query.get("resource") : null;
  const agent = fromRequest ? query.get("agent") : null;
  let kind = resource ? kindOf(resource) : connector ? FIRST_KIND[connector] : "email-address";
  let target = resource ?? "";
  if (kind === "email-account") target = target.split(":")[1]!;
  if (kind === "email-address" || kind === "email-domain") target = target.split("/").at(-1)!;
  if (kind.endsWith("-all")) target = "";
  if (resource && (EVENT_URI.test(resource) || (kind === "whatsapp-chat" && resource.includes("/msg/")))) target = "";
  if (resource && kind === "vault" && /^(warden|notion|email|superlist):/.test(resource)) {
    kind = resource.startsWith("notion:") ? "notion-page" : resource.startsWith("superlist:") ? "superlist-list" : resource.endsWith("/calendar") ? "gcal-calendar"
      : resource.endsWith("/drive") ? "gdrive-folder" : "email-address";
    target = "";
  }
  const operation = fromRequest ? query.get("operation") : null;
  return { kind, target, agent: agent || "*", decision: "allow",
    operation: OPERATIONS.find(([op]) => op === operation)?.[0] ?? "*", note: "" };
}

/* The default rules: one decision for each agent and integration. Each cell is one owner rule on all of the integration. */

const ALL_KIND: Record<ConnectorId, TargetKind> = { gmail: "email-all", "google-calendar": "gcal-all", "google-drive": "gdrive-all", notion: "notion-all", granola: "granola-all", superlist: "superlist-all", whatsapp: "whatsapp-all", beeper: "beeper-all" };
const DECISION_LABEL: Record<Decision, string> = { ask: "Ask me", allow: "Allow", deny: "Deny" };
/** The value of the option for an inherited default. It is no decision, so the server refuses it. */
const INHERITED = "inherited";

/** The integration of a default rule: an owner rule on all of one integration, for any kind of request. */
function defaultOf(rule: RuleRow): ConnectorId | null {
  if (rule.source !== "owner" || rule.operation !== "*") return null;
  const kind = kindOf(rule.resource);
  return CONNECTOR_IDS.find((id) => ALL_KIND[id] === kind) ?? null;
}

/**
 * The decision that applies when no custom rule does. The agent's own default wins over the default for any agent.
 * In Calendar, Drive, Notion, Superlist and Beeper a deny for any agent also wins over the agent's own rule (see each policy).
 */
function effectiveDefault(own: RuleRow | undefined, any: RuleRow | undefined, id: ConnectorId): Decision | null {
  if (any?.decision === "deny" && DENY_WINS.has(id)) return "deny";
  return own?.decision ?? any?.decision ?? (id === "google-drive" ? null : "ask");
}

/** One cell, and its warnings. app.js shows a warning in the question. The note without a script shows it outside the table, so each row has the same height. */
function defaultCell(id: ConnectorId, agent: string, defaults: Map<string, RuleRow>, csrf: string, index: RuleIndex, names?: ChatNames, opened?: string): { cell: Raw; warnings: Raw[] } {
  const own = defaults.get(`${id} ${agent}`);
  const any = agent === "*" ? undefined : defaults.get(`${id} *`);
  const now = effectiveDefault(own, any, id);
  const inherited = any && (!own || now !== own.decision);
  const name = agent === "*" ? "Any agent" : index.nameOf(agent);
  // Without a rule, Drive is closed except for the allowed folders. A saved Deny would close those folders too.
  // A rule for one kind of request on all of Drive opens or blocks more than folders, but it is not a default.
  const closed = now === null && !index.hasDriveOperationRule(agent) ? "Folders only" : "No default";
  // Without a rule, Warden asks about the integration itself, but only a saved Ask keeps the approval next to a narrower Allow rule.
  const unset = !own && !any;
  // An inherited decision is not a saved rule of this agent. It has an option of its own, so each decision is a new choice and shows Save.
  // Only that option names any agent, so a screen reader says it only while the option is the choice.
  const empty = unset ? html`<option value="" selected disabled>${closed}</option>` : inherited ? html`<option value="${INHERITED}" selected aria-label="Inherited (${DECISION_LABEL[now!]}), from any agent">Inherited (${DECISION_LABEL[now!]})</option>` : "";
  // A Deny default can hide a custom Allow rule. The cell and the question say what a new default can open.
  // Without a rule, Drive hides only the file rules: a file rule needs access from another rule.
  // In Granola, a Deny that stays in effect keeps its kinds of request closed.
  const ops = index.leftOpen(id, agent, own);
  const opens = now === "deny" || now === null ? mayAllow(index.allows(id, agent, { drop: own, ops, noun: now === null ? isFileRule : undefined }), id, agent, names) : "";
  // An Ask default can hide an Allow rule for any agent. An Allow default does not, so its question names the custom Allow rules too.
  const allowed = now === "ask" ? mayAllow(index.allows(id, agent, { drop: own, ops }), id, agent, names, true) : "";
  // A Deny default in place of an Ask default can remove the query approval of the narrower Allow rules.
  const denied = own ? mayAllow(index.freedByDeny(id, own), id, agent, names) : "";
  // An Allow default for Drive is full Drive access, so it asks the same question as the server.
  const drive = id === "google-drive";
  const allow = drive ? fullDriveQuestion(agent, index.nameOf) : `Let ${name.replace(/^Any/, "any")} use all of ${CONNECTOR_NAME[id]} without a question to you?`;
  const title = `${CONNECTOR_NAME[id]} for ${name}`;
  const warnings = ([["Ask me or Allow", opens], ["Allow", allowed], ["Deny", denied]] as const)
    .flatMap(([choice, warning]) => warning ? [html`<p><b>${title}.</b> If you choose ${choice}: ${warning}</p>`] : []);
  const cell = html`<td><form method="post" action="${own ? `/rules/${own.id}` : "/rules"}" class="default-cell"${drive ? html` data-full-drive="${fullDriveQuestions([agent], index.nameOf)}"` : ""} data-confirm-allow="${allow}${opens || allowed ? ` ${opens || allowed}` : ""}"${opens ? html` data-confirm-ask="Change this default to Ask me? ${opens}"` : ""}${denied ? html` data-confirm-deny="Change this default to Deny? ${denied}"` : ""}${own ? html` data-remove-row="saved-default-${own.id}"` : ""}>${csrfField(csrf)}${openedField(opened)}
${own ? versionField(own, index) : html`<input type="hidden" name="kind" value="${ALL_KIND[id]}">`}<input type="hidden" name="agent" value="${agent}"><input type="hidden" name="operation" value="*"><input type="hidden" name="note" value="${own?.note ?? ""}">
<select name="decision" class="decision ${now ?? "deny"}" aria-label="${title}" required>${empty}${own ? html`<option value="remove">No default</option>` : ""}${(["ask", "allow", "deny"] as const).map((d) => html`<option value="${d}"${selected(!unset && !inherited && d === now)}>${DECISION_LABEL[d]}</option>`)}</select><button class="cell-save">Save</button></form></td>`;
  return { cell, warnings };
}

function defaultRules(rules: RuleRow[], agents: string[], csrf: string, ids: readonly ConnectorId[], index: RuleIndex, connected: ReadonlySet<ConnectorId> | null, names?: ChatNames, unavailable: readonly ConnectorId[] = [], retry = "/rules", hosted = false, saved: Raw | "" = "", opened?: string): Raw {
  const columns = agents.length ? agents : ["*"];
  const defaults = new Map(rules.flatMap((r): Array<[string, RuleRow]> => { const id = defaultOf(r); return id ? [[`${id} ${r.agent}`, r]] : []; }));
  const rows = connected === null ? [] : ids.filter((id) => connected.has(id)).map((id) => ({ id, cells: columns.map((a) => defaultCell(id, a, defaults, csrf, index, names, opened)) }));
  const warnings = rows.flatMap((row) => row.cells.flatMap((c) => c.warnings));
  return html`<section class="panel" aria-labelledby="defaults-title"><div class="panel-head"><div class="info-title"><h2 id="defaults-title">Default rules</h2>
${info("defaults-info", "Default rules", html`<p>Choose the default access for each agent and integration. A change to your data still asks you, unless a custom rule allows that exact change. A new ${hosted ? "Gmail draft" : "draft in Gmail or Beeper"} needs no approval, unless a custom Ask rule with the action “Adding” covers it${hosted ? "" : " or the purpose does not fit"}. “Ask me” here does not ask before a new draft. A Deny rule still blocks it. “Inherited” means that the choice comes from the default for any agent. With “No default”, Warden asks you, but a custom rule can open a part without a question. Google Drive stays closed without a rule.</p>`)}</div></div>
${connected === null ? notice("Warden cannot check your integrations now.", [{ href: retry, label: "Retry" }]) : html`${warnings.length ? html`<noscript><div class="card"><h3>Before you save a default rule</h3>${warnings}</div></noscript>` : ""}<div class="scroll-x scroll" tabindex="0" role="group" aria-label="Default rules table"><table class="matrix"><thead><tr><th>Integration</th>${columns.map((a) => html`<th>${who(a, index.nameOf)}</th>`)}</tr></thead>
<tbody>${rows.map(({ id, cells }) => html`<tr><th scope="row">${serviceChip(id)}</th>${cells.map((c) => c.cell)}</tr>`)}
${ids.filter((id) => !connected.has(id)).map((id) => html`<tr><th scope="row">${serviceChip(id)}</th>
<td colspan="${columns.length}"><a class="button ghost connect-button" aria-label="Connect ${CONNECTOR_NAME[id]}" href="/connections#${id}">${glyph("plus")}Connect</a>${connectInfo(id, hosted)}</td></tr>`)}
${unavailable.map((id) => html`<tr class="unavailable" aria-disabled="true"><th scope="row">${serviceChip(id)}</th>
<td colspan="${columns.length}">${pill("", "Self-hosted macOS only")}</td></tr>`)}</tbody></table></div>`}${saved}</section>`;
}

/* The custom rules */

const ruleService = (resource: string): ServiceId => connectorOf(resource) ?? (kindOf(resource) === "label" ? "label" : "vault");
/** The words of the source for a saved rule that names a change of it. */
const sourceLabel = (operation: string, resource: string): string | undefined => {
  const id = connectorOf(resource);
  return id === "google-calendar" ? CALENDAR_LABEL[operation] : id === "google-drive" ? DRIVE_LABEL[operation] : id === "gmail" ? GMAIL_LABEL[operation] : id === "superlist" && operation === "create" ? "Adding tasks" : undefined;
};
const operationLabel = (operation: string, resource: string) => sourceLabel(operation, resource) ??
  operationName(operation, OPERATIONS.find(([op]) => op === operation)?.[1] ?? operation.replaceAll("_", " "), connectorOf(resource) === "beeper" ? "only" : "none");

const calendarAllow = (r: RuleRow, hosted: boolean) =>
  !hosted && r.decision === "allow" && r.operation === "update" && kindOf(r.resource) === "gcal-calendar";
/** No rule can allow a send in Beeper, so each Allow rule says it (BeeperPolicy.send). */
const sendsAsk = (r: RuleRow) => r.decision === "allow" && connectorOf(r.resource) === "beeper";
function ruleScope(r: RuleRow, names?: ChatNames, hosted = false) {
  const action = calendarAllow(r, hosted) ? "Changing events without guests"
    : r.operation === "read" && deniesGmailWrites(r, hosted) ? "Opening, reading, changing and sending"
    // An Allow rule for any request in Beeper opens only the reads (BeeperPolicy.match).
    : sendsAsk(r) && r.operation === "*" ? "Searching and reading" : operationLabel(r.operation, r.resource);
  return `${action} · ${ruleTarget(r, names, hosted)}`;
}

/** Only send names used by rules or folder suggestions. A late reply must match the rule and its removal effect. */
export function ruleLabels(rules: RuleRow[], names: ChatNames, known: readonly (string | AgentIdentity)[], vaultDefault: VaultDefaultOf, hosted = false) {
  if (!names.size) return { names: {}, folders: [] };
  const index = new RuleIndex(rules, names, known, vaultDefault);
  // The index selects named examples and caches removal effects, so the comparison needs its own index.
  const empty: ChatNames = new Map();
  const fallback = new RuleIndex(rules, empty, known, vaultDefault);
  index.hosted = fallback.hosted = hosted;
  const questionOf = (r: RuleRow, rules: RuleIndex, names: ChatNames) =>
    removalAsk(r, afterRemoval(rules, r, names), rules.nameOf, names, hosted).question;
  const folderOf = (r: RuleRow, rules: RuleIndex, names: ChatNames) =>
    FOLDER_URI.test(r.resource) ? folderSentence(r, driveEffect(rules, r, r.resource), rules.nameOf, names) : undefined;

  const labels = rules.flatMap((r) => {
    const target = ruleTarget(r, names, hosted);
    const targets = formTargets(r.resource, hosted, names);
    const question = questionOf(r, index, names);
    const folder = folderOf(r, index, names);
    if (!names.has(r.resource) && target === ruleTarget(r, empty, hosted)
      && question === questionOf(r, fallback, empty) && folder === folderOf(r, fallback, empty)) return [];
    const sentence = ruleSentence(r, names, index.nameOf, hosted);
    return [[ruleVersion(r), { scope: ruleScope(r, names, hosted), sentence, target, ...(targets ? { targets } : {}), folder, version: index.versionOf(r), question }] as const];
  });
  return { names: Object.fromEntries(labels), folders: folderNames(names) };
}

/** `after`: what the removal changes (afterRemoval). */
function ruleItem(r: RuleRow, csrf: string, now: number, index: RuleIndex, names: ChatNames | undefined, after: Removal, connector?: ConnectorId): Raw {
  return html`<tr class="rule-row" data-name-key="${ruleVersion(r)}"${defaultOf(r) ? html` id="saved-default-${r.id}"` : ""}>
<td>${who(r.agent, index.nameOf)}</td><td>${pill(r.decision, DECISION_LABEL[r.decision])}</td>
<td>${serviceChip(ruleService(r.resource))}</td>
<td><span class="rule-scope">${ruleScope(r, names, index.hosted)}</span><small>${calendarAllow(r, index.hosted) ? html`<span class="rule-limit">Events with guests always ask</span> · ` : ""}${sendsAsk(r) ? html`<span class="rule-limit">Sends always ask</span> · ` : ""}${r.note ? html`${r.note} · ` : ""}Added ${when(r.created_at, now)}</small></td>
<td>${ruleActions(r, csrf, index, names, after, connector)}</td></tr>`;
}

/** The target types by integration, for the form. app.js shows only the group of the chosen integration. */
const SERVICE_OF_KIND = (kind: string): ServiceId => CONNECTOR_OF_KIND.find(([prefix]) => kind.startsWith(prefix))?.[1] ?? (kind === "label" ? "label" : "vault");

/**
 * The warnings of the add form: by target type, then by agent, then by kind of request. `on`: the decisions that need the
 * warning. The first one with a text for the fields of the form applies. `also`: this one comes after it, not in its place.
 */
type AddWarnings = Record<string, Array<{ on: Decision[]; also?: true; agents: Record<string, Record<string, string>> }>>;

/** The warning about the Ask rules that a new rule for one kind of request replaces. The form does not know the exact target. */
function replacesAsk(found: Replaced | undefined, kind: TargetKind, agent: string, op: Op, services: string, nameOf: AgentNamer, names?: ChatNames): string {
  if (!found) return "";
  const targets = [...new Set(found.named.map((uri) => targetPhrase(uri, names)))];
  const rules = found.count === 1 ? "1 Ask rule" : `${found.count} Ask rules`;
  return `You have ${rules} for ${nameOf(agent)}${found.count > targets.length ? ", such as" : ":"} ${inWords(targets)}. ${WIDE_KINDS.has(kind) && kind !== "email-account" ? "This rule" : "On the same target, this rule"} replaces the Ask rule for ${OP_WORD[op]}. Then ${services} requests that need your approval now can pass without it.`;
}

/**
 * The narrower rules that a Deny on one target type can block in Gmail, Granola and WhatsApp. In Gmail and WhatsApp each type
 * also blocks the older permissions, so one address, one chat or a label is in this list too (EmailPolicy, MessagePolicy).
 */
const INSIDE: Partial<Record<TargetKind, readonly TargetKind[]>> = {
  "email-all": ["email-address", "email-domain", "email-account"], "email-account": ["email-address", "email-domain"], "email-domain": ["email-address"], "email-address": [], label: [],
  "granola-all": ["granola-folder", "granola-meeting"], "granola-folder": ["granola-meeting"], "whatsapp-all": ["whatsapp-chat"], "whatsapp-chat": [],
};

/**
 * The Allow rules that a new rule can let take effect. A Drive rule that is not a Deny gives access, and then a file rule can
 * apply. A file rule of one agent for one kind of request hides the rule for any agent on that file for the other kinds, and
 * then the rule of the folder decides them. A new Allow default gets the same warning as in the table of the default rules.
 * In Gmail, Granola and WhatsApp a new rule can hide a Deny, and then the narrower Allow rules can apply.
 * A new Allow rule for reading in Granola, on a meeting, a folder or all of it, also lets the private notes leave, when
 * another rule allows them.
 */
function addWarnings(index: RuleIndex, agents: string[], ids: readonly ConnectorId[], names?: ChatNames): AddWarnings {
  const found: AddWarnings = {};
  const each = (textsOf: (agent: string) => Array<[string, string]>) => Object.fromEntries(agents.flatMap((agent) => {
    const texts = textsOf(agent).filter(([, text]) => text);
    return texts.length ? [[agent, Object.fromEntries(texts)]] : [];
  }));
  if (ids.includes("google-drive") && index.sharedFileRule) {
    const warnings = each((agent) => (agent === "*" ? [] : DRIVE_OPS.map((op) => [op, mayAllow(index.allows("google-drive", agent, { noun: (noun) => !isFileRule(noun), ops: DRIVE_OPS.filter((other) => other !== op) }), "google-drive", agent, names)])));
    if (Object.keys(warnings).length) found["gdrive-file"] = [{ on: ["ask", "allow"], agents: warnings }];
  }
  for (const id of ids) {
    // A Deny on all of Granola wins over the new rule and over each meeting rule, unless the new rule takes its place.
    const opsOf = (agent: string) => index.leftOpen(id, agent, index["find"](agent, ALL_GRANOLA, "owner"));
    const warnings = id === "google-drive"
      ? each((agent) => ([["*"], ["search", "search"], ["read", "read"], ["create", "copy"], ["update", "restore"]] as const).map(([op, opens]) => [op, mayAllow(index.allows(id, agent, { noun: isFileRule, ops: opens && [opens] }), id, agent, names)]))
      : each((agent) => [["*", mayAllow(index.allows(id, agent, { ops: opsOf(agent) }), id, agent, names, true)]]);
    if (!Object.keys(warnings).length) continue;
    if (id === "google-drive") found["gdrive-folder"] = found["gdrive-all"] = [{ on: ["ask", "allow"], agents: warnings }];
    else found[ALL_KIND[id]] = [{ on: ["allow"], agents: warnings }];
  }
  for (const [kind, inside] of Object.entries(INSIDE) as Array<[TargetKind, readonly TargetKind[]]>) {
    const readers = readersOfKind(kind).filter((id) => ids.includes(id));
    const nouns = new Set(inside.map((k) => RULE_NOUN[k]));
    // In Granola, an Allow for reading also opens the private notes of the meetings that it lets pass itself.
    const decisions: Decision[][] = readers.includes("granola") ? [["ask"], ["allow"]] : [["ask", "allow"]];
    for (const on of decisions) {
      const warnings = each((agent) => (["*", ...OP_ORDER.filter((op) => !isChange(op))] as const).map((op) => {
        const texts = readers.flatMap((id) => {
          const ops = index.uncovers(id, kind, agent, op);
          const allows = ops.length ? index.allows(id, agent, { ops, noun: (name, source) => nouns.has(name) || (source === "grant" && id !== "granola") }) : null;
          const uncovered = allows?.ops.includes("read") ?? false;
          const reads = !on.includes("ask") && (op === "*" || op === "read");
          // A Deny for reading on all of Granola wins over the new rule, unless the new rule takes its place. Then no notes can leave.
          const replaced = kind === "granola-all" ? index["find"](agent, ALL_GRANOLA, "owner", op) : undefined;
          const closed = id === "granola" && [agent, "*"].some((who) => { const denied = index["denied"](who, ALL_GRANOLA, replaced); return denied.has("*") || denied.has("read"); });
          const notes = id === "granola" && !closed && (uncovered || reads) ? index.notes(agent, ALL_GRANOLA) : null;
          return [mayAllow(allows, id, agent, names), mayAllow(notes, id, agent, names, !uncovered && index.readsGranola(agent))];
        });
        return [op, texts.filter(Boolean).join(" ")];
      }));
      if (Object.keys(warnings).length) (found[kind] ??= []).push({ on, agents: warnings });
    }
  }
  if (ids.includes("granola")) {
    const warnings = each((agent) => {
      // The form does not know the meeting, so only the rules on all of Granola can close the notes here.
      const text = mayAllow(index.notes(agent, ALL_GRANOLA), "granola", agent, names, index.readsGranola(agent));
      return [["*", text], ["read", text]];
    });
    if (Object.keys(warnings).length) (found["granola-meeting"] ??= []).push({ on: ["allow"], agents: warnings });
  }
  for (const kind of ["email-address", "email-domain", "email-account", "email-all", "whatsapp-chat", "whatsapp-all", "label"] as const) {
    const services = readersOfKind(kind).filter((id) => ids.includes(id));
    if (!services.length) continue;
    for (const decision of ["allow", "deny"] as const) {
      const warnings = each((agent) => ANY_KIND[services[0]!].map((op) => {
        // Only an integration with an Allow rule that is wide enough can lose the approval.
        const found = services.flatMap((id) => { const asks = index.replacedAsks(id, kind, agent, op, decision); return asks ? [{ id, asks }] : []; });
        return [op, replacesAsk(found[0]?.asks, kind, agent, op, inWords(found.map(({ id }) => CONNECTOR_NAME[id])), index.nameOf, names)];
      }));
      if (Object.keys(warnings).length) (found[kind] ??= []).push({ on: [decision], also: true, agents: warnings });
    }
  }
  return found;
}

function addRuleForm(f: RuleFormValues & { kind: string; target: string }, agents: string[], csrf: string, ids: readonly ConnectorId[], index: RuleIndex, names?: ChatNames, connector?: ConnectorId, exactChats = false, hosted = false, opened?: string): Raw {
  const warnings = addWarnings(index, [...new Set(["*", ...agents, f.agent || "*"])], ids, names);
  const entries = Object.values(warnings).flat();
  const hint = [entries.some((w) => !w.also) ? "A new Ask or Allow rule can let your other Allow rules take effect without your approval." : "",
    entries.some((w) => w.also) ? "A new Allow or Deny rule for one kind of request can replace an Ask rule on the same target, and then other requests can pass without your approval." : ""].filter(Boolean).join(" ");
  const service = SERVICE_OF_KIND(f.kind);
  const services: ServiceId[] = [...ids, "vault", "label"];
  // The hosted service never asks the Mac for a chat name, so its form asks for the exact chat ID.
  const forms = exactChats ? { ...TARGET_FORM, "whatsapp-chat": { ...TARGET_FORM["whatsapp-chat"], ask: "Chat ID", placeholder: "15551234567@s.whatsapp.net" } } : TARGET_FORM;
  // An exact Beeper target shows in words. app.js gives the empty field back when the owner chooses another type.
  const chosen = isBeeperResource(f.target) && kindOf(f.target) === f.kind;
  const kinds = Object.entries(forms).filter(([k]) => services.includes(SERVICE_OF_KIND(k)));
  return html`<form method="post" action="/rules" class="builder" data-full-drive="${fullDriveQuestions(["*", ...agents, f.agent], index.nameOf)}"${Object.keys(warnings).length ? html` data-add-warnings="${JSON.stringify(warnings)}"` : ""}>${csrfField(csrf)}${openedField(opened)}${sourceField(connector)}
<div class="rule-preview" aria-live="polite">
<span class="who" id="agent-preview"></span><span class="flow-arrow">${glyph("arrow")}</span>
<span class="who" id="service-preview"></span><span class="pill allow" id="decision-preview"></span></div>
<template id="agent-icons" data-clients="${JSON.stringify(Object.fromEntries([...agents, f.agent].filter((a) => a && a !== "*").map((a) => [a, index.nameOf.client?.(a) ?? "custom"])))}">${["claude", "claude-desktop", "codex", "chatgpt", "cursor", "grok", "muse", "vscode", "custom", "*"].map((id) => agentIcon(id))}</template>
<div class="form-grid">
<label>Agent <select name="agent"><option value="*"${selected(f.agent === "*" || f.agent === "")}>any agent</option>${[...new Set([...agents, ...(f.agent && f.agent !== "*" ? [f.agent] : [])])].map((a) => html`<option value="${a}"${selected(f.agent === a)}>${index.nameOf(a)}</option>`)}</select></label>
<label class="needs-script">Integration <select id="integration">${services.map((id) => html`<option value="${id}"${selected(id === service)}>${SERVICE_NAME[id]}</option>`)}</select></label>
<label>Decision <select name="decision">${(["allow", "deny", "ask"] as const).map((d) => html`<option value="${d}" data-label="${DECISION_LABEL[d]}"${selected(f.decision === d)}>${DECISION_PHRASE[d]}</option>`)}</select></label>
<label id="op-field">Action <select name="operation">${operationOptions(f.operation, hosted, undefined, hosted && ids.includes("superlist"), ids.includes("beeper") ? "also" : "none")}</select></label>
<label>Applies to <select name="kind" id="kind">${services.map((id) => html`<optgroup label="${SERVICE_NAME[id]}" data-service="${id}">${kinds.filter(([k]) => SERVICE_OF_KIND(k) === id).map(([k, v]) => {
    const phrases = newGmailPhrases(k, hosted);
    return html`<option value="${k}" data-ask="${GMAIL_TARGET_ASK[k as TargetKind] ?? v.ask}" data-placeholder="${v.placeholder}"${phrases ? html` data-phrases="${JSON.stringify(phrases)}"` : ""}${selected(f.kind === k)}>${phrases?.[`${f.decision}|${f.operation}`] ?? v.phrase}</option>`;
  })}</optgroup>`)}</select></label>
<label id="target-field">Scope <input${chosen ? raw(' type="hidden" data-chosen') : ""} name="target" value="${f.target}" placeholder="${forms[f.kind as keyof typeof TARGET_FORM]?.placeholder ?? ""}" autocomplete="off">${chosen ? html`<output>${targetPhrase(f.target, names)}</output>` : ""}</label>
</div>
<label><span>Note <span class="optional">(optional)</span></span><input name="note" value="${f.note}" maxlength="200" placeholder="A reminder for yourself, such as Bank"></label>
${hint ? html`<p class="hint" id="add-warning" role="status">${hint}</p>` : ""}
<div class="actions"><button type="button" class="ghost" data-dismiss>Cancel</button><button class="gold">Save rule</button></div>
</form>`;
}

export function rulesPage(rules: RuleRow[], agents: string[], csrf: string, now: number,
  form?: { kind: string; target: string; agent: string; decision: string; operation: string; note: string }, names?: ChatNames, drive: DriveForm = { agent: "*", folder: "" },
  connector?: ConnectorId, query?: URLSearchParams, hosted = false, vaultDefault?: VaultDefaultOf, known: readonly (string | AgentIdentity)[] = [],
  connected: ReadonlySet<ConnectorId> | null = new Set(CONNECTOR_IDS), whatsappAvailable = true, whatsappBridge = false, opened: RulesOpened = {}, superlist = !hosted, beeper = !hosted): Raw {
  // `connected` is null when the lookup failed: the page then claims no state of an integration.
  // /rules?connector=<id> shows only the rules of one connector. The Connections page links here.
  const shown = connector ? rules.filter((r) => connectorOf(r.resource) === connector) : rules;
  const owner = shown.filter((r) => r.source === "owner" && !defaultOf(r));
  const defaults = shown.filter(defaultOf);
  const grants = shown.filter((r) => r.source === "grant");
  // The address and a refused form can have an agent with spaces. The form shows, asks about and sends the agent that the server saves.
  const given = form ?? ruleDefaults(query, connector);
  const f = { ...given, agent: ruleAgent(given.agent) };
  // The hosted service has WhatsApp only through the bridge. Without it, the table shows WhatsApp last, with no action.
  const offersWhatsApp = hosted ? whatsappBridge : whatsappAvailable;
  // Hosted Warden has no Beeper, so the page does not name it there.
  const offered = connectorIds(superlist).filter((id) => id !== "beeper" || beeper);
  const ids = offered.filter((id) => id !== "whatsapp" || offersWhatsApp);
  const only = (list: readonly ConnectorId[]) => (connector ? list.filter((id) => id === connector) : list);
  // The effect of a removal depends on every rule, not only on the rules that show.
  const index = new RuleIndex(rules, names, [...known, ...agents, f.agent, ruleAgent(drive.agent)], vaultDefault);
  index.hosted = hosted;
  const list = (rows: RuleRow[]) => table(rows === grants ? "Older permissions" : rows === defaults ? "Saved defaults" : "Custom rules", "custom",
    ["Agent", "Decision", "Integration", "Scope", html`<span class="sr">Actions</span>`],
    rows.map(r => ruleItem(r, csrf, now, index, names, afterRemoval(index, r, names), connector)));
  const saved = defaults.length ? html`<details class="saved-defaults"><summary>Saved defaults (${defaults.length})</summary>${list(defaults)}</details>` : "";
  return html`<div class="heading between"><h1>Rules</h1>${addButton("rule")}</div>
${connector ? html`<p class="filter-note" role="status">${status("ask", "")}Only the rules for <strong>${CONNECTOR_NAME[connector]}</strong>. <a href="/rules">Show all rules</a></p>` : ""}
${defaultRules(rules, agents, csrf, only(ids), index, connected, names, only(offered.filter((id) => !ids.includes(id))), connector ? `/rules?connector=${connector}` : "/rules", hosted, saved, opened.page)}
<section class="panel" aria-labelledby="custom-title"><div class="panel-head"><div class="info-title"><h2 id="custom-title">Custom rules</h2>
${info("custom-info", "Custom rules", html`<p>These rules apply to a specific action or scope. A Deny rule can still block access.</p>
${owner.some(r => calendarAllow(r, hosted)) ? html`<p>A Calendar Allow rule covers changes to events without guests on one calendar. Warden always asks before an agent changes an event with guests or adds guests. It also asks before an agent deletes an event or answers an invitation.</p>` : ""}${hosted && superlist ? html`<p>In Superlist, opening and reading includes the notes of a task.</p>` : ""}${beeper && (!connector || connector === "beeper") ? html`<p>In Beeper, Warden always asks before an agent sends a message. No rule can allow a send. A new draft needs no approval, unless an Ask rule for drafts covers it or the purpose does not fit. A Deny rule blocks it.</p>` : ""}`)}</div></div>
${owner.length ? list(owner) : html`<p class="empty">No custom rules${connector ? ` for ${CONNECTOR_NAME[connector]}` : ""} yet.</p>`}</section>
${grants.length ? html`<section class="panel" aria-labelledby="grants-title"><div class="panel-head"><div><h2 id="grants-title">Older permissions</h2>
<p>Earlier versions of Warden saved these when you chose “Always allow”. You can remove them.</p></div></div>${list(grants)}</section>` : ""}
<dialog id="add-rule" aria-labelledby="modal-title"${form ? raw(" data-retry") : ""}>
${dialogHeading("rule")}
${query?.get("open") === "add" && query.has("resource") ? html`<p class="rule-hint">Check the agent, target and operation. This rule also applies to future requests.</p>` : ""}
${addRuleForm(f, agents, csrf, ids, index, names, connector, hosted && whatsappBridge, hosted, opened.add)}</dialog>
${!connector || connector === "google-drive" ? driveAccess(rules, agents, csrf, names, drive, index, [], false, connector, opened.drive) : ""}`;
}

export function editRulePage(rule: RuleRow, agents: string[], csrf: string, input?: RuleFormValues, names?: ChatNames, rules: RuleRow[] = [], vaultDefault?: VaultDefaultOf, known: readonly (string | AgentIdentity)[] = [], source?: RuleSource, hosted = false, opened?: string): Raw {
  const given = input ?? { agent: rule.agent, decision: rule.decision, operation: rule.operation, note: rule.note ?? "" };
  // A refused form can have an agent with spaces, as in rulesPage.
  const v = { ...given, agent: ruleAgent(given.agent) };
  const withOperation = takesOperation(rule.resource);
  // The form names the things inside the target only for the choices that cover them.
  const targets = formTargets(rule.resource, hosted, names);
  // The rule can hide Allow rules of its agent. The form can also give it another agent or kind of request, so the page has
  // the warning for each agent, and app.js asks with the ones of the old and the new agent.
  const index = new RuleIndex(rules, names, [...known, ...agents, rule.agent, v.agent], vaultDefault);
  index.hosted = hosted;
  const warnings: Record<string, string> = {};
  for (const agent of new Set(["*", rule.agent, v.agent || "*", ...agents])) {
    const warning = uncovered(index, rule, agent, names);
    if (warning) warnings[agent] = warning;
  }
  const own = warnings[rule.agent];
  const others = Object.keys(warnings).some((agent) => agent !== rule.agent);
  // A Deny closes its own target, but the query approval of an Ask rule goes away.
  const denied = readersOf(rule).map((id) => mayAllow(index.freedByDeny(id, rule), id, rule.agent, names)).filter(Boolean).join(" ");
  // For another agent, a Deny for one kind of request can replace the Ask rule of that agent on the same target.
  const replaced: Record<string, Record<string, string>> = {};
  for (const agent of new Set(["*", v.agent || "*", ...agents])) {
    const ask = agent === rule.agent ? undefined : index.askOn(agent, rule.resource);
    if (!ask) continue;
    const texts = OP_ORDER.map((op) => [op, readersOf(ask).map((id) => mayAllow(index.freedByDeny(id, ask, op), id, agent, names)).filter(Boolean).join(" ")] as const).filter(([, text]) => text);
    if (texts.length) replaced[agent] = Object.fromEntries(texts);
  }
  const facts = JSON.stringify({ agent: rule.agent, operation: rule.operation, decision: rule.decision, warnings, denied, replaced, ...(isVault(rule) ? { agentOnly: true, defaultOnly: index.vaultDefault(rule) !== undefined } : {}) });
  return html`${detailHeading("Change a rule", ruleReturn(source), source === "connections" ? "Back to Integrations" : "Back to rules")}
<p class="lead" data-name-key="${ruleVersion(rule)}">Now: ${ruleSentence(rule, names, index.nameOf, hosted)}.</p>
<form method="post" action="/rules/${rule.id}" class="card builder"${own || others ? html` data-rule="${facts}"` : ""}${rule.resource === ALL_DRIVE ? html` data-full-drive="${fullDriveQuestions(["*", ...agents, v.agent], index.nameOf)}"` : ""}>${csrfField(csrf)}${openedField(opened)}${sourceField(source)}
<div class="sentence">
${decisionSelect(v.decision)}
${agentSelect(v.agent, agents, index.nameOf)}
${verbGlue(v.decision, v.operation, !withOperation, verbSourceOf(rule.resource, hosted), hosted)}
<span class="phrase"${targets ? html` data-targets="${JSON.stringify(targets)}"` : ""}>${targets?.[`${v.decision}|${v.operation}`] ?? ruleTarget({ ...rule, decision: v.decision as typeof rule.decision, operation: v.operation }, names, hosted)}</span>
</div>
${extraFields(v, withOperation, hosted, rule.resource)}
${own ? html`<p class="hint">If you change ${isVault(rule) ? "the agent" : "the decision, the agent or the kind of request"}: ${own}</p>` : ""}${others ? html`<p class="hint">If you choose another agent, the Allow rules of that agent can take effect without your approval.</p>` : ""}
<p class="hint">To cover something else, add a new rule and delete this one.</p>
<div class="form-actions"><button class="secondary">Save</button> <a class="button ghost" href="${ruleReturn(source)}">Cancel</a></div>
</form>`;
}
