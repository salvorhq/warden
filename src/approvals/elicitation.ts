import { clientArgument, splitDraftWarning } from "../messages/operation.js";
import { fullLine, neutralizeQuoteLookalikes, oneLine } from "../text.js";
import { changes, type ApprovalPrompt, type ApprovalResult, type Approver, type ItemAnswer } from "../types.js";

export type ElicitFn = (
  params: { message: string; requestedSchema: { type: "object"; properties: Record<string, object>; required: string[] } },
  options: { timeout: number; signal?: AbortSignal },
) => Promise<{ action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> }>;

/** A new list for each form, because tenants share this module and the form goes to code of the caller. */
const choices = () => [
  { const: "allow_once", title: "Allow once" },
  { const: "deny", title: "Deny" },
] as const;
const VALID = new Set<string>(choices().map((c) => c.const));

const quote = (value: string) => JSON.stringify(neutralizeQuoteLookalikes(fullLine(value)));
const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

// Keep agent and provider text on one line so it cannot add a false reason or item to the card.
function card(p: ApprovalPrompt, action: string, items: string[] = []): string {
  const name = fullLine(p.agent);
  const agent = !name ? "An agent" : /^[\p{L}\p{N}_.@-]+$/u.test(name) ? name : quote(name);
  const purpose = fullLine(p.purpose);
  return [
    `${agent} wants to ${fullLine(action, Number.MAX_SAFE_INTEGER)}${/[.!?]"?$/.test(action) ? "" : "."}`,
    ...(purpose ? [`Reason: ${purpose}`] : []),
    ...items.map((item, index) => `${index + 1}. ${item}`),
  ].join("\n");
}

// Hosted stores identifier-only descriptions. Match the fixed words before the first
// separator so the entire remainder, including a second separator, stays inside quotes.
const hostedLists = new Set([
  "A list of Granola meetings: titles, dates, attendees and folders",
  "A list of your Granola folders: names and note counts",
  "A list of Notion search results: titles and types only, no page text",
  "A list of the people in your Notion workspace: names and email addresses",
  "A list of the teams in your Notion workspace: names only",
]);

function hostedAction(description: string): string | undefined {
  if (description === "A Notion or Granola request") return "make a Notion or Granola request";
  const [scope = "", words] = description.split(/\. The agent asked for:(?: |$)(.*)/, 2);
  const query = words === undefined ? "" : quote(words);
  if (scope === "An answer of Granola from all your meetings") {
    return "ask Granola to search all your meetings" + (query ? ` for ${query}.` : "");
  }
  if (hostedLists.has(scope)) {
    const [target, details] = scope.slice("A list of ".length).split(": ");
    return `list ${target}${query ? ` matching ${query}` : ""}: ${details}`;
  }
  const transcript = /^The full transcript of the Granola meeting ([A-Za-z0-9_-]{1,100}|\(unknown\))$/.exec(description);
  if (transcript) return `read the full Granola transcript of meeting ${transcript[1]}`;
  if (/^The (text of the Notion page or database|comments of the Notion page) ([A-Za-z0-9_-]{1,100}|\(unknown\))$/.test(description)) {
    return `read ${lowerFirst(description)}`;
  }
}

function granolaMeeting(description: string): string | undefined {
  if (description.startsWith("The notes of: ")) return description.slice("The notes of: ".length);
  const hosted = /^The notes of the Granola meeting ([A-Za-z0-9_-]{1,100}|\(unknown\))$/.exec(description);
  if (hosted) return `meeting ${hosted[1]}`;
}

function granolaAction(description: string): string {
  const hosted = hostedAction(description);
  if (hosted) return hosted;
  const meeting = granolaMeeting(description);
  if (meeting) return `read your Granola meeting notes for ${meeting}`;
  const ask = /^Ask Granola, which searches all your meetings: “(.*)”$/.exec(description);
  if (ask) return `ask Granola to search all your meetings for ${quote(ask[1]!)}`;
  if (description.startsWith("A list of ")) return description.replace(/^A list of (your )?(\d+) meeting/, "list $1$2 Granola meeting");
  if (description.startsWith("The full transcript of: ")) return description.replace(/^The full transcript of: /, "read the full Granola transcript of ");
  return `read ${description} in Granola`;
}

