import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CALENDAR_READONLY, DRIVE_READONLY, GMAIL_READONLY } from "../src/google/oauth.js";
import { createWebFetchHandler } from "../src/handlers/web.js";
import { WhatsAppSource, type ReaderTransport } from "../src/messages/whatsapp.js";
import { LOCAL_TENANT } from "../src/ports/auth.js";
import { LocalConfigProvider } from "../src/ports/config.js";
import { ruleVersion } from "../src/rules.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import { makeApp } from "./helpers.js";
import { FakeCalendarApi } from "./helpers/fake-calendar.js";
import { FakeDriveApi } from "./helpers/fake-drive.js";
import { MemorySource } from "./helpers/fake-granola.js";
import { MemoryNotionSource, WIKI } from "./helpers/fake-notion.js";

const HOST = "owner.warden.example";
const CHAT = "whatsapp://chat/447700900001@s.whatsapp.net";
const API = "/api/rules/names";
const never = () => new Promise<never>(() => {});
const close: Array<() => void> = [];
afterEach(() => {
  for (const stop of close.splice(0)) stop();
  vi.restoreAllMocks();
});

function open(transport: ReaderTransport, options: { setup?: boolean; hosted?: boolean; cacheNames?: boolean } = {}) {
  const calendar = new FakeCalendarApi();
  const drive = new FakeDriveApi();
  const notion = new MemoryNotionSource();
  const app = makeApp({}, undefined, {
    messageSource: new WhatsAppSource(transport), whatsappSetUp: () => options.setup ?? true,
    calendarApiFor: () => calendar, driveApiFor: () => drive, notionSource: notion, granolaSource: new MemorySource(),
  });
  app.emailAccounts.add("work", "alex@work.example", "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 86_400_000,
    scope: [CALENDAR_READONLY, DRIVE_READONLY, GMAIL_READONLY].join(" ") });
  app.agents.add("codex");
  const chat = app.rules.setOwnerRule("codex", CHAT, "deny");
  const folder = app.rules.setOwnerRule("codex", "gdrive:folder:fldFinance", "allow");
  app.rules.setOwnerRule("codex", "gcal:calendar:family123@group.calendar.google.com", "ask");
  app.rules.setOwnerRule("codex", "notion:page:" + WIKI, "ask");
  const local = localAdmin(app, { settings: new LocalConfigProvider(app.paths.configFile) });
  close.push(() => local.close());
  const owner = { tenant: LOCAL_TENANT, user: "owner", csrf: "c".repeat(43) };
  const state = { signedIn: true, now: Date.now() };
  const handler = createWebFetchHandler(app, {
    tenant: LOCAL_TENANT, admin: local.admin, assets: new DiskAssetManifest(), originPolicy: new WebOriginPolicy(new Set([HOST])),
    ownerAuth: { authenticate: async () => state.signedIn ? owner : null }, now: () => state.now,
    cacheNames: options.cacheNames ?? true, hosted: { enabled: !!options.hosted },
  });
  const get = (path: string) => handler(new Request(`https://${HOST}${path}`, { headers: { host: HOST } }));
  const post = (path: string, fields: Record<string, string>) => handler(new Request(`https://${HOST}${path}`, {
    method: "POST", headers: { host: HOST, origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf: owner.csrf, ...fields }).toString(),
  }));
  return { app, calendar, drive, notion, chat, folder, state, admin: local.admin, get, post };
}

