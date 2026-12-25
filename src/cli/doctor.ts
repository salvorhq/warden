/** warden doctor: the health of each source and the one command that fixes it. */
import { existsSync } from "node:fs";
import { platform, userInfo } from "node:os";
import type { App } from "../app.js";
import { loadConfig, loadEnv, serviceLabel, type Config } from "../config.js";
import { READER_CHECK_TIMEOUT_MS, checkReader, formatHealth, readFdaGrant, servicePid, waitsInOpen, whatsappHealth, type Health } from "../doctor.js";
import { calendarAccessOf, driveAccessOf, googleClient, type TokenSet } from "../google/oauth.js";
import { staleCallbackUrl } from "../google/redirect.js";
import { TokenStore } from "../google/tokens.js";
import { WhatsAppSource, socketTransport } from "../messages/whatsapp.js";
import { countHealth, renderHealth, worst } from "./health-view.js";
import { UNKNOWN, type Command } from "./shared.js";
import { plainUi, spinner } from "./ui.js";
import { WARDEN_VERSION } from "../version.js";
import { paths } from "../setup/paths.js";
import { lingerEnabled, systemdActivity, systemdOwnership } from "../setup/services.js";

export const doctor: Command = async (first, more, { io, openManaged }) => {
  const words = [...(first === undefined ? [] : [first]), ...more];
  const json = words.includes("--json");
  const [sub, ...rest] = words.filter((w) => w !== "--json");
  if (sub && !["service", "google", "granola", "notion", "whatsapp"].includes(sub) || rest.length) return UNKNOWN;
  loadEnv();
  const ui = io.ui ?? plainUi();
  const busy = json ? undefined : spinner(ui, "Checking Warden...");
  let rows: Health[];
  try { rows = await doctorRows(sub, loadConfig(), openManaged); } finally { busy?.stop(); }
  if (json) io.out(JSON.stringify({ status: worst(rows), counts: countHealth(rows), checks: rows.map(({ source, status, detail, fix }) => ({ source, status, detail, ...(fix ? { fix } : {}) })) }, null, 2));
  else for (const line of ui.rich ? renderHealth(ui, rows, { version: WARDEN_VERSION }) : formatHealth(rows)) io.out(line);
  return rows.some((r) => r.status === "fail") ? 1 : 0;
};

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

function lingerHealth(): Health {
  const user = userInfo().username;
  const linger = lingerEnabled(user);
  if (linger === null) return { source: "linger", status: "warn", detail: "loginctl could not check linger",
    fix: `loginctl show-user ${user} -p Linger` };
  if (linger) return { source: "linger", status: "ok", detail: "on, services stay active after logout" };
  return { source: "linger", status: "warn", detail: "off, services can stop after logout", fix: `sudo loginctl enable-linger ${user}` };
}

/** Every check, or the checks of one source. The setup wizard uses the same rows after it connects a source. */
export async function doctorRows(only: string | undefined, config: Config, openApp: () => { app: App }): Promise<Health[]> {
  const rows: Health[] = [];
  const want = (s: string) => !only || only === s;
  if (want("service")) {
    rows.push(serverHealth());
    if (platform() === "linux") rows.push(lingerHealth());
  }
  if (want("google") || want("granola") || want("notion")) {
    const { app } = openApp();
    if (want("google")) {
      const accounts = app.emailAccounts.list();
      const tokens = new TokenStore(paths.googleDir(), () => googleClient(config, loadEnv()));
      if (!accounts.length) rows.push({ source: "google", status: "warn", detail: "no Google account", fix: "warden google connect <address> --id <id>", unset: true });
      const one = accounts.length === 1;
      for (const a of accounts) {
        // One command signs in again and adds missing scopes.
        const reconsent = `warden google reconsent${one ? "" : " " + a.id}`;
        let set: TokenSet | null = null;
        try { set = tokens.load(a.id); } catch { set = null; }
        if (!set) { rows.push({ source: `google ${a.id}`, status: "fail", detail: "no stored sign-in", fix: reconsent }); continue; }
        if (a.status === "ok") rows.push({ source: `gmail ${a.id}`, status: "ok", detail: `${a.address}, path ${a.path}` });
        else if (a.status === "needs_reconnect") rows.push({ source: `gmail ${a.id}`, status: "fail", detail: "Google ended the sign-in", fix: reconsent });
        else rows.push({ source: `gmail ${a.id}`, status: "warn", detail: `not checked or not available (${a.status_detail ?? "unknown"})`, fix: `warden google check ${a.id}` });
        const calendar = calendarAccessOf(set.scope);
        const drive = driveAccessOf(set.scope);
        rows.push(calendar.write ? { source: `calendar ${a.id}`, status: "ok", detail: "read and new events" }
          : { source: `calendar ${a.id}`, status: "warn", detail: calendar.read ? "read only, new events are off" : "off", fix: reconsent });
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
