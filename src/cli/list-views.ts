/** Terminal views for the read-only commands. Pipes keep the original command output. */
import type { AgentRow } from "../agents.js";
import { EDIT_CARD, type OwnerSummary } from "../application/connector.js";
import { wholeCharacters } from "../gmail/characters.js";
import { GMAIL_CARD } from "../gmail/text.js";
import type { Health } from "../doctor.js";
import type { EmailAccountRow } from "../messages/email/accounts.js";
import type { RuleRow } from "../rules.js";
import { TRUSTED_UPSTREAMS, type TrustState } from "../upstream/trust.js";
import { cells, clean, pad, statusBadge, wrap, type Ui } from "./ui.js";

type Row = {
  status?: Health["status"];
  name: string;
  detail: string | string[];
  note?: string;
  agentText?: boolean;
  /** The detail is the text of an event card: every space and sign stays. */
  exact?: boolean;
  command?: string;
};

export const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
export const join = (ui: Ui, ...parts: string[]) => parts.filter(Boolean).join(` ${ui.glyphs.dot} `);
export const text = (value: string) => clean(value).replace(/[\p{Cf}\p{Zl}\p{Zp}\u115f\u1160\u2800\u3164\uffa0]/gu, " ").replace(/\s+/g, " ").trim();

/** text() for the exact words that the owner approves: every space stays, also at the end of a line, because spaces decide the structure of Markdown. */
export const exactText = (value: string) => clean(value.replace(/\t/g, "    ")).replace(/[\p{Cf}\p{Zl}\p{Zp}\u115f\u1160\u2800\u3164\uffa0]/gu, " ");

const fit = (value: string, width: number) => wrap(text(value), width);

// Terminals disagree on Unicode widths. Reserve two cells per non-ASCII code point.
const agentCharWidth = (char: string) => char.codePointAt(0)! > 0x7f ? 2 : 1;

export function agentCells(value: string): number {
  let width = 0;
  for (const char of value) width += agentCharWidth(char);
  return width;
}

// Wrap at spaces and split oversized words so every line keeps its rail.
export function fitAgentText(value: string, width: number, continuation = ""): string[] {
  const lines: string[] = [];
  let line = "";
  let used = 0;
  const wrapLine = () => {
    lines.push(line);
    line = continuation;
    used = agentCells(continuation);
  };
  for (const word of text(value).split(" ")) {
    if (line && used + 1 + agentCells(word) > width) {
      wrapLine();
    } else if (line) {
      line += " ";
      used++;
    }
    for (const char of word) {
      const size = agentCharWidth(char);
      if (used + size > width) wrapLine();
      line += char;
      used += size;
    }
  }
  return [...lines, line];
}

/** fitAgentText for exactText: it breaks before a word when it can, and it drops no space. */
export function fitSpacedText(value: string, width: number, continuation = ""): string[] {
  const lines: string[] = [];
  let line = "";
  let used = 0;
  const wrapLine = () => { lines.push(line); line = continuation; used = agentCells(continuation); };
  for (const part of exactText(value).match(/ +|[^ ]+/g) ?? []) {
    const size = agentCells(part);
    if (part[0] !== " " && used + size > width && size <= width - agentCells(continuation) && line.trim()) wrapLine();
    for (const char of part) {
      if (used + agentCharWidth(char) > width) wrapLine();
      line += char;
      used += agentCharWidth(char);
    }
  }
  return [...lines, line];
}

/**
 * Wrap a value of an event card. Every character stays, and no emoji splits. The spaces before a word go with the word to the
 * next line, so a wrapped line shows whether there was a space. The card shows control characters as codes, so the text needs no other care.
 */
export function fitCardText(value: string, width: number, continuation = ""): string[] {
  const lines: string[] = [];
  let line = "";
  let used = 0;
  let empty = true;
  const wrapLine = () => {
    lines.push(line);
    line = continuation;
    used = agentCells(continuation);
    empty = true;
  };
  for (const word of clean(value).match(/ *[^ ]+| +$/g) ?? []) {
    if (!empty && used + agentCells(word) > width) wrapLine();
    for (const { segment } of new Intl.Segmenter("en", { granularity: "grapheme" }).segment(word)) {
      const size = agentCells(segment);
      if (!empty && used + size > width) wrapLine();
      line += segment;
      used += size;
      empty = false;
    }
  }
  return [...lines, line];
}

