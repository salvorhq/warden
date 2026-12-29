#!/usr/bin/env node
// Print the terminal screens of Warden with fictional data, for screenshots and design review.
//
//   npm run build
//   node scripts/preview-cli.mjs setup --columns 80
//   node scripts/preview-cli.mjs <setup|doctor|help|lists|status|details|audit|approve|connect|all> [--columns 80] [--linux] [--rerun] [--plain]
//
// The setup screen is the real wizard: this script plays the terminal and the owner, in a temporary home folder. The services, the
// sign-ins and the health checks are fakes. It never reads the real home, never calls launchctl or systemctl and opens no browser.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, stripVTControlCharacters } from "node:util";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  columns: { type: "string", default: "80" }, linux: { type: "boolean" }, rerun: { type: "boolean" }, plain: { type: "boolean" },
} });
const scene = positionals[0] ?? "all";
const columns = Number(values.columns);
if (!["setup", "doctor", "help", "lists", "status", "details", "audit", "approve", "connect", "all"].includes(scene) || !Number.isInteger(columns) || columns < 40) {
  console.error("Usage: node scripts/preview-cli.mjs <setup|doctor|help|lists|status|details|audit|approve|connect|all> [--columns 80] [--linux] [--rerun] [--plain]");
  process.exit(1);
}

const temp = realpathSync(mkdtempSync(join(tmpdir(), "warden-preview-")));
process.on("exit", () => rmSync(temp, { recursive: true, force: true }));
// Every path of Warden and of the login shell comes from these. Set them before the modules load.
process.env.HOME = join(temp, "alex");
process.env.WARDEN_HOME = join(process.env.HOME, ".config", "warden");
for (const name of ["OPENROUTER_API_KEY", "WARDEN_SERVICE_PREFIX", "WARDEN_ALLOW_LIVE_DB", "SSH_CONNECTION", "SSH_TTY", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "XDG_CONFIG_HOME"]) delete process.env[name];
mkdirSync(process.env.HOME, { recursive: true });

const { createUi } = await import("../dist/cli/ui.js");
const { renderHealth, renderFixGuide } = await import("../dist/cli/health-view.js");
const { auditClock, renderApprovalDetail, renderApprovalDecision, renderAgentCreated, renderAuditTail, renderAuditVerify } = await import("../dist/cli/detail-views.js");
const { renderAgents, renderGoogle, renderApprovals, renderRules, renderTrust, renderServices } = await import("../dist/cli/list-views.js");
const { usageText } = await import("../dist/cli/help.js");
const { WARDEN_VERSION } = await import("../dist/version.js");

// Simulate the same terminal for every capture. Only --plain strips its colors.
const plain = values.plain;
const env = { COLORTERM: "truecolor", TERM: "xterm-256color", LC_ALL: "en_US.UTF-8" };
const print = (text) => process.stdout.write(plain ? stripVTControlCharacters(text) : text);
// A question that this script does not know would wait forever.
let current;
setTimeout(() => { console.error(`The preview did not finish in 5 seconds. The screen:\n${current?.text() ?? ""}`); process.exit(1); }, 5_000).unref();
const ui = createUi({ stream: { write: print, isTTY: true }, env, columns });

const DOCTOR = [
  { source: "warden", status: "ok", detail: "the server runs (pid 4242)" },
  ...(values.linux ? [{ source: "linger", status: "warn", detail: "off, services can stop after logout", fix: "sudo loginctl enable-linger alex" }] : []),
  { source: "gmail work", status: "ok", detail: "alex@example.com, path api" },
  { source: "calendar work", status: "ok", detail: "read and new events" },
  { source: "drive work", status: "warn", detail: "read only", fix: "warden google reconsent" },
  { source: "granola", status: "ok", detail: "connected" },
  { source: "notion", status: "fail", detail: "a Notion tool changed", fix: "warden notion check" },
  ...(values.linux ? [{ source: "whatsapp", status: "info", detail: "macOS only, not available on Linux" }] : [
    { source: "whatsapp access", status: "fail", detail: "the Full Disk Access grant belongs to an older build of the reader (another code signature), so macOS ignores it and asks at every reader start",
      fix: 'System Settings > Privacy & Security > Full Disk Access: select warden-whatsapp-reader and click "-", then click "+", press Cmd+Shift+G, enter /Users/alex/.config/warden/bin/warden-whatsapp-reader and turn it on. Then run warden service restart.' },
    { source: "whatsapp", status: "info", detail: "not checked until the reader has Full Disk Access" }]),
];

