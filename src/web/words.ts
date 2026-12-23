import { ACCOUNT_SCOPE, EMAIL_MESSAGE_URI, EMAIL_THREAD_URI } from "../messages/email/uri.js";
import { ALL_CALENDARS, CALENDAR_URI, EVENT_URI, isCalendarResource } from "../calendar/uri.js";
import { ALL_DRIVE, FILE_URI, FOLDER_URI, isDriveResource } from "../drive/uri.js";
import { CALENDAR_REQUEST_ITEM, DRIVE_REQUEST_ITEM, MESSAGE_QUERY_ITEM, MESSAGE_URI, type ChatKind } from "../messages/types.js";
import { html, type Raw } from "./html-core.js";
import { kindOf, takesOperation, type TargetKind } from "./targets.js";
import { PEOPLE_ITEM, SEARCH_ITEM, WORKSPACE_ITEM, WRITE_OPS, type NotionOp } from "../notion/types.js";
import { quoted } from "../notion/summary.js";

/** plain words for the owner. Raw IDs, URIs and ISO times stay out of the visible text. */

/** "claude-code" becomes "Claude Code". The owner is "You". */
export function agentName(id: string): string {
  if (id === "owner") return "You";
  if (id === "*") return "any agent";
  return id.split(/[-_]+/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ") || id;
}

export type AgentNamer = (id: string) => string;
/** The names for a list of agents. "work-bot" and "work_bot" are both "Work Bot", so each one gets its agent ID too: "Work Bot (work-bot)". */
export function agentNames(ids: Iterable<string>): AgentNamer {
  const used = new Map<string, number>();
  // An agent can have the ID "any-agent", so "any agent" counts as a used name.
  for (const id of new Set(["*", ...ids])) {
    const name = agentName(id).toLowerCase();
    used.set(name, (used.get(name) ?? 0) + 1);
  }
  return (id) => {
    const name = agentName(id);
    return id !== "*" && (used.get(name.toLowerCase()) ?? 0) > 1 ? `${name} (${id})` : name;
  };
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
    full = { setting, format: new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: homeTimeZone() }) };
  }
  return full.format;
}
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

/** The full time as plain text, for the detail page where a tooltip is not enough on a phone. app.js shows it in the browser's time zone. */
export function fullTime(iso: string): Raw | string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? "unknown" : html`<time datetime="${iso}" data-full>${fullFormat().format(new Date(t))}</time>`;
}

/** A time element: relative text, with the full time in the tooltip. app.js sets the tooltip in the browser's time zone. */
export function when(iso: string | null | undefined, now: number): Raw | string {
  if (!iso) return "never";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "unknown";
  return html`<time datetime="${iso}" title="${fullFormat().format(new Date(t))}">${relativeTime(iso, now)}</time>`;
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
};
const VAULT_VERB: [string, string] = ["get", "gets"];
/** Source verbs that differ from the Notion words. on a calendar, "create" adds events. on Drive, the writes act on files. */
const SOURCE_VERB: Record<VerbSource, Record<string, [string, string]>> = {
  gcal: { create: ["add events to", "adds events to"] },
  gdrive: {
    create: ["add to", "adds to"],
    update: ["change files in", "changes files in"],
    move: ["move files into or out of", "moves files into or out of"],
  },
};
export type VerbSource = "gcal" | "gdrive";
/** The source whose own verbs a rule on this resource uses, or null. */
export const verbSourceOf = (resource: string): VerbSource | null => isCalendarResource(resource) ? "gcal" : isDriveResource(resource) ? "gdrive" : null;

/** The verb after the agent: "to read" (allow), "read" (deny), "reads" (ask). A vault rule uses "get". */
export function verbPhrase(decision: Decision, operation: string, vault: boolean, source: VerbSource | null = null): string {
  const [base, third] = vault ? VAULT_VERB : (source ? SOURCE_VERB[source][operation] : undefined) ?? OPERATION_VERB[operation] ?? OPERATION_VERB["*"]!;
  return decision === "allow" ? `to ${base}` : decision === "deny" ? base : third;
}

/** Every verb phrase, for the rule form script. Keys are "decision|operation|vault". */
export function verbTable(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const d of Object.keys(DECISION_PHRASE) as Decision[]) {
    for (const op of Object.keys(OPERATION_VERB)) out[`${d}|${op}|0`] = verbPhrase(d, op, false);
    for (const source of Object.keys(SOURCE_VERB) as VerbSource[]) {
      for (const op of Object.keys(SOURCE_VERB[source])) out[`${d}|${op}|0|${source}`] = verbPhrase(d, op, false, source);
    }
    out[`${d}|*|1`] = verbPhrase(d, "*", true);
  }
  return out;
}

/** WhatsApp chat URI to the contact or group name. The reader gives it; an empty map means numbers only. calendar URIs to calendar names. Drive folder URIs to folder names. */
export type ChatNames = ReadonlyMap<string, { name: string; kind: ChatKind | "notion" | "calendar" | "folder" }>;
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
  if (resource === CALENDAR_REQUEST_ITEM) return "your calendar";
  if (resource === ALL_CALENDARS) return "all your Google calendars";
  const calendar = CALENDAR_URI.exec(resource);
  if (calendar) return calendarPhrase(calendar[1]!, names);
  const event = EVENT_URI.exec(resource);
  if (event) return `an event in ${calendarPhrase(event[1]!, names)}`;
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
    case "email-address": return `emails from ${resource.slice("email://addr/".length)}`;
    case "email-domain": return `emails from anyone at ${resource.slice("email://domain/".length)}`;
    case "email-account": return `email in your ${ACCOUNT_SCOPE.exec(resource)?.[1] ?? "?"} account`;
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
    case "gcal-all": return "all your Google calendars";
    case "gcal-calendar": return calendarPhrase(resource.slice("gcal:calendar:".length), names);
    case "gdrive-all": return "all your Google Drive";
    case "gdrive-folder": return folderPhrase(resource, names);
    case "gdrive-file": return "a file in your Google Drive";
    case "label": return `anything labelled ${resource.slice("label:".length)}`;
    case "whatsapp-chat": return chatPhrase(resource, names);
    case "vault": return `your private detail “${resource.replace(/^vault:\/\//, "").replace(/[/_-]+/g, " ")}”`;
  }
}

export interface RuleLike { agent: string; resource: string; operation: string; decision: Decision }

/** "Always allow any agent to read emails from x@y.example". No full stop, so it fits in a longer line. */
export function ruleSentence(rule: RuleLike, names: ChatNames = NO_NAMES, nameOf: AgentNamer = agentName): string {
  const vault = !takesOperation(rule.resource);
  const exact = WRITE_OPS.has(rule.operation as NotionOp);
  return `${DECISION_PHRASE[rule.decision]} ${nameOf(rule.agent)} ${verbPhrase(rule.decision, vault ? "*" : rule.operation, vault, verbSourceOf(rule.resource))} ${targetPhrase(rule.resource, names, exact)}`;
}
