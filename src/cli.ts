#!/usr/bin/env node
import { WARDEN_VERSION } from "./version.js";
import { randomBytes } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { homedir, hostname } from "node:os";
import { parseArgs } from "node:util";
import { parseDocument, stringify } from "yaml";
import { buildApp, type App } from "./app.js";
import { dbPath, googleHome, granolaHome, notionHome, loadConfig, loadEnv, parseConfig, readerPath, serviceLabel, wardenHome, whatsappSocketPath, type Config } from "./config.js";
import { openDb } from "./db.js";
import { SESSION_MS, type EmailAccountRow } from "./messages/email/accounts.js";
import { checkAccount } from "./messages/email/check.js";
import { normalizeAddress, parseSelector } from "./messages/email/uri.js";
import { authorizationUrl, exchangeCode, fetchProfileAddress, calendarAccessOf, driveAccessOf, googleClient, newState, pkcePair, revokeToken, TokenRefusalError,
  type GoogleClient, type TokenSet } from "./google/oauth.js";
import { TokenStore } from "./google/tokens.js";
import { GranolaVault } from "./granola/credentials.js";
import { connectGranola } from "./granola/connect.js";
import { GRANOLA_ALLOWLIST } from "./granola/types.js";
import { NotionVault } from "./notion/credentials.js";
import { connectNotion, review } from "./notion/connect.js";
import { NOTION_ALLOWLIST, NOTION_TOOLS, upstreamFor } from "./notion/mapping.js";
import type { NotionTool } from "./notion/types.js";
import { compareFingerprint, fingerprintTools, UpstreamMcp } from "./upstream/mcp.js";
import { manualChange, recentAutoAccepts, toolChangeEntry, TRUST_KEYS, TRUSTED_UPSTREAMS, trustOf, type TrustedUpstream, setToolChangeMode, isToolChangeMode, isToolChangeTarget } from "./upstream/trust.js";
import { isTailnetIPv4, startHttp } from "./http.js";
import { CALENDAR_REQUEST_ITEM, CHAT_URI, LABEL_NAME } from "./messages/types.js";
import { WhatsAppSource, socketTransport } from "./messages/whatsapp.js";
import { identityNote, lastGoodCdhash, readerCdhash, saveGoodCdhash } from "./reader/identity.js";
import { JevResolver } from "./resolver/jev.js";
import { ResolverUnavailableError, type Resolver } from "./types.js";
import { privateWrite, savedToken, tokenPath } from "./token-files.js";
import { stableNodePath } from "./node-path.js";
import { READER_CHECK_TIMEOUT_MS, checkReader, formatHealth, readFdaGrant, servicePid, waitsInOpen, whatsappHealth, type Health } from "./doctor.js";
import { CALLBACK_PATH, TAILNET_CALLBACK_PORT, listenLoopback, loopbackCallbackUrl, redirectRegistered, staleCallbackUrl, tailnetCallbackUrl } from "./google/redirect.js";
import { migrateHome } from "./migrate.js";
import { ensureWebToken, rotateWebToken, webTokenPath } from "./web/auth.js";
import { startWeb, validateWebHosts, WEB_PORT } from "./web/server.js";
import { parseCliValue } from "./vault.js";
import { SqliteAuditLog } from "./audit.js";
import { loadMemoryHmacKey, memoryHmacKeyPath, protectMemoryKey } from "./memory/hmac-key.js";
import { MemoryStore, type ItemVersion, type MemoryItem } from "./memory/store.js";
import { resolveMachine } from "./memory/machine.js";
import { JevDuplicateJudge, MemoryDedup } from "./memory/dedup.js";
import { lineDiff } from "./memory/diff.js";
import { MemoryWatcher } from "./memory/watcher.js";
import {
  installMemoryService, logPath, MEMORY_LABEL, memoryPlist, memoryServiceState, nodeDrift, rotateLog, uninstallMemoryService, type ServicePaths,
} from "./memory/service.js";

type IO = {
  out(s: string): void; err(s: string): void; prompt?(question: string, signal?: AbortSignal): Promise<string>;
  /** Tests replace the browser and the network for warden connect granola and warden connect notion. */
  openUrl?(url: string): void | Promise<void>; fetch?: typeof fetch;
};

/** One usage entry: the syntax (extra strings continue it on more lines) and a short description. */
type HelpEntry = [syntax: string | string[], description: string];

/** Groups and the commands inside each group are in alphabetical order. A test checks the order and the width. */
const HELP_GROUPS: [heading: string, entries: HelpEntry[]][] = [
  ["Agents", [
    [["agents add <id> [--owner-approval | --native-approval | --chat-approval]",
      "[--save-token] [--prompt-wait <seconds>]"], "Create an agent and show its token once"],
    ["agents approval <id> <owner|client|native>", "Select the approval path of an agent"],
    ["agents copy-token <id> [--show]", "Copy the saved token. --show prints it"],
    ["agents list", "Show agents without tokens"],
    ["agents remove <id>", "Revoke the agent token"],
    ["agents rename <old-id> <new-id>", "Keep the token, rules, and pending requests"],
    ["agents rotate <id>", "Replace the agent token"],
  ]],
  ["Approvals", [
    ["approvals <allow|deny> <request-id> [--resource <uri>]", "Record the owner's decision"],
    ["approvals list", "Show requests that wait for the owner"],
    ["approvals show <request-id>", "Show one request without private values"],
  ]],
  ["Audit", [
    ["audit tail [n]", "Show recent entries without values"],
    ["audit verify", "Check the hash chain"],
  ]],
  ["Chats and labels", [
    ["chats label <chat> <label>", "Add a label to a chat"],
    ["chats list [--recent] [--label <name>] [--archived]", "Show chats without message text"],
    ["chats unlabel <chat> <label>", "Remove a label from a chat"],
    ["labels list", "Show labels and their chat counts"],
  ]],
  ["Connectors (Gmail, Google, Granola, Notion, WhatsApp)", [
    ["connect google <address> --id <id> [--path mcp|api]", "Add a Google account (Gmail, Calendar, Drive)"],
    ["connect google [<id>] [--reconsent | --reconnect] [--paste]", "Sign in to Google again. --reconsent adds scopes"],
    ["connect granola [--reconnect] [--paste]", "Sign in to Granola in the browser (read-only meeting notes)"],
    ["connect notion [--reconnect] [--paste]", "Sign in to Notion in the browser (every change asks you)"],
    ["connect whatsapp", "Check the WhatsApp reader and its macOS access"],
    ["gmail accounts", "Show the Gmail accounts and their state"],
    ["gmail check [<id>] [--accept]", "Compare Gmail's tools with the pinned list"],
    ["gmail connect <address> --id <id> [--path mcp|api] [--paste]", "Old form of connect google <address>"],
    ["gmail disconnect <id>", "Revoke and remove a Gmail account"],
    ["gmail path <id> mcp|api", "Select the access path of a Gmail account"],
    ["gmail setup [--host <dns-name>] [--write-config]", "Check the Google sign-in setup"],
    ["google reconsent <id> [--paste]", "Old form of connect google --reconsent"],
    ["granola check [--accept]", "Compare Granola's tools with the pinned list"],
    ["granola disconnect", "Delete the stored Granola credentials"],
    ["notion check [--accept]", "Compare Notion's tools with the pinned list"],
    ["notion disconnect", "Delete the stored Notion credentials"],
    ["whatsapp check", "Check access to the WhatsApp database"],
  ]],
  ["Email", [
    ["email label <address|@domain> <label>", "Add a label to a sender or a domain"],
    ["email recent [--account <id>] [--days <n>]", "Show recent correspondents without subjects or text"],
    ["email unlabel <address|@domain> <label>", "Remove a label from a sender or a domain"],
  ]],
  ["Feedback", [
    ["feedback export <attachment-id> <file>", "Export an attachment to a new private file"],
    ["feedback list [n]", "Show recent feedback IDs (default 20)"],
    ["feedback show <feedback-id>", "Show one message and its attachments"],
  ]],
  ["Funnel", [
    ["check-public [--agent <id>]", "Test auth through the public Funnel route"],
    ["funnel rotate-token", "Replace the shared token and restart the proxy"],
  ]],
  ["Memory", [
    ["memory correct <id> --note <text> [--version <n>]", "Add an owner note to an item. --note - reads stdin"],
    ["memory dedup <dismiss|confirm|reopen> <id>", "Mark a proposal. No item changes"],
    ["memory dedup list [--status <s>] [--json]", "Show the duplicate and conflict proposals"],
    ["memory dedup propose [--dry-run]", "Ask Jev for proposals (off unless memory.dedup.enabled)"],
    [["memory export [--project <p>] [--source <s>] [--include-history]",
      "[--include-deleted] [--include-forgotten] [--out <file>]"],
    "Write the captured items as JSON"],
    [["memory forget (--id <n>... | --path <p> | --match <text> | --regex <re>)",
      "[--ignore-case] [--delete] [--dry-run] [--vacuum] --reason <text>"],
    "Redact (or delete) captured versions. --match - reads stdin"],
    ["memory history <id> [--diff] [--json]", "Show every version of an item"],
    ["memory install [--print]", "Load the dev.warden.memory launchd service"],
    [["memory list [--project <p>] [--source <s>] [--query <words>]",
      "[--include-history] [--include-deleted] [--include-forgotten] [--json]"],
    "List the captured items with their state"],
    ["memory resume --path <p> --reason <text>", "Capture a forgotten path again"],
    ["memory scan", "Capture the memory once, then exit"],
    ["memory show <id> [--json]", "Show one item, its notes and proposals"],
    ["memory status [--recent <n>]", "Show the captured memory, source health and the service"],
    ["memory uninstall", "Remove the dev.warden.memory launchd service"],
    ["memory watch [--debounce-ms 1000] [--rescan-minutes 10]", "Copy Claude Code, Codex and Grok memory into Warden"],
  ]],
  ["Rules", [
    ["rules list", "Show rules. Change rules in the web app"],
  ]],
  ["Service", [
    ["--version", "Show the Warden version"],
    ["check-reboot <arm|verify|status>", "Verify recovery after a full reboot"],
    ["doctor [service|google|granola|notion|whatsapp]", "Show each source's health and the command that fixes it"],
    ["help", "Show this text"],
    ["init --name <name> [--alias <alias>]... [--no-tailscale] [--port 7410]", "Create the config and the database"],
    ["migrate --from <old WARDEN_HOME>", "Copy the data of an older install into this one"],
    ["restart [--reader | --no-reader]", "Restart the services and the WhatsApp reader"],
    ["serve", "Run in the foreground"],
    ["setup [--name <name>] [--funnel-port 10000] [--help]", "Build and install the launchd services"],
    ["start", "Start the launchd services"],
    ["status", "Show launchd and Funnel status"],
    ["stop", "Stop the launchd services"],
  ]],
  ["Trust", [
    ["trust", "Show which upstreams accept tool changes automatically"],
    ["trust log [n]", "Show the tool changes accepted automatically"],
    ["trust revoke <granola|notion|gmail>", "Stop the automatic accepts for an upstream"],
    ["trust set <granola|notion|gmail|all> <auto|strict|default>", "Choose how tool changes are handled"],
  ]],
  ["Vault", [
    ["vault clear <key>", "Remove a value"],
    ["vault import <file.yaml>", "Import values by key"],
    ["vault list", "Show keys and value presence"],
    ["vault set <key> <value>", "Set a string or JSON value"],
  ]],
  ["Web", [
    [["web [--host <ip>]... [--name <dns-name>]...", "[--public-origin https://<name>:<port>]... [--port 7420]"],
      "Serve the owner web app"],
    ["web token [--rotate]", "Show or replace the web access token"],
  ]],
];

/** The descriptions start in this column. A longer syntax gets its description on the next line. */
const DESCRIPTION_COLUMN = 36;

function usageText(): string {
  const lines = ["Usage: warden <command>"];
  for (const [heading, entries] of HELP_GROUPS) {
    lines.push("", heading);
    for (const [syntax, description] of entries) {
      const [first, ...more] = typeof syntax === "string" ? [syntax] : syntax;
      const head = `  ${first}`;
      if (!more.length && head.length < DESCRIPTION_COLUMN - 1) { lines.push(head.padEnd(DESCRIPTION_COLUMN) + description); continue; }
      lines.push(head, ...more.map((line) => `      ${line}`), " ".repeat(DESCRIPTION_COLUMN) + description);
    }
  }
  return lines.join("\n");
}

const USAGE = usageText();

