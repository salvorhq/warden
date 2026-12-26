import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CODEX_STEPS, codexCommand, codexToml } from "../src/codex-setup.js";

// Each test runs the real command in a new, empty HOME. No test reads or writes the ~/.codex of the person who runs it.
const URL_ = "http://127.0.0.1:7410/mcp";
const TOKEN = "wdn_not-a-real-token";
const HEADERS = `http_headers = { Authorization = "Bearer ${TOKEN}" }`;
const ENTRY = `[mcp_servers.warden]\nurl = "${URL_}"\n${HEADERS}\ntool_timeout_sec = 150\n`;
const SHELLS = ["/bin/bash", "/bin/zsh"].filter((s) => existsSync(s));

const LOCK = ".config.toml.warden-lock";

let home: string;
let file: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "warden-codex-"));
  file = join(home, ".codex", "config.toml");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const env = (more = {}) => ({ HOME: home, PATH: "/usr/bin:/bin", ...more });
/** The files in ~/.codex, without the lock file that stays there. */
const files = () => readdirSync(join(home, ".codex")).filter((name) => name !== LOCK).sort();
/** `perl` is code that runs before the script. It makes a system call fail, or changes a file at a fixed time. */
function run(o: { shell?: string; url?: string; token?: string | Buffer; perl?: string } = {}) {
  if (o.perl) writeFileSync(join(home, "Before.pm"), `package Before;\nuse Fcntl;\nmy $file = "$ENV{HOME}/.codex/config.toml";\n${o.perl}\n1;\n`);
  const r = spawnSync(o.shell ?? "/bin/bash", ["-c", codexCommand(o.url ?? URL_)], { input: o.token instanceof Buffer ? o.token : (o.token ?? TOKEN) + "\n", encoding: "utf8", cwd: home,
    env: env(o.perl ? { PERL5LIB: home, PERL5OPT: "-MBefore" } : {}) });
  return { code: r.status, out: r.stdout + r.stderr };
}
const seed = (text: string | Buffer) => { mkdirSync(join(home, ".codex"), { recursive: true }); writeFileSync(file, text); chmodSync(file, 0o644); };
const read = () => readFileSync(file, "utf8");
/** Runs the command on this text two times. Both runs must give the same file, mode 0600, with no other file next to it. */
function update(text: string): string {
  seed(text);
  const first = run();
  expect(first).toMatchObject({ code: 0 });
  const result = read();
  expect(run().code).toBe(0);
  expect(read()).toBe(result);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(files()).toEqual(["config.toml"]);
  return result;
}
function refuses(text: string | Buffer, reason: RegExp | string, o: Parameters<typeof run>[0] = {}) {
  seed(text);
  const { code, out } = run(o);
  expect(out).toMatch(reason);
  expect(out).toContain("Nothing changed");
  expect(out).toContain("follow the manual steps in the Warden setup.\nNever add the token through a symlink.");
  expect(out).not.toContain(TOKEN);
  expect(code).toBe(1);
  expect(readFileSync(file)).toEqual(Buffer.from(text));
  expect(statSync(file).mode & 0o777).toBe(0o644);
  expect(files()).toEqual(["config.toml"]);
}

