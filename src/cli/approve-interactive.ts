import { EDIT_CARD, type OwnerSummary } from "../application/connector.js";
import { OwnerDecisionError } from "../application/lifecycle.js";
import { approvalList } from "../superlist/summary.js";
import type { OwnerQueue } from "../owner-queue.js";
import { renderApprovalDecision, approvalDetailParts } from "./detail-views.js";
import { terminal, type Terminal } from "./interactive.js";
import { agentCells, count, fitAgentText, text } from "./list-views.js";
import { Prompter } from "./prompts.js";
import { UNKNOWN, type Command } from "./shared.js";
import { cells, clean, pad, wrap, type Ui } from "./ui.js";

type Queue = Pick<OwnerQueue, "list" | "show" | "decide">;

function row(ui: Ui, request: OwnerSummary, selected: boolean): string[] {
  const { glyphs: g, width } = ui;
  const mark = selected ? ui.tone("gold", g.arrow) : pad("", cells(g.arrow));
  const card = request.unreadable ? undefined : request[EDIT_CARD];
  const short = (value: string, size: number, safe = text(value)) => {
    if (agentCells(safe) <= size) return safe + " ".repeat(size - agentCells(safe));
    let out = "";
    for (const { segment: char } of new Intl.Segmenter("en", { granularity: "grapheme" }).segment(safe)) {
      if (agentCells(out + char + g.more) > size) break;
      out += char;
    }
    return out + g.more + " ".repeat(Math.max(0, size - agentCells(out + g.more)));
  };
  const date = new Date(request.expires_at);
  const expires = Number.isFinite(date.getTime()) ? date.toISOString().slice(5, 16).replace("T", " ") + " UTC" : "unknown";
  const source = request.operation?.op ?? request.items[0]?.resource.split(":")[0] ?? "";
  const list = !request.unreadable && approvalList(request.items[0]?.resource, request.question);
  const summary = request.unreadable ? "Deny only" : list ? list.name ?? "Superlist" : card ? clean(card.headline) : request.question || request.purpose;
  const fields = [short(request.id, 10), short(request.agent, 12), short(source, 9)].join(" ");
  const prefix = mark + " " + fields + " ";
  const suffix = "  " + count(request.items.length, "item") + "  " + expires;
  const room = width - agentCells(g.arrow + " " + fields + " " + suffix);
  const line = room >= 6 ? prefix + short(summary, room, card ? summary : undefined) + ui.tone("dim", suffix)
    : mark + " " + short([text(request.id).slice(0, 10), request.agent, source, summary, suffix].join(" "), width - agentCells(g.arrow) - 1);
  const lines = [selected ? ui.bold(line) : line];
  if (list) {
    // The title can be short. Reserve a separate line for the full ID, even on a narrow terminal.
    const indent = " ".repeat(cells(g.arrow) + 1);
    const label = width >= indent.length + "Superlist ".length + list.id.length ? `Superlist ${list.id}` : list.id;
    for (const part of fitAgentText(label, Math.max(1, width - indent.length))) lines.push(indent + ui.tone("dim", part));
  }
  return lines;
}

interface View {
  offset: number;
  confirming: boolean;
  lastDenied?: boolean;
  notice: string[];
}

function layout(ui: Ui, requests: OwnerSummary[], at: number, detail: OwnerSummary | undefined, view: View) {
  const hint = detail
    ? (detail.unreadable ? "Up/Down scroll  d deny  b back  r refresh  q quit" : "Up/Down scroll  a allow  d deny  b back  r refresh  q quit")
    : !requests.length ? "r refresh  q quit"
    : view.lastDenied ? "Move or inspect before you deny again.  Enter inspect  r refresh  q quit"
    : "Up/Down move  Enter inspect  d deny  r refresh  q quit";
  const footer = view.confirming
    ? wrap("Allow this request once? [y/N]", ui.width).map(s => ui.bold(ui.tone("gold", s)))
    : (cells(hint) <= ui.width ? [hint] : wrap(hint, ui.width)).map(s => ui.tone("dim", s));
  const notice = view.notice.slice(0, Math.max(0, ui.rows - footer.length - 6));
  const room = Math.max(1, ui.rows - notice.length - footer.length);
  const parts = detail ? approvalDetailParts(ui, detail) : undefined;
  const title = parts?.fixed ?? ["", ...wrap("Pending approvals (" + requests.length + ")", ui.width).map(s => ui.bold(ui.tone("gold", s))), ""];
  // On very small screens let the excess header lines scroll with the body.
  const fixed = title.slice(0, Math.max(0, room - 2));
  const body = parts ? [...title.slice(fixed.length), ...parts.body] : undefined;
  const total = body?.length ?? requests.length;
  const capacity = Math.max(1, room - fixed.length);
  const size = Math.max(1, capacity - Number(total > capacity));
  const offset = detail ? view.offset : at - Math.floor(size / 2);
  let first = Math.max(0, Math.min(offset, total - size));
  const rows = body ? body.slice(first, first + size).map(line => [line])
    : requests.slice(first, first + size).map((request, i) => row(ui, request, first + i === at));
  // Remove whole rows from the ends, keeping the selected request and its ID together.
  let height = rows.reduce((sum, lines) => sum + lines.length, 0);
  while (rows.length > 1 && height + Number(rows.length < total) > capacity) {
    const trimStart = at - first >= rows.length / 2;
    height -= (trimStart ? rows.shift()! : rows.pop()!).length;
    if (trimStart) first++;
  }
  const visible = total ? rows.flat() : wrap("No pending approval requests.", ui.width);
  const indicator = rows.length < total ? [ui.tone("dim", `${detail ? "Lines" : "Requests"} ${first + 1}-${first + rows.length} of ${total}`)]
    : fixed.length + visible.length < room ? [""] : [];
  return { lines: [...notice, ...fixed, ...visible, ...indicator, ...footer], first, size: rows.length || 1 };
}

