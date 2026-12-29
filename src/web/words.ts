import { clientOf, type AgentClient, type AgentIdentity } from "../agent-clients.js";
import { ACCOUNT_SCOPE, EMAIL_MESSAGE_URI, EMAIL_THREAD_URI } from "../messages/email/uri.js";
import { ALL_CALENDARS, CALENDAR_URI, EVENT_URI, isCalendarResource } from "../calendar/uri.js";
import { BEEPER_REQUEST_ITEM, isBeeperResource } from "../beeper/uri.js";
import { ALL_DRIVE, FILE_URI, FOLDER_URI, isDriveResource } from "../drive/uri.js";
import { CALENDAR_REQUEST_ITEM, DRIVE_REQUEST_ITEM, GMAIL_REQUEST_ITEM, MESSAGE_QUERY_ITEM, MESSAGE_URI, type ChatKind } from "../messages/types.js";
import { html, type Raw } from "./html-core.js";
import { kindOf, takesOperation, type TargetKind } from "./targets.js";
import { PEOPLE_ITEM, SEARCH_ITEM, WORKSPACE_ITEM, WRITE_OPS, type NotionOp } from "../notion/types.js";
import { quoted } from "../notion/summary.js";
import { LISTS_ITEM, SEARCH_ITEM as SUPERLIST_SEARCH } from "../superlist/types.js";
import { oneLine } from "../text.js";

/** plain words for the owner. Raw IDs, URIs and ISO times stay out of the visible text. */

/** An ID that a host made, such as "ag_515fb3d9-8c3e-430c-b558-29742e4ed144". It is no name. */
const GENERATED_ID = /^ag_[0-9a-f-]{8,}$/;

