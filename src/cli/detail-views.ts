/** Terminal views for owner decisions, the audit timeline and agent changes. */
import { EDIT_CARD, type OwnerSummary } from "../application/connector.js";
import type { AuditEntry } from "../audit.js";
import type { Health } from "../doctor.js";
import { BEEPER_REQUEST_ITEM } from "../beeper/uri.js";
import { approvalResource } from "../superlist/summary.js";
import { CALENDAR_REQUEST_ITEM, GMAIL_REQUEST_ITEM } from "../messages/types.js";
import { agentCells, count, fitAgentText, fitCardText, fitExactText, fitSpacedText, join, text } from "./list-views.js";
import { cells, clean, isCommand, pad, statusBadge, type Tone, type Ui } from "./ui.js";

type Status = Health["status"];

// Break between fields before splitting a field. Never strand a separator on a line.
function fitFields(ui: Ui, fields: string[], width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const field of fields.map(text).filter(Boolean)) {
    const combined = join(ui, line, field);
    if (line && agentCells(combined) > width) {
      lines.push(line);
      line = field;
    } else line = combined;
  }
  return [...lines, line].flatMap(s => fitAgentText(s, width));
}

// Reserve space for the actual prefix, including wide glyphs. Repeat the rail on every line.
function block(ui: Ui, value: string | string[], prefix = "  ", tone?: Tone, quote?: "approval" | "exact" | "card" | "audit"): string[] {
  const rail = quote ? ui.tone("rail", ui.glyphs.rail) + " " : "";
  const indent = " ".repeat(cells(prefix));
  const room = Math.max(2, ui.width - agentCells(clean(prefix + rail)));
  const body = Array.isArray(value) ? fitFields(ui, value, room) : quote === "exact" ? fitSpacedText(value, room, "  ") : quote === "card" ? fitCardText(value, room, "  ") : fitAgentText(value, room, quote === "approval" ? "  " : "");
  return body.map((s, i) => (i ? indent : prefix) + rail + (tone ? ui.tone(tone, s) : s));
}

/**
 * The exact text of a message: each space, tab, line break and character stays, so the owner reads what Warden sends. Each line of
 * the text starts with "| ". A long line continues without this mark, so the text cannot look like a line of Warden, or like one more line.
 */
function exactBlock(ui: Ui, value: string): string[] {
  const mark = "  | ";
  const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return value.split("\n").flatMap((raw) => {
    const lines: string[] = [];
    let line = mark;
    let used = mark.length;
    const size = (part: string) => part === "\t" ? 8 - used % 8 : agentCells(part);
    const wrapLine = () => { lines.push(line); line = " ".repeat(mark.length); used = mark.length; };
    // Warden refuses control characters in a text. An escape code from a changed database still must not reach the terminal.
    for (const word of raw.split("\t").map(clean).join("\t").match(/\s+|\S+/gu) ?? []) {
      const parts = [...graphemes.segment(word)].map((part) => part.segment);
      const whole = /\s/u.test(word) ? 0 : agentCells(word);
      if (used > mark.length && used + whole > ui.width && mark.length + whole <= ui.width) wrapLine();
      for (const part of parts) {
        if (used > mark.length && used + size(part) > ui.width) wrapLine();
        used += size(part);
        line += part;
      }
    }
    return [...lines, line];
  });
}

/** The question of a Gmail change, line by line and exact. An empty line stays, and no space or tab is dropped. */
function gmailQuestion(ui: Ui, question: string): string[] {
  const out: string[] = [];
  const rail = ui.tone("rail", ui.glyphs.rail) + " ";
  for (const [i, value] of question.split("\n").entries()) {
    const prefix = "  " + ui.tone("dim", pad(i === 0 ? "Question" : "", 11));
    const column = agentCells(clean(prefix + rail));
    const lines = fitExactText(value, Math.max(2, ui.width - column), column, "  ");
    for (const [j, line] of lines.entries()) out.push((j ? " ".repeat(cells(prefix)) : prefix) + rail + line);
  }
  return out;
}

function header(ui: Ui, command: string, summary?: string | string[]): string[] {
  return ["", `  ${ui.bold(ui.tone("gold", "warden " + command))}`,
    ...(summary ? block(ui, summary, "  ", "dim") : []), ""];
}

