import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
    expect(rowOf(page, "gmail")).toContain('<h3>Gmail</h3><p><span class="count">3 accounts</span></p>');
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
    expect(row).toContain("</h3></div>");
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
