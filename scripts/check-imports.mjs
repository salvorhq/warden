#!/usr/bin/env node
// Import-boundary check for the target layering (refactor plan, section 3.4).
// Report only: it prints each import or global read that breaks a rule and exits 0.
// "--strict" exits 1 when a finding exists. Phase 7 turns that on in CI. "--json" prints the findings as JSON.
//
// The target folders (domain, application, connectors, adapters, transports, runtime) do not exist yet.
// So each rule names the files that hold that role today, and also the target folder, so the script stays
// correct while files move.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(repo, "src");
const strict = process.argv.includes("--strict");
const asJson = process.argv.includes("--json");

/** A file matches when its path from src/ equals an entry, or starts with an entry that ends in "/". */
const inSet = (file, set) => set.some((entry) => entry.endsWith("/") ? file.startsWith(entry) : file === entry);

// The process edge and the local file adapters: they may read WARDEN_HOME, process.env and the package folder.
const EDGE = ["cli.ts", "cli/", "config.ts", "funnel-proxy.ts", "funnel-setup.ts", "live-db-guard.ts", "node-path.ts", "doctor.ts", "migrate.ts",
  "runtime/", "adapters/local-files/", "ports/paths.ts", "ports/context.ts", "ports/local.ts", "setup/"];
// The only place for the SQLite driver.
const SQLITE = ["db.ts", "adapters/sqlite/"];
// The core: policy, approvals, audit, the request lifecycle. It must not know one connector.
const CORE = ["core.ts", "pending.ts", "owner-queue.ts", "policy.ts", "rules.ts", "audit.ts", "agents.ts", "types.ts", "finalization.ts", "catalog.ts",
  "domain/", "application/"];
// Pure rules: no file system, no network, no driver.
const DOMAIN = ["policy.ts", "types.ts", "finalization.ts", "domain/"];
// Each connector, by the folder it has today. Shared Google and upstream code is not a connector.
const CONNECTORS = {
  whatsapp: ["messages/whatsapp.ts", "messages/flow.ts", "messages/policy.ts", "connectors/whatsapp/"],
  gmail: ["messages/email/", "connectors/gmail/"],
  calendar: ["calendar/", "connectors/calendar/"],
  drive: ["drive/", "connectors/drive/"],
  notion: ["notion/", "connectors/notion/"],
  granola: ["granola/", "connectors/granola/"],
  beeper: ["beeper/", "connectors/beeper/"],
  superlist: ["superlist/", "connectors/superlist/"],
};
const CONNECTOR_FOLDERS = ["messages/", "calendar/", "drive/", "notion/", "granola/", "superlist/", "beeper/", "google/", "upstream/", "connectors/", "optional/"];
const IO_MODULES = /^(node:)?(fs|fs\/promises|http|https|net|child_process|os|path|url|tls|dgram)$|^better-sqlite3$|^@modelcontextprotocol\//;

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : entry.name.endsWith(".ts") ? [path] : [];
  });
}

