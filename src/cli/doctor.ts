/** warden doctor: the health of each source and the one command that fixes it. */
import { existsSync } from "node:fs";
import { platform, userInfo } from "node:os";
import { loadConfig, loadEnv, serviceLabel, type Config } from "../config.js";
import { openDiagnosticDb } from "../db.js";
import { READER_CHECK_TIMEOUT_MS, checkReader, formatHealth, readFdaGrant, servicePid, waitsInOpen, whatsappHealth, type Health } from "../doctor.js";
import { calendarAccessOf, driveAccessOf, gmailAccessOf, googleClient, type TokenSet } from "../google/oauth.js";
import { staleCallbackUrl } from "../google/redirect.js";
import { TokenStore } from "../google/tokens.js";
import { BeeperVault } from "../beeper/credentials.js";
import { beeperStatus, type BeeperStatus } from "../beeper/manage.js";
import { PURPOSE_CHECK_WORDS, type PurposeCheckReason } from "../resolver/purpose-check.js";
import { beeperRecord } from "../runtime/disconnect.js";
import { readPurposeCheck } from "../runtime/purpose-check-file.js";
import { GranolaVault } from "../granola/credentials.js";
import { SuperlistVault } from "../superlist/credentials.js";
import { LIST_EMAIL_ACCOUNTS, type EmailAccountRow } from "../messages/email/accounts.js";
import { WhatsAppSource, socketTransport } from "../messages/whatsapp.js";
import { NotionVault } from "../notion/credentials.js";
import { paths } from "../setup/paths.js";
import { lingerEnabled, systemdActivity, systemdOwnership } from "../setup/services.js";
import { readGranolaStatus, readNotionStatus, type GranolaStatus, type NotionStatus, type SuperlistStatus } from "../tenant-context.js";
import { WARDEN_VERSION } from "../version.js";
import { countHealth, renderFixGuide, renderHealth, worst } from "./health-view.js";
import { UNKNOWN, type Command } from "./shared.js";
import { createUi, spinner } from "./ui.js";

export const doctor: Command = async (first, more, { io, openManaged }) => {
  const words = [...(first === undefined ? [] : [first]), ...more];
  const json = words.includes("--json");
  const fix = words.includes("--fix");
  const [sub, ...rest] = words.filter((w) => w !== "--json" && w !== "--fix");
  if (sub && !["service", "google", "granola", "notion", "superlist", "beeper", "whatsapp"].includes(sub) || rest.length) return UNKNOWN;
  loadEnv();
  const ui = io.ui?.tty ? io.ui : createUi({ stream: { write() {} }, env: { ...process.env, NO_COLOR: "1" } });
  const busy = json ? undefined : spinner(ui, "Checking Warden...");
  let rows: Health[];
  let notChecked = false;
  try {
    const config = loadConfig();
    rows = await doctorRows(sub, config, fix ? () => ({ app: readOnlyChecks(config) }) : openManaged);
    // Only the full report has this row. The setup checks use doctorRows and do not change.
    if (!sub) {
      const row = purposeCheckHealth();
      if (row) rows.splice(rows.findLastIndex((r) => r.source === "warden" || r.source === "linger") + 1, 0, row);
      else notChecked = true;
    }
  } finally { busy?.stop(); }
  if (json) io.out(JSON.stringify({ status: worst(rows), counts: countHealth(rows), checks: rows.map(({ source, status, detail, fix }) => ({ source, status, detail, ...(fix ? { fix } : {}) })) }, null, 2));
  else {
    const lines = fix ? renderFixGuide(ui, rows) : ui.tty ? renderHealth(ui, rows, { version: WARDEN_VERSION }) : formatHealth(rows);
    for (const line of lines) io.out(line);
    if (notChecked && !fix) io.out(`${ui.tty ? "  " : ""}The purpose check: no check has run yet.`);
  }
  return rows.some((r) => r.status === "fail") ? 1 : 0;
};