const ruleNames = new Map([
  ["default", "Default rule"],
  ["every change asks", "All changes need approval"],
  ["the parent pages are unknown", "Unknown parent pages"],
  ["owner-agent", "Your rule for this agent"],
  ["owner-all", "Your rule for all agents"],
  ["grant", "Permission you gave this agent"],
]);

function ruleText(reason: string) {
  const text = fullLine(reason);
  const [base = "", ...details] = text.split("; ");
  const purpose = details.join("; ");
  const match = /^rule: (?:allow|ask) \(([^,)]+)(?:, ([^)]+))?\)$/.exec(base);
  if (!match) return { description: text, warning: "" };
  const [, source, scope] = match;
  const [, check, score] = /^(purpose fits|purpose does not fit|purpose check unavailable)(?: \((\d\.\d{2})\))?$/.exec(purpose) ?? [];
  const rule = (ruleNames.get(source!) ?? "Approval required") + (scope ? ` (${scope})` : "");
  const warning = check === "purpose does not fit" ? "The reason does not match the request."
    : check === "purpose check unavailable" ? "Warden could not check the reason." : "";
  const result = warning || (check === "purpose fits" ? "The reason matches the request." : purpose);
  const description = result ? `${rule}. ${result}${score ? ` (Score: ${score})` : ""}` : rule;
  return { description, warning };
}

export function promptText(p: ApprovalPrompt): string {
  const lines = [itemCard(p)];
  for (const [index, item] of p.items.entries()) {
    const { warning } = ruleText(item.reason);
    if (warning) lines.push(p.items.length === 1 ? warning : `Item ${index + 1}: ${warning}`);
  }
  return lines.join("\n");
}

function itemCard(p: ApprovalPrompt): string {
  const items = p.items.map((item) => fullLine(item.description));
  const question = fullLine(p.question ?? "");
  const why = question && question !== fullLine(p.purpose) ? ` to answer ${quote(question)}` : "";
  if (p.items.length && p.items.every((item) => item.uri.startsWith("granola:"))) {
    if (items.length === 1) return card(p, granolaAction(items[0]!) + why);
    const meetings = items.map(granolaMeeting);
    if (meetings.every((meeting) => meeting !== undefined)) {
      return card(p, `read your Granola notes for these meetings${why}`, meetings);
    }
    return card(p, `read these Granola items${why}`, items);
  }
  if (items.length === 1) return card(p, `read ${items[0]}${why}`);
  return card(p, `read these private details${why}`, items);
}

