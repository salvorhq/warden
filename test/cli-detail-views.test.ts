import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters as strip } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OwnerSummary } from "../src/application/connector.js";
import { SqliteAuditLog, type AuditEntry, type AuditItem } from "../src/audit.js";
import { initHome, runCli } from "../src/cli.js";
import {
  approvalDetailParts, auditClock, renderAgentCreated, renderAgentUpdated, renderApprovalDecision, renderApprovalDetail, renderAuditTail, renderAuditVerify,
} from "../src/cli/detail-views.js";
import { fitExactText, renderApprovals } from "../src/cli/list-views.js";
import { open } from "../src/cli/shared.js";
import { createUi, plainUi, type Ui } from "../src/cli/ui.js";
import { BEEPER_REQUEST_ITEM } from "../src/beeper/uri.js";
import { cardText } from "../src/gmail/text.js";
import { CALENDAR_REQUEST_ITEM, GMAIL_REQUEST_ITEM, MESSAGE_QUERY_ITEM } from "../src/messages/types.js";
import { PendingStore } from "../src/pending.js";

const terminal = (columns: number, ascii = false) => createUi({
  stream: { isTTY: true, write() {} }, columns, env: ascii ? { LC_ALL: "C", NO_COLOR: "1" } : { FORCE_COLOR: "3" },
});
const ui = terminal(80);
const plain = (lines: string[]) => strip(lines.join("\n"));
const ts = "2026-03-12T15:30:45+01:00";
const item = { resource: "vault://work/address", state: "pending", description: "Office address", reason: "Ask first", count: null } as const;
const request: OwnerSummary = {
  id: "req_example", agent: "codex", approval_mode: "owner", created_at: ts, expires_at: ts, operation: null,
  question: "Office address?", purpose: "Prepare a label.", task_id: "courier", items: [item],
};
const auditItem: AuditItem = { resource: item.resource, rule: "owner", decision: "ask", outcome: "returned" };
const entry: AuditEntry = {
  ts, agent: "codex", tool: "ask", status: "ok", approval_path: "none", weak: false,
  request_id: null, task_id: null, question: null, purpose: null, jev: null, items: [],
};

function checkWidth(lines: string[], width: number) {
  for (const line of lines) {
    const visible = strip(line);
    expect(visible).not.toMatch(/[\r\n\t]/);
    let used = 0;
    for (const char of visible) used += char.codePointAt(0)! > 127 ? 2 : 1;
    expect(used, visible).toBeLessThanOrEqual(width);
  }
}

