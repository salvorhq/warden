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

const terminal = (columns: number) => createUi({ stream: { write() {} }, env: { FORCE_COLOR: "3" }, columns });
const date = "2026-03-08T11:00:00Z";
const id = "a".repeat(64);

describe("terminal lists", () => {
  it.each([60, 80])("fits %i cells and cleans data before adding styles", width => {
    const ui = terminal(width);
    const views = [
      renderAgents(ui, [{ id, approval_mode: "owner", chat_approval: false, prompt_wait_s: 150, created_at: date }]),
      renderGoogle(ui, [{ id: "work", path: "api", address: "alex@example.com", status: "unavailable",
        status_detail: "check_required", checked_at: null, calendar: "on", drive: "read" }]),
      renderApprovals(ui, [{ id: "req_a3WT69mgVtZ1", agent: "codex", question: "\x1b[31mAlex\tasked\nabout the next meeting.",
        purpose: "Prepare the agenda for the next project review with the team." }]),
      renderRules(ui, [{ id: 1, agent: "codex", decision: "ask", operation: "read", source: "owner",
        resource: "vault://" + "文".repeat(90), created_by_request: null, created_at: date, note: null }]),
      renderTrust(ui, { granola: true, notion: false, gmail: false }),
      renderServices(ui, [{ source: "Server", status: "ok", detail: "running (pid 42)" },
        { source: "WhatsApp reader", status: "warn", detail: "stopped", fix: "warden service start" }]),
    ];
    for (const lines of views) {
      expect(lines[0]).toBe("");
      expect(lines[1]).toContain("\x1b[1m\x1b[38;2;212;162;89mwarden ");
      expect(strip(lines[2]!)).toMatch(/^  \d/);
      expect(lines.join("\n")).not.toMatch(/\t|\x1b\[31m/);
      for (const line of lines) expect(cells(line), strip(line)).toBeLessThanOrEqual(width);
    }
    const output = strip(views.flat().join("\n"));
    expect(output.match(/文/g)).toHaveLength(90);
    expect(output).toContain("✗ FAIL work");
    expect(output).toContain("· info codex");
    expect(output).toContain("warden approval show req_a3WT69mgVtZ1");
    expect(output).toContain("warden google check work");
    expect(output).toMatch(/✓ ok +Server +running/);
    expect(output).toMatch(/! warn WhatsApp reader +stopped/);
    expect(output).toContain("warden service start");
  });

  it("shows a real next command in gold for each empty list", () => {
    const ui = terminal(60);
    for (const [view, command] of [
      [renderAgents, "warden agent add <id>"], [renderGoogle, "warden google connect <address> --id <id>"],
      [renderApprovals, "warden approval list"], [renderRules, "warden web serve"], [renderServices, "warden setup"],
    ] as const) {
      expect(view(ui, []).join("\n")).toContain(ui.tone("goldLight", command));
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
        records["approval list"] = app.owner.list().map(r => JSON.stringify(r));
        records["rule list"] = [`${rule.id}\towner\tcodex\tvault://work/address\tread\task\t`];
        records["trust show"] = trustLines(config);
      } finally { app.close(); }
      for (const [cmd, expected] of Object.entries(records)) {
        const plain = await read(cmd);
        if (cmd === "trust show") {
          expect(plain.slice(0, 3)).toEqual(expected);
          expect(plain[3]).toMatch(/^Tool changes are strict by default:/);
        } else expect(plain).toEqual(expected);
        expect(await read(cmd, plainUi())).toEqual(plain);
        const rich = await read(cmd, terminal(60));
        expect(strip(rich[1]!)).toBe(`  warden ${cmd}`);
        expect(rich.join("\n")).not.toMatch(/\t|wdn_/);
        for (const line of rich) expect(cells(line)).toBeLessThanOrEqual(60);
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