/** A small terminal: it applies the two cursor codes that the prompts use, so the print holds the finished screen. */
class Screen {
  lines = [""];
  kept = 0;
  isTTY = true;
  columns = columns;
  write(chunk) {
    for (const part of chunk.split(/(\x1b\[\d+A\x1b\[J|\r\x1b\[2K|\x1b\[\?25[hl]|\n)/)) {
      const up = /^\x1b\[(\d+)A\x1b\[J$/.exec(part);
      if (up) { if (this.kept) { this.kept = 0; this.lines[this.lines.length - 1] = `${ui.tone("rail", ui.glyphs.rail)}\n`; } else { this.lines.splice(this.lines.length - 1 - Number(up[1])); this.lines.push(""); } }
      else if (part === "\r\x1b[2K") this.lines[this.lines.length - 1] = "";
      else if (part === "\n") this.lines.push("");
      else if (!part.startsWith("\x1b[?25")) this.lines[this.lines.length - 1] += part;
    }
    return true;
  }
  text() { return stripVTControlCharacters(this.lines.join("\n")); }
}

/** The owner: waits for each question by its text, then types. keep: leave the open question on the screen before its answer. */
class Owner extends EventEmitter {
  isTTY = true;
  constructor(screen, script) { super(); this.screen = screen; this.script = script; }
  setRawMode() {}
  pause() {}
  resume() { this.timer ??= setInterval(() => this.look(), 2); }
  look() {
    const next = this.script[0];
    if (!next || this.listenerCount("data") === 0) return;
    const text = this.screen.text();
    if (text.lastIndexOf(next.see) < 0 || text.lastIndexOf(next.see) < text.lastIndexOf("◇")) return;
    if (!next.keys.length) { this.script.shift(); return; }
    const key = next.keys.shift();
    if (key === "\r" && next.keep) this.screen.kept = 1;
    if (!next.keys.length) this.script.shift();
    this.emit("data", key);
  }
  stop() { clearInterval(this.timer); }
}

async function previewSetup() {
  const { runInteractiveSetup } = await import("../dist/setup/interactive.js");
  const DOWN = "\x1b[B";
  const connected = new Set(values.rerun ? ["google"] : []);
  const services = new Set();
  const rows = {
    google: () => connected.has("google") ? DOCTOR.filter((r) => / work$/.test(r.source)).map((r) => ({ ...r, source: r.source.replace("work", "alex") })) : [{ source: "google", status: "warn", detail: "no Google account", unset: true }],
    granola: () => [connected.has("granola") ? { source: "granola", status: "ok", detail: "connected" } : { source: "granola", status: "warn", detail: "not connected", unset: true }],
    notion: () => [{ source: "notion", status: "warn", detail: "not connected", unset: true }],
    whatsapp: () => [{ source: "whatsapp", status: "warn", detail: "not set up", unset: true }],
  };
  const setup = async (script) => {
    const screen = current = new Screen();
    const owner = new Owner(screen, script);
    const code = await runInteractiveSetup({
      repo: "", home: process.env.WARDEN_HOME, packaged: true, skip: new Set(), defaults: false, noTailscale: true, input: owner, output: screen, env,
      system: {
        fullName: () => "Alex Example", username: "alex", platform: values.linux ? "linux" : "darwin",
        services: { owner: (label) => services.has(label) ? "ours" : "free", loaded: (l) => services.has(l), running: (l) => services.has(l), install: async (spec) => { services.add(spec.label); },
          settleMs: 0, lingerEnabled: () => true, enableLinger: () => true },
        run: async ([id, , address], io) => {
          io.out(id === "google" ? `Open this link and sign in as ${address}:` : "Open this link and sign in to Granola:");
          io.out(id === "google" ? "https://accounts.google.com/o/oauth2/v2/auth?client_id=example&redirect_uri=http%3A%2F%2F127.0.0.1%3A7412%2Foauth%2Fgoogle%2Fcallback&scope=gmail.readonly&state=example"
            : "https://auth.example.com/authorize?client_id=example&redirect_uri=http%3A%2F%2F127.0.0.1%3A50123%2Fcallback&state=example");
          io.out("Waiting for the sign-in (5 minutes)...");
          connected.add(id);
          return 0;
        },
        health: async (only) => only ? rows[only]() : [DOCTOR[0], ...Object.values(rows).flatMap((f) => f())],
        connect: { openUrl: () => {}, remote: false, readerBuilt: () => false },
      },
    });
    owner.stop();
    if (code !== 0) throw new Error(`The preview setup ended with ${code}:\n${screen.text()}`);
    return screen.lines.join("\n");
  };
  const first = [
    { see: "Use these settings?", keys: ["\r"], keep: true },
    { see: "OpenRouter API key", keys: ["sk-or-v1-example", "\r"] },
    { see: "Which sources", keys: [" ", DOWN, " ", "\r"], keep: true },
    { see: "Google client ID", keys: ["1234-example.apps.googleusercontent.com", "\r"] },
    { see: "Google client secret", keys: ["example-secret", "\r"] },
    { see: "Google address", keys: ["alex@example.com", "\r"] },
    { see: "Which agents", keys: [DOWN, " ", "\r"], keep: true },
  ];
  const again = [
    { see: "Continue with this setup?", keys: ["\r"], keep: true },
    { see: "Which sources", keys: ["\r"], keep: true },
    { see: "Which agents", keys: ["\r"], keep: true },
  ];
  const screen = await setup(first);
  print(values.rerun ? await setup(again) : screen);
}

if (scene === "help" || scene === "all") print(usageText(ui) + "\n");
const show = lines => print(lines.join("\n") + "\n");
if (scene === "doctor" || scene === "all") {
  show(renderHealth(ui, DOCTOR, { version: WARDEN_VERSION }));
  show(renderFixGuide(ui, DOCTOR));
}
if (scene === "lists" || scene === "all") {
  show(renderAgents(ui, [
    { id: "claude-code", approval_mode: "client", chat_approval: true, prompt_wait_s: null, created_at: "2026-03-04T10:00:00Z" },
    { id: "codex", approval_mode: "owner", chat_approval: false, prompt_wait_s: 150, created_at: "2026-03-08T11:00:00Z" },
  ]));
  show(renderGoogle(ui, [
    { id: "work", address: "alex@example.com", path: "api", status: "ok", checked_at: "2026-03-12T10:30:00Z", calendar: "on", drive: "read" },
    { id: "home", address: "alex.home@example.com", path: "mcp", status: "needs_reconnect", checked_at: null, calendar: "off", drive: "off" },
  ]));
  show(renderApprovals(ui, [
    { agent: "codex", id: "req_7B4Lr9fXbZq2", question: "What is Alex's office address?", purpose: "Prepare the courier label." },
    { agent: "claude-code", id: "req_a3WT69mgVtZ1", question: "When is the next project review?", purpose: "Plan the release." },
  ]));
  show(renderRules(ui, [
    { id: 12, source: "owner", agent: "codex", operation: "read", decision: "ask", resource: "vault://work/address" },
    { id: 18, source: "grant", agent: "claude-code", operation: "search", decision: "allow", resource: "email://work", created_by_request: "req_hD2Z7gX6Knq4" },
  ]));
  show(renderTrust(ui, { granola: false, notion: true, gmail: false, superlist: false }));
  show(renderApprovals(ui, []));
}
if (scene === "status" || scene === "all") {
  const running = [
    { source: "Server", status: "ok", detail: "running (pid 4242)" },
    { source: "Dashboard", status: "ok", detail: "running (pid 4243)" },
    ...(values.linux ? [] : [{ source: "WhatsApp reader", status: "ok", detail: "running (pid 4251)" }]),
  ];
  show(renderServices(ui, running));
  show(renderServices(ui, [{ source: "Server", status: "warn", detail: "stopped", fix: "warden service start" }, ...running.slice(1)]));
}
if (["details", "approve", "all"].includes(scene)) {
  const request = {
    id: "req_7B4Lr9fXbZq2", agent: "codex", approval_mode: "owner", expires_at: "2026-03-12T14:30:00Z",
    created_at: "2026-03-12T13:30:00Z", task_id: "courier-42", operation: null,
    question: "What address and phone number should I give the courier?", purpose: "Prepare the courier label.",
    items: [
      { resource: "vault://work/address", state: "pending", description: "Office address", reason: "The agent needs your approval.", count: null },
      { resource: "vault://work/phone", state: "pending", description: "Office phone", reason: "The agent needs your approval.", count: null },
    ],
  };
  if (scene !== "details") {
    const { approvalFrame } = await import("../dist/cli/approve-interactive.js");
    const requests = [request, { ...request, id: "req_a3WT69mgVtZ1", agent: "claude-code", operation: { op: "calendar" },
      question: "When is the review?", items: [{ resource: "calendar://work", state: "pending" }] }];
    show(approvalFrame(ui, requests, 0));
    show(approvalFrame(ui, requests, 0, request, true));
    show(renderApprovalDecision(ui, { id: request.id, decision: "allow_once", changed: 2, denied: 0 }));
  }
  if (scene !== "approve") {
    show(renderApprovalDetail(ui, request));
    show(renderApprovalDetail(ui, { ...request, id: "req_a3WT69mgVtZ1", unreadable: true }));
    show(renderApprovalDecision(ui, { id: request.id, decision: "allow_once", changed: 2, denied: 1 }));
    show(renderAgentCreated(ui, { id: "codex", approvalMode: "owner", chatApproval: false, promptWaitS: 150,
      savedPath: "/Users/alex/.config/warden/tokens/codex" }));
  }
}
if (scene === "connect" || scene === "all") {
  const { guided } = await import("../dist/cli/interactive.js");
  const { chooseSource } = await import("../dist/cli/connect.js");
  const { agentQuestions } = await import("../dist/cli/agent.js");
  const { agentConfig } = await import("../dist/setup/agent-config.js");
  const screen = current = new Screen();
  const input = new Owner(screen, [
    { see: "Choose an integration", keys: ["\r"], keep: true },
    { see: "Choose an agent", keys: ["\x1b[B", "\r"], keep: true },
    { see: "Agent ID", keys: ["\r"] },
    { see: "Choose the approval mode", keys: ["\r"], keep: true },
    { see: "Save the token", keys: ["\r"], keep: true },
  ]);
  const tty = { input, ui: createUi({ stream: screen, env, columns }) };
  try {
    await guided(tty, "warden connect", async prompt => {
      await chooseSource(prompt, !values.linux);
      return 0;
    });
    await guided(tty, "warden agent add", async (prompt, view) => {
      const { pick } = await agentQuestions(prompt, new Set(), () => false);
      view.copy(renderAgentCreated(ui, { id: pick.id, approvalMode: "client", chatApproval: false,
        savedPath: "/Users/alex/.config/warden/tokens/codex" }));
      view.config(pick.label, agentConfig(pick, { url: "http://127.0.0.1:7410/mcp", macos: !values.linux }));
      return 0;
    });
    print(screen.lines.join("\n"));
  } finally { input.stop(); }
}
if (scene === "audit" || scene === "all") {
  const row = (seq, time, agent, tool, status, details) => ({ seq, entry: {
    ts: `2026-03-12T${time}:00Z`, agent, tool, status, question: null, purpose: null, task_id: null, jev: null,
    items: [], approval_path: "none", weak: false, request_id: null, ...details,
  } });
  const address = outcome => ({ resource: "vault://work/address", rule: "owner", decision: "ask", outcome });
  show(renderAuditTail(ui, [
    row(98, "13:25", "warden", "trust", "trust_revoked", { trust: { upstream: "gmail", trusted: false, by: "cli" } }),
    row(99, "13:28", "owner", "rule_change", "rule_created", { rule: { action: "create", id: 12 } }),
    row(100, "13:30", "codex", "ask", "ok", { question: "What is the office address?", approval_path: "owner",
      items: [address("pending")] }),
    row(101, "13:31", "codex", "owner_decision", "decision_recorded", { approval_path: "owner", items: [address("approved")] }),
    row(102, "13:32", "codex", "check_request", "ok", { items: [address("returned")] }),
    row(103, "13:33", "claude-code", "search_messages", "not_available", { source: "email", purpose: "Find the courier receipt." }),
    row(104, "13:34", "codex", "granola_ask", "upstream_error", { source: "granola" }),
    row(105, "13:35", "codex", "granola_ask", "rate_limited", { source: "granola" }),
    row(106, "13:36", "codex", "request_expired", "expired", { items: [address("expired")] }),
    row(107, "13:37", "codex", "owner_decision", "approval_withdrawn", { approval_path: "owner", withdrawal: { items: 1 },
      items: [{ ...address("denied"), decision: "deny", approval: "deny" }] }),
  ], auditClock("UTC")));
  show(renderAuditTail(ui, [], auditClock("UTC")));
  show(renderAuditVerify(ui, { ok: true }));
  show(renderAuditVerify(ui, { ok: false, brokenAt: 101 }));
}
if (scene === "setup" || scene === "all") await previewSetup();