interface Checks {
  emailAccounts: { list(): EmailAccountRow[] | Promise<EmailAccountRow[]> };
  granolaStatus(): GranolaStatus;
  notionStatus(): NotionStatus;
  superlistStatus(): SuperlistStatus;
}

// Normal app startup can migrate the database, seed the catalog and remove stale jobs.
function readOnlyChecks(config: Config): Checks {
  return {
    emailAccounts: {
      async list() {
        const db = await openDiagnosticDb(paths.db(config));
        if (!db) return [];
        try { return db.prepare(LIST_EMAIL_ACCOUNTS).all() as unknown as EmailAccountRow[]; } finally { db.close(); }
      },
    },
    granolaStatus: () => readGranolaStatus(() => new GranolaVault(paths.upstreamDir("granola")).load({ readOnly: true })),
    notionStatus: () => readNotionStatus(() => new NotionVault(paths.upstreamDir("notion")).load({ readOnly: true }), () => 0),
    superlistStatus: () => readGranolaStatus(() => new SuperlistVault(paths.upstreamDir("superlist")).load({ readOnly: true })),
  };
}

/** The database knows which connections started and ended. An absent database knows none. A database that Warden cannot read gives "unreadable" with a problem. */
async function readBeeperStatus(config: Config): Promise<BeeperStatus> {
  let db: Awaited<ReturnType<typeof openDiagnosticDb>>;
  let failed: unknown;
  try { db = await openDiagnosticDb(paths.db(config)); } catch (error) { failed = error; }
  try {
    return beeperStatus(new BeeperVault(paths.upstreamDir("beeper"), undefined, (connection) => {
      if (failed) throw failed;
      return db ? beeperRecord(db, connection) : "unknown";
    }));
  } finally { db?.close(); }
}

function serverHealth(): Health {
  const label = serviceLabel("server");
  const stopped: Health = { source: "warden", status: "fail", detail: "the server does not run", fix: "warden service start" };
  if (platform() !== "linux") {
    const pid = servicePid(label);
    return pid ? { source: "warden", status: "ok", detail: `the server runs (pid ${pid})` } : stopped;
  }

  const owner = systemdOwnership(label, paths.home());
  if (owner === "free") return { source: "warden", status: "fail", detail: `${label}.service is not installed`, fix: "warden setup" };
  if (owner === "other") return { source: "warden", status: "fail", detail: `${label}.service belongs to another Warden install`,
    fix: "check WARDEN_HOME and WARDEN_SERVICE_PREFIX" };
  switch (systemdActivity(label)) {
    case "active": return { source: "warden", status: "ok", detail: "the server runs" };
    case "inactive": return stopped;
    case "unknown": return { source: "warden", status: "fail", detail: `cannot check ${label}.service`, fix: "warden service status" };
  }
}

const time = (iso: string): string =>
  new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }).replace(/[\u00a0\u202f]/g, " ");

function purposeCheckFix(reason: PurposeCheckReason): string {
  switch (reason) {
    // The server reads the key only when it starts.
    case "key_expired": case "key_invalid": return `Update OPENROUTER_API_KEY in ${paths.env()}, then run warden service restart.`;
    case "out_of_credit": return "Add credit or raise the budget limit at OpenRouter, or wait until the limit resets. The next check that succeeds clears this warning.";
    case "request_refused": return "Check the budget limits and the key permissions at OpenRouter, and the jev settings in config.yaml. The next check that succeeds clears this warning.";
    default: return "Wait for the next check. If the warning stays, check the jev settings in config.yaml and the status of OpenRouter.";
  }
}

/** The recorded result of the last purpose check. It makes no network call and reads no key. Null when no check has run yet. */
function purposeCheckHealth(): Health | null {
  const file = paths.purposeCheck();
  const state = readPurposeCheck(file);
  if (state === "none") return null;
  const source = "purpose-check";
  if (state === "unreadable") return { source, status: "warn", detail: "cannot read the recorded state", fix: `Check the permissions of ${file}. The next check writes it again.` };
  if (state.status === "ok") return { source, status: "ok", detail: `the last check succeeded (${time(state.checked_at)})` };
  return { source, status: "warn", detail: `failing since ${time(state.failing_since)}: ${PURPOSE_CHECK_WORDS[state.reason]}. Last check: ${time(state.checked_at)}`, fix: purposeCheckFix(state.reason) };
}

