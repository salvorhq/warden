import { createECDH } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Off by default: other tests use the real spawnSync and homedir.
const fake = vi.hoisted(() => ({ home: undefined as string | undefined, spawn: undefined as ((cmd: string, args: string[], opts?: unknown) => unknown) | undefined }));
vi.mock("node:child_process", async (actual) => {
  const mod = await actual<typeof import("node:child_process")>();
  return { ...mod, spawnSync: ((cmd: string, args: string[], opts: unknown) => fake.spawn ? fake.spawn(cmd, args, opts) : mod.spawnSync(cmd, args, opts as never)) as typeof mod.spawnSync };
});
vi.mock("node:os", async (actual) => {
  const mod = await actual<typeof import("node:os")>();
  return { ...mod, homedir: () => fake.home ?? mod.homedir(), platform: () => fake.home ? "darwin" : mod.platform() };
});

import { initHome, runCli } from "../src/cli.js";
import { AgentStore } from "../src/agents.js";
import { openDb } from "../src/db.js";
import { DeviceStore } from "../src/device-pairing.js";
import { PendingStore } from "../src/pending.js";
import { FeedbackStore } from "../src/feedback.js";
import { SqliteAuditLog } from "../src/audit.js";

let home: string;
let out: string[];
let err: string[];
const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s) };
const cli = (...argv: string[]) => runCli(argv, io);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "warden-cli-"));
  process.env.WARDEN_HOME = home;
  out = [];
  err = [];
});
afterEach(() => {
  fake.home = undefined;
  fake.spawn = undefined;
  vi.unstubAllEnvs();
  delete process.env.WARDEN_HOME;
  rmSync(home, { recursive: true, force: true });
});