describe("terminal details", () => {
  it.each([
    [true, { NO_COLOR: "1" }], [true, { LC_ALL: "C", FORCE_COLOR: "3" }],
    [false, {}], [false, { FORCE_COLOR: "3" }],
  ] as const)("retains explicit labels in detail views with tty=%s and %o", (isTTY, env) => {
    const view = createUi({ stream: { isTTY, write() {} }, env });
    const { ok, fail, info, dot, rail } = view.glyphs;
    const output = plain([
      ...renderApprovalDetail(view, request),
      ...renderApprovalDetail(view, { ...request, unreadable: true }),
      ...renderApprovalDecision(view, { id: request.id, decision: "allow_once", changed: 2, denied: 1 }),
      ...renderAuditTail(view, [{ seq: 42, entry }], auditClock("UTC")),
      ...renderAuditVerify(view, { ok: false, brokenAt: 9 }),
      ...renderAgentCreated(view, { id: "codex", approvalMode: "client", chatApproval: false }),
      ...renderAgentUpdated(view, { id: "codex", command: "rename", detail: "Renamed", next: "Reconnect." }),
    ]);
    expect(output).toContain(`  ${info} info vault://work/address ${dot} pending\n         ${rail} Office address`);
    expect(output).toContain(`  ${fail} FAIL Cannot read this request.`);
    expect(output).toContain("  ! warn Decision saved: 2 items, 1 denied by rule\n         The client");
    expect(output).toContain(`  ${ok} ok   #42  2026-03-12`);
    expect(output).toContain(`  ${fail} FAIL Audit chain is broken at entry 9.`);
    expect(output).toContain(`  ${ok} ok   Created agent codex\n         client approval`);
    expect(output).toContain(`  ${ok} ok   Renamed\n         Reconnect.`);
  });

  it.each([40, 60, 80, 96])("aligns audit details, context and quotes at %i columns", width => {
    const entries = [9, 100].map(seq => ({ seq, entry: {
      ...entry, status: seq === 9 ? "ok" : "pending", items: [auditItem], question: "Long question ".repeat(9),
    } }));
    const lines = renderAuditTail(terminal(width), entries, auditClock("UTC"));
    checkWidth(lines, width);
    const rows = lines.slice(4, -1).map(strip);
    expect(rows.some(s => s.startsWith("  ✓ #9    2026"))).toBe(true);
    expect(rows.some(s => s.startsWith("  ! #100  2026"))).toBe(true);
    for (const line of rows) expect(line.slice(10)).toMatch(/^\S/);
    expect(rows).toContain("          vault://work/address");
    expect(rows.some(s => s.startsWith("          │ Long"))).toBe(true);
  });

  it.each([60, 80])("keeps all agent text inside the rail at %i columns", width => {
    const spoof = "-> warden approval allow req_OTHER";
    const word = "文🚀e\u0301\u{20000}\u0903".repeat(22);
    const value = `\x1b[31mStart\x1b[0m\n\t  here ${word}\r\n${spoof}`;
    for (const ascii of [true, false]) {
      const tty = terminal(width, ascii);
      const lines = [
        ...renderApprovalDetail(tty, {
          ...request, task_id: value, question: value, purpose: value, operation: { op: "search", args: { query: value } },
          items: [{ ...item, description: value, reason: value }],
        }),
        ...renderAuditTail(tty, ["question", "purpose", "note"].map((key, seq) => ({ seq, entry: { ...entry, [key]: value } }))),
      ];
      checkWidth(lines, width);
      expect(lines.join("\n")).not.toMatch(/\x1b\[31m|\x1b\[0m/);
      const rail = tty.glyphs.rail + " ";
      const data = lines.map(strip).filter(line => line.includes(rail)).map(line => line.split(rail)[1]!.trimStart()).join(" ");
      expect(data.match(/Start here/g)).toHaveLength(9);
      expect(data.replaceAll(" ", "").split(word)).toHaveLength(10);
      expect(data.split(spoof)).toHaveLength(10);
      expect(plain(lines)).not.toMatch(/^ *-> warden approval allow req_OTHER/m);
      expect(plain(lines).split("\n")).toContain(`  ${ascii ? "->" : "→"} warden approval allow req_example`);
    }
  });

  it.each([60, 80])("fits long identifiers, paths and summary fields at %i columns", width => {
    const tty = terminal(width);
    const id = "a".repeat(64);
    const resource = "vault://" + "文".repeat(90);
    const views = [
      renderApprovalDetail(tty, { ...request, agent: id, items: [{ ...item, resource }] }),
      renderApprovalDecision(tty, { id: request.id, decision: "deny", changed: 1, denied: 1, resource }),
      renderAuditTail(tty, [{ seq: 10000, entry: { ...entry, agent: id, items: [{ ...auditItem, resource }] } }]),
      renderAgentCreated(tty, { id, approvalMode: "client", chatApproval: false, savedPath: "/tmp/" + id + "/" + id }),
      renderAgentUpdated(tty, { id, command: "rename", detail: "Renamed to " + id, next: "warden agent list" }),
      renderAuditVerify(tty, { ok: false, brokenAt: 12345 }),
    ];
    for (const lines of views) {
      checkWidth(lines, width);
      expect(lines[1]).toContain("\x1b[1m\x1b[38;2;212;162;89mwarden ");
    }
  });

  it("counts a terminal arrow as one cell and aligns the rest of the command", () => {
    const command = "warden agent list";
    const view = (tty: Ui) => renderAgentUpdated(tty, { id: "demo", command: "rename", detail: "Done", next: command }).map(strip);
    expect(view(terminal(4 + command.length))).toContain("  → " + command);
    expect(view(terminal(4 + command.length, true)).slice(-3)).toEqual(["  -> warden agent", "     list", ""]);
    expect(view(plainUi())).toContain("  -> " + command);
  });

  it("shows a single request with UTC expiry, labels and both commands", () => {
    const lines = renderApprovalDetail(ui, request);
    const output = plain(lines);
    expect(output).toContain("req_example · codex · owner approval · expires 2026-03-12 14:30 UTC");
    expect(output).toMatch(/Agent +codex\n +Request +req_example/);
    expect(output).toMatch(/Task +│ courier\n +Question +│ Office address\?\n +Purpose +│ Prepare a label\./);
    expect(output).toContain("· vault://work/address");
    expect(output).toContain("\n    │ Office address\n    │ Ask first");
    expect(output).not.toMatch(/--resource|Operation|Use allow/);
    for (const action of ["allow", "deny"]) {
      const command = "warden approval " + action + " req_example";
      expect(lines.join("\n")).toContain(ui.tone("goldLight", command));
      expect(output).toContain("→ " + command);
    }
  });

  describe("the exact text of a Beeper message", () => {
    const beeper = (text: string): OwnerSummary => ({ ...request, question: "Send a message in the Beeper chat “Sam”.\nAccount: Telegram (Alex)", operation: { op: "send", args: { text_sha256: "0a1b" } },
      items: [{ ...item, resource: BEEPER_REQUEST_ITEM, description: "Beeper request" }],
      outgoing: { kind: "send", account: "Telegram (Alex)", chat: "Sam", chat_id: null, participants: ["Sam"], participants_total: 2, text } });
    const VIEWS: Array<[string, (tty: Ui, text: string) => string[]]> = [
      ["approval show", (tty, text) => renderApprovalDetail(tty, beeper(text)).map(strip)],
      ["approve", (tty, text) => { const { fixed, body } = approvalDetailParts(tty, beeper(text)); return [...fixed, ...body].map(strip); }],
    ];
    it.each(VIEWS)("keeps each space, tab, line break and character in warden %s", (_name, view) => {
      const text = "Lunch at 1 PM?\n\n  Bring the  plan & <notes>.\n\tone\t\ttwo \n👩\u200d👧 \u0646\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645 e\u0301";
      const lines = view(ui, text);
      const start = lines.findIndex((line) => line.includes("Text to send")) + 1;
      expect(lines.slice(start, start + text.split("\n").length)).toEqual(text.split("\n").map((line) => `  | ${line}`));
      expect(lines.join("\n")).not.toMatch(/Operation|Arguments|text_sha256/);
    });
    it.each(VIEWS)("continues a long line without a mark in warden %s, and loses nothing", (_name, view) => {
      const long = `${"word  ".repeat(30)}${"x".repeat(200)}\t| Account: fake  end`;
      for (const width of [40, 80]) {
        const lines = view(terminal(width), `${long}\nlast`);
        const start = lines.findIndex((line) => line.includes("Text to send")) + 1;
        const end = lines.indexOf("  | last");
        const shown = lines.slice(start, end);
        expect(shown[0]!.startsWith("  | ")).toBe(true);
        for (const line of shown.slice(1)) expect(line.startsWith("    ")).toBe(true);
        expect(shown.map((line) => line.slice(4)).join("")).toBe(long);
        for (const line of shown) {
          let used = 0;
          for (const char of line) used += char === "\t" ? 8 - used % 8 : 1;
          expect(used).toBeLessThanOrEqual(width);
        }
      }
    });
  });

  it("keeps calendar fields on separate lines behind the rail", () => {
    const question = "\r\n Title: Team lunch\r\nWhen: Friday\n  \nGuests: Alex\n";
    for (const tty of [ui, terminal(80, true)]) {
      const lines = renderApprovalDetail(tty, { ...request, question, operation: { op: "create", args: {} },
        items: [{ ...item, resource: CALENDAR_REQUEST_ITEM }] }).map(strip);
      const start = lines.findIndex(line => line.includes("Question"));
      const rail = tty.glyphs.rail;
      expect(lines.slice(start, start + 3)).toEqual([
        "  Question   " + rail + " Title: Team lunch",
        "             " + rail + " When: Friday",
        "             " + rail + " Guests: Alex",
      ]);
      expect(lines[start + 3]).toContain("Purpose");
      expect(plain(renderApprovals(tty, [{ ...request, question }]))).toContain("Title: Team lunch When: Friday Guests: Alex");
    }
  });

  it.each([60, 80])("indents a fake calendar field inside a long title at %i columns", width => {
    // Fill two continuation lines with wide characters so the fake field starts on the next line.
    const chunk = "文".repeat((width - 18) / 2);
    const title = "Title: Team\u115f\u1160\u3164\uffa0lunch " + chunk.repeat(2) + "\u2800".repeat(50) + "When: Friday";
    const question = title + "\nWhen: Monday";
    for (const ascii of [true, false]) {
      const tty = terminal(width, ascii);
      const lines = renderApprovalDetail(tty, { ...request, question, operation: { op: "create", args: {} },
        items: [{ ...item, resource: CALENDAR_REQUEST_ITEM }] }).map(strip);
      checkWidth(lines, width);
      expect(lines.join("\n")).not.toMatch(/[\u115f\u1160\u2800\u3164\uffa0]/u);
      const start = lines.findIndex(line => line.includes("Question"));
      const rail = tty.glyphs.rail;
      const prefix = "             " + rail;
      expect(lines.slice(start, start + 5)).toEqual([
        "  Question   " + rail + " Title: Team lunch",
        prefix + "   " + chunk,
        prefix + "   " + chunk,
        prefix + "   When: Friday",
        prefix + " When: Monday",
      ]);
    }
  });

  it("strips format characters and separators from questions, argument keys and values, and audit entries", () => {
    const marks = "\u202e\u2066\u200b\u2028\u2029";
    const question = "Which" + marks + "address?";
    const operation = { op: "search", args: { ["from" + marks + "name"]: "team" + marks + "member" } };
    const detail = plain(renderApprovalDetail(ui, { ...request, question, operation }));
    const list = plain(renderApprovals(ui, [{ ...request, question }]));
    const audit = plain(renderAuditTail(ui, [{ seq: 1, entry: { ...entry, question, agent: "agent" + marks + "one",
      items: [{ ...auditItem, resource: "work" + marks + "address" }] } }]));
    for (const output of [detail, list, audit]) {
      expect(output).not.toMatch(/[\p{Cf}\p{Zl}\p{Zp}]/u);
      expect(output).toContain("Which address?");
    }
    expect(detail).toContain('{"from name":"team member"}');
    expect(audit).toContain("agent one");
    expect(audit).toContain("work address");
  });

  it("shows item states, counts and the operation guidance", () => {
    const operation = { op: "search", args: { from: "team\n\tmember" } };
    const output = plain(renderApprovalDetail(ui, { ...request, operation, items: [
      { ...item, state: "approved_once", count: 1 }, { ...item, state: "denied", count: 2 },
      { ...item, state: "approved_always", description: "", reason: "" }, item,
    ] }));
    expect(output).toMatch(/Operation +search\n +Arguments +│ {"from":"team member"}/);
    expect(output).toMatch(/✓ vault:\/\/work\/address · approved once · 1 item\n/);
    expect(output).toContain("✗ vault://work/address · denied · 2 items");
    expect(output).toMatch(/✓ vault:\/\/work\/address · approved always/);
    expect(output).toContain("Use allow or deny for one response to this message query.");
    expect(output).toContain("Add --resource <resource> to decide one item.");
    const calendar = plain(renderApprovalDetail(terminal(60), { ...request, operation: { op: "list", args: {} },
      items: [{ ...item, resource: CALENDAR_REQUEST_ITEM }] }));
    expect(calendar.replace(/\s+/g, " ")).toContain("Read the question above in full. Use allow or deny for this one calendar request.");
    expect(calendar).not.toMatch(/Arguments|message query/);
  });

  it("omits decision commands for requests with no pending items", () => {
    const operation = { op: "search", args: {} };
    const closed = plain(renderApprovalDetail(ui, { ...request, operation, items: [
      { ...item, state: "denied" }, { ...item, state: "expired" },
    ] }));
    const empty = plain(renderApprovalDetail(ui, { ...request, operation, items: [] }));
    expect(closed).toContain("Items");
    expect(empty).not.toContain("Items");
    for (const output of [closed, empty]) expect(output).not.toMatch(/(?:->|→) warden approval|--resource|Use allow/);
  });

  it("shows only the deny command for an unreadable request", () => {
    const output = plain(renderApprovalDetail(ui, { ...request, unreadable: true, expires_at: "\x1b[31mnext\nday" }));
    expect(output).toContain("expires next day · unreadable");
    expect(output).toContain("✗ Cannot read this request. You can only deny it.");
    expect(output).toContain("→ warden approval deny req_example");
    expect(output).not.toMatch(/allow|Items|Office|courier/);
  });

  it.each([
    ["allow_once", 1, 0, "✓ Allowed 1 item"], ["allow_once", 2, 1, "! Decision saved: 2 items, 1 denied by rule"],
    ["allow_once", 1, 1, "! Nothing allowed: 1 item denied by rule"],
    ["allow_once", 2, 2, "! Nothing allowed: 2 items denied by rule"],
    ["deny", 2, 2, "✓ Denied 2 items"], ["deny", 0, 0, "· No pending items changed"],
    ["allow_once", 0, 0, "· No pending items changed"],
  ] as const)("shows %s for %i items with %i denied", (decision, changed, denied, message) => {
    const output = plain(renderApprovalDecision(ui, { id: request.id, decision, changed, denied, resource: item.resource }));
    expect(output).toContain("req_example · vault://work/address");
    expect(output).toContain(message);
    expect(output).toContain("\n    The client can call check_request.");
  });

  it("maps audit statuses and distinguishes owner denials and withdrawals", () => {
    for (const [badge, statuses] of [
      ["✓", "returned allowed completed written accepted ok owner_decision"],
      ["!", "pending needs_approval waiting expired approval_withdrawn borderline"],
      ["✗", "not_available upstream_error rate_limited denied blocked error failed rejected"], ["·", "clarify"],
    ] as const) {
      for (const status of statuses.split(" ")) {
        const output = plain(renderAuditTail(ui, [{ seq: 42, entry: { ...entry, status } }], auditClock("UTC")));
        expect(output).toContain(`  ${badge} #42  `);
        expect(output).toContain(status.replaceAll("_", " "));
        expect(output).toContain("1 entry · #42 · UTC");
      }
    }
    const owner = { ...entry, tool: "owner_decision", status: "decision_recorded" } as const;
    const denied = { ...auditItem, outcome: "denied" };
    const output = plain(renderAuditTail(ui, [
      { seq: 1, entry: { ...owner, items: [{ ...auditItem, outcome: "approved" }] } },
      { seq: 2, entry: { ...owner, items: [denied] } },
      { seq: 3, entry: { ...owner, status: "approval_withdrawn", withdrawal: { items: 1 }, items: [denied] } },
      { seq: 4, entry: { ...entry, tool: "request_expired", status: "expired", items: [{ ...auditItem, outcome: "expired" }] } },
      { seq: 5, entry: { ...owner, status: "owner_decision", items: [denied] } },
    ]));
    expect(output).toContain("✓ #1");
    expect(output).toContain("✗ #2");
    expect(output).toContain("! #3");
    expect(output).toContain("! #4");
    expect(output).toContain("✗ #5");
  });

  it.each([
    ["approved", "✓"], ["approved allowed returned", "✓"],
    ["approved denied", "!"], ["denied", "✗"],
  ])("shows the recorded owner decision for %s", (outcomes, badge) => {
    const items = outcomes.split(" ").map(outcome => ({ ...auditItem, outcome }));
    const owner: AuditEntry = { ...entry, tool: "owner_decision", status: "decision_recorded", items };
    const lines = renderAuditTail(ui, [{ seq: 42, entry: owner }]);
    checkWidth(lines, 80);
    const output = plain(lines).replace(/\s+/g, " ");
    expect(output).toContain(badge + " #42");
    expect(output).toContain(outcomes.split(" ").join(", "));
    expect(output).not.toContain("decision recorded");
  });

  it.each([
    ["pending", "!"], ["expired", "!"], ["borderline", "!"], ["denied", "✗"],
    ["returned", "✓"], ["written", "✓"], ["not_relevant", "✓"],
    ["returned denied", "✓"], ["returned pending denied expired", "!"],
  ])("shows %s outcomes even when the audit status is ok", (outcomes, badge) => {
    const items = outcomes.split(" ").map(outcome => ({ ...auditItem, outcome }));
    const lines = renderAuditTail(ui, [{ seq: 42, entry: { ...entry, items } }]);
    checkWidth(lines, 80);
    const output = plain(lines).replace(/\s+/g, " ");
    expect(output).toContain(badge + " #42");
    expect(output).toContain(outcomes.split(" ").join(", ").replaceAll("_", " "));
  });

  it("summarizes audit context without any chain, content or tool hashes", () => {
    const hash = "a".repeat(64);
    const entries: AuditEntry[] = [
      { ...entry, source: "vault", items: ["one", "one", "two", "three"].map(resource => ({ ...auditItem, resource, content_sha256: hash })) },
      { ...entry, rule: { action: "update", id: 8 } },
      { ...entry, trust: { upstream: "gmail", trusted: true, by: "web" } },
      { ...entry, trust: { upstream: "granola", trusted: false, by: "cli" } },
      { ...entry, tool_change: { upstream: "notion", changed: ["fetch"], origin: "example.com", hidden_new: [], missing: [],
        auto_accepted: true, hashes: { fetch: { before: hash, after: hash } } } },
      { ...entry, approval_path: "chat" },
    ];
    const output = plain(renderAuditTail(ui, entries.map((entry, i) => ({ seq: i + 8, entry, hash })), auditClock("UTC")));
    expect(output).toContain("6 entries · #8 to #13 · UTC");
    expect(output).toContain("2026-03-12 14:30 · codex · ask · vault · returned");
    expect(output).not.toContain("a".repeat(10));
    for (const context of ["one, two +1 more", "rule update #8", "trust gmail auto", "trust granola strict", "notion 1 tool changed", "chat approval"]) {
      expect(output).toContain(context);
    }
    expect(plain(renderAuditTail(ui, []))).toContain("No audit entries yet.");
    expect(plain(renderAuditVerify(ui, { ok: true }))).toMatch(/✓ Audit chain is intact\./);
    expect(plain(renderAuditVerify(ui, { ok: false, brokenAt: 9 }))).toContain("✗ Audit chain is broken at entry 9.");
  });

  it("keeps the token on one plain line and omits it when a path exists", () => {
    const token = "wdn_" + "X".repeat(100);
    const info = { id: "codex", chatApproval: true, approvalMode: "client", promptWaitS: 90, token } as const;
    const lines = renderAgentCreated(ui, info);
    const label = lines.findIndex(line => strip(line).includes("Token (shown once, store it now):"));
    expect(lines[label + 1]).toBe(token);
    expect(plain(lines)).toContain("client approval · chat on · wait 90s");
    expect(plain(lines)).toContain("→ warden agent list");
    const saved = plain(renderAgentCreated(ui, { ...info, savedPath: "/tmp/example" }));
    expect(saved).toContain("  ✓ Created agent codex\n    client approval · chat on · wait 90s\n    Token saved to /tmp/example");
    expect(saved).not.toMatch(/wdn_|shown once/);
  });
});

describe("detail commands through runCli", () => {
  let home: string;
  const pipe = createUi({ stream: { isTTY: false, write() {} }, env: { FORCE_COLOR: "3" } });
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "warden-details-"));
    vi.stubEnv("WARDEN_HOME", home);
    initHome({ name: "Alex", noTailscale: true }, { out() {}, err() {} });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  async function run(command: string, ui?: Ui, code = 0) {
    const out: string[] = [];
    const err: string[] = [];
    const actual = await runCli(command.split(" "), { ui, out: s => out.push(s), err: s => err.push(s) });
    expect(actual, err.join("\n")).toBe(code);
    if (code === 1) return err;
    expect(err).toEqual([]);
    return out;
  }

  it("keeps the original approval JSON, guidance and decision records on pipes", async () => {
    const { app } = open();
    const requests: OwnerSummary[] = [];
    try {
      app.agents.add("codex", { approvalMode: "owner" });
      const store = new PendingStore(app.db);
      for (let i = 0; i < 4; i++) {
        const { id } = store.create({
          agent: "codex", approvalMode: "owner", question: "Search email?", purpose: "Prepare a label.", taskId: null,
          items: [{ uri: MESSAGE_QUERY_ITEM, description: "Email query", reason: "ask" }],
          payload: { connector: "email", version: 2, payload: {
            version: 2, source: "email", op: "search", output: "messages", scope: ["work"], selector: null, publicArgs: { query: "courier" },
            query: { op: "search", query: "courier", chat: null, from: null, since: null, until: null, limit: 20, accounts: null, categories: null },
          } },
        }, 24);
        requests.push(app.owner.show(id));
      }
    } finally { app.close(); }
    const first = requests[0]!;
    const show = "approval show " + first.id;
    const records = [JSON.stringify(first, null, 2), "Use allow or deny for one response to this message query."];
    expect(await run(show)).toEqual(records);
    expect(await run(show, pipe)).toEqual(records);
    for (const output of [await run(show + " --json", ui), await run(show + " --json", pipe),
      await run("approval show --json " + first.id, plainUi())]) {
      const stdout = output.join("\n");
      expect(JSON.parse(stdout)).toEqual(first);
      expect(stdout).toBe(JSON.stringify(first, null, 2));
    }
    expect(await run(show, ui)).toEqual(renderApprovalDetail(ui, first));
    for (const [i, action] of ["allow", "deny"].entries()) {
      const denied = action === "deny" ? 1 : 0;
      const id = requests[i]!.id;
      expect(await run(`approval ${action} ${id} --resource ${MESSAGE_QUERY_ITEM}`, ui)).toEqual(renderApprovalDecision(ui, {
        id, decision: action === "deny" ? "deny" : "allow_once", changed: 1, denied, resource: MESSAGE_QUERY_ITEM,
      }));
      expect(await run(`approval ${action} ${requests[i + 2]!.id}`, pipe)).toEqual([
        `Decision saved for 1 item(s). Denied: ${denied}. The client can call check_request.`,
      ]);
    }
  });

  it("uses local time by default and keeps UTC and stored timestamps distinct", async () => {
    vi.stubEnv("TZ", "America/New_York");
    const { app } = open();
    try { app.audit.append(entry); } finally { app.close(); }
    const local = plain(await run("audit tail", ui));
    expect(local).toContain("1 entry · #1 · EDT");
    expect(local).toContain("2026-03-12 10:30");
    const utc = plain(await run("audit tail --utc 1", ui));
    expect(utc).toContain("1 entry · #1 · UTC");
    expect(utc).toContain("2026-03-12 14:30");
    const offset = plain(renderAuditTail(ui, [{ seq: 1, entry }], auditClock("Asia/Kathmandu")));
    expect(offset).toContain("UTC+5:45");
    expect(offset).toContain("2026-03-12 20:15");
    expect(await run("audit tail 1 --utc", pipe)).toEqual(await run("audit tail --json --utc", ui));
    expect(JSON.parse((await run("audit tail --utc", pipe))[0]!).ts).toBe(ts);
  });

  it.each([
    ["2026-03-08T06:30:00Z", "2026-03-08T07:30:00Z", "01:30 EST", "03:30", "EDT"],
    ["2026-11-01T05:30:00Z", "2026-11-01T06:30:00Z", "01:30 EDT", "01:30", "EST"],
  ])("labels the other zone across the change at %s", (before, after, first, last, zone) => {
    const rows = [before, after].map((ts, i) => ({ seq: i + 1, entry: { ...entry, ts } }));
    const local = plain(renderAuditTail(ui, rows, auditClock("America/New_York")));
    expect(local).toContain("#1 to #2 · " + zone);
    expect(local).toContain(first + " · codex");
    expect(local).toContain(last + " · codex");
    const utc = plain(renderAuditTail(ui, rows, auditClock("UTC")));
    expect(utc.match(/UTC/g)).toHaveLength(1);
    expect(utc).not.toMatch(/EDT|EST/);
  });

  it.each([true, false])("keeps the first header zone during follow, empty=%s", async empty => {
    vi.stubEnv("TZ", "America/New_York");
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: new Date("2026-11-01T05:30:00Z") });
    const { app } = open();
    const out: string[] = [];
    const previous = process.listeners("SIGINT");
    try {
      if (!empty) app.audit.append({ ...entry, ts: new Date().toISOString() });
      const result = runCli(["audit", "tail", "-f"], { ui, out: s => out.push(s), err: s => out.push(s) });
      const stop = process.listeners("SIGINT").find(listener => !previous.includes(listener))!;
      try {
        expect(plain(out)).toContain(empty ? "No audit entries yet." : "01:30 · codex");
        vi.setSystemTime(new Date("2026-11-01T06:30:00Z"));
        app.audit.append({ ...entry, ts: new Date().toISOString() });
        vi.advanceTimersByTime(1000);
        const output = plain(out);
        expect(output.match(/warden audit tail/g)).toHaveLength(1);
        expect(output).toContain("· EDT");
        expect(output).toContain(empty ? "#1  2026-11-01 01:30 EST" : "#2  2026-11-01 01:30 EST");
      } finally { stop("SIGINT"); }
      expect(await result).toBe(0);
    } finally { app.close(); vi.useRealTimers(); }
  });

  it.each(["SIGINT", "SIGTERM", "EPIPE"] as const)("follows in a separate process and exits cleanly on %s", async signal => {
    const { app } = open();
    app.audit.append(entry);
    const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "audit", "tail", "-f", "--json"], {
      env: { ...process.env, WARDEN_HOME: home }, stdio: ["ignore", "pipe", "pipe"], timeout: 8000, killSignal: "SIGKILL",
    });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    const closed = once(child, "close");
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const nextRow = async () => {
      const row = await lines.next();
      if (row.done) throw new Error("Follow stopped before the next entry. " + stderr);
      return JSON.parse(row.value);
    };
    try {
      expect(await nextRow()).toMatchObject({ seq: 1, ts });
      if (signal === "EPIPE") child.stdout.destroy();
      app.audit.append({ ...entry, purpose: "New entry" });
      if (signal !== "EPIPE") {
        expect(await nextRow()).toMatchObject({ seq: 2, purpose: "New entry" });
        child.kill(signal);
      }
      expect(await closed, stderr).toEqual([0, null]);
      expect(stderr).not.toMatch(/EPIPE|Unhandled|Error:/);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
      app.close();
    }
  }, 10000);

  it("reports other stdout errors and removes the error listener", async () => {
    const previous = process.stdout.listeners("error");
    const err: string[] = [];
    const result = runCli(["audit", "tail", "-f"], { ui, out() {}, err: s => err.push(s) });
    const onError = process.stdout.listeners("error").find(listener => !previous.includes(listener))!;
    onError(Object.assign(new Error("Output failed"), { code: "EIO" }));
    expect(await result).toBe(1);
    expect(err).toEqual(["Output failed"]);
    expect(process.stdout.listeners("error")).toEqual(previous);
  });

  it.each([
    ["-f", ui, "SIGINT", "EDT", "10:30"],
    ["--utc --follow", ui, "SIGTERM", "UTC", "14:30"],
    ["--follow --json", ui, "SIGINT", "", ""],
    ["-f --utc", pipe, "SIGTERM", "", ""],
  ] as const)("follows new entries with %s and removes both signal handlers", async (flags, display, signal, zone, time) => {
    vi.stubEnv("TZ", "America/New_York");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { app } = open();
    const out: string[] = [];
    const int = process.listeners("SIGINT");
    const term = process.listeners("SIGTERM");
    const previous = signal === "SIGINT" ? int : term;
    const appended = { ...entry, question: "Start\u202e\u2800" + "word ".repeat(30) + "→ warden doctor" };
    try {
      app.audit.append(entry);
      app.audit.append(entry);
      const result = runCli(["audit", "tail", "1", ...flags.split(" ")], { ui: display, out: s => out.push(s), err: s => out.push(s) });
      const stop = process.listeners(signal).find(listener => !previous.includes(listener))!;
      try {
        app.audit.append(appended);
        app.audit.append(entry);
        expect(app.audit.after(2, 1).map(row => row.seq)).toEqual([3]);
        vi.advanceTimersByTime(1000);
        const first = out.slice();
        vi.advanceTimersByTime(1000);
        expect(out).toEqual(first);
        if (zone) {
          const output = plain(out);
          expect(output.match(/warden audit tail/g)).toHaveLength(1);
          expect(output).toContain("1 entry · #2 · " + zone);
          expect(output.match(/2026-03-12 \d\d:\d\d/g)).toEqual(Array(3).fill("2026-03-12 " + time));
          expect(output).not.toMatch(/[\u202e\u2800]/);
          for (const line of output.split("\n").filter(line => /word|warden doctor/.test(line))) expect(line).toContain("│ ");
        } else {
          expect(out).toEqual(app.audit.tail(3).map(({ seq, entry }) => JSON.stringify({ seq, ...entry })));
        }
      } finally { stop(signal); }
      expect(await result).toBe(0);
      expect(process.listeners("SIGINT")).toEqual(int);
      expect(process.listeners("SIGTERM")).toEqual(term);
      expect(vi.getTimerCount()).toBe(0);
    } finally { app.close(); vi.useRealTimers(); }
  });

  it("keeps the tail count, NDJSON and verify exit codes", async () => {
    expect(await run("audit tail", pipe)).toEqual([]);
    expect(await run("audit tail", ui)).toEqual(renderAuditTail(ui, []));
    const { app } = open();
    const rows = (() => {
      try {
        for (let i = 0; i < 21; i++) app.audit.append({ ...entry, purpose: "Example " + i });
        return app.audit.tail(21);
      } finally { app.close(); }
    })();
    const records = rows.map(({ seq, entry }) => JSON.stringify({ seq, ...entry }));
    expect(await run("audit tail")).toEqual(records.slice(-20));
    expect(await run("audit tail --json", ui)).toEqual(records.slice(-20));
    expect(await run("audit tail --json 1", ui)).toEqual(records.slice(-1));
    expect(await run("audit tail --json -- 1", ui)).toEqual(records.slice(-1));
    expect(await run("audit tail 2 --json", ui)).toEqual(records.slice(-2));
    expect(await run("audit tail 10000", pipe)).toEqual(records);
    expect(await run("audit tail 2", ui)).toEqual(renderAuditTail(ui, rows.slice(-2)));
    for (const arg of ["0", "-1", "10001", "1.5", "NaN", "1 2", "--json 0", "--json -1", "2 3 --json", "--json --bad", "--json --follow=no", "--bad", "-x", "--utc 0", "--follow -1", "-f 2 3"]) {
      expect(await run("audit tail " + arg, pipe, 1)).toEqual(["The count must be an integer from 1 to 10000."]);
    }
    expect(await run("audit verify", pipe)).toEqual(["ok: the audit chain is intact"]);
    expect(await run("audit verify", ui)).toEqual(renderAuditVerify(ui, { ok: true }));
    vi.spyOn(SqliteAuditLog.prototype, "verify").mockReturnValue({ ok: false, brokenAt: 7, lastVerifiedSeq: 6 });
    expect(await run("audit verify", pipe, 2)).toEqual(["BROKEN at entry 7"]);
    expect(await run("audit verify", ui, 2)).toEqual(renderAuditVerify(ui, { ok: false, brokenAt: 7 }));
  });

  it("uses the terminal only for agent confirmations and prints a raw token exactly once", async () => {
    const added = await run("agent add codex --chat-approval --prompt-wait 30", ui);
    const label = added.findIndex(line => strip(line).includes("Token (shown once, store it now):"));
    expect(added[label + 1]).toMatch(/^wdn_[A-Za-z0-9_-]{43}$/);
    expect(added.filter(line => line.includes("wdn_"))).toHaveLength(1);
    expect(plain(added)).toContain("client approval · chat on · wait 30s");
    const saved = await run("agent add saved --owner-approval --save-token", ui);
    expect(saved).toEqual(renderAgentCreated(ui, { id: "saved", approvalMode: "owner", chatApproval: false, savedPath: join(home, "tokens", "saved") }));
    expect(plain(saved)).not.toContain("wdn_");
    const approval = plain(await run("agent approval codex owner", ui));
    expect(approval).toContain("warden agent approval");
    expect(approval).toMatch(/Agent "codex" uses owner approval\.\n +Reconnect the client\./);
    const rename = plain(await run("agent rename codex new", ui));
    expect(rename).toContain("warden agent rename");
    expect(rename).toContain('Renamed "codex" to "new". The token is unchanged.');
    expect(rename).toContain("Reconnect the client.");
    expect(await run("agent add file --save-token", pipe)).toEqual([`Agent "file" created. Token saved to ${join(home, "tokens", "file")}`]);
    const raw = await run("agent add other", pipe);
    expect(raw).toHaveLength(1);
    expect(raw[0]).toMatch(/^Agent "other" created\. Token \(shown once, store it now\):\nwdn_[A-Za-z0-9_-]{43}$/);
    expect(await run("agent approval other owner", pipe)).toEqual(['Agent "other" uses owner approval. Reconnect the client.']);
    expect(await run("agent rename other last", pipe)).toEqual(['Renamed "other" to "last". The token is unchanged. Reconnect the client.']);
  });
});

