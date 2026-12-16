/** warden doctor: the health of each source and the one command that fixes it. */
import { existsSync } from "node:fs";
import type { App } from "../app.js";
import { loadConfig, loadEnv, serviceLabel, type Config } from "../config.js";
import { READER_CHECK_TIMEOUT_MS, checkReader, formatHealth, readFdaGrant, servicePid, waitsInOpen, whatsappHealth, type Health } from "../doctor.js";
import { calendarAccessOf, driveAccessOf, googleClient, type TokenSet } from "../google/oauth.js";
import { staleCallbackUrl } from "../google/redirect.js";
import { TokenStore } from "../google/tokens.js";
import { WhatsAppSource, socketTransport } from "../messages/whatsapp.js";
import { UNKNOWN, type Command } from "./shared.js";
import { paths } from "../setup/paths.js";

export const doctor: Command = async (sub, rest, { io, openManaged }) => {
  if (sub && !["service", "google", "granola", "notion", "whatsapp"].includes(sub) || rest.length) return UNKNOWN;
  loadEnv();
  const rows = await doctorRows(sub, loadConfig(), openManaged);
  for (const line of formatHealth(rows)) io.out(line);
  return rows.some((r) => r.status === "fail") ? 1 : 0;
};

async function doctorRows(only: string | undefined, config: Config, openApp: () => { app: App }): Promise<Health[]> {
  const rows: Health[] = [];
  const want = (s: string) => !only || only === s;
  if (want("service")) {
    const pid = servicePid(serviceLabel("server"));
    rows.push(pid ? { source: "warden", status: "ok", detail: `the server runs (pid ${pid})` }
      : { source: "warden", status: "fail", detail: "the server does not run", fix: "warden service start" });
  }
  if (want("google") || want("granola") || want("notion")) {
    const { app } = openApp();
    if (want("google")) {
      const accounts = app.emailAccounts.list();
      const tokens = new TokenStore(paths.googleDir(), () => googleClient(config, loadEnv()));
      if (!accounts.length) rows.push({ source: "google", status: "warn", detail: "no Google account", fix: "warden google connect <address> --id <id>" });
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
        : g === "not_connected" ? { source: "granola", status: "warn", detail: "not connected", fix: "warden granola connect" }
        : { source: "granola", status: "fail", detail: "the stored sign-in cannot be read", fix: "warden granola connect" });
    }
    if (want("notion")) {
      const n = app.notionStatus().state;
      rows.push(n === "ok" ? { source: "notion", status: "ok", detail: "connected" }
        : n === "blocked" ? { source: "notion", status: "fail", detail: "a Notion tool changed", fix: "warden notion check" }
        : n === "not_checked" ? { source: "notion", status: "warn", detail: "connected, tools not checked", fix: "warden notion check" }
        : n === "not_connected" ? { source: "notion", status: "warn", detail: "not connected", fix: "warden notion connect" }
        : { source: "notion", status: "fail", detail: "the stored sign-in cannot be read", fix: "warden notion connect" });
    }
  }
  if (want("whatsapp")) {
    const reader = paths.reader();
    const socket = paths.whatsappSocket(config);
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