describe("warden CLI", () => {
  it("init writes a 0600 config without 0.0.0.0 and seeds 22 resources", async () => {
    initHome({ name: "Alex", aliases: ["Al"], noTailscale: true }, io);
    const cfg = readFileSync(join(home, "config.yaml"), "utf8");
    expect(cfg).toContain("127.0.0.1");
    expect(cfg).not.toContain("0.0.0.0");
    expect(statSync(join(home, "config.yaml")).mode & 0o777).toBe(0o600);
    expect(await cli("vault", "list")).toBe(0);
    expect(out.join("\n").match(/^person_|^home_|^family_|^health_|^finance_|^pref_/gm)?.length).toBe(22);
  });

  it("vault set never prints values; list shows which are set", async () => {
    initHome({ name: "Alex", noTailscale: true }, io);
    expect(await cli("vault", "set", "person_dob", "1980-02-29")).toBe(0);
    out = [];
    await cli("vault", "list");
    expect(out.join("\n")).toMatch(/person_dob\s+high\s+set/);
    expect(out.join("\n")).not.toContain("1980-02-29");
  });

  it("agent add prints the token once", async () => {
    initHome({ name: "Alex", noTailscale: true }, io);
    expect(await cli("agent", "add", "codex", "--chat-approval")).toBe(0);
    expect(out.join("\n")).toMatch(/wdn_[A-Za-z0-9_-]{43}/);
    out = [];
    await cli("agent", "list");
    expect(out.join("\n")).toContain("codex");
    expect(out.join("\n")).not.toMatch(/wdn_/);
  });

  it("rule set and remove are not commands: rules change in the web app", async () => {
    initHome({ name: "Alex", noTailscale: true }, io);
    err = [];
    expect(await cli("rule", "set", "*", "vault://person/dob", "deny")).toBe(1);
    expect(err[0]).toBe("Unknown command: warden rule set * vault://person/dob deny");
    err = [];
    expect(await cli("rule", "remove", "1")).toBe(1);
    expect(err[0]).toBe("Unknown command: warden rule remove 1");
  });

  it("audit verify reports ok on a new database", async () => {
    initHome({ name: "Alex", noTailscale: true }, io);
    expect(await cli("audit", "verify")).toBe(0);
    expect(out.join("\n")).toContain("ok");
  });

  it("unknown command prints usage and fails", async () => {
    expect(await cli("frobnicate")).toBe(1);
    expect(err.join("\n")).toContain("Usage");
  });

  it("token show web prints the web token; token rotate web replaces it", async () => {
    initHome({ name: "Alex", noTailscale: true }, io);
    out = [];
    expect(await cli("token", "show", "web")).toBe(0);
    const first = out[0]!;
    expect(first.length).toBeGreaterThanOrEqual(32);
    expect(readFileSync(join(home, "web-token"), "utf8").trim()).toBe(first);
    out = []; err = [];
    expect(await cli("token", "rotate", "web")).toBe(0);
    expect(err).toEqual(["The old token and every web session no longer work."]);
    expect(out[0]).not.toBe(first);
    expect(await cli("token", "show", "web", "--rotate")).toBe(1);
  });

  it("token rotate web revokes each paired iPhone and ends each pairing", async () => {
    initHome({ name: "Alex", noTailscale: true }, io);
    expect(await cli("token", "show", "web")).toBe(0);
    const open = () => {
      const db = openDb(join(home, "warden.db"));
      return { db, store: new DeviceStore(db, () => readFileSync(join(home, "web-token"), "utf8").trim()) };
    };
    const key = createECDH("prime256v1").generateKeys("base64");
    const before = open();
    for (const answer of [true, false]) {
      const { code, session_id } = before.store.start();
      before.store.register(code, "Fictional iPhone", key);
      if (answer) expect(before.store.confirm(session_id)).toBe(true);
    }
    before.db.prepare("UPDATE device_instance_meta SET push_relay_url = 'https://app.salvorsecurity.com', push_instance_id = instance_id, push_credential = 'fictional'").run();
    expect(before.store.pushConfigured()).toBe(true);
    before.db.close();
    err = [];
    expect(await cli("token", "rotate", "web")).toBe(0);
    expect(err).toEqual(["The old token and every web session no longer work.", "The paired iPhones no longer work. Pair them again on the Devices page."]);
    const { db } = open();
    expect(db.prepare("SELECT revoked_at FROM paired_devices").pluck().all()).toEqual([expect.any(String)]);
    expect(db.prepare("SELECT push_relay_url, push_instance_id, push_credential FROM device_instance_meta").get()).toEqual({ push_relay_url: null, push_instance_id: null, push_credential: null });
    expect(db.prepare("SELECT status, pending_token_plaintext_once AS token FROM device_pairing_sessions").all()).toEqual([{ status: "rejected", token: null }, { status: "rejected", token: null }]);
    db.close();
  });

  it("token rotate web fails when the database cannot revoke the iPhones, and the next one completes it", async () => {
    initHome({ name: "Alex", noTailscale: true }, io);
    const token = () => readFileSync(join(home, "web-token"), "utf8").trim();
    expect(await cli("token", "show", "web")).toBe(0);
    const first = token();
    const db = openDb(join(home, "warden.db"));
    try {
      const store = new DeviceStore(db, token);
      const { code, session_id } = store.start();
      store.register(code, "Fictional iPhone", createECDH("prime256v1").generateKeys("base64"));
      expect(store.confirm(session_id)).toBe(true);
      const revoked = () => db.prepare("SELECT revoked_at FROM paired_devices").pluck().all();
      db.exec("CREATE TRIGGER no_revoke BEFORE UPDATE ON paired_devices BEGIN SELECT RAISE(ABORT, 'fictional failure'); END");
      out = []; err = [];
      expect(await cli("token", "rotate", "web")).toBe(1);
      expect(out).toEqual([]);
      expect(err).toEqual(["The old token and every web session no longer work.", "Error: Warden could not revoke the paired iPhones in its database: fictional failure",
        "The rotation is not complete. The new token already stops these iPhones. Correct the error, then run warden token rotate web again."]);
      expect(token()).not.toBe(first);
      expect(revoked()).toEqual([null]);

      db.exec("DROP TRIGGER no_revoke");
      out = []; err = [];
      expect(await cli("token", "rotate", "web")).toBe(0);
      expect(out).toEqual([token()]);
      expect(err).toEqual(["The old token and every web session no longer work.", "The paired iPhones no longer work. Pair them again on the Devices page."]);
      expect(revoked()).toEqual([expect.any(String)]);
      expect(db.prepare("SELECT pending_token_plaintext_once FROM device_pairing_sessions").pluck().all()).toEqual([null]);
    } finally { db.close(); }
  });

  it("trust set takes google and refuses gmail", async () => {
    initHome({ name: "Alex", noTailscale: true }, io);
    expect(await cli("trust", "set", "gmail", "auto")).toBe(1);
    expect(err.join("\n")).toContain("Usage: warden trust set <granola|notion|google|superlist|all> <auto|strict|default>");
    out = [];
    expect(await cli("trust", "set", "google", "auto")).toBe(0);
    expect(readFileSync(join(home, "config.yaml"), "utf8")).toMatch(/email:\n {2}google:\n {4}trusted: true/);
    expect(out).toContain("google (Gmail MCP path): trusted: changes auto-accepted (a missing tool still blocks)");
  });

  it("service reboot accepts only arm, verify or status", async () => {
    expect(await cli("service", "reboot", "go")).toBe(1);
    expect(err[0]).toBe("Unknown command: warden service reboot go");
  });
});