function next(ui: Ui, command: string): string[] {
  const prefix = "  " + ui.tone("goldLight", ui.glyphs.arrow + " ");
  const indent = " ".repeat(cells(prefix));
  return fitAgentText(command, Math.max(2, ui.width - indent.length))
    .map((line, i) => (i ? indent : prefix) + ui.tone("goldLight", line));
}

function parseTimestamp(value: string): Date | undefined {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d.*(?:Z|[+-]\d\d:?\d\d)$/.test(value)) return;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

function expiry(raw: string): string {
  const value = text(raw);
  const date = parseTimestamp(value);
  return date ? date.toISOString().slice(0, 16).replace("T", " ") + " UTC" : value;
}

function itemStatus(state: string): Status {
  switch (state) {
    case "allow_once": case "allow_always": case "approved_once": case "approved_always": case "delivered": return "ok";
    case "deny": case "denied": return "fail";
    case "expired": case "outcome_unknown": return "warn";
    default: return "info";
  }
}

/** What allow and deny do for this request. */
export function approvalGuidance({ items, operation }: Pick<OwnerSummary, "items" | "operation">): string {
  if (items.some(i => i.resource === BEEPER_REQUEST_ITEM)) return "Read the request above in full. Use allow or deny for this one Beeper request.";
  if (items.some(i => i.resource === CALENDAR_REQUEST_ITEM)) return "Read the question above in full. Use allow or deny for this one calendar request.";
  if (items.some(i => i.resource === GMAIL_REQUEST_ITEM)) return "Read the question above in full. Use allow or deny for this one Gmail change.";
  if (items.some(i => i.resource.startsWith("superlist:"))) return operation?.op === "create"
    ? "Read the question above in full. Use allow or deny for this one new task." : "Use allow or deny for this one Superlist request.";
  return "Use allow or deny for one response to this message query.";
}

export function renderApprovalDetail(ui: Ui, request: OwnerSummary): string[] {
  const { fixed, body } = approvalDetailParts(ui, request, false);
  return [...fixed, ...body];
}

export function approvalDetailParts(ui: Ui, request: OwnerSummary, interactive = true) {
  const { id, agent, operation, items } = request;
  const fixed = header(ui, "approval show", [...(interactive ? [] : [id, agent]), `${request.approval_mode} approval`,
    "expires " + expiry(request.expires_at), request.unreadable ? "unreadable" : ""]);
  const lines: string[] = [];
  const field = (label: string, value: string | null, quoted: boolean | "exact" = false) => {
    if (!value || !text(value)) return [];
    return block(ui, value, "  " + ui.tone("dim", pad(label, 11)), undefined, quoted === "exact" ? quoted : quoted ? "approval" : undefined);
  };
  if (interactive || !request.unreadable) {
    fixed.push(...field("Agent", agent), ...field("Request", id));
  }
  if (request.unreadable) {
    const warning = block(ui, "Cannot read this request. You can only deny it.", statusBadge(ui, "fail").prefix);
    return interactive ? { fixed, body: warning }
      : { fixed, body: [...warning, "", ...next(ui, `warden approval deny ${id}`), ""] };
  }
  const gmail = items.some(i => i.resource === GMAIL_REQUEST_ITEM);
  // The notes of a Superlist task are Markdown, so the owner must see each space.
  const exact = items.some((item) => item.resource.startsWith("superlist:"));
  // The rows of an event card keep every space and sign, so the owner reads exactly what Google gets.
  const question = gmail ? gmailQuestion(ui, request.question ?? "") : request[EDIT_CARD]
    ? request.question!.split("\n").flatMap((line, i) => block(ui, line, "  " + ui.tone("dim", pad(i === 0 ? "Question" : "", 11)), undefined, "card"))
    : request.question?.split(/\r?\n/).filter(text)
      .flatMap((line, i) => field(i === 0 ? "Question" : "", exact ? line : text(line), exact ? "exact" : true)) ?? [];
  if (interactive && question.length) {
    // Pin the first question line even if the operation has many arguments.
    fixed.push(question[0]!);
    // A long email has more lines than one call can take as arguments.
    for (const line of question.slice(1)) lines.push(line);
  }
  // The call of a Beeper request has only internal IDs and a hash. The question and the text say all of it.
  if (operation && !items.some(i => i.resource === BEEPER_REQUEST_ITEM)) {
    lines.push(...field("Operation", operation.op));
    if (operation.args != null) {
      // Clean values before JSON escaping. The field also cleans the serialized keys without merging equal keys.
      const args = JSON.stringify(operation.args, (_, v) => typeof v === "string" ? text(v) : v);
      if (args && args !== "{}" && args !== "[]") lines.push(...field("Arguments", args, true));
    }
  }
  lines.push(...field("Task", request.task_id, true));
  if (!interactive) for (const line of question) lines.push(line);
  lines.push(...field("Purpose", request.purpose, true));

  if (request.outgoing) {
    lines.push("", "  " + ui.tone("gold", request.outgoing.kind === "send" ? "Text to send" : "Text of the draft"));
    for (const line of exactBlock(ui, request.outgoing.text)) lines.push(line);
  }

  if (items.length) lines.push("", "  " + ui.tone("gold", "Items"));
  for (const item of items) {
    const detail = [approvalResource(item.resource, request.question), item.state.replaceAll("_", " "), item.count == null ? "" : count(item.count, "item")];
    const { prefix, indent } = statusBadge(ui, itemStatus(item.state));
    lines.push(...block(ui, detail, prefix));
    for (const value of [item.description, item.reason]) {
      if (text(value)) lines.push(...block(ui, value, indent, "dim", "approval"));
    }
  }
  if (interactive) return { fixed, body: lines };
  if (!items.some(i => i.state === "pending")) return { fixed, body: [...lines, ""] };
  if (operation) {
    lines.push("", ...block(ui, approvalGuidance(request), "  ", "dim"));
  }
  lines.push("", ...next(ui, `warden approval allow ${id}`), ...next(ui, `warden approval deny ${id}`));
  if (items.length > 1) lines.push(...block(ui, "Add --resource <resource> to decide one item.", "  ", "dim"));
  return { fixed, body: [...lines, ""] };
}

