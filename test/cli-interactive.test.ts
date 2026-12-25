import { existsSync, mkdirSync, writeFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OwnerSummary } from "../src/application/connector.js";
import { OwnerDecisionError } from "../src/application/lifecycle.js";
import { initHome, runCli } from "../src/cli.js";
import { pickApproval } from "../src/cli/approve-interactive.js";
import { renderApprovalDetail } from "../src/cli/detail-views.js";
import { agentCells } from "../src/cli/list-views.js";
import { open, type IO } from "../src/cli/shared.js";
import { createUi } from "../src/cli/ui.js";
import { PendingStore } from "../src/pending.js";
import { paths } from "../src/setup/paths.js";
import { FakeTerminal, KEY, type Answer } from "./helpers/terminal.js";

const { down, up, enter, cancel, back } = KEY;
const esc = "\x1b";
const env = { TERM: "xterm-256color", LC_ALL: "en_US.UTF-8" };
function tty(answers: Answer[], settings: Record<string, string> = env, delay?: (key: string, next: string) => number) {
  const screen = new FakeTerminal(answers, delay);
  const ui = createUi({ stream: screen, env: settings });
  const errors: string[] = [];
  const io = { ui, in: screen.input, out: (s: string) => screen.write(s + "\n"), err: (s: string) => errors.push(s) };
  return { screen, ui, input: screen.input, io, errors };
}

function pickerTty(answers: Answer[], settings: Record<string, string> = env) {
  // Keep split escape sequences together. Give each decision key time on its own.
  return tty(answers, settings, (key, next) => /[adyY]/.test(key + next) ? 180 : 0);
}

function restored(screen: FakeTerminal) {
  expect(screen.raw).toBe(false);
  expect(screen.left).toEqual([]);
  for (const event of ["data", "end", "close", "error", "resize"]) expect(screen.listenerCount(event)).toBe(0);
  expect(screen.written).toContain("\x1b[?1049h\x1b[?25l\x1b[?2004h");
  expect(screen.written.endsWith("\x1b[?2004l\x1b[?1049l\x1b[?25h")).toBe(true);
}

const request = (id: string): OwnerSummary => ({
  id, agent: "codex", approval_mode: "owner", question: "Office address?", purpose: "Prepare a label.",
  task_id: null, operation: null, created_at: "2026-03-12T13:00:00Z", expires_at: "2026-03-12T14:30:00Z",
  items: [{ resource: "vault://work/address", state: "pending", description: "Office address", reason: "Ask", count: null }],
});

function queue(...ids: string[]) {
  const rows = ids.map(request);
  return {
    rows, list: vi.fn(() => [...rows]), show: vi.fn((id: string) => rows.find(r => r.id === id)!),
    decide: vi.fn((id: string, answer: string) => {
      rows.splice(rows.findIndex(r => r.id === id), 1);
      return { changed: 1, denied: Number(answer === "deny") };
    }),
  };
}

