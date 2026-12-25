import { oneLine } from "../text.js";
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

export function promptText(p: ApprovalPrompt): string {
  const lines = [
    `Warden: agent "${p.agent}" asks for private data.`,
    p.question ? `Question: ${p.question}` : null,
    `Purpose: ${p.purpose}`,
    "Items:",
    ...p.items.map((i) => `- ${i.description}: ${i.reason}`),
    "Choose an answer for each item.",
  ];
  return lines.filter((l): l is string => l !== null).join("\n");
}

/** Query approval never exposes discovered chats, message counts, or legacy request text. */
export function chatPromptText(p: ApprovalPrompt): string {
  return [
    `Warden: agent "${p.agent}" asks for private messages.`,
    `Operation: ${p.messages?.operation ?? "messages"}`,
    p.messages?.query && p.question ? `Request: ${p.question}` : null,
    `Purpose: ${p.purpose}`,
    `Item: ${p.messages?.label ?? "WhatsApp"} query`,
    "Allow one response to this query, or deny it.",
    "An allowed response can contain messages, no matches, or a request for clarification.",
  ].filter((line): line is string => line !== null).join("\n");
}

/** the Notion prompt. Agent text stays on one line, so it cannot add a line that looks like Warden's. */
export function notionPromptText(p: ApprovalPrompt): string {
  return [
    p.notion?.write ? `Warden: agent "${p.agent}" asks to change your Notion workspace.` : `Warden: agent "${p.agent}" asks to see your Notion workspace.`,
    `Purpose: ${oneLine(p.purpose, 2000)}`,
    ...p.items.map((i) => `- ${oneLine(i.description, 600)}`),
    p.notion?.write ? "Allow this one change, or deny it." : "Allow this one request, or deny it.",
  ].join("\n");
}

/** the calendar prompt shows the plain-language summary of the one call. */
export function calendarPromptText(p: ApprovalPrompt): string {
  return [
    p.calendar?.create ? `Warden: agent "${p.agent}" asks to add an event to your Google Calendar.` : `Warden: agent "${p.agent}" asks to read your Google Calendar.`,
    p.question,
    // Agent text stays on one line, so it cannot add a line that looks like Warden's.
    `Purpose: ${oneLine(p.purpose, 2000)}`,
    p.calendar?.create ? "Allow this one event, or deny it. Event files go with the event." : "Allow this one request, or deny it. Event files go with the events.",
  ].filter((line): line is string => !!line).join("\n");
}

/** the Drive prompt shows the plain-language summary of the one call: file, folder, owner, size and type, and for a write the change. */
export function drivePromptText(p: ApprovalPrompt): string {
  return [
    p.drive?.write ? `Warden: agent "${p.agent}" asks to change your Google Drive.` : `Warden: agent "${p.agent}" asks to see your Google Drive.`,
    p.question,
    // Agent text stays on one line, so it cannot add a line that looks like Warden's.
    `Purpose: ${oneLine(p.purpose, 2000)}`,
    p.drive?.write ? "Allow this one change, or deny it." : "Allow this one request, or deny it.",
  ].filter((line): line is string => !!line).join("\n");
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
    for (const item of prompt.items) {
      const key = this.keyOf(item.uri);
      uriOf[key] = item.uri;
      properties[key] = { type: "string", title: prompt.notion ? oneLine(item.description, 600) : item.description, description: item.reason, oneOf: CHOICES };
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
    const properties = {
      query: prompt.calendar
        ? { type: "string", title: "Google Calendar request", description: "Allow this one request.", oneOf: CHOICES }
        : prompt.drive
        ? { type: "string", title: prompt.drive.write ? "Google Drive change" : "Google Drive request", description: "Allow this one request.", oneOf: CHOICES }
        : { type: "string", title: `${prompt.messages?.label ?? "WhatsApp"} query`, description: "Allow one response to this query.", oneOf: CHOICES },
    };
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