function lingerHealth(): Health {
  const user = userInfo().username;
  const linger = lingerEnabled(user);
  if (linger === null) return { source: "linger", status: "warn", detail: "loginctl could not check linger",
    fix: `loginctl show-user ${user} -p Linger` };
  if (linger) return { source: "linger", status: "ok", detail: "on, services stay active after logout" };
  return { source: "linger", status: "warn", detail: "off, services can stop after logout", fix: `sudo loginctl enable-linger ${user}` };
}

/** Self-hosted Warden lists its Google tools for every scope and account state, so this row reads nothing. */
const GOOGLE_TOOLS: Health = { source: "google-tools", status: "ok",
  detail: "listed for every agent (calls report a missing scope or a sign-in that needs reconnect)" };

/** Every check, or the checks of one source. The setup wizard uses the same rows after it connects a source. */
export async function doctorRows(only: string | undefined, config: Config, openApp: () => { app: Checks }): Promise<Health[]> {
  const rows: Health[] = [];
  const want = (s: string) => !only || only === s;
  if (want("service")) {
    rows.push(serverHealth());
    if (platform() === "linux") rows.push(lingerHealth());
  }
  if (want("google") || want("granola") || want("notion") || want("superlist")) {
    const { app } = openApp();
    if (want("google")) {
      let accounts: EmailAccountRow[] | undefined;
      try { accounts = await app.emailAccounts.list(); }
      catch {
        rows.push({ source: "google", status: "fail", detail: "cannot read Google accounts from the database",
          fix: "Check the database path, file permissions and Warden version." });
      }
      const tokens = new TokenStore(paths.googleDir(), () => googleClient(config, loadEnv()));
      if (accounts?.length === 0) rows.push({ source: "google", status: "warn", detail: "no Google account", fix: "warden google connect <address> --id <id>", unset: true });
      if (accounts) rows.push(GOOGLE_TOOLS);
      const one = accounts?.length === 1;
      for (const a of accounts ?? []) {
        // One command signs in again and adds missing scopes.
        const reconsent = `warden google reconsent${one ? "" : " " + a.id}`;
        let set: TokenSet | null = null;
        try { set = tokens.load(a.id); } catch { set = null; }
        if (!set) { rows.push({ source: `google ${a.id}`, status: "fail", detail: "no stored sign-in", fix: reconsent }); continue; }
        // A read-only Gmail is healthy. The row names the command that turns on the changes.
        const gmail = gmailAccessOf(set.scope);
        if (a.status === "ok") rows.push({ source: `gmail ${a.id}`, status: "ok", detail: `${a.address}, path ${a.path}, ${gmail.write && a.path === "api" ? "read and write" : "read only"}`,
          ...(gmail.write && a.path === "api" ? {} : { fix: gmail.write ? `warden google path ${a.id} api` : reconsent }) });
        else if (a.status === "needs_reconnect") rows.push({ source: `gmail ${a.id}`, status: "fail", detail: "Google ended the sign-in", fix: reconsent });
        else rows.push({ source: `gmail ${a.id}`, status: "warn", detail: `not checked or not available (${a.status_detail ?? "unknown"})`, fix: `warden google check ${a.id}` });
        const calendar = calendarAccessOf(set.scope);
        const drive = driveAccessOf(set.scope);
        rows.push(calendar.write ? { source: `calendar ${a.id}`, status: "ok", detail: "read, new events and changes" }
          : { source: `calendar ${a.id}`, status: "warn", detail: calendar.read ? "read only, new events and changes are off" : "off", fix: reconsent });
        rows.push(drive.write ? { source: `drive ${a.id}`, status: "ok", detail: "read and write" }
          : { source: `drive ${a.id}`, status: "warn", detail: drive.read ? "read only" : "off", fix: reconsent });
      }
      if (staleCallbackUrl(config.email.callback_url)) {
        rows.push({ source: "google sign-in", status: "warn", detail: "email.callback_url uses the old port 8443. Sign-in falls back to the loopback address", fix: "warden google setup --write-config" });
      }
    }
    if (want("granola")) {
      const g = app.granolaStatus().state;
      rows.push(g === "ok" ? { source: "granola", status: "ok", detail: "connected" }
        : g === "not_checked" ? { source: "granola", status: "warn", detail: "connected, tools not checked", fix: "warden granola check" }
        : g === "not_connected" ? { source: "granola", status: "warn", detail: "not connected", fix: "warden granola connect", unset: true }
        : { source: "granola", status: "fail", detail: "the stored sign-in cannot be read", fix: "warden granola connect" });
    }
    if (want("notion")) {
      const n = app.notionStatus().state;
      rows.push(n === "ok" ? { source: "notion", status: "ok", detail: "connected" }
        : n === "blocked" ? { source: "notion", status: "fail", detail: "a Notion tool changed", fix: "warden notion check" }
        : n === "not_checked" ? { source: "notion", status: "warn", detail: "connected, tools not checked", fix: "warden notion check" }
        : n === "not_connected" ? { source: "notion", status: "warn", detail: "not connected", fix: "warden notion connect", unset: true }
        : { source: "notion", status: "fail", detail: "the stored sign-in cannot be read", fix: "warden notion connect" });
    }
    if (want("superlist")) {
      const s = app.superlistStatus().state;
      rows.push(s === "ok" ? { source: "superlist", status: "ok", detail: "connected" }
        : s === "blocked" ? { source: "superlist", status: "fail", detail: "a Superlist tool changed", fix: "warden superlist check" }
        : s === "not_checked" ? { source: "superlist", status: "warn", detail: "connected, tools not checked", fix: "warden superlist check" }
        : s === "not_connected" ? { source: "superlist", status: "warn", detail: "not connected", fix: "warden superlist connect", unset: true }
        : { source: "superlist", status: "fail", detail: "the stored sign-in cannot be read", fix: "warden superlist connect" });
    }
  }
  if (want("beeper")) {
    const b = await readBeeperStatus(config);
    if (b.problem) rows.push({ source: "beeper", status: "fail", ...b.problem });
    else if (b.state === "unreadable") rows.push({ source: "beeper", status: "fail", detail: "the stored token cannot be read", fix: "warden beeper disconnect" });
    else if (b.state === "not_connected") rows.push({ source: "beeper", status: "warn", detail: "not connected", fix: "warden connect beeper", unset: true });
    else rows.push(b.accounts.length ? { source: "beeper", status: "ok", detail: `connected, ${b.accounts.length} ${b.accounts.length === 1 ? "account" : "accounts"}` }
      : { source: "beeper", status: "warn", detail: "connected, no account chosen", fix: "warden beeper accounts" });
  }
  if (want("whatsapp") && platform() === "linux") {
    rows.push({ source: "whatsapp", status: "info", detail: "macOS only, not available on Linux" });
  } else if (want("whatsapp")) {
    const reader = paths.reader();
    const socket = paths.whatsappSocket(config);
    if (!existsSync(reader) && !existsSync(socket)) {
      rows.push({ source: "whatsapp", status: "warn", detail: "not set up", fix: "npm run build:reader, then npm run setup", unset: true });
    } else {
      const check = await checkReader(() => new WhatsAppSource(socketTransport(socket, READER_CHECK_TIMEOUT_MS)).check());
      const pid = servicePid(serviceLabel("whatsapp"));
      rows.push(...whatsappHealth({ path: reader, exists: existsSync(reader), fda: readFdaGrant(reader), check, pid,
        blockedInOpen: !check.ok && pid !== null && waitsInOpen(pid) }));
    }
  }
  return rows;
}
