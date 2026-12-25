/** Terminal views for the read-only commands. Pipes keep the original command output. */
import type { AgentRow } from "../agents.js";
import type { OwnerSummary } from "../application/connector.js";
import { STATUS_TEXT, type Health } from "../doctor.js";
import type { EmailAccountRow } from "../messages/email/accounts.js";
import type { RuleRow } from "../rules.js";
import { TRUSTED_UPSTREAMS, type TrustState } from "../upstream/trust.js";
import { cells, clean, pad, wrap, type Ui } from "./ui.js";

type Row = {
  status?: Health["status"];
  name: string;
  detail: string;
  note?: string;
  command?: string;
};

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const join = (ui: Ui, ...parts: string[]) => parts.filter(Boolean).join(` ${ui.glyphs.dot} `);
const text = (value: string) => clean(value).replace(/\s+/g, " ").trim();

// The kit keeps words intact. Split only a word that cannot fit on a line, without losing any cells.
function fit(value: string, width: number): string[] {
  return wrap(text(value), width).flatMap(line => {
    if (cells(line) <= width) return [line];
    const parts: string[] = [];
    let part = "";
    for (const char of line) {
      if (cells(part + char) > width) { parts.push(part); part = ""; }
      part += char;
    }
    return [...parts, part];
  });
}

function view(ui: Ui, title: string, summary: string, rows: Row[], empty?: [string, string]): string[] {
  const width = Math.max(20, ui.width);
  const lines = ["", ...fit(`warden ${title}`, width - 2).map(s => `  ${ui.bold(ui.tone("gold", s))}`),
    ...fit(summary, width - 2).map(s => `  ${ui.tone("dim", s)}`), ""];
  if (!rows.length && empty) {
    lines.push(...fit(empty[0], width - 2).map(s => `  ${s}`), ...fit(empty[1], width - 2).map(s => `  ${ui.tone("goldLight", s)}`));
  }
  const start = rows.some(r => r.status) ? 9 : 2;
  const column = rows.reduce((max, r) => Math.max(max, cells(text(r.name))), 0);
  // A long ID gets the full line. Keep details aligned across all rows in that case.
  const stacked = width - start - column - 2 < 26;
  const indent = " ".repeat(start + (stacked ? 2 : column + 2));
  const room = width - indent.length;
  for (const row of rows) {
    const status = row.status;
    const tone = status && status !== "info" ? status : "dim";
    const badge = status ? ui.tone(tone, `${ui.glyphs[status]} ${STATUS_TEXT[status]}`) + " " : "";
    const name = text(row.name);
    if (stacked) {
      lines.push(...fit(name, width - start).map((s, i) => (i ? " ".repeat(start) : "  " + badge) + ui.bold(s)));
    }
    const first = stacked ? indent : `  ${badge}${pad(ui.bold(name), column)}  `;
    lines.push(...fit(row.detail, room).map((s, i) => (i ? indent : first) + s));
    if (row.note) lines.push(...fit(row.note, room).map(s => indent + ui.tone("dim", s)));
    if (row.command) {
      const gap = cells(row.command) <= room ? indent : " ".repeat(start);
      const arrow = cells(row.command) + 3 <= width - gap.length ? ui.tone(tone, "-> ") : "";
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
  { calendar: "off" | "read" | "on"; drive: "off" | "read" | "on" };

export function renderGoogle(ui: Ui, accounts: readonly GoogleRow[]): string[] {
  return view(ui, "google list", count(accounts.length, "account"), accounts.map(a => {
    const reconnect = a.status === "needs_reconnect";
    const state = reconnect ? "reconnect" : a.status === "unavailable" ? "unavailable" : "";
    return {
      status: reconnect ? "warn" : a.status === "unavailable" ? "fail" : "ok",
      name: a.id,
      detail: join(ui, a.address, `Gmail ${a.path.toUpperCase()}`, state),
      note: join(ui, `Calendar ${a.calendar}`, `Drive ${a.drive}`,
        a.checked_at ? `checked ${a.checked_at.slice(0, 10)}` : "not checked", a.status_detail?.replaceAll("_", " ") ?? ""),
      command: state ? `warden google ${reconnect ? "reconsent" : "check"} ${a.id}` : undefined,
    };
  }), ["No Google accounts yet.", "warden google connect <address> --id <id>"]);
}

type Request = Pick<OwnerSummary, "agent" | "id" | "purpose" | "question" | "unreadable">;

export function renderApprovals(ui: Ui, requests: readonly Request[]): string[] {
  return view(ui, "approval list", `${requests.length} pending`, requests.map(r => ({
    status: r.unreadable ? "fail" : "info",
    name: r.agent,
    detail: r.unreadable ? "Cannot read this request. You can only deny it." : r.question || r.purpose,
    note: r.question && !r.unreadable ? r.purpose : undefined,
    command: `warden approval show ${r.id}`,
  })), ["No requests need your approval. Check again later.", "warden approval list"]);
}

export function renderRules(ui: Ui, rules: readonly RuleRow[]): string[] {
  return view(ui, "rule list", count(rules.length, "rule"), rules.map(r => ({
    name: `#${r.id} ${r.decision}`,
    detail: join(ui, r.agent, r.operation, r.resource),
    note: join(ui, r.source === "owner" ? "Owner rule" : "Grant", r.created_by_request ?? ""),
  })), ["No rules yet. Manage rules in the dashboard.", "warden web serve"]);
}

export function renderTrust(ui: Ui, trust: TrustState): string[] {
  const auto = TRUSTED_UPSTREAMS.filter(key => trust[key]).length;
  return view(ui, "trust show", join(ui, `${TRUSTED_UPSTREAMS.length - auto} strict`, `${auto} auto-accept`),
    TRUSTED_UPSTREAMS.map(key => {
      const name = key === "gmail" ? "google" : key;
      return {
        name,
        status: trust[key] ? "info" : "ok",
        detail: join(ui, trust[key] ? "Auto-accept changes" : "Strict, review changes", key === "gmail" ? "Gmail MCP path" : ""),
        note: trust[key] ? "A missing tool still blocks access." : undefined,
        command: trust[key] ? undefined : `warden ${name} check --accept`,
      };
    }));
}

export type ServiceRow = Pick<Health, "source" | "status" | "detail" | "fix">;

export function renderServices(ui: Ui, rows: readonly ServiceRow[]): string[] {
  const total = (status: ServiceRow["status"]) => rows.filter(r => r.status === status).length;
  const summary = join(ui, `${total("ok")} running`, total("warn") ? `${total("warn")} stopped` : "",
    total("fail") ? `${total("fail")} failed` : "");
  return view(ui, "service status", summary, rows.map(r => ({
    status: r.status, name: r.source, detail: r.detail, command: r.fix,
  })), ["No background services yet.", "warden setup"]);
}