export function renderApprovalDecision(ui: Ui, info: {
  id: string; decision: "allow_once" | "deny"; changed: number; denied: number; resource?: string;
}): string[] {
  const { id, decision, changed, denied, resource } = info;
  const allow = decision === "allow_once";
  const warning = allow && denied > 0;
  const items = count(changed, "item");
  const message = changed === 0 ? "No pending items changed"
    : warning && changed === denied ? `Nothing allowed: ${items} denied by rule`
    : warning ? `Decision saved: ${items}, ${denied} denied by rule`
    : `${allow ? "Allowed" : "Denied"} ${items}`;
  const { prefix, indent } = statusBadge(ui, changed === 0 ? "info" : warning ? "warn" : "ok");
  return [...header(ui, allow ? "approval allow" : "approval deny", [id, resource ?? ""]),
    ...block(ui, message, prefix),
    ...block(ui, "The client can call check_request.", indent, "dim"), ""];
}

function auditStatus({ status, items }: AuditEntry): Status {
  if (status === "approval_withdrawn") return "warn";
  if (items.length && items.every(i => i.outcome === "denied")) return "fail";
  switch (status) {
    case "not_available": case "upstream_error": case "rate_limited":
    case "denied": case "blocked": case "error": case "failed": case "rejected": return "fail";
    case "pending": case "needs_approval": case "waiting": case "expired": case "borderline": return "warn";
    case "decision_recorded":
      if (items.some(i => i.outcome === "denied")) return "warn";
      return items.length && items.every(i => ["approved", "allowed", "returned"].includes(i.outcome)) ? "ok" : "info";
    case "ok":
      return items.some(i => ["pending", "borderline", "expired"].includes(i.outcome)) ? "warn" : "ok";
    case "returned": case "allowed": case "completed": case "written": case "accepted": case "owner_decision": return "ok";
    default: return "info";
  }
}

function auditContext(entry: AuditEntry): string {
  const { rule, trust, tool_change, items, approval_path } = entry;
  if (rule) return `rule ${rule.action} #${rule.id}`;
  if (trust) return `trust ${trust.upstream} ${trust.trusted ? "auto" : "strict"}`;
  if (tool_change) return `${tool_change.upstream} ${count(tool_change.changed.length, "tool")} changed`;
  if (items.length) {
    const resources = [...new Set(items.map(i => text(i.resource)))];
    return resources.slice(0, 2).join(", ") + (resources.length > 2 ? ` +${resources.length - 2} more` : "");
  }
  return approval_path === "none" ? "" : `${approval_path} approval`;
}

type TailRows = readonly { seq: number; hash?: string; entry: AuditEntry }[];