/** A second, independent TOML parser: tomllib of Python 3.11 or later. Computers without it skip only these tests. From 3.15, it reads TOML 1.1. */
const python = ["python3", "python3.14", "python3.13", "python3.12", "python3.11"].find((p) => spawnSync(p, ["-I", "-c", "import tomllib"]).status === 0);
const toml11 = !!python && spawnSync(python, ["-I", "-c", "import sys; sys.exit(sys.version_info < (3, 15))"]).status === 0;
function parseToml(text: string): any {
  const r = spawnSync(python!, ["-I", "-c", "import sys, tomllib, json; print(json.dumps(tomllib.loads(sys.stdin.buffer.read().decode()), default=str))"], { input: text, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}

const VALID = [
  "2024-02-29", "2000-02-29", "2025-12-31T23:59:59.999Z", "2025-04-30 00:00:00+23:59", "23:59:59", "-0", "+0.0", "1e06", "6.02_2E-2_3",
  "9223372036854775807", "-9223372036854775808", "0x7FFFFFFFFFFFFFFF", "0o0777777777777777777777", "0b0",
  "0x00000000000000001", "0x0000_0000_0000_0000_0000", "0x00007fff_ffffffffffff", "0x0000000000000000007FFFFFFFFFFFFFFF", `0o${"0".repeat(30)}777777777777777777777`, `0b${"0".repeat(70)}${"1".repeat(63)}`,
  String.raw`"\uD7FF\uE000\U0010FFFF\U0000FFFF"`,
  '""""a"""""', "\'\'\'\'a\'\'\'\'\'", '"""a\\\n   b"""', "[ 1, [ 'a', ], # c\n ]", "{ }", "{ b.c = 1, b.d = 2 }",
];
/** Invalid in TOML 1.0, which Warden uses, and valid in TOML 1.1. */
const VALID_IN_1_1 = [String.raw`"\x41"`, "{ b = 1\n}", "07:32"];
const INVALID = [
  ...VALID_IN_1_1,
  "2025-02-31", "2025-02-29", "1900-02-29", "2025-04-31", "2025-06-31", "2025-09-31", "2025-11-31", "2025-13-01", "2025-00-10", "2025-01-00", "2025-01-32", "2025-1-1",
  "26:59:31", "24:00:00", "23:60:00", "23:59:61", "23:59:60", "2025-01-01T04:30:60Z", "2016-12-31T23:59:60Z", "2017-01-01T00:59:60+01:00", "2016-12-31 23:59:60.5", "07:32:00.", "2025-01-01T24:00:00Z", "2025-01-01T00:00:00+24:00", "2025-01-01T00:00:00-01:60", "2025-01-01T",
  "\u0661\u0662:\u0660\u0660:\u0660\u0660",
  String.raw`"\uD800"`, String.raw`"\udfff"`, String.raw`"\U0000D800"`, String.raw`"\U00110000"`, String.raw`"\UFFFFFFFF"`, String.raw`"\u12"`, String.raw`"""\uD800"""`,
  "1.", ".5", "+.5", "1.e2", "1e", "1e1.5", "01", "-01", "00", "01.5", "1__0", "_1", "1_", "1_.5", "1._5", "+0x1", "0X1", "0x", "0x_1", "0o8", "0b2", "Inf", "NaN", "True",
  "9223372036854775808", "-9223372036854775809", "0x8000000000000000", "0x10000000000000000", "0o1000000000000000000000", `0b1${"0".repeat(63)}`,
  "0x00008000000000000000", "0x000010000000000000000", "0o0001000000000000000000000", `0b0001${"0".repeat(63)}`,
  '"a\u0001b"', '"a\u007fb"', '"a\nb"', "'a\nb'", '"""a""""""', "\'\'\'a", "[1 2]", "[,]", "[1,,2]", "{ b = 1 c = 2 }", "{ b = 1, b.c = 2 }", "1 # a\u0001", "1\rb = 2", "1\r",
];

describe("the Codex snippet", () => {
  it("holds the address and a placeholder for the token", () => {
    expect(codexToml(URL_)).toBe(`[mcp_servers.warden]\nurl = "${URL_}"\nhttp_headers = { Authorization = "Bearer <token>" }`);
    expect(codexToml(URL_, true)).toBe(`${codexToml(URL_)}\ntool_timeout_sec = 150`);
  });
  it("escapes the address", () => {
    expect(codexToml('http://a/"\\\n')).toContain('url = "http://a/\\"\\\\\\u000A"');
  });
});

describe("the Codex command, as text", () => {
  it("is safe to paste into zsh and bash", () => {
    const command = codexCommand(URL_);
    // An interactive shell expands "!", completes on a tab, and cuts a very long line.
    expect(command).not.toMatch(/[!\t]/);
    expect(command).not.toMatch(/[^\n\x20-\x7e]/);
    for (const line of command.split("\n")) expect(line.length).toBeLessThanOrEqual(80);
    // One script in single quotes, so the shell expands nothing in it.
    expect(command.slice(command.indexOf("perl -e '") + 9, command.lastIndexOf("'"))).not.toContain("'");
    for (const shell of SHELLS) expect(spawnSync(shell, ["-n", "-c", command]).status).toBe(0);
  });
  it("quotes an address with shell characters", () => {
    expect(run({ url: "http://a.example/mcp?x='$(touch pwned)'&y=\"\\" }).code).toBe(0);
    expect(read()).toContain(`url = "http://a.example/mcp?x='$(touch pwned)'&y=\\"\\\\"`);
    expect(existsSync(join(home, "pwned"))).toBe(false);
  });
});

describe("the Codex command, on a new file", () => {
  it.each(SHELLS)("creates the folder and the file with %s", (shell) => {
    const { code, out } = run({ shell });
    expect(code).toBe(0);
    expect(read()).toBe(ENTRY);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, ".codex")).mode & 0o777).toBe(0o700);
    expect(out).toContain("Quit Codex");
    expect(out).not.toContain(TOKEN);
  });
  it("fills an empty file", () => expect(update("")).toBe(ENTRY));
  it("escapes the token", () => {
    expect(run({ token: 'a"b\\c\x01d' }).code).toBe(0);
    expect(read()).toContain('"Bearer a\\"b\\\\c\\u0001d"');
  });
  it("needs a token and a real address, and then creates nothing", () => {
    expect(run({ token: "" })).toMatchObject({ code: 1, out: expect.stringContaining("no token") });
    expect(run({ url: "<warden-mcp-url>" })).toMatchObject({ code: 1, out: expect.stringContaining("<warden-mcp-url>") });
    expect(existsSync(join(home, ".codex"))).toBe(false);
  });
  it.each(SHELLS)("stops when the input ends before Enter, and does not use the part that it got: %s (review 2 m2)", (shell) => {
    const partial = (input: string) => {
      const r = spawnSync(shell, ["-c", codexCommand(URL_)], { input, encoding: "utf8", cwd: home, env: env() });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("Nothing changed");
      expect(r.stdout + r.stderr).not.toContain("wdn_");
    };
    partial("wdn_part");
    partial("");
    expect(existsSync(join(home, ".codex"))).toBe(false);
    seed(ENTRY);
    partial("wdn_part");
    expect(read()).toBe(ENTRY);
  });
  it("takes the token from another command", () => {
    const r = spawnSync("/bin/bash", ["-c", codexCommand(URL_, [`printf '%s\\n' ${TOKEN}`])], { encoding: "utf8", env: env() });
    expect(r.status).toBe(0);
    expect(read()).toBe(ENTRY);
  });
  // Each line runs in the shell before the command, as in a terminal where the owner set it.
  const settings = ["", "set -a", "export token=old", "set -x", "set -v", "set -axv; export token=old"];
  it.each(SHELLS.flatMap((shell) => settings.flatMap((before) => [false, true].map((saved) => [shell, before, saved] as const))))(
    "never shows the token in the arguments, the environment or the output: %s, %j, saved token: %s", (shell, before, saved) => {
      const log = join(home, "seen");
      // A stand-in for perl writes its own arguments and environment, then runs the real one. It looks at no other process.
      const stub = join(home, "perl");
      writeFileSync(stub, `#!/bin/bash\n{ printf '%s\\n' "$@"; env; } > '${log}'\nexec /usr/bin/perl "$@"\n`);
      chmodSync(stub, 0o755);
      writeFileSync(join(home, "token"), TOKEN + "\n");
      const command = codexCommand(URL_, saved ? [`cat '${join(home, "token")}'`] : undefined).replace("/usr/bin/perl", stub);
      const r = spawnSync(shell, ["-c", `${before}\n${command}`], { input: TOKEN + "\n", encoding: "utf8", env: env() });
      expect(r.status).toBe(0);
      expect(r.stdout + r.stderr).not.toContain(TOKEN);
      const seen = readFileSync(log, "utf8");
      expect(seen).toContain("mcp_servers");
      expect(seen).toContain(`MCP_URL=${URL_}`);
      expect(seen).not.toContain(TOKEN);
      expect(read()).toBe(ENTRY);
    });
});