/** "claude-code" becomes "Claude Code". The owner is "You". An ID that a host made is no name. */
export function agentName(id: string): string {
  if (id === "owner") return "You";
  if (id === "*") return "any agent";
  if (GENERATED_ID.test(id)) return "Unnamed agent";
  return id.split(/[-_]+/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ") || id;
}

/** The first letter as a capital. The other text stays. */
export const sentenceCase = (text: string): string => text.replace(/^\p{Ll}/u, (c) => c.toUpperCase());

/** The name of an agent ID. `client`: the MCP client of the agent, for its icon. */
export interface AgentNamer {
  (id: string): string;
  readonly client?: (id: string) => AgentClient | undefined;
}
/** The form in which two names are compared: the owner must be able to tell them apart. */
const nameKey = (name: string): string => name.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
/** The pages use these names for somebody else, so no agent gets one of them. */
const RESERVED_NAMES: readonly string[] = Object.freeze(["any agent", "you"]);

/**
 * The names for a list of agents: the label, else the name from the ID. No two agents have one name. "work-bot" and
 * "work_bot" are both "Work Bot", so each one gets its agent ID too: "Work Bot (work-bot)". An ID that a host made gives its
 * first eight characters: "Codex (e28a7f93)", and all of it when that is not enough. The order of the list changes no name.
 */
export function agentNames(agents: Iterable<string | AgentIdentity>): AgentNamer {
  const known = new Map<string, AgentIdentity>();
  for (const agent of agents) {
    const next = typeof agent === "string" ? { id: agent } : agent;
    const old = known.get(next.id);
    if (!old || (!old.label?.trim() && next.label?.trim())) known.set(next.id, next);
  }
  /** The forms of a name, from the short one to the one with the full ID. */
  const forms = (id: string): readonly string[] => {
    const plain = known.get(id)?.label?.trim() || agentName(id);
    return [plain, `${plain} (${GENERATED_ID.test(id) ? id.slice(3, 11) : id})`, `${plain} (${id})`];
  };
  const named = [...known.keys()].filter((id) => id !== "*" && id !== "owner").map((id) => ({ id, forms: forms(id), at: 0 }));
  // Each agent of a group with one name gets its next form, until no group is left. The forms end, so this ends.
  for (let changed = true; changed;) {
    changed = false;
    const groups = new Map<string, typeof named>();
    for (const agent of named) {
      const key = nameKey(agent.forms[agent.at]!);
      const group = groups.get(key);
      if (group) group.push(agent);
      else groups.set(key, [agent]);
    }
    for (const [key, group] of groups) {
      if (group.length < 2 && !RESERVED_NAMES.includes(key)) continue;
      for (const agent of group) {
        if (agent.at === agent.forms.length - 1) continue;
        agent.at += 1;
        changed = true;
      }
    }
  }
  const names = new Map(named.map((agent) => [agent.id, agent.forms[agent.at]!]));
  const used = new Set([...RESERVED_NAMES, ...[...names.values()].map(nameKey)]);
  const nameOf = (id: string) => {
    if (id === "*" || id === "owner") return agentName(id);
    // An agent that is not in the list never gets the name of one that is.
    return names.get(id) ?? forms(id).find((name) => !used.has(nameKey(name))) ?? id;
  };
  return Object.assign(nameOf, { client: (id: string) => clientOf(known.get(id) ?? { id }) });
}

const DAY = 86_400_000;
/** true when `zone` is an IANA time zone that this Node.js knows. */
function knownTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * the time zone that the server shows: WARDEN_TIME_ZONE when it names a known IANA time zone, else the system
 * time zone, else UTC. app.js replaces it with the browser's time zone.
 */
export function homeTimeZone(env: Record<string, string | undefined> = process.env): string {
  const configured = env.WARDEN_TIME_ZONE?.trim();
  if (configured && knownTimeZone(configured)) return configured;
  const system = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return system && knownTimeZone(system) ? system : "UTC";
}

// Shared by every context in one isolate (hosted plan v3, section 6.1). It holds no tenant value: the zone comes from
// the process environment, and an Intl.DateTimeFormat cannot be changed after it is made.
// module-state-ok: a formatter cache keyed by the process time zone, the same for every tenant.
let full: { setting: string; format: Intl.DateTimeFormat } | undefined;
/**
 * the full date and time formatter for the current home time zone. The check of a zone is slow, and a page shows one time
 * for each row, so the check runs again only when a setting that decides the zone changes.
 */
function fullFormat(): Intl.DateTimeFormat {
  const setting = JSON.stringify([process.env.WARDEN_TIME_ZONE, process.env.TZ]);
  if (full?.setting !== setting) {
    full = { setting, format: new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", hour12: true, hour: "numeric", minute: "2-digit", timeZone: homeTimeZone() }) };
  }
  return full.format;
}
// Keep the day before the month and capitalize the English day period.
export const fullText = (t: number) => fullFormat().format(t).replace(/(am|pm)$/, (period) => period.toUpperCase());

// module-state-ok: an Intl.DateTimeFormat has no state that a call can change. It is the same for every tenant.
const SHORT = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
// module-state-ok: an Intl.DateTimeFormat has no state that a call can change. It is the same for every tenant.
const SHORT_YEAR = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" });

/** "just now", "5 min ago", "2h ago", "yesterday", "3 days ago", then a short date. */
export function relativeTime(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "some time ago";
  const diff = now - t;
  if (diff < 0) return "just now";
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} min ago`;
  if (diff < DAY) return `${Math.floor(diff / 3_600_000)}h ago`;
  const midnight = (d: number) => new Date(d).setHours(0, 0, 0, 0);
  const calendar = Math.round((midnight(now) - midnight(t)) / DAY);
  if (calendar === 1) return "yesterday";
  if (calendar < 7) return `${calendar} days ago`;
  const date = new Date(t);
  return (date.getFullYear() === new Date(now).getFullYear() ? SHORT : SHORT_YEAR).format(date);
}

/** Use the same day boundary for all console totals, including days with a clock change. */
export function todayAt(now: number) {
  const format = new Intl.DateTimeFormat("en-CA", { timeZone: homeTimeZone() });
  const today = format.format(now);
  return (iso: string) => Number.isFinite(Date.parse(iso)) && format.format(Date.parse(iso)) === today;
}

export function clockTime(iso: string, now: number): Raw | string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "unknown";
  const full = fullText(t);
  const parts = fullFormat().formatToParts(t);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)?.value;
  const clock = `${part("hour")}:${part("minute")} ${part("dayPeriod")?.toUpperCase()}`;
  const prefix = fullText(now).split(", ").slice(0, 2).join() === full.split(", ").slice(0, 2).join() ? "" : `${part("day")} ${part("month")} `;
  return html`<time datetime="${iso}" data-clock title="${full}">${prefix}${clock}</time>`;
}

/** The full time as plain text, for the detail page where a tooltip is not enough on a phone. app.js shows it in the browser's time zone. */
export function fullTime(iso: string): Raw | string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? "unknown" : html`<time datetime="${iso}" data-full>${fullText(t)}</time>`;
}

/** A limit of a search, with seconds and the UTC offset. The owner approves this exact time. app.js shows it in the browser's time zone. */
export function exactTime(iso: string): Raw | string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "unknown";
  const clock = new Date(t).toLocaleTimeString("en-US", { hour12: true, hour: "numeric", minute: "2-digit", second: "2-digit",
    ...(t % 1000 ? { fractionalSecondDigits: 3 as const } : {}), timeZoneName: "longOffset", timeZone: homeTimeZone() }).replace("GMT", "UTC").replace(/\s/g, " ");
  return html`<time datetime="${iso}" data-exact>${fullText(t).replace(/[^,]*$/, ` ${clock}`)}</time>`;
}

/** A time element: relative text, with the full time in the tooltip. app.js sets the tooltip in the browser's time zone. */
export function when(iso: string | null | undefined, now: number): Raw | string {
  if (!iso) return "never";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "unknown";
  return html`<time datetime="${iso}" title="${fullText(t)}">${relativeTime(iso, now)}</time>`;
}

/** the words before the agent in a rule sentence. */
export const DECISION_PHRASE = { allow: "Always allow", deny: "Never let", ask: "Always ask before" } as const;
type Decision = keyof typeof DECISION_PHRASE;

/** The verb for each operation: [base form, third person]. '*' covers every kind of request. */
const OPERATION_VERB: Record<string, [string, string]> = {
  "*": ["read", "reads"],
  read: ["open and read", "opens and reads"],
  search: ["search", "searches"],
  digest: ["get a digest of", "gets a digest of"],
  transcript: ["read the transcripts of", "reads the transcripts of"],
  private_notes: ["read your private notes in", "reads your private notes in"],
  // the Notion writes.
  create: ["add pages to", "adds pages to"],
  update: ["change", "changes"],
  move: ["move", "moves"],
  comment: ["comment on", "comments on"],
  delete: ["delete", "deletes"],
  // Only Google Drive in self-hosted Warden.
  copy: ["copy files into", "copies files into"],
  restore: ["restore files from the trash in", "restores files from the trash in"],
};
const VAULT_VERB: [string, string] = ["get", "gets"];
/** Source verbs that differ from the Notion words. on a calendar, "create" adds events. on Drive, the writes act on files. */
const SOURCE_VERB: Record<VerbSource, Record<string, [string, string]>> = {
  gcal: { create: ["add events to", "adds events to"], update: ["change events in", "changes events in"], delete: ["delete events from", "deletes events from"] },
  beeper: { create: ["write drafts in", "writes drafts in"] },
  gdrive: {
    create: ["add to", "adds to"],
    update: ["change files in", "changes files in"],
    move: ["move files into or out of", "moves files into or out of"],
    delete: ["trash files in", "trashes files in"],
  },
  superlist: { create: ["add tasks to", "adds tasks to"] },
  gmail: {
    create: ["save new drafts in", "saves new drafts in"],
    update: ["change drafts in", "changes drafts in"],
    move: ["change labels in", "changes labels in"],
    delete: ["delete drafts or trash messages in", "deletes drafts or trashes messages in"],
  },
  label: {},
};
/** "label": a rule on a label of self-hosted Warden. Its Deny also stops each change and each send in Gmail (GmailWritePolicy). */
export type VerbSource = "gcal" | "gdrive" | "gmail" | "label" | "superlist" | "beeper";
const GMAIL_SOURCES: ReadonlySet<VerbSource | null> = new Set<VerbSource | null>(["gmail", "label"]);
/** A Gmail Deny for all actions also stops each change and each send. An Allow for all actions is about reads only. */
const GMAIL_DENY_ALL = "read, change or send";
/** A Gmail Deny for reads stops the same changes and sends (GmailWritePolicy). Its words differ, because searches stay open. */
const GMAIL_DENY_READ = "open, read, change or send";
/** An Ask for all actions also asks before a new draft (GmailWritePolicy, BeeperPolicy). Without a rule, a new draft needs no approval. */
const ASK_ALL_DRAFTS = "reads or saves a new draft in";
const ASK_ALL_BEEPER = "reads or writes a new draft in";
/** A Deny on Gmail or on a label that also stops each change and each send. */
export const deniesGmailWrites = (rule: Omit<RuleLike, "agent">, hosted = false): boolean =>
  GMAIL_SOURCES.has(verbSourceOf(rule.resource, hosted)) && rule.decision === "deny" && (rule.operation === "*" || rule.operation === "read");
/** The source whose own verbs a rule on this resource uses, or null. `hosted`: the hosted service only reads Gmail, so it has no Gmail verbs. It has no Beeper rules. */
export const verbSourceOf = (resource: string, hosted = false): VerbSource | null => isCalendarResource(resource) ? "gcal" : isDriveResource(resource) ? "gdrive" : resource.startsWith("superlist:") ? "superlist" : isBeeperResource(resource) ? "beeper" : hosted ? null : /^email:/.test(resource) ? "gmail" : kindOf(resource) === "label" ? "label" : null;

/** The verb after the agent: "to read" (allow), "read" (deny), "reads" (ask). A vault rule uses "get". */
export function verbPhrase(decision: Decision, operation: string, vault: boolean, source: VerbSource | null = null): string {
  if (!vault && source === "gcal" && decision === "allow" && operation === "update") return "to change events without guests in";
  if (!vault && GMAIL_SOURCES.has(source) && decision === "deny" && operation === "*") return GMAIL_DENY_ALL;
  if (!vault && GMAIL_SOURCES.has(source) && decision === "deny" && operation === "read") return GMAIL_DENY_READ;
  if (!vault && decision === "ask" && operation === "*" && GMAIL_SOURCES.has(source)) return ASK_ALL_DRAFTS;
  if (!vault && decision === "ask" && operation === "*" && source === "beeper") return ASK_ALL_BEEPER;
  const [base, third] = vault ? VAULT_VERB : (source ? SOURCE_VERB[source][operation] : undefined) ?? OPERATION_VERB[operation] ?? OPERATION_VERB["*"]!;
  return decision === "allow" ? `to ${base}` : decision === "deny" ? base : third;
}

/** Every verb phrase, for the rule form script. Keys are "decision|operation|vault". `hosted`: without the Gmail and Beeper verbs, without a change or a deletion of an event, and without a trash, a restore or a copy of a Drive file. */
export function verbTable(hosted = false): Record<string, string> {
  const out: Record<string, string> = {};
  for (const d of Object.keys(DECISION_PHRASE) as Decision[]) {
    for (const op of Object.keys(OPERATION_VERB)) if (!(hosted && (op === "copy" || op === "restore"))) out[`${d}|${op}|0`] = verbPhrase(d, op, false);
    for (const source of Object.keys(SOURCE_VERB) as VerbSource[]) {
      if (hosted && (source === "gmail" || source === "beeper")) continue;
      for (const op of Object.keys(SOURCE_VERB[source])) if (!(hosted && (source === "gcal" ? op !== "create" : op === "delete"))) out[`${d}|${op}|0|${source}`] = verbPhrase(d, op, false, source);
    }
    if (!hosted) for (const op of ["*", "read"]) out[`${d}|${op}|0|gmail`] = verbPhrase(d, op, false, "gmail");
    // Only the Deny of a label and its Ask for all actions have their own words. The form uses the usual ones for each other choice.
    if (!hosted && d === "deny") for (const op of ["*", "read"]) out[`${d}|${op}|0|label`] = verbPhrase(d, op, false, "label");
    if (!hosted && d === "ask") for (const source of ["label", "beeper"] as const) out[`${d}|*|0|${source}`] = verbPhrase(d, "*", false, source);
    out[`${d}|*|1`] = verbPhrase(d, "*", true);
  }
  return out;
}

/** WhatsApp chat URI to the contact or group name. The reader gives it; an empty map means numbers only. calendar URIs to calendar names. Drive folder URIs to folder names. Superlist list URIs to list names. Beeper targets to the words that tell them apart. */
export type ChatNames = ReadonlyMap<string, { name: string; kind: ChatKind | "notion" | "calendar" | "folder" | "superlist" | "beeper" }>;
const NO_NAMES: ChatNames = new Map();

function chatPhrase(chat: string, names: ChatNames): string {
  const known = names.get(chat);
  if (known) return known.kind === "group" ? `the WhatsApp group “${known.name}”` : `the WhatsApp chat with ${known.name}`;
  const number = /^whatsapp:\/\/chat\/(\d{5,20})@s\.whatsapp\.net$/.exec(chat)?.[1];
  if (number) return `the WhatsApp chat with +${number}`;
  return chat.endsWith("@g.us") ? "a WhatsApp group" : "a WhatsApp chat";
}

/** a folder name from the owner's Drive. Without it, the phrase says "a Drive folder" and shows no ID. */
function folderPhrase(resource: string, names: ChatNames): string {
  const known = names.get(resource);
  return known ? `the Drive folder “${known.name}”` : "a Drive folder";
}

/** Words for the resource a rule or an audit item covers. It reads after a verb: "read emails from x". */
function calendarPhrase(id: string, names: ChatNames): string {
  const known = names.get(`gcal:calendar:${id}`);
  return known ? `your calendar “${known.name}”` : `the Google calendar “${id}”`;
}

export function targetPhrase(resource: string, names: ChatNames = NO_NAMES, exact = false): string {
  if (resource === MESSAGE_QUERY_ITEM) return "your messages";
  if (resource === SEARCH_ITEM) return "a Notion search";
  if (resource === PEOPLE_ITEM) return "the people in your Notion workspace";
  if (resource === WORKSPACE_ITEM) return "the top level of your Notion workspace";
  if (resource === LISTS_ITEM) return "the names of your Superlist lists";
  if (resource === SUPERLIST_SEARCH) return "a Superlist search";
  if (resource.startsWith("superlist:task:")) return "one Superlist task";
  if (resource === CALENDAR_REQUEST_ITEM) return "your calendar";
  if (resource === ALL_CALENDARS) return "all your Google calendars";
  const calendar = CALENDAR_URI.exec(resource);
  if (calendar) return calendarPhrase(calendar[1]!, names);
  const event = EVENT_URI.exec(resource);
  if (event) return `an event in ${calendarPhrase(event[1]!, names)}`;
  if (resource === GMAIL_REQUEST_ITEM) return "your Gmail";
  if (resource === BEEPER_REQUEST_ITEM) return "this Beeper request";
  if (resource === DRIVE_REQUEST_ITEM) return "your Google Drive";
  if (resource === ALL_DRIVE) return "all your Google Drive";
  if (FOLDER_URI.test(resource)) return folderPhrase(resource, names);
  if (FILE_URI.test(resource)) return "a file in your Google Drive";
  const message = MESSAGE_URI.exec(resource);
  if (message) return `a message in ${chatPhrase(`whatsapp://chat/${message[1]}`, names)}`;
  const email = EMAIL_MESSAGE_URI.exec(resource);
  if (email) return `an email in your ${email[1]} account`;
  const thread = EMAIL_THREAD_URI.exec(resource);
  if (thread) return `an email thread in your ${thread[1]} account`;
  const kind: TargetKind = kindOf(resource);
  switch (kind) {
    case "email-all": return "all your email";
    case "whatsapp-all": return "all your WhatsApp chats";
    case "email-address": return exact ? `email with ${resource.slice("email://addr/".length)}` : `emails from ${resource.slice("email://addr/".length)}`;
    case "email-domain": return exact ? `email with anyone at ${resource.slice("email://domain/".length)}` : `emails from anyone at ${resource.slice("email://domain/".length)}`;
    case "email-account": return exact ? `your ${ACCOUNT_SCOPE.exec(resource)?.[1] ?? "?"} email account` : `email in your ${ACCOUNT_SCOPE.exec(resource)?.[1] ?? "?"} account`;
    case "granola-all": return "all your Granola meetings";
    case "granola-folder": return "meetings in a Granola folder";
    case "granola-meeting": return "one Granola meeting";
    // a page rule covers the pages inside it, except for a change, which is exact.
    case "notion-all": return "all your Notion pages";
    case "notion-page": {
      const name = names.get(resource)?.name;
      return `${name ? `the Notion page ${quoted(name)}` : "a Notion page"}${exact ? "" : " and the pages inside it"}`;
    }
    case "notion-database": {
      const name = names.get(resource)?.name;
      return `${name ? `the Notion database ${quoted(name)}` : "a Notion database"}${exact ? "" : " and its pages"}`;
    }
    case "superlist-all": return "all of Superlist";
    case "superlist-inbox": return "your Superlist inbox";
    // a list rule covers the lists inside it, except an allow or an ask for new tasks, which is exact.
    case "superlist-list": {
      const name = names.get(resource)?.name;
      return `${name ? `the Superlist list ${quoted(name)}` : "a Superlist list"}${exact ? "" : " and the lists inside it"}`;
    }
    case "gcal-all": return "all your Google calendars";
    case "gcal-calendar": return calendarPhrase(resource.slice("gcal:calendar:".length), names);
    case "gdrive-all": return "all your Google Drive";
    case "gdrive-folder": return folderPhrase(resource, names);
    case "gdrive-file": return "a file in your Google Drive";
    case "beeper-all": return "all your Beeper chats";
    // Warden stores no chat name, and an ID says nothing to the owner. BeeperFlow.targetNames gives the names.
    case "beeper-account":
    case "beeper-chat": {
      const name = names.get(resource)?.name;
      const what = kind === "beeper-chat" ? "chat" : "account";
      return name ? `${what === "chat" ? "the" : "your"} Beeper ${what} ${name}` : `a Beeper ${what} whose name is unavailable`;
    }
    case "label": return `anything labelled ${resource.slice("label:".length)}`;
    case "whatsapp-chat": return chatPhrase(resource, names);
    case "vault": return `your private detail “${resource.replace(/^vault:\/\//, "").replace(/[/_-]+/g, " ")}”`;
  }
}

export interface RuleLike { agent: string; resource: string; operation: string; decision: Decision }

/**
 * True when a rule covers only its own target, and not the things inside it: a rule for one kind of change.
 * A Superlist Deny for new tasks also covers the lists inside (SuperlistPolicy.denied).
 */
const coversOnlyTarget = (rule: Pick<RuleLike, "resource" | "operation" | "decision">): boolean =>
  WRITE_OPS.has(rule.operation as NotionOp) && !(rule.decision === "deny" && rule.resource.startsWith("superlist:"));

/** "Always allow any agent to read emails from x@y.example". No full stop, so it fits in a longer line. `hosted`: Warden there only reads Gmail. */
export function ruleSentence(rule: RuleLike, names: ChatNames = NO_NAMES, nameOf: AgentNamer = agentName, hosted = false): string {
  const vault = !takesOperation(rule.resource);
  const source = verbSourceOf(rule.resource, hosted);
  return `${DECISION_PHRASE[rule.decision]} ${nameOf(rule.agent)} ${verbPhrase(rule.decision, vault ? "*" : rule.operation, vault, source)} ${ruleTarget(rule, names, hosted)}`;
}

/** The target in the sentence of a rule, and in the Scope column of the Rules page. */
export function ruleTarget(rule: Omit<RuleLike, "agent">, names: ChatNames = NO_NAMES, hosted = false): string {
  // Such a Deny also stops email to an address, and such an Ask also covers a draft to it, so "emails from" is too narrow. An account keeps its words: "email in your work account".
  const asksDrafts = rule.decision === "ask" && rule.operation === "*" && verbSourceOf(rule.resource, hosted) === "gmail";
  const everyWay = (asksDrafts || deniesGmailWrites(rule, hosted)) && kindOf(rule.resource) !== "email-account";
  return targetPhrase(rule.resource, names, everyWay || coversOnlyTarget(rule));
}

/**
 * The words before the address or the domain in the form for a new email rule, for each "decision|operation". They are the words of
 * the saved rule without its value (gmailTargets). null: the target has one phrase there, and so has each target of the hosted service.
 */
export function newGmailPhrases(kind: string, hosted: boolean): Record<string, string> | null {
  const start = kind === "email-address" ? "email://addr/" : kind === "email-domain" ? "email://domain/" : null;
  const targets = start === null ? null : gmailTargets(start, hosted);
  return targets && Object.fromEntries(Object.entries(targets).map(([key, phrase]) => [key, phrase.trim()]));
}

/** ruleTarget of a resource for each "decision|operation". */
const targetsOf = (resource: string, names: ChatNames, hosted: boolean): Record<string, string> =>
  Object.fromEntries((Object.keys(DECISION_PHRASE) as Decision[]).flatMap((decision) => Object.keys(OPERATION_VERB).map((operation) =>
    [`${decision}|${operation}`, ruleTarget({ resource, decision, operation }, names, hosted)])));

/** The target of an email rule for each "decision|operation", for the form that changes the rule. null: the target has one phrase there. */
export function gmailTargets(resource: string, hosted: boolean): Record<string, string> | null {
  return verbSourceOf(resource, hosted) === "gmail" ? targetsOf(resource, NO_NAMES, hosted) : null;
}

/** The same for each source whose rule can also cover the things inside its target, such as a Notion page or a Superlist list. */
export function formTargets(resource: string, hosted: boolean, names: ChatNames = NO_NAMES): Record<string, string> | null {
  if (kindOf(resource).startsWith("email-")) return gmailTargets(resource, hosted);
  return targetPhrase(resource, names) === targetPhrase(resource, names, true) ? null : targetsOf(resource, names, hosted);
}