/** Read either display of describeOperation. A separator inside a JSON string is part of the selector. */
function messageScope(summary: string, head: string): string {
  if (!summary || summary === head) return "";
  if (!summary.startsWith(head + "; ")) return ` (${quote(summary)})`;
  const email = head.endsWith("Email messages");
  const parts: string[] = [];
  const details: string[] = [];
  let archived = "";
  const argument = /; (\w+)=("(?:[^"\\]|\\.)*"|\[[^\]]*\]|\d+|true|false)/y;
  let offset = head.length;
  while (offset < summary.length) {
    argument.lastIndex = offset;
    const match = argument.exec(summary);
    if (!match) break;
    offset = argument.lastIndex;
    const [, key, raw] = match;
    let value: unknown;
    try { value = JSON.parse(raw!); } catch { return ` (${quote(summary)})`; }
    const text = fullLine(String(clientArgument(key!, value, email)));
    switch (key) {
      case "query": parts.push(`for ${quote(text)}`); break;
      case "chat": parts.push(email ? `with ${quote(text)}` : `in ${quote(text)}`); break;
      case "from": parts.push(`from ${quote(text)}`); break;
      case "around": parts.push(`${email ? "in the thread of" : "around"} message ${quote(text)}`); break;
      case "window":
      case "since":
      case "until": parts.push(timeScope(key, text)); break;
      case "account": parts.push(`in account ${quote(text)}`); break;
      case "categories": {
        // Email stores the category array as a JSON string in publicArgs.
        let categories = value;
        if (typeof value === "string") {
          try { categories = JSON.parse(value); } catch { /* Show the original value below. */ }
        }
        const names = Array.isArray(categories) && categories.every((v) => typeof v === "string") ? categories.map(quote).join(", ") : quote(text);
        details.push(`categories: ${names}`);
        break;
      }
      case "include_archived": archived = `, ${value ? "including" : "excluding"} archived ${email ? "threads" : "chats"}`; break;
      case "per_chat": details.push(`up to ${text} per ${email ? "correspondent" : "chat"}`); break;
      case "limit": details.push(`up to ${text} message${value === 1 ? "" : "s"}`); break;
      default: details.push(`${key}: ${quote(text)}`);
    }
  }
  const suffix = summary.slice(offset);
  const context = "; Includes older permitted context from selected email threads";
  const files = "; Includes the attachments of returned messages";
  const access: string[] = [];
  if (suffix.startsWith(context)) access.push("older emails you allow in matching threads");
  if (suffix.endsWith(files)) access.push(`attachments from returned ${email ? "emails" : "messages"}`);
  if (suffix.replace(context, "").replace(files, "")) details.push(quote(suffix));
  const limits = details.length ? ` (${details.join(", ")})` : "";
  const disclosure = access.length ? `. This includes ${access.join(" and ")}` : "";
  return parts.map((part) => ` ${part}`).join("") + archived + limits + disclosure;
}

function timeScope(key: string, text: string): string {
  const duration = /^(\d+)([mhd])$/.exec(text);
  if (duration) {
    const unit = duration[2] === "m" ? "minute" : duration[2] === "h" ? "hour" : "day";
    const span = `${duration[1]} ${unit}${duration[1] === "1" ? "" : "s"}`;
    return key === "until" ? `until ${span} ago` : key === "since" ? `since ${span} ago` : `from the past ${span}`;
  }
  return `${key === "until" ? "until" : "since"} ${/^[\dT:+.Z-]+$/.test(text) ? text : quote(text)}`;
}

/** Query approval never exposes discovered chats, message counts, or legacy request text. */
export function chatPromptText(p: ApprovalPrompt): string {
  const label = fullLine(p.messages?.label ?? "WhatsApp");
  const operation = fullLine(p.messages?.operation ?? "read");
  const target = label === "Email" ? "emails" : `${label} messages`;
  const { warning, query } = splitDraftWarning(p.question ?? "");
  const scope = p.messages?.query && query ? messageScope(query, `${operation} ${label} messages`) : "";
  const text = card(p, `${operation === "search" ? "search" : "read"} your ${target}${scope}`);
  return warning ? `${text}\n${warning}` : text;
}

export function notionPromptText(p: ApprovalPrompt): string {
  const items = p.items.map((item) => fullLine(item.description));
  if (items.length !== 1) return card(p, p.notion?.write ? "make these changes in Notion" : "read these items in Notion", items);
  const summary = items[0]!;
  const hosted = hostedAction(summary);
  if (hosted) return card(p, hosted);
  if (summary.startsWith("A list of ")) return card(p, summary.replace(/^A list of /, "list "));
  const words = lowerFirst(summary);
  // The target noun precedes its opening quote. Notion replaces quote marks inside names.
  const named = words.replace(/^add (\d+ new|a new) (pages?|database) /, "add $1 Notion $2 ");
  if (named !== words) return card(p, named);
  return card(p, words.replace(/\bthe (page|database) “/, "the Notion $1 “"));
}

