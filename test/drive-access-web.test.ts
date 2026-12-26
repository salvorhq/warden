import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DRIVE, DRIVE_READONLY, GMAIL_READONLY } from "../src/google/oauth.js";
import { ensureWebToken } from "../src/web/auth.js";
import { startWeb } from "../src/web/server.js";
import { removalVersions } from "../src/web/pages/rules.js";
import { FakeApprover, makeApp } from "./helpers.js";
import { FakeDriveApi } from "./helpers/fake-drive.js";

/** the owner allows Drive folders and the Full Drive access option in the web app. Fictional data only. */
const ALL = `${GMAIL_READONLY} ${DRIVE_READONLY} ${DRIVE}`;
const P = { purpose: "Prepare the owner's budget review" };

let dir: string; let tokenPath: string; let token: string;
let web: Awaited<ReturnType<typeof startWeb>> | undefined;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "warden-web-access-")); tokenPath = join(dir, "web-token"); token = ensureWebToken(tokenPath).token; });
afterEach(async () => { await web?.close(); web = undefined; rmSync(dir, { recursive: true, force: true }); });

function send(method: string, path: string, opts: { cookie?: string; form?: Record<string, string> } = {}) {
  const body = opts.form ? new URLSearchParams(opts.form).toString() : undefined;
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: web!.port, method, path, headers: { Host: `127.0.0.1:${web!.port}`,
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      ...(body !== undefined ? { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": String(Buffer.byteLength(body)), Origin: `http://127.0.0.1:${web!.port}` } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
const cookieOf = (r: { headers: Record<string, unknown> }, name: string) => ((r.headers["set-cookie"] as string[] | undefined) ?? []).find((c) => c.startsWith(`${name}=`))?.split(";")[0];
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;

async function start() {
  const api = new FakeDriveApi();
  const app = makeApp({}, undefined, { driveApiFor: () => api });
  app.emailAccounts.add("work", "alex@work.example", "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 86_400_000, scope: ALL });
  const agent = app.agents.add("claude-code").agent;
  web = await startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath });
  const form = await send("GET", "/login");
  const done = await send("POST", "/login", { cookie: cookieOf(form, "warden_login")!, form: { csrf: csrfOf(form.body), token } });
  const cookie = cookieOf(done, "warden_session")!;
  const csrf = csrfOf((await send("GET", "/rules", { cookie })).body);
  const post = (path: string, fields: Record<string, string>) => send("POST", path, { cookie, form: { csrf, ...fields } });
  const read = (file: string) => app.drive.readFile({ agent: app.agents.get(agent.id)!, approver: new FakeApprover("elicitation") }, { file, ...P });
  return { app, api, cookie, csrf, post, read, page: () => send("GET", "/rules", { cookie }) };
}

describe("Google Drive access on the Rules page", () => {
  it("starts closed: no folder is allowed and Full Drive access is off", async () => {
    const s = await start();
    const page = (await s.page()).body;
    expect(page).toContain("Google Drive access");
    expect(page).toContain("Agents have no access to your Google Drive until you allow a folder here.");
    expect(page).toContain("No folder is allowed. No agent can use your Google Drive.");
    expect(page).toContain("Full Drive access");
    expect(page).toMatch(/Full Drive access <span class="tag ok">Off<\/span>/);
    expect(page).toContain("It is off by default.");
    expect(page).toContain("Turn on full Drive access");
    expect(s.app.rules.list()).toEqual([]);
    expect((await s.read("docBudget")).content).toBeNull();
  });

  it("allows a folder by name: the rule is an allow for any kind of request, and the agent then reads inside it", async () => {
    const s = await start();
    const done = await s.post("/drive/access/folder", { agent: "claude-code", folder: "Finance" });
    expect(done.status).toBe(303);
    expect(s.app.rules.list().map((r) => [r.agent, r.resource, r.operation, r.decision, r.source])).toEqual([["claude-code", "gdrive:folder:fldFinance", "*", "allow", "owner"]]);
    expect((await send("GET", "/api/rules/names", { cookie: s.cookie })).status).toBe(200);
    const page = (await s.page()).body;
    expect(page).toContain("Claude Code can use the Drive folder “Finance”, and the folders inside it.");
    expect(page).not.toContain("No folder is allowed.");
    expect((await s.read("docBudget")).content?.text).toContain("Budget 2026");
    expect((await s.read("txtNotes")).content).toBeNull();
    expect(s.app.audit.tail(5).some((t) => t.entry.tool === "rule_change")).toBe(true);
  });

  it("refuses an unknown folder, a file link and a missing agent name without saving a rule", async () => {
    const s = await start();
    const unknown = await s.post("/drive/access/folder", { agent: "claude-code", folder: "Nothing here" });
    expect(unknown.status).toBe(400);
    expect(unknown.body).toContain("No Drive folder has this name.");
    expect((await s.post("/drive/access/folder", { agent: "claude-code", folder: "https://docs.google.com/document/d/docBudget/edit" })).status).toBe(400);
    expect((await s.post("/drive/access/folder", { agent: "bad agent!", folder: "Finance" })).status).toBe(400);
    expect(s.app.rules.list()).toEqual([]);
  });

  it("removes an allowed folder with the delete button, and the agent loses access at once", async () => {
    const s = await start();
    await s.post("/drive/access/folder", { agent: "*", folder: "Finance" });
    expect((await s.read("docBudget")).content).not.toBeNull();
    const id = s.app.rules.list()[0]!.id;
    expect((await s.post(`/rules/${id}/delete`, { confirmed: "1", version: removalVersions(s.app.rules.list())(s.app.rules.get(id)!) })).status).toBe(303);
    expect((await s.read("docBudget")).content).toBeNull();
  });

  it("Full Drive access is an opt-in: on makes one allow rule for all of Drive, off removes it", async () => {
    const s = await start();
    expect((await s.read("txtNotes")).content).toBeNull();
    expect((await s.post("/drive/access/full", { agent: "claude-code", confirmed: "1" })).status).toBe(303);
    expect(s.app.rules.list().map((r) => [r.agent, r.resource, r.operation, r.decision])).toEqual([["claude-code", "gdrive:*", "*", "allow"]]);
    const page = (await s.page()).body;
    expect(page).toMatch(/Full Drive access <span class="tag deny">On<\/span>/);
    expect(page).toContain("Full Drive access is on for claude code.");
    expect((await s.read("txtNotes")).content).not.toBeNull();
    // A second click is not a second rule.
    expect((await s.post("/drive/access/full", { agent: "claude-code", confirmed: "1" })).status).toBe(400);
    const id = s.app.rules.list()[0]!.id;
    await s.post(`/rules/${id}/delete`, { confirmed: "1", version: removalVersions(s.app.rules.list())(s.app.rules.get(id)!) });
    expect(s.app.rules.list()).toEqual([]);
    expect((await s.read("txtNotes")).content).toBeNull();
  });

  it("an ask rule or a deny rule on all of Drive never shows as Off", async () => {
    const s = await start();
    s.app.rules.setOwnerRule("claude-code", "gdrive:*", "ask");
    const ask = (await s.page()).body;
    expect(ask).toMatch(/Full Drive access <span class="tag ask">Ask me<\/span>/);
    expect(ask).toContain("Full Drive access needs your approval each time for claude code.");
    expect(ask).toContain("An agent can use your Google Drive only when you approve the request.");
    expect(ask).not.toMatch(/No agent can use your Google Drive|Agents have no access|class="tag ok">Off/);
    s.app.rules.setOwnerRule("claude-code", "gdrive:*", "deny");
    const deny = (await s.page()).body;
    expect(deny).toMatch(/Full Drive access <span class="tag ok">Blocked<\/span>/);
    expect(deny).toContain("All of Google Drive is blocked for claude code.");
    expect(deny).toContain("No folder is allowed. Your rules block Google Drive.");
  });

  it("needs the login and the form token", async () => {
    const s = await start();
    const anonymous = await send("POST", "/drive/access/full", { form: { agent: "*" } });
    expect(anonymous.headers.location).toMatch(/\/login/);
    const noToken = await send("POST", "/drive/access/full", { cookie: s.cookie, form: { agent: "*" } });
    expect(noToken.headers.location ?? "").not.toMatch(/ok=drive-full/);
    expect(s.app.rules.list()).toEqual([]);
  });
});

it("restores the original Drive section and the fields after a folder error", async () => {
  const s = await start();
  const fields = { agent: "claude-code", folder: "Missing folder" };
  const page = await send("GET", "/connections", { cookie: s.cookie });
  expect(page.body).toContain('name="drive_from" value="/connections"');
  const retry = await s.post("/drive/access/folder", { ...fields, drive_from: "/connections" });
  expect(retry.status).toBe(400);
  expect(retry.body).toMatch(/<h1>Integrations<\/h1>[^]*flash error[^]*<details class="card drive" open>/);
  expect(retry.body).toContain('name="folder" value="Missing folder"');
  expect(retry.body).toContain('value="claude-code" selected');
  const filtered = await s.post("/drive/access/folder", { ...fields, connector: "google-drive" });
  expect(filtered.body).toContain("Only the rules for <strong>Google Drive</strong>");
  expect(filtered.body).toContain('name="folder" value="Missing folder"');
  expect(s.app.rules.list()).toEqual([]);
});

it("retains the Drive filter through both menus and the server confirmation", async () => {
  const s = await start();
  await s.post("/drive/access/folder", { agent: "*", folder: "Finance" });
  const path = `/rules/${s.app.rules.list()[0]!.id}/delete`;
  const page = (await send("GET", "/rules?connector=google-drive", { cookie: s.cookie })).body;
  expect(page).toContain('action="/drive/access/full" class="inline-form" data-confirm-style="danger"');
  const menus = page.match(/<details class="overflow">[^]*?<\/details>/g)!;
  expect(menus).toHaveLength(2);
  for (const menu of menus) {
    expect(menu).toContain('name="connector" value="google-drive"');
    expect(menu).toContain(`action="${path}"`);
    expect(menu).toContain(">Edit</a>");
    expect(menu).toContain(">Delete</button>");
    expect(menu).not.toContain("trash-button");
  }
  const confirm = await s.post(path, { connector: "google-drive" });
  expect(confirm.body).toContain('name="connector" value="google-drive"');
  const version = /name="version" value="([^"]+)"/.exec(confirm.body)![1]!;
  const done = await s.post(path, { connector: "google-drive", version, confirmed: "1" });
  expect(done.headers.location).toBe("/rules?ok=deleted&connector=google-drive");
});

describe.each([
  { page: "/rules?connector=google-drive", field: "connector", value: "google-drive", query: "?connector=google-drive", result: "/rules?ok=RESULT&connector=google-drive" },
  { page: "/connections", field: "drive_from", value: "/connections", query: "?drive_from=/connections", result: "/connections?ok=RESULT" },
])("Drive access from $page", ({ page, field, value, query, result }) => {
  const hidden = `name="${field}" value="${value}"`;
  const fields = { agent: "claude-code", [field]: value };
  const get = async (cookie: string, url: string) => (await send("GET", url, { cookie })).body;
  it("returns to the same page after a folder save, Edit, Back, Cancel and an edit retry", async () => {
    const s = await start();
    const saved = await s.post("/drive/access/folder", { ...fields, folder: "Finance" });
    expect(saved.headers.location).toBe(result.replace("RESULT", "drive-folder"));
    const list = await get(s.cookie, String(saved.headers.location));
    expect(list).toContain("The folder is allowed.");
    if (page === "/connections") expect(list).toContain('<details class="card drive" open>');
    const path = `/rules/${s.app.rules.list()[0]!.id}`;
    const edit = `${path}/edit${query}`;
    expect(list).toContain(`href="${edit}">Edit</a>`);
    const retry = await s.post(path, { ...fields, decision: "invalid" });
    expect(retry.status).toBe(400);
    for (const html of [await get(s.cookie, edit), retry.body]) {
      expect(html).toContain(`href="${page}">← Back to`);
      expect(html).toContain(`href="${page}">Cancel</a>`);
      expect(html).toContain(hidden);
    }
    const updated = await s.post(path, { ...fields, decision: "ask", operation: "*" });
    expect(updated.headers.location).toBe(result.replace("RESULT", "updated"));
    expect(await get(s.cookie, String(updated.headers.location))).toContain("The rule is changed.");
  });

  it.each(["Delete", "Turn off"])("keeps the source for %s, Cancel and a stale confirmation", async (label) => {
    const s = await start();
    if (label === "Delete") await s.post("/drive/access/folder", { ...fields, folder: "Finance" });
    else await s.post("/drive/access/full", { ...fields, confirmed: "1" });
    const path = `/rules/${s.app.rules.list()[0]!.id}`;
    const action = `${path}/delete`;
    const list = await get(s.cookie, page);
    const menu = list.split(`action="${action}"`).slice(1).map((part) => part.split("</form>")[0]!)
      .find((form) => form.includes(`>${label}</button>`));
    expect(menu).toContain(hidden);
    const ask = await s.post(action, { [field]: value });
    const version = (html: string) => /name="version" value="([^"]+)"/.exec(html)![1]!;
    expect(ask.status).toBe(200);
    const update = await s.post(path, { ...fields, decision: "allow", operation: "*", note: "Updated" });
    expect(update.status).toBe(303);
    const retry = await s.post(action, { [field]: value, confirmed: "1", version: version(ask.body) });
    expect(retry.status).toBe(409);
    for (const html of [ask.body, retry.body]) {
      expect(html).toContain(hidden);
      expect(html).toContain(`href="${page}">Cancel</a>`);
    }
    const done = await s.post(action, { [field]: value, confirmed: "1", version: version(retry.body) });
    expect(done.headers.location).toBe(result.replace("RESULT", "deleted"));
    const returned = await get(s.cookie, String(done.headers.location));
    expect(returned).toContain("The rule is deleted.");
    if (page === "/connections") expect(returned).toContain('<details class="card drive" open>');
  });

  it("keeps the source through full access confirmation without a referrer", async () => {
    const s = await start();
    const path = "/drive/access/full";
    const form = (await get(s.cookie, page)).split(`action="${path}"`)[1]!.split("</form>")[0]!;
    expect(form).toContain(hidden);
    const ask = await s.post(path, fields);
    expect(ask.body).toContain(hidden);
    expect(ask.body).toContain(`href="${page}">Cancel</a>`);
    const saved = await s.post(path, { ...fields, confirmed: "1" });
    expect(saved.headers.location).toBe(result.replace("RESULT", "drive-full"));
    const html = await get(s.cookie, String(saved.headers.location));
    expect(html).toContain("Full Drive access is on.");
    const table = html.split('<section id="drive-full">')[1]!.split("</table>")[0]!;
    expect(table).not.toContain('class="scroll-x" tabindex');
    expect(table).toMatch(/<details class="overflow">[^]*?<button class="danger">Turn off<\/button>[^]*?<\/details>/);
  });
});