/**
 * One line of an email, exact: every space, indent and tab stays, so the owner reads what Warden sends. Escape codes and control
 * characters do not reach the terminal. A long line continues on the next one, after `continuation`. Each character that an email of
 * Warden can have (src/gmail/characters.ts) stays as it is, and a line never breaks inside an emoji.
 * `column`: the terminal column where the line starts. A tab goes to the next multiple of 8 from there.
 */
export function fitExactText(value: string, width: number, column: number, continuation = ""): string[] {
  const safe = value.split("\t").map((part) => wholeCharacters(clean(part))
    .map((char) => /^[\n\p{Cf}\p{Zl}\p{Zp}\u115f\u1160\u2800\u3164\uffa0]$/u.test(char) ? " " : char).join("")).join("\t");
  const lines: string[] = [];
  let line = "";
  let used = 0;
  let empty = true;
  const size = (char: string) => char === "\t" ? 8 - (column + used) % 8 : agentCells(char);
  const wrapLine = () => {
    lines.push(line);
    line = continuation;
    used = agentCells(continuation);
    empty = true;
  };
  for (const token of safe.match(/[ \t]+|[^ \t]+/g) ?? []) {
    // Move a whole word to the next line. A word that is wider than a line breaks.
    const word = token[0] !== " " && token[0] !== "\t" ? agentCells(token) : 0;
    if (word && !empty && used + word > width && word <= width - agentCells(continuation)) wrapLine();
    for (const char of wholeCharacters(token)) {
      if (!empty && used + size(char) > width) wrapLine();
      used += size(char);
      line += char;
      empty = false;
    }
  }
  return [...lines, line];
}

function view(ui: Ui, title: string, summary: string, rows: Row[], empty?: [string, string?]): string[] {
  const width = Math.max(20, ui.width);
  const lines = ["", ...fit(`warden ${title}`, width - 2).map(s => `  ${ui.bold(ui.tone("gold", s))}`),
    ...fit(summary, width - 2).map(s => `  ${ui.tone("dim", s)}`), ""];
  if (!rows.length && empty) {
    lines.push(...fit(empty[0], width - 2).map(s => `  ${s}`));
    if (empty[1]) lines.push(...fit(empty[1], width - 2).map(s => `  ${ui.tone("goldLight", s)}`));
  }
  const firstStatus = rows.find(r => r.status)?.status;
  const start = firstStatus ? statusBadge(ui, firstStatus).indent.length : 2;
  const column = rows.reduce((max, r) => Math.max(max, cells(text(r.name))), 0);
  // A long ID gets the full line. Keep details aligned across all rows in that case.
  const stacked = width - start - column - 2 < 26;
  const indent = " ".repeat(start + (stacked ? 2 : column + 2));
  const room = width - indent.length;
  for (const row of rows) {
    const { prefix, tone } = row.status ? statusBadge(ui, row.status) : { prefix: "  ", tone: "dim" as const };
    const name = text(row.name);
    if (stacked) {
      lines.push(...fit(name, width - start).map((s, i) => (i ? " ".repeat(start) : prefix) + ui.bold(s)));
    }
    const first = stacked ? indent : `${prefix}${pad(ui.bold(name), column)}  `;
    const rail = row.agentText ? ui.tone("rail", ui.glyphs.rail) + " " : "";
    const bodyWidth = row.agentText ? width - agentCells(clean(first + rail)) : room;
    const fitBody = (line: string) => row.agentText ? fitAgentText(line, bodyWidth) : fit(line, room);
    const details = Array.isArray(row.detail) ? row.detail : [row.detail];
    lines.push(...details.flatMap((line) => row.exact ? fitCardText(line, bodyWidth) : fitBody(line)).map((s, i) => (i ? indent : first) + rail + s));
    if (row.note) lines.push(...fitBody(row.note).map(s => indent + rail + ui.tone("dim", s)));
    if (row.command) {
      const gap = cells(row.command) <= room ? indent : " ".repeat(start);
      const mark = ui.glyphs.arrow + " ";
      const arrow = cells(row.command + mark) <= width - gap.length ? ui.tone(tone, mark) : "";
      lines.push(...fit(row.command, width - gap.length - cells(arrow)).map(s => gap + arrow + ui.tone("goldLight", s)));
    }
  }
  return [...lines, ""];
}

export function renderAgents(ui: Ui, agents: readonly AgentRow[]): string[] {
  return view(ui, "agent list", count(agents.length, "agent"), agents.map(a => ({
    name: a.id,
    detail: join(ui, `${a.approval_mode} approval`, `chat ${a.chat_approval ? "on" : "off"}`,
      a.prompt_wait_s == null ? "default wait" : `wait ${a.prompt_wait_s}s`),
    note: `Added ${a.created_at.slice(0, 10)}`,
  })), ["No agents yet.", "warden agent add <id>"]);
}