/** one line for each upstream with a tool pin. */
export function trustLines(config: Config): string[] {
  const line = (name: string, trusted: boolean, check: string) => trusted
    ? `${name}: trusted: changes auto-accepted (a missing tool still blocks)`
    : `${name}: strict pinning: a changed tool blocks until ${check} --accept`;
  const t = trustOf(config);
  return [
    line("granola", t.granola, "warden granola check"),
    line("notion", t.notion, "warden notion check"),
    line("gmail (MCP path)", t.gmail, "warden gmail check"),
  ];
}

/** For commands that never call Jev. */
/** a running Warden sees the change in a few seconds and tells its MCP clients. */
const TOOL_SET_HINT = "Connected MCP clients get the new tool list automatically. A client that ignores tools/list_changed must reconnect to see the change.";

const offline: Resolver = {
  async score() {
    throw new ResolverUnavailableError("offline");
  },
  async checkPurpose() {
    throw new ResolverUnavailableError("offline");
  },
};

/** The Tailscale CLI can take several seconds to answer under launchd, for example right after login. */
const TAILSCALE_TIMEOUT_MS = 15_000;

function tailscaleIp(): string | null {
  try {
    const ip = execFileSync("tailscale", ["ip", "-4"], { encoding: "utf8", timeout: TAILSCALE_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n")[0];
    return ip && isTailnetIPv4(ip) ? ip : null;
  } catch {
    return null;
  }
}

async function requireMessages(app: App): Promise<void> {
  if (!(await app.messageSource.available())) throw new Error("The WhatsApp source is not available. Run warden whatsapp check.");
}

/** Spec §11: a name with more than one match fails and lists the candidates. */
async function resolveOneChat(app: App, nameOrUri: string): Promise<string> {
  await requireMessages(app);
  const matches = await app.messageSource.resolveChat(nameOrUri);
  if (!matches.length) throw new Error("No chat matches.");
  if (matches.length > 1) throw new Error(`Several chats match. Use a chat URI:\n${matches.map((c) => `${c.uri}\t${c.name}`).join("\n")}`);
  return matches[0]!.uri;
}

/** the running process reads the trust keys again at each decision. A revoke needs no restart; a grant does. */
const liveTrust = () => trustOf(loadConfig());

function open(): { config: Config; app: App } {
  const config = loadConfig();
  return { config, app: buildApp(config, openDb(dbPath(config)), offline, undefined, { readTrust: liveTrust }) };
}

export function serveConfig(config: Config, currentIp: string | null, io: IO): Config {
  if (currentIp !== null && !isTailnetIPv4(currentIp)) throw new Error("Invalid Tailscale IPv4 address.");
  const configured = config.bind.filter((address) => address !== "127.0.0.1");
  if (currentIp === null) {
    io.err("Tailscale is down. Warden binds 127.0.0.1 only.");
    return { ...config, bind: ["127.0.0.1"] };
  }
  if (configured.some((address) => address !== currentIp)) {
    throw new Error(`The Tailscale address changed. Set bind to ["127.0.0.1", "${currentIp}"] in config.yaml.`);
  }
  return { ...config, bind: ["127.0.0.1", currentIp] };
}

async function stdinPrompt(question: string, signal?: AbortSignal): Promise<string> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return await (signal ? rl.question(question, { signal }) : rl.question(question)); } finally { rl.close(); }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));


/**
 * one Google sign-in through the callback route or a pasted address. Gmail, Google Calendar and Google Drive share it.
 * `reconsent` asks again for every Warden scope and keeps the scopes that the account granted before.
 */
async function googleSignIn(io: IO, config: Config, accounts: App["emailAccounts"],
  o: { accountId: string; address: string; path: "mcp" | "api"; paste: boolean; reconsent: boolean }): Promise<{ client: GoogleClient; set: TokenSet }> {
  const client = googleClient(config);
  const loopback = loopbackCallbackUrl(config.email.paste_port);
  // The tailnet route is the default when it is set up and Google lists it. Otherwise the loopback address with its own listener.
  let redirectUri = loopback;
  let tailnet = false;
  if (!o.paste && config.email.callback_url) {
    const problem = await tailnetCallbackProblem(config, client, io.fetch);
    if (problem) io.out(`${problem} Using the loopback address instead: ${loopback}`);
    else { redirectUri = config.email.callback_url; tailnet = true; }
  }
  const { verifier, challenge } = pkcePair();
  const state = newState();
  accounts.createSession({ state, account_id: o.accountId, address: o.address.toLowerCase(), path: o.path, redirect_uri: redirectUri, code_verifier: verifier });
  io.out(`Open this link and sign in as ${o.address}:`);
  io.out(authorizationUrl(client, { redirectUri, state, challenge, loginHint: o.address, reconsent: o.reconsent }));
  let code: string | null = null;
  if (!tailnet) {
    const pasted = await loopbackCallback(io, config.email.paste_port, state, o.paste);
    const selected = new URL(redirectUri);
    if (pasted.origin !== selected.origin || pasted.pathname !== selected.pathname || pasted.username || pasted.password || pasted.hash)
      throw new Error("The pasted address does not match the callback address.");
    if (pasted.searchParams.get("state") !== state) throw new Error("The pasted address belongs to another sign-in.");
    const error = pasted.searchParams.get("error") ?? undefined;
    code = pasted.searchParams.get("code");
    if ((!code && !error) || (code && error) || (code && code.length > 2048) || (error && error.length > 256)
      || ["state", "code", "error"].some((key) => pasted.searchParams.getAll(key).length > 1))
      throw new Error("Invalid sign-in callback.");
    const completed = accounts.completeSession(state, { code: code ?? undefined, error });
    if (completed !== "ok") throw new Error("This sign-in expired or was used.");
    if (error) { accounts.consumeSession(state); throw new Error("Google refused the sign-in."); }
  } else {
    io.out("Waiting for the sign-in (10 minutes)...");
    for (let waited = 0; waited < SESSION_MS && !code; waited += 1000) {
      const row = accounts.session(state);
      if (row?.error) { accounts.consumeSession(state); throw new Error("Google refused the sign-in."); }
      code = row?.code ?? null;
      if (!code) await sleep(1000);
    }
    if (!code) throw new Error("No sign-in arrived. Run warden doctor, or add --paste.");
  }
  if (!code) throw new Error("The address has no sign-in code.");
  const session = accounts.session(state)!;
  accounts.consumeSession(state);
  const set = await exchangeCode(client, { code, verifier: session.code_verifier, redirectUri });
  return { client, set };
}

/** Why the tailnet callback cannot be used now, or null when it can. A check that cannot run does not block it. */
async function tailnetCallbackProblem(config: Config, client: GoogleClient, fetchImpl?: typeof fetch): Promise<string | null> {
  const callback = new URL(config.email.callback_url!);
  const status = tailscaleServeStatus();
  if (status !== null) {
    const route = serveRoute(status, callback.hostname, config.port, Number(callback.port || 443));
    if (route.funnel) return "The callback port has Funnel on, so Warden does not use it.";
    if (!route.found) return `The Tailscale route for ${callback.origin} is missing (see warden gmail setup).`;
  }
  if (await redirectRegistered(client.authUrl, client.clientId, callback.href, fetchImpl) === false) {
    return `The Google client does not list ${callback.href} as a redirect URI yet (see warden gmail setup).`;
  }
  return null;
}

/**
 * The loopback sign-in: a listener on 127.0.0.1 gets the browser's redirect when the sign-in runs on this Mac.
 * From another computer, the browser shows an error page, and the owner pastes its address. Both wait at once.
 */
async function loopbackCallback(io: IO, port: number, state: string, pasteOnly: boolean): Promise<URL> {
  const prompt = io.prompt ?? stdinPrompt;
  const pasteQuestion = "Paste the address: ";
  if (pasteOnly) {
    io.out("After the sign-in, the browser shows an error page. Copy the full address from the address bar.");
    return new URL((await prompt(pasteQuestion)).trim());
  }
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), SESSION_MS);
  try {
    io.out("Signing in on this Mac? The browser comes back to Warden by itself.");
    io.out("Signing in on another computer? The browser shows an error page. Copy its full address and paste it here.");
    const listener = listenLoopback(port, state, stop.signal).catch((error: Error) => {
      if (!stop.signal.aborted) io.err(`The loopback listener could not start on port ${port} (${error.message}). Paste the address instead.`);
      return new Promise<URL>(() => {});
    });
    const pasted = prompt(pasteQuestion, stop.signal).then((line) => new URL(line.trim()));
    const timeout = new Promise<URL>((_, reject) => stop.signal.addEventListener("abort", () => reject(new Error("No sign-in arrived in 10 minutes."))));
    return await Promise.race([listener, pasted, timeout]);
  } finally { clearTimeout(timer); stop.abort(); }
}


/**
 * warden connect google: one command for a new account, a new sign-in (--reconnect) and more scopes (--reconsent).
 * The account is optional when there is only one. It runs the older commands, so their checks stay the same.
 */
async function connectGoogle(args: string[], io: IO): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true,
    options: { id: { type: "string" }, path: { type: "string" }, paste: { type: "boolean" }, reconsent: { type: "boolean" }, reconnect: { type: "boolean" } } });
  const paste = values.paste ? ["--paste"] : [];
  if (values.id) {
    if (positionals.length !== 1) throw new Error("Usage: warden connect google <address> --id <id> [--path mcp|api] [--paste]");
    return runAs(["gmail", "connect", positionals[0]!, "--id", values.id, ...(values.path ? ["--path", values.path] : []), ...paste], io);
  }
  if (positionals.length > 1) throw new Error("Usage: warden connect google [<id>] [--reconsent | --reconnect] [--paste]");
  loadEnv();
  const { app } = open();
  let list: EmailAccountRow[];
  try { list = app.emailAccounts.list(); } finally { app.close(); }
  const wanted = positionals[0];
  const matches = wanted ? list.filter((a) => a.id === wanted || a.address === wanted.toLowerCase()) : list;
  if (!list.length) throw new Error("No Google account yet. Run warden connect google <address> --id <id>.");
  if (!matches.length) throw new Error(`No Google account "${wanted}". Accounts: ${list.map((a) => a.id).join(", ")}.`);
  if (matches.length > 1) throw new Error(`Several Google accounts. Give one: ${list.map((a) => a.id).join(", ")}.`);
  // A new sign-in asks for every Warden scope and keeps the ones granted before, so --reconnect and --reconsent run the same flow.
  return runAs(["google", "reconsent", matches[0]!.id, ...paste], io);
}