export function calendarPromptText(p: ApprovalPrompt): string {
  const summary = p.question ?? "";
  // A change of an existing event: one line for each field, with the text before and after. editCard makes each value one line.
  if (p.calendar?.edit) return `${card(p, "change your Google Calendar")}\n\n${summary}`;
  const calendar = (text: string) => fullLine(text).replace(/^(your|the) calendar\b/, "$1 Google Calendar");
  if (summary === "List your Google calendars (names only).") return card(p, "list the names of your Google calendars");
  if (summary.startsWith("List the events in ")) return card(p, `read the events and their files in ${calendar(summary.slice("List the events in ".length))}`);
  if (summary.startsWith("Read one event in ")) return card(p, `read one event and its files in ${calendar(summary.slice("Read one event in ".length))}`);
  // createSummary puts each field on its own line. Keep guest and file disclosures intact.
  if (summary.startsWith("Add an event to ")) {
    const [target, ...fields] = summary.slice("Add an event to ".length).split("\n");
    const title = /^Title: “(.*)”$/.exec(fields[0] ?? "");
    const event = title ? `the event ${quote(title[1]!)}` : "an event";
    const details = fields.slice(title ? 1 : 0).map((field) => {
      if (field.startsWith("When: ")) return `on ${field.slice(6)}`;
      if (field === "Where: no place given") return "(no place given).";
      if (field.startsWith("Where: ")) return `at ${quote(field.slice(7))}.`;
      if (field.startsWith("Description: ")) return `Description: ${quote(field.slice(13))}.`;
      return fullLine(field);
    });
    return card(p, [`add ${event} and its files to ${calendar(target!).replace(/\.$/, "")}`, ...details].join(" "));
  }
  const action = p.calendar?.create ? "add an event and its files to" : "read events and their files in";
  return card(p, `${action} your Google Calendar${summary ? ` (${quote(summary)})` : ""}`);
}

export function drivePromptText(p: ApprovalPrompt): string {
  // Trash, restore, copy and share: one line for each fact. The card makes each value one line.
  if (p.drive?.edit) return `${card(p, "change your Google Drive")}\n\n${p.question ?? ""}`;
  const summary = (p.question ?? "").split("\n").map((line) => fullLine(line)).filter(Boolean)
    .map((line) => /[.!?]$/.test(line) ? line : line + ".").join(" ");
  if (!summary) return card(p, `${p.drive?.write ? "change" : "read"} your Google Drive`);
  const action = lowerFirst(summary)
    .replace(/\. Warden shows the names and details of up to (\d+) files\. No file content\.$/,
      " (names and details of up to $1 files, no file content).")
    .replace(/^read the content of the file /, "read the Google Drive file ")
    .replace(/^see the details of the file /, "see the details of the Google Drive file ")
    .replace(/^list the files in /, "list the Google Drive files in ")
    .replace(/^list the Google Drive files in your My Drive /, "list the files in My Drive ")
    .replace(/ to your My Drive\.(?= Content: [^“”]*$| It starts empty\.$|$)/, " to My Drive.")
    .replace(/^(move|change) the file /, "$1 the Google Drive file ");
  if (/^(upload|add) /.test(action)) {
    return card(p, action.replace(/ to (the folder “[^”]*”|the folder gdrive:\S+)\.(?= Content: [^“”]*$| It starts empty\.$|$)/, " to $1 in Google Drive."));
  }
  return card(p, action);
}

/**
 * The lines after the first one say what a list gives to the agent, or show the exact text of a write with its line breaks.
 * So this form does not join or drop them. The connector refuses hidden and direction characters in the text, and each line
 * of it has a mark, so it cannot fake another line of the form.
 */
export function beeperPromptText(p: ApprovalPrompt): string {
  const [action = "", ...rest] = (p.question ?? "use Beeper").split("\n");
  return [card(p, lowerFirst(action)), ...rest].join("\n");
}

/**
 * Superlist. The first line of the question is the request. A new task has one line for each other field and for each
 * line of its notes. They stay whole, because the owner approves exactly this text.
 */
export function superlistPromptText(p: ApprovalPrompt): string {
  const [head = "", ...fields] = (p.question ?? "").split("\n");
  return [card(p, lowerFirst(head) || "use your Superlist"), ...fields].join("\n");
}

/**
 * The question is the full text of the change. Each value of it is on its own line, and each line of a body starts with "| "
 * (cardText), so no text of the email can look like a line of Warden. Nothing of it is cut.
 */
export function gmailPromptText(p: ApprovalPrompt): string {
  return `${card(p, "change your Gmail")}\n\n${p.question ?? ""}`;
}