describe("approval picker", () => {
  it("moves in both directions, inspects, refreshes, allows and clamps the cursor before denial", async () => {
    const t = pickerTty([{ see: "Pending approvals (2)", keys: [down, up, down, enter, "r", "a", "y", "d", "q"] }]);
    const owner = queue("one", "two");
    expect(await pickApproval(t, owner)).toBe(0);
    expect(owner.show.mock.calls).toEqual([["two"], ["two"]]);
    expect(owner.list).toHaveBeenCalledTimes(4);
    expect(owner.decide.mock.calls).toEqual([["two", "allow_once"], ["one", "deny"]]);
    expect(renderApprovalDetail(t.ui, request("two")).join("\n")).toContain("warden approval allow two");
    expect(t.screen.text).not.toContain("warden approval allow two");
    expect(t.screen.text).toContain("Allow this request once? [y/N]");
    for (const s of ["→ two", "03-12 14:30 UTC", "Allowed 1 item", "Denied 1 item", "No pending approval requests."]) expect(t.screen.text).toContain(s);
    restored(t.screen);
  });

  it.each([back, esc, "b"])("returns from details with %j, then opens detail with a and confirms with y", async key => {
    const t = pickerTty([{ see: "Enter inspect", keys: [enter, key] }, { see: "Enter inspect", keys: ["a", "a", "y", "d", esc] }]);
    const owner = queue("one", "two");
    await pickApproval(t, owner);
    expect(owner.decide.mock.calls).toEqual([["one", "allow_once"], ["two", "deny"]]);
    restored(t.screen);
  });

  it.each(["q", esc, cancel, KEY.eof])("leaves an empty list with %j", async key => {
    const t = pickerTty([{ see: "No pending approval requests.", keys: ["r", key] }]);
    const owner = queue();
    expect(await pickApproval(t, owner)).toBe(key === cancel ? 130 : 0);
    expect(owner.list).toHaveBeenCalledTimes(2);
    restored(t.screen);
  });

  it("recovers after a failed list, missing request, expired item and lost decision race", async () => {
    const t = pickerTty([{ see: "Press r", keys: ["r", enter, enter, "d", "a", "d", "q"] }]);
    const owner = queue("one");
    const fail = () => { throw new Error("\x1b[2Jprivate error\u202e"); };
    owner.list.mockImplementationOnce(fail);
    owner.show.mockImplementationOnce(fail).mockReturnValueOnce({ ...request("one"), items: [] });
    owner.decide.mockImplementationOnce(fail);
    await pickApproval(t, owner);
    expect(t.screen.text.match(/expired/g)).toHaveLength(1);
    expect(t.screen.text).toContain("Could not load this request");
    expect(t.screen.text).toContain("Could not save the decision");
    expect(t.screen.written).not.toMatch(/private error|\u202e/);
    expect(t.screen.text).toContain("Denied 1 item");
    restored(t.screen);
  });

  it("keeps the ID on refresh and leaves details if the request disappears", async () => {
    const owner = queue("one", "two");
    owner.list.mockReturnValueOnce([...owner.rows]).mockReturnValueOnce([...owner.rows].reverse()).mockReturnValueOnce([request("one")]);
    const t = pickerTty([{ see: "Enter inspect", keys: [down, "r", enter, "r", "d", "q"] }]);
    await pickApproval(t, owner);
    expect(owner.show).toHaveBeenCalledWith("two");
    expect(t.screen.text).toContain("expired");
    expect(owner.decide).toHaveBeenCalledWith("one", "deny");
  });

  it("cleans all fields, keeps original IDs for decisions and uses ASCII without control codes", async () => {
    const bad = "\x1b[31mA\x1b[0m\x00\u202e\u200b\u2028\u2029\u2800\u3164" + "文🚀\u{20000}".repeat(50);
    const owner = queue(bad);
    Object.assign(owner.rows[0]!, { agent: bad, question: bad, operation: { op: bad, args: { subject: bad, sender: bad } } });
    const t = pickerTty([{ see: "Enter inspect", keys: [enter, "d", "q"] }], { TERM: "dumb" });
    await pickApproval(t, owner);
    expect(owner.decide).toHaveBeenCalledWith(bad, "deny");
    expect(t.screen.written).toContain("-> A");
    expect(t.screen.written).not.toMatch(/[\x00\x1b\p{Cf}\p{Zl}\p{Zp}\u2800\u3164]/u);
    for (const line of t.screen.text.split("\n")) expect(agentCells(line), line).toBeLessThanOrEqual(80);
    expect(t.screen.raw).toBe(false);
  });

  it("decodes a split arrow and several keys in one chunk", async () => {
    const t = pickerTty([{ see: "Enter inspect", keys: [esc, "[1;", "5B\ray", "a", "y", "q"] }]);
    const owner = queue("one", "two");
    await pickApproval(t, owner);
    expect(owner.decide.mock.calls).toEqual([["two", "allow_once"]]);
    restored(t.screen);
  });

  it.each([["NO_COLOR", "1"], ["TERM", "dumb"]])("requires a fresh deny key after an unbracketed paste with %s=%s", async (name, value) => {
    const owner = queue(...Array.from({ length: 42 }, (_, i) => "r" + i));
    const t = tty([], { [name]: value });
    const done = pickApproval(t, owner);
    expect(t.screen.text).not.toContain("r41");
    t.screen.emit("data", "kind regards");
    await wait(190);
    expect(owner.decide).not.toHaveBeenCalled();
    expect(t.screen.text).toContain("r41");
    t.screen.emit("data", "d");
    await wait(190);
    t.screen.emit("data", "q");
    expect(await done).toBe(0);
    expect(owner.decide.mock.calls).toEqual([["r41", "deny"]]);
  });

  it.each([
    ["long text", ["k" + "kind regards and ".repeat(100), "kind regards and ".repeat(100), "d"]],
    ["split text", ["kin", "d regards"]],
    ["a final deny key", ["kin", "d"]],
    ["a deny key before text", ["d", "ear sir"]],
    ["an allow paste", ["a".repeat(1500), "a".repeat(500), "y".repeat(3000)]],
  ] as const)("discards %s across reads", async (_, chunks) => {
    const owner = queue(...Array.from({ length: 42 }, (_, i) => "r" + i));
    const t = tty([], { NO_COLOR: "1" });
    const done = pickApproval(t, owner);
    for (const chunk of chunks) {
      t.screen.emit("data", chunk);
      await wait(80);
    }
    await wait(190);
    t.screen.emit("data", "q");
    expect(await done).toBe(0);
    expect(owner.show).not.toHaveBeenCalled();
    expect(owner.decide).not.toHaveBeenCalled();
    expect(t.screen.raw).toBe(false);
  });

  it.each(["y", "Y"])("drops a split yes at confirmation that starts with %s", async key => {
    const owner = queue("one");
    const t = tty([]);
    const done = pickApproval(t, owner);
    for (const press of ["a", "a"]) {
      t.screen.emit("data", press);
      await wait(190);
    }
    expect(t.screen.text).toContain("Allow this request once?");
    t.screen.emit("data", key);
    await wait(80);
    t.screen.emit("data", "es please");
    await wait(190);
    t.screen.emit("data", "q");
    expect(await done).toBe(0);
    expect(owner.decide).not.toHaveBeenCalled();
    restored(t.screen);
  });

  it.each([cancel, esc])("handles %j during the quiet period", async key => {
    const owner = queue("one");
    const t = tty([]);
    const done = pickApproval(t, owner);
    t.screen.emit("data", "d");
    await wait(30);
    t.screen.emit("data", key);
    expect(await done).toBe(key === cancel ? 130 : 0);
    expect(owner.decide).not.toHaveBeenCalled();
    restored(t.screen);
  });

  it("ignores a buffered allow key after a move and a buffered yes at confirmation", async () => {
    const owner = queue("one");
    const t = pickerTty([{ see: "Enter inspect", keys: [enter, "ja", "y", "a", "\x1b[200~text\x1b[201~y", "n", "q"] }]);
    await pickApproval(t, owner);
    expect(owner.decide).not.toHaveBeenCalled();
    restored(t.screen);
  });

  it("ignores a deny key queued in the stream before the move appears", async () => {
    const owner = queue("one", "two");
    const { ui, screen } = tty([]);
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: (on: boolean) => screen.setRawMode(on) });
    const done = pickApproval({ ui, input }, owner);
    input.write("j");
    input.write("d");
    await new Promise(resolve => setImmediate(resolve));
    input.end("q");
    expect(await done).toBe(0);
    expect(owner.decide).not.toHaveBeenCalled();
    restored(screen);
  });

  it("requires a fresh key for each view and cancels confirmation on any other key", async () => {
    const owner = queue("one", "two");
    const t = pickerTty([
      { see: "Enter inspect", keys: ["aay", "a"] },
      { see: "vault://work/address", keys: ["ay", "a"] },
      { see: "Allow this request once?", keys: ["d", "y", "a"] },
      { see: "Allow this request once?", keys: ["y", "q"] },
    ]);
    await pickApproval(t, owner);
    expect(owner.show.mock.calls).toEqual([["one"]]);
    expect(owner.decide.mock.calls).toEqual([["one", "allow_once"]]);
    restored(t.screen);
  });

  it.each(["aaa", "a bad day", "\x1b[200~aaa\x1b[201~", "ddd", "aayd"])("rejects a yes followed by %j in the same write", async burst => {
    const owner = queue("one", "two", "three");
    const t = pickerTty([{ see: "Enter inspect", keys: ["a", "a", "y" + burst, "q"] }]);
    await pickApproval(t, owner);
    expect(owner.show.mock.calls).toEqual([["one"]]);
    expect(owner.decide).not.toHaveBeenCalled();
    restored(t.screen);
  });

  it("rejects a deny key with more input queued in the stream", async () => {
    const owner = queue("one", "two");
    const { ui, screen } = tty([]);
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: (on: boolean) => screen.setRawMode(on) });
    const done = pickApproval({ ui, input }, owner);
    input.write("d");
    input.write("a");
    input.write("a");
    input.write("y");
    await wait(190);
    input.end("q");
    expect(await done).toBe(0);
    expect(owner.show).not.toHaveBeenCalled();
    expect(owner.decide).not.toHaveBeenCalled();
    restored(screen);
  });

  it("ignores a bracketed yes at confirmation", async () => {
    const owner = queue("one");
    const t = pickerTty([{ see: "Enter inspect", keys: ["a", "a", "\x1b[200~y\x1b[201~", "n", "q"] }]);
    await pickApproval(t, owner);
    expect(owner.decide).not.toHaveBeenCalled();
    restored(t.screen);
  });

  it("ignores split pastes and held deny keys across reads", async () => {
    const owner = queue("one", "two", "three");
    const t = pickerTty([{ see: "Enter inspect", keys: [
      "\x1b[20", "0~a bad day\rddd", "\x1b[20", "1~", "d\x1b[200~", "d", "d\x1b[201~", "d", "d", "q",
    ] }]);
    await pickApproval(t, owner);
    expect(owner.show).not.toHaveBeenCalled();
    expect(owner.decide.mock.calls).toEqual([["one", "deny"]]);
    restored(t.screen);
  });

  it("handles split SS3 and CSI keys without quitting", async () => {
    const owner = queue("one", "two", "three");
    const t = pickerTty([{ see: "Enter inspect", keys: [esc, "O", "B", esc, "[1;", "5", "B", "d", "q"] }]);
    await pickApproval(t, owner);
    expect(owner.decide.mock.calls).toEqual([["three", "deny"]]);
    restored(t.screen);
  });

  it("scrolls both views and keeps the request in view on resize", async () => {
    const owner = queue(...Array.from({ length: 42 }, (_, i) => "req" + i));
    for (const r of owner.rows) {
      r.items = Array.from({ length: 12 }, (_, i) => ({ ...r.items[0]!, resource: "vault://item/" + i }));
    }
    const t = tty([]);
    const done = pickApproval(t, owner);
    const frame = () => stripVTControlCharacters(t.screen.written.split("\x1b[2J\x1b[H").at(-1)!);
    const press = async (value: string) => {
      t.screen.emit("data", value);
      await new Promise(resolve => setImmediate(resolve));
    };
    expect(frame()).toContain("Requests 1-19 of 42");
    await press("\x1b[6~");
    expect(frame()).toContain("→ req19");
    await press("\x1b[5~");
    await press(enter);
    expect(frame()).toContain("Lines 1-");
    for (const key of [down, "j", "k", up, "\x1b[6~", "\x1b[6~"]) {
      await press(key);
      expect(frame().split("\n").length).toBeLessThanOrEqual(24);
      for (const part of ["approval show", "codex", "req0", "Office address?", "Up/Down scroll"]) expect(frame()).toContain(part);
    }
    expect(frame()).toContain("vault://item/11");
    await press("\x1b[5~");
    expect(frame()).not.toContain("vault://item/11");
    Object.assign(t.screen, { rows: 16, columns: 48 });
    t.screen.emit("resize");
    expect(frame().split("\n")).toHaveLength(16);
    for (const line of frame().split("\n")) expect(line.length).toBeLessThanOrEqual(48);
    expect(frame()).toContain("Office address?");
    await press("q");
    expect(await done).toBe(0);
    restored(t.screen);
  });

  it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("restores the picker on %s", async signal => {
    const other = () => {};
    process.on(signal, other);
    const before = process.listenerCount(signal);
    try {
      const t = tty([]);
      const done = pickApproval(t, queue("one"));
      expect(t.screen.raw).toBe(true);
      process.emit(signal, signal);
      expect(await done).toBe(130);
      expect(process.listenerCount(signal)).toBe(before);
      restored(t.screen);
    } finally { process.off(signal, other); }
  });

  it.each([
    ["not_found", "no longer exists"], ["answered", "expired"], ["changed", "changed"], ["refused", "refused"],
    ["SQLITE_BUSY", "database is busy"], ["SQLITE_LOCKED", "database is busy"], ["audit", "audit log"],
  ] as const)("gives a safe error for %s", async (code, expected) => {
    const owner = queue("one");
    owner.decide.mockImplementationOnce(() => {
      if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" || code === "audit") throw Object.assign(new Error("private"), { code });
      throw new OwnerDecisionError(code, "private");
    });
    const t = pickerTty([{ see: "Enter inspect", keys: ["d", "q"] }]);
    await pickApproval(t, owner);
    expect(t.screen.text).toContain(expected);
    expect(t.screen.text).not.toContain("private");
    if (code !== "answered") expect(t.screen.text).not.toContain("expired");
  });

  it("offers denial for unreadable requests without showing their question", async () => {
    const t = pickerTty([{ see: "Deny only", keys: ["a", enter, "d", "q"] }]);
    const owner = queue("one");
    owner.rows[0]!.unreadable = true;
    await pickApproval(t, owner);
    expect(owner.decide.mock.calls).toEqual([["one", "deny"]]);
    expect(t.screen.text).not.toContain("Office address?");
  });

  it("restores the terminal even if a redraw fails", async () => {
    const t = pickerTty([{ see: "Enter inspect", keys: [enter] }]);
    const write = t.ui.write;
    t.ui.write = chunk => { if (chunk.includes("approval show")) throw new Error("EPIPE"); write(chunk); };
    await expect(pickApproval(t, queue("one"))).rejects.toThrow("EPIPE");
    restored(t.screen);
  });
});