export function approvalFrame(ui: Ui, requests: OwnerSummary[], at: number, detail?: OwnerSummary, confirming = false): string[] {
  return layout(ui, requests, at, detail, { offset: 0, confirming, notice: [] }).lines;
}

const stale = "Request unavailable. It may have expired or someone already answered it.";

function failure(error: unknown, fallback: string): string {
  if (error instanceof OwnerDecisionError) {
    switch (error.reason) {
      case "not_found": return "This request no longer exists.";
      case "answered": return stale;
      case "changed": return "The request changed. Inspect it again.";
      case "refused": return "Warden refused the decision. Inspect the request again.";
    }
  }
  if (error instanceof Error && "code" in error && (error.code === "SQLITE_BUSY" || error.code === "SQLITE_LOCKED")) {
    return "The database is busy. Press r to retry.";
  }
  return fallback;
}

export async function pickApproval({ input, ui }: Terminal, owner: Queue): Promise<number> {
  let requests: OwnerSummary[] = [];
  let loadError = "";
  let at = 0;
  let detail: OwnerSummary | undefined;
  let offset = 0;
  let page = 1;
  let confirming = false;
  let notice: (() => string[]) | undefined;
  let lastDenied = false;
  const warn = (message: string) => fitAgentText(message, ui.width).map(s => ui.tone("warn", s));
  const refresh = (id?: string) => {
    detail = undefined;
    try { requests = owner.list(); loadError = ""; }
    catch (error) {
      requests = [];
      loadError = failure(error, "Could not load approvals. Press r to retry or q to quit.");
      return false;
    }
    const index = requests.findIndex(r => r.id === id);
    at = index >= 0 ? index : Math.max(0, Math.min(at, requests.length - 1));
    return index >= 0;
  };
  const frame = () => {
    if (loadError) return [...(notice?.() ?? []), ...warn(loadError)];
    const result = layout(ui, requests, at, detail, { offset, confirming, lastDenied, notice: notice?.() ?? [] });
    offset = result.first;
    page = result.size;
    return result.lines;
  };
  const decide = (id: string, decision: "allow_once" | "deny") => {
    lastDenied = decision === "deny";
    try {
      const result = owner.decide(id, decision);
      notice = () => renderApprovalDecision(ui, { id, decision, ...result });
    } catch (error) {
      const message = failure(error, "Could not save the decision. Check the request and the audit log.");
      notice = () => warn(message);
    }
    refresh();
  };
  refresh();
  const prompt = new Prompter(input, ui);
  try {
    const needsIsolation = (char: string) => char === "a" || char === "d" || (confirming && (char === "y" || char === "Y"));
    return await prompt.keyLoop(frame, needsIsolation, (key, isolated) => {
      const action = typeof key === "object" ? key.char : key;
      if (confirming && detail) {
        confirming = false;
        if (isolated && (action === "y" || action === "Y")) decide(detail.id, "allow_once");
        return "flush";
      }
      if (action === "q" || (action === "escape" && !detail)) return "quit";
      if (!isolated && (action === "a" || action === "d")) return "flush";
      // A held d can repeat in separate input chunks. Require a different key first.
      if (action === "d" && lastDenied) return "flush";
      const move = ["up", "down", "j", "k", "pageUp", "pageDown"].includes(action);
      if (move || ["r", "enter", "a"].includes(action)) lastDenied = false;
      const request = detail ?? requests[at];
      notice = undefined;
      if (detail && ["escape", "back", "b"].includes(action)) {
        detail = undefined;
      } else if (action === "r" && !detail) {
        refresh(request?.id);
      } else if (!request) {
        return "continue";
      } else if (move) {
        const direction = ["up", "k", "pageUp"].includes(action) ? -1 : 1;
        const paging = action === "pageUp" || action === "pageDown";
        const step = direction * (paging ? page : 1);
        if (detail) offset += step;
        else at = paging ? Math.max(0, Math.min(at + step, requests.length - 1))
          : (at + step + requests.length) % requests.length;
        return "continue";
      } else if (action === "r" || action === "enter" || (!detail && action === "a")) {
        const { id } = request;
        offset = 0;
        if (action === "r" && !refresh(id)) {
          if (!loadError) notice = () => warn(stale);
          return "flush";
        }
        try {
          detail = owner.show(id);
          if (!detail?.items.some(item => item.state === "pending")) {
            notice = () => warn(stale);
            refresh();
          }
        } catch (error) {
          const message = failure(error, "Could not load this request. Press r to retry.");
          notice = () => warn(message);
          refresh();
        }
      } else if (action === "a" && detail) {
        confirming = !detail.unreadable;
      } else if (action === "d") {
        decide(request.id, "deny");
      } else return "continue";
      return "flush";
    });
  } finally { prompt.close(); }
}

export const approve: Command = async (sub, _rest, { io, openManaged }) => {
  if (sub !== undefined) return UNKNOWN;
  const tty = terminal(io);
  if (!tty) {
    io.err("Interactive approval requires a terminal. Use warden approval list,\nwarden approval show <id>, warden approval allow <id> or\nwarden approval deny <id>.");
    return 1;
  }
  return pickApproval(tty, openManaged().app.owner);
};