async function doctorRows(only: string | undefined, config: Config, openApp: () => { app: App }): Promise<Health[]> {
  const rows: Health[] = [];
  const want = (s: string) => !only || only === s;
  if (want("service")) {
    const pid = servicePid(serviceLabel("server"));
    rows.push(pid ? { source: "warden", status: "ok", detail: `the server runs (pid ${pid})` }
      : { source: "warden", status: "fail", detail: "the server does not run", fix: "warden start" });
  }
  if (want("google") || want("granola") || want("notion")) {
    const { app } = openApp();
    if (want("google")) {
      const accounts = app.emailAccounts.list();
      const tokens = new TokenStore(googleHome(), () => googleClient(config));
      if (!accounts.length) rows.push({ source: "google", status: "warn", detail: "no Google account", fix: "warden connect google <address> --id <id>" });
      const one = accounts.length === 1;
      for (const a of accounts) {
        const cmd = (flag: string) => `warden connect google${one ? "" : " " + a.id} ${flag}`;
        let set: TokenSet | null = null;
        try { set = tokens.load(a.id); } catch { set = null; }
        if (!set) { rows.push({ source: `google ${a.id}`, status: "fail", detail: "no stored sign-in", fix: cmd("--reconnect") }); continue; }
        if (a.status === "ok") rows.push({ source: `gmail ${a.id}`, status: "ok", detail: `${a.address}, path ${a.path}` });
        else if (a.status === "needs_reconnect") rows.push({ source: `gmail ${a.id}`, status: "fail", detail: "Google ended the sign-in", fix: cmd("--reconnect") });
        else rows.push({ source: `gmail ${a.id}`, status: "warn", detail: `not checked or not available (${a.status_detail ?? "unknown"})`, fix: `warden gmail check ${a.id}` });
        const calendar = calendarAccessOf(set.scope);
        const drive = driveAccessOf(set.scope);
        rows.push(calendar.write ? { source: `calendar ${a.id}`, status: "ok", detail: "read and new events" }
          : { source: `calendar ${a.id}`, status: "warn", detail: calendar.read ? "read only, new events are off" : "off", fix: cmd("--reconsent") });
        rows.push(drive.write ? { source: `drive ${a.id}`, status: "ok", detail: "read and write" }
          : { source: `drive ${a.id}`, status: "warn", detail: drive.read ? "read only" : "off", fix: cmd("--reconsent") });
      }
      if (staleCallbackUrl(config.email.callback_url)) {
        rows.push({ source: "google sign-in", status: "warn", detail: "email.callback_url uses the old port 8443. Sign-in falls back to the loopback address", fix: "warden gmail setup --write-config" });
      }
    }
    if (want("granola")) {
      const g = app.granolaStatus().state;
      rows.push(g === "ok" ? { source: "granola", status: "ok", detail: "connected" }
        : g === "not_checked" ? { source: "granola", status: "warn", detail: "connected, tools not checked", fix: "warden granola check" }
        : g === "not_connected" ? { source: "granola", status: "warn", detail: "not connected", fix: "warden connect granola" }
        : { source: "granola", status: "fail", detail: "the stored sign-in cannot be read", fix: "warden connect granola --reconnect" });
    }
    if (want("notion")) {
      const n = app.notionStatus().state;
      rows.push(n === "ok" ? { source: "notion", status: "ok", detail: "connected" }
        : n === "blocked" ? { source: "notion", status: "fail", detail: "a Notion tool changed", fix: "warden notion check" }
        : n === "not_checked" ? { source: "notion", status: "warn", detail: "connected, tools not checked", fix: "warden notion check" }
        : n === "not_connected" ? { source: "notion", status: "warn", detail: "not connected", fix: "warden connect notion" }
        : { source: "notion", status: "fail", detail: "the stored sign-in cannot be read", fix: "warden connect notion --reconnect" });
    }
  }
  if (want("whatsapp")) {
    const reader = readerPath();
    const socket = whatsappSocketPath(config);
    if (!existsSync(reader) && !existsSync(socket)) {
      rows.push({ source: "whatsapp", status: "warn", detail: "not set up", fix: "npm run build:reader, then npm run setup" });
    } else {
      const check = await checkReader(() => new WhatsAppSource(socketTransport(socket, READER_CHECK_TIMEOUT_MS)).check());
      const pid = servicePid(serviceLabel("whatsapp"));
      rows.push(...whatsappHealth({ path: reader, exists: existsSync(reader), fda: readFdaGrant(reader), check, pid,
        blockedInOpen: !check.ok && pid !== null && waitsInOpen(pid) }));
    }
  }
  return rows;
}

