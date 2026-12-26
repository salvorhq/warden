import { fullLine, oneLine } from "../text.js";
import type { ApprovalPrompt, ApprovalResult, Approver, ItemAnswer } from "../types.js";

export type ElicitFn = (
  params: { message: string; requestedSchema: { type: "object"; properties: Record<string, object>; required: string[] } },
  options: { timeout: number; signal?: AbortSignal },
) => Promise<{ action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> }>;

const CHOICES = [
  { const: "allow_once", title: "Allow once" },
  { const: "deny", title: "Deny" },
] as const;
const VALID = new Set<string>(CHOICES.map((c) => c.const));

const quote = (value: string) => JSON.stringify(fullLine(value));
const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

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

function granolaAction(description: string): string {
  const ask = /^Ask Granola, which searches all your meetings: “(.*)”$/.exec(description);
  if (ask) return `ask Granola to search all your meetings for ${quote(ask[1]!)}`;
  if (description.startsWith("A list of ")) return description.replace(/^A list of (your )?(\d+) meeting/, "list $1$2 Granola meeting");
  if (description.startsWith("The notes of: ")) return description.replace(/^The notes of: /, "read your Granola meeting notes for ");
  if (description.startsWith("The full transcript of: ")) return description.replace(/^The full transcript of: /, "read the full Granola transcript of ");
  return `read ${description} in Granola`;
}

export function promptText(p: ApprovalPrompt): string {
  const items = p.items.map((item) => fullLine(item.description));
  const question = fullLine(p.question ?? "");
  const why = question && question !== fullLine(p.purpose) ? ` to answer ${quote(question)}` : "";
  if (p.items.length && p.items.every((item) => item.uri.startsWith("granola:"))) {
    if (items.length === 1) return card(p, granolaAction(items[0]!) + why);
    if (items.every((item) => item.startsWith("The notes of: "))) {
      return card(p, `read your Granola notes for these meetings${why}`, items.map((item) => item.slice("The notes of: ".length)));
    }
    return card(p, `read these Granola items${why}`, items);
  }
  if (items.length === 1) return card(p, `read ${items[0]}${why}`);
  return card(p, `read these private details${why}`, items);
}

/** Read only describeOperation's client text. A separator inside a JSON string is part of the selector. */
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
    const text = fullLine(String(value));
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
  const scope = p.messages?.query && p.question ? messageScope(p.question, `${operation} ${label} messages`) : "";
  return card(p, `${operation === "search" ? "search" : "read"} your ${target}${scope}`);
}

export function notionPromptText(p: ApprovalPrompt): string {
  const items = p.items.map((item) => fullLine(item.description));
  if (items.length !== 1) return card(p, p.notion?.write ? "make these changes in Notion" : "read these items in Notion", items);
  const summary = items[0]!;
  if (summary.startsWith("A list of ")) return card(p, summary.replace(/^A list of /, "list "));
  const words = lowerFirst(summary);
  const named = words.replace(/^(read|delete|move) the (page|database) /, "$1 the Notion $2 ");
  if (named !== words) return card(p, named);
  return card(p, `${words} in Notion`);
}

export function calendarPromptText(p: ApprovalPrompt): string {
  const summary = p.question ?? "";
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
  const summary = fullLine(p.question ?? "");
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
 * Spec §9.3. One field per item. Timeout or disconnect → pending; decline/cancel → deny all.
 * `signal`: another surface answered. The form is then cancelled, and the result is pending, never a denial.
 * `timeoutMs`: the time that the call has left. It can only shorten the time of the form.
 */
export class ElicitationApprover implements Approver {
  readonly path = "elicitation" as const;

  constructor(
    private readonly elicit: ElicitFn,
    private readonly waitMs: number,
    private readonly keyOf: (uri: string) => string,
  ) {}

  async request(prompt: ApprovalPrompt, { signal, timeoutMs = this.waitMs }: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<ApprovalResult> {
    const timeout = Math.min(this.waitMs, timeoutMs);
    if (prompt.messages || prompt.calendar || prompt.drive) return this.requestQuery(prompt, timeout, signal);
    const properties: Record<string, object> = {};
    const uriOf: Record<string, string> = {};
    for (const [index, item] of prompt.items.entries()) {
      const key = this.keyOf(item.uri);
      uriOf[key] = item.uri;
      const title = prompt.items.length === 1 ? "Decision" : `${index + 1}. ${oneLine(item.description.replace(/^The notes of: /, ""), 100)}`;
      const description = fullLine(item.reason)
        .replace(/^rule: ask \(default\)/, "Default rule")
        .replace(/^rule: ask \(every change asks\)/, "All changes need approval")
        .replace(/^rule: ask \(the parent pages are unknown\)/, "Unknown parent pages")
        .replace(/^rule: ask \(owner-agent(?:, (.+))?\)/, (_, scope) => "Your rule for this agent" + (scope ? ` (${scope})` : ""))
        .replace(/^rule: ask \(owner-all(?:, (.+))?\)/, (_, scope) => "Your rule for all agents" + (scope ? ` (${scope})` : ""));
      properties[key] = { type: "string", title, ...(description ? { description } : {}), oneOf: CHOICES };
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
    if (result.action !== "accept") return denyAll();

    const answers: Record<string, ItemAnswer> = {};
    for (const [key, uri] of Object.entries(uriOf)) {
      const v = result.content?.[key];
      answers[uri] = typeof v === "string" && VALID.has(v) ? (v as ItemAnswer) : "deny";
    }
    return { kind: "answered", answers };
  }

  private async requestQuery(prompt: ApprovalPrompt, timeout: number, signal: AbortSignal | undefined): Promise<ApprovalResult> {
    const properties = { query: { type: "string", title: "Decision", oneOf: CHOICES } };
    const every = (answer: ItemAnswer): ApprovalResult => ({
      kind: "answered",
      answers: Object.fromEntries(prompt.items.map((item) => [item.uri, answer])),
    });
    let result;
    try {
      result = await this.elicit(
        { message: prompt.calendar ? calendarPromptText(prompt) : prompt.drive ? drivePromptText(prompt) : chatPromptText(prompt), requestedSchema: { type: "object", properties, required: ["query"] } },
        { timeout, ...(signal ? { signal } : {}) },
      );
    } catch {
      return { kind: "pending" };
    }
    if (result.action !== "accept") return every("deny");
    return every(result.content?.["query"] === "allow_once" ? "allow_once" : "deny");
  }
}