describe("the Codex command, on a file with settings", () => {
  it("adds the entry after a file with no mcp_servers table", () => {
    const text = '# my settings\nmodel = "gpt-5" # keep\n\n[tui]\ntheme = "dark"\n';
    expect(update(text)).toBe(`${text}\n${ENTRY}`);
    expect(update("a = 1")).toBe(`a = 1\n\n${ENTRY}`);
    expect(update("a = [inf, -nan, 07:32:00] # end")).toBe(`a = [inf, -nan, 07:32:00] # end\n\n${ENTRY}`);
    expect(update("# only a comment")).toBe(`# only a comment\n\n${ENTRY}`);
  });
  it("updates an entry in place and keeps its other keys, its comments and its sub-tables", () => {
    expect(update(`# top
[mcp_servers.before]
command = "npx" # one
args = [
  "-y", # two
  "[mcp_servers.warden]",
]

# Warden
[mcp_servers.warden] # mine
enabled = true
url = "http://old.example/mcp" # address
bearer_token_env_var = "WARDEN_TOKEN"
# slow
tool_timeout_sec = 300

[mcp_servers.warden.tools.ask]
approval_mode = "approve"

[mcp_servers.after]
url = "http://after.example/mcp"
bearer_token_env_var = "AFTER_TOKEN"
`)).toBe(`# top
[mcp_servers.before]
command = "npx" # one
args = [
  "-y", # two
  "[mcp_servers.warden]",
]

# Warden
[mcp_servers.warden] # mine
${HEADERS}
enabled = true
url = "${URL_}" # address
# slow
tool_timeout_sec = 300

[mcp_servers.warden.tools.ask]
approval_mode = "approve"

[mcp_servers.after]
url = "http://after.example/mcp"
bearer_token_env_var = "AFTER_TOKEN"
`);
  });
  it("replaces an old token and keeps the other headers", () => {
    expect(update('[mcp_servers.warden]\nhttp_headers = { "X-Team" = "a, }", authorization = "Bearer old" }\nurl = "http://127.0.0.1:7410/old"\ntool_timeout_sec = 9\n'))
      .toBe(`[mcp_servers.warden]\nhttp_headers = { Authorization = "Bearer ${TOKEN}", "X-Team" = "a, }" }\nurl = "${URL_}"\ntool_timeout_sec = 9\n`);
  });
  it.each([
    '[mcp_servers.other.tools.ask]\napproval_mode = "approve"\n\n[mcp_servers]\nother.command = "npx"\n',
    "[a.b.c.d]\nx = 1\n[a]\nb.y = 1\nb.c.z = 1\n", "[[a.b.c]]\nx = 1\n[a]\nb.y = 1\n[[a.b.c]]\nx = 2\n",
    "[a.b.c]\n[a]\nb.x = 1\n[a.b.d]\n",
  ])("refuses a dotted key that extends an implicit table, because Codex 0.179.0 does not load that form: %j", (text) => {
    refuses(text, /not valid TOML/);
  });
  it.each([
    "[a.b.c]\n[a]\nb.x = 1\n[a.b]\n", "[a.b.c]\n[a]\nb.c.x = 1\n", "[a.b.c]\n[a]\nb.c = 1\n", "[a.b.c]\n[a]\nb = 1\n", "[a.b.c]\n[a]\nb.x = 1\nb.x = 2\n",
    "[a.b.c]\n[a]\nb.x = 1\n[a]\n", "[a.b.c]\ny = 1\n[a]\nb.c.y.x = 1\n", "[a.b.c]\n[a]\nb.x = 1\nb.x.y = 1\n", "[[a.b]]\n[a]\nb.x = 1\n", "[a.b.c]\n[a]\nb.x = 1\n[[a.b]]\n",
  ])("refuses a dotted key or a header that defines a table again: %j (review 4 m2)", (text) => {
    refuses(text, /not valid TOML/);
    if (python) expect(() => parseToml(text)).toThrow();
  });
  it("updates a table of headers", () => {
    expect(update('[mcp_servers.warden]\nurl = "http://127.0.0.1:7410/old"\ntool_timeout_sec = 9\n[mcp_servers.warden.http_headers]\nAuthorization = "Bearer old" # t\nX = "1"\n'))
      .toBe(`[mcp_servers.warden]\nurl = "${URL_}"\ntool_timeout_sec = 9\n[mcp_servers.warden.http_headers]\nAuthorization = "Bearer ${TOKEN}" # t\nX = "1"\n`);
    expect(update("[mcp_servers.warden.http_headers]\n"))
      .toBe(`[mcp_servers.warden.http_headers]\nAuthorization = "Bearer ${TOKEN}"\n\n[mcp_servers.warden]\nurl = "${URL_}"\ntool_timeout_sec = 150\n`);
  });
  it.each([
    ['[mcp_servers]\nother = { command = "a" } # o\nwarden = { url = "x", bearer_token_env_var = "T", enabled = true } # w\n[z]\na = 1\n',
      `[mcp_servers]\nother = { command = "a" } # o\nwarden = { url = "${URL_}", ${HEADERS}, tool_timeout_sec = 150, enabled = true } # w\n[z]\na = 1\n`],
    ['mcp_servers.warden = { url = "x", tool_timeout_sec = 5 }\n[z]\na = 1\n',
      `mcp_servers.warden = { url = "${URL_}", ${HEADERS}, tool_timeout_sec = 5 }\n[z]\na = 1\n`],
    ['mcp_servers = { other = { command = "a" } }\n',
      `mcp_servers = { warden = { url = "${URL_}", ${HEADERS}, tool_timeout_sec = 150 }, other = { command = "a" } }\n`],
  ])("updates an inline table: %s", (before, after) => expect(update(before)).toBe(after));
  it("adds the entry after other servers in an [mcp_servers] table", () => {
    const text = '[mcp_servers]\nother = { command = "a" }\n';
    expect(update(text)).toBe(`${text}\n${ENTRY}`);
  });
  it.each(['["mcp_servers"."warden"]', "[ 'mcp_servers' . warden ]", '["mcp\\u005fservers".warden]'])("knows the quoted table name %s", (name) => {
    expect(update(`${name}\n"url" = 'x'\n'bearer_token_env_var' = "T"\ntool_timeout_sec = 1\n`)).toBe(`${name}\n${HEADERS}\n"url" = "${URL_}"\ntool_timeout_sec = 1\n`);
  });
  it.each(['"\\u0077arden"', '"\\U00000077arden"', '"\\u0077\\u0061rden"'])("reads exactly four or eight digits of an escape in a key: %s", (key) => {
    expect(update(`[mcp_servers.${key}]\nurl = "x"\n`)).toBe(`[mcp_servers.${key}]\n${HEADERS}\ntool_timeout_sec = 150\nurl = "${URL_}"\n`);
  });
  it("does not take text in a string or a comment for the entry", () => {
    const text = `# [mcp_servers.warden]\nnotes = """\n[mcp_servers.warden]\nurl = "x"\n"""\nraw = '''\n[mcp_servers.warden]\n'''\n[mcp_servers.warden-work]\nurl = "w"\n`;
    expect(update(text)).toBe(`${text}\n${ENTRY}`);
  });
  it("keeps the CRLF line ends", () => {
    expect(update('model = "a"\r\n')).toBe(`model = "a"\r\n\r\n${ENTRY.replaceAll("\n", "\r\n")}`);
    expect(update('a = 1\r\nb = 2')).toBe(`a = 1\r\nb = 2\r\n\r\n${ENTRY.replaceAll("\n", "\r\n")}`);
    expect(update('[mcp_servers.warden]\r\n  bearer_token_env_var = "T" # c\r\nurl = "x"\r\n'))
      .toBe(`[mcp_servers.warden]\r\n${HEADERS}\r\ntool_timeout_sec = 150\r\n  # c\r\nurl = "${URL_}"\r\n`);
  });
  it("uses the line end of the lines next to the new ones when a file has both", () => {
    expect(update('a = 1\r\n[mcp_servers.warden]\nurl = "x"\n')).toBe(`a = 1\r\n[mcp_servers.warden]\n${HEADERS}\ntool_timeout_sec = 150\nurl = "${URL_}"\n`);
    expect(update("a = 1\r\nb = 2\n")).toBe(`a = 1\r\nb = 2\n\n${ENTRY}`);
  });
  it("knows a key by all its characters (review B1)", () => {
    // Valid keys that hold U+0000, a line end, or text that looks like the encoded path.
    for (const text of [
      '["mcp_servers\\u0000warden"]\nurl = "keep"\n', '["mcp_servers\\u0000warden\\u0000http_headers"]\nAuthorization = "keep"\n',
      '["11:mcp_servers6:warden"]\nurl = "keep"\n', '[mcp_servers."warden\\n"]\nurl = "keep"\n', '["mcp_servers\\n".warden]\nurl = "keep"\n',
    ]) expect(update(text)).toBe(`${text}\n${ENTRY}`);
    expect(update('mcp_servers.warden = { "url\\n" = "keep", "\\u0000url" = "keep", "bearer_token_env_var\\n" = "keep", "" = "keep" }\n'))
      .toBe(`mcp_servers.warden = { url = "${URL_}", ${HEADERS}, tool_timeout_sec = 150, "url\\n" = "keep", "\\u0000url" = "keep", "bearer_token_env_var\\n" = "keep", "" = "keep" }\n`);
    expect(update('[mcp_servers.warden]\n"" = 1\n"command\\n" = "keep"\n"url\\n" = "keep"\nurl = "http://127.0.0.1:7410/old"\nhttp_headers = { "Authorization\\n" = "keep" }\n'))
      .toBe(`[mcp_servers.warden]\ntool_timeout_sec = 150\n"" = 1\n"command\\n" = "keep"\n"url\\n" = "keep"\nurl = "${URL_}"\nhttp_headers = { Authorization = "Bearer ${TOKEN}", "Authorization\\n" = "keep" }\n`);
  });
  it("ignores case only in the name of the header (review m1)", () => {
    const other = '[mcp_servers.Warden]\nurl = "keep"\nhttp_headers = { Authorization = "keep" }\n[MCP_SERVERS.warden]\ncommand = "keep"\n';
    expect(update(other)).toBe(`${other}\n${ENTRY}`);
    const caps = '[mcp_servers.warden]\nURL = "keep"\nCommand = "keep"\nBEARER_TOKEN_ENV_VAR = "keep"\n';
    expect(update(caps)).toBe(caps.replace("]\n", `]\nurl = "${URL_}"\n${HEADERS}\ntool_timeout_sec = 150\n`));
    expect(update('[mcp_servers.warden.http_headers]\nAUTHORIZATION = "old"\n')).toContain(`AUTHORIZATION = "Bearer ${TOKEN}"\n`);
  });
  it("keeps the comment after bearer_token_env_var, and leaves no blank line (review m2)", () => {
    const entry = (line: string) => `[mcp_servers.warden]\n  url = "x"\n${line}  tool_timeout_sec = 9\n`;
    const result = (line: string) => `[mcp_servers.warden]\n${HEADERS}\n  url = "${URL_}"\n${line}  tool_timeout_sec = 9\n`;
    expect(update(entry('  bearer_token_env_var = "T"  # the old way\n'))).toBe(result("  # the old way\n"));
    expect(update(entry('  bearer_token_env_var = "T"  \n'))).toBe(result(""));
    expect(update(entry('  bearer_token_env_var = "# T"\n'))).toBe(result(""));
    expect(update('[mcp_servers.warden]\n\t bearer_token_env_var = "T"\nurl = "x"\ntool_timeout_sec = 9')).toBe(`[mcp_servers.warden]\n${HEADERS}\nurl = "${URL_}"\ntool_timeout_sec = 9\n`);
  });
  it("makes a file private when its text is already correct", () => {
    seed(ENTRY);
    expect(statSync(file).mode & 0o777).toBe(0o644);
    expect(run().code).toBe(0);
    expect(read()).toBe(ENTRY);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
  it.each(VALID)("accepts the valid value %s", (value) => {
    expect(update(`a = ${value}\n`)).toBe(`a = ${value}\n\n${ENTRY}`);
    if (python) parseToml(`a = ${value}\n`);
  });
  it("keeps text that is not ASCII", () => {
    const text = 'name = "Zoë 🔑"\n';
    expect(update(text)).toBe(`${text}\n${ENTRY}`);
  });
  it.skipIf(!python)("gives TOML that another parser reads, with the other settings the same", () => {
    const text = `model = "gpt-5"
when = 1979-05-27T07:32:00-08:00
numbers = [1, -2.5e3, 0xFF, 0o17, 0b1_0, 1_000,]
site."a.b" = { deep = [{ x = 1 }, { x = 2 }] }
[projects."/Users/alex/my \\"app\\""]
trust_level = "trusted"
[[hooks]]
name = "a"
[hooks.when]
x = 1
[[hooks]]
name = "b"
[hooks.when]
x = 2
[mcp_servers.warden.tools.ask]
approval_mode = "approve"
[mcp_servers.other]
command = """a""\\
  b"""
`;
    const before = parseToml(text);
    const after = parseToml(update(text));
    expect(after.mcp_servers.warden).toEqual({ url: URL_, http_headers: { Authorization: `Bearer ${TOKEN}` }, tool_timeout_sec: 150, tools: { ask: { approval_mode: "approve" } } });
    delete after.mcp_servers.warden;
    delete before.mcp_servers.warden;
    expect(after).toEqual(before);
    expect(parseToml(codexToml(URL_, true)).mcp_servers.warden.http_headers).toEqual({ Authorization: "Bearer <token>" });
  });
});

describe("the Codex command, on a file that it cannot update safely", () => {
  it.each([
    "[mcp_servers.warden\nurl = 1\n", "a = \n", 'a = "open\n', "a = 1 b = 2\n", "a = [1, 2\n", "just text\n", 'a = "\\q"\n', "a = { b = 1, }\n",
    "a = 1\na = 2\n", "[a]\n[a]\n", "a.b = 1\n[a]\n", "a = { b = 1 }\n[a.c]\n", "a = { b = 1, b = 2 }\n", "a = 01\n",
    "a = 1\n'a' = 2\n", '"a" = 1\n"\\u0061" = 2\n', "[a]\nb = 1\n[a.b]\n", "a = [{ b = 1 }]\n[[a]]\n", "[a]\n[[a]]\n", "[[a]]\n[a]\n", "[a.b]\nc = 1\n[a]\nb.d = 1\n",
    "[a]\nb.c = 1\n[a.b]\n", "a = {}\na.b = 1\n", "[]\n", "[a.]\n", "[a] b = 1\n", "[ [a]]\n", "[[a] ]\n", "= 1\n", "a.= 1\n", "a\n= 1\n", '"\\uD800" = 1\n', '"""a""" = 1\n', "\ufeffa = 1\n",
    "[mcp_servers.warden]\n[mcp_servers.warden]\n", '[mcp_servers.warden]\nurl = "a"\nurl = "b"\n',
  ])("refuses text that is not TOML: %j", (text) => refuses(text, /not valid TOML/));
  it.each(INVALID)("refuses the invalid value %j (review M2)", (value) => {
    refuses(`a = ${value}\n`.replace(/\r\n$/, "\r"), /not valid TOML/);
  });
  it.skipIf(!python)("refuses each value that another parser refuses, and only 64-bit limits are stricter than TOML 1.0", () => {
    const accepted = INVALID.filter((value) => { try { parseToml(`a = ${value}\n`.replace(/\r\n$/, "\r")); return true; } catch { return false; } });
    // Python before 3.15 also accepts a time without seconds.
    for (const value of accepted) if (!(toml11 && VALID_IN_1_1.includes(value))) expect(value).toMatch(/^(?:-?\d{19}|0[xob]0*1?[08][01]*0{15,})$|^07:32$/);
  });
  it.each([[0x61, 0x3d, 0x22, 0xff, 0x22], [0x23, 0xed, 0xa0, 0x80], [0x23, 0xf4, 0x90, 0x80, 0x80], [0x23, 0xc0, 0x80]])(
    "refuses bytes that are not UTF-8: %#", (...bytes) => refuses(Buffer.from(bytes), /not UTF-8/));
  it("refuses a token that is not UTF-8", () => refuses("a = 1\n", /not UTF-8/, { token: Buffer.from([0x61, 0xff, 0x0a]) }));
  it.each([
    'mcp_servers.warden.url = "x"\n', '[mcp_servers]\nwarden.url = "x"\n', "[mcp_servers]\nwarden = 1\n", "mcp_servers = 1\n", "[[mcp_servers.warden]]\n", "[[mcp_servers]]\n",
    '[mcp_servers.warden]\nhttp_headers = "x"\n', "[mcp_servers.warden]\nhttp_headers = []\n", "[mcp_servers.warden.url]\n", "[mcp_servers.warden]\nbearer_token_env_var.x = 1\n",
    '[mcp_servers.warden]\nhttp_headers.X = "1"\n', '[mcp_servers.warden.http_headers]\nAuthorization = "a"\nauthorization = "b"\n',
  ])("refuses a form that it does not change: %j", (text) => refuses(text, /form/));
  // Codex refuses the whole file when an entry has url and one of these keys.
  it.each(['command = "npx"', 'args = ["a"]', 'env = { A = "b" }', 'bearer_token = "x"', 'http_headers_helper = "x"', 'env_http_headers = { authorization = "X" }'])(
    "refuses an entry with %s", (line) => refuses(`[mcp_servers.warden]\n${line}\n`, line.split(" ")[0]!));
  // A header other than Authorization can be a secret for the server of the old address.
  const OTHER = ['http_headers = { Authorization = "old", X-API-Key = "secret" }', 'env_http_headers = { "X-API-Key" = "PRIVATE_API_KEY" }',
    'env_http_headers.X-API-Key = "PRIVATE_API_KEY"', '[mcp_servers.warden.http_headers]\nX-API-Key = "secret"', '[mcp_servers.warden.env_http_headers]\nX-API-Key = "PRIVATE_API_KEY"'];
  it.each(OTHER)("refuses to send other headers to a new server: %j (review 5)", (headers) => {
    const entry = (url: string) => `[mcp_servers.warden]\n${url}\n${headers}\n`;
    for (const url of ["https://127.0.0.1:7410/mcp", "http://127.0.0.1:7411/mcp", "http://127.0.0.1/mcp", "http://private.example:7410/mcp", "http://127.0.0.1:7410@private.example/mcp",
      "http://user@127.0.0.1:7410/mcp", "http://127.0.0.1:7410\\\\@private.example/mcp", " http://127.0.0.1:7410/mcp", "x", ""]) refuses(entry(`url = "${url}"`), /another server/);
    refuses(entry('url = """http://127.0.0.1:7410/mcp"""'), /another server/);
    refuses(entry("enabled = true"), /another server/);
    for (const url of [`"${URL_}"`, `'${URL_}'`, '"HTTP://127.0.0.1:07410"', '"http://127.0.0.1:7410?a=1"', '"\\u0068ttp://127.0.0.1:7410/old#a"']) {
      expect(update(entry(`url = ${url}`))).toMatch(/X-API-Key"? = "(?:secret|PRIVATE_API_KEY)"/);
    }
  });
  it("compares the default port, and an address without a known origin only as text (review 5)", () => {
    const entry = (url: string) => `[mcp_servers.warden]\nurl = "${url}"\nenv_http_headers = { X = "Y" }\n`;
    for (const [before, url, code] of [["https://a.example/x", "https://A.example:443/mcp", 0], ["http://a.example:80", "http://a.example/mcp", 0], ["http://[::1]:7410/x", "http://[::1]:7410/mcp", 0],
      ["https://a.example/mcp", "http://a.example/mcp", 1], ["https://a.example:80/mcp", "https://a.example/mcp", 1], ["http://u@a.example/mcp", "http://u@a.example/mcp", 0], ["http://u@a.example/x", "http://u@a.example/mcp", 1]] as const) {
      seed(entry(before));
      expect(run({ url }).code, `${before} to ${url}`).toBe(code);
      if (code) expect(read()).toBe(entry(before));
    }
  });
  it("changes the server when Authorization is the only header (review 5)", () => {
    expect(update('[mcp_servers.warden]\nurl = "https://private.example/mcp"\nhttp_headers = { authorization = "old" }\nenv_http_headers = {}\n')).toContain(`url = "${URL_}"\n${HEADERS}\n`);
  });
  it("replaces a hard link, and does not put the token in the other file (review 5 M1)", () => {
    seed("a = 1\n");
    linkSync(file, join(home, "repository.toml"));
    expect(run().code).toBe(0);
    expect(read()).toBe(`a = 1\n\n${ENTRY}`);
    expect(readFileSync(join(home, "repository.toml"), "utf8")).toBe("a = 1\n");
  });
  it("refuses a symlink, and does not change its target", () => {
    const target = join(home, "dotfiles.toml");
    writeFileSync(target, "a = 1\n");
    mkdirSync(join(home, ".codex"));
    symlinkSync(target, file);
    expect(run()).toMatchObject({ code: 1, out: expect.stringContaining("symlink") });
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("a = 1\n");
  });
  it.each([true, false])("refuses a symlink at ~/.codex, and writes nothing in its target. The file is there: %s (review M4)", (there) => {
    const target = join(home, "dotfiles");
    mkdirSync(target);
    if (there) writeFileSync(join(target, "config.toml"), "a = 1\n");
    symlinkSync(target, join(home, ".codex"));
    expect(run()).toMatchObject({ code: 1, out: expect.stringContaining("~/.codex is a symlink") });
    expect(lstatSync(join(home, ".codex")).isSymbolicLink()).toBe(true);
    expect(readdirSync(target)).toEqual(there ? ["config.toml"] : []);
    if (there) expect(readFileSync(join(target, "config.toml"), "utf8")).toBe("a = 1\n");
  });
  it("refuses a dangling symlink at ~/.codex, and a file in its place (review M4)", () => {
    symlinkSync(join(home, "nowhere"), join(home, ".codex"));
    expect(run()).toMatchObject({ code: 1, out: expect.stringContaining("~/.codex is a symlink") });
    expect(existsSync(join(home, "nowhere"))).toBe(false);
    rmSync(join(home, ".codex"));
    writeFileSync(join(home, ".codex"), "text");
    expect(run()).toMatchObject({ code: 1, out: expect.stringContaining("~/.codex is not a folder") });
    expect(readFileSync(join(home, ".codex"), "utf8")).toBe("text");
  });
  // The token comes from <STDIN>, so only the read of the file fails.
  const readline = (result: string) => `BEGIN { *CORE::GLOBAL::readline = sub { my $h = shift; return CORE::readline($h) if fileno $h == 0; ${result} } }`;
  it.each([["no bytes", "undef"], ["a part of the bytes", 'read $h, my $part, 3; $part']])("refuses when a read gives %s (review M3)", (_, result) => {
    refuses("a = 1\nb = 2\n", /cannot be read|changed during/, { perl: readline(result) });
  });
  it("refuses when the file handle has an error, or its close fails (review M3)", () => {
    refuses("a = 1\n", /cannot be read/, { perl: "use IO::Handle; no warnings; *IO::Handle::error = sub { 1 };" });
    refuses("a = 1\n", /cannot be read/, { perl: "BEGIN { *CORE::GLOBAL::close = sub { 0 } }" });
  });
  it("refuses a file or a folder without read permission", () => {
    seed("a = 1\n");
    chmodSync(file, 0);
    try { expect(run()).toMatchObject({ code: 1, out: expect.stringContaining("cannot be read") }); } finally { chmodSync(file, 0o644); }
    chmodSync(join(home, ".codex"), 0);
    try { expect(run()).toMatchObject({ code: 1, out: expect.stringContaining("cannot be read") }); } finally { chmodSync(join(home, ".codex"), 0o700); }
    expect(read()).toBe("a = 1\n");
    expect(files()).toEqual(["config.toml"]);
  });
  // The script sets the mode of its new file after it read the old one, and before the rename.
  const beforeRename = (code: string) => `BEGIN { *CORE::GLOBAL::chmod = sub { ${code}; CORE::chmod(shift, @_) } }`;
  it.each([
    ["another text", 'open my $o, ">", $file; print $o "c = 33\\n"; close $o', "c = 33\n"],
    ["the same size and time", 'my @s = stat $file; open my $o, "+<", $file; print $o "z"; close $o; utime $s[8], $s[9], $file', "z = 1\n"],
    ["a new file with the same text", 'open my $o, ">", "$file.x"; print $o "a = 1\\n"; close $o; rename "$file.x", $file', "a = 1\n"],
    ["no file", "unlink $file", undefined],
  ])("refuses when the file changes during the update: %s (review M3)", (_, code, left) => {
    seed("a = 1\n");
    expect(run({ perl: beforeRename(code) })).toMatchObject({ code: 1, out: expect.stringContaining("changed during the update") });
    expect(files()).toEqual(left === undefined ? [] : ["config.toml"]);
    if (left !== undefined) expect(read()).toBe(left);
  });
  it("refuses a change made after its new file has all the text, and leaves the new file nowhere (review 2 M1)", () => {
    // The hook proves the order: it copies the new file before it changes the old one.
    for (const change of ['open my $o, "+<", $file; print $o "z"; close $o', 'open my $o, ">", "$file.x"; print $o "z = 1\\n"; close $o; rename "$file.x", $file']) {
      seed("a = 1\n");
      const copy = 'open my $i, "<", $_[1]; my $t = join "", <$i>; open my $c, ">", "$ENV{HOME}/copy"; print $c $t; close $c';
      expect(run({ perl: beforeRename(`${copy}; ${change}`) })).toMatchObject({ code: 1, out: expect.stringContaining("changed during the update") });
      expect(readFileSync(join(home, "copy"), "utf8")).toBe(`a = 1\n\n${ENTRY}`);
      expect(read()).toBe("z = 1\n");
      expect(files()).toEqual(["config.toml"]);
    }
  });
  it.each([1, 2])("refuses when another program replaces the file during read %i (review 2 M1)", (nth) => {
    seed("a = 1\n");
    const perl = `my $n = 0; BEGIN { *CORE::GLOBAL::readline = sub { my $h = shift; return CORE::readline($h) if fileno $h == 0; my $t = CORE::readline($h);
      if (++$n == ${nth}) { open my $o, ">", "$file.x"; print $o "z = 1\\n"; close $o; rename "$file.x", $file } $t } }`;
    expect(run({ perl })).toMatchObject({ code: 1, out: expect.stringContaining("changed during the update") });
    expect(read()).toBe("z = 1\n");
    expect(files()).toEqual(["config.toml"]);
  });
  /** Starts the command and does not wait for its end. */
  const start = (token: string, name = "", perl = "") => {
    if (perl) writeFileSync(join(home, `${name}.pm`), `package ${name};\nmy $home = $ENV{HOME};\nsub mark { open my $o, ">", "$home/$_[0]"; close $o }\n${perl}\n1;\n`);
    const child = spawn("/bin/bash", ["-c", codexCommand(URL_)], { cwd: home, env: env(perl ? { PERL5LIB: home, PERL5OPT: `-M${name}` } : {}) });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    child.stdin.end(`${token}\n`);
    const state = { ended: false, done: new Promise<{ code: number | null; out: string }>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => { state.ended = true; resolve({ code, out }); });
    }) };
    return state;
  };
  const appears = (name: string) => vi.waitFor(() => expect(existsSync(join(home, name))).toBe(true), { timeout: 20_000, interval: 20 });
  it("makes a second run wait for the first, and keeps the result of both (review 2 M1)", { timeout: 60_000 }, async () => {
    seed('a = 1\n[mcp_servers.warden]\nurl = "x"\nbearer_token_env_var = "T"\n');
    const first = start("wdn_first", "First", 'BEGIN { *CORE::GLOBAL::chmod = sub { mark("ready"); for (1 .. 3000) { last if -e "$home/go"; select undef, undef, undef, 0.01 } CORE::chmod(shift, @_) } }');
    await appears("ready");
    const second = start("wdn_second", "Second", 'BEGIN { *CORE::GLOBAL::flock = sub { mark("waits"); my $r = CORE::flock($_[0], $_[1]); mark("locked"); $r } }');
    await appears("waits");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(existsSync(join(home, "locked"))).toBe(false);
    expect([first.ended, second.ended]).toEqual([false, false]);
    expect(read()).toContain('url = "x"');
    writeFileSync(join(home, "go"), "");
    expect(await first.done).toMatchObject({ code: 0 });
    expect(await second.done).toMatchObject({ code: 0 });
    expect(read()).toBe(`a = 1\n[mcp_servers.warden]\nhttp_headers = { Authorization = "Bearer wdn_second" }\ntool_timeout_sec = 150\nurl = "${URL_}"\n`);
    expect(files()).toEqual(["config.toml"]);
  });
  it.each([true, false])("lets many runs start at the same time. The file is there: %s (review 2 M1)", { timeout: 60_000 }, async (there) => {
    if (there) seed("a = 1\n");
    const tokens = [1, 2, 3, 4, 5, 6].map((n) => `wdn_run-${n}`);
    for (const result of await Promise.all(tokens.map((token) => start(token).done))) expect(result).toMatchObject({ code: 0 });
    expect(tokens.map((token) => (there ? "a = 1\n\n" : "") + ENTRY.replace(TOKEN, token))).toContain(read());
    expect(files()).toEqual(["config.toml"]);
  });
  it("makes a private, empty lock file, and refuses a lock file that is a symlink or a folder (review 2 M1)", () => {
    const lock = join(home, ".codex", LOCK);
    expect(run().code).toBe(0);
    expect(statSync(lock)).toMatchObject({ size: 0 });
    expect(statSync(lock).mode & 0o777).toBe(0o600);
    for (const target of ["there", "nowhere"]) {
      rmSync(lock);
      if (target === "there") writeFileSync(join(home, target), "keep");
      symlinkSync(join(home, target), lock);
      refuses("a = 1\n", /warden-lock is not a regular file/, {});
    }
    expect(readFileSync(join(home, "there"), "utf8")).toBe("keep");
    expect(existsSync(join(home, "nowhere"))).toBe(false);
    rmSync(lock);
    mkdirSync(lock);
    refuses("a = 1\n", /warden-lock is not a regular file/);
  });
  it("refuses when it cannot take the lock (review 2 M1)", () => {
    refuses("a = 1\n", /cannot be locked/, { perl: "BEGIN { *CORE::GLOBAL::flock = sub { 0 } }" });
  });
  it("refuses when another program creates the file during the update (review M3)", () => {
    expect(run({ perl: beforeRename('open my $o, ">", $file; print $o "c = 3\\n"; close $o') })).toMatchObject({ code: 1, out: expect.stringContaining("changed during the update") });
    expect(read()).toBe("c = 3\n");
    expect(files()).toEqual(["config.toml"]);
  });
  it.each(["0", "1"])("refuses when it cannot make the file private. The result of chmod is %s", (result) => {
    refuses("a = 1\n", /cannot be made private/, { perl: `BEGIN { *CORE::GLOBAL::chmod = sub { CORE::chmod(0644, $_[1]); ${result} } }` });
  });
  it("does not delete a temporary file of another process", () => {
    seed("a = 1\n");
    expect(run({ perl: 'open my $o, ">", "$file.$$"; print $o "mine"; close $o;' })).toMatchObject({ code: 1, out: expect.stringContaining("cannot write") });
    const [, other] = files();
    expect(readFileSync(join(home, ".codex", other!), "utf8")).toBe("mine");
    expect(read()).toBe("a = 1\n");
  });
  it("refuses a folder in place of the file", () => {
    mkdirSync(file, { recursive: true });
    expect(run()).toMatchObject({ code: 1, out: expect.stringContaining("not a regular file") });
  });
  it("leaves the file as it is when the folder is read-only", () => {
    seed("a = 1\n");
    chmodSync(join(home, ".codex"), 0o500);
    try { expect(run()).toMatchObject({ code: 1, out: expect.stringContaining("Nothing changed") }); } finally { chmodSync(join(home, ".codex"), 0o700); }
    expect(read()).toBe("a = 1\n");
  });
});