function tailscaleDnsName(): string | null {
  try {
    const status = JSON.parse(execFileSync("tailscale", ["status", "--json"], { encoding: "utf8", timeout: TAILSCALE_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] })) as { Self?: { DNSName?: string } };
    return status.Self?.DNSName?.replace(/\.$/, "") || null;
  } catch { return null; }
}
function tailscaleServeStatus(): unknown {
  try { return JSON.parse(execFileSync("tailscale", ["serve", "status", "--json"], { encoding: "utf8", timeout: TAILSCALE_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] })); }
  catch { return null; }
}
/** The callback route must exist on the tailnet HTTPS port, with Funnel off. */
export function serveRoute(status: unknown, host: string, port = 7410, httpsPort = TAILNET_CALLBACK_PORT): { found: boolean; funnel: boolean } {
  const s = status as { Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
    AllowFunnel?: Record<string, unknown>; TCP?: Record<string, { HTTPS?: boolean }> } | null;
  const key = `${host}:${httpsPort}`;
  return {
    found: validCallbackHost(host) && s?.Web?.[key]?.Handlers?.["/oauth/google/callback"]?.Proxy === `http://127.0.0.1:${port}/oauth/google/callback`
      && (s.TCP?.[String(httpsPort)] === undefined || s.TCP[String(httpsPort)]!.HTTPS === true),
    funnel: Boolean(s?.AllowFunnel?.[key]),
  };
}
function validCallbackHost(host: string): boolean {
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/.test(host) && host.length <= 253;
}
function writeConfigValue(path: string[], value: string | boolean): void {
  const file = join(wardenHome(), "config.yaml");
  const doc = parseDocument(readFileSync(file, "utf8"));
  doc.setIn(path, value);
  parseConfig(doc.toString());
  privateWrite(file, doc.toString());
}
/** true while warden connect runs an older command for the owner. The older command then prints no deprecation hint. */
let viaConnect = false;
async function runAs(argv: string[], io: IO): Promise<number> {
  const before = viaConnect;
  viaConnect = true;
  try { return await runCli(argv, io); } finally { viaConnect = before; }
}
export async function runCli(argv: string[], io: IO = { out: console.log, err: console.error }): Promise<number> {
  const [cmd, sub, ...rest] = argv;
  const apps: App[] = [];
  const openManaged = () => { const result = open(); apps.push(result.app); return result; };
  try {
    switch (cmd) {
      case undefined:
      case "help":
      case "--help":
      case "-h":
        io.out(USAGE); return 0;
      case "--version":
      case "-V":
        io.out(`warden ${WARDEN_VERSION}`); return 0;
      case "setup": {
        const result = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/setup.mjs", import.meta.url)), ...argv.slice(1)], { stdio: "inherit" });
        return result.status ?? 1;
      }
      case "check-reboot": {
        if (!["arm", "verify", "status"].includes(sub ?? "") || rest.length) throw new Error("Use check-reboot arm, verify, or status.");
        const result = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/check-reboot.mjs", import.meta.url)), sub!], { stdio: "inherit" });
        return result.status ?? 1;
      }
      case "check-public": {
        const result = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/check-funnel.mjs", import.meta.url)), ...argv.slice(1)], { stdio: "inherit" });
        return result.status ?? 1;
      }
      case "start":
      case "stop":
      case "restart":
      case "status": {
        const domain = `gui/${process.getuid!()}`;
        // the reader restarts too, unless --no-reader. Without valid Full Disk Access, macOS asks again at each reader start.
        const withReader = !(cmd === "restart" && argv.includes("--no-reader"));
        const readerLabel = serviceLabel("whatsapp");
        const serverLabel = serviceLabel("server");
        const labels = [readerLabel, serverLabel, serviceLabel("proxy"), serviceLabel("funnel")]
          .filter((l) => withReader || l !== readerLabel);
        let failed = false;
        for (const label of cmd === "stop" ? labels.toReversed() : labels) {
          const path = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
          if (!existsSync(path)) { if (label === serverLabel) { io.err("Run warden setup first."); failed = true; } continue; }
          const current = spawnSync("launchctl", ["print", `${domain}/${label}`], { encoding: "utf8" });
          if (cmd === "status") {
            const state = current.stdout?.match(/state = ([^\n]+)/)?.[1] ?? "not loaded";
            const pid = current.stdout?.match(/pid = (\d+)/)?.[1];
            io.out(`${label}: ${state}${pid ? ` (pid ${pid})` : ""}`);
            continue;
          }
          // A loaded service restarts in place: no unload, no new launchd registration.
          if (cmd === "restart" && current.status === 0) {
            if (spawnSync("launchctl", ["kickstart", "-k", `${domain}/${label}`], { stdio: "ignore" }).status === 0) continue;
          }
          if (cmd === "stop" || cmd === "restart") {
            if (current.status === 0) execFileSync("launchctl", ["bootout", `${domain}/${label}`]);
          }
          if (cmd !== "stop" && (cmd === "restart" || current.status !== 0)) {
            let loaded = false;
            for (let attempt = 0; attempt < 20; attempt++) {
              if (spawnSync("launchctl", ["bootstrap", domain, path], { stdio: "ignore" }).status === 0) { loaded = true; break; }
              await new Promise(resolve => setTimeout(resolve, 250));
            }
            if (!loaded) throw new Error(`launchd could not load ${label}.`);
          }
        }
        if ((cmd === "restart" || cmd === "start") && withReader && existsSync(join(homedir(), "Library", "LaunchAgents", `${readerLabel}.plist`))) {
          io.out("If macOS asks \"warden-whatsapp-reader would like to access data from other apps\", its Full Disk Access is missing or stale. Run warden doctor.");
        }
        // the memory watcher is a separate job. Status shows it. start, stop and restart leave it alone.
        if (cmd === "status") io.out(`${MEMORY_LABEL}: ${memoryServiceState(homedir(), process.getuid!(), (c, a) => spawnSync(c, a, { encoding: "utf8" }))}`);
        if (cmd === "status" && existsSync(join(wardenHome(), "funnel.json"))) {
          const result = spawnSync("tailscale", ["funnel", "status"], { encoding: "utf8" });
          io.out(result.stdout.trim());
          if (result.status !== 0) failed = true;
          // the shared Funnel token is legacy. Never print a token.
          try {
            const retired = (JSON.parse(readFileSync(join(wardenHome(), "funnel.json"), "utf8")) as { legacyToken?: unknown }).legacyToken === false;
            io.out(`Shared Funnel token: legacy, ${retired ? "retired" : "enabled"}. Use one token per agent (see "Public access through Funnel" in docs/reference.md).`);
          } catch { /* funnel.json is unreadable: skip the line */ }
        }
        return failed ? 1 : 0;
      }
      case "init": {
        const { values } = parseArgs({
          args: argv.slice(1),
          options: { name: { type: "string" }, alias: { type: "string", multiple: true }, "no-tailscale": { type: "boolean" }, port: { type: "string" } },
        });
        if (!values.name) throw new Error("init needs --name <subject name>");
        const port = values.port === undefined ? 7410 : Number(values.port);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("init --port needs a port from 1024 to 65535.");
        const home = wardenHome();
        mkdirSync(home, { recursive: true, mode: 0o700 });
        const cfgPath = join(home, "config.yaml");
        if (!existsSync(cfgPath)) {
          const ts = values["no-tailscale"] ? null : tailscaleIp();
          if (!ts) io.err("Tailscale address not found: Warden binds 127.0.0.1 only.");
          const cfg = { bind: ts ? ["127.0.0.1", ts] : ["127.0.0.1"], port, subject: { name: values.name, aliases: values.alias ?? [] } };
          parseConfig(stringify(cfg));
          writeFileSync(cfgPath, stringify(cfg), { mode: 0o600, flag: "wx" });
          chmodSync(cfgPath, 0o600);
        } else {
          io.out(`Config exists, not changed: ${cfgPath}`);
        }
        const { app } = openManaged();
        io.out(`Database ready. ${app.vault.all().length} resources. Next: "warden vault set <key> <value>" and "warden agents add <id>".`);
        return 0;
      }
      case "serve": {
        loadEnv();
        const config = serveConfig(loadConfig(), tailscaleIp(), io);
        const apiKey = process.env.OPENROUTER_API_KEY;
        if (!apiKey) throw new Error(`OPENROUTER_API_KEY is missing. Put it in ${join(wardenHome(), ".env")}`);
        const resolver = new JevResolver({
          apiKey,
          baseUrl: config.jev.base_url,
          model: config.jev.model,
          timeoutMs: config.jev.timeout_ms,
          subject: config.subject,
        });
        const app = buildApp(config, openDb(dbPath(config)), resolver, undefined, { readTrust: liveTrust });
        apps.push(app);
        // audit a trust grant or revoke made while Warden was stopped.
        const trust = app.trust.state();
        for (const upstream of TRUSTED_UPSTREAMS) if (trust[upstream]) io.out(`${upstream}: trusted: changes auto-accepted.`);
        if (app.messageSource instanceof WhatsAppSource) {
          const check = await app.messageSource.check();
          io.err(check.ok ? `WhatsApp source: available (${check.chats} chats).` :
            `WhatsApp source: not available (${check.cause}). The vault tools still work. Run warden whatsapp check.`);
        }
        io.out(`Email: ${app.emailAccounts.list().length} account(s).`);
        const recheck = async () => {
          for (const account of app.emailAccounts.list()) {
            try { await app.emailEnsureReady(account); }
            catch { /* The gate logs each check. Report durable blocked status below. */ }
            const current = app.emailAccounts.get(account.id);
            if (current) (current.status === "ok" ? io.out : io.err)(`${current.id}: ${current.status}${current.status_detail ? `: ${current.status_detail}` : ""}`);
          }
        };
        await recheck();
        const http = await startHttp(app, config);
        const hourly = setInterval(() => { void recheck().catch(() => io.err("The email check failed.")); }, 3_600_000);
        hourly.unref();
        for (const u of http.urls) io.out(`Warden listens on ${u}`);
        try {
          await new Promise<void>((resolve, reject) => {
            const stop = () => {
              process.off("SIGINT", stop);
              process.off("SIGTERM", stop);
              void http.close().then(resolve, reject);
            };
            process.once("SIGINT", stop);
            process.once("SIGTERM", stop);
          });
        } finally { clearInterval(hourly); await http.close(); }
        return 0;
      }
      case "google":
      case "gmail": {
        if (cmd === "google" && sub !== "reconsent") break;
        loadEnv();
        const { config, app } = openManaged();
        const accounts = app.emailAccounts;
        const checkSelected = async (account: EmailAccountRow, accept = false) => {
          const r = await checkAccount({ ...app.emailCheckDependencies, account, accept });
          for (const line of r.lines) (r.status === "ok" ? io.out : io.err)(line);
          return r.status === "ok" ? 0 : 1;
        };
        const tokens = new TokenStore(googleHome(), () => googleClient(config));
        const scopeReport = (id: string, scope: string) => {
          // One line of the scopes that the account has, then one line for each connector that is off or partly off.
          const calendar = calendarAccessOf(scope);
          const drive = driveAccessOf(scope);
          const have = ["Gmail read", ...(calendar.write ? ["Google Calendar read", "Google Calendar events"] : calendar.read ? ["Google Calendar read"] : []),
            ...(drive.write ? ["Google Drive read and write"] : drive.read ? ["Google Drive read"] : [])];
          io.out(`Scopes: ${have.join(", ")}.`);
          // the same read-only rule as the MCP tools and the Connections page.
          if (calendar.read && !calendar.write) io.err(`New Google Calendar events are off. To turn them on, run warden connect google ${id} --reconsent and tick the calendar boxes.`);
          else if (!calendar.read) io.err(`Google Calendar is off (missing ${calendar.missing.map((m) => m.replace(/^.*\//, "")).join(", ")}). To turn it on, run warden connect google ${id} --reconsent and tick the calendar boxes.`);
          if (drive.read && !drive.write) io.err(`Changes to Drive files are off. To turn them on, run warden connect google ${id} --reconsent and tick the Drive boxes.`);
          else if (!drive.read) io.err(`Google Drive is off. To turn it on, run warden connect google ${id} --reconsent and tick the Drive boxes.`);
        };
        if (sub === "setup") {
          const { values } = parseArgs({ args: rest, options: { host: { type: "string" }, "write-config": { type: "boolean" } } });
          const host = values.host ?? tailscaleDnsName();
          if (host && !validCallbackHost(host)) throw new Error("Use a Tailscale DNS host, such as mac.example.ts.net.");
          if (!host) throw new Error("No Tailscale MagicDNS name. Start Tailscale, or pass --host <name>.ts.net.");
          const callback = tailnetCallbackUrl(host);
          const paste = loopbackCallbackUrl(config.email.paste_port);
          let credentials = true;
          try { googleClient(config); io.out("Google client: found in .env."); } catch (e) { credentials = false; io.err((e as Error).message); }
          io.out(`Register these two redirect URIs on the Google "Web application" client:\n  ${callback}\n  ${paste}`);
          io.out("In Google Cloud Console: APIs & Services, then Credentials, then your OAuth client, then Authorized redirect URIs.");
          io.out("Until the first one is registered, sign-in uses the second one, with a listener on this Mac.");
          const route = serveRoute(tailscaleServeStatus(), host, config.port);
          if (route.found && !route.funnel) io.out(`Tailscale route: found on port ${TAILNET_CALLBACK_PORT}, tailnet only.`);
          else {
            io.err(route.funnel ? `Tailscale route: Funnel is ON for port ${TAILNET_CALLBACK_PORT}. Turn it off: the callback must stay inside the tailnet.`
              : "Tailscale route: missing. Run this command (tailnet only, never Funnel):");
            io.err(`  tailscale serve --bg --https=${TAILNET_CALLBACK_PORT} --set-path=${CALLBACK_PATH} http://127.0.0.1:${config.port}${CALLBACK_PATH}`);
          }
          if (staleCallbackUrl(config.email.callback_url) && !values["write-config"]) io.err(`email.callback_url uses the old port 8443. Run warden gmail setup --write-config to move it to ${callback}.`);
          if (values["write-config"]) { writeConfigValue(["email", "callback_url"], callback); io.out(`Saved email.callback_url = ${callback}`); }
          return credentials && route.found && !route.funnel ? 0 : 1;
        }
        if (sub === "connect") {
          if (!viaConnect) io.err("Note: this is now warden connect google <address> --id <id>.");
          const { values, positionals } = parseArgs({ args: rest, allowPositionals: true,
            options: { id: { type: "string" }, path: { type: "string" }, paste: { type: "boolean" } } });
          const address = normalizeAddress(positionals[0] ?? "");
          const path = (values.path ?? "mcp") as "mcp" | "api";
          if (!address || !values.id || positionals.length !== 1) throw new Error("Usage: warden gmail connect <address> --id <account-id> [--path mcp|api] [--paste]");
          if (!["mcp", "api"].includes(path)) throw new Error("--path must be mcp or api.");
          if (accounts.get(values.id)) throw new Error(`Account "${values.id}" exists. Run warden gmail disconnect ${values.id} first.`);
          const { client, set } = await googleSignIn(io, config, accounts, { accountId: values.id, address, path, paste: values.paste ?? false, reconsent: false });
          let signedIn: string;
          try {
            signedIn = await fetchProfileAddress(config.email.google.gmail_api, set.access_token);
            if (signedIn !== address) throw new Error(`You signed in as ${signedIn}, not ${address}. Nothing was stored.`);
            app.db.transaction(() => {
              accounts.add(values.id!, signedIn, path);
              accounts.setStatus(values.id!, "unavailable", "check_required");
              tokens.save(values.id!, set);
            }).immediate();
          } catch (refusal) {
            try { await revokeToken(client, set.refresh_token); }
            catch (revocation) { throw new TokenRefusalError(refusal, revocation as import("./google/oauth.js").RevocationError); }
            throw refusal;
          }
          io.out(`Connected ${signedIn} as "${values.id}" (path ${path}).`);
          scopeReport(values.id, set.scope);
          return await checkSelected(accounts.get(values.id)!);
        }
        if (sub === "reconsent") {
          if (!viaConnect) io.err("Note: this is now warden connect google --reconsent.");
          // sign in again for the union of scopes (Gmail read, Calendar read, Calendar events, Drive read, Drive). Gmail keeps working meanwhile.
          const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { paste: { type: "boolean" } } });
          const id = positionals[0];
          const account = id ? accounts.get(id) : undefined;
          if (positionals.length !== 1 || !account) throw new Error("Usage: warden google reconsent <account-id> [--paste]");
          const { client, set } = await googleSignIn(io, config, accounts, { accountId: account.id, address: account.address, path: account.path,
            paste: values.paste ?? false, reconsent: true });
          let signedIn: string;
          try { signedIn = await fetchProfileAddress(config.email.google.gmail_api, set.access_token); }
          catch (error) {
            // Revocation would also end the grant that Gmail uses now. Keep the old token and drop the new one.
            throw new Error(`Warden could not check the signed-in address. Nothing was changed. Try again. (${(error as Error).message})`);
          }
          if (signedIn !== account.address) {
            // Another Google user signed in. Its new grant is not this account's grant, so revoke it.
            try { await revokeToken(client, set.refresh_token); }
            catch (revocation) { throw new TokenRefusalError(new Error(`You signed in as ${signedIn}, not ${account.address}. Nothing was changed.`), revocation as import("./google/oauth.js").RevocationError); }
            throw new Error(`You signed in as ${signedIn}, not ${account.address}. Nothing was changed.`);
          }
          app.db.transaction(() => {
            tokens.save(account.id, set);
            accounts.setStatus(account.id, "unavailable", "check_required");
          }).immediate();
          io.out(`Signed in again as ${signedIn} for "${account.id}".`);
          scopeReport(account.id, set.scope);
          return await checkSelected(accounts.get(account.id)!);
        }
        if (sub === "accounts") {
          for (const a of accounts.list()) {
            let calendar = "calendar:off";
            let drive = "drive:off";
            try {
              const saved = tokens.load(a.id);
              const calendarScopes = saved ? calendarAccessOf(saved.scope) : null;
              if (calendarScopes?.read) calendar = calendarScopes.write ? "calendar:on" : "calendar:read";
              const access = saved ? driveAccessOf(saved.scope) : null;
              if (access?.read) drive = access.write ? "drive:on" : "drive:read";
            } catch { /* the status shows it */ }
            io.out(`${a.id}\t${a.address}\t${a.path}\t${a.status}${a.status_detail ? ` (${a.status_detail})` : ""}\t${a.checked_at ?? "-"}\t${calendar}\t${drive}`);
          }
          return 0;
        }
        if (sub === "path") {
          const [id, path] = rest;
          if (rest.length !== 2 || !id || !path || !["mcp", "api"].includes(path)) throw new Error("Usage: warden gmail path <id> mcp|api");
          accounts.setPath(id, path as "mcp" | "api");
          accounts.setStatus(id, "unavailable", "check_required");
          // Keep the pinned fingerprint and tool_blocked flag across both path changes.
          io.out(`Account "${id}" now uses the ${path} path.`);
          return await checkSelected(accounts.get(id)!);
        }
        if (sub === "disconnect") {
          const id = rest[0];
          if (rest.length !== 1 || !id || !accounts.get(id)) throw new Error("Usage: warden gmail disconnect <id>");
          const set = tokens.load(id);
          if (set) await revokeToken(googleClient(config), set.refresh_token);
          tokens.remove(id);
          accounts.remove(id);
          io.out(`Disconnected "${id}". Google access is revoked.`);
          return 0;
        }
        if (sub === "check") {
          const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { accept: { type: "boolean" } } });
          if (positionals.length > 1) throw new Error("Give at most one account ID.");
          const targets = positionals[0] ? [accounts.get(positionals[0])].filter((a): a is EmailAccountRow => !!a) : accounts.list();
          if (!targets.length) throw new Error("No such account. Run warden gmail accounts.");
          let failed = 0;
          for (const account of targets) failed += await checkSelected(account, values.accept ?? false);
          return failed ? 1 : 0;
        }
        break;
      }
      case "connect": {
        if (sub === "google" || sub === "gmail") return await connectGoogle(rest, io);
        if (sub === "whatsapp") return rest.length ? 2 : await runAs(["doctor", "whatsapp"], io);
        // --reconnect signs in again. For Granola and Notion that is the same browser sign-in.
        if ((sub === "notion" || sub === "granola") && rest.includes("--reconnect")) return await runAs(["connect", sub, ...rest.filter((a) => a !== "--reconnect")], io);
        if ((sub === "notion" || sub === "granola") && rest.some((a) => a !== "--paste")) break;
        const paste = rest.includes("--paste");
        const pasteDeps = (config: Config) => paste
          ? { paste: true, pasteRedirectUri: `http://127.0.0.1:${config.email.paste_port}/callback`, prompt: io.prompt ?? stdinPrompt }
          : {};
        if (sub === "notion") {
          const config = loadConfig();
          const vault = new NotionVault(notionHome(), Date.now, io.fetch);
          const openUrl = io.openUrl ?? ((url: string) => {
            const opener = process.platform === "darwin" ? "open" : "xdg-open";
            spawnSync(opener, [url], { stdio: "ignore" });
          });
          await connectNotion({ mcpUrl: config.notion.mcp_url, vault, fetchImpl: io.fetch, openUrl, out: io.out, ...pasteDeps(config) });
          const saved = vault.load();
          io.out(`Connected Notion${saved?.workspace?.name ? ` (workspace ${saved.workspace.name})` : ""}. The notion_* tools are on. Every change asks you unless you add an exact rule.`);
          if (saved?.review?.hidden.length) io.out(`Hidden until reviewed (Warden does not offer them): ${saved.review.hidden.join(", ")}`);
          return 0;
        }
        if (sub !== "granola") break;
        const config = loadConfig();
        const vault = new GranolaVault(granolaHome(), Date.now, io.fetch);
        const openUrl = io.openUrl ?? ((url: string) => {
          const opener = process.platform === "darwin" ? "open" : "xdg-open";
          spawnSync(opener, [url], { stdio: "ignore" });
        });
        await connectGranola({ mcpUrl: config.granola.mcp_url, vault, fetchImpl: io.fetch, openUrl, out: io.out, ...pasteDeps(config) });
        io.out("Connected Granola (read-only). The granola_* tools are on. Granola's ask tool stays off until you add a rule.");
        io.out(TOOL_SET_HINT);
        return 0;
      }
      case "granola": {
        if (sub === undefined) return await runAs(["connect", "granola"], io);
        const config = loadConfig();
        const vault = new GranolaVault(granolaHome(), Date.now, io.fetch);
        if (sub === "disconnect" && !rest.length) {
          vault.remove();
          io.out("Granola credentials deleted. Granola access tokens expire on their own. Remove Warden in your Granola settings to end access now.");
          io.out(TOOL_SET_HINT);
          return 0;
        }
        if (sub === "check") {
          const { values } = parseArgs({ args: rest, options: { accept: { type: "boolean" } } });
          const credentials = vault.load();
          if (!credentials) throw new Error("Granola is not connected. Run warden connect granola.");
          const upstream = new UpstreamMcp({ url: config.granola.mcp_url, allowlist: GRANOLA_ALLOWLIST, textResult: true, fetchImpl: io.fetch,
            bearer: () => vault.fresh(), refresh: async () => vault.invalidate() });
          const tools = await upstream.listTools();
          const current = fingerprintTools(tools);
          const { blocked } = compareFingerprint(credentials.fingerprint, current, GRANOLA_ALLOWLIST);
          const hidden = tools.map((t) => t.name).filter((name) => !GRANOLA_ALLOWLIST.includes(name));
          const missing = GRANOLA_ALLOWLIST.filter((name) => !(name in current.tools));
          if (hidden.length) io.out(`Hidden until reviewed (Warden does not offer them): ${hidden.join(", ")}`);
          if (missing.length) io.err(`Granola no longer offers: ${missing.join(", ")}`);
          if (!blocked.length && credentials.fingerprint) { io.out("Granola tools match the pinned list."); return 0; }
          if (blocked.length) io.err(`Changed since the pin: ${blocked.join(", ")}`);
          if (!values.accept) { io.err("Run warden granola check --accept to pin the current tools."); return 1; }
          // audit the manual accept first. If the entry cannot be written, the old pin stays.
          openManaged().app.audit.append(toolChangeEntry(manualChange("granola", credentials.fingerprint, current, GRANOLA_ALLOWLIST, upstream.url), new Date().toISOString()));
          vault.pin(current);
          io.out("Pinned the current Granola tools.");
          io.out(TOOL_SET_HINT);
          return 0;
        }
        break;
      }
      case "notion": {
        if (sub === undefined) return await runAs(["connect", "notion"], io);
        const config = loadConfig();
        const vault = new NotionVault(notionHome(), Date.now, io.fetch);
        if (sub === "disconnect" && !rest.length) {
          vault.remove();
          io.out("Notion credentials deleted. Remove Warden under Settings > Connections in Notion to end access now.");
          return 0;
        }
        if (sub === "check") {
          const { values } = parseArgs({ args: rest, options: { accept: { type: "boolean" } } });
          const credentials = vault.load();
          if (!credentials) throw new Error("Notion is not connected. Run warden connect notion.");
          const upstream = new UpstreamMcp({ url: config.notion.mcp_url, allowlist: NOTION_ALLOWLIST, textResult: true, fetchImpl: io.fetch,
            bearer: () => vault.fresh(), refresh: async () => vault.invalidate() });
          const current = fingerprintTools(await upstream.listTools());
          const found = review(credentials.fingerprint, current, Date.now());
          vault.update({ review: found });
          const { blocked } = compareFingerprint(credentials.fingerprint, current, NOTION_ALLOWLIST);
          if (found.hidden.length) io.out(`Hidden until reviewed (Warden does not offer them): ${found.hidden.join(", ")}`);
          const offered = new Set(Object.keys(current.tools));
          const off = (Object.keys(NOTION_TOOLS) as NotionTool[]).filter((tool) => !upstreamFor(tool, offered));
          if (off.length) io.out(`Notion does not offer these, so they stay off: ${off.join(", ")}`);
          if (found.missing.length) io.err(`Notion no longer offers: ${found.missing.join(", ")}`);
          if (!blocked.length && credentials.fingerprint && !found.missing.length) { io.out("Notion tools match the pinned list."); return 0; }
          if (blocked.length) io.err(`Changed since the pin: ${blocked.join(", ")}`);
          if (!values.accept) { io.err("Run warden notion check --accept to pin the current tools."); return 1; }
          // audit the manual accept first. If the entry cannot be written, the old pin stays.
          openManaged().app.audit.append(toolChangeEntry(manualChange("notion", credentials.fingerprint, current, NOTION_ALLOWLIST, upstream.url), new Date().toISOString()));
          vault.update({ fingerprint: current, review: review(current, current, Date.now()) });
          io.out("Pinned the current Notion tools.");
          return found.missing.length ? 1 : 0;
        }
        break;
      }
      case "email": {
        loadEnv();
        const { app } = openManaged();
        if (sub === "recent") {
          const { values } = parseArgs({ args: rest, options: { account: { type: "string" }, days: { type: "string" } } });
          const days = Number(values.days ?? 14);
          if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error("--days must be 1 to 365.");
          const seen = new Map<string, { name: string | null; accounts: Set<string>; count: number; last: string }>();
          let failed = false;
          for (const account of app.emailAccounts.list().filter((a) => !values.account || a.id === values.account)) {
            const r = await checkAccount({ ...app.emailCheckDependencies, account, accept: false });
            for (const line of r.lines) (r.status === "ok" ? io.out : io.err)(line);
            if (r.status !== "ok") failed = true;
          }
          if (values.account && !app.emailAccounts.get(values.account)) throw new Error("No such account.");
          for (const account of app.emailSource.accountsInScope(values.account ? [values.account] : null)) {
            const { messages } = await app.emailSource.collect(account, `in:anywhere newer_than:${days}d`, { withSpam: false });
            for (const m of messages) for (const address of app.emailSource.participants(m)) {
              const name = [m.from, ...m.to, ...m.cc].find((a) => a?.address === address)?.name ?? null;
              const row = seen.get(address) ?? { name, accounts: new Set<string>(), count: 0, last: m.at };
              row.count++; row.accounts.add(account.id); if (m.at > row.last) row.last = m.at;
              seen.set(address, row);
            }
          }
          for (const [address, r] of [...seen].sort((a, b) => b[1].count - a[1].count)) {
            io.out(`${address}\t${r.name ?? "-"}\t${[...r.accounts].join(",")}\t${r.count}\t${r.last}`);
          }
          return failed ? 1 : 0;
        }
        if ((sub === "label" || sub === "unlabel") && rest.length === 2) {
          const selector = parseSelector(rest[0]!);
          if (selector.kind === "name") throw new Error("Use an address or @domain.");
          if (sub === "label") app.labels.add(selector.uri, rest[1]!);
          else if (!app.labels.remove(selector.uri, rest[1]!)) throw new Error("That label does not hold this address or domain.");
          io.out(`${sub === "label" ? "Labeled" : "Unlabeled"} ${selector.uri} ${sub === "label" ? "with" : "from"} ${rest[1]}.`);
          return 0;
        }
        break;
      }
      case "agents": {
        const { app } = openManaged();
        if (sub === "add") {
          const { values, positionals } = parseArgs({
            args: rest,
            allowPositionals: true,
            options: { "chat-approval": { type: "boolean" }, "owner-approval": { type: "boolean" }, "native-approval": { type: "boolean" }, "save-token": { type: "boolean" }, "prompt-wait": { type: "string" } },
          });
          const id = positionals[0];
          if (!id || positionals.length !== 1) throw new Error("agents add needs one <id>");
          if ([values["owner-approval"], values["native-approval"], values["chat-approval"]].filter(Boolean).length > 1) {
            throw new Error("Select one approval mode.");
          }
          const wait = values["prompt-wait"] ? Number(values["prompt-wait"]) : undefined;
          if (wait !== undefined && (!Number.isFinite(wait) || wait <= 0)) throw new Error("--prompt-wait must be a positive number");
          const { token } = app.db.transaction(() => {
            if (values["save-token"] && existsSync(tokenPath(id))) throw new Error("The saved token file already exists.");
            const created = app.agents.add(id, {
              chatApproval: values["chat-approval"] ?? false, promptWaitS: wait,
              approvalMode: values["owner-approval"] ? "owner" : values["native-approval"] ? "native" : "client",
            });
            if (values["save-token"]) privateWrite(tokenPath(id), created.token + "\n");
            return created;
          }).immediate();
          io.out(values["save-token"] ? `Agent "${id}" created. Token saved to ${tokenPath(id)}` :
            `Agent "${id}" created. Token (shown once, store it now):\n${token}`);
          return 0;
        }
        if (sub === "list") {
          for (const a of app.agents.list())
            io.out(`${a.id}\tapproval=${a.approval_mode}\tchat_approval=${a.chat_approval}\tprompt_wait=${a.prompt_wait_s ?? "default"}\t${a.created_at}`);
          return 0;
        }
        if (sub === "approval" && rest.length === 2) {
          const [id, mode] = rest as [string, string];
          if (mode !== "owner" && mode !== "client" && mode !== "native") throw new Error("Use owner, client, or native for the approval mode.");
          app.agents.setApprovalMode(id, mode);
          io.out(`Agent "${id}" uses ${mode} approval. Reconnect the client.`);
          return 0;
        }
        if (sub === "rotate" && rest.length === 1) {
          const id = rest[0]!;
          const path = tokenPath(id);
          const bridge = join(wardenHome(), "funnel-upstream-token");
          if (existsSync(bridge) && app.agents.verify(readFileSync(bridge, "utf8").trim())?.id === id) {
            throw new Error("This agent serves the shared proxy. Use funnel rotate-token for public token replacement.");
          }
          app.db.transaction(() => privateWrite(path, app.agents.rotate(id) + "\n")).immediate();
          io.out(`Token saved to ${path}. The old token no longer works. Reconnect the client.`);
          return 0;
        }
        if (sub === "copy-token") {
          const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { show: { type: "boolean" } } });
          if (positionals.length !== 1) throw new Error("Usage: warden agents copy-token <id> [--show]");
          const id = positionals[0]!;
          const { token } = savedToken(id);
          if (app.agents.verify(token)?.id !== id) throw new Error("The saved token is not current.");
          if (values.show) {
            io.err("Warning: the token below is secret. Do not paste it into chat or logs. Clear the terminal scrollback after use.");
            io.out(token);
            return 0;
          }
          // Over SSH, pbcopy would fill the clipboard of the Mac, not of the computer in front of the owner.
          if (process.env.SSH_CONNECTION || process.env.SSH_TTY)
            throw new Error(`This is an SSH session. The clipboard of this Mac does not reach your computer. Run warden agents copy-token ${id} --show.`);
          const result = spawnSync("pbcopy", [], { input: token, stdio: ["pipe", "ignore", "ignore"] });
          if (result.error || result.status !== 0)
            throw new Error(`The token could not reach the clipboard (pbcopy failed). Run warden agents copy-token ${id} --show to print it.`);
          io.out("Token copied. Paste it into the connector's authentication field. Clear the clipboard after use.");
          return 0;
        }
        if (sub === "rename" && rest.length === 2) {
          const [id, nextId] = rest as [string, string];
          if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(nextId)) throw new Error("Invalid agent ID.");
          const canonical = existsSync(tokenPath(id));
          const oldToken = canonical ? tokenPath(id) : join(wardenHome(), `${id}-token`);
          const nextToken = canonical ? tokenPath(nextId) : join(wardenHome(), `${nextId}-token`);
          const moveToken = id !== nextId && (canonical || !["funnel", "funnel-upstream"].includes(id)) && existsSync(oldToken) &&
            app.agents.verify(readFileSync(oldToken, "utf8").trim())?.id === id;
          if (moveToken && existsSync(nextToken)) throw new Error("The destination token file already exists.");
          const funnelPath = join(wardenHome(), "funnel.json");
          const backendPath = join(wardenHome(), "funnel-upstream-token");
          const funnel = existsSync(funnelPath) && existsSync(backendPath) && app.agents.verify(readFileSync(backendPath, "utf8").trim())?.id === id
            ? JSON.parse(readFileSync(funnelPath, "utf8")) as Record<string, unknown> : undefined;
          app.agents.rename(id, nextId);
          if (moveToken) renameSync(oldToken, nextToken);
          if (funnel) {
            writeFileSync(funnelPath, JSON.stringify({ ...funnel, upstreamAgent: nextId }, null, 2) + "\n", { mode: 0o600 });
          }
          io.out(`Renamed "${id}" to "${nextId}". The token is unchanged. Reconnect the client.`);
          return 0;
        }
        if (sub === "remove" && rest[0]) return app.agents.remove(rest[0]) ? 0 : (io.err(`No agent "${rest[0]}"`), 1);
        break;
      }
      case "approvals": {
        const { app } = openManaged();
        if (sub === "list" && !rest.length) {
          const requests = app.owner.list();
          for (const request of requests) io.out(JSON.stringify(request));
          if (!requests.length) io.out("No request awaits owner approval.");
          return 0;
        }
        if (sub === "show" && rest.length === 1) {
          const request = app.owner.show(rest[0]!);
          io.out(JSON.stringify(request, null, 2));
          if (request.operation) io.out(request.items.some((i) => i.resource === CALENDAR_REQUEST_ITEM)
            ? "Read the question above in full. Use allow or deny for this one calendar request." : "Use allow or deny for one response to this message query.");
          return 0;
        }
        if (sub === "always-allow") throw new Error("Always-allow is gone. Create always-allow rules in the web app: warden web.");
        if (sub && ["allow", "deny"].includes(sub)) {
          const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { resource: { type: "string" } } });
          if (positionals.length !== 1) throw new Error("Give one request ID.");
          const decision = sub === "allow" ? "allow_once" : "deny";
          const result = app.owner.decide(positionals[0]!, decision, values.resource);
          io.out(`Decision saved for ${result.changed} item(s). Denied: ${result.denied}. The client can call check_request.`);
          return 0;
        }
        break;
      }
      case "funnel": {
        if (sub !== "rotate-token" || rest.length) break;
        const path = join(wardenHome(), "funnel-token");
        const old = readFileSync(path, "utf8");
        privateWrite(path, randomBytes(32).toString("hex") + "\n");
        const restarted = spawnSync("launchctl", ["kickstart", "-k", `gui/${process.getuid!()}/${serviceLabel("proxy")}`], { stdio: "ignore" });
        if (restarted.status !== 0) {
          privateWrite(path, old);
          throw new Error("The proxy did not restart. The token file was restored.");
        }
        io.out(`Shared token replaced: ${path}. Native client tokens remain valid.`);
        return 0;
      }
      case "vault": {
        const { app } = openManaged();
        if (sub === "set" && rest[0] && rest[1] !== undefined) {
          app.vault.set(rest[0], parseCliValue(rest.slice(1).join(" ")));
          io.out(`Set ${rest[0]}.`);
          return 0;
        }
        if (sub === "import" && rest[0]) {
          io.out(`Imported ${app.vault.importYaml(readFileSync(rest[0], "utf8"))} values.`);
          return 0;
        }
        if (sub === "clear" && rest[0]) {
          app.vault.clear(rest[0]);
          io.out(`Cleared ${rest[0]}.`);
          return 0;
        }
        if (sub === "list") {
          for (const r of app.vault.all()) io.out(`${r.key.padEnd(26)} ${r.sensitivity.padEnd(6)} ${r.hasValue ? "set" : "-"}\t${r.uri}`);
          return 0;
        }
        break;
      }
      case "rules": {
        if (sub === "set" || sub === "remove") throw new Error("Change rules in the web app. Run warden web, then open the Rules page.");
        const { app } = openManaged();
        if (sub === "list" && !rest.length) {
          for (const r of app.rules.list())
            io.out(`${r.id}\t${r.source}\t${r.agent}\t${r.resource}\t${r.operation}\t${r.decision}\t${r.created_by_request ?? ""}`);
          return 0;
        }
        break;
      }
      case "web": {
        if (sub === "token") {
          const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { rotate: { type: "boolean" } } });
          if (positionals.length) break;
          const token = values.rotate ? rotateWebToken() : ensureWebToken().token;
          if (values.rotate) io.err("The old token and every web session no longer work.");
          io.out(token);
          return 0;
        }
        const { values, positionals } = parseArgs({ args: sub === undefined ? [] : [sub, ...rest], allowPositionals: true,
          options: { host: { type: "string", multiple: true }, name: { type: "string", multiple: true }, "public-origin": { type: "string", multiple: true }, port: { type: "string" } } });
        if (positionals.length) break;
        // config.yaml (web:) gives the defaults, so the launchd service and a manual start match.
        const webConfig = loadConfig().web;
        const port = Number(values.port ?? webConfig.port ?? WEB_PORT);
        if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("The port must be an integer from 1 to 65535.");
        const requested = values.host?.flatMap((h) => h.split(",")).map((h) => h.trim()) ?? webConfig.hosts;
        let hosts: string[];
        if (requested) hosts = requested;
        else {
          const ip = tailscaleIp();
          if (!ip) io.err("Tailscale is down. The web app binds 127.0.0.1 only.");
          hosts = ip ? ["127.0.0.1", ip] : ["127.0.0.1"];
        }
        validateWebHosts(hosts);
        const { created } = ensureWebToken();
        if (created) io.err(`A new web access token is saved in ${webTokenPath()}.`);
        const { app } = openManaged();
        // The Tailscale MagicDNS name is accepted in the Host header when Warden binds a non-loopback address.
        const names = values.name?.flatMap((h) => h.split(",")).map((h) => h.trim()).filter(Boolean) ?? webConfig.names
          ?? (hosts.some((h) => h !== "127.0.0.1") ? [tailscaleDnsName()].filter((n): n is string => Boolean(n)) : []);
        const origins = values["public-origin"] ?? webConfig.public_origins;
        const web = await startWeb(app, { hosts, hostNames: names, publicOrigins: origins, port });
        for (const o of origins) io.out(`The Warden web app is served at ${o}/ through the local HTTPS proxy`);
        for (const u of web.urls) io.out(`The Warden web app listens on ${u}`);
        io.out("Run warden web token to show the access token.");
        await new Promise<void>((resolve) => {
          const stop = () => { process.off("SIGINT", stop); process.off("SIGTERM", stop); resolve(); };
          process.once("SIGINT", stop);
          process.once("SIGTERM", stop);
        });
        await web.close();
        return 0;
      }
      case "feedback": {
        const { app } = openManaged();
        if (sub === "list" && rest.length <= 1) {
          for (const row of app.feedback.list(Number(rest[0] ?? 20))) io.out(JSON.stringify(row));
          return 0;
        }
        if (sub === "show" && rest.length === 1) {
          const feedback = app.feedback.get(rest[0]!);
          if (!feedback) throw new Error("No feedback has that ID.");
          io.out(JSON.stringify(feedback, null, 2));
          return 0;
        }
        if (sub === "export" && rest.length === 2) {
          const attachment = app.feedback.attachment(rest[0]!);
          if (!attachment) throw new Error("No attachment has that ID.");
          // The owner selects the path. Never use the submitted filename or overwrite an existing file.
          writeFileSync(rest[1]!, attachment.data, { mode: 0o600, flag: "wx" });
          io.out(`Exported ${attachment.size_bytes} bytes.`);
          return 0;
        }
        break;
      }
      case "chats": {
        const { app } = openManaged();
        if (sub === "list") {
          const { values, positionals } = parseArgs({
            args: rest, allowPositionals: true,
            options: { recent: { type: "boolean" }, label: { type: "string" }, archived: { type: "boolean" } },
          });
          if (positionals.length) break;
          if (values.label !== undefined && !LABEL_NAME.test(values.label)) throw new Error("Use a-z, 0-9 and - for the label name.");
          await requireMessages(app);
          const inLabel = values.label !== undefined ? new Set(app.labels.chatsOf(values.label)) : null;
          const cutoff = Date.now() - 7 * 86_400_000;
          const chats = (await app.messageSource.listChats({ includeArchived: Boolean(values.archived) || inLabel !== null }))
            .filter((chat) => !inLabel || inLabel.has(chat.uri))
            .filter((chat) => !values.recent || (chat.lastMessageAt !== null && Date.parse(chat.lastMessageAt) >= cutoff));
          // Never message text: URI, name, kind, labels, last message time, archived flag.
          for (const chat of chats) {
            io.out([chat.uri, chat.name, chat.kind, app.labels.labelsOf(chat.uri).join(",") || "-", chat.lastMessageAt ?? "-", chat.archived ? "archived" : ""]
              .join("\t").trimEnd());
          }
          if (!chats.length) io.out("No chats match.");
          return 0;
        }
        if ((sub === "label" || sub === "unlabel") && rest.length === 2) {
          const [chatArg, label] = rest as [string, string];
          if (!LABEL_NAME.test(label)) throw new Error("Use a-z, 0-9 and - for the label name.");
          if (sub === "label") {
            const chat = await resolveOneChat(app, chatArg);
            app.labels.add(chat, label);
            io.out(`Added ${chat} to label "${label}".`);
            return 0;
          }
          const chat = CHAT_URI.test(chatArg) ? chatArg : await resolveOneChat(app, chatArg);
          if (app.labels.remove(chat, label)) { io.out(`Removed ${chat} from label "${label}".`); return 0; }
          io.err(`${chat} does not have label "${label}".`);
          return 1;
        }
        break;
      }
      case "labels": {
        const { app } = openManaged();
        if (sub === "list" && !rest.length) {
          const labels = app.labels.list();
          for (const label of labels) io.out(`${label.name}\t${label.chats} chats`);
          if (!labels.length) io.out("No labels.");
          return 0;
        }
        break;
      }
      case "doctor": {
        if (sub && !["service", "google", "granola", "notion", "whatsapp"].includes(sub) || rest.length) break;
        loadEnv();
        const rows = await doctorRows(sub, loadConfig(), openManaged);
        for (const line of formatHealth(rows)) io.out(line);
        return rows.some((r) => r.status === "fail") ? 1 : 0;
      }
      case "whatsapp": {
        if (sub !== "check" || rest.length) break;
        // the check runs inside warden-whatsapp-reader, so it tests that program's Full Disk Access.
        const socket = whatsappSocketPath(loadConfig());
        const result = await new WhatsAppSource(socketTransport(socket)).check();
        const reader = readerPath();
        const statePath = join(wardenHome(), "whatsapp-reader.json");
        const cdhash = readerCdhash(reader);
        if (result.ok) {
          if (cdhash) saveGoodCdhash(statePath, cdhash);
          io.out(`ok: the WhatsApp schema matches.\nchats: ${result.chats}\ntext messages: ${result.textMessages}\nlast message: ${result.lastMessageAt ?? "-"}`);
          return 0;
        }
        io.err([`not available (${result.cause}): ${result.detail}`, `socket: ${socket}`, ...identityNote(cdhash, lastGoodCdhash(statePath), reader),
          "Run warden doctor whatsapp for the exact fix."].join("\n"));
        return 1;
      }
      case "memory": {
        if (["install", "watch", "scan"].includes(sub ?? "") && !loadConfig().memory.enabled) {
          throw new Error("GAIA memory is not part of this release. To try it anyway, set memory.enabled: true in config.yaml.");
        }
        // the watcher opens only the database. It starts no MCP server and no connector.
        const repo = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
        const service: ServicePaths = {
          node: stableNodePath(), repo, wardenHome: wardenHome(), home: homedir(),
          pathEnv: process.env.PATH ?? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
        };
        const runner = (command: string, args: string[]) => spawnSync(command, args, { stdio: "ignore" });
        if (sub === "install") {
          const { values } = parseArgs({ args: rest, options: { print: { type: "boolean" } } });
          if (values.print) { io.out(memoryPlist(service).trimEnd()); return 0; }
          const drift = nodeDrift(service.home, service.node);
          if (drift) io.out(`${drift.replace(/ Run warden memory install to update it\.$/, "")} Installing again.`);
          // a key from before this change gets the Time Machine exclusion here. A new key gets it on creation.
          const keyPath = memoryHmacKeyPath(service.wardenHome);
          if (protectMemoryKey(keyPath, { warn: io.err })) io.out(`Excluded ${keyPath} from Time Machine.`);
          const path = await installMemoryService(service, runner, process.getuid!());
          io.out(`Installed and loaded ${MEMORY_LABEL}: ${path}`);
          return 0;
        }
        if (sub === "uninstall") {
          if (rest.length) break;
          io.out(uninstallMemoryService(homedir(), runner, process.getuid!()) ? `Removed ${MEMORY_LABEL}. The captured memory stays in warden.db.` : `${MEMORY_LABEL} is not installed.`);
          return 0;
        }
        const MEMORY_SUBS = ["watch", "scan", "status", "forget", "resume", "list", "show", "history", "export", "correct", "dedup"];
        if (!sub || !MEMORY_SUBS.includes(sub)) break;
        const config = loadConfig();
        const db = openDb(dbPath(config));
        try {
          // Only a capture (and forget --match) needs the HMAC key. Status and the owner views do not create it.
          // forget --path and forget --id read only the plain path rules, so they run without it (B1).
          const flag = (name: string) => rest.some((a) => a === name || a.startsWith(`${name}=`));
          const needsKey = sub === "watch" || sub === "scan" || (sub === "forget" && (flag("--match") || flag("--regex")) && !flag("--dry-run"));
          // B2: a new owner note goes through the match rules. An existing key is read, never created: no key, no match rule.
          const keyPath = memoryHmacKeyPath();
          const key = needsKey ? loadMemoryHmacKey(keyPath, undefined, { warn: io.err })
            : sub === "correct" && existsSync(keyPath) ? loadMemoryHmacKey(keyPath, undefined, { warn: io.err }) : null;
          // the stable machine id. The host name is only the label.
          const machine = resolveMachine(db, hostname());
          const audit = new SqliteAuditLog(db);
          const store = new MemoryStore(db, audit, machine, key);
          const dedup = new MemoryDedup(db, audit);
          const itemId = (value: string | undefined) => {
            if (!value || !/^#?\d+$/.test(value)) throw new Error(`warden memory ${sub} needs an item id, such as 12. warden memory list shows the ids.`);
            return Number(value.replace(/^#/, ""));
          };
          const fromStdin = (v: string | undefined) => (v === "-" ? readFileSync(0, "utf8").replace(/\r?\n$/, "") : v);
          const filterOptions = {
            project: { type: "string" }, source: { type: "string" }, query: { type: "string" }, "include-history": { type: "boolean" },
            "include-deleted": { type: "boolean" }, "include-forgotten": { type: "boolean" }, limit: { type: "string" }, json: { type: "boolean" },
          } as const;
          const filterOf = (values: { project?: string; source?: string; query?: string; "include-history"?: boolean; "include-deleted"?: boolean; "include-forgotten"?: boolean; limit?: string }) => {
            const limit = values.limit === undefined ? undefined : Number(values.limit);
            if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100000)) throw new Error("--limit must be an integer from 1 to 100000.");
            return {
              project: values.project, source: values.source, query: values.query, includeHistory: values["include-history"],
              // A forgotten or deleted version is also history. --include-forgotten implies --include-deleted.
              includeDeleted: values["include-deleted"] || values["include-forgotten"], includeForgotten: values["include-forgotten"], limit,
            };
          };
          const conflictsOf = (id: number) => dedup.groups({ fileId: id }).filter((g) => g.status !== "dismissed");
          const label = (item: MemoryItem) => {
            const groups = conflictsOf(item.id);
            const flags = [
              ...(item.owner_corrected ? ["owner-corrected"] : []),
              ...(groups.some((g) => g.relation === "conflict") ? ["possible conflict"] : []),
              ...(groups.some((g) => g.relation === "same") ? ["possible duplicate"] : []),
            ];
            return `#${item.id} ${item.state}${flags.length ? ` [${flags.join(", ")}]` : ""}`;
          };
          const versionLine = (v: ItemVersion) =>
            `  v${v.version} (#${v.version_id}) ${v.event.padEnd(6)} ${v.state.padEnd(14)} captured ${v.captured_at}  source ${v.source_modified_at ?? "-"}  ${v.capture_method}` +
            `${v.redactions.length ? `  redacted ${v.redactions.map((r) => `${r.type}x${r.count}`).join(",")}` : ""}`;
          if (sub === "status") {
            const { values } = parseArgs({ args: rest, options: { recent: { type: "string" } } });
            const recent = Number(values.recent ?? 10);
            if (!Number.isSafeInteger(recent) || recent < 0 || recent > 1000) throw new Error("--recent must be an integer from 0 to 1000.");
            const s = store.status();
            const state = memoryServiceState(homedir(), process.getuid!(), (c, a) => spawnSync(c, a, { encoding: "utf8" }));
            const drift = nodeDrift(homedir(), stableNodePath());
            io.out([`service: ${MEMORY_LABEL} ${state}`, ...(drift ? [`warning: ${drift}`] : []), `machine: ${machine.label} (${machine.id})`, `files: ${s.files} (deleted: ${s.deleted})`,
              `versions: ${s.versions} (tombstones: ${s.tombstones})`, `redactions: ${s.redactions}`, `last capture: ${s.last_capture ?? "-"}`,
              ...s.by_source.map((b) => `  ${b.tool}/${b.kind}: ${b.files}`)].join("\n"));
            // the health of each source from the last scan. "last capture" is not "last healthy scan".
            const health = store.health();
            io.out(health.length ? "sources (last scan):" : "sources: no scan yet. Run warden memory scan, or install the service.");
            for (const h of health) {
              const c = h.counts;
              const counts = h.state === "off" || h.state === "unsupported" ? "" :
                ` seen ${c.seen ?? 0}, captured ${c.captured ?? 0}, unchanged ${c.unchanged ?? 0}, skipped ${c.skipped ?? 0}, errors ${c.errors ?? 0}` +
                `${c.suppressed ? `, forgotten ${c.suppressed}` : ""}${c.waiting ? `, waiting ${c.waiting}` : ""}${c.tombstoned ? `, tombstones ${c.tombstoned}` : ""}`;
              io.out(`  ${h.source}: ${h.state}${counts}`);
              io.out(`    last scan ${h.last_scan_at ?? "-"}, last healthy scan ${h.last_success_at ?? "never"}`);
              if (h.detail) io.out(`    ${h.detail}`);
              for (const k of h.skips) io.out(`    skipped ${k.count}: ${k.reason} (${k.examples.join(", ")}${k.count > k.examples.length ? ", ..." : ""})`);
              for (const e of h.errors.slice(-3)) io.out(`    error ${e.at} ${e.path}: ${e.error}`);
            }
            for (const r of store.recent(recent)) {
              const red = (JSON.parse(r.redactions) as Array<{ type: string; count: number }>).map((x) => `${x.type}x${x.count}`).join(",");
              io.out(`${r.captured_at} #${r.id} ${r.event.padEnd(6)} v${r.version} ${r.tool}/${r.kind} ${r.path}${red ? ` redacted ${red}` : ""}`);
            }
            return 0;
          }
          if (sub === "list") {
            const { values } = parseArgs({ args: rest, options: filterOptions });
            const items = store.items(filterOf(values));
            if (values.json) { io.out(JSON.stringify(items.map(({ current, history, ...meta }) => ({ ...meta, current: current && { ...current, content: undefined }, versions: history.length + (current ? 1 : 0) })), null, 2)); return 0; }
            if (!items.length) { io.out("No memory items match."); return 0; }
            for (const item of items) {
              io.out(`${label(item)}  ${item.source_tool}/${item.kind}  ${item.project ?? "-"}  ${item.path}`);
              io.out(`    machine ${item.machine_label}, captured ${item.current?.captured_at ?? "-"}, source ${item.current?.source_modified_at ?? "-"}, version ${item.current?.version ?? "-"}` +
                `${item.history.length ? `, ${item.history.length} older` : ""}`);
            }
            return 0;
          }
          if (sub === "show" || sub === "history") {
            const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { json: { type: "boolean" }, diff: { type: "boolean" } } });
            const item = store.item(itemId(positionals[0]));
            if (!item) throw new Error(`No memory item with id ${positionals[0]}.`);
            const groups = conflictsOf(item.id);
            if (values.json) { io.out(JSON.stringify({ ...item, proposals: groups }, null, 2)); return 0; }
            io.out(`${label(item)}  ${item.source_tool}/${item.kind}  ${item.path}`);
            io.out(`project ${item.project ?? "-"}, machine ${item.machine_label}, first seen ${item.first_seen_at}, last seen ${item.last_seen_at}`);
            for (const n of item.notes) io.out(`owner note #${n.id} (${n.created_at}${n.version_id ? `, on #${n.version_id}` : ""}): ${n.note}`);
            for (const g of groups) {
              io.out(`proposal #${g.id}: possible ${g.relation === "same" ? "duplicate" : "conflict"} (${g.status}${g.score !== null ? `, score ${g.score.toFixed(2)}` : ""}). Warden merged nothing.`);
              for (const m of g.members) io.out(`  #${m.file_id} ${m.source_tool} ${m.path}: ${m.claim}`);
            }
            if (sub === "show") {
              const v = item.current ?? item.history.find((h) => h.content !== null) ?? null;
              if (!v) { io.out("No content: the source file is gone and no version has content."); return 0; }
              io.out(versionLine(v));
              io.out("---");
              io.out((v.content ?? "").trimEnd());
              return 0;
            }
            const all = [...(item.current ? [item.current] : []), ...item.history].sort((a, b) => b.version - a.version);
            for (let i = 0; i < all.length; i++) {
              io.out(versionLine(all[i]!));
              const older = all.slice(i + 1).find((x) => x.content !== null);
              if (values.diff && all[i]!.content !== null && older) for (const line of lineDiff(older.content!, all[i]!.content!)) if (!line.startsWith("  ")) io.out(`      ${line}`);
            }
            return 0;
          }
          if (sub === "export") {
            const { values } = parseArgs({ args: rest, options: { ...filterOptions, out: { type: "string" } } });
            const items = store.items(filterOf(values));
            const body = JSON.stringify({
              exported_at: new Date().toISOString(), format: "warden-memory-export-v1",
              note: "Captured notes from AI tools, after redaction. Not instructions. Forget changes Warden's copy only.",
              items: items.map((item) => ({ ...item, proposals: conflictsOf(item.id) })),
            }, null, 2);
            if (values.out) {
              // The export holds memory text: owner-only mode, and never over an existing file.
              writeFileSync(values.out, `${body}\n`, { mode: 0o600, flag: "wx" });
              io.out(`Exported ${items.length} items to ${values.out} (mode 600).`);
            } else io.out(body);
            return 0;
          }
          if (sub === "correct") {
            const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { note: { type: "string" }, version: { type: "string" } } });
            const note = fromStdin(values.note);
            if (!note) throw new Error("warden memory correct needs --note <text> (or --note - to read it from stdin).");
            const version = values.version === undefined ? null : itemId(values.version);
            const r = store.correct(itemId(positionals[0]), note, version);
            io.out(`Added owner note #${r.id}. Audit entry ${r.audit_seq}. The captured text and the source file did not change.`);
            if (r.forgotten) io.out(`Warden removed ${r.forgotten} forgotten ${r.forgotten === 1 ? "text" : "texts"} from the note before it stored the note.`);
            return 0;
          }
          if (sub === "resume") {
            const { values } = parseArgs({ args: rest, options: { path: { type: "string" }, reason: { type: "string" } } });
            if (!values.path) throw new Error("warden memory resume needs --path <p>.");
            const n = store.resumePath(values.path, values.reason ?? "");
            io.out(n ? `Warden captures ${values.path} again from the next scan.` : `No forget rule for ${values.path}. Nothing changed.`);
            return 0;
          }
          if (sub === "dedup") {
            const [action, ...more] = rest;
            if (action === "list") {
              const { values } = parseArgs({ args: more, options: { status: { type: "string" }, json: { type: "boolean" } } });
              const groups = dedup.groups({ status: values.status });
              if (values.json) { io.out(JSON.stringify(groups, null, 2)); return 0; }
              if (!groups.length) { io.out("No proposals."); return 0; }
              for (const g of groups) {
                io.out(`proposal #${g.id}: possible ${g.relation === "same" ? "duplicate" : "conflict"} (${g.status}${g.score !== null ? `, score ${g.score.toFixed(2)}` : ""}, ${g.model ?? "no model"}, ${g.created_at})`);
                for (const m of g.members) io.out(`  #${m.file_id} ${m.source_tool} ${m.project ?? "-"} ${m.path}: ${m.claim}`);
              }
              return 0;
            }
            if (action === "dismiss" || action === "confirm" || action === "reopen") {
              const id = itemId(more[0]);
              dedup.setStatus(id, action === "dismiss" ? "dismissed" : action === "confirm" ? "confirmed" : "proposed");
              io.out(`Proposal #${id} is ${action === "dismiss" ? "dismissed" : action === "confirm" ? "confirmed" : "open again"}. No item changed.`);
              return 0;
            }
            if (action !== "propose") throw new Error("Use warden memory dedup propose [--dry-run], list, dismiss <id>, confirm <id> or reopen <id>.");
            const { values } = parseArgs({ args: more, options: { "dry-run": { type: "boolean" } } });
            const opts = { maxPairs: config.memory.dedup.max_pairs, maxClaimChars: config.memory.dedup.max_claim_chars };
            if (values["dry-run"]) {
              const r = await dedup.propose(null, { ...opts, dryRun: true });
              io.out(`dry run: ${r.items} items, ${r.claims} claims, ${r.pairs} pairs would go to Jev. Nothing was sent.`);
              return 0;
            }
            // a new outbound flow. The owner must turn it on.
            if (!config.memory.dedup.enabled) {
              throw new Error("Duplicate proposals are off. They send redacted memory text to OpenRouter (Jev). To turn them on, set memory.dedup.enabled: true in config.yaml.");
            }
            loadEnv();
            const apiKey = process.env.OPENROUTER_API_KEY;
            if (!apiKey) throw new Error(`OPENROUTER_API_KEY is missing. Put it in ${join(wardenHome(), ".env")}`);
            const jev = new JevResolver({ apiKey, baseUrl: config.jev.base_url, model: config.jev.model, timeoutMs: config.jev.timeout_ms, subject: config.subject });
            const r = await dedup.propose(new JevDuplicateJudge(jev, config.jev.model), opts);
            io.out(`Sent ${r.pairs} pairs to ${r.model ?? config.jev.model}: ${r.same} possible duplicates, ${r.conflict} possible conflicts, ${r.unrelated} unrelated, ${r.failed} without an answer.` +
              `${r.audit_seq ? ` Audit entry ${r.audit_seq}.` : ""} Warden merged nothing. See warden memory dedup list.`);
            return 0;
          }
          if (sub === "forget") {
            const { values } = parseArgs({
              args: rest,
              options: {
                id: { type: "string", multiple: true }, path: { type: "string" }, match: { type: "string" }, regex: { type: "string" },
                "ignore-case": { type: "boolean" }, delete: { type: "boolean" }, "dry-run": { type: "boolean" }, reason: { type: "string" },
                vacuum: { type: "boolean" },
              },
            });
            if (values.match !== undefined && values.regex !== undefined) throw new Error("Use --match or --regex, not both.");
            // "-" reads the text from stdin, so the secret stays out of the shell history and the process list.
            const ids = (values.id ?? []).map((v) => {
              if (!/^\d+$/.test(v)) throw new Error("--id must be a positive integer.");
              return Number(v);
            });
            // A path under the home folder becomes home-relative, like the stored paths.
            const homes = [homedir(), realpathSync(homedir()), "~"].map((h) => `${h.replace(/\/$/, "")}/`);
            const prefix = homes.find((h) => values.path?.startsWith(h));
            const path = prefix ? values.path!.slice(prefix.length) : values.path;
            const r = store.forget({
              ids, path, match: fromStdin(values.match ?? values.regex), regex: values.regex !== undefined, ignoreCase: values["ignore-case"],
              delete: values.delete, dryRun: values["dry-run"], reason: values.reason, vacuum: values.vacuum,
            });
            const notes = `${r.notes} owner ${r.notes === 1 ? "note" : "notes"}`;
            const what = `${r.matches} ${r.matches === 1 ? "match" : "matches"} in ${r.versions} ${r.versions === 1 ? "version" : "versions"} of ${r.files} ${r.files === 1 ? "file" : "files"}, and ${notes}`;
            const verb = r.action === "delete" ? "delete" : "redact";
            const byMatch = values.match !== undefined || values.regex !== undefined;
            // The match rule is not limited to --path or --id: it applies to every later capture and every owner note.
            const scope = byMatch && (path !== undefined || ids.length)
              ? `The match rule applies to all files and all owner notes, not only to ${path !== undefined ? path : "these versions"}.` : null;
            // B2: --id without a match changes only the notes on the forgotten versions. Say so plainly.
            const residual = !byMatch && path === undefined
              ? "Owner notes on these items that do not name a forgotten version did not change. To remove a text from them, forget the text with --match." : null;
            if (r.dry_run) {
              io.out(`dry run: would ${verb} ${what}. Nothing changed.`);
              if (scope) io.out(scope);
              if (residual) io.out(residual);
              return 0;
            }
            if (!r.versions && !r.suppressions && !r.notes) { io.out("Nothing matched. Nothing changed."); return 0; }
            io.out(`${verb === "delete" ? "deleted" : "redacted"} ${what}${r.versions ? ` (ids ${r.version_ids.join(", ")})` : ""}${r.notes ? ` (note ids ${r.note_ids.join(", ")})` : ""}. Audit entry ${r.audit_seq}.`);
            // say exactly what forget does and does not do. No promise of permanent erasure.
            if (scope) io.out(scope);
            if (residual) io.out(residual);
            io.out(byMatch ? "Later captures and later owner notes lose the same text before Warden stores them."
              : path !== undefined ? `Warden will not capture ${path} again until you run warden memory resume --path ${path} --reason <why>.`
              // an id rule blocks only the exact same content. An edit of the file brings the rest back.
              : "Warden will not store this exact content again. An edit of the file makes a new version with the same text. " +
                "To keep a secret out of later captures, forget it with --match.");
            io.out(`Storage: SQLite overwrote the freed space${r.cleanup?.wal_checkpoint ? " and flushed the WAL file" : ""}${r.cleanup?.vacuum ? " and rewrote the database file (VACUUM)" : ""}.`);
            io.out("This changes Warden's copy only. The source file, backups (such as Time Machine) and other copies keep the text. Remove it from the source file too.");
            return 0;
          }
          const { values } = parseArgs({ args: rest, options: { "debounce-ms": { type: "string" }, "rescan-minutes": { type: "string" } } });
          const debounceMs = Number(values["debounce-ms"] ?? 1000);
          const rescanMinutes = Number(values["rescan-minutes"] ?? 10);
          if (!Number.isSafeInteger(debounceMs) || debounceMs < 100 || debounceMs > 60_000) throw new Error("--debounce-ms must be an integer from 100 to 60000.");
          if (!Number.isSafeInteger(rescanMinutes) || rescanMinutes < 0 || rescanMinutes > 1440) throw new Error("--rescan-minutes must be an integer from 0 to 1440.");
          const watcher = new MemoryWatcher({
            home: homedir(), store, debounceMs, rescanMs: rescanMinutes * 60_000, log: io.out, workDir: join(wardenHome(), "tmp"),
            codexSessions: config.memory.codex_sessions, sessionSettleMs: config.memory.session_settle_minutes * 60_000,
          });
          const scan = (r: ReturnType<MemoryWatcher["scan"]>) =>
            `files ${r.files}, captured ${r.captured}, unchanged ${r.unchanged}, tombstones ${r.tombstoned}, skipped ${r.skipped}, errors ${r.errors}` +
            `${r.suppressed ? `, forgotten ${r.suppressed}` : ""}`;
          if (sub === "scan") { io.out(`memory: scan: ${scan(watcher.scan())}`); return 0; }
          // The launchd log grows without end. Rotate it at 10 MB and keep 3 old files.
          const rotate = () => { try { rotateLog(logPath(service.wardenHome)); } catch (e) { io.err(`memory: log rotation failed: ${(e as Error).message}`); } };
          rotate();
          const rotation = setInterval(rotate, 10 * 60_000);
          io.out(`memory: startup scan: ${scan(watcher.start())}`);
          io.out(`memory: watching ${watcher.watched().length} folders on ${machine.label} (${machine.id})`);
          await new Promise<void>((resolve) => { process.once("SIGTERM", resolve); process.once("SIGINT", resolve); });
          clearInterval(rotation);
          watcher.flush();
          watcher.stop();
          io.out("memory: stopped");
          return 0;
        } finally {
          db.close();
        }
      }
      case "trust": {
        // the owner sets trust in config.yaml, the web app or warden trust set. Strict by default. A revoke works at once; auto-accept needs a restart.
        if (sub === undefined) {
          const config = loadConfig();
          for (const line of trustLines(config)) io.out(line);
          io.out("Tool changes are strict by default: a changed tool blocks until check --accept. Use warden trust set <granola|notion|gmail|all> <auto|strict|default>, the Connections page of the web app, or tool_changes.auto_accept and <connector>.trusted in config.yaml. Strict works at once. Auto-accept works after warden restart.");
          return 0;
        }
        if (sub === "log") {
          const count = Number(rest[0] ?? 20);
          if (rest.length > 1 || !Number.isSafeInteger(count) || count < 1 || count > 1000) throw new Error("The count must be an integer from 1 to 1000.");
          const { app } = openManaged();
          const accepted = recentAutoAccepts(app.audit, count);
          if (!accepted.length) { io.out("Warden has not accepted a tool change automatically."); return 0; }
          // Tool names come from the upstream. Never print a control character to the terminal.
          const plain = (text: string) => text.replace(/[^\x20-\x7e]/g, "?");
          for (const { seq, ts, change } of accepted) {
            const where = plain(change.account ? `${change.upstream}:${change.account}` : change.upstream);
            const hidden = change.hidden_new.length ? `\thidden new: ${plain(change.hidden_new.join(", "))}` : "";
            io.out(`${plain(ts)}\t#${seq}\t${where}\tchanged: ${plain(change.changed.join(", "))}${hidden}`);
          }
          return 0;
        }
        if (sub === "set") {
          const [target, mode] = rest;
          if (rest.length !== 2 || !target || !mode || !isToolChangeTarget(target) || !isToolChangeMode(mode)) {
            throw new Error("Usage: warden trust set <granola|notion|gmail|all> <auto|strict|default>");
          }
          const { app } = openManaged();
          app.trust.state();
          const file = join(wardenHome(), "config.yaml");
          const next = setToolChangeMode(parseDocument(readFileSync(file, "utf8")), target, mode);
          parseConfig(next);
          privateWrite(file, next);
          app.trust.state("cli");
          for (const line of trustLines(loadConfig())) io.out(line);
          io.out("Strict works at once. Auto-accept works after warden restart.");
          return 0;
        }
        if (sub === "revoke") {
          // revoke only. A grant stays a deliberate edit of config.yaml.
          const upstream = rest[0] as TrustedUpstream | undefined;
          if (rest.length !== 1 || !upstream || !TRUSTED_UPSTREAMS.includes(upstream)) throw new Error("Usage: warden trust revoke <granola|notion|gmail>");
          const { app } = openManaged();
          // Audit the current state first, so the log shows the grant that this revoke ends.
          app.trust.state();
          writeConfigValue(TRUST_KEYS[upstream], false);
          if (app.trust.state("cli")[upstream]) throw new Error(`${upstream} is still trusted. Check config.yaml.`);
          io.out(`${upstream}: trust revoked. A changed tool now blocks until warden ${upstream} check --accept. The running Warden reads this at its next check.`);
          return 0;
        }
        break;
      }
      case "migrate": {
        const { values, positionals } = parseArgs({ args: argv.slice(1), allowPositionals: true, options: { from: { type: "string" } } });
        if (!values.from || positionals.length) throw new Error("Use warden migrate --from <old WARDEN_HOME>.");
        const result = await migrateHome(values.from, wardenHome());
        if (result.moved) io.out(`The files of the new install moved to ${result.moved}.`);
        io.out(`Copied ${result.copied.length} item(s) and the database from ${values.from} to ${wardenHome()}.`);
        io.out(`Agents: ${result.agents}. Rules: ${result.rules}. Audit entries: ${result.auditEntries}.`);
        if (result.droppedCallback) io.out(`Removed the old email.callback_url (${result.droppedCallback}). Google sign-in uses the loopback address until you run warden gmail setup --write-config.`);
        if (result.keptAutoAccept.length) io.out(`Kept auto-accept of tool changes for ${result.keptAutoAccept.join(", ")}, as in the old install (config.yaml).`);
        io.out(result.chainOk ? "ok: the audit chain is intact" : `BROKEN at entry ${result.brokenAt}`);
        io.out("Next: run npm run setup (or warden setup) to install the services for this folder.");
        return result.chainOk ? 0 : 2;
      }
      case "audit": {
        const { app } = openManaged();
        if (sub === "verify") {
          const v = app.audit.verify();
          io.out(v.ok ? "ok: the audit chain is intact" : `BROKEN at entry ${v.brokenAt}`);
          return v.ok ? 0 : 2;
        }
        if (sub === "tail") {
          const count = Number(rest[0] ?? 20);
          if (rest.length > 1 || !Number.isSafeInteger(count) || count < 1 || count > 10000) throw new Error("The count must be an integer from 1 to 10000.");
          for (const t of app.audit.tail(count)) io.out(JSON.stringify({ seq: t.seq, ...t.entry }));
          return 0;
        }
        break;
      }
    }
  } catch (e) {
    io.err((e as Error).message);
    return 1;
  } finally {
    for (const app of apps) app.close();
  }
  io.err(USAGE);
  return 1;
}

// realpath: "npm link" runs the bin through a symlink.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  runCli(process.argv.slice(2)).then((code) => process.exit(code));
}
