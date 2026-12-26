/** The parts of warden update that only read text: the secret filter and the check of a command. They need no git repository and no service. */
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { belongsToWarden, commandFile, inWarden, judge, keepsFolder, type ServiceCommand, setsDataFolder, usesFolder } from "../src/cli/update-command.js";
import { safe } from "../src/cli/update-redact.js";
import { lastLines } from "../src/cli/update.js";

describe("the secret filter", () => {
  // A program can print its arguments without quotes. Then nothing shows where the cookie ends.
  const COOKIES = ["lang=en; sid=SAMPLE", "a=1;b=2;sid=SAMPLE", "a=1 ; sid=SAMPLE ; c=2", "a=two words SAMPLE", "flag; sid=SAMPLE", "a=1; u=https://example.org/y; sid=SAMPLE", "a=1; b=\"q\"; sid=SAMPLE", "a=1; b=x -y; sid=SAMPLE"];
  const COOKIE_OPTIONS = ["curl -b ", "curl --cookie ", "curl --cookie=", "curl -b", "curl -fsSb ", "curl -fsSLb", "tool -b ", "tool --cookie ", "curl -H Cookie: ", "wget --header Cookie: ", "wget --header=Cookie: "];
  it.each(COOKIE_OPTIONS.flatMap((option) => COOKIES.map((cookie) => [option, cookie] as const)))("hides the whole cookie in %s%s", (option, cookie) => {
    for (const command of [`${option}${cookie} https://example.com`, `${option}${cookie}`, `curl https://example.com ${option}${cookie}`, `${option}a=1 https://example.com ${option}${cookie} https://example.com/2`, `${option}'${cookie}' https://example.com`,
      `${option}"${cookie.replaceAll("\"", "\\\"")}" https://example.com`, JSON.stringify({ command: `${option}${cookie} https://example.com` }), JSON.stringify([...option.trim().split(" "), cookie, "https://example.com"]), JSON.stringify([...option.trim().split(" "), cookie], null, 2)]) {
      const value = `Command failed: ${command}`;
      for (const shown of [safe(`before\n${value}\nafter`), lastLines({ status: 1, stdout: "", stderr: `before\n${value}\n` }).join("\n")]) {
        expect(shown.startsWith("before\nCommand failed: "), value).toBe(true);
        expect(shown, value).not.toContain("SAMPLE");
      }
    }
  });
  it("keeps the address after a hidden value, but not when it can be a part of the value", () => {
    for (const [text, shown] of [
      ["Command failed: curl -b lang=en; sid=SAMPLE https://example.com", "Command failed: curl -b [redacted] https://example.com"],
      ["Command failed: curl --cookie lang=en; sid=SAMPLE https://example.com -v", "Command failed: curl --cookie [redacted] https://example.com -v"],
      ["curl -b a=1 https://example.com -b b=2; sid=SAMPLE https://example.com/2 -o out", "curl -b [redacted] https://example.com/2 -o out"],
      ["curl https://example.com -b lang=en; sid=SAMPLE", "curl https://example.com -b [redacted]"],
      ["curl -b a=1; u=https://example.org/ b; sid=SAMPLE", "curl -b [redacted]"], ["curl -u owner:two words SAMPLE https://example.com", "curl -u [redacted] https://example.com"],
      ["tool --password two words SAMPLE", "tool --password [redacted]"], ["cookie lang=en; sid=SAMPLE", "cookie [redacted]"], ["wget --header 'Cookie: a=1; sid=SAMPLE' https://example.com", "wget --header 'Cookie: [redacted]"],
    ] as const) {
      expect(safe(text)).toBe(shown);
      expect(lastLines({ status: 1, stdout: "", stderr: text })).toEqual([shown]);
    }
  });
  it.each(["a", "a.", "//", "://", "token", "-u", "-u=", "-u ,", "-b,", "-b\\", "-H+", "+a", "a:", "://a:b", ",a:b", "\\", "\"", "'", "\\\"", "-", " ", "\n", "?a", "--password ", "password \"", "x.session.", "-----BEGIN ", "cookie "])("reads 200000 characters of %j in a short time", part => {
    const long = part.repeat(200_000 / part.length);
    const start = performance.now();
    // The long line is not in the last lines, but the filter reads it.
    const lines = lastLines({ status: 1, stdout: "", stderr: `${long}\n${"more\n".repeat(20)}token=SAMPLE` });
    expect(performance.now() - start).toBeLessThan(5000);
    expect(lines.at(-1)).not.toContain("SAMPLE");
  });
  it("hides a value beside or after a very long word", () => {
    const long = "a".repeat(3000);
    for (const value of [`${long} password="x\nSAMPLE\nSAMPLE"`, `${long} --password\nSAMPLE`, `{"password": "${long}\nSAMPLE two"}`, `${long}_token=SAMPLE`, `token${long}=SAMPLE`, `x-${long}: SAMPLE`, `curl -b${long}=SAMPLE; b=SAMPLE`,
      `curl -H ${long}: SAMPLE`, `https://${long}:SAMPLE@example.com`, `${long}:SAMPLE@example.com`, `wdn_${"SAMPLE-".repeat(500)}`]) {
      expect(safe(`before\n${value}\nafter`), value.replaceAll(long, "LONG")).not.toContain("SAMPLE");
    }
  });
  it.each(["a@b:SAMPLE@h", "proxy a@b.example:SAMPLE@h:8080 failed", "a@b:SA@SAMPLE@h", "owner:SA@SAMPLE@h", "proxy=a@b:SAMPLE@h", "http://a@b:SAMPLE@h", "http://a:1/2@o:SAMPLE@h", "http://a:1/2/3@o:SAMPLE@h/x", "http://a:1/x@y@o:SAMPLE@h"])("hides the unusual login %s", login => {
    expect(safe(`before ${login} after`)).not.toContain("SAMPLE");
  });
  it("hides a value that a backslash continues on the next line", () => {
    for (const count of [1, 3, 65, 501]) for (const option of ["--password ", "--password=", "token: ", "curl -u a:", "curl -b "]) for (const end of ["\n", "\r\n"]) {
      const shown = safe(`before\n${option}${"\\".repeat(count)}${end}SAMPLE\nafter`);
      expect(shown, `${option}${count}`).not.toContain("SAMPLE");
      expect(shown.endsWith("\nafter")).toBe(true);
    }
    for (const cookie of ["lang=en; \\\n sid=SAMPLE", "lang=en;\\\r\nsid=SAMPLE", "flag; \\\n sid=SAMPLE", "a=1; \\\n b=2; \\\n sid=SAMPLE", "'a=1'; \\\n sid=SAMPLE"]) for (const option of ["curl -b ", "tool --cookie ", "tool -b ", "Cookie: ", "curl -H Cookie: "]) {
      expect(safe(`${option}${cookie}\nafter`), option + cookie).not.toContain("SAMPLE");
    }
  });
  it("hides the next lines of a folded header", () => {
    for (const header of ["Authorization: Bearer\n SAMPLE", "Authorization: Bearer\nSAMPLE", "Authorization: Bearer\r\n\tSAMPLE", "Cookie: lang=en;\n sid=SAMPLE", "Cookie: lang=en;\n b=2;\n sid=SAMPLE", "Set-Cookie: a=1\n ; sid=SAMPLE", "> Proxy-Authorization: Basic\n SAMPLE", "curl -H Authorization: Bearer\n SAMPLE", "curl -H Cookie: a=1;\n sid=SAMPLE", "Authorization: Digest username=\"a\",\n response=\"SAMPLE\""]) {
      const shown = safe(`before\n${header}\nafter`);
      expect(shown, header).not.toContain("SAMPLE");
      expect(shown.startsWith("before\n") && shown.endsWith("\nafter"), header).toBe(true);
      expect(lastLines({ status: 1, stdout: "", stderr: header }).join("\n"), header).not.toContain("SAMPLE");
    }
  });
  it("hides the next lines of a folded header behind the prefix of a log", () => {
    for (const header of ["npm error Cookie: lang=en;\nnpm error  sid=SAMPLE", "npm error Cookie: a=1;\nnpm error  b=2;\nnpm error \tsid=SAMPLE", "npm error > Set-Cookie: a=1;\nnpm error  sid=SAMPLE", "12:00:01 [i] Cookie: a=1;\n12:00:02 [i]  sid=SAMPLE"]) expect(safe(header), header).not.toContain("SAMPLE");
    for (const line of ["npm error code E401", "npm error   status: 401", "npm error     at run (/a/b.js:1:2)"]) expect(safe(`npm error Cookie: a=1;\n${line}`), line).toBe(`npm error Cookie: [redacted]\n${line}`);
  });
  it("hides the next lines of a folded header when each line repeats a prefix with a sign", () => {
    for (const prefix of ["npm error > ", "npm error < ", "> ", "< ", "* ", "npm error * > ", "12:00:01 [i] > ", "npm error > > ", "npm error >"]) for (const space of [" ", "  ", "\t"]) {
      for (const header of ["Cookie: a=b;", "Set-Cookie: a=b;", "Authorization: Bearer", "Proxy-Authorization: Digest a=1,"]) {
        const lines = `${prefix}${header}\n${prefix}${space}sid=SAMPLE\n${prefix}${space}two=SAMPLE`;
        expect(safe(lines), lines).not.toContain("SAMPLE");
        expect(lastLines({ status: 1, stdout: "", stderr: lines }).join("\n"), lines).not.toContain("SAMPLE");
      }
    }
    // A tab can stand for the space of the prefix, and the next line can leave out the sign.
    for (const lines of ["npm error > Cookie: a=b;\nnpm error >\tsid=SAMPLE", "npm error > Cookie: a=b;\nnpm error  sid=SAMPLE"]) expect(safe(lines), lines).not.toContain("SAMPLE");
    for (const line of ["npm error > GET /x HTTP/1.1", "npm error > Host: example.com", "npm error >   status: 401", "npm error code E401"]) expect(safe(`npm error > Cookie: a=1;\n${line}`), line).toBe(`npm error > Cookie: [redacted]\n${line}`);
  });
  it("keeps the lines after a header that are no part of it", () => {
    expect(safe("{\n  Authorization: 'Bearer SAMPLE',\n  Accept: 'text/plain',\n  retries: 2\n}")).toContain("\n  Accept: 'text/plain',\n  retries: 2\n}");
    expect(safe("Error: bad cookie: SAMPLE\n    at run (/a/b.js:1:2)")).toContain("\n    at run (/a/b.js:1:2)");
  });
  it.each(["npm warn @scope/pkg@1.0.0 needs x@2.0.0", "git@github.com:salvorhq/warden.git", "git@github.com:o/r@v1", "http://127.0.0.1:4873/@scope/name@1.0.0", "lodash@npm:lodash-es@4.0.0", "npm:name@1.0.0", "src/a.ts:12:3 error at foo@1.0.0", "a@b.com: failed"])("keeps %s", line => {
    expect(safe(line)).toBe(line);
  });
  it("reads many logins and continued lines in a short time", () => {
    for (const part of ["a@b:", ":@", "a:1/", "://a:1/", "://a:1/@", "http://a:1/2@o:", "\\\n", "-b a=1; \\\n", "--password \\\n", "a@b:c@ ", "cookie:", "cookie: a\n b\n", "npm error cookie: a\nnpm error  b\n", "npm error > cookie: a\nnpm error >  b\n", "> cookie: a;\n>  b\n", "> ", "a-cookie:", "authorization: bearer\n"]) {
      const long = part.repeat(200_000 / part.length);
      const start = performance.now();
      safe(long);
      expect(performance.now() - start, part).toBeLessThan(5000);
    }
  });
});
// The update reads no shell language. A simple command is a clear list of arguments that starts an entry point of Warden. The update looks at the
// package of that file, because any program can have a name such as cli.js. Every other program is "unclear", also a script of Node.js.
describe("the command of a service", () => {
  let temp: string;
  let checkout: string;
  let installed: string;
  let native: string;
  const command = (args: readonly string[], over: Partial<ServiceCommand> = {}): ServiceCommand => ({ args, folder: "/", ends: "exact", ...over });
  const uses = (args: readonly string[], over: Partial<ServiceCommand> = {}, dir = checkout) => usesFolder({ args, folders: [], commands: [command(args, over)] }, dir);
  const file = (path: string, text: string | Buffer = "", mode = 0o644) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); chmodSync(path, mode); return path; };
  const wardenIn = (dir: string) => { file(join(dir, "package.json"), JSON.stringify({ name: "@salvorhq/warden" })); for (const name of ["dist/funnel-proxy.js", "scripts/ensure-funnel.mjs"]) file(join(dir, name)); file(join(dir, "dist/cli.js"), "#!/usr/bin/env node\n", 0o755); return dir; };
  /** The first bytes of a compiled program for Linux. It never runs. */
  const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
  beforeAll(() => {
    temp = realpathSync(mkdtempSync(join(tmpdir(), "update-command-")));
    checkout = wardenIn(join(temp, "home/My Warden"));
    installed = wardenIn(join(temp, "prefix/lib/node_modules/@salvorhq/warden"));
    native = file(join(temp, "bin/daemon"), ELF, 0o755);
    mkdirSync(join(temp, "prefix/bin"));
    symlinkSync("../lib/node_modules/@salvorhq/warden/dist/cli.js", join(temp, "prefix/bin/warden"));
  });
  afterAll(() => rmSync(temp, { recursive: true, force: true }));

  it("passes a verified Warden outside the checkout", () => {
    for (const args of [["/opt/homebrew/opt/node@24/bin/node", join(installed, "dist/cli.js"), "service", "serve"], ["/usr/bin/node", "--no-warnings", "--enable-source-maps", join(installed, "dist/cli.js")], ["node", join(installed, "dist/cli.js"), "web", "serve"],
      ["/usr/bin/node", join(installed, "dist/funnel-proxy.js")], ["/usr/bin/node", join(installed, "scripts/ensure-funnel.mjs")], [join(temp, "prefix/bin/warden"), "service", "serve"], [join(installed, "dist/cli.js"), "service", "serve"]]) {
      // The words of a line without quotes: each way to join them leads to the same file or to nothing.
      for (const ends of ["exact", "joined"] as const) expect(uses(args, { ends }), args.join("|")).toBeUndefined();
    }
    // The program of the global install can start in the checkout.
    expect(uses(["/usr/bin/node", join(installed, "dist/cli.js"), "service", "serve"], { folder: checkout })).toBeUndefined();
    expect(uses(["/usr/bin/node", "dist/cli.js", "service", "serve"], { folder: installed })).toBeUndefined();
  });
  // Older versions accepted a script of Node.js without a look at what it starts.
  it("does not judge a script of Node.js that is no entry point of Warden, also when it has the same name", () => {
    const start = `import { spawn } from "node:child_process";\nspawn(process.execPath, ["${checkout}/dist/cli.js", "service", "serve"]);\n`;
    const other = join(temp, "opt/other");
    file(join(other, "package.json"), JSON.stringify({ name: "example" }));
    file(join(installed, "scripts/setup.mjs"));
    for (const path of [file(join(temp, "opt/boot.mjs"), start), file(join(temp, "opt/cli.js"), start), file(join(temp, "opt/dist/cli.js"), start), file(join(other, "dist/cli.js"), start), file(join(temp, "opt/funnel-proxy.js"), start), join(installed, "scripts/setup.mjs"), "/opt/missing/dist/cli.js", join(installed, "dist/missing.js")]) {
      for (const ends of ["exact", "joined"] as const) expect(uses(["/usr/bin/node", path, "service", "serve"], { ends }), path).toBe("unclear");
      expect(keepsFolder(command(["/usr/bin/node", path, "service", "serve"], { folder: "/srv" })), path).toBe(false);
      expect(uses([path, "service", "serve"]), path).toBe("unclear");
    }
    // Two files are possible, and only one of them is Warden.
    file(join(temp, "opt/a"), start);
    symlinkSync(join(installed, "dist/cli.js"), join(temp, "opt/a b"));
    expect(uses(["/usr/bin/node", join(temp, "opt/a"), "b", "serve"], { ends: "joined" })).toBe("unclear");
    expect(uses(["/usr/bin/node", join(temp, "opt/a b"), "serve"])).toBeUndefined();
  });
  it("finds a simple command in the checkout", () => {
    const link = join(temp, "link");
    symlinkSync(checkout, link);
    symlinkSync(installed, join(checkout, "out"));
    for (const [args, folder] of [[["/usr/bin/node", `${checkout}/dist/cli.js`, "service", "serve"], "/"], [["/usr/bin/node", "dist/cli.js"], checkout], [["/usr/bin/node", "My Warden/dist/cli.js"], dirname(checkout)], [["/usr/bin/node", "./x/../My Warden/dist/cli.js"], dirname(checkout)],
      [["/usr/bin/node", `${link}/dist/cli.js`], "/"], [["/usr/bin/node", "dist/cli.js"], link], [[`${checkout}/dist/cli.js`, "serve"], "/"], [["/usr/bin/node", `${checkout}/server.js`], "/"], [["/usr/bin/node", "--no-warnings", `${checkout}/dist/cli.js`], undefined],
      // The way to the script goes through a link in the checkout.
      [["/usr/bin/node", `${checkout}/out/dist/cli.js`], "/"]] as [string[], string | undefined][]) {
      expect(uses(args, { folder }), `${args.join("|")} ${folder}`).toBe("runs");
    }
    for (const line of [`/usr/bin/node ${checkout}/dist/cli.js service serve`, `/usr/bin/node ${link}/dist/cli.js`]) expect(uses(line.split(" "), { ends: "joined" }), line).toBe("runs");
    expect(uses(["/usr/bin/node", "My", "Warden/dist/cli.js", "serve"], { ends: "joined", folder: dirname(checkout) })).toBe("runs");
  });
  const SHELLS = ["sh", "bash", "zsh", "dash", "ksh", "fish", "busybox"].map((name) => [`/bin/${name}`, "-c", "node /opt/other/dist/cli.js"]);
  const WRAPPERS = [["env"], ["env", "-C", "/srv"], ["env", "--chdir=/srv"], ["nice", "-n", "5"], ["ionice", "-c3"], ["nohup"], ["setsid"], ["timeout", "10"], ["stdbuf", "-oL"], ["chroot", "/srv"], ["sudo", "-D", "/srv"], ["doas"], ["tini", "--"], ["watch"], ["xargs"], ["flock", "/tmp/x"], ["script", "-c"], ["caffeinate", "-i"], ["su", "me", "-c"], ["systemd-run"]]
    .map(([name, ...options]) => [`/usr/bin/${name}`, ...options, "/usr/bin/node", "/opt/other/dist/cli.js"]);
  const EXPANSIONS = ["$X", "${X}", "$$X", "$X/dist/cli.js", "$(cat p)", "`cat p`", "~/dist/cli.js"].flatMap((name) => [["/usr/bin/node", name], ["/usr/bin/node", "/opt/other/dist/cli.js", name], [name, "serve"]]);
  const OPERATORS = [";", "&&", "|", "< x", "> x", "(x)", "a;b", "x\ny"].map((sign) => ["/usr/bin/node", "/opt/other/dist/cli.js", sign]);
  const OPTIONS = ["--require=/opt/My.dir", "--require", "-r", "--import=/a.js", "--env-file=.env", "-e", "--eval=x", "-", "--", "--run", "--title=a", "--cwd"].map((option) => ["/usr/bin/node", option, "/opt/other/dist/cli.js"]);
  const RUNNERS = [["/usr/bin/npm", "start"], ["/usr/bin/npm", "--prefix", "/srv", "start"], ["/usr/bin/npx", "warden"], ["/usr/bin/make"], ["/usr/bin/python3", "/opt/a.py"], ["/usr/bin/python3.12", "/opt/a.py"], ["/usr/bin/node", "/usr/lib/node_modules/npm/bin/npm-cli.js", "start"], ["/usr/bin/node", "/x/node_modules/.bin/tsx", "a"], ["/usr/bin/node", "/x/node_modules/tsx/dist/cli.js", "a"],
    ["/usr/bin/node", "/opt/watch.js", "dist/cli.js"], ["/usr/bin/node", "/opt/watch.js", "--exec=node x"], ["/usr/bin/node", "/opt/watch.js", "warden"], ["/usr/bin/node", "/opt/dir"], ["/usr/bin/node"], ["warden", "service", "serve"], ["bin/warden", "serve"], ["./node", "/opt/a.js"], ["/nonexistent/program"], ["-/bin/sh"], ["@/usr/bin/node", "node", "/opt/a.js"], []];
  it.each([...SHELLS, ...WRAPPERS, ...EXPANSIONS, ...OPERATORS, ...OPTIONS, ...RUNNERS].map((args) => ({ args })))("does not judge a command that is not simple: $args", ({ args }) => {
    for (const ends of ["exact", "joined", "unknown"] as const) expect(uses(args, { ends }), ends).toBe("unclear");
    // Then the folder of Warden is not sure either.
    expect(keepsFolder(command(args))).toBe(false);
  });
  it("does not judge a command without clear ends, or too long", () => {
    for (const args of [["/usr/bin/node", "/opt/other/dist/cli.js"], [native], ["/usr/bin/other"]]) expect(uses(args, { ends: "unknown" })).toBe("unclear");
    // In a line without quotes, "/opt/My" can be the start of a longer path. Nothing is there.
    expect(uses(["/usr/bin/node", "/opt/My", "App/a.js"], { ends: "joined" })).toBe("unclear");
    expect(uses(["/usr/bin/node", "/opt/other/dist/cli.js", ...Array<string>(600).fill("a")])).toBe("unclear");
    expect(uses([native, "a".repeat(100_000)])).toBe("unclear");
  });
  it("does not judge another program or a script, also behind a link or another name", () => {
    const start = file(join(temp, "bin/start"), "#!/bin/sh\nexec node x\n", 0o755);
    symlinkSync(start, join(temp, "bin/linked"));
    symlinkSync("/bin/sh", join(temp, "bin/other-name"));
    symlinkSync("/bin/sh", join(temp, "bin/node"));
    const shim = file(join(temp, "shims/node"), "#!/bin/bash\n", 0o755);
    const strange = file(join(temp, "bin/strange"), "text", 0o755);
    for (const args of [[start], [join(temp, "bin/linked")], [join(temp, "bin/other-name"), "x"], [shim, join(installed, "dist/cli.js")], [join(temp, "bin/node"), join(installed, "dist/cli.js")], [strange], [join(temp, "bin")], [native], [native, "--config", "/etc/x"], ["/nonexistent/program"]]) expect(uses(args), args.join("|")).toBe("unclear");
  });
  it("accepts the reader of WhatsApp messages with paths of Warden", () => {
    const reader = file(join(temp, "home/.config/warden/bin/warden-whatsapp-reader"), ELF, 0o755);
    expect(uses([reader, "--db", "/x/Group Containers/ChatStorage.sqlite", "--socket", "/home/a/.config/warden/run/whatsapp.sock"])).toBeUndefined();
    // Only a compiled program can be the reader.
    expect(uses([file(join(temp, "opt/warden-whatsapp-reader"), "#!/bin/sh\n", 0o755)])).toBe("unclear");
  });
  it("follows the command file that setup writes, and no other file", () => {
    const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
    const text = (cli: string, pins = "") => `#!/bin/sh\n# Warden MCP command\n${pins}exec '/opt/node/bin/node' ${quote(cli)} "$@"\n`;
    const path = join(temp, "home/.local/bin/warden");
    const serve = [path, "service", "serve"];
    file(path, text(`${checkout}/dist/cli.js`, "export WARDEN_HOME='/srv/it'\\''s'\nexport WARDEN_SERVICE_PREFIX='com.example'\n"), 0o755);
    expect(commandFile(path)).toEqual({ node: "/opt/node/bin/node", cli: `${checkout}/dist/cli.js`, home: "/srv/it's" });
    for (const ends of ["exact", "joined"] as const) expect(uses(serve, { ends })).toBe("runs");
    symlinkSync(path, join(temp, "bin/my-warden"));
    expect(uses([join(temp, "bin/my-warden"), "serve"])).toBe("runs");
    expect(uses(["/bin/sh", "-c", `${path} service serve`])).toBe("unclear");
    file(path, text(`${installed}/dist/cli.js`), 0o755);
    expect(uses(serve)).toBeUndefined();
    // One other character, and the update does not know what the file does.
    const good = text(`${installed}/dist/cli.js`);
    for (const other of [good.replace("exec", "cd /srv\nexec"), good.replace("exec '", "exec  '"), `${good}\n`, good.trimEnd(), good.replace("'/opt/node/bin/node'", "node"), good.replace("'/opt/node/bin/node'", "\"$NODE\""), good.replace("#!/bin/sh", "#!/bin/bash"), good.replaceAll("\n", "\r\n"),
      good.replace("exec", "export NODE_OPTIONS='--import /x.js'\nexec"), good.replace("exec", "export WARDEN_HOME='data'\nexec"), good.replace("/opt/node/bin/node", "/bin/sh"), good.replace("/opt/node/bin/node", "node")]) {
      file(path, other, 0o755);
      expect(uses(serve), other).toBe("unclear");
    }
  });
  it("finds a script that sets the data folder, in a form that setup does not write", () => {
    const path = join(temp, "opt/start");
    for (const text of ["export WARDEN_HOME='/x'", "WARDEN_HOME=/x exec y", "env \"WARDEN_HOME=/x\" y", "process.env.WARDEN_HOME = '/x';", "process.env[\"WARDEN_HOME\"] = '/x'", "{ WARDEN_HOME: '/x' }", "os.environ['WARDEN_HOME'] = '/x'", "WARDEN_HOME=${WARDEN_HOME:-/x}", "# Warden MCP command\nread WARDEN_HOME"]) expect(setsDataFolder(file(path, `#!/bin/sh\n${text}\n`)), text).toBe(true);
    for (const text of ["echo $WARDEN_HOME", "echo ${WARDEN_HOME:-/x}", "[ \"$WARDEN_HOME\" = x ]", "MY_WARDEN_HOME=/x", "if (process.env.WARDEN_HOME === 'x') run();", ""]) expect(setsDataFolder(file(path, text)), text).toBe(false);
    file(path, "#!/bin/sh\n# Warden MCP command\nexport WARDEN_HOME='/x'\nexec '/opt/node/bin/node' '/opt/a/dist/cli.js' \"$@\"\n");
    expect(setsDataFolder(path)).toBe(false);
    for (const other of [join(temp, "opt/missing"), join(temp, "opt"), "relative"]) expect(setsDataFolder(other)).toBe(false);
  });
  it("knows when nothing can change the folder of Warden", () => {
    for (const args of [["/usr/bin/node", join(installed, "dist/cli.js"), "service", "serve"], ["/usr/bin/node", "dist/cli.js"], [join(temp, "prefix/bin/warden"), "serve"]]) {
      expect(keepsFolder(command(args, { folder: installed })), args.join("|")).toBe(true);
      expect(keepsFolder(command(args, { folder: undefined })), args.join("|")).toBe(false);
    }
    // Another script can change the folder and then start Warden.
    expect(keepsFolder(command(["/usr/bin/node", "/opt/start.js"]))).toBe(false);
  });
  it("looks for any Warden in many services without a delay", () => {
    const inside = inWarden();
    const start = performance.now();
    for (let i = 0; i < 50; i++) expect(belongsToWarden("gateway", command([native, ...Array.from({ length: 12 }, (_, n) => `--opt${n}=/var/lib/folder${i}/x${n}`)], { ends: "joined" }), inside)).toBe(false);
    expect(belongsToWarden("gateway", command(["/bin/sh", "-c", `cd '${checkout}' && npm start`]), inside)).toBe(true);
    expect(belongsToWarden("gateway", command(["/bin/sh", "-c", `cd ${installed} && npm start`]), inside)).toBe(true);
    expect(belongsToWarden("gateway", command(["npm", "start"], { folder: checkout }), inside)).toBe(true);
    expect(judge(command(["/usr/bin/node", `${checkout}/dist/new/x.js`]), inside)).toBe("runs");
    expect(performance.now() - start).toBeLessThan(5000);
  });
  it("reads a deep path without a delay", () => {
    const inside = inWarden();
    for (const root of ["", temp, "/nonexistent"]) for (const count of [1600, 9000]) for (const name of ["a", "..", "a/.."]) {
      const path = `${root}/${Array(count).fill(name).join("/")}`;
      const start = performance.now();
      uses(["/usr/bin/node", path]);
      belongsToWarden("gateway", command(["/usr/bin/node", path]), inside);
      expect(performance.now() - start, `${root} ${count} ${name}`).toBeLessThan(1000);
    }
  });
  it("reads a very long command without a delay", () => {
    for (const part of ["a", "sh ", "$X", "/a/b ", "'", "\"", "\\", "../", "--a=b ", "node ", "a:b=c,"]) for (const ends of ["exact", "joined", "unknown"] as const) {
      const start = performance.now();
      // The second form is the command that took a quadratic time in an older version.
      uses(["/usr/bin/node", `/x/${part.repeat(200_000 / part.length)}.js`], { ends });
      uses(["custom", ...part.repeat(80_000).split(" "), "$X"], { ends });
      uses([native, ...part.repeat(18_000 / part.length).split(" ").slice(0, 490)], { ends });
      belongsToWarden("gateway", command([native, part.repeat(200_000 / part.length)], { ends }), inWarden());
      expect(performance.now() - start, part).toBeLessThan(2000);
    }
  });
});
