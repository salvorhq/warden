import { enableMemoryInConfig } from "./helpers.js";
import fs, { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, renameSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { SqliteAuditLog, type AuditEntry } from "../src/audit.js";
import { openDb } from "../src/db.js";
import { contentHmac, excludeFromTimeMachine, loadMemoryHmacKey, MEMORY_HMAC_KEY_FILE, memoryHmacKeyPath, protectMemoryKey, TMUTIL } from "../src/memory/hmac-key.js";
import { redact } from "../src/memory/redact.js";
import { classify, mayTouch, resolveMovedMemory } from "../src/memory/paths.js";
import { machineName, MemoryStore, type MemoryVersionRow } from "../src/memory/store.js";
import { MemoryWatcher } from "../src/memory/watcher.js";
import {
  installedNode, installMemoryService, memoryPlist, memoryServiceState, nodeDrift, plistPath, rotateLog, uninstallMemoryService,
} from "../src/memory/service.js";
import { FORGOTTEN } from "../src/memory/store.js";
import { initHome, runCli } from "../src/cli.js";

// Every test uses a temp home folder and an in-memory database. Fake secrets are built at run time.

let home: string;
let db: Database.Database;
let audit: SqliteAuditLog;
let store: MemoryStore;
let logs: string[];
// A fixed fictional key. No test reads or writes the real key file.
const KEY = Buffer.alloc(32, 7);
const watchers: MemoryWatcher[] = [];

const write = (rel: string, text: string) => {
  const path = join(home, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};
const newWatcher = (opts: { debounceMs?: number; watch?: boolean } = {}) => {
  const w = new MemoryWatcher({ home, store, log: (l) => logs.push(l), rescanMs: 0, watch: opts.watch ?? false, debounceMs: opts.debounceMs ?? 50 });
  watchers.push(w);
  return w;
};
const versions = (rel: string): MemoryVersionRow[] => store.versions(rel);
const auditEntries = () => audit.tail(10000).map((t) => ({ seq: t.seq, entry: t.entry }));
const allStored = () => JSON.stringify(db.prepare("SELECT * FROM memory_versions").all()) + JSON.stringify(db.prepare("SELECT entry FROM audit").all());

const P = "projects/-Users-alex-code-demo/memory";

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "warden-mem-home-")));
  db = openDb(":memory:");
  audit = new SqliteAuditLog(db);
  store = new MemoryStore(db, audit, "test-mac", KEY);
  logs = [];
});
afterEach(() => {
  for (const w of watchers.splice(0)) w.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  db.close();
  rmSync(home, { recursive: true, force: true });
});