it("preserves values and agents when init runs again", async () => {
  initHome({ name: "Alex", noTailscale: true }, io);
  await cli("vault", "set", "person_dob", "1980-02-29");
  await cli("agent", "add", "example-agent");
  initHome({ name: "Other", noTailscale: true }, io);
  expect(readFileSync(join(home, "config.yaml"), "utf8")).toContain("Alex");
  out = [];
  await cli("vault", "list");
  await cli("agent", "list");
  expect(out.join("\n")).toMatch(/person_dob\s+high\s+set/);
  expect(out.join("\n")).toContain("example-agent");
});

it("lists feedback, shows the text, and exports exact attachment bytes to a new private file", async () => {
  initHome({ name: "Alex", noTailscale: true }, io);
  const bytes = Buffer.from([0, 1, 2, 255]);
  const db = openDb(join(home, "warden.db"));
  const store = new FeedbackStore(db, new SqliteAuditLog(db));
  const receipt = store.submit("example", { message: "The form needs a clearer label.", attachments: [{
    filename: "fixture.bin", mime_type: "application/octet-stream", data_base64: bytes.toString("base64"),
  }] });
  const attachment = store.get(receipt.feedback_id)!.attachments[0]!;
  db.close();
  out = [];
  expect(await cli("feedback", "list")).toBe(0);
  expect(JSON.parse(out[0]!)).toMatchObject({ id: receipt.feedback_id, agent: "example", attachment_count: 1 });
  expect(out.join("\n")).not.toContain("clearer label");
  out = [];
  expect(await cli("feedback", "show", receipt.feedback_id)).toBe(0);
  expect(JSON.parse(out[0]!)).toMatchObject({ message: "The form needs a clearer label.", attachments: [attachment] });
  const target = join(home, "export.bin");
  expect(await cli("feedback", "export", attachment.id, target)).toBe(0);
  expect(readFileSync(target)).toEqual(bytes);
  expect(statSync(target).mode & 0o777).toBe(0o600);
  writeFileSync(target, "keep this file");
  expect(await cli("feedback", "export", attachment.id, target)).toBe(1);
  expect(readFileSync(target, "utf8")).toBe("keep this file");
  expect(await cli("feedback", "show", "missing")).toBe(1);
  expect(await cli("feedback", "export", "missing", join(home, "missing.bin"))).toBe(1);
  expect(existsSync(join(home, "missing.bin"))).toBe(false);
  expect(await cli("feedback", "list", "NaN")).toBe(1);
});