describe("the manual steps", () => {
  const check = /^Run `([^`]+)`/.exec(CODEX_STEPS[0]!)![1]!;
  const says = (shell: string) => spawnSync(shell, ["-c", check], { encoding: "utf8", cwd: home, env: env() }).stdout.trim();
  it("test each path for a link, and do not use ls (review 4 M1)", () => {
    for (const path of ["~/.codex", "~/.codex/config.toml"]) expect(check).toContain(`[ -L ${path} ]`);
    expect(CODEX_STEPS.join("\n")).not.toMatch(/\bls\b/);
  });
  it.each(SHELLS)("print OK only for a safe path: %s (review 4 M1)", (shell) => {
    const dir = join(home, ".codex");
    const target = join(home, "dotfiles");
    expect(says(shell)).toBe("OK"); // no folder
    mkdirSync(dir);
    expect(says(shell)).toBe("OK"); // no file
    writeFileSync(file, "");
    expect(says(shell)).toBe("OK");
    chmodSync(dir, 0o600);
    try { expect(says(shell)).toBe("STOP"); } finally { chmodSync(dir, 0o700); }
    const link = (to: string, at: string) => {
      rmSync(at, { recursive: true, force: true });
      symlinkSync(to, at);
      expect(says(shell)).toBe("STOP");
    };
    writeFileSync(target, "");
    link(target, file);
    link(join(home, "nowhere"), file);
    rmSync(target);
    mkdirSync(target);
    link(target, dir);
    link(join(home, "nowhere"), dir);
  });
  it.each(SHELLS)("print STOP for a hard link, and for a file that is not a regular file: %s (review 5 M1)", (shell) => {
    seed("");
    expect(says(shell)).toBe("OK");
    const other = join(home, "repository.toml");
    linkSync(file, other);
    expect(says(shell)).toBe("STOP");
    rmSync(other);
    expect(says(shell)).toBe("OK");
    rmSync(file);
    mkdirSync(file);
    expect(says(shell)).toBe("STOP");
  });
  it.each(SHELLS)("print STOP when find gives no answer, and work in a home with a space: %s (review 5 M1)", (shell) => {
    seed("");
    const result = (command: string, HOME = home) => spawnSync(shell, ["-c", command], { encoding: "utf8", env: env({ HOME }) }).stdout.trim();
    expect(result(check.replace("/usr/bin/find", "/nowhere/find"))).toBe("STOP");
    const space = join(home, "a home");
    mkdirSync(join(space, ".codex"), { recursive: true });
    writeFileSync(join(space, ".codex", "config.toml"), "");
    expect(result(check, space)).toBe("OK");
    linkSync(join(space, ".codex", "config.toml"), join(space, "other"));
    expect(result(check, space)).toBe("STOP");
  });
  it("stop for two Authorization headers, and for other headers with a new server (review 5 m1)", () => {
    const stop = CODEX_STEPS.find((step) => step.startsWith("Do not edit by hand if"))!;
    expect(stop).toContain("more than once in `http_headers`");
    expect(stop).toContain("another server (scheme, host or port) and the entry has other headers");
  });
  it("name each key that the command refuses, before the edit (review 4 m1)", () => {
    const keys = /my @other = qw\(([^)]+)\)/.exec(codexCommand(URL_))![1]!.split(" ");
    const stop = CODEX_STEPS.findIndex((step) => step.startsWith("Do not edit by hand if"));
    for (const key of [...keys, "Authorization", "env_http_headers"]) expect(CODEX_STEPS[stop]).toContain(`\`${key}\``);
    expect(CODEX_STEPS[stop]).toContain("in any letter case");
    expect(stop).toBeGreaterThan(-1);
    expect(stop).toBeLessThan(CODEX_STEPS.findIndex((step) => step.includes("set these two")));
  });
});

describe("the Codex setup in the docs", () => {
  it("is the setup that Warden generates", () => {
    const install = readFileSync("docs/install.md", "utf8");
    expect(install).toContain("```toml\n" + codexToml(URL_) + "\n```");
    expect(install).toContain("```sh\n" + codexCommand(URL_) + "\n```");
    const reference = readFileSync("docs/reference.md", "utf8");
    expect(reference).toContain("```toml\n" + codexToml("http://<tailscale-ip>:7410/mcp", true).replace("<token>", "<codex-agent-token>") + "\n```");
    for (const doc of [install, reference]) expect(doc).toContain(CODEX_STEPS.map((step, i) => `${i + 1}. ${step}\n`).join(""));
    for (const doc of [install, reference]) expect(doc).not.toMatch(/codex mcp add|bearer-token-env-var/);
  });
});