describe("the text of a Gmail change", () => {
  const gmail = (subject: string, body: string): OwnerSummary => ({ ...request, operation: { op: "gmail_send_message", args: {} }, items: [{ ...item, resource: GMAIL_REQUEST_ITEM }],
    question: cardText({ headline: "Send a new email.", rows: [{ label: "Subject", value: subject }], blocks: [{ label: "Body", value: body }] }) });
  const views = (value: OwnerSummary, view: Ui) => {
    const parts = approvalDetailParts(view, value);
    return [renderApprovalDetail(view, value), [...parts.fixed, ...parts.body]].map((lines) => lines.map(strip));
  };

  it("keeps repeated spaces, the indentation, tabs and empty lines exactly", () => {
    for (const lines of views(gmail("Two  spaces   here", "def f():\n    return  1\n\n\tone\ttwo  \nend"), ui)) {
      const at = lines.findIndex((line) => line.includes("Send a new email."));
      expect(lines[at]).toBe("  Question   │ Send a new email.");
      const quoted = lines.filter((line) => line.startsWith("             │ "));
      expect(quoted.slice(0, 7)).toEqual(["Subject: Two  spaces   here", "Body:", "| def f():", "|     return  1", "| ", "| \tone\ttwo  ", "| end"].map((line) => `             │ ${line}`));
    }
  });

  it("wraps a long line without a lost character", () => {
    const value = `| ${"word  and\ttab   ".repeat(20)}${"x".repeat(100)}  é日本`;
    const lines = fitExactText(value, 40, 15, "~~");
    expect(lines.length).toBeGreaterThan(5);
    expect(lines.map((line, i) => i ? line.slice(2) : line).join("")).toBe(value);
    for (const line of lines) {
      let column = 15;
      for (const char of line) column += char === "\t" ? 8 - column % 8 : char.codePointAt(0)! > 127 ? 2 : 1;
      expect(column).toBeLessThanOrEqual(55);
    }
  });

  it("removes escape codes and control characters", () => {
    expect(fitExactText("a\x1b[31m  red\x1b[0m\x07\tb\u202ec\x9b", 80, 0)).toEqual(["a  red \tb c "]);
    expect(fitExactText("\x1b]0;title\x07x\x1b[2J", 80, 0).join("")).not.toMatch(/[\x00-\x08\x0a-\x1f\x7f-\x9f]/);
  });

  it("shows a valid draft near the limit with very many line breaks", () => {
    const body = "a\n".repeat(45_000) + "\n".repeat(90_000);
    expect(body).toHaveLength(180_000);
    for (const lines of views(gmail("Long", body), ui)) {
      expect(lines.filter((line) => line === "             │ | a")).toHaveLength(45_000);
      expect(lines.filter((line) => line === "             │ | ")).toHaveLength(90_001);
    }
  });
});