it("renames saved credentials and preserves the Funnel agent mapping", async () => {
  initHome({ name: "Alex", noTailscale: true }, io);
  await cli("agent", "add", "old-client");
  const token = out.join("\n").match(/wdn_[A-Za-z0-9_-]{43}/)![0];
  writeFileSync(join(home, "old-client-token"), token + "\n", { mode: 0o600 });
  writeFileSync(join(home, "funnel-upstream-token"), token + "\n", { mode: 0o600 });
  writeFileSync(join(home, "funnel.json"), JSON.stringify({ publicOrigin: "https://warden.example:10000" }));
  out = [];
  expect(await cli("agent", "rename", "old-client", "new-client")).toBe(0);
  expect(existsSync(join(home, "old-client-token"))).toBe(false);
  expect(readFileSync(join(home, "new-client-token"), "utf8")).toBe(token + "\n");
  expect(JSON.parse(readFileSync(join(home, "funnel.json"), "utf8")).upstreamAgent).toBe("new-client");
  expect(out.join("\n")).not.toContain(token);
});

it("rejects invalid numeric options", async () => {
  initHome({ name: "Alex", noTailscale: true }, io);
  expect(await cli("agent", "add", "example", "--prompt-wait", "Infinity")).toBe(1);
  expect(await cli("audit", "tail", "NaN")).toBe(1);
});

it("keeps the public token file when the Funnel agent is renamed", async () => {
  initHome({ name: "Alex", noTailscale: true }, io);
  await cli("agent", "add", "funnel");
  const token = out.join("\n").match(/wdn_[A-Za-z0-9_-]{43}/)![0];
  const publicToken = "a".repeat(64) + "\n";
  writeFileSync(join(home, "funnel-token"), publicToken, { mode: 0o600 });
  writeFileSync(join(home, "funnel-upstream-token"), token + "\n", { mode: 0o600 });
  writeFileSync(join(home, "funnel.json"), JSON.stringify({ upstreamAgent: "funnel" }));
  expect(await cli("agent", "rename", "funnel", "new-client")).toBe(0);
  expect(readFileSync(join(home, "funnel-token"), "utf8")).toBe(publicToken);
  expect(readFileSync(join(home, "funnel-upstream-token"), "utf8")).toBe(token + "\n");
  expect(existsSync(join(home, "new-client-token"))).toBe(false);
  expect(JSON.parse(readFileSync(join(home, "funnel.json"), "utf8")).upstreamAgent).toBe("new-client");
});

it("uses the current Tailscale address and rejects a stale address", async () => {
  const { serveConfig } = await import("../src/cli.js");
  const { parseConfig } = await import("../src/config.js");
  const config = parseConfig('bind: ["127.0.0.1"]\nsubject: {name: Alex}');
  expect(serveConfig(config, "100.64.1.2", io).bind).toEqual(["127.0.0.1", "100.64.1.2"]);
  expect(serveConfig({ ...config, bind: ["127.0.0.1", "100.64.1.3"] }, null, io).bind).toEqual(["127.0.0.1"]);
  expect(err.join("\n")).toContain("Tailscale is down");
  expect(() => serveConfig({ ...config, bind: ["127.0.0.1", "100.64.1.3"] }, "100.64.1.2", io)).toThrow(/address changed/);
  expect(() => serveConfig(config, "192.168.1.2", io)).toThrow(/Invalid Tailscale/);
});