// Fake secrets: split so that no full token sits in the source file.
const j = (...parts: string[]) => parts.join("");
const SECRETS: Record<string, string> = {
  openai_key: j("sk-", "proj-", "AbCdEfGhIjKlMnOpQrStUvWx", "0123456789"),
  anthropic_key: j("sk-", "ant-", "api03-", "AbCdEfGhIjKlMnOpQrStUvWxYz0123"),
  github_token: j("gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"),
  github_pat: j("github", "_pat_", "11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789ABCD"),
  aws_access_key: j("AKIA", "ABCDEFGHIJKLMNOP"),
  slack_token: j("xox", "b-", "1234567890-abcdefghijkl"),
  google_api_key: j("AIza", "SyA1234567890abcdefghijklmnopqrstuv"),
  jwt: j("eyJ", "hbGciOiJIUzI1NiJ9", ".", "eyJ", "zdWIiOiIxMjM0NTY3ODkwIn0", ".", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"),
  bearer: j("Authorization: Bearer ", "abcDEF123456ghiJKL789mno"),
  pem: j("-----BEGIN ", "RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAfakefakefake\nfakefake\n-----END ", "RSA PRIVATE KEY-----"),
  password: j("password", "=", "hunter2hunter2"),
  token_json: j('"api_key"', ': "', "abcd1234efgh5678", '"'),
  url: j("postgres://", "alex", ":", "s3cret/Pass#w0rd", "@db.example.com:5432/app"),
  pem_open: j("-----BEGIN ", "OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ\n(cut)"),
  password_colon: j("password", ": ", "hunter2hunter2"),
};

describe("memory redaction", () => {
  const expected: Record<string, string> = {
    openai_key: "openai_key", anthropic_key: "anthropic_key", github_token: "github_token", github_pat: "github_token",
    aws_access_key: "aws_access_key", slack_token: "slack_token", google_api_key: "google_api_key", jwt: "jwt",
    bearer: "bearer_token", pem: "private_key", password: "secret_assignment", token_json: "secret_assignment", url: "url_credentials",
    pem_open: "private_key", password_colon: "secret_assignment",
  };
  for (const [name, secret] of Object.entries(SECRETS)) {
    it(`redacts ${name}`, () => {
      const { text, redactions } = redact(`Note for Alex.\n${secret}\nEnd.`);
      expect(redactions).toEqual([{ type: expected[name], count: 1 }]);
      expect(text).toContain(`[REDACTED:${expected[name]}]`);
      expect(text).toContain("Note for Alex.");
      const core = secret.replace(/^.*?(=|: |Bearer |:\/\/)/, "").slice(0, 12);
      expect(text).not.toContain(core);
    });
  }

  it("keeps ordinary text", () => {
    const prose = [
      "Alex prefers short answers. Use the token budget wisely.",
      "The password reset flow lives in auth/reset.ts.",
      "Token: ask the owner before you use it.",
      "Use scikit-learn and sk-learn style names; ask-anything mode is off.",
      "Set API_KEY=$OPENAI_API_KEY in the shell, or password=<your password>.",
      "See https://example.com/docs?page=2 and git@github.com:alex/demo.git.",
      "Bearer tokens go in the header. The secret is kindness.",
      "AKIA is a prefix. eyJ is base64 for {\". ghp_ is a GitHub prefix.",
      "Token: https://docs.example.com/tokens explains it. Password: required. secret: everywhere",
    ].join("\n");
    expect(redact(prose)).toEqual({ text: prose, redactions: [] });
  });

  // Review fixes: one case for each new shape. [input, type, the part that must be gone].
  const MORE: Array<[string, string, string]> = [
    [j("pay with ", "sk_", "live_", "51HabcDEFghiJKLmno123"), "stripe_key", "51HabcDEFghi"],
    [j("test key ", "sk_", "test_", "AbCdEf1234567890"), "stripe_key", "AbCdEf123456"],
    [j("restricted ", "rk_", "live_", "AbCdEf1234567890"), "stripe_key", "AbCdEf123456"],
    [j("render ", "rnd_", "AbCdEfGhIjKlMnOpQrStUv"), "render_key", "AbCdEfGhIjKl"],
    [j("join with ", "tskey-", "auth-kABC123CNTRL-AbCdEfGhIjKlMnOp"), "tailscale_key", "kABC123CNTRL"],
    [j("access ", "ya29", ".a0AfH6SMBxyzABCDEFGHIJKLMNOP"), "google_oauth_token", "a0AfH6SMBxyz"],
    [j("refresh ", "1/", "/0gAbCdEfGhIjKlMnOpQrStUvWxYz"), "google_oauth_token", "0gAbCdEfGhIj"],
    [j("publish ", "npm_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"), "npm_token", "AbCdEfGhIjKl"],
    [j("model ", "hf_", "AbCdEfGhIjKlMnOpQrStUvWxYz01234567"), "huggingface_token", "AbCdEfGhIjKl"],
    [j("gitlab ", "glpat-", "AbCdEfGhIjKlMnOpQrSt"), "gitlab_token", "AbCdEfGhIjKl"],
    ["KEY=abc123xyz", "secret_assignment", "abc123xyz"],
    ["PASS=hunter", "secret_assignment", "hunter"],
    ["AUTH=xyzzy42", "secret_assignment", "xyzzy42"],
    ["COOKIE=sess42", "secret_assignment", "sess42"],
    ["DB_PASS=hunter", "secret_assignment", "hunter"],
    ["API_KEY: abcd", "secret_assignment", "abcd"],
    ["export GH_TOKEN=tok42", "secret_assignment", "tok42"],
    ["APP_SECRET: 's3'", "secret_assignment", "s3'"],
    ["DB_PASSWORD=pw", "secret_assignment", "=pw"],
    ["X_AUTH=zz9", "secret_assignment", "zz9"],
    [j("-----BEGIN PGP ", "PRIVATE KEY BLOCK-----\nlQOYBF1fake\nfake=\n-----END PGP ", "PRIVATE KEY BLOCK-----"), "private_key", "lQOYBF1fake"],
    ["use bearer abc123def456", "bearer_token", "abc123def456"],
    ["Authorization: Basic dXNlcjpwYXNz", "auth_header", "dXNlcjpwYXNz"],
    ["Authorization: Bearer short1", "auth_header", "short1"],
    ['"Authorization": "Token abc123"', "auth_header", "abc123"],
    ["cookie: session=abc123; theme=dark", "cookie", "abc123"],
    ["Set-Cookie: id=a1b2; HttpOnly", "cookie", "a1b2"],
    ["Note: the password is hunter2.", "secret_assignment", "hunter2"],
    ["password: hunter", "secret_assignment", "hunter"],
    ["Password: correct horse battery staple", "secret_assignment", "horse battery"],
    ["my pin is 1234", "secret_assignment", "1234"],
    ["The password for the wifi is 'tiger lily'", "secret_assignment", "tiger lily"],
    ["note: AbC3dEf9GhIjK2lMnO4pQr", "high_entropy", "AbC3dEf9GhIj"],
    ["build=Xy7Qp2Lm9Rt4Vb8Nk3Hs", "high_entropy", "Xy7Qp2Lm9Rt4"],
    [j("mail via ", "SG", ".", "AbCdEfGhIjKlMnOpQrStUv", ".", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg"), "sendgrid_key", "AbCdEfGhIjKl"],
    ["the API token for Kit is kit_AbC123xyz789.", "secret_assignment", "kit_AbC123"],
    ["My access key was \"Zq9Wx8Vy7Ut6\", I think", "secret_assignment", "Zq9Wx8Vy7Ut6"],
    ["the secret for prod is 1234abcd5678, ok", "secret_assignment", "1234abcd5678"],
    ["The bot token is plain_value_1", "secret_assignment", "plain_value_1"],
  ];
  for (const [input, type, gone] of MORE) {
    it(`redacts ${type}: ${input.slice(0, 24).replace(/\n/g, " ")}`, () => {
      const { text, redactions } = redact(`Note for Alex.\n${input}\nEnd.`);
      expect(redactions).toEqual([{ type, count: 1 }]);
      expect(text).toContain(`[REDACTED:${type}]`);
      expect(text).not.toContain(gone);
      expect(text).toContain("Note for Alex.");
      expect(text).toContain("\nEnd.");
    });
  }

  it("does not over-redact prose, headings, URLs, SHAs or UUIDs", () => {
    // Trade-offs (spec §6): hex values (git SHAs, UUIDs) and paths are never "high entropy". A random value needs
    // upper case, lower case and digits. A Markdown heading with words after "Password:" is a title.
    const prose = [
      "Jay prefers short PRs.",
      "The key decision is X. Keep the key points short.",
      "Password managers are good. The password is stored in 1Password.",
      "KEY points: be brief.",
      "# Key decisions",
      "## API keys and tokens",
      "## Password: rotation policy",
      "See https://example.com/Docs/Page2?ref=Abc and url: https://example.com/a?b=c",
      "Fixed in commit 3f2a9c0e1b2d3c4e5f60718293a4b5c6d7e8f901 today. commit: 3f2a9c0e1b2d3c4e5f60718293a4b5c6d7e8f901",
      "id: 123e4567-e89b-12d3-a456-426614174000",
      "Authorization: see the docs. Cookie: chocolate chip.",
      "Pin the version to 1.2.3. mode: useSessionStorageFallback",
      "path: /usr/local/lib/node_modules/foo2Bar and branch: feat/memory-watcher-2024",
      "auth=false, if (x === y) return token => value",
      "Password: required. My pin is unset.",
      "The key is to keep it short. The token is valid for 3600 seconds. The key was rotated in 2024.",
      "The model key is gpt-4o-mini. The default key is claude-sonnet-4-5. The key is v1.2.3456.",
      "The API key for Kit is in 1Password. The token is $KIT_TOKEN. The secret is <your-secret-here>.",
      "The key is ./config/app.json and the key is Enter. SG. is a prefix.",
    ].join("\n");
    expect(redact(prose)).toEqual({ text: prose, redactions: [] });
  });

  it("redacts the whole value on an assignment line, even a short or plain one", () => {
    expect(redact("API_KEY=abc").text).toBe("API_KEY=[REDACTED:secret_assignment]");
    expect(redact('apiKey: "plain words here"').text).toBe('apiKey: "[REDACTED:secret_assignment]"');
    expect(redact("session_cookie=x").text).toBe("session_cookie=[REDACTED:secret_assignment]");
  });

  it("counts each type and logs the redaction without the secret", () => {
    write(`.claude/${P}/creds.md`, `a ${SECRETS.openai_key}\nb ${SECRETS.openai_key}\nc ${SECRETS.aws_access_key}\n`);
    newWatcher().scan();
    const [v] = versions(`.claude/${P}/creds.md`);
    expect(JSON.parse(v!.redactions)).toEqual([{ type: "aws_access_key", count: 1 }, { type: "openai_key", count: 2 }]);
    const entry = auditEntries().at(-1)!.entry;
    expect(entry.memory?.redactions).toEqual([{ type: "aws_access_key", count: 1 }, { type: "openai_key", count: 2 }]);
    expect(logs.join("\n")).toContain("redacted aws_access_keyx1,openai_keyx2");
    for (const s of [SECRETS.openai_key, SECRETS.aws_access_key]) {
      expect(allStored()).not.toContain(s!);
      expect(logs.join("\n")).not.toContain(s!);
    }
  });
});

describe("memory redaction: URL credentials on local hosts", () => {
  // Built at runtime so that no secret scanner flags the repo. Fictional values only.
  const pw = "hun" + "ter2-" + "fictional";
  it.each([
    [`postgresql://alice:${pw}@localhost:5432/app`, "postgresql://", "@localhost:5432/app"],
    [`DATABASE_URL=postgres://u:${pw}@localhost/db`, "postgres://", "@localhost/db"],
    [`mysql://root:${pw}@127.0.0.1:3306/x`, "mysql://", "@127.0.0.1:3306/x"],
    [`mongodb+srv://bob:${pw}@[::1]/x`, "mongodb+srv://", "@[::1]/x"],
    [`redis://:${pw}@localhost:6379/0`, "redis://", "@localhost:6379/0"],
    [`amqp://guest:${pw}@0.0.0.0:5672`, "amqp://", "@0.0.0.0:5672"],
  ])("redacts the user and password in %s", (input, scheme, rest) => {
    const out = redact(input);
    expect(out.text).not.toContain(pw);
    expect(out.text).toContain(`${scheme}[REDACTED:url_credentials]${rest}`);
    expect(out.redactions).toContainEqual({ type: "url_credentials", count: 1 });
  });
  it.each([
    "mysql://root@localhost/db",
    "http://localhost:8080/path?a=b",
    "see http://user@localhost:8080 for the docs",
  ])("keeps a URL without a password: %s", (input) => {
    const out = redact(input);
    expect(out.text).toBe(input);
    expect(out.redactions.find((r) => r.type === "url_credentials")).toBeUndefined();
  });
});

describe("memory versions and tombstones", () => {
  const rel = `.claude/${P}/MEMORY.md`;

  it("keeps ordered versions and skips identical content", () => {
    const path = write(rel, "- one\n");
    const w = newWatcher();
    w.scan();
    writeFileSync(path, "- one\n- two\n");
    w.scan();
    w.scan();
    writeFileSync(path, "- one\n- two\n"); // same bytes, new mtime
    fs.utimesSync(path, new Date(), new Date(Date.now() + 5000));
    w.scan();
    const v = versions(rel);
    expect(v.map((x) => [x.version, x.event, x.content])).toEqual([[1, "add", "- one\n"], [2, "edit", "- one\n- two\n"]]);
    expect(v[0]!.content_hmac).not.toBe(v[1]!.content_hmac);
    expect(store.file(rel)).toMatchObject({ tool: "claude-code", kind: "notes", is_index: 1, project: "-Users-alex-code-demo", machine: "test-mac" });
    expect(v.every((x) => x.capture_method === "file" && x.category === "memory" && x.file_mtime && x.captured_at)).toBe(true);
  });

  it("records a delete as a tombstone and a re-create as a new version", () => {
    const path = write(rel, "first\n");
    const w = newWatcher();
    w.scan();
    unlinkSync(path);
    w.scan();
    write(rel, "first\n");
    w.scan();
    const v = versions(rel);
    expect(v.map((x) => [x.version, x.event, x.content])).toEqual([[1, "add", "first\n"], [2, "delete", null], [3, "add", "first\n"]]);
    expect(v[1]!.content_hmac).toBeNull();
    expect(logs.join("\n")).toContain(`delete ${rel} (tombstone)`);
    expect(() => db.prepare("DELETE FROM memory_versions").run()).toThrow(/append-only/);
    expect(() => db.prepare("UPDATE memory_versions SET content = 'x'").run()).toThrow(/append-only/);
  });

  it("the startup scan tombstones files deleted while the watcher was down, and skips unchanged files", () => {
    const keep = write(".claude/rules/keep.md", "keep\n");
    const gone = write(".codex/memories/gone.md", "gone\n");
    const first = newWatcher();
    expect(first.start()).toMatchObject({ captured: 2, tombstoned: 0 });
    first.stop();
    unlinkSync(gone);
    const opened: string[] = [];
    const real = fs.openSync;
    vi.spyOn(fs, "openSync").mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      opened.push(String(p));
      return (real as (...a: unknown[]) => number)(p, ...rest);
    }) as typeof fs.openSync);
    expect(newWatcher().start()).toMatchObject({ captured: 0, unchanged: 1, tombstoned: 1 });
    expect(versions(".codex/memories/gone.md").map((x) => x.event)).toEqual(["add", "delete"]);
    expect(opened).not.toContain(keep); // the stat key did not change, so no read
  });

  it("writes one hash-chained audit entry for each version", () => {
    const path = write(".codex/AGENTS.md", "rules v1\n");
    const w = newWatcher();
    w.scan();
    writeFileSync(path, "rules v2\n");
    w.scan();
    unlinkSync(path);
    w.scan();
    const v = versions(".codex/AGENTS.md");
    const entries = auditEntries();
    expect(entries).toHaveLength(3);
    for (const [i, row] of v.entries()) {
      const e = entries.find((x) => x.seq === row.audit_seq)!.entry as AuditEntry;
      expect(e).toMatchObject({ tool: "memory_capture", agent: "warden-memory", source: "memory" });
      expect(e.memory).toMatchObject({
        event: ["add", "edit", "delete"][i], category: "memory", tool: "codex", kind: "rules", path: ".codex/AGENTS.md",
        project: null, machine: "test-mac", version: i + 1, capture_method: "file", content_hmac: row.content_hmac,
      });
      expect(e.memory).not.toHaveProperty("size_bytes");
    }
    expect(JSON.stringify(entries)).not.toContain("rules v1");
    expect(audit.verify()).toEqual({ ok: true });
  });
});