export type GoogleRow = Pick<EmailAccountRow, "id" | "address" | "path" | "status" | "status_detail" | "checked_at"> &
  { calendar: "off" | "read" | "on"; drive: "off" | "read" | "on";
    /** "on": read and write. */
    gmail: "off" | "read" | "on" };

export function renderGoogle(ui: Ui, accounts: readonly GoogleRow[]): string[] {
  return view(ui, "google list", count(accounts.length, "account"), accounts.map(a => {
    const reconnect = a.status === "needs_reconnect";
    const state = reconnect ? "reconnect" : a.status === "unavailable" ? "unavailable" : "";
    return {
      status: reconnect ? "warn" : a.status === "unavailable" ? "fail" : "ok",
      name: a.id,
      detail: join(ui, a.address, `Gmail ${a.path.toUpperCase()}`, state),
      note: join(ui, `Gmail ${a.gmail}`, `Calendar ${a.calendar}`, `Drive ${a.drive}`,
        a.checked_at ? `checked ${a.checked_at.slice(0, 10)}` : "not checked", a.status_detail?.replaceAll("_", " ") ?? ""),
      command: state ? `warden google ${reconnect ? "reconsent" : "check"} ${a.id}` : undefined,
    };
  }), ["No Google accounts yet.", "warden google connect <address> --id <id>"]);
}

type Request = Pick<OwnerSummary, "agent" | "id" | "purpose" | "question" | "unreadable" | typeof EDIT_CARD | typeof GMAIL_CARD>;

export function renderApprovals(ui: Ui, requests: readonly Request[]): string[] {
  return view(ui, "approval list", `${requests.length} pending`, requests.map(r => ({
    status: r.unreadable ? "fail" : "info",
    name: r.agent,
    agentText: !r.unreadable,
    exact: !r.unreadable && r[EDIT_CARD] !== undefined,
    detail: r.unreadable ? "Cannot read this request. You can only deny it." : r[EDIT_CARD] ? r.question!.split("\n") : r[GMAIL_CARD]?.headline || r.question || r.purpose,
    note: r.question && !r.unreadable ? r.purpose : undefined,
    command: `warden approval show ${r.id}`,
  })), ["No requests need your approval."]);
}

export function renderRules(ui: Ui, rules: readonly RuleRow[]): string[] {
  return view(ui, "rule list", count(rules.length, "rule"), rules.map(r => ({
    name: `#${r.id} ${r.decision}`,
    detail: join(ui, r.agent, r.operation, r.resource),
    note: join(ui, r.source === "owner" ? "Owner rule" : "Grant", r.created_by_request ?? ""),
  })), ["Approve a request or open the Warden dashboard to add a rule."]);
}

export function renderTrust(ui: Ui, trust: TrustState): string[] {
  const auto = TRUSTED_UPSTREAMS.filter(key => trust[key]).length;
  const lines = view(ui, "trust show", join(ui, `${TRUSTED_UPSTREAMS.length - auto} strict`, `${auto} auto-accept`),
    TRUSTED_UPSTREAMS.map(key => {
      const name = key === "gmail" ? "google" : key;
      return {
        name,
        status: trust[key] ? "info" : "ok",
        detail: join(ui, trust[key] ? "Auto-accept changes" : "Strict, review changes", key === "gmail" ? "Gmail MCP path" : ""),
        note: trust[key] ? "A missing tool still blocks access." : undefined,
      };
    }));
  const footer = "warden trust set <source> <auto|strict|default>\nAuto-accept takes effect after warden service restart.";
  return [...lines, ...wrap(footer, ui.width - 2).map(s => `  ${ui.tone("dim", s)}`), ""];
}

export type ServiceRow = Pick<Health, "source" | "status" | "fix"> & Pick<Row, "detail">;

export function renderServices(ui: Ui, rows: readonly ServiceRow[]): string[] {
  const total = (status: ServiceRow["status"]) => rows.filter(r => r.status === status).length;
  const starting = rows.filter(r => r.status === "info" && (r.detail === "starting" || r.detail === "activating")).length;
  const summary = join(ui, `${total("ok")} running`, starting ? `${starting} starting` : "",
    total("warn") ? `${total("warn")} stopped` : "", total("fail") ? `${total("fail")} failed` : "");
  return view(ui, "service status", summary, rows.map(r => ({
    status: r.status, name: r.source, detail: r.detail, command: r.fix,
  })), ["No background services yet.", "warden setup"]);
}