it("saves and replaces a client token without printing it or changing the identity", async () => {
  initHome({ name: "Alex", noTailscale: true }, io);
  expect(await cli("agent", "add", "grok-bot", "--owner-approval", "--save-token")).toBe(0);
  const path = join(home, "tokens", "grok-bot");
  const old = readFileSync(path, "utf8").trim();
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(join(home, "tokens")).mode & 0o777).toBe(0o700);
  expect(await cli("token", "rotate", "grok-bot")).toBe(0);
  const next = readFileSync(path, "utf8").trim();
  expect(next).not.toBe(old);
  const db = openDb(join(home, "warden.db"));
  try {
    const store = new AgentStore(db);
    expect(store.verify(old)).toBeUndefined();
    expect(store.verify(next)).toMatchObject({ id: "grok-bot", approval_mode: "owner", chat_approval: false });
  } finally { db.close(); }
  expect(out.join("\n")).not.toContain(old);
  expect(out.join("\n")).not.toContain(next);
  expect(await cli("agent", "rename", "grok-bot", "grok")).toBe(0);
  expect(readFileSync(join(home, "tokens", "grok"), "utf8").trim()).toBe(next);
  expect(await cli("agent", "approval", "grok", "client")).toBe(0);
  expect(await cli("agent", "approval", "grok", "invalid")).toBe(1);
});

describe("token show <agent-id>", () => {
  let token: string;
  let calls: { cmd: string; input: unknown }[];
  beforeEach(async () => {
    // The suite can run over SSH; each test sets the SSH state it needs.
    vi.stubEnv("SSH_CONNECTION", "");
    vi.stubEnv("SSH_TTY", "");
    initHome({ name: "Alex", noTailscale: true }, io);
    await cli("agent", "add", "grok-bot", "--owner-approval", "--save-token");
    token = readFileSync(join(home, "tokens", "grok-bot"), "utf8").trim();
    calls = [];
    out = [];
    err = [];
  });
  const pbcopy = (result: { status: number | null; error?: Error }) => {
    fake.spawn = (cmd, _args, opts) => { calls.push({ cmd, input: (opts as { input?: unknown } | undefined)?.input }); return result; };
  };

  it("copies the token with pbcopy and prints no token", async () => {
    pbcopy({ status: 0 });
    expect(await cli("token", "show", "grok-bot")).toBe(0);
    expect(calls).toEqual([{ cmd: "pbcopy", input: token }]);
    expect(out.join("\n")).toContain("Token copied.");
    expect([...out, ...err].join("\n")).not.toContain(token);
  });

  it("--print prints only the token on stdout and a warning on stderr", async () => {
    pbcopy({ status: 0 });
    expect(await cli("token", "show", "grok-bot", "--print")).toBe(0);
    expect(out).toEqual([token]);
    expect(err.join("\n")).toMatch(/secret/);
    expect(err.join("\n")).toMatch(/scrollback/);
    expect(err.join("\n")).toMatch(/chat/);
    expect(err.join("\n")).not.toContain(token);
    expect(calls).toEqual([]);
  });

  it("--print still refuses a token that is not current", async () => {
    writeFileSync(join(home, "tokens", "grok-bot"), "wdn_" + "x".repeat(43) + "\n", { mode: 0o600 });
    expect(await cli("token", "show", "grok-bot", "--print")).toBe(1);
    expect(err.join("\n")).toContain("not current");
    expect(out).toEqual([]);
  });

  it.each(["SSH_CONNECTION", "SSH_TTY"])("refuses without pbcopy when %s is set", async (name) => {
    pbcopy({ status: 0 });
    vi.stubEnv(name, name === "SSH_TTY" ? "/dev/ttys001" : "192.0.2.1 50000 192.0.2.2 22");
    expect(await cli("token", "show", "grok-bot")).toBe(1);
    expect(calls).toEqual([]);
    expect(err.join("\n")).toContain("--print");
    expect([...out, ...err].join("\n")).not.toContain(token);
  });

  it.each([
    ["missing", { status: null, error: Object.assign(new Error("spawnSync pbcopy ENOENT"), { code: "ENOENT" }) }],
    ["non-zero", { status: 1 }],
  ])("reports a %s pbcopy and points to --print", async (_label, result) => {
    pbcopy(result);
    expect(await cli("token", "show", "grok-bot")).toBe(1);
    expect(calls.map((c) => c.cmd)).toEqual(["pbcopy"]);
    expect(err.join("\n")).toContain("--print");
    expect([...out, ...err].join("\n")).not.toContain(token);
  });
});