describe("memory content HMAC and key", () => {
  const plainSha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
  let keyHome: string;
  beforeEach(() => { keyHome = mkdtempSync(join(tmpdir(), "warden-key-home-")); });
  afterEach(() => rmSync(keyHome, { recursive: true, force: true }));

  it("stores an HMAC, not a plain SHA-256, and the HMAC differs between keys", () => {
    const rel = ".claude/rules/pin.md";
    write(rel, "pin 4821\n");
    newWatcher().scan();
    const [v] = versions(rel);
    expect(v!.content_hmac).toBe(contentHmac(KEY, "pin 4821\n"));
    expect(v!.content_hmac).not.toBe(plainSha("pin 4821\n"));
    expect(contentHmac(Buffer.alloc(32, 8), "pin 4821\n")).not.toBe(v!.content_hmac);
    expect(v!.content_hmac).toMatch(/^[0-9a-f]{64}$/);
  });

  it("dedups the same content under the same key, and a new key makes one new version", () => {
    const rel = ".claude/rules/same.md";
    const path = write(rel, "same\n");
    newWatcher().scan();
    fs.utimesSync(path, new Date(), new Date(Date.now() + 5000));
    newWatcher().scan();
    expect(versions(rel)).toHaveLength(1);
    store = new MemoryStore(db, audit, "test-mac", Buffer.alloc(32, 9));
    fs.utimesSync(path, new Date(), new Date(Date.now() + 10000));
    newWatcher().scan();
    expect(versions(rel).map((x) => x.event)).toEqual(["add", "edit"]);
  });

  it("audit entries hold no plain SHA-256 of the content and no exact size", () => {
    const rel = ".claude/rules/short.md";
    write(rel, "1234");
    newWatcher().scan();
    const stored = JSON.stringify(db.prepare("SELECT entry FROM audit").all());
    expect(stored).not.toContain(plainSha("1234"));
    expect(stored).not.toContain("size_bytes");
    const entry = auditEntries().at(-1)!.entry.memory!;
    expect(Object.keys(entry)).not.toContain("size_bytes");
    expect(entry.content_hmac).toBe(contentHmac(KEY, "1234"));
  });

  it("a store without the key can show status and forget, but not capture", () => {
    store = new MemoryStore(db, audit, "test-mac", null);
    write(".claude/rules/x.md", "x\n");
    expect(() => store.capture({ root: "claude-rules", tool: "claude-code", kind: "rules", index: false, project: null, path: ".claude/rules/x.md" },
      "x\n", { mtime: new Date(), key: "k" })).toThrow(/HMAC key/);
    expect(store.status().files).toBe(0);
  });

  it("creates the key file with mode 0600 on first use and reuses it", () => {
    const path = join(keyHome, "sub", MEMORY_HMAC_KEY_FILE);
    const first = loadMemoryHmacKey(path);
    expect(first).toHaveLength(32);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(loadMemoryHmacKey(path).equals(first)).toBe(true);
    expect(readFileSync(path).equals(first)).toBe(true);
    // No temp file is left behind.
    expect(fs.readdirSync(dirname(path))).toEqual([MEMORY_HMAC_KEY_FILE]);
    expect(memoryHmacKeyPath(keyHome)).toBe(join(keyHome, MEMORY_HMAC_KEY_FILE));
  });

  it("refuses a key with wider permissions, a wrong size or a symlink", () => {
    const path = join(keyHome, MEMORY_HMAC_KEY_FILE);
    loadMemoryHmacKey(path);
    fs.chmodSync(path, 0o644);
    expect(() => loadMemoryHmacKey(path)).toThrow(/mode 644.*needs 600/);
    fs.chmodSync(path, 0o600);
    writeFileSync(path, "short");
    expect(() => loadMemoryHmacKey(path)).toThrow(/must be 32 bytes/);
    const real = join(keyHome, "real.key");
    writeFileSync(real, Buffer.alloc(32, 1), { mode: 0o600 });
    const link = join(keyHome, "link.key");
    symlinkSync(real, link);
    expect(() => loadMemoryHmacKey(link)).toThrow(/ELOOP|symbolic link/);
  });

  it("refuses a key with the wrong owner", () => {
    const path = join(keyHome, MEMORY_HMAC_KEY_FILE);
    loadMemoryHmacKey(path);
    vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
    expect(() => loadMemoryHmacKey(path)).toThrow(/wrong owner/);
  });

  it("refuses the real key path under a test run", () => {
    const fakeReal = join(keyHome, ".config", "warden", MEMORY_HMAC_KEY_FILE);
    expect(() => loadMemoryHmacKey(fakeReal, { env: { VITEST: "true" }, realHome: keyHome })).toThrow(/live Warden memory HMAC key.*WARDEN_ALLOW_LIVE_DB=1/);
    expect(fs.existsSync(fakeReal)).toBe(false);
    // The default path follows WARDEN_HOME, which test/setup.ts points at a temp folder.
    expect(memoryHmacKeyPath()).toBe(join(process.env.WARDEN_HOME!, MEMORY_HMAC_KEY_FILE));
  });

  it("migrates an old content_sha256 column and drops the plain hashes", () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-mig-"));
    try {
      const path = join(dir, "warden.db");
      const old = openDb(path);
      // Make the table look like the earlier build: content_sha256 and the old trigger name.
      old.exec(`DROP TRIGGER memory_versions_forget_columns; DROP TRIGGER memory_versions_append_only_update;
        DROP TABLE schema_version;
        ALTER TABLE memory_versions RENAME COLUMN content_hmac TO content_sha256;
        INSERT INTO memory_files (machine, path, tool, kind, root, first_seen_at, last_seen_at) VALUES ('m', 'p', 'codex', 'rules', 'codex', 't', 't');
        INSERT INTO memory_versions (file_id, version, event, content, content_sha256, size_bytes, captured_at, capture_method, audit_seq)
          VALUES (1, 1, 'add', '1234', '${plainSha("1234")}', 4, 't', 'file', 1);`);
      old.close();
      const db2 = openDb(path);
      const row = db2.prepare("SELECT * FROM memory_versions").get() as MemoryVersionRow & { content_sha256?: string };
      expect(row.content_hmac).toBeNull();
      expect(row).not.toHaveProperty("content_sha256");
      expect(() => db2.prepare("UPDATE memory_versions SET content = 'x'").run()).toThrow(/append-only/);
      db2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("memory path allowlist", () => {
  it("classifies only the allowlisted paths", () => {
    const roots = { home, moved: null };
    const c = (rel: string) => classify(join(home, rel), roots);
    expect(c(".claude/CLAUDE.md")).toMatchObject({ tool: "claude-code", kind: "rules", root: "claude-md" });
    expect(c(".claude/rules/a/b.md")).toMatchObject({ kind: "rules", root: "claude-rules" });
    expect(c(`.claude/${P}/MEMORY.md`)).toMatchObject({ kind: "notes", index: true, project: "-Users-alex-code-demo" });
    expect(c(".claude/agent-memory/reviewer/notes.md")).toMatchObject({ kind: "notes", root: "claude-agent-memory", project: null });
    expect(c(".codex/AGENTS.md")).toMatchObject({ tool: "codex", kind: "rules" });
    expect(c(".codex/memories/x.jsonl")).toMatchObject({ tool: "codex", kind: "notes" });
    for (const rel of [".claude/settings.json", ".claude/history.jsonl", ".claude/projects/x/abc.jsonl", ".claude/projects/x/memory.md",
      ".codex/auth.json", ".codex/AGENTS.override.md", "CLAUDE.md", ".claude/rules/.hidden.md", ".claude/rules/a.png",
      ".claude/agent-memory/x.md", ".claude/projects/x/memory/a.md.tmp", "code/demo/.claude/agent-memory/x/a.md"]) {
      expect(c(rel), rel).toBeNull();
    }
  });

  it("never reads files outside the allowlist, and refuses symlinks that leave it", () => {
    const MARK = "OUTSIDE-MARKER-7f3a";
    write(".claude/history.jsonl", `${MARK} history`);
    write(".claude/projects/x/session.jsonl", `${MARK} transcript`);
    write(".codex/auth.json", `${MARK} auth`);
    write("notes.md", `${MARK} home`);
    write("outside/secret.md", `${MARK} target`);
    write("outside/memory/a.md", `${MARK} folder`);
    write("Documents/private.md", `${MARK} protected`);
    mkdirSync(join(home, ".claude/rules"), { recursive: true });
    symlinkSync(join(home, "outside/secret.md"), join(home, ".claude/rules/escape.md"));
    symlinkSync(join(home, "Documents/private.md"), join(home, ".claude/rules/protected.md"));
    symlinkSync("../../outside", join(home, ".claude/projects/evil"));
    write(`.claude/${P}/real.md`, "inside\n");
    symlinkSync(join(home, `.claude/${P}/real.md`), join(home, ".claude/rules/alias.md"));
    write(".claude/rules/image.png", MARK);
    write(".claude/rules/big.md", "x".repeat(1024 * 1024 + 1));
    write(".claude/rules/binary.md", "a\u0000b");
    execFileSync("mkfifo", [join(home, ".claude/rules/fifo.md")]);

    const touched: string[] = [];
    for (const name of ["openSync", "readFileSync", "lstatSync", "statSync", "readdirSync", "readlinkSync", "realpathSync"] as const) {
      const real = fs[name] as (...a: unknown[]) => unknown;
      vi.spyOn(fs, name).mockImplementation(((p: unknown, ...rest: unknown[]) => {
        touched.push(String(p));
        return real(p, ...rest);
      }) as never);
    }
    newWatcher().scan();
    vi.restoreAllMocks();

    const roots = { home, moved: null };
    for (const p of touched) expect(mayTouch(p, roots), p).toBe(true);
    expect(touched.some((p) => p.includes("/outside") || p.includes("/Documents"))).toBe(false);
    expect(allStored()).not.toContain(MARK);
    expect(versions(".claude/rules/alias.md").map((v) => v.content)).toEqual(["inside\n"]);
    expect(store.livePaths()).toEqual([".claude/projects/-Users-alex-code-demo/memory/real.md", ".claude/rules/alias.md"]);
    const log = logs.join("\n");
    expect(log).toContain("skip .claude/rules/escape.md: the real path leaves the allowlist");
    expect(log).toContain("skip .claude/rules/protected.md: the real path leaves the allowlist");
    expect(log).toContain("skip .claude/rules/big.md: larger than 1 MiB");
    expect(log).toContain("skip .claude/rules/binary.md: not UTF-8 text");
    expect(log).toContain("skip .claude/rules/fifo.md: not a regular file");
  });
});

describe("memory path allowlist: hard links and the open flags", () => {
  it("skips a hard link and opens with O_NOFOLLOW_ANY on macOS", () => {
    write("outside/netrc.md", "OUTSIDE-MARKER-hard");
    mkdirSync(join(home, ".claude/rules"), { recursive: true });
    fs.linkSync(join(home, "outside/netrc.md"), join(home, ".claude/rules/n.md"));
    write(".claude/rules/ok.md", "ok\n");
    const flags: number[] = [];
    const realOpen = fs.openSync;
    vi.spyOn(fs, "openSync").mockImplementation(((p: fs.PathLike, f?: unknown, ...rest: unknown[]) => {
      flags.push(Number(f));
      return (realOpen as (...a: unknown[]) => number)(p, f, ...rest);
    }) as typeof fs.openSync);
    newWatcher().scan();
    vi.restoreAllMocks();
    expect(store.livePaths()).toEqual([".claude/rules/ok.md"]);
    expect(allStored()).not.toContain("OUTSIDE-MARKER");
    expect(logs.join("\n")).toContain("skip .claude/rules/n.md: a hard link");
    if (process.platform === "darwin") for (const f of flags) expect(f & 0x20000000).toBe(0x20000000);
  });
});

describe("memory path allowlist: symlinked tool folder", () => {
  it("does not follow a symlinked ~/.claude out of the allowlist", () => {
    write("dotfiles/claude/CLAUDE.md", "OUTSIDE-MARKER-dot");
    write(`dotfiles/claude/${P}/MEMORY.md`, "OUTSIDE-MARKER-dot");
    symlinkSync(join(home, "dotfiles/claude"), join(home, ".claude"));
    const touched: string[] = [];
    for (const name of ["openSync", "lstatSync", "statSync", "readdirSync"] as const) {
      const real = fs[name] as (...a: unknown[]) => unknown;
      vi.spyOn(fs, name).mockImplementation(((p: unknown, ...rest: unknown[]) => { touched.push(String(p)); return real(p, ...rest); }) as never);
    }
    const w = newWatcher();
    w.scan();
    w.notify(join(home, `.claude/${P}/MEMORY.md`));
    w.flush();
    vi.restoreAllMocks();
    expect(touched.filter((p) => p.includes("dotfiles"))).toEqual([]);
    expect(store.livePaths()).toEqual([]);
    expect(allStored()).not.toContain("OUTSIDE-MARKER");
  });
});

describe("moved and subagent memory folders", () => {
  const settings = (value: unknown) => write(".claude/settings.json", JSON.stringify({ autoMemoryDirectory: value }));

  it("follows a moved Claude Code memory folder and subagent memory", () => {
    settings("~/notes/claude-memory");
    write("notes/claude-memory/MEMORY.md", "- [x](x.md)\n");
    write("notes/claude-memory/x.md", "moved note\n");
    write("notes/claude-memory/data.json", "{}");
    write(".claude/agent-memory/reviewer/MEMORY.md", "agent note\n");
    const w = newWatcher();
    w.scan();
    expect(store.file("notes/claude-memory/x.md")).toMatchObject({ root: "claude-moved-memory", tool: "claude-code", kind: "notes" });
    expect(store.file("notes/claude-memory/MEMORY.md")).toMatchObject({ is_index: 1 });
    expect(store.file("notes/claude-memory/data.json")).toBeUndefined(); // moved folder: Markdown only
    expect(store.file(".claude/agent-memory/reviewer/MEMORY.md")).toMatchObject({ root: "claude-agent-memory", kind: "notes", is_index: 1 });
    expect(logs.join("\n")).toContain("follow the moved Claude Code memory folder");
  });

  it("skips a moved folder outside home, inside a git repo, or over other data", () => {
    const other = realpathSync(mkdtempSync(join(tmpdir(), "warden-mem-other-")));
    try {
      const cases: Array<[unknown, string, () => void]> = [
        [other, "not inside the home folder", () => {}],
        ["~/code/demo/memory", "inside a git repo (code/demo)", () => { write("code/demo/.git/HEAD", "ref"); write("code/demo/memory/a.md", "x"); }],
        ["~/Documents/memory", "protected folder", () => {}],
        ["~/documents/memory", "protected folder", () => mkdirSync(join(home, "Documents/memory"), { recursive: true })],
        ["~/LIBRARY/x", "protected folder", () => {}],
        ["~/.CLAUDE", "other data", () => {}],
        ["~/.SSH/keys", "other data", () => mkdirSync(join(home, ".ssh/keys"), { recursive: true })],
        ["~/.ssh", "other data", () => mkdirSync(join(home, ".ssh"), { recursive: true })],
        ["~/.claude", "other data", () => {}],
        ["~", "not inside the home folder", () => {}],
        ["relative/path", "not absolute", () => {}],
        [42, "not a path", () => {}],
      ];
      for (const [value, why, prepare] of cases) {
        prepare();
        settings(value);
        const lines: string[] = [];
        expect(resolveMovedMemory(home, (l) => lines.push(l)), String(value)).toBeNull();
        expect(lines.join("\n"), String(value)).toContain(why);
      }
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("does not read a moved folder in a git repo", () => {
    write("code/demo/.git/HEAD", "ref");
    write("code/demo/memory/a.md", "repo memory\n");
    settings("~/code/demo/memory");
    newWatcher().scan();
    expect(store.livePaths()).toEqual([]);
    expect(logs.join("\n")).toContain("skip autoMemoryDirectory: the folder is inside a git repo");
  });
});

describe("memory debounce and live watching", () => {
  it("turns a burst of edits into one version with the final content", () => {
    vi.useFakeTimers();
    const w = newWatcher({ debounceMs: 1000 });
    w.start();
    const path = join(home, `.claude/${P}/burst.md`);
    for (let i = 1; i <= 5; i++) {
      write(`.claude/${P}/burst.md`, `edit ${i}\n`);
      w.notify(path);
      vi.advanceTimersByTime(300);
    }
    expect(versions(`.claude/${P}/burst.md`)).toHaveLength(0);
    vi.advanceTimersByTime(1000);
    expect(versions(`.claude/${P}/burst.md`).map((v) => v.content)).toEqual(["edit 5\n"]);
  });

  it("handles an atomic save (temp file and rename)", () => {
    vi.useFakeTimers();
    const rel = `.claude/${P}/atomic.md`;
    write(rel, "old\n");
    const w = newWatcher({ debounceMs: 500 });
    w.start();
    const tmp = write(`.claude/${P}/atomic.md.tmp.123`, "new\n");
    w.notify(tmp);
    unlinkSync(join(home, rel));
    w.notify(join(home, rel));
    renameSync(tmp, join(home, rel));
    w.notify(join(home, rel));
    vi.advanceTimersByTime(600);
    expect(versions(rel).map((v) => [v.event, v.content])).toEqual([["add", "old\n"], ["edit", "new\n"]]);
  });

  it("sees folders and files that appear after the start", async () => {
    // ~/.claude and ~/.codex exist. A new one is found by the rescan, because the home folder itself is not watched.
    mkdirSync(join(home, ".claude"));
    mkdirSync(join(home, ".codex"));
    const w = newWatcher({ watch: true, debounceMs: 50 });
    w.start();
    expect(w.watched()).toEqual([join(home, ".claude"), join(home, ".codex")]);
    // FSEvents can drop events in the first moments of a new stream. In production the rescan catches them.
    await new Promise((r) => setTimeout(r, 500));
    write(".codex/memories/later.md", "codex later\n");
    write(".claude/projects/-new-project/memory/MEMORY.md", "new project\n");
    write(".claude/CLAUDE.md", "global rules\n");
    await vi.waitFor(() => {
      expect(store.livePaths()).toEqual([".claude/CLAUDE.md", ".claude/projects/-new-project/memory/MEMORY.md", ".codex/memories/later.md"]);
    }, { timeout: 8000, interval: 100 });
    expect(w.watched()).toContain(join(home, ".codex", "memories"));
    unlinkSync(join(home, ".codex/memories/later.md"));
    await vi.waitFor(() => expect(versions(".codex/memories/later.md").map((v) => v.event)).toEqual(["add", "delete"]), { timeout: 8000, interval: 100 });
  });
});

describe("memory watcher is read-only", () => {
  it("does not change watched files and opens them read-only", () => {
    const files = [".claude/CLAUDE.md", ".claude/rules/r.md", `.claude/${P}/MEMORY.md`, ".codex/AGENTS.md", ".codex/memories/m.md"]
      .map((rel) => write(rel, `content of ${rel} ${SECRETS.openai_key}\n`));
    const past = new Date("2026-01-01T00:00:00Z");
    for (const f of files) fs.utimesSync(f, past, past);
    const before = files.map((f) => ({ mtime: statSync(f).mtimeMs, mode: statSync(f).mode, content: readFileSync(f, "utf8") }));
    const flags: number[] = [];
    const writes: string[] = [];
    const realOpen = fs.openSync;
    vi.spyOn(fs, "openSync").mockImplementation(((p: fs.PathLike, f?: unknown, ...rest: unknown[]) => {
      if (String(p).startsWith(home)) flags.push(Number(f));
      return (realOpen as (...a: unknown[]) => number)(p, f, ...rest);
    }) as typeof fs.openSync);
    for (const name of ["writeFileSync", "renameSync", "chmodSync", "unlinkSync", "rmSync", "utimesSync", "truncateSync", "appendFileSync", "futimesSync", "fchmodSync"] as const) {
      vi.spyOn(fs, name).mockImplementation(((p: unknown) => { writes.push(`${name} ${String(p)}`); }) as never);
    }
    const w = newWatcher();
    w.start();
    w.notify(files[0]!);
    w.flush();
    w.scan();
    vi.restoreAllMocks();
    expect(writes).toEqual([]);
    expect(flags.length).toBeGreaterThan(0);
    const writeBits = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND;
    for (const f of flags) expect(f & writeBits).toBe(0);
    expect(files.map((f) => ({ mtime: statSync(f).mtimeMs, mode: statSync(f).mode, content: readFileSync(f, "utf8") }))).toEqual(before);
    expect(store.livePaths()).toHaveLength(5);
  });
});

describe("memory CLI and launchd service", () => {
  it("prints the plist without loading it, and status works on a fresh database", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s) };
    initHome({ name: "Alex", noTailscale: true }, io);
    enableMemoryInConfig();
    out.length = 0;
    expect(await runCli(["memory", "install", "--print"], io)).toBe(0);
    const plist = out.join("\n");
    expect(plist).toContain("<string>dev.warden.memory</string>");
    expect(plist).toMatch(/<string>[^<]*dist\/cli\.js<\/string><string>memory<\/string><string>watch<\/string>/);
    expect(plist).toContain("<key>KeepAlive</key><true/>");
    expect(plist).toContain("logs/dev.warden.memory.log");
    expect(plist).not.toContain("@@");
    expect(plist).not.toContain("0.0.0.0");
    const lint = join(home, "lint.plist");
    writeFileSync(lint, plist);
    execFileSync("plutil", ["-lint", lint]);
    expect(fs.existsSync(plistPath(process.env.HOME!))).toBe(false);

    const fakeHome = process.env.HOME!;
    mkdirSync(join(fakeHome, ".claude/rules"), { recursive: true });
    writeFileSync(join(fakeHome, ".claude/rules/cli.md"), "cli rule\n");
    out.length = 0;
    expect(await runCli(["memory", "scan"], io)).toBe(0);
    expect(out.join("\n")).toContain("captured 1");
    out.length = 0;
    expect(await runCli(["memory", "status"], io)).toBe(0);
    const status = out.join("\n");
    expect(status).toContain("service: dev.warden.memory not installed");
    expect(status).toContain("files: 1 (deleted: 0)");
    expect(status).toMatch(/#\d+ add {4}v1 claude-code\/rules \.claude\/rules\/cli\.md/);
    rmSync(join(fakeHome, ".claude"), { recursive: true, force: true });
  });

  it("uses the machine name without a DNS suffix", () => {
    expect(machineName("alex-mac.tail1234.ts.net")).toBe("alex-mac");
    expect(machineName("alex-mac")).toBe("alex-mac");
  });

  it("install and uninstall use the given runner only", async () => {
    const repo = join(home, "repo");
    write("repo/dist/cli.js", "");
    const calls: string[] = [];
    const run = (c: string, a: string[]) => { calls.push([c, ...a].join(" ")); return { status: 0 }; };
    const paths = { node: "/usr/local/bin/node", repo, wardenHome: join(home, "wh"), home, pathEnv: "/usr/bin:/bin" };
    const path = await installMemoryService(paths, run, 501);
    expect(path).toBe(join(home, "Library/LaunchAgents/dev.warden.memory.plist"));
    expect(readFileSync(path, "utf8")).toBe(memoryPlist(paths));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(calls).toEqual([`plutil -lint ${path}`, "launchctl bootout gui/501/dev.warden.memory", `launchctl bootstrap gui/501 ${path}`]);
    expect(uninstallMemoryService(home, run, 501)).toBe(true);
    expect(fs.existsSync(path)).toBe(false);
  });
});

describe("memory forget", () => {
  const A = `.claude/${P}/a.md`;
  const B = `.claude/${P}/b.md`;
  // A fictional leftover that no redaction rule knows.
  const LEAK = j("zebra", "-quartz-", "seventy7");
  const rows = () => db.prepare("SELECT * FROM memory_versions ORDER BY id").all() as MemoryVersionRow[];
  const gateOpen = () => (db.prepare("SELECT open FROM memory_forget_gate WHERE id = 1").get() as { open: number }).open;
  const forgetEntries = () => auditEntries().filter((e) => e.entry.tool === "memory_forget");

  /** a.md: v1, v2 (both with LEAK), tombstone v3. b.md: v1 with LEAK twice. */
  const seed = () => {
    const a = write(A, `- one ${LEAK}\n`);
    write(B, `- ${LEAK} and ${LEAK.toUpperCase()} and ${LEAK}\n`);
    const w = newWatcher();
    w.scan();
    writeFileSync(a, `- one ${LEAK}\n- two\n`);
    w.scan();
    unlinkSync(a);
    w.scan();
    return w;
  };

  it("forgets one version by id and writes one audit entry without content", () => {
    seed();
    const [v1] = versions(A);
    const before = rows();
    const r = store.forget({ ids: [v1!.id], reason: "leaked a fake secret" });
    expect(r).toMatchObject({ dry_run: false, action: "redact", files: 1, versions: 1, matches: 1, version_ids: [v1!.id] });
    const after = rows();
    const changed = after.find((x) => x.id === v1!.id)!;
    expect(changed.content).toBe(FORGOTTEN);
    expect(changed.forgotten_at).toBeTruthy();
    expect(JSON.parse(changed.redactions)).toEqual([{ type: "forgotten", count: 1 }]);
    // The HMAC and the size go with the content. Every other column stays. The other rows do not change.
    expect(changed.content_hmac).toBeNull();
    expect(changed.size_bytes).toBeNull();
    const blank = { content: null, redactions: null, forgotten_at: null, content_hmac: null, size_bytes: null };
    expect({ ...changed, ...blank }).toEqual({ ...before.find((x) => x.id === v1!.id), ...blank });
    expect(after.filter((x) => x.id !== v1!.id)).toEqual(before.filter((x) => x.id !== v1!.id));
    const entries = forgetEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.seq).toBe(r.audit_seq);
    expect(entries[0]!.entry.forget).toEqual({
      action: "redact", reason: "leaked a fake secret", by: ["id"], path: null, version_ids: [v1!.id], file_ids: [v1!.file_id], versions: 1, matches: 1,
      suppressions: ["content"],
    });
    expect(JSON.stringify(entries[0]!.entry)).not.toContain(LEAK);
    expect(audit.verify().ok).toBe(true);
    // Again: nothing left to forget, no second audit entry.
    expect(store.forget({ ids: [v1!.id], reason: "again" }).versions).toBe(0);
    expect(forgetEntries()).toHaveLength(1);
  });

  it("forgets every version of a file by path, and --delete removes the history without reusing version numbers", () => {
    const w = seed();
    const r = store.forget({ path: A, reason: "drop a.md" });
    // The tombstone has no content and stays.
    expect(r).toMatchObject({ files: 1, versions: 2, matches: 2 });
    expect(versions(A).map((x) => [x.version, x.event, x.content])).toEqual([[1, "add", FORGOTTEN], [2, "edit", FORGOTTEN], [3, "delete", null]]);
    expect(versions(B)[0]!.content).toContain(LEAK);

    const d = store.forget({ path: A, delete: true, reason: "drop a.md fully" });
    expect(d).toMatchObject({ action: "delete", files: 1, versions: 3 });
    expect(versions(A)).toEqual([]);
    expect(forgetEntries().at(-1)!.entry.forget).toMatchObject({ action: "delete", by: ["path"], path: A, versions: 3 });
    // a path forget keeps the path out of later captures, until the owner resumes it.
    write(A, "- clean\n");
    expect(w.scan().suppressed).toBe(1);
    expect(versions(A)).toEqual([]);
    expect(store.resumePath(A, "the file is clean now")).toBe(1);
    // The file comes back: the next version number is 4, not 1.
    w.scan();
    expect(versions(A).map((x) => [x.version, x.event])).toEqual([[4, "add"]]);
    expect(() => store.forget({ path: ".claude/rules/none.md", reason: "x" })).toThrow(/No memory file/);
  });

  it("forgets a literal or a regex match across versions and files, and never stores the match text", () => {
    seed();
    const r = store.forget({ match: LEAK, reason: "leftover" });
    // a.md v1 and v2 once each, b.md twice (the upper-case copy differs).
    expect(r).toMatchObject({ files: 2, versions: 3, matches: 4 });
    expect(JSON.stringify(rows())).not.toContain(LEAK);
    expect(versions(B)[0]!.content).toBe(`- ${FORGOTTEN} and ${LEAK.toUpperCase()} and ${FORGOTTEN}\n`);
    const i = store.forget({ match: "ZEBRA-[a-z]+-SEVENTY\\d", regex: true, ignoreCase: true, reason: "the upper-case copy" });
    expect(i).toMatchObject({ versions: 1, matches: 1 });
    expect(JSON.parse(versions(B)[0]!.redactions)).toEqual([{ type: "forgotten", count: 3 }]);
    const stored = JSON.stringify(db.prepare("SELECT entry FROM audit").all());
    expect(stored).not.toContain(LEAK);
    expect(stored).not.toContain(LEAK.toUpperCase());
    expect(stored).not.toContain("ZEBRA-[a-z]");
    expect(stored).not.toContain(createHash("sha256").update(LEAK).digest("hex"));
    expect(forgetEntries().map((e) => e.entry.forget!.by)).toEqual([["literal"], ["regex"]]);
    // a later capture of the same text removes it before Warden stores it.
    write(A, `- back ${LEAK}\n`);
    newWatcher().scan();
    expect(versions(A).at(-1)!.content).toBe(`- back ${FORGOTTEN}\n`);
    expect(JSON.parse(versions(A).at(-1)!.redactions)).toEqual([{ type: "forgotten", count: 1 }]);
    // --path and --match together: only that file.
    const OTHER = j("otter", "-basalt-", "nine9");
    write(A, `- back ${OTHER}\n`);
    write(B, `- ${OTHER}\n`);
    newWatcher().scan();
    expect(store.forget({ path: A, match: OTHER, reason: "x" })).toMatchObject({ files: 1, versions: 1 });
    expect(versions(B).at(-1)!.content).toContain(OTHER);
  });

  it("a dry run changes nothing and shows counts only", () => {
    seed();
    const before = JSON.stringify(rows());
    const auditBefore = auditEntries().length;
    const r = store.forget({ match: LEAK, dryRun: true });
    expect(r).toMatchObject({ dry_run: true, files: 2, versions: 3, matches: 4, audit_seq: null });
    expect(JSON.stringify(rows())).toBe(before);
    expect(auditEntries()).toHaveLength(auditBefore);
    expect(store.forget({ match: LEAK, delete: true, dryRun: true })).toMatchObject({ action: "delete", versions: 3 });
    expect(JSON.stringify(rows())).toBe(before);
  });

  it("refuses unclear input and does not echo the pattern", () => {
    seed();
    expect(() => store.forget({ reason: "x" })).toThrow(/needs --id, --path or --match/);
    expect(() => store.forget({ match: LEAK })).toThrow(/needs --reason/);
    expect(() => store.forget({ match: LEAK, reason: "   " })).toThrow(/needs --reason/);
    expect(() => store.forget({ ids: [99999], reason: "x" })).toThrow(/No memory version with id 99999/);
    expect(() => store.forget({ match: "", reason: "x" })).toThrow(/must not be empty/);
    expect(() => store.forget({ match: "a*", regex: true, reason: "x" })).toThrow(/must not match empty text/);
    let message = "";
    try { store.forget({ match: `(${LEAK}`, regex: true, reason: "x" }); } catch (e) { message = (e as Error).message; }
    expect(message).toBe("--match is not a valid regular expression.");
    // A literal with regex characters is literal.
    expect(store.forget({ match: "a*", reason: "x", dryRun: true }).versions).toBe(0);
  });

  it("ordinary updates and deletes stay blocked after a forget, and the gate cannot leak out of a transaction", () => {
    seed();
    store.forget({ match: LEAK, reason: "leftover" });
    expect(gateOpen()).toBe(0);
    expect(() => db.prepare("UPDATE memory_versions SET content = 'x'").run()).toThrow(/append-only/);
    expect(() => db.prepare("DELETE FROM memory_versions").run()).toThrow(/append-only/);
    // A failure inside the forget transaction rolls the gate back with everything else.
    const spy = vi.spyOn(audit, "append").mockImplementation(() => { throw new Error("disk full"); });
    expect(() => store.forget({ path: B, delete: true, reason: "x" })).toThrow(/disk full/);
    spy.mockRestore();
    expect(gateOpen()).toBe(0);
    expect(versions(B)).toHaveLength(1);
    expect(() => db.prepare("DELETE FROM memory_versions").run()).toThrow(/append-only/);
    // With the gate open, only the content columns can change.
    expect(() => db.transaction(() => {
      db.prepare("UPDATE memory_forget_gate SET open = 1").run();
      db.prepare("UPDATE memory_versions SET content_hmac = 'x', forgotten_at = 'now'").run();
    })()).toThrow(/only the content/);
    expect(() => db.transaction(() => {
      db.prepare("UPDATE memory_forget_gate SET open = 1").run();
      db.prepare("UPDATE memory_versions SET size_bytes = 1, forgotten_at = 'now'").run();
    })()).toThrow(/only the content/);
    expect(() => db.transaction(() => {
      db.prepare("UPDATE memory_forget_gate SET open = 1").run();
      db.prepare("UPDATE memory_versions SET event = 'edit' WHERE event = 'delete'").run();
    })()).toThrow(/only the content/);
    expect(gateOpen()).toBe(0);
    expect(() => db.prepare("UPDATE memory_forget_gate SET open = 2").run()).toThrow(/CHECK/);
  });

  it("the CLI forgets with a dry run first, then with a reason", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s) };
    initHome({ name: "Alex", noTailscale: true }, io);
    enableMemoryInConfig();
    const fakeHome = process.env.HOME!;
    mkdirSync(join(fakeHome, ".claude/rules"), { recursive: true });
    writeFileSync(join(fakeHome, ".claude/rules/forget.md"), `rule ${LEAK}\n`);
    const keyPath = join(process.env.WARDEN_HOME!, MEMORY_HMAC_KEY_FILE);
    rmSync(keyPath, { force: true });
    expect(await runCli(["memory", "status"], io), err.join("\n")).toBe(0);
    expect(fs.existsSync(keyPath)).toBe(false); // status does not create the key
    expect(await runCli(["memory", "scan"], io)).toBe(0);
    // scan creates the key in the temp WARDEN_HOME, never in the real home.
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    out.length = 0;
    expect(await runCli(["memory", "forget", "--match", LEAK, "--dry-run"], io), err.join("\n")).toBe(0);
    expect(out).toEqual(["dry run: would redact 1 match in 1 version of 1 file, and 0 owner notes. Nothing changed."]);
    expect(await runCli(["memory", "forget", "--match", LEAK], io)).toBe(1);
    expect(err.join("\n")).toContain("--reason");
    out.length = 0;
    expect(await runCli(["memory", "forget", "--path", join(fakeHome, ".claude/rules/forget.md"), "--reason", "test"], io)).toBe(0);
    expect(out[0]).toMatch(/^redacted 1 match in 1 version of 1 file, and 0 owner notes \(ids \d+\)\. Audit entry \d+\.$/);
    rmSync(join(fakeHome, ".claude"), { recursive: true, force: true });
  });
});

describe("memory service: status, node path and log rotation", () => {
  it("shows the memory job state from launchctl print only", () => {
    const calls: string[] = [];
    const reader = (stdout: string | null, status = 0) => (c: string, a: string[]) => { calls.push([c, ...a].join(" ")); return { status, stdout }; };
    expect(memoryServiceState(home, 501, reader("state = running"))).toBe("not installed");
    expect(calls).toEqual([]);
    write("Library/LaunchAgents/dev.warden.memory.plist", "<plist/>");
    expect(memoryServiceState(home, 501, reader("\tstate = running\n\tpid = 4242\n"))).toBe("running (pid 4242)");
    expect(memoryServiceState(home, 501, reader(null, 113))).toBe("not loaded");
    expect(calls).toEqual(["launchctl print gui/501/dev.warden.memory", "launchctl print gui/501/dev.warden.memory"]);
  });

  it.runIf(process.platform === "darwin")("warden service status lists the memory job", async () => {
    const out: string[] = [];
    const io = { out: (s: string) => out.push(s), err: () => {} };
    await runCli(["service", "status"], io);
    expect(out).toContain("dev.warden.memory: not installed");
  });

  it("finds a changed node path in the installed plist", () => {
    const paths = { node: "/opt/homebrew/Cellar/node/24.1.0/bin/node", repo: join(home, "repo"), wardenHome: join(home, "wh"), home, pathEnv: "/usr/bin" };
    expect(installedNode(home)).toBeNull();
    expect(nodeDrift(home, paths.node)).toBeNull();
    write("Library/LaunchAgents/dev.warden.memory.plist", memoryPlist(paths));
    expect(installedNode(home)).toBe(paths.node);
    expect(nodeDrift(home, paths.node)).toBeNull();
    expect(nodeDrift(home, "/opt/homebrew/Cellar/node/24.2.0/bin/node")).toBe(
      `The service uses node ${paths.node}, but this Warden runs on /opt/homebrew/Cellar/node/24.2.0/bin/node. That file is gone. Run warden memory install to update it.`);
    write("Library/LaunchAgents/dev.warden.memory.plist", memoryPlist({ ...paths, node: "/opt/a&b/node" }));
    expect(installedNode(home)).toBe("/opt/a&b/node");
  });

  it("rotates the log by size and keeps three old files", () => {
    const log = write("logs/m.log", "x".repeat(100));
    expect(rotateLog(log, 1000, 3)).toBe(false);
    for (let n = 1; n <= 5; n++) {
      writeFileSync(log, String(n).repeat(1000));
      expect(rotateLog(log, 1000, 3)).toBe(true);
      expect(statSync(log).size).toBe(0);
    }
    expect(readFileSync(`${log}.1`, "utf8")).toBe("5".repeat(1000));
    expect(readFileSync(`${log}.2`, "utf8")).toBe("4".repeat(1000));
    expect(readFileSync(`${log}.3`, "utf8")).toBe("3".repeat(1000));
    expect(fs.existsSync(`${log}.4`)).toBe(false);
    expect(statSync(`${log}.1`).mode & 0o777).toBe(0o600);
    expect(rotateLog(join(home, "logs/none.log"))).toBe(false);
  });
});

// fictional values, built from parts at runtime so that no full token sits in the source file.
const TG = j("123456789", ":", "AA", "x".repeat(33));
const HEX32 = j("9f86d081884c7d65", "9a2feaa0c55ad015");
const HEX40 = j("2fd4e1c67a2d28fc", "ed849ee1bb76e739", "1b93eb12");
const HEX64 = j(HEX32, HEX32);

describe("memory redaction: known gaps", () => {
  const POSITIVE: Array<[string, string, string]> = [
    [`the bot token is ${TG} thanks`, "telegram_bot_token", TG],
    [`token:${TG}.`, "telegram_bot_token", TG],
    [`(${TG}),`, "telegram_bot_token", TG],
    [`curl https://api.telegram.org/bot${TG}/getMe`, "telegram_bot_token", TG],
    [j("id ", "1234567890", ":", "AAF", "y-_".repeat(10), "zz"), "telegram_bot_token", "y-_y-_y-_"],
    ["the credentials are alice/hunter2", "credential_pair", "hunter2"],
    ["creds: user/pass", "credential_pair", "user/pass"],
    ["login is alice / hunter2.", "credential_pair", "hunter2"],
    ["username and password are a/b", "credential_pair", "a/b"],
    ["The login for the NAS is admin/S3cret!, see above", "credential_pair", "S3cret"],
    ['Creds = "bob/Tr0ub4dor"', "credential_pair", "Tr0ub4dor"],
    [`x-api-key ${HEX32}`, "hex_token", HEX32],
    [`auth token ${HEX32.toUpperCase()} in the header`, "hex_token", HEX32.toUpperCase()],
    [`send it with the secret ${HEX32}`, "hex_token", HEX32],
    [`remember ${HEX40} for later`, "hex_token", HEX40],
    [`a value (${HEX64}).`, "hex_token", HEX64],
    [`the token for git push ${HEX40}`, "hex_token", HEX40],
  ];
  for (const [input, type, gone] of POSITIVE) {
    it(`redacts ${type}: ${input.slice(0, 28)}`, () => {
      const { text, redactions } = redact(`Note for Alex.\n${input}\nEnd.`);
      expect(redactions).toEqual([{ type, count: 1 }]);
      expect(text).toContain(`[REDACTED:${type}]`);
      expect(text).not.toContain(gone);
      expect(text).toContain("Note for Alex.");
      expect(text).toContain("\nEnd.");
    });
  }

  it("keeps the cue words and the sentence around the value", () => {
    expect(redact(`the bot token is ${TG} thanks`).text).toBe("the bot token is [REDACTED:telegram_bot_token] thanks");
    expect(redact("login is alice / hunter2.").text).toBe("login is [REDACTED:credential_pair].");
    expect(redact("username and password are a/b").text).toBe("username and password are [REDACTED:credential_pair]");
    expect(redact(`x-api-key ${HEX32} ok`).text).toBe("x-api-key [REDACTED:hex_token] ok");
  });

  it("keeps the near misses", () => {
    const prose = [
      // Telegram: a 34-character tail, a 36-character tail, a 7-digit id, an 11-digit id and a clock time.
      j("123456789", ":", "AA", "x".repeat(32)),
      j("123456789", ":", "AA", "x".repeat(34)),
      j("1234567", ":", "AA", "x".repeat(33)),
      j("12345678901", ":", "AA", "x".repeat(33)),
      "Meet at 12:30, room 4.",
      // Credential pairs: prose pairs, stop words, paths, URLs, no slash.
      "The credentials are stored in 1Password.",
      "The credentials are read/write for the team.",
      "The login is at /settings/login. The login is https://example.com/a.",
      "Credentials are ~/.aws/credentials. Creds are on/off per host.",
      "The login is $USER/$PASS. Login: required.",
      // Hex: git context, UUIDs, 31 hex after an auth word, 39 hex alone, digits only.
      `commit ${HEX40}`,
      `git show ${HEX40}`,
      `git revert --no-edit ${HEX40}`,
      `sha: ${HEX40}. sha256: ${HEX64}`,
      `See https://github.com/alex/demo/commit/${HEX40} for the fix.`,
      `The auth fix landed in commit ${HEX40}.`,
      `Fixed in a git rebase, then ${HEX40} was the tip.`,
      "token id 550e8400-e29b-41d4-a716-446655440000",
      `token ${HEX32.slice(0, 31)}`,
      `remember ${HEX40.slice(0, 39)}`,
      "order 1234567890123456789012345678901234567890",
    ].join("\n");
    expect(redact(prose)).toEqual({ text: prose, redactions: [] });
  });

  it("logs the new types on the version row, in the audit entry and in the log line, never the value", () => {
    write(`.claude/${P}/gaps.md`, `bot ${TG}\ncreds: alice/hunter2\nx-api-key ${HEX32}\n`);
    newWatcher().scan();
    const [v] = versions(`.claude/${P}/gaps.md`);
    const expected = [{ type: "credential_pair", count: 1 }, { type: "hex_token", count: 1 }, { type: "telegram_bot_token", count: 1 }];
    expect(JSON.parse(v!.redactions)).toEqual(expected);
    expect(auditEntries().at(-1)!.entry.memory?.redactions).toEqual(expected);
    expect(logs.join("\n")).toContain("redacted credential_pairx1,hex_tokenx1,telegram_bot_tokenx1");
    for (const secret of [TG, "hunter2", HEX32]) {
      expect(allStored()).not.toContain(secret);
      expect(logs.join("\n")).not.toContain(secret);
    }
  });
});

describe("memory HMAC key: Time Machine exclusion", () => {
  let keyHome: string;
  beforeEach(() => { keyHome = mkdtempSync(join(tmpdir(), "warden-tm-home-")); });
  afterEach(() => rmSync(keyHome, { recursive: true, force: true }));
  const fake = (fail?: Error) => {
    const calls: Array<{ file: string; args: string[]; timeout: number }> = [];
    const run = (file: string, args: string[], options: { timeout: number }) => {
      calls.push({ file, args, timeout: options.timeout });
      if (fail) throw fail;
    };
    return { calls, run };
  };
  const darwin = { platform: "darwin" as const, hasTmutil: () => true };

  it("excludes a new key with tmutil addexclusion (no -p), once, and not again on a later load", () => {
    const path = join(keyHome, MEMORY_HMAC_KEY_FILE);
    const { calls, run } = fake();
    loadMemoryHmacKey(path, undefined, { ...darwin, run });
    expect(calls).toEqual([{ file: TMUTIL, args: ["addexclusion", path], timeout: 5000 }]);
    expect(TMUTIL).toBe("/usr/bin/tmutil");
    loadMemoryHmacKey(path, undefined, { ...darwin, run });
    expect(calls).toHaveLength(1);
  });

  it("a tmutil failure does not throw: it warns with the manual command and the key still loads", () => {
    const path = join(keyHome, MEMORY_HMAC_KEY_FILE);
    const { calls, run } = fake(new Error("spawnSync /usr/bin/tmutil ETIMEDOUT"));
    const warnings: string[] = [];
    const key = loadMemoryHmacKey(path, undefined, { ...darwin, run, warn: (m) => warnings.push(m) });
    expect(key).toHaveLength(32);
    expect(calls).toHaveLength(1);
    expect(warnings).toEqual([expect.stringContaining(`Run: tmutil addexclusion ${path}`)]);
  });

  it("skips off macOS, without tmutil, and with the real tmutil under a test run", () => {
    const { calls, run } = fake();
    expect(excludeFromTimeMachine("/x/key", { platform: "linux", hasTmutil: () => true, run })).toBe(false);
    expect(excludeFromTimeMachine("/x/key", { platform: "darwin", hasTmutil: () => false, run })).toBe(false);
    expect(calls).toEqual([]);
    expect(excludeFromTimeMachine("/x/key", { ...darwin, env: { VITEST: "true" } })).toBe(false);
  });

  it("setup and memory install exclude an existing key and skip a missing one", () => {
    const path = join(keyHome, MEMORY_HMAC_KEY_FILE);
    const { calls, run } = fake();
    expect(protectMemoryKey(path, { ...darwin, run })).toBe(false);
    expect(calls).toEqual([]);
    loadMemoryHmacKey(path);
    expect(protectMemoryKey(path, { ...darwin, run })).toBe(true);
    expect(calls).toEqual([{ file: TMUTIL, args: ["addexclusion", path], timeout: 5000 }]);
    const failed = fake(new Error("exit 1"));
    expect(protectMemoryKey(path, { ...darwin, run: failed.run, warn: () => {} })).toBe(false);
  });

  it("setup.mjs and the memory install command call the exclusion with the key path", () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const setup = readFileSync(join(root, "scripts", "setup.mjs"), "utf8");
    expect(setup).toMatch(/protectMemoryKey\(paths\.memoryKey\(home\)\)/);
    const cli = readFileSync(join(root, "src", "cli", "memory.ts"), "utf8");
    const install = cli.slice(cli.indexOf('if (sub === "install")'), cli.indexOf('if (sub === "uninstall")'));
    expect(install).toMatch(/protectMemoryKey\(keyPath, \{ warn: io\.err \}\)/);
    expect(install).toMatch(/const keyPath = memoryHmacKeyPath\(service\.wardenHome\)/);
  });
});