describe("Rules with slow sources", () => {
  it("renders immediately before, during and after a name lookup with no answer", async () => {
    const reader = vi.fn(never);
    const t = open(reader);
    const calls = [vi.spyOn(t.calendar, "calendars").mockImplementation(never), vi.spyOn(t.drive, "list").mockImplementation(never),
      vi.spyOn(t.notion, "metadata").mockImplementation(never), reader];
    const fast = async (send: () => Promise<Response>, status = 200) => {
      const start = performance.now();
      const response = await send();
      const body = await response.text();
      expect(performance.now() - start).toBeLessThan(350);
      expect(response.status).toBe(status);
      return body;
    };
    const list = () => fast(() => t.get("/rules"));
    expect(await list()).toContain("+447700900001");
    await list();
    await fast(() => t.get(`/rules/${t.chat.id}/edit`));
    await fast(() => t.post("/rules", { kind: "invalid" }), 400);
    await fast(() => t.post(`/rules/${t.chat.id}`, { decision: "invalid" }), 400);
    await fast(() => t.get("/rules/999/edit"), 404);
    await fast(() => t.post("/drive/access/folder", { agent: "codex", folder: "" }), 400);
    for (const call of calls) expect(call).not.toHaveBeenCalled();
    const pending = Promise.all([t.get(API), t.get(API)]);
    await list();
    const replies = await pending;
    await list();
    expect(JSON.parse(await fast(() => t.get(API), 503))).toEqual({ error: "Warden could not load rule names." });
    for (const reply of replies) {
      expect(reply.status).toBe(503);
      expect(await reply.json()).toEqual({ error: "Warden could not load rule names." });
    }
    for (const call of calls) expect(call).toHaveBeenCalledTimes(1);
    expect(reader).toHaveBeenCalledWith("listChats", { includeArchived: true });
  });

  it.each([true, false])("keeps partial answers and retries an empty source after a pause (cache %s)", async (cacheNames) => {
    const t = open(async () => [], { cacheNames });
    const list = vi.spyOn(t.calendar, "calendars").mockRejectedValueOnce(new Error("private detail"));
    for (let n = 0; n < 2; n++) {
      const reply = await t.get(API);
      expect(reply.status).toBe(200);
      const body = await reply.text();
      expect(body).toContain("Team wiki");
      expect(body).not.toMatch(/private detail|Family/);
    }
    expect(list).toHaveBeenCalledTimes(1);
    t.state.now += 11_000;
    expect(await (await t.get(API)).text()).toContain("Family");
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("checks the owner before and after the lookup and returns a fixed error on failure", async () => {
    const t = open(async () => []);
    const list = vi.spyOn(t.calendar, "calendars");
    t.state.signedIn = false;
    expect((await t.get(API)).status).toBe(401);
    expect(list).not.toHaveBeenCalled();
    t.state.signedIn = true;
    list.mockImplementationOnce(async () => { t.state.signedIn = false; return []; });
    expect((await t.get(API)).status).toBe(401);
    t.state.signedIn = true;
    vi.spyOn(t.admin.rules, "list").mockRejectedValue(new Error("private detail"));
    const failed = await t.get(API);
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({ error: "Warden could not load rule names." });
  });
});

it.each(["ready", "failed", "absent", "hosted"])("uses only local setup for the default table with WhatsApp %s", async (mode) => {
  const reader = vi.fn(async () => {
    if (mode === "failed") throw new Error("offline");
    return { ok: true, chats: 2, textMessages: 1, lastMessageAt: null };
  });
  const t = open(reader, { setup: mode !== "absent", hosted: mode === "hosted" });
  if (mode === "failed") expect((await t.admin.connections.status()).whatsapp.ok).toBe(false);
  reader.mockClear();
  const table = (await (await t.get("/rules")).text()).split("</table>")[0]!;
  expect(reader).not.toHaveBeenCalled();
  expect(table.includes('aria-label="Connect WhatsApp"')).toBe(mode === "absent");
  expect(table.includes("WhatsApp for Codex")).toBe(mode === "ready" || mode === "failed");
  expect(table.includes("Self-hosted macOS only")).toBe(mode === "hosted");
  if (mode !== "hosted") for (const service of ["Gmail", "Google Calendar", "Google Drive", "Notion", "Granola"]) {
    expect(table).toContain(`aria-label="${service} for Codex"`);
  }
});

it("hosted: offers the Drive folders to the rule form before the first folder rule, and the question of a removal", async () => {
  const t = open(async () => [], { hosted: true });
  t.app.rules.remove(t.folder.id);
  const reply = await (await t.get(API)).json() as { names: Record<string, { question?: string; version?: string }>; folders: string[] };
  expect(reply.folders).toContain("Finance");
  const named = Object.values(reply.names);
  expect(named.length).toBeGreaterThan(0);
  for (const label of named) expect(label).toMatchObject({ question: expect.stringContaining("?"), version: expect.any(String) });
});

it("names the Allow rules in the questions for all WhatsApp chats and all of Drive", async () => {
  const t = open(async () => [{ uri: CHAT, kind: "person", name: "Sam Example" }]);
  t.app.rules.setOwnerRule("codex", CHAT, "allow");
  const chats = t.app.rules.setOwnerRule("codex", "whatsapp:*", "deny");
  const drive = t.app.rules.setOwnerRule("codex", "gdrive:*", "deny");
  const key = ruleVersion(drive);
  const cold = await (await t.get("/rules")).text();
  const row = cold.split(`<tr data-name-key="${key}">`)[1]?.split("</tr>")[0];
  const response = await t.get(API);
  expect(response.status).toBe(200);
  const { names } = await response.json();
  expect(names[ruleVersion(chats)]?.question).toContain("the WhatsApp chat with Sam Example");
  expect(names[key]?.question).toContain("the Drive folder “Finance”");
  expect(row).toContain("All of Google Drive is blocked");
  expect(row).not.toContain("data-folder-name");
  expect(row).not.toContain("Finance");
  expect(row).toContain(`name="version" value="${names[key].version}"`);
  const warm = await (await t.get("/rules")).text();
  for (const rule of [chats, drive]) expect(warm).toContain(`data-confirm="${names[ruleVersion(rule)].question}"`);

  const button = { setAttribute: vi.fn() };
  const form = { dataset: { confirm: "" }, elements: { namedItem: () => ({ value: names[key].version }) }, querySelector: () => button };
  const full = {
    dataset: { nameKey: key }, textContent: "All of Google Drive is blocked for codex.", matches: () => false,
    querySelector: (selector: string) => selector === "form[data-confirm]" ? form : null,
  };
  const document = {
    addEventListener: () => {}, getElementById: (id: string) => id === "custom-title" ? {} : null,
    querySelector: () => null, querySelectorAll: (selector: string) => selector === "[data-name-key]" ? [full] : [],
  };
  runInNewContext(readFileSync(new URL("../web/assets/app.js", import.meta.url), "utf8"), {
    document, location: { pathname: "/rules" }, window: { addEventListener: () => {} }, fetch: async () => Response.json({ names, folders: [] }),
  });
  await vi.waitFor(() => expect(form.dataset.confirm).toBe(names[key].question));
  expect(full.textContent).toBe("All of Google Drive is blocked for codex.");
  expect(button.setAttribute).not.toHaveBeenCalled();
});

it("looks up names for a removal without JavaScript and after the effect changes", async () => {
  const t = open(async () => [{ uri: CHAT, kind: "person", name: "Sam Example" }], { cacheNames: false });
  const first = await t.post(`/rules/${t.folder.id}/delete`, {});
  expect(first.status).toBe(200);
  expect(await first.text()).toContain("the Drive folder “Finance”");

  const chats = t.app.rules.setOwnerRule("codex", "whatsapp:*", "deny");
  const page = await (await t.get("/rules")).text();
  const version = new RegExp(`name="version" value="(${ruleVersion(chats)}\\.[a-f0-9]+)"`).exec(page)![1]!;
  t.app.rules.setOwnerRule("codex", CHAT, "allow");
  const changed = await t.post(`/rules/${chats.id}/delete`, { confirmed: "1", version });
  expect(changed.status).toBe(409);
  expect(await changed.text()).toContain("the WhatsApp chat with Sam Example");
});

it("updates the page, folder suggestions and delete text together, and preserves the version", async () => {
  const t = open(async () => [
    { uri: CHAT, kind: "person", name: "Sam <Example>" },
    { uri: "whatsapp://chat/447700900002@s.whatsapp.net", kind: "person", name: "Unrelated contact" },
  ]);
  const cold = await (await t.get("/rules")).text();
  const key = ruleVersion(t.folder);
  expect(cold).toContain(`data-name-key="${key}"`);
  const version = new RegExp(`name="version" value="(${key}\\.[a-f0-9]+)"`).exec(cold)![1]!;
  const response = await t.get(API);
  expect(response.status).toBe(200);
  const data = await response.json();
  expect(JSON.stringify(data)).not.toContain("Unrelated contact");
  expect(data.folders).toContain("Finance");
  expect(data.names[key].version).toBe(version);
  const warm = await (await t.get("/rules")).text();
  for (const name of ["Sam &#60;Example&#62;", "Team wiki", "Family", "Finance"]) expect(warm).toContain(name);
  expect(warm).toContain('<datalist id="drive-folders">');
  expect(warm).toContain('<option value="Finance">');
  expect(warm).toContain(`data-confirm="${data.names[key].question}"`);
  expect(warm).toContain(`name="version" value="${version}"`);
  const edit = await (await t.get(`/rules/${t.folder.id}/edit`)).text();
  expect(edit).toContain(`data-name-key="${key}"`);
  expect(edit).toContain(`<span class="phrase">${data.names[key].target}</span>`);

  // Exercise the same script as a cold page, including a stale form with a different removal effect.
  const button = { setAttribute: vi.fn() };
  const summary = { setAttribute: vi.fn() };
  const form = { dataset: { confirm: "" }, elements: { namedItem: () => ({ value: version }) }, querySelector: () => button };
  const scope = { textContent: "" };
  const drive = { textContent: "" };
  const parts: Record<string, unknown> = { "form[data-confirm]": form, summary, ".rule-scope": scope, "[data-folder-name]": drive };
  const row = { dataset: { nameKey: key }, matches: (selector: string) => selector === ".rule-row", querySelector: (selector: string) => parts[selector] };
  const stale = { ...form, dataset: { confirm: "Old question" }, elements: { namedItem: () => ({ value: version + "0" }) } };
  // Missing text or actions must not prevent updates to later rows.
  const lead = { ...row, matches: (selector: string) => selector === ".lead", querySelector: () => null, textContent: "" };
  const partialForm = { ...form, dataset: { confirm: "" }, querySelector: () => null };
  const rows = [
    lead,
    { ...row, querySelector: () => null },
    { ...row, matches: () => false, querySelector: () => null },
    { ...row, querySelector: (selector: string) => selector === "form[data-confirm]" ? partialForm : null },
    row, { ...row, matches: () => false }, { ...row, querySelector: () => stale },
  ];
  const folders = { replaceChildren: vi.fn() };
  const document = {
    addEventListener: () => {}, getElementById: (id: string) => id === "drive-folders" ? folders : id === "custom-title" ? {} : null,
    querySelector: () => null, querySelectorAll: (selector: string) => selector === "[data-name-key]" ? rows : [],
  };
  const fetch = vi.fn(async () => Response.json(data));
  runInNewContext(readFileSync(new URL("../web/assets/app.js", import.meta.url), "utf8"), {
    document, location: { pathname: "/rules" }, window: { addEventListener: () => {} }, fetch,
    Option: class { constructor(public text: string, public value: string) {} },
  });
  await vi.waitFor(() => expect(scope.textContent).toContain("Finance"));
  expect(lead.textContent).toBe(`Now: ${data.names[key].sentence}.`);
  expect(partialForm.dataset.confirm).toBe(data.names[key].question);
  expect(fetch).toHaveBeenCalledWith(API);
  expect(drive.textContent).toContain("Finance");
  expect(folders.replaceChildren.mock.calls[0]).toContainEqual({ text: "Finance", value: "Finance" });
  expect(form.dataset.confirm).toBe(data.names[key].question);
  expect(stale.dataset.confirm).toBe("Old question");
  expect(button.setAttribute).toHaveBeenCalledWith("aria-label", "Delete rule: " + data.names[key].sentence);
  expect(summary.setAttribute).toHaveBeenCalledWith("aria-label", "More actions for " + data.names[key].sentence);
  t.state.now += 61_000;
  expect(await (await t.get("/rules")).text()).not.toContain("Finance”");
});

it("resolves calendar and folder names from fresh lists on POST despite a warm display cache", async () => {
  const t = open(async () => []);
  const calendar = vi.spyOn(t.calendar, "calendars");
  const folders = vi.spyOn(t.drive, "list");
  expect((await t.get(API)).status).toBe(200);
  calendar.mockResolvedValueOnce([]);
  folders.mockResolvedValueOnce({ files: [], nextPageToken: null });
  const input = { agent: "*", operation: "*", decision: "deny" };
  const event = await t.post("/rules", { ...input, kind: "gcal-calendar", target: "Family" });
  const folder = await t.post("/rules", { ...input, kind: "gdrive-folder", target: "Finance" });
  expect([event.status, folder.status]).toEqual([400, 400]);
  expect(calendar).toHaveBeenCalledTimes(2);
  expect(folders).toHaveBeenCalledTimes(2);
  expect(t.app.rules.list()).toHaveLength(4);
});
