import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CALENDAR_WRITE_TOOLS, calendarAccess } from "../src/calendar/accounts.js";
import { driveAccess } from "../src/drive/accounts.js";
import { CALENDAR_EVENTS, CALENDAR_READONLY, DRIVE, DRIVE_READONLY, GMAIL_READONLY } from "../src/google/oauth.js";
import { GranolaVault, type GranolaCredentials } from "../src/granola/credentials.js";
import type { AppOptions } from "../src/app.js";
import { packageAssetUrls } from "../src/web/assets.js";
import { ensureWebToken } from "../src/web/auth.js";
import { CONNECTOR_IDS, connectionsPage, connectorOf, connectors, needAttention, rulesPage, type ConnectionsView } from "../src/web/pages.js";
import { connectionsPage as connectionsPageWith } from "../src/web/pages/connections-core.js";
import { startWeb } from "../src/web/server.js";
import { makeApp } from "./helpers.js";

const NOW = Date.parse("2026-10-27T12:00:00Z");
const NO_NOTION = { state: "not_connected" as const, workspace: null, tools: 0, hidden: [], changed: [], reviewedAt: null };
const NO_BEEPER = { state: "not_connected" as const, accounts: [], app: null, version: null, url: null, connectedAt: null, drafts: false };
const EMPTY: ConnectionsView = { beeper: NO_BEEPER, whatsapp: { ok: false, cause: "not_configured", detail: "x" }, accounts: [], calendar: [], drive: [], notion: NO_NOTION, superlist: { state: "not_connected" }, agents: [] };
const ALL = [GMAIL_READONLY, CALENDAR_READONLY, CALENDAR_EVENTS, DRIVE_READONLY, DRIVE].join(" ");
const READ = [GMAIL_READONLY, CALENDAR_READONLY, DRIVE_READONLY].join(" ");

/** Fictional Google accounts with stored scopes. Tokens are placeholders. */
function googleApp(accounts: Array<{ id: string; scope: string; status?: "ok" | "needs_reconnect" }>) {
  const app = makeApp();
  for (const a of accounts) {
    app.emailAccounts.add(a.id, `sam@${a.id}.example`, "api");
    app.emailAccounts.setStatus(a.id, a.status ?? "ok", a.status === "needs_reconnect" ? "token revoked" : null);
    app.googleTokens.save(a.id, { access_token: "at-secret-fictional", refresh_token: "rt-secret-fictional", expires_at: Date.now() + 86_400_000, scope: a.scope });
  }
  return app;
}
const viewOf = (app: ReturnType<typeof makeApp>, over: Partial<ConnectionsView> = {}): ConnectionsView => ({
  ...EMPTY, accounts: app.emailAccounts.list(), calendar: calendarAccess(app.emailAccounts, app.googleTokens), drive: driveAccess(app.emailAccounts, app.googleTokens), ...over,
});
/** The markup of one connector row, without its dialogs. */
const rowOf = (page: string, id: string) => {
  const start = page.indexOf(`<tr class="svc" id="${id}">`);
  expect(start, id).toBeGreaterThan(-1);
  return page.slice(start, page.indexOf("</tr>", start));
};
const dialogOf = (page: string, id: string) => {
  const start = page.indexOf(`<dialog id="${id}"`);
  expect(start, id).toBeGreaterThan(-1);
  return page.slice(start, page.indexOf("</dialog>", start));
};
const stateOf = (page: string, id: string) => /<span class="pill[^"]*">([^<]+)<\/span>/.exec(rowOf(page, id))?.[1];
const countOf = (page: string, id: string) => /class="count">([^<]+)</.exec(rowOf(page, id))?.[1] ?? null;
const activeCount = (page: string) => CONNECTOR_IDS.filter((id) => stateOf(page, id) === "Healthy").length;
const occurrences = (page: string, text: string) => page.split(text).length - 1;