/**
 * Spec §9.3. One field per item. Timeout or disconnect → pending; decline/cancel → deny all.
 * `chatFallback`: the agent has chat approval, and some clients decline each form without showing it. A decline or a cancel of a
 * read then leaves the request pending, and `path` becomes "chat", so the agent asks in its chat. A change is still denied.
 * `signal`: another surface answered. The form is then cancelled, and the result is pending, never a denial.
 * `timeoutMs`: the time that the call has left. It can only shorten the time of the form.
 */
export class ElicitationApprover implements Approver {
  path: "elicitation" | "chat" = "elicitation";

  constructor(
    private readonly elicit: ElicitFn,
    private readonly waitMs: number,
    private readonly keyOf: (uri: string) => string,
    private readonly chatFallback = false,
  ) {}

  /** The result of a declined or cancelled form. */
  private declined(prompt: ApprovalPrompt, denied: ApprovalResult): ApprovalResult {
    if (!this.chatFallback || changes(prompt)) return denied;
    this.path = "chat";
    return { kind: "pending" };
  }

  async request(prompt: ApprovalPrompt, { signal, timeoutMs = this.waitMs }: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<ApprovalResult> {
    const timeout = Math.min(this.waitMs, timeoutMs);
    if (prompt.messages || prompt.calendar || prompt.drive || prompt.superlist || prompt.gmail || prompt.beeper) return this.requestQuery(prompt, timeout, signal);
    const properties: Record<string, object> = {};
    const uriOf: Record<string, string> = {};
    for (const [index, item] of prompt.items.entries()) {
      const key = this.keyOf(item.uri);
      uriOf[key] = item.uri;
      const meeting = item.uri.startsWith("granola:") ? granolaMeeting(item.description) : undefined;
      const title = prompt.items.length === 1 ? "Decision" : `${index + 1}. ${oneLine(meeting ?? item.description, 100)}`;
      const { description } = ruleText(item.reason);
      properties[key] = { type: "string", title, ...(description ? { description } : {}), oneOf: choices() };
    }
    const denyAll = (): ApprovalResult => ({
      kind: "answered",
      answers: Object.fromEntries(prompt.items.map((i) => [i.uri, "deny" as ItemAnswer])),
    });

    let result;
    try {
      result = await this.elicit(
        { message: prompt.notion ? notionPromptText(prompt) : promptText(prompt), requestedSchema: { type: "object", properties, required: Object.keys(properties) } },
        { timeout, ...(signal ? { signal } : {}) },
      );
    } catch {
      return { kind: "pending" };
    }
    if (result.action !== "accept") return this.declined(prompt, denyAll());

    const answers: Record<string, ItemAnswer> = {};
    for (const [key, uri] of Object.entries(uriOf)) {
      const v = result.content?.[key];
      answers[uri] = typeof v === "string" && VALID.has(v) ? (v as ItemAnswer) : "deny";
    }
    return { kind: "answered", answers };
  }

  private async requestQuery(prompt: ApprovalPrompt, timeout: number, signal: AbortSignal | undefined): Promise<ApprovalResult> {
    const properties = { query: { type: "string", title: "Decision", oneOf: choices() } };
    const every = (answer: ItemAnswer): ApprovalResult => ({
      kind: "answered",
      answers: Object.fromEntries(prompt.items.map((item) => [item.uri, answer])),
    });
    let result;
    try {
      result = await this.elicit(
        { message: prompt.calendar ? calendarPromptText(prompt) : prompt.drive ? drivePromptText(prompt) : prompt.superlist ? superlistPromptText(prompt) : prompt.gmail ? gmailPromptText(prompt) : prompt.beeper ? beeperPromptText(prompt) : chatPromptText(prompt), requestedSchema: { type: "object", properties, required: ["query"] } },
        { timeout, ...(signal ? { signal } : {}) },
      );
    } catch {
      return { kind: "pending" };
    }
    if (result.action !== "accept") return this.declined(prompt, every("deny"));
    return every(result.content?.["query"] === "allow_once" ? "allow_once" : "deny");
  }
}