export function auditClock(timeZone?: string) {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone, timeZoneName: "short", year: "numeric", month: "2-digit", day: "2-digit",
    hourCycle: "h23", hour: "2-digit", minute: "2-digit",
  });
  const parts = (date: Date) => Object.fromEntries(format.formatToParts(date).map(p => [p.type, p.value]));
  return {
    zone(raw?: string) {
      const date = raw && parseTimestamp(text(raw));
      return parts(date || new Date()).timeZoneName!.replace(/^GMT/, "UTC");
    },
    timestamp(raw: string, headerZone: string) {
      const value = text(raw);
      const date = parseTimestamp(value);
      if (!date) return value;
      const { year, month, day, hour, minute, timeZoneName } = parts(date);
      const zone = timeZoneName!.replace(/^GMT/, "UTC");
      return `${year}-${month}-${day} ${hour}:${minute}${zone === headerZone ? "" : " " + zone}`;
    },
  };
}

export function renderAuditTail(ui: Ui, entries: TailRows, clock = auditClock(), headerZone = clock.zone(entries.at(-1)?.entry.ts)): string[] {
  const n = entries.length;
  const lines = header(ui, "audit tail", [n === 1 ? "1 entry" : `${n} entries`,
    n === 1 ? `#${entries[0]!.seq}` : n ? `#${entries[0]!.seq} to #${entries[n - 1]!.seq}` : "", headerZone]);
  return [...lines, ...(n ? renderAuditRows(ui, entries, clock, headerZone) : ["  No audit entries yet."]), ""];
}

export function renderAuditRows(ui: Ui, entries: TailRows, clock: ReturnType<typeof auditClock>, headerZone: string): string[] {
  const lines: string[] = [];
  const column = entries.reduce((max, row) => Math.max(max, String(row.seq).length + 1), 0);
  for (const { seq, entry } of entries) {
    const prefix = statusBadge(ui, auditStatus(entry)).prefix + ui.bold(pad(`#${seq}`, column)) + "  ";
    const indent = " ".repeat(cells(prefix));
    const result = (entry.status === "ok" || entry.status === "decision_recorded") && entry.items.length
      ? [...new Set(entry.items.map(i => i.outcome))].join(", ") : entry.status;
    const detail = [clock.timestamp(entry.ts, headerZone), entry.agent, entry.tool, entry.source ?? "", result.replaceAll("_", " ")];
    lines.push(...block(ui, detail, prefix));
    const context = auditContext(entry);
    if (context) lines.push(...block(ui, context, indent, "dim"));
    const quote = [entry.question, entry.purpose, entry.note].find(s => s && text(s));
    if (quote) lines.push(...block(ui, quote, indent, "dim", "audit"));
  }
  return lines;
}

export function renderAuditVerify(ui: Ui, result: { ok: boolean; brokenAt?: number }): string[] {
  const message = result.ok ? "Audit chain is intact." : `Audit chain is broken at entry ${result.brokenAt}.`;
  return [...header(ui, "audit verify"), ...block(ui, message, statusBadge(ui, result.ok ? "ok" : "fail").prefix), ""];
}

export function renderAgentCreated(ui: Ui, info: {
  id: string; approvalMode: "owner" | "client"; chatApproval: boolean; promptWaitS?: number; savedPath?: string; token?: string;
}): string[] {
  const { id, approvalMode, chatApproval, promptWaitS, savedPath, token } = info;
  const detail = [`${approvalMode} approval`, `chat ${chatApproval ? "on" : "off"}`,
    promptWaitS == null ? "default wait" : `wait ${promptWaitS}s`];
  const { prefix, indent } = statusBadge(ui, "ok");
  const lines = [...header(ui, "agent add", id), ...block(ui, `Created agent ${id}`, prefix),
    ...block(ui, detail, indent, "dim")];
  if (savedPath) lines.push(...block(ui, `Token saved to ${savedPath}`, indent, "dim"));
  else if (token) lines.push("", ...block(ui, "Token (shown once, store it now):", "  ", "dim"), token);
  return [...lines, "", ...next(ui, "warden agent list"), ""];
}

export function renderAgentUpdated(ui: Ui, info: {
  command: "approval" | "rename"; id: string; detail: string; next?: string;
}): string[] {
  const { prefix, indent } = statusBadge(ui, "ok");
  const lines = [...header(ui, "agent " + info.command, info.id), ...block(ui, info.detail, prefix)];
  if (info.next) lines.push(...(isCommand(info.next) ? next(ui, info.next) : block(ui, info.next, indent, "dim")));
  return [...lines, ""];
}