describe("Connections page connectors", () => {
  it("lists only the services that Warden supports, in a fixed order", () => {
    expect(connectors(EMPTY, NOW).map((c) => c.id)).toEqual(["gmail", "google-calendar", "google-drive", "notion", "granola", "superlist", "beeper", "whatsapp"]);
    const page = connectionsPage(EMPTY, NOW).html;
    const order = CONNECTOR_IDS.map((id) => page.indexOf(`id="${id}"`));
    expect(order.every((n) => n > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(page).toContain("<h1>Integrations</h1>");
  });

  it("shows a fresh install as not connected, with Connect, and never as needing attention", () => {
    const page = connectionsPage(EMPTY, NOW, "csrf").html;
    for (const id of CONNECTOR_IDS) expect(stateOf(page, id), id).toBeUndefined();
    expect(rowOf(page, "whatsapp")).toContain('aria-label="Connect WhatsApp">Connect</a>');
    for (const id of CONNECTOR_IDS) {
      expect(rowOf(page, id)).toContain(`data-open="connect-${id}"`);
      expect(rowOf(page, id)).toContain(`href="#connect-${id}"`);
      expect(page).toContain(`<dialog id="connect-${id}"`);
    }
    for (const command of ["warden setup", "warden notion connect", "warden granola connect"]) expect(page).toContain(command);
    // Gmail, Calendar and Drive share one sign-in, so each row shows the same command.
    for (const name of ["Gmail", "Google Calendar", "Google Drive"]) expect(page).toContain(`aria-label="Connect ${name}">Connect</a>`);
    expect(page).toContain("warden google connect &#60;address&#62; --id &#60;name&#62;");
    expect(page).not.toContain("Needs attention");
    expect(page).not.toContain("need attention");
    expect(activeCount(page)).toBe(0);
    // No new sign-in route: every connect step runs on the server.
    expect(page).not.toMatch(/href="\/(connect|oauth)/);
  });

  it("shows WhatsApp as needing attention only when the reader was set up and now fails", () => {
    const view: ConnectionsView = { ...EMPTY, whatsapp: { ok: false, cause: "reader_unavailable", detail: "no answer" } };
    const page = connectionsPage(view, NOW).html;
    expect(stateOf(page, "whatsapp")).toBe("Needs attention");
    expect(page).toContain("Warden’s WhatsApp reader is not running.");
    expect(rowOf(page, "whatsapp")).not.toContain(">Connect</a>");
    expect(needAttention(view, NOW)).toBe(1);
  });

  it("uses one read-only rule for Calendar and Drive, and for the counts", () => {
    const app = googleApp([{ id: "full", scope: ALL }, { id: "read", scope: READ }, { id: "mail", scope: GMAIL_READONLY }]);
    const page = connectionsPage(viewOf(app), NOW).html;
    for (const id of ["google-calendar", "google-drive"]) {
      // Read access counts as connected. The account without read access is not counted, and it is not a problem.
      expect(stateOf(page, id), id).toBe("Healthy");
      expect(countOf(page, id), id).toBe("2 accounts");
    }
    expect(countOf(page, "gmail")).toBe("3 accounts");
    expect(rowOf(page, "gmail")).toContain('<h3><button type="button" class="svc-open" data-row-open="google-details" aria-haspopup="dialog" aria-label="Gmail details">Gmail</button></h3><p><span class="count">3 accounts</span></p>');
    expect(page).toContain('<li>Calendar <span class="note">read only</span></li><li>Drive <span class="note">read only</span></li>');
    expect(page).not.toMatch(/Partly on|Needs attention|need attention/);
    expect(activeCount(page)).toBe(3);
    // Without read access, both services say the same thing.
    const off = connectionsPage(viewOf(googleApp([{ id: "mail", scope: GMAIL_READONLY }])), NOW).html;
    expect([stateOf(off, "google-calendar"), stateOf(off, "google-drive")]).toEqual([undefined, undefined]);
    expect(activeCount(off)).toBe(1);
    // Read only alone still counts.
    const read = connectionsPage(viewOf(googleApp([{ id: "read", scope: READ }])), NOW).html;
    expect([stateOf(read, "google-calendar"), stateOf(read, "google-drive")]).toEqual(["Healthy", "Healthy"]);
  });

  it("agrees with the MCP Calendar tools for each scope set", () => {
    const cases = [
      { scope: `${GMAIL_READONLY} ${CALENDAR_READONLY} ${CALENDAR_EVENTS}`, state: "Healthy", readOnly: false, read: true, write: true },
      { scope: `${GMAIL_READONLY} ${CALENDAR_READONLY}`, state: "Healthy", readOnly: true, read: true, write: false },
      { scope: `${GMAIL_READONLY} ${CALENDAR_EVENTS}`, state: undefined, readOnly: false, read: false, write: false },
      { scope: GMAIL_READONLY, state: undefined, readOnly: false, read: false, write: false },
    ];
    for (const c of cases) {
      const app = googleApp([{ id: "home", scope: c.scope }]);
      const page = connectionsPage(viewOf(app), NOW).html;
      expect(stateOf(page, "google-calendar"), c.scope).toBe(c.state);
      expect(page.includes('<li>Calendar <span class="note">read only</span></li>'), c.scope).toBe(c.readOnly);
      // The session instructions name Calendar exactly when the page counts it as connected; gcal_create_event needs write.
      expect(app.enabledSources().includes("calendar"), c.scope).toBe(c.read);
      expect(app.toolSet.available(CALENDAR_WRITE_TOOLS), c.scope).toBe(c.write);
      app.close();
    }
  });

  it("lists each Google account once, with the services that are on for it", () => {
    const app = googleApp([{ id: "home", scope: ALL }, { id: "studio", scope: READ }, { id: "mail", scope: GMAIL_READONLY }]);
    const page = connectionsPage(viewOf(app), NOW).html;
    for (const address of ["sam@home.example", "sam@studio.example", "sam@mail.example"]) expect(occurrences(page, address), address).toBe(1);
    for (const id of ["gmail", "google-calendar", "google-drive"]) expect(rowOf(page, id)).not.toContain(".example");
    expect(page).toContain('<p class="account-name">sam@home.example</p>\n<ul class="chips" aria-label="On for this account"><li>Gmail</li><li>Calendar</li><li>Drive</li></ul>');
    expect(page).toContain('<p class="account-name">sam@mail.example</p>\n<ul class="chips" aria-label="On for this account"><li>Gmail</li></ul>');
    expect(page).toContain('<summary class="button small ghost" aria-label="Add a Google account">Add account</summary>');
    expect(page).not.toContain("secret-fictional");
  });

  it("gives healthy rows no status sentence", () => {
    const app = googleApp([{ id: "home", scope: ALL }]);
    const page = connectionsPage(viewOf(app, {
      notion: { state: "ok", workspace: "Example Co", tools: 12, hidden: [], changed: [], reviewedAt: null },
      granola: { state: "ok" },
      beeper: { ...NO_BEEPER, state: "ok", accounts: [{ id: "telegram", network: "Telegram", user: "Alex Example" }], app: "Beeper Desktop", url: "http://127.0.0.1:23373", drafts: true },
      whatsapp: { ok: true, chats: 7, textMessages: 0, lastMessageAt: null },
    }), NOW).html;
    expect(activeCount(page)).toBe(7);
    for (const id of CONNECTOR_IDS) expect(rowOf(page, id), id).not.toMatch(/is connected\.|Warden can read 7 chats|tools for agents/);
    expect(page).not.toContain('<ul class="problems">');
    for (const id of CONNECTOR_IDS) expect(rowOf(page, id), id).not.toContain('class="problem');
    for (const id of CONNECTOR_IDS) expect(rowOf(page, id), id).not.toContain('class="count"');
  });

  it("shows the number of accounts only for more than one, and keeps the other facts in Details", () => {
    const labels = (page: string) => Object.fromEntries([...page.matchAll(/<tr class="svc[^"]*" id="([^"]+)"[\s\S]*?<\/h3>(?:<p>(.*?)<\/p>)?/g)].map((m) => [m[1]!, m[2]?.replace(/<[^>]+>/g, "") ?? null]));
    const google = (n: string | null) => ({ gmail: n, "google-calendar": n, "google-drive": n });
    const notion = { state: "ok" as const, workspace: "Example Co", tools: 12, hidden: [], changed: [], reviewedAt: null };
    const telegram = { id: "telegram", network: "Telegram", user: "Alex Example" };
    const beeper = (accounts: Array<typeof telegram>) => ({ ...NO_BEEPER, state: "ok" as const, accounts });
    const none = { ...google(null), notion: null, granola: null, superlist: null, beeper: null, whatsapp: null };
    const app = googleApp([{ id: "home", scope: ALL }]);
    const one = connectionsPage(viewOf(app, { notion, granola: { state: "ok" }, superlist: { state: "ok" }, beeper: beeper([telegram]),
      whatsapp: { ok: true, chats: 881, textMessages: 0, lastMessageAt: null } }), NOW, "csrf").html;
    expect(labels(one)).toEqual(none);
    expect(activeCount(one)).toBe(8);
    expect(dialogOf(one, "google-details")).toContain("sam@home.example");
    expect(dialogOf(one, "notion-details")).toContain("<dt>Workspace</dt><dd>Example Co</dd><dt>Tools that agents can use</dt><dd>12</dd>");
    expect(dialogOf(one, "beeper-details")).toContain("<dt>Accounts</dt><dd>Telegram (Alex Example)</dd>");
    expect(dialogOf(one, "whatsapp-details")).toContain("<dt>Chats</dt><dd>881</dd>");
    app.close();

    const two = googleApp([{ id: "home", scope: ALL }, { id: "work", scope: ALL }]);
    expect(labels(connectionsPage(viewOf(two, { beeper: beeper([telegram, { id: "signal", network: "Signal", user: "Alex Example" }]) }), NOW).html))
      .toEqual({ ...none, ...google("2 accounts"), beeper: "2 accounts" });
    two.close();

    // A broken connection follows the same rule.
    const broken = (app: ReturnType<typeof makeApp>, over: Partial<ConnectionsView>) => labels(connectionsPage(viewOf(app, { notion: { ...notion, state: "blocked" }, granola: { state: "not_checked" }, superlist: { state: "unreadable" },
      whatsapp: { ok: false, cause: "permission", detail: "x" }, ...over }), NOW).html);
    const old = googleApp([{ id: "old", scope: ALL, status: "needs_reconnect" }]);
    expect(broken(old, { beeper: beeper([]) })).toEqual(none);
    expect(broken(old, { beeper: { ...NO_BEEPER, state: "unreadable" } })).toEqual(none);
    old.close();
    const both = googleApp([{ id: "old", scope: ALL, status: "needs_reconnect" }, { id: "past", scope: ALL, status: "needs_reconnect" }]);
    expect(broken(both, {})).toEqual({ ...none, ...google("2 accounts") });
    both.close();

    // Warden Cloud follows the same rule. Only the row that is not available there has a note.
    const hosted = (ids: string[]) => {
      const cloud = googleApp(ids.map((id) => ({ id, scope: ALL })));
      const { gmail: _gmail, superlist: _superlist, beeper: _beeper, ...view } = viewOf(cloud, { notion, granola: { state: "ok" }, whatsappAvailable: false });
      const html = connectionsPage(view, NOW, "csrf", undefined, true).html;
      cloud.close();
      return labels(html);
    };
    const cloudNone = { ...google(null), notion: null, granola: null, whatsapp: "Self-hosted macOS only" };
    expect(hosted(["home"])).toEqual(cloudNone);
    expect(hosted(["home", "work"])).toEqual({ ...cloudNone, ...google("2 accounts") });
  });

  it("puts details and secondary actions in a menu and connected services first", () => {
    const page = connectionsPage({ ...EMPTY, granola: { state: "ok" },
      notion: { state: "ok", workspace: "Example Co", tools: 12, hidden: [], changed: [], reviewedAt: null } }, NOW).html;
    expect([...page.matchAll(/<tr class="svc" id="([^"]+)"/g)].map((m) => m[1]))
      .toEqual(["notion", "granola", "gmail", "google-calendar", "google-drive", "superlist", "beeper", "whatsapp"]);
    const row = rowOf(page, "notion");
    expect(row).toContain('<h3><button type="button" class="svc-open" data-row-open="notion-details" aria-haspopup="dialog" aria-label="Notion details">Notion</button></h3></div>');
    expect(row).toContain('aria-label="Actions for Notion"');
    expect(row).toContain('data-open="notion-details"');
    expect(row).toContain('data-open="disconnect-notion"');
    expect(page).toContain('<dialog id="notion-details"');
    expect(page).not.toMatch(/trash-button|Not connected|svc-more|small gold" data-open="connect/);
  });

  it("keeps the integration name, status and actions in view on phones", () => {
    const css = readFileSync(new URL("../web/assets/app.css", import.meta.url), "utf8");
    const phone = /@media \(max-width: 720px\)\s*\{([^]*?)\n\}/.exec(css)?.[1];
    expect(phone).toMatch(/\.svcs \{[^}]*min-width: 0\b/);
    expect(phone).toContain(".svcs tr > :not(:first-child,:last-child) { display: none }");
    expect(phone).toMatch(/\.svcs th:first-child \{[^}]*width: auto/);
    expect(phone).toMatch(/\.svcs th:last-child \{[^}]*width: 184px/);
  });

  it("lets dialogs grow to fit the repair steps and Add account panel on desktop", () => {
    const css = readFileSync(new URL("../web/assets/app.css", import.meta.url), "utf8");
    const panel = /dialog \.connect-panel\s*\{([^}]*)\}/.exec(css)?.[1];
    expect(panel).toMatch(/position:\s*static\b/);
    expect(panel).toMatch(/width:\s*100%/);
    expect(css).toMatch(/dialog \.connect\[open\]\s*\{[^}]*flex-basis:\s*100%/);
  });

  it("keeps a repairable service above Connect and leaves hosted WhatsApp last", () => {
    const page = connectionsPage({ ...EMPTY, granola: { state: "unreadable" } }, NOW, "csrf", undefined, true).html;
    const table = page.split("</table>")[0]!;
    expect(table.indexOf('id="granola"')).toBeLessThan(table.indexOf('id="gmail"'));
    expect(table.indexOf('id="whatsapp"')).toBeGreaterThan(table.indexOf('id="notion"'));
    expect(rowOf(page, "granola")).toContain(">Repair</a>");
    expect(table.slice(table.indexOf('id="whatsapp"'))).not.toMatch(/<button|<a |<form/);
    expect(table).not.toContain("gold");
    expect(table).not.toContain("cannot read");
  });

  it("the hosted bridge offers WhatsApp: a quiet Connect before the pair, and a connected row after it", () => {
    const hosted = (paired: boolean) => connectionsPage({ ...EMPTY, granola: { state: "not_connected" }, whatsappBridge: { paired } }, NOW, "csrf", undefined, true).html;
    const before = hosted(false);
    const row = rowOf(before, "whatsapp");
    expect(row).toContain("</h3></div>");
    expect(row).toContain("<td>Local bridge</td>");
    expect(row).toContain('<a class="button ghost connect-button" href="/connections#whatsapp" aria-label="Connect WhatsApp">Connect</a>');
    expect(row).toContain("The bridge reads WhatsApp messages and attachments from your Mac. Your Mac opens the connection. You can pause or revoke access at any time.");
    expect(row).not.toMatch(/Not connected|gold|class="pill/);
    expect(before).toContain('<span class="total">0 connected</span>');
    const after = hosted(true);
    expect(after.indexOf('id="whatsapp"')).toBeLessThan(after.indexOf('id="gmail"'));
    expect(after).toContain('<span class="total">1 connected</span>');
    expect(rowOf(after, "whatsapp")).toContain("</h3></div>");
    expect(rowOf(after, "whatsapp")).toContain("Read-only");
    expect(rowOf(after, "whatsapp")).toContain('href="/rules?connector=whatsapp"');
    // The hosted root owns the state and the revocation. This page has no form, no guess and no server command.
    expect(rowOf(after, "whatsapp")).not.toMatch(/undefined|Healthy|Reauthenticate|Disconnect|connect-button/);
    for (const page of [before, after]) expect(page).not.toMatch(/Self-hosted macOS only|warden (?:setup|service|whatsapp)/);
    // Self-hosted: the bridge state changes nothing.
    expect(connectionsPage(EMPTY, NOW, "csrf").html).toContain("<td>Desktop</td>");
  });

  it("does not promise read-only access before hosted sign-in", () => {
    const page = connectionsPage(EMPTY, NOW, "csrf", undefined, true).html;
    for (const id of ["google-calendar", "google-drive", "notion"]) {
      expect(rowOf(page, id), id).toContain('<div class="access"></div>');
      expect(rowOf(page, id)).toContain(`aria-controls="connect-info-${id}"`);
      expect(rowOf(page, id)).toContain("Check the permissions before you connect. Choose read-only access if you do not want changes.");
      expect(dialogOf(page, `connect-${id}`), id).not.toMatch(/read[- ]only/i);
    }
  });

  it("shows hosted write access for full Google scopes and Notion, and read access for Gmail", () => {
    const app = googleApp([{ id: "home", scope: ALL }]);
    const page = connectionsPage(viewOf(app, {
      notion: { state: "ok", workspace: "Example Co", tools: 12, hidden: [], changed: [], reviewedAt: null },
    }), NOW, "csrf", undefined, true).html;
    for (const id of ["google-calendar", "google-drive", "notion"]) {
      expect(rowOf(page, id), id).toContain("Read and write");
    }
    expect(rowOf(page, "gmail")).toContain("Read-only");
    app.close();
  });

  it("keeps hosted Calendar and Drive read only with read scopes", () => {
    const app = googleApp([{ id: "home", scope: READ }]);
    const page = connectionsPage(viewOf(app), NOW, "csrf", undefined, true).html;
    for (const id of ["google-calendar", "google-drive"]) {
      expect(rowOf(page, id), id).toContain("Read-only");
    }
    app.close();
  });

  it("shows the same Google disconnect warning before the hosted actions or the server command", () => {
    const app = googleApp([{ id: "home", scope: ALL }]);
    const view = viewOf(app);
    const hosted = dialogOf(connectionsPageWith(view, NOW, "csrf", packageAssetUrls, undefined, true, "/connect/google/disconnect").html, "disconnect-google");
    const local = dialogOf(connectionsPage(view, NOW).html, "disconnect-google");
    for (const modal of [hosted, local]) {
      expect(modal).toContain('class="svc-dialog"');
      expect(modal).toContain("Disconnect Google?</h2>");
      expect(modal).toContain("<p>Gmail, Google Calendar and Google Drive share one sign-in. Your agents lose access to all three at once.</p>");
    }
    expect(hosted).toContain('<button type="button" class="ghost" data-dismiss>Cancel</button><button class="danger">Disconnect</button>');
    expect(local).toContain("<p>Run this on the server:</p><p><code>warden google disconnect home</code></p>");
    app.close();
  });

  it("says in each local disconnect dialog which rules go, and says nothing about them on the hosted page", () => {
    const one = googleApp([{ id: "home", scope: ALL }]);
    expect(dialogOf(connectionsPage(viewOf(one), NOW).html, "disconnect-google"))
      .toContain("This also deletes all Always allow rules for Gmail, Google Calendar and Google Drive. Deny and ask rules stay.");
    const hosted = connectionsPageWith(viewOf(one), NOW, "csrf", packageAssetUrls, undefined, true, "/connect/google/disconnect").html;
    expect(dialogOf(hosted, "disconnect-google")).not.toContain("Always allow rules");
    one.close();
    const two = googleApp([{ id: "home", scope: ALL }, { id: "work", scope: ALL }]);
    const page = connectionsPage(viewOf(two, { notion: { ...NO_NOTION, state: "ok" }, granola: { state: "ok" } }), NOW).html;
    expect(dialogOf(page, "disconnect-google")).toContain("This also deletes the Always allow rules for that account. With the last account, it deletes all Always allow rules for Gmail, Google Calendar and Google Drive.");
    for (const [id, name] of [["notion", "Notion"], ["granola", "Granola"]]) {
      expect(dialogOf(page, `disconnect-${id}`)).toContain(`This deletes the sign-in that Warden stored and all Always allow rules for ${name}. Deny and ask rules stay.`);
    }
    two.close();
  });

  it("offers Add account in the hosted Google dialog when all three services are on", () => {
    const app = googleApp([{ id: "home", scope: ALL }]);
    const page = connectionsPage(viewOf(app), NOW, "csrf", undefined, true).html;
    expect(dialogOf(page, "google-details")).toContain('href="/connect/google/start?connector=gmail">Add account</a>');
    app.close();
  });

  it("offers Repair for a signed-out Google account and keeps the other account connected", () => {
    const app = googleApp([{ id: "home", scope: ALL }, { id: "old", scope: ALL, status: "needs_reconnect" }]);
    const view = viewOf(app);
    const page = connectionsPage(view, NOW).html;
    for (const id of ["gmail", "google-calendar", "google-drive"]) {
      expect(stateOf(page, id), id).toBe("Needs reauth");
      expect(rowOf(page, id), id).toContain('href="#google-details">Repair</a>');
    }
    expect(connectors(view, NOW).filter((s) => s.state === "ok").map((s) => s.id)).toEqual(["gmail", "google-calendar", "google-drive"]);
    expect(rowOf(page, "gmail")).toContain("</h3></div>");
    const problems = page.slice(page.indexOf('<ul class="problems">'), page.indexOf('<ul class="accounts"'));
    expect(problems).toContain('<span class="problem-name">sam@old.example</span>');
    expect(problems).toContain('<summary class="button small ghost">Reauthenticate</summary>');
    expect(problems).toContain("warden google reconsent old");
    expect(needAttention(view, NOW)).toBe(1);
    app.close();
  });

  it("shows Needs attention on hosted Google rows when one account works and another is unavailable", () => {
    const app = googleApp([{ id: "home", scope: ALL }, { id: "old", scope: ALL }]);
    app.emailAccounts.setStatus("old", "unavailable");
    const page = connectionsPage(viewOf(app), NOW, "csrf", undefined, true).html;
    for (const id of ["gmail", "google-calendar", "google-drive"]) {
      expect(stateOf(page, id), id).toBe("Needs attention");
      expect(rowOf(page, id), id).toContain('href="#google-details">Repair</a>');
    }
    app.close();
  });

  it("puts Rules inside the menu of a connected service", () => {
    const page = connectionsPage({ ...EMPTY, granola: { state: "ok" } }, NOW).html;
    expect(rowOf(page, "granola")).toMatch(/<details class="svc-menu"[^]*href="\/rules\?connector=granola"[^]*<\/details>/);
    expect(rowOf(page, "notion")).not.toContain("rules-link");
  });

  it("keeps raw IDs and commands inside details or a dialog", () => {
    const app = googleApp([{ id: "studio", scope: GMAIL_READONLY }]);
    app.agents.add("busy-bee");
    const page = connectionsPage(viewOf(app, { agents: app.agents.list() }), NOW).html;
    expect(page).toContain("warden google reconsent studio");
    // The agents have their own page.
    expect(page).not.toContain("busy-bee");
    const outside = page.replace(/<details[\s\S]*?<\/details>|<dialog[\s\S]*?<\/dialog>/g, "");
    for (const raw of ["studio<", "reconsent studio", "busy-bee"]) expect(outside, raw).not.toContain(raw);
  });
});

interface CssRule { scope: string[]; selectors: string[]; declarations: Record<string, string> }

/** Every style rule of a stylesheet, with the at-rules around it. Optional spaces are removed, so formatting does not matter. */
function cssRules(css: string): CssRule[] {
  // Each token is one string or one character, so a brace or a semicolon inside a string is not a delimiter.
  const tokens = css.replace(/\/\*[^]*?\*\//g, "").match(/"[^"]*"|'[^']*'|[^]/g) ?? [];
  const rules: CssRule[] = [];
  const open: Array<{ header: string; declarations: Record<string, string> }> = [];
  let text = "";
  const tidy = (value: string) => value.replace(/\s+/g, " ").replace(/ ?([<>=,]) ?/g, "$1").replace(/\( /g, "(").replace(/ \)/g, ")").replace(/''/g, '""').trim();
  const declare = () => {
    const at = text.indexOf(":");
    if (at > 0 && open.length) open.at(-1)!.declarations[text.slice(0, at).trim()] = tidy(text.slice(at + 1));
    text = "";
  };
  for (const token of tokens) {
    if (token === "{") {
      const header = tidy(text);
      open.push({ header: header.startsWith("@") ? header.replace(/^(@[\w-]+) ?\(/, "$1 (").replace(/ ?: ?/g, ":") : header, declarations: {} });
      text = "";
    } else if (token === "}") {
      declare();
      const { header, declarations } = open.pop()!;
      if (!header.startsWith("@")) rules.push({ scope: open.map((block) => block.header), selectors: header.split(/,(?![^(]*\))/), declarations });
    } else if (token === ";") declare();
    else text += token;
  }
  expect(open).toEqual([]);
  return rules;
}

/** The declarations for one exact selector, directly inside these at-rules and no others. A later rule wins. */
const declarationsOf = (rules: CssRule[], scope: string[], selector: string): Record<string, string> =>
  Object.assign({}, ...rules.filter((r) => r.scope.join() === scope.join() && r.selectors.includes(selector)).map((r) => r.declarations));

describe("Integrations row click opens Details", () => {
  const rowMarkup = (page: string, id: string) => {
    const match = new RegExp(`<tr class="svc[^"]*" id="${id}"[^>]*>[\\s\\S]*?</tr>`).exec(page);
    expect(match, id).not.toBeNull();
    return match![0];
  };

  it("renders a native Details button inside h3 for connected and repairable rows only, without nested interactive elements", () => {
    const app = googleApp([{ id: "home", scope: ALL }]);
    const page = connectionsPage(viewOf(app, {
      notion: { state: "ok", workspace: "Example Co", tools: 12, hidden: [], changed: [], reviewedAt: null },
      granola: { state: "ok" },
      superlist: { state: "ok" },
      beeper: { ...NO_BEEPER, state: "ok", accounts: [{ id: "telegram", network: "Telegram", user: "Alex Example" }], app: "Beeper Desktop", url: "http://127.0.0.1:23373", drafts: true },
      whatsapp: { ok: true, chats: 7, textMessages: 0, lastMessageAt: null },
    }), NOW, "csrf").html;
    const expected: Array<[string, string, string]> = [
      ["gmail", "google-details", "Gmail details"],
      ["google-calendar", "google-details", "Google Calendar details"],
      ["google-drive", "google-details", "Google Drive details"],
      ["notion", "notion-details", "Notion details"],
      ["granola", "granola-details", "Granola details"],
      ["superlist", "superlist-details", "Superlist details"],
      ["beeper", "beeper-details", "Beeper details"],
      ["whatsapp", "whatsapp-details", "WhatsApp details"],
    ];
    for (const [id, panel, label] of expected) {
      const row = rowMarkup(page, id);
      expect(row, id).toContain(`<h3><button type="button" class="svc-open" data-row-open="${panel}" aria-haspopup="dialog" aria-label="${label}">`);
      expect(row, id).not.toMatch(/<tr[^>]*\b(?:role="button"|tabindex=)/);
    }
    expect(page).not.toMatch(/\sstyle=|<style|\son[a-z]+=/i);
    expect(page).not.toMatch(/[\u2013\u2014]/);
    app.close();

    // Repairable rows (both single-service error and Google partial account problem) use Repair aria-label.
    const brokenGoogle = googleApp([{ id: "home", scope: ALL }, { id: "old", scope: ALL, status: "needs_reconnect" }]);
    const repairPage = connectionsPage(viewOf(brokenGoogle, { granola: { state: "unreadable" } }), NOW, "csrf").html;
    expect(rowMarkup(repairPage, "gmail")).toContain('aria-label="Repair Gmail">Gmail</button>');
    expect(rowMarkup(repairPage, "google-calendar")).toContain('aria-label="Repair Google Calendar">Google Calendar</button>');
    expect(rowMarkup(repairPage, "granola")).toContain('aria-label="Repair Granola">Granola</button>');
    brokenGoogle.close();

    // Hosted paired WhatsApp bridge opens whatsapp-details; unconnected and unavailable rows have no svc-open button.
    const pairedHosted = connectionsPage({ ...EMPTY, whatsappBridge: { paired: true } }, NOW, "csrf", undefined, true).html;
    expect(rowMarkup(pairedHosted, "whatsapp")).toContain('data-row-open="whatsapp-details" aria-haspopup="dialog" aria-label="WhatsApp details">WhatsApp</button>');

    const mailOnly = googleApp([{ id: "mail", scope: GMAIL_READONLY }]);
    const mixed = connectionsPage(viewOf(mailOnly, { whatsappAvailable: false }), NOW, "csrf").html;
    expect(rowMarkup(mixed, "gmail")).toContain('class="svc-open"');
    for (const idleId of ["google-calendar", "google-drive", "notion", "granola", "superlist", "beeper"]) {
      const row = rowMarkup(mixed, idleId);
      expect(row, idleId).not.toContain("svc-open");
      expect(row, idleId).not.toContain("data-row-open");
      expect(row, idleId).toContain("connect-button");
    }
    const unavailable = rowMarkup(mixed, "whatsapp");
    expect(unavailable).toContain('aria-disabled="true"');
    expect(unavailable).not.toContain("svc-open");
    expect(unavailable).not.toMatch(/<button|<a |<form/);
    mailOnly.close();

    const hostedUnavailable = connectionsPage(EMPTY, NOW, "csrf", undefined, true).html;
    expect(rowMarkup(hostedUnavailable, "whatsapp")).not.toMatch(/svc-open|<button|<a |<form/);
  });

  it("wires row clicks, keyboard trigger activation, and interactive control exclusions in app.js", () => {
    const script = readFileSync(new URL("../web/assets/app.js", import.meta.url), "utf8");

    interface MockEvent {
      type: string;
      target: MockNode;
      defaultPrevented: boolean;
      metaKey?: boolean;
      ctrlKey?: boolean;
      shiftKey?: boolean;
      altKey?: boolean;
      button?: number;
      key?: string;
      clientX?: number;
      clientY?: number;
      preventDefault(): void;
    }

    class MockNode {
      tag: string;
      classes: Set<string>;
      attrs: Record<string, string>;
      dataset: Record<string, string>;
      parent: MockNode | null = null;
      children: MockNode[] = [];
      hidden = false;
      open = false;
      id: string;
      private listeners = new Map<string, Array<{ fn: (e: MockEvent) => void; once: boolean }>>();
      focus = vi.fn();
      classList = {
        remove: vi.fn((name: string) => { this.classes.delete(name); }),
        toggle: vi.fn((name: string, force?: boolean) => {
          if (force === undefined ? !this.classes.has(name) : force) this.classes.add(name);
          else this.classes.delete(name);
        }),
        add: vi.fn((name: string) => { this.classes.add(name); }),
      };

      constructor(tag: string, opts: { id?: string; classes?: string[]; attrs?: Record<string, string>; dataset?: Record<string, string> } = {}) {
        this.tag = tag.toLowerCase();
        this.id = opts.id ?? "";
        this.classes = new Set(opts.classes ?? []);
        this.attrs = { ...(opts.attrs ?? {}) };
        this.dataset = { ...(opts.dataset ?? {}) };
      }

      append(...nodes: MockNode[]): this {
        for (const node of nodes) {
          node.parent = this;
          this.children.push(node);
        }
        return this;
      }

      addEventListener(type: string, fn: (e: MockEvent) => void, opts?: { once?: boolean } | boolean): void {
        const once = typeof opts === "object" && Boolean(opts?.once);
        const list = this.listeners.get(type) ?? [];
        list.push({ fn, once });
        this.listeners.set(type, list);
      }

      removeEventListener(type: string, fn: (e: MockEvent) => void): void {
        const list = this.listeners.get(type);
        if (list) this.listeners.set(type, list.filter((item) => item.fn !== fn));
      }

      emit(type: string, event: MockEvent): void {
        const list = [...(this.listeners.get(type) ?? [])];
        for (const entry of list) {
          if (entry.once) this.removeEventListener(type, entry.fn);
          entry.fn(event);
        }
      }

      getAttribute(name: string): string | null { return this.attrs[name] ?? null; }
      setAttribute(name: string, value: string): void { this.attrs[name] = value; }
      hasAttribute(name: string): boolean { return name in this.attrs; }
      getBoundingClientRect() { return { left: 20, right: 200, top: 100, bottom: 200, width: 180, height: 100 }; }

      contains(other: MockNode | null): boolean {
        for (let cur: MockNode | null = other; cur; cur = cur.parent) if (cur === this) return true;
        return false;
      }

      matches(selector: string): boolean {
        return selector.split(",").some((part) => this.matchesSingle(part.trim()));
      }

      private matchesSingle(selector: string): boolean {
        const tokens = selector.match(/[a-z][a-z0-9-]*|\.[a-z0-9_-]+|\[[^\]]+\]/gi);
        if (!tokens || tokens.join("") !== selector) return false;
        for (const token of tokens) {
          if (token.startsWith(".")) {
            if (!this.classes.has(token.slice(1))) return false;
          } else if (token.startsWith("[")) {
            const inner = token.slice(1, -1);
            const eq = inner.indexOf("=");
            if (eq === -1) {
              if (!this.hasAttribute(inner)) return false;
            } else {
              const key = inner.slice(0, eq);
              const val = inner.slice(eq + 1).replace(/^["']|["']$/g, "");
              if (this.getAttribute(key) !== val) return false;
            }
          } else if (this.tag !== token.toLowerCase()) {
            return false;
          }
        }
        return true;
      }

      closest(selector: string): MockNode | null {
        for (let cur: MockNode | null = this; cur; cur = cur.parent) {
          if (cur.matches(selector)) return cur;
        }
        return null;
      }

      querySelectorAll(selector: string): MockNode[] {
        const found: MockNode[] = [];
        const walk = (node: MockNode) => {
          for (const child of node.children) {
            if (child.matches(selector)) found.push(child);
            walk(child);
          }
        };
        walk(this);
        return found;
      }

      querySelector(selector: string): MockNode | null {
        return this.querySelectorAll(selector)[0] ?? null;
      }
    }

    class MockDialog extends MockNode {
      showModal = vi.fn(() => { this.open = true; });
      close = vi.fn(() => {
        if (!this.open) return;
        this.open = false;
        this.emit("close", { type: "close", target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } });
      });
      constructor(id: string) { super("dialog", { id }); }
    }

    const root = new MockNode("document");
    const byId = new Map<string, MockNode>();
    const register = <T extends MockNode>(node: T): T => {
      if (node.id) byId.set(node.id, node);
      return node;
    };

    const googleDetails = register(new MockDialog("google-details"));
    const granolaDetails = register(new MockDialog("granola-details"));
    const granolaDismiss = new MockNode("button", { attrs: { "data-dismiss": "" } });
    granolaDetails.append(granolaDismiss);
    const connectNotion = register(new MockDialog("connect-notion"));
    root.append(googleDetails, granolaDetails, connectNotion);

    // Connected Gmail row with [i] info button/panel and ... menu.
    const gmailRow = register(new MockNode("tr", { id: "gmail", classes: ["svc"] }));
    const gmailTrigger = new MockNode("button", { classes: ["svc-open"], attrs: { type: "button", "data-row-open": "google-details" }, dataset: { rowOpen: "google-details" } });
    const gmailCell = new MockNode("td");
    const gmailInfoButton = new MockNode("button", { classes: ["info-button"], attrs: { "aria-controls": "access-gmail", "aria-expanded": "false" } });
    const gmailInfoPanel = register(new MockNode("div", { id: "access-gmail", classes: ["info-panel"] }));
    gmailInfoPanel.hidden = true;
    const gmailInfoWrap = new MockNode("span", { classes: ["info-wrap"] }).append(gmailInfoButton, gmailInfoPanel);
    gmailRow.append(new MockNode("td").append(new MockNode("h3").append(gmailTrigger)), gmailCell, new MockNode("td").append(gmailInfoWrap));

    // Connected Calendar and Drive rows sharing #google-details.
    const calendarRow = register(new MockNode("tr", { id: "google-calendar", classes: ["svc"] }));
    const calendarTrigger = new MockNode("button", { classes: ["svc-open"], attrs: { type: "button", "data-row-open": "google-details" }, dataset: { rowOpen: "google-details" } });
    const calendarCell = new MockNode("td");
    calendarRow.append(new MockNode("td").append(new MockNode("h3").append(calendarTrigger)), calendarCell);

    const driveRow = register(new MockNode("tr", { id: "google-drive", classes: ["svc"] }));
    const driveTrigger = new MockNode("button", { classes: ["svc-open"], attrs: { type: "button", "data-row-open": "google-details" }, dataset: { rowOpen: "google-details" } });
    const driveCell = new MockNode("td");
    driveRow.append(new MockNode("td").append(new MockNode("h3").append(driveTrigger)), driveCell);

    // Connected Granola row with ... menu.
    const granolaRow = register(new MockNode("tr", { id: "granola", classes: ["svc"] }));
    const granolaTrigger = new MockNode("button", { classes: ["svc-open"], attrs: { type: "button", "data-row-open": "granola-details" }, dataset: { rowOpen: "granola-details" } });
    const granolaCell = new MockNode("td");
    const granolaMenu = new MockNode("details", { classes: ["svc-menu"] });
    const granolaMenuSummary = new MockNode("summary", { classes: ["button"] });
    const granolaMenuDetails = new MockNode("a", { attrs: { "data-open": "granola-details" }, dataset: { open: "granola-details" } });
    granolaMenu.append(granolaMenuSummary, new MockNode("div", { classes: ["svc-options"] }).append(granolaMenuDetails));
    granolaRow.append(new MockNode("td").append(new MockNode("h3").append(granolaTrigger)), granolaCell, new MockNode("td").append(granolaMenu));

    // Connected Beeper row whose dialog is absent (e.g. rendered without CSRF): fails closed cleanly.
    const beeperRow = register(new MockNode("tr", { id: "beeper", classes: ["svc"] }));
    const beeperTrigger = new MockNode("button", { classes: ["svc-open"], attrs: { type: "button", "data-row-open": "beeper-details" }, dataset: { rowOpen: "beeper-details" } });
    const beeperCell = new MockNode("td");
    beeperRow.append(new MockNode("td").append(new MockNode("h3").append(beeperTrigger)), beeperCell);

    // Unconnected Notion row with Connect button.
    const notionRow = register(new MockNode("tr", { id: "notion", classes: ["svc"] }));
    const notionCell = new MockNode("td");
    const notionConnect = new MockNode("a", { classes: ["button", "connect-button"], attrs: { "data-open": "connect-notion" }, dataset: { open: "connect-notion" } });
    notionRow.append(new MockNode("td").append(new MockNode("h3")), notionCell, new MockNode("td").append(notionConnect));

    // Unavailable WhatsApp row.
    const whatsappRow = register(new MockNode("tr", { id: "whatsapp", classes: ["svc", "unavailable"], attrs: { "aria-disabled": "true" } }));
    const whatsappCell = new MockNode("td");
    whatsappRow.append(new MockNode("td").append(new MockNode("h3")), whatsappCell);

    root.append(gmailRow, calendarRow, driveRow, granolaRow, beeperRow, notionRow, whatsappRow);

    let selection = { isCollapsed: true, toString: () => "" };
    const document = {
      addEventListener: root.addEventListener.bind(root),
      removeEventListener: root.removeEventListener.bind(root),
      getElementById: (id: string) => byId.get(id) ?? null,
      querySelectorAll: (selector: string) => root.querySelectorAll(selector),
      querySelector: (selector: string) => root.querySelector(selector),
    };
    const window = { addEventListener: vi.fn(), removeEventListener: vi.fn(), getSelection: () => selection };
    const location = new URL("/connections", "https://box.example");
    const history = { state: null, replaceState: vi.fn() };
    runInNewContext(script, { document, window, innerHeight: 900, location, history, URL, URLSearchParams });

    const click = (target: MockNode, over: Partial<MockEvent> = {}) => {
      const event: MockEvent = {
        type: "click",
        target,
        button: 0,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        ...over,
      };
      for (let cur: MockNode | null = target; cur; cur = cur.parent) cur.emit("click", event);
      return event;
    };

    // Clicking a non-interactive cell on Granola opens #granola-details; dismiss closes it.
    click(granolaCell);
    expect(granolaDetails.showModal).toHaveBeenCalledTimes(1);
    expect(granolaDetails.open).toBe(true);
    click(granolaDismiss);
    expect(granolaDetails.open).toBe(false);

    // Clicking any connected Google row opens #google-details.
    for (const cell of [gmailCell, calendarCell, driveCell]) {
      googleDetails.showModal.mockClear();
      googleDetails.open = false;
      click(cell);
      expect(googleDetails.showModal).toHaveBeenCalledTimes(1);
      expect(googleDetails.open).toBe(true);
    }
    googleDetails.close();

    // Clicking or keyboard-activating button.svc-open (native button dispatches click for Enter/Space) opens Details once.
    granolaDetails.showModal.mockClear();
    click(granolaTrigger);
    expect(granolaDetails.showModal).toHaveBeenCalledTimes(1);
    click(granolaTrigger);
    expect(granolaDetails.showModal).toHaveBeenCalledTimes(1);
    granolaDetails.close();

    googleDetails.showModal.mockClear();
    click(gmailTrigger);
    expect(googleDetails.showModal).toHaveBeenCalledTimes(1);
    googleDetails.close();

    // Clicking [i] opens its popover without opening Details; clicking inside .info-panel keeps popover open and does not open Details.
    googleDetails.showModal.mockClear();
    click(gmailInfoButton);
    expect(gmailInfoPanel.hidden).toBe(false);
    expect(gmailInfoButton.getAttribute("aria-expanded")).toBe("true");
    expect(googleDetails.showModal).not.toHaveBeenCalled();
    click(gmailInfoPanel);
    expect(gmailInfoPanel.hidden).toBe(false);
    expect(googleDetails.showModal).not.toHaveBeenCalled();

    // Clicking another row closes the open [i] popover without stealing focus back to [i].
    granolaDetails.showModal.mockClear();
    click(granolaCell);
    expect(granolaDetails.showModal).toHaveBeenCalledTimes(1);
    expect(gmailInfoPanel.hidden).toBe(true);
    expect(gmailInfoButton.focus).not.toHaveBeenCalled();
    granolaDetails.close();

    // Clicking ... summary does not open Details; clicking Details inside .svc-options opens Details independently.
    granolaDetails.showModal.mockClear();
    granolaMenu.open = true;
    click(granolaMenuSummary);
    expect(granolaDetails.showModal).not.toHaveBeenCalled();
    click(granolaMenuDetails);
    expect(granolaDetails.showModal).toHaveBeenCalledTimes(1);
    expect(granolaMenu.open).toBe(false);
    granolaDetails.close();
    expect(granolaMenuSummary.focus).toHaveBeenCalledTimes(1);

    // Connect button opens its own dialog; clicking the rest of an unconnected row does nothing.
    click(notionCell);
    expect(connectNotion.showModal).not.toHaveBeenCalled();
    click(notionConnect);
    expect(connectNotion.showModal).toHaveBeenCalledTimes(1);
    connectNotion.close();

    // Clicking an unavailable row or a row with no dialog does nothing.
    click(whatsappCell);
    click(beeperCell);
    click(beeperTrigger);
    expect(googleDetails.open).toBe(false);
    expect(granolaDetails.open).toBe(false);
    expect(connectNotion.open).toBe(false);

    // Modifier clicks, non-primary mouse buttons, defaultPrevented events, and text selections do not open Details.
    granolaDetails.showModal.mockClear();
    for (const mod of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }, { button: 2 }] as Array<Partial<MockEvent>>) {
      click(granolaCell, mod);
      click(granolaTrigger, mod);
    }
    click(granolaCell, { defaultPrevented: true });
    selection = { isCollapsed: false, toString: () => "Granola" };
    click(granolaCell);
    expect(granolaDetails.showModal).not.toHaveBeenCalled();
    selection = { isCollapsed: true, toString: () => "" };
    click(granolaCell);
    expect(granolaDetails.showModal).toHaveBeenCalledTimes(1);
  });

  it("resets button.svc-open dimensions to preserve row height and styles focus-visible states in app.css", () => {
    const rules = cssRules(readFileSync(new URL("../web/assets/app.css", import.meta.url), "utf8"));
    const everywhere = (selector: string) => declarationsOf(rules, [], selector);
    const narrow = (selector: string) => declarationsOf(rules, ["@media (width<900px)"], selector);
    const scopesOf = (selector: string) => [...new Set(rules.filter((r) => r.selectors.includes(selector)).map((r) => r.scope.join(" ")))];
    const ring = "inset 0 0 0 2px var(--light)";

    expect(everywhere("button.svc-open")).toMatchObject({ "min-height": "0", padding: "0", border: "0", background: "transparent" });
    // The h3 clips overflow, so a visible outline on the name shows as a stray line. The row ring marks the focus.
    // The transparent outline stays inside the button and becomes visible in forced-colors mode.
    expect(everywhere("button.svc-open:focus-visible")).toMatchObject({ outline: "2px solid transparent", "outline-offset": "-2px" });

    // Below 900px the opaque first cell covers the row ring, so the cell draws the ring across the scroll area.
    const scroll = ".scroll:has(.svc-open:focus-visible)";
    const focusedRow = "tr.svc:has(.svc-open:focus-visible)";
    const cell = `${focusedRow}>:first-child`;
    expect(everywhere(focusedRow)).toMatchObject({ "box-shadow": ring });
    expect(narrow(focusedRow)).toEqual({ "box-shadow": "none" });
    expect(narrow(scroll)).toEqual({ "container-type": "inline-size" });
    expect(narrow(cell)).toEqual({ position: "sticky" });
    expect(narrow(`${cell}::after`)).toEqual({
      content: '""', position: "absolute", inset: "0 auto 0 0", width: "100cqi", "box-shadow": ring, "pointer-events": "none",
    });
    // At desktop widths the row draws the ring itself. None of the narrow rules may apply there.
    expect(scopesOf(focusedRow)).toEqual(["", "@media (width<900px)"]);
    for (const selector of [scroll, cell, `${cell}::after`]) expect(scopesOf(selector), selector).toEqual(["@media (width<900px)"]);

    for (const selector of ["tr.svc:has(.svc-open)", "button.svc-open"]) {
      expect(declarationsOf(rules, ["@media (scripting:none)"], selector), selector).toEqual({ cursor: "default" });
    }
    // Without scripts the name button does nothing, but it is the only text with the name, so it must stay in view.
    const hidden = rules.filter((r) => r.scope.includes("@media (scripting:none)") && r.declarations.display === "none").flatMap((r) => r.selectors);
    expect(hidden).toContain("button[data-open]");
    expect(hidden.filter((selector) => /svc-open|data-row-open/.test(selector))).toEqual([]);
  });

  it("reads CSS blocks to their matching brace, with complete property names and optional spaces", () => {
    const rules = cssRules(`/* a { b: c } */ @media(width<900px){ .a>.b::after{content:"}";max-width:1px} @media (min-width: 1px) { .a { top: 0 } } }
      .a > .b::after { color: red; content: '' }`);
    expect(declarationsOf(rules, ["@media (width<900px)"], ".a>.b::after")).toEqual({ content: '"}"', "max-width": "1px" });
    expect(declarationsOf(rules, ["@media (width<900px)", "@media (min-width:1px)"], ".a")).toEqual({ top: "0" });
    expect(declarationsOf(rules, [], ".a>.b::after")).toEqual({ color: "red", content: '""' });
  });
});

describe("Rules page connector filter", () => {
  const rule = (id: number, resource: string) => ({ id, agent: "*", resource, operation: "*", decision: "allow" as const, source: "owner" as const, note: null, created_at: "2026-10-27T10:00:00Z" });
  const rules = [rule(1, "email://addr/bank@bank.example"), rule(2, "gcal:*"), rule(3, "notion:*"), rule(4, "whatsapp:*"), rule(5, "gdrive:*"), rule(6, "granola:*")];

  it("maps each rule target to its connector", () => {
    expect(rules.map((r) => connectorOf(r.resource))).toEqual(["gmail", "google-calendar", "notion", "whatsapp", "google-drive", "granola"]);
    expect(connectorOf("label:legal")).toBeNull();
  });

  it("shows only the rules of one connector, with a way back to all rules", () => {
    const page = rulesPage(rules as never, [], "csrf", NOW, undefined, undefined, undefined, "gmail").html;
    expect(page).toContain("Only the rules for <strong>Gmail</strong>.");
    expect(page).toContain('<a href="/rules">Show all rules</a>');
    expect(page).toContain("bank@bank.example");
    expect(page).not.toMatch(/(read|let any agent) all your (Google calendars|Notion pages|WhatsApp chats)\./);
    expect(page).toContain("Always allow any agent to read emails from");
    expect(page).not.toContain("Google Drive access");
    expect(page).toContain('<option value="email-address" data-ask');
    const calendar = rulesPage(rules as never, [], "csrf", NOW, undefined, undefined, undefined, "google-calendar").html;
    expect(calendar).toContain('<option value="gcal-calendar" data-ask="Calendar name" data-placeholder="Family" selected>');
    const empty = rulesPage([], [], "csrf", NOW, undefined, undefined, undefined, "notion").html;
    expect(empty).toContain("No custom rules for Notion yet.");
  });
});

describe("granolaStatus", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "warden-granola-status-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const creds = (fingerprint: GranolaCredentials["fingerprint"]): GranolaCredentials => ({
    resource: "https://mcp.example/mcp",
    server: { issuer: "https://a.example", authorization_endpoint: "https://a.example/auth", token_endpoint: "https://a.example/token", registration_endpoint: "https://a.example/reg", scopes_supported: [] },
    client: { client_id: "cid", client_secret: null, redirect_uri: "http://127.0.0.1:1/callback" },
    tokens: { access_token: "fictional-access", refresh_token: "fictional-refresh", expires_at: Date.now() + 3_600_000 },
    fingerprint,
  });

  it("reads the local vault only", () => {
    const app = makeApp({}, undefined, { granolaHome: dir });
    expect(app.granolaStatus()).toEqual({ state: "not_connected" });
    new GranolaVault(dir).save(creds(null));
    expect(app.granolaStatus()).toEqual({ state: "not_checked" });
    new GranolaVault(dir).save(creds({ all: "x", tools: { search_meetings: "x" } }));
    expect(app.granolaStatus()).toEqual({ state: "ok" });
    writeFileSync(join(dir, "credentials.enc"), "not json");
    expect(app.granolaStatus()).toEqual({ state: "unreadable" });
  });
});

describe("GET /connections", () => {
  let dir: string; let tokenPath: string; let token: string;
  let web: Awaited<ReturnType<typeof startWeb>> | undefined;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "warden-web-connections-")); tokenPath = join(dir, "web-token"); token = ensureWebToken(tokenPath).token; });
  afterEach(async () => { await web?.close(); web = undefined; rmSync(dir, { recursive: true, force: true }); });

  function send(method: string, path: string, opts: { cookie?: string; form?: Record<string, string> } = {}) {
    const body = opts.form ? new URLSearchParams(opts.form).toString() : undefined;
    return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: web!.port, method, path, headers: { Host: `127.0.0.1:${web!.port}`,
        ...(opts.cookie ? { Cookie: opts.cookie } : {}), ...(body ? { "Content-Type": "application/x-www-form-urlencoded", Origin: `http://127.0.0.1:${web!.port}` } : {}) } }, (res) => {
        let text = "";
        res.on("data", (c) => { text += c; });
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers as Record<string, unknown>, body: text }));
      });
      req.on("error", reject);
      if (body) req.write(body);
      req.end();
    });
  }
  const cookieOf = (r: { headers: Record<string, unknown> }, name: string) =>
    ((r.headers["set-cookie"] as string[] | undefined) ?? []).find((c) => c.startsWith(`${name}=`))?.split(";")[0];
  async function login(options: AppOptions = {}) {
    const app = makeApp({}, undefined, options);
    web = await startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath });
    const form = await send("GET", "/login");
    const csrf = /name="csrf" value="([^"]+)"/.exec(form.body)![1]!;
    const done = await send("POST", "/login", { cookie: cookieOf(form, "warden_login"), form: { csrf, token } });
    expect(done.headers.location).toBe("/");
    return { app, cookie: cookieOf(done, "warden_session")! };
  }

  it("renders the connector list with the app's Granola state", async () => {
    const granolaHome = join(dir, "granola");
    new GranolaVault(granolaHome).save({
      resource: "https://mcp.example/mcp",
      server: { issuer: "https://a.example", authorization_endpoint: "https://a.example/auth", token_endpoint: "https://a.example/token", registration_endpoint: "https://a.example/reg", scopes_supported: [] },
      client: { client_id: "cid", client_secret: null, redirect_uri: "http://127.0.0.1:1/callback" },
      tokens: { access_token: "fictional-access", refresh_token: "fictional-refresh", expires_at: Date.now() + 3_600_000 },
      fingerprint: { all: "x", tools: {} },
    });
    const { app, cookie } = await login({ granolaHome });
    const page = await send("GET", "/connections", { cookie });
    expect(page.status).toBe(200);
    expect(page.body).toContain("<title>Integrations · Warden</title>");
    expect(page.body).toMatch(/<a href="\/connections" aria-current="page"><svg[^>]*>.*?<\/svg>Integrations<\/a>/);
    expect(stateOf(page.body, "granola")).toBe("Healthy");
    expect(rowOf(page.body, "notion")).toContain(">Connect</a>");
    expect(page.body).not.toContain("fictional-access");
    app.close();
  });

  it("shows WhatsApp on a fresh install as not set up, and a set-up reader that fails as needing attention", async () => {
    const fresh = await login();
    const page = (await send("GET", "/connections", { cookie: fresh.cookie })).body;
    expect(stateOf(page, "whatsapp")).toBeUndefined();
    expect(rowOf(page, "whatsapp")).toContain(">Connect</a>");
    fresh.app.close();
    await web!.close(); web = undefined;

    const broken = await login({ whatsappSetUp: () => true });
    const after = (await send("GET", "/connections", { cookie: broken.cookie })).body;
    expect(stateOf(after, "whatsapp")).toBe("Needs attention");
    expect(after).toContain("Warden’s WhatsApp reader is not running.");
    broken.app.close();
  });

  it("redirects /services to /connections, and filters the Rules page by connector", async () => {
    const { app, cookie } = await login();
    const old = await send("GET", "/services", { cookie });
    expect(old.status).toBe(302);
    expect(old.headers.location).toBe("/connections");
    // / is the Salvor overview now, not a redirect.
    expect((await send("GET", "/", { cookie })).status).toBe(200);
    app.rules.createOwnerRule("*", "whatsapp:*", "allow", "*", null);
    app.rules.createOwnerRule("*", "notion:*", "deny", "*", null);
    const filtered = (await send("GET", "/rules?connector=whatsapp", { cookie })).body;
    expect(filtered).toContain("Only the rules for <strong>WhatsApp</strong>.");
    expect(filtered).toContain("Always allow any agent to read all your WhatsApp chats.");
    expect(filtered).not.toContain("all your Notion pages.");
    const unknown = (await send("GET", "/rules?connector=nope", { cookie })).body;
    expect(unknown).not.toContain("Only the rules for");
    expect(unknown).toContain("all your Notion pages.");
    app.close();
  });
});