it("records a local owner decision without returning a vault value", async () => {
  initHome({ name: "Alex", noTailscale: true }, io);
  await cli("agent", "add", "grok-bot", "--owner-approval", "--save-token");
  await cli("vault", "set", "person_dob", "1980-02-29");
  const db = openDb(join(home, "warden.db"));
  const id = new PendingStore(db).create({ agent: "grok-bot", approvalMode: "owner", question: "DOB?",
    purpose: "A fictional form", taskId: null, items: [{ uri: "vault://person/dob", description: "Date of birth", reason: "ask" }] }, 24).id;
  db.close();
  expect(await cli("approval", "list")).toBe(0);
  expect(await cli("approval", "show", id)).toBe(0);
  expect(out.join("\n")).toContain("A fictional form");
  expect(await cli("approval", "allow", id)).toBe(0);
  expect(await cli("approval", "allow", id)).toBe(1);
  expect(await cli("audit", "verify")).toBe(0);
  expect(out.join("\n")).not.toContain("1980-02-29");
});

it("has no native approval: the flag and the mode are refused, and no agent or token file exists", async () => {
  initHome({ name: "Alex", noTailscale: true }, io);
  expect(await cli("agent", "add", "codex", "--native-approval", "--save-token")).toBe(1);
  expect(existsSync(join(home, "tokens", "codex"))).toBe(false);
  expect(await cli("agent", "add", "codex", "--chat-approval", "--prompt-wait", "30", "--save-token")).toBe(0);
  expect(await cli("agent", "approval", "codex", "native")).toBe(1);
  const db = openDb(join(home, "warden.db"));
  try {
    expect(new AgentStore(db).list()).toMatchObject([{ id: "codex", approval_mode: "client", chat_approval: true, prompt_wait_s: 30 }]);
    expect(await cli("agent", "approval", "codex", "owner")).toBe(0);
    expect(new AgentStore(db).get("codex")).toMatchObject({ approval_mode: "owner", chat_approval: false });
  } finally { db.close(); }
});

it("rejects conflicting approval paths and a token file conflict without creating an agent", async () => {
  initHome({ name: "Alex", noTailscale: true }, io);
  expect(await cli("agent", "add", "grok", "--owner-approval", "--chat-approval", "--save-token")).toBe(1);
  expect(await cli("agent", "add", "grok", "--owner-approval", "--save-token")).toBe(0);
  await cli("agent", "remove", "grok");
  expect(await cli("agent", "add", "grok", "--save-token")).toBe(1);
  const db = openDb(join(home, "warden.db"));
  try { expect(new AgentStore(db).get("grok")).toBeUndefined(); }
  finally { db.close(); }
});

for (const [legacyToken, label] of [[undefined, "enabled"], [false, "retired"], ["false", "enabled"]] as const) {
  it(`status labels the shared Funnel token as legacy, ${label} (legacyToken ${JSON.stringify(legacyToken)})`, async () => {
    const shared = "c".repeat(64);
    writeFileSync(join(home, "funnel.json"), JSON.stringify({ publicOrigin: "https://warden.example", legacyToken }));
    writeFileSync(join(home, "funnel-token"), shared, { mode: 0o600 });
    fake.home = home;
    mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(join(home, "Library", "LaunchAgents", "dev.warden.server.plist"), "");
    const calls: string[] = [];
    fake.spawn = (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      return { status: 0, stdout: cmd === "tailscale" ? "Funnel on" : "state = running\npid = 42\n" };
    };
    expect(await cli("service", "status")).toBe(0);
    expect(out).toContain(`Shared Funnel token: legacy, ${label}. Use one token per agent (see "Public access through Funnel" in docs/reference.md).`);
    expect(calls).toContain("tailscale funnel status");
    expect(calls.every(call => call.startsWith("tailscale ") || call.startsWith("launchctl print "))).toBe(true);
    expect([...out, ...err].join("\n")).not.toContain(shared);
  });
}