describe("interactive command dispatch", () => {
  const quiet: IO = { out() {}, err() {} };
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "warden-interactive-"));
    vi.stubEnv("WARDEN_HOME", home);
    initHome({ name: "Alex", noTailscale: true }, quiet);
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

  it.each(["approve", "approval"])("opens the owner queue with %s", async cmd => {
    await runCli(["agent", "add", "demo", "--owner-approval"], quiet);
    const { app } = open();
    const id = new PendingStore(app.db).create({ agent: "demo", approvalMode: "owner", question: "Address?",
      purpose: "Label", taskId: null, items: [{ uri: "vault://work/address", description: "Office", reason: "ask" }] }, 24).id;
    app.close();
    const t = pickerTty([{ see: "Pending approvals (1)", keys: [enter, "d", "q"] }]);
    expect(await runCli([cmd], t.io)).toBe(0);
    restored(t.screen);
    expect(t.screen.text).toContain(id);
    expect(t.screen.text).toContain("Denied 1 item");
    const again = open();
    try { expect(again.app.owner.list()).toEqual([]); } finally { again.app.close(); }
  });

  it("requires both TTYs and keeps the original errors for approval and agent add", async () => {
    const t = tty([]);
    t.screen.isTTY = false;
    for (const [command, label] of [["approve", "warden approval deny <id>"], ["connect", "warden whatsapp enable"]] as const) {
      expect(await runCli([command], t.io)).toBe(1);
      expect(t.errors.at(-1)).toContain("requires a terminal");
      expect(t.errors.at(-1)).toContain(label);
      expect(await runCli([command], { ...t.io, ui: undefined })).toBe(1);
    }
    expect(await runCli(["approval"], t.io)).toBe(1);
    expect(t.errors).toContain("Unknown command: warden approval");
    expect(await runCli(["agent", "add"], t.io)).toBe(1);
    expect(t.errors).toContain("agent add needs one <id>");
    expect(t.screen.written).toBe("");
  });

  it("offers a free ID and saves the owner's token privately with the preset config", async () => {
    await runCli(["agent", "add", "codex"], quiet);
    const t = tty([
      { see: "Choose an agent", keys: [down, enter] }, { see: "codex-2", keys: [enter] },
      { see: "Choose the approval mode", keys: [down, enter] }, { see: "Save the token", keys: [enter] },
    ]);
    expect(await runCli(["agent", "add"], t.io)).toBe(0);
    expect(t.screen.raw).toBe(false);
    expect(t.screen.text).not.toContain("wdn_");
    expect(t.screen.text).toContain("Created agent codex-2");
    expect(t.screen.text).toContain("[mcp_servers.warden]");
    const shell = t.screen.text.replace(/\\\n */g, "").replaceAll("''", "");
    expect(shell).toContain("WARDEN_HOME='" + home + "' warden token show codex-2 --print");
    expect(statSync(paths.agentToken("codex-2")).mode & 0o777).toBe(0o600);
    const { app } = open();
    try { expect(app.agents.get("codex-2")?.approval_mode).toBe("owner"); } finally { app.close(); }
  });

  it("checks a saved token before mode selection and offers a free ID", async () => {
    const path = paths.agentToken("codex");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "placeholder");
    const t = tty([
      { see: "Choose an agent", keys: [down, enter] }, { see: "codex-2", keys: ["codex", enter] },
      { see: "A saved token file already exists", keys: [enter] }, { see: "codex-2", keys: [enter] },
      { see: "Choose the approval mode", keys: [enter] }, { see: "Save the token", keys: [enter] },
    ]);
    expect(await runCli(["agent", "add"], t.io)).toBe(0);
    expect(t.screen.text).toContain("Created agent codex-2");
    expect(statSync(path).size).toBe("placeholder".length);
    expect(existsSync(paths.agentToken("codex-2"))).toBe(true);
  });

  it("rejects empty, reserved, invalid and duplicate custom IDs and displays the token once", async () => {
    await runCli(["agent", "add", "taken"], quiet);
    const t = tty([
      { see: "Choose an agent", keys: [up, enter] }, { see: "Agent ID", keys: [enter] },
      { see: "Enter a value", keys: ["web", enter] }, { see: "reserved", keys: ["\x15bad\u202e", enter] },
      { see: "Use 1 to 64", keys: ["\x15taken", enter] }, { see: "already exists", keys: ["\x15custom-test", enter] },
      { see: "Choose the approval mode", keys: [enter] }, { see: "Save the token", keys: [down, enter] },
    ]);
    expect(await runCli(["agent", "add"], t.io)).toBe(0);
    expect(t.screen.text).toContain("Created agent custom-test");
    expect(t.screen.text).toContain("client approval");
    expect(t.screen.text).toContain("Bearer <token>");
    expect(t.screen.text).not.toMatch(/warden token show|\u202e/);
    expect(t.screen.text.match(/wdn_[\w-]{43}/g)?.length).toBe(1);
    expect(existsSync(paths.agentToken("custom-test"))).toBe(false);
  });

  it.each([cancel, esc, KEY.eof])("cancels the wizard with %j before it creates an agent", async key => {
    const t = tty([{ see: "Choose an agent", keys: [key] }]);
    expect(await runCli(["agent", "add"], t.io)).toBe(130);
    expect(t.screen.raw).toBe(false);
    expect(t.screen.text).toContain("Stopped");
    const { app } = open();
    try { expect(app.agents.list()).toEqual([]); } finally { app.close(); }
  });

  it("keeps long IDs intact in a shell command at 80 columns without color", async () => {
    const id = "a".repeat(64);
    const t = tty([{ see: "Choose an agent", keys: ["2\n" + id + "\n1\ny\n"] }], { NO_COLOR: "1" });
    expect(await runCli(["agent", "add"], t.io)).toBe(0);
    expect(t.screen.written).not.toContain("\x1b");
    expect(t.screen.text.replace(/\\\n +/g, "")).toContain("warden token show " + id + " --print");
    for (const line of t.screen.text.split("\n")) expect(line.length, line).toBeLessThanOrEqual(80);
  });

  it("keeps the scripted flag path even with a terminal", async () => {
    const t = tty([]);
    expect(await runCli(["agent", "add", "demo", "--owner-approval", "--save-token"], t.io)).toBe(0);
    expect(t.screen.text).toContain("owner approval");
    expect(t.screen.text).not.toMatch(/Choose an agent|wdn_/);
    expect(await runCli(["agent", "add", "--save-token"], t.io)).toBe(1);
    expect(t.errors).toContain("agent add needs one <id>");
  });
});
