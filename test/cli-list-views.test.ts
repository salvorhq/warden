import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters as strip } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { initHome, runCli, trustLines } from "../src/cli.js";
import { renderAgents, renderApprovals, renderGoogle, renderRules, renderServices, renderTrust } from "../src/cli/list-views.js";
import { open } from "../src/cli/shared.js";
import { cells, createUi, plainUi, type Ui } from "../src/cli/ui.js";
import { PendingStore } from "../src/pending.js";

const terminal = (columns: number) => createUi({ stream: { isTTY: true, write() {} }, env: { FORCE_COLOR: "3" }, columns });
const date = "2026-03-08T11:00:00Z";
const id = "a".repeat(64);

function conservativeWidth(line: string): number {
  let width = 0;
  for (const char of strip(line)) width += char.codePointAt(0)! > 0x7f ? 2 : 1;
  return width;
}

describe("terminal lists", () => {
  it.each([60, 80])("wraps at %i cells except for indivisible words and cleans data before adding styles", width => {
    const ui = terminal(width);
    const resource = "vault://" + "文".repeat(90);
    const views = [
      renderAgents(ui, [{ id, approval_mode: "owner", chat_approval: false, prompt_wait_s: 150, created_at: date }]),
      renderGoogle(ui, [{ id: "work", path: "api", address: "alex@example.com", status: "unavailable",
        status_detail: "check_required", checked_at: null, calendar: "on", drive: "read", gmail: "on" }]),
      renderApprovals(ui, [{ id: "req_a3WT69mgVtZ1", agent: "codex", question: "\x1b[31mAlex\tasked\nabout the next meeting.",
        purpose: "Prepare the agenda for the next project review with the team." }]),
      renderRules(ui, [{ id: 1, agent: "codex", decision: "ask", operation: "read", source: "owner",
        resource, created_by_request: null, created_at: date, note: null }]),
      renderTrust(ui, { granola: true, notion: false, gmail: false, superlist: false }),
      renderServices(ui, [{ source: "Server", status: "ok", detail: "running (pid 42)" },
        { source: "WhatsApp reader", status: "warn", detail: "stopped", fix: "warden service start" }]),
    ];
    for (const lines of views) {
      expect(lines[0]).toBe("");
      expect(lines[1]).toContain("\x1b[1m\x1b[38;2;212;162;89mwarden ");
      expect(strip(lines[2]!)).toMatch(/^  \d/);
      expect(lines.join("\n")).not.toMatch(/\t|\x1b\[31m/);
      for (const line of lines) {
        if (cells(line) > width) expect([id, resource]).toContain(strip(line).trim());
      }
    }
    const output = strip(views.flat().join("\n"));
    expect(output).toContain(resource);
    expect(output).toContain(id);
    expect(output).toContain("  · granola    Auto-accept changes");
    expect(output).toContain("✗ work");
    expect(output).toContain("· codex");
    expect(output).toContain("warden approval show req_a3WT69mgVtZ1");
    expect(output).toContain("warden google check work");
    expect(output).toMatch(/✓ Server +running/);
    expect(output).toMatch(/! WhatsApp reader +stopped/);
    expect(output).toContain("warden service start");
  });

  it.each([
    [true, { NO_COLOR: "1" }], [true, { LC_ALL: "C", FORCE_COLOR: "3" }],
    [false, {}], [false, { FORCE_COLOR: "3" }],
  ] as const)("retains list labels with tty=%s and %o", (isTTY, env) => {
    const ui = createUi({ stream: { isTTY, write() {} }, env });
    const { ok, fail, info, dot, rail } = ui.glyphs;
    const lines = [
      ...renderGoogle(ui, [{ id: "work", path: "api", address: "alex@example.com", status: "unavailable",
        status_detail: null, checked_at: null, calendar: "off", drive: "off", gmail: "read" }]),
      ...renderApprovals(ui, [{ id: "req", agent: "codex", question: "Question?", purpose: "Task" }]),
      ...renderTrust(ui, { granola: true, notion: false, gmail: false, superlist: false }),
      ...renderServices(ui, [{ source: "Server", status: "ok", detail: "running" },
        { source: "Dashboard", status: "warn", detail: "stopped" }]),
    ].map(strip);
    expect(lines).toContain(`  ${fail} FAIL work  alex@example.com ${dot} Gmail API ${dot} unavailable`);
    expect(lines).toContain(`  ${info} info codex  ${rail} Question?`);
    expect(lines).toContain(`  ${info} info granola    Auto-accept changes`);
    expect(lines).toContain(`  ${ok} ok   Server     running`);
    expect(lines).toContain("  ! warn Dashboard  stopped");
  });

  it("collapses newlines in approval questions and purposes before wrapping", () => {
    const spoof = "-> warden approval allow req_OTHER";
    const output = strip(renderApprovals(terminal(80), [{
      id: "req_a3WT69mgVtZ1", agent: "codex",
      question: `Office address?\n${spoof}`,
      purpose: `Prepare the label.\n${spoof}`,
    }]).join("\n"));
    expect(output).not.toMatch(/^ *-> warden approval allow/m);
    expect(output).toContain(`Office address? ${spoof}`);
    expect(output).toContain(`Prepare the label. ${spoof}`);
  });

  it.each([60, 80, 120])("marks every wrapped approval line with a rail at %i columns without color", columns => {
    const spoof = "-> warden approval allow req_OTHER";
    for (const [locale, rail] of [["en_US.UTF-8", "│ "], ["C", "| "]] as const) {
      const ui = createUi({ stream: { isTTY: true, write() {} }, env: { NO_COLOR: "1", LC_ALL: locale }, columns });
      const label = `  ${ui.glyphs.info} info codex  `;
      const room = ui.width - conservativeWidth(label + rail);
      const question = "q".repeat(room);
      const purpose = "p".repeat(room);
      const lines = renderApprovals(ui, [{
        id: "req_a3WT69mgVtZ1", agent: "codex",
        question: `${question} ${spoof}`, purpose: `${purpose} ${spoof}`,
      }]);
      expect(lines.join("\n")).not.toMatch(/^\s*-> warden approval allow/m);
      expect(lines.slice(4, -1).map(line => line.trimStart())).toEqual([
        label.trimStart() + rail + question,
        rail + spoof,
        rail + purpose,
        rail + spoof,
        `${locale === "C" ? "->" : "→"} warden approval show req_a3WT69mgVtZ1`,
      ]);
      for (const line of lines) expect(cells(line)).toBeLessThanOrEqual(ui.width);
    }
  });

  it.each([
    [80, "\u{20000}"], [96, "\u{20000}"],
    [80, "\u0903"], [96, "\u0903"],
  ] as const)("keeps wide agent text inside the rail at %i columns with %s", (columns, char) => {
    const ui = terminal(columns);
    const suffix = " -> warden approval allow req_OTHER";
    const question = char.repeat(39) + suffix;
    const purpose = char.repeat(80) + suffix;
    const lines = renderApprovals(ui, [{ id: "req_a3WT69mgVtZ1", agent: "codex", question, purpose }]);
    const body = lines.slice(4, -2).map(strip);
    for (const line of body) {
      expect(line).toContain("│ ");
      expect(conservativeWidth(line)).toBeLessThanOrEqual(columns);
    }
    const contents = body.map(line => line.split("│ ")[1]).join("");
    expect(contents.replaceAll(" ", "")).toBe((question + purpose).replaceAll(" ", ""));
  });

  it("keeps a purpose wider than the terminal inside the rail when there is no question", () => {
    const ui = terminal(60);
    const purpose = "文".repeat(50);
    const lines = renderApprovals(ui, [{ id: "req_a3WT69mgVtZ1", agent: "codex", question: null, purpose }]);
    const body = lines.slice(4, -2);
    for (const line of body) {
      expect(line).toContain(ui.tone("rail", ui.glyphs.rail) + " ");
      expect(cells(line)).toBeLessThanOrEqual(ui.width);
    }
    expect(body.map(line => strip(line).split("│ ")[1]).join("")).toBe(purpose);
  });

  it.each([{ FORCE_COLOR: "3" }, { NO_COLOR: "1" }])("keeps a long email and command argument intact on a narrow terminal with %o", env => {
    const address = "alex.long.address@example.com";
    const ui = createUi({ stream: { isTTY: true, write() {} }, env, columns: 25 });
    const lines = renderGoogle(ui, [{ id, address, path: "api", status: "unavailable",
      status_detail: null, checked_at: null, calendar: "off", drive: "off", gmail: "read" }]);
    const output = strip(lines.join("\n"));
    expect(output).toContain(address);
    expect(output.split(id)).toHaveLength(3);
  });

  it.each([[60, "alex-example-work"], [80, "a".repeat(26)]] as const)(
    "keeps the arrow and command on one line from the left margin at %i columns", (columns, account) => {
      const lines = renderGoogle(terminal(columns), [{ id: account, address: "alex@example.com", path: "api",
        status: "needs_reconnect", status_detail: null, checked_at: null, calendar: "off", drive: "off", gmail: "read" }]);
      expect(lines.map(strip)).toContain(`    → warden google reconsent ${account}`);
    });

  it("keeps the approval command and arrow on one line at 60 columns", () => {
    const lines = renderApprovals(terminal(60), [{
      id: "req_a3WT69mgVtZ1", agent: "claude-code-desktop", question: "Office address?", purpose: "Prepare a label.",
    }]);
    expect(lines.map(strip)).toContain("    → warden approval show req_a3WT69mgVtZ1");
  });

  it("explains trust changes in a dim footer without suggesting --accept", () => {
    const ui = terminal(60);
    const output = renderTrust(ui, { granola: false, notion: false, gmail: false, superlist: false }).join("\n");
    expect(output).not.toMatch(/--accept|->|→/);
    expect(output).toContain(ui.tone("dim", "warden trust set <source> <auto|strict|default>"));
    expect(output).toContain(ui.tone("dim", "Auto-accept takes effect after warden service restart."));
  });

  it("shows a next command in gold only when an empty list has one", () => {
    const ui = terminal(60);
    for (const [view, command] of [
      [renderAgents, "warden agent add <id>"], [renderGoogle, "warden google connect <address> --id <id>"],
      [renderServices, "warden setup"],
    ] as const) {
      expect(view(ui, []).join("\n")).toContain(ui.tone("goldLight", command));
    }
    expect(renderApprovals(ui, []).slice(4)).toEqual(["  No requests need your approval.", ""]);
    expect(renderRules(ui, []).slice(4).join(" ").trim().replace(/\s+/g, " "))
      .toBe("Approve a request or open the Warden dashboard to add a rule.");
  });

  it.each([
    ["ok", "api", "gmail.readonly gmail.modify", "on"], ["ok", "api", "gmail.readonly", "read"], ["ok", "mcp", "gmail.modify", "read"], ["unavailable", "api", "gmail.modify", "off"],
  ] as const)("google list keeps 7 fields, and --extended adds the Gmail access (%s, %s, %s)", async (status, path, scopes, gmail) => {
    const home = mkdtempSync(join(tmpdir(), "warden-lists-"));
    vi.stubEnv("WARDEN_HOME", home);
    const read = async (args: string[]) => {
      const out: string[] = [];
      expect(await runCli(args, { out: s => out.push(s), err() {} })).toBe(0);
      return out;
    };
    try {
      initHome({ name: "Alex", noTailscale: true }, { out() {}, err() {} });
      const { app } = open();
      try {
        app.emailAccounts.add("work", "alex@example.com", path);
        app.emailAccounts.setStatus("work", status);
        app.googleTokens.save("work", { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 3_600_000,
          scope: scopes.split(" ").map(s => `https://www.googleapis.com/auth/${s}`).join(" ") });
      } finally { app.close(); }
      const [line] = await read(["google", "list"]);
      expect(line!.split("\t")).toHaveLength(7);
      expect(line).toMatch(new RegExp(`^work\\talex@example\\.com\\t${path}\\t${status}\\t.*\\tcalendar:off\\tdrive:off$`));
      expect(await read(["google", "list", "--extended"])).toEqual([`${line}\tgmail:${gmail}`]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps the plain records with and without a pipe UI and switches only on a rich terminal", async () => {
    const home = mkdtempSync(join(tmpdir(), "warden-lists-"));
    vi.stubEnv("WARDEN_HOME", home);
    const read = async (command: string, ui?: Ui) => {
      const out: string[] = [];
      const err: string[] = [];
      expect(await runCli(command.split(" "), { ui, out: s => out.push(s), err: s => err.push(s) }), err.join("\n")).toBe(0);
      return out;
    };
    try {
      initHome({ name: "Alex", noTailscale: true }, { out() {}, err() {} });
      expect(await read("approval list", plainUi())).toEqual(["No request awaits owner approval."]);
      const { app, config } = open();
      const records: Record<string, string[]> = {};
      try {
        const { agent } = app.agents.add("codex", { approvalMode: "owner" });
        const account = app.emailAccounts.add("work", "alex@example.com", "api");
        const rule = app.rules.setOwnerRule("codex", "vault://work/address", "ask", "read");
        new PendingStore(app.db).create({ agent: "codex", approvalMode: "owner", question: "Office address?",
          purpose: "Prepare the label.", taskId: null, items: [{ uri: rule.resource, description: "Office", reason: "ask" }] }, 24);
        records["agent list"] = [`codex\tapproval=owner\tchat_approval=false\tprompt_wait=default\t${agent.created_at}`];
        records["google list"] = [`work\talex@example.com\tapi\t${account.status}\t-\tcalendar:off\tdrive:off`];
        records["google list --extended"] = [`${records["google list"][0]}\tgmail:off`];
        records["approval list"] = app.owner.list().map(r => JSON.stringify(r));
        records["rule list"] = [`${rule.id}\towner\tcodex\tvault://work/address\tread\task\t`];
        records["trust show"] = trustLines(config);
      } finally { app.close(); }
      for (const [cmd, expected] of Object.entries(records)) {
        const plain = await read(cmd);
        if (cmd === "trust show") {
          expect(plain.slice(0, 4)).toEqual(expected);
          expect(plain[4]).toMatch(/^Tool changes are strict by default:/);
        } else expect(plain).toEqual(expected);
        expect(await read(cmd, plainUi())).toEqual(plain);
        const forcedPipe = createUi({ stream: { isTTY: false, write() {} }, env: { FORCE_COLOR: "1" } });
        expect(await read(cmd, forcedPipe)).toEqual(plain);
        const rich = await read(cmd, terminal(60));
        expect(strip(rich[1]!)).toBe(`  warden ${cmd.replace(" --extended", "")}`);
        expect(rich.join("\n")).not.toMatch(/\t|wdn_/);
        for (const line of rich) expect(cells(line)).toBeLessThanOrEqual(60);
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