/** Every import of a file: the specifier, the line, and "type" for a type-only import. */
function importsOf(text) {
  const found = [];
  const lineOf = (index) => text.slice(0, index).split("\n").length;
  const statement = /^[ \t]*(import|export)\s+(type\s+)?([^;'"]*?\sfrom\s+)?["']([^"']+)["']/gm;
  for (let m; (m = statement.exec(text));) {
    if (m[1] === "export" && !m[3]) continue;
    found.push({ specifier: m[4], line: lineOf(m.index), typeOnly: Boolean(m[2]), dynamic: false });
  }
  const dynamic = /\bimport\(\s*["']([^"']+)["']\s*\)/g;
  for (let m; (m = dynamic.exec(text));) {
    // "import("x").Type" in a type position is erased by the compiler.
    const typePosition = /^\s*\.\w+/.test(text.slice(m.index + m[0].length, m.index + m[0].length + 40)) && !/await\s*$/.test(text.slice(Math.max(0, m.index - 8), m.index));
    found.push({ specifier: m[1], line: lineOf(m.index), typeOnly: typePosition, dynamic: true });
  }
  return found;
}

/** A relative specifier as a path from src/, with the .ts extension. Anything else is a package name. */
function target(file, specifier) {
  if (!specifier.startsWith(".")) return null;
  return relative(src, resolve(src, dirname(file), specifier)).replace(/\.js$/, ".ts");
}

const findings = [];
const add = (rule, file, line, detail) => findings.push({ rule, file: `src/${file}`, line, detail });
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " ")).replace(/(^|[^:"'`\\])\/\/.*$/gm, (line, lead) => lead);

for (const path of files(src).sort()) {
  const file = relative(src, path);
  const raw = readFileSync(path, "utf8");
  const code = stripComments(raw);
  const imports = importsOf(code);
  const connector = Object.entries(CONNECTORS).find(([, set]) => inSet(file, set))?.[0] ?? null;

  for (const item of imports) {
    const to = target(file, item.specifier);
    const kind = item.typeOnly ? "type import" : item.dynamic ? "dynamic import" : "import";

    if (item.specifier === "better-sqlite3" && !inSet(file, SQLITE)) add("sqlite-outside-store", file, item.line, `${kind} of better-sqlite3`);
    if (inSet(file, DOMAIN) && IO_MODULES.test(item.specifier) && !item.typeOnly) add("domain-does-io", file, item.line, `${kind} of ${item.specifier}`);
    if (!to) continue;
    if (inSet(file, CORE) && inSet(to, CONNECTOR_FOLDERS)) add("core-imports-connector", file, item.line, `${kind} of src/${to}`);
    if (connector) {
      const other = Object.entries(CONNECTORS).find(([name, set]) => name !== connector && inSet(to, set))?.[0];
      if (other) add("connector-imports-connector", file, item.line, `${connector} -> ${other}: ${kind} of src/${to}`);
    }
    if (inSet(file, SQLITE) && inSet(to, CONNECTOR_FOLDERS)) add("store-imports-connector", file, item.line, `${kind} of src/${to}`);
    if (!inSet(file, ["cli.ts", "cli/", "runtime/", "app.ts", "http.ts", "web/", "transports/", "mcp/", "ports/context.ts", "setup/"]) && (to === "app.ts" || to === "cli.ts") && !item.typeOnly) {
      add("library-imports-composition-root", file, item.line, `${kind} of src/${to}`);
    }
  }

  if (!inSet(file, EDGE)) {
    const lines = code.split("\n");
    lines.forEach((text, index) => {
      if (/\bprocess\.env\b/.test(text)) add("env-outside-edge", file, index + 1, "reads process.env");
      if (/\bwardenHome\s*\(/.test(text)) add("home-outside-edge", file, index + 1, "calls wardenHome()");
      if (/\bhomedir\s*\(/.test(text)) add("home-outside-edge", file, index + 1, "calls os.homedir()");
      if (/\b(googleHome|notionHome|granolaHome|superlistHome|readerPath|dbPath|whatsappSocketPath)\s*\(/.test(text)) add("home-outside-edge", file, index + 1, `calls ${/\b(googleHome|notionHome|granolaHome|superlistHome|readerPath|dbPath|whatsappSocketPath)\s*\(/.exec(text)[1]}() (reads WARDEN_HOME)`);
      // Phase 2: a default argument that resolves the home at the call is still an edge read. These stay for the CLI until Phase 6.
      if (/\b(localPaths|pathsFor|loadEnv)\s*\(/.test(text)) add("home-outside-edge", file, index + 1, `calls ${/\b(localPaths|pathsFor|loadEnv)\s*\(/.exec(text)[1]}() (resolves WARDEN_HOME at the call)`);
      if (/\bimport\.meta\.url\b/.test(text) && !/pathToFileURL\(realpathSync\(process\.argv\[1\]\)\)/.test(text)) add("package-path-outside-edge", file, index + 1, "builds a path from import.meta.url");
    });
  }

  // The CLI must stay cheap for --help and --version (plan 2.10). Static imports of heavy parts are counted, not listed.
  // The entry is src/cli.ts plus one file for each noun in src/cli/. The entry imports each noun file at start.
  if (file === "cli.ts" || file.startsWith("cli/")) {
    const heavy = imports.filter((item) => !item.typeOnly && !item.dynamic).map((item) => target(file, item.specifier)).filter((to) => to && (inSet(to, ["web/", "mcp/", "http.ts", "app.ts", ...CONNECTOR_FOLDERS])));
    if (heavy.length) add("cli-loads-application", file, 1, `${heavy.length} static imports of the application, the transports or a connector`);
  }
}

const RULES = {
  "sqlite-outside-store": "Only the SQLite adapter imports better-sqlite3 (today: src/db.ts).",
  "env-outside-edge": "Only the runtime edge and the local file adapters read process.env.",
  "home-outside-edge": "Only the runtime edge resolves WARDEN_HOME or the home folder. Library code takes a Paths value.",
  "package-path-outside-edge": "Only the Paths port finds package files from import.meta.url.",
  "core-imports-connector": "The core (policy, approvals, audit, lifecycle) does not import a connector.",
  "connector-imports-connector": "Connectors do not import each other. Shared code lives under connectors/shared/.",
  "store-imports-connector": "The store does not import a connector (for example, a connector table in src/db.ts).",
  "domain-does-io": "The domain imports no file system, SQLite, HTTP or provider SDK.",
  "library-imports-composition-root": "Only a transport or the runtime imports the composition root (src/app.ts, src/cli.ts).",
  "cli-loads-application": "The CLI entry (src/cli.ts and src/cli/**) does not load the application for --help and --version.",
};

if (asJson) {
  console.log(JSON.stringify({ mode: strict ? "strict" : "report", total: findings.length,
    counts: Object.fromEntries(Object.keys(RULES).map((rule) => [rule, findings.filter((f) => f.rule === rule).length])), findings }, null, 2));
} else {
  console.log(`Import-boundary check (plan section 3.4). Mode: ${strict ? "strict" : "report only"}.\n`);
  for (const [rule, text] of Object.entries(RULES)) {
    const list = findings.filter((f) => f.rule === rule);
    const byFile = new Set(list.map((f) => f.file)).size;
    console.log(`${rule}: ${list.length} in ${byFile} files\n  ${text}`);
    for (const f of list) console.log(`    ${f.file}:${f.line}  ${f.detail}`);
    console.log("");
  }
  console.log(`Total: ${findings.length} findings.${strict ? "" : " This run does not fail. Use --strict to fail on a finding."}`);
}
process.exit(strict && findings.length ? 1 : 0);
