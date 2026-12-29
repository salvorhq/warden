import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuditEntry } from "../src/audit.js";
import { driveAccess } from "../src/drive/accounts.js";
import { DRIVE, DRIVE_READONLY, GMAIL_READONLY } from "../src/google/oauth.js";
import { headline } from "../src/web/activity.js";
import { ensureWebToken } from "../src/web/auth.js";
import { connectionsPage } from "../src/web/pages.js";
import { startWeb } from "../src/web/server.js";
import { resolveTarget, TargetError } from "../src/web/targets.js";
import { ruleSentence, targetPhrase, type ChatNames } from "../src/web/words.js";
import { makeApp } from "./helpers.js";
import { FakeDriveApi } from "./helpers/fake-drive.js";

const NO_NOTION = { state: "not_connected" as const, workspace: null, tools: 0, hidden: [], changed: [], reviewedAt: null };

const ALL = `${GMAIL_READONLY} ${DRIVE_READONLY} ${DRIVE}`;
const NAMES: ChatNames = new Map([["gdrive:folder:fldFinance", { name: "Finance", kind: "folder" as const }]]);

function appWith(scopes: Record<string, string>) {
  const api = new FakeDriveApi();
  const app = makeApp({}, undefined, { driveApiFor: () => api });
  for (const [id, scope] of Object.entries(scopes)) {
    app.emailAccounts.add(id, `alex@${id}.example`, "api");
    app.emailAccounts.setStatus(id, "ok");
    app.googleTokens.save(id, { access_token: "at-secret-fictional", refresh_token: "rt-secret-fictional", expires_at: Date.now() + 86_400_000, scope });
  }
  return { app, api };
}

describe("rule words for Drive", () => {
  it("reads naturally, with the folder name and the write verbs, and shows no ID", () => {
    expect(ruleSentence({ agent: "claude-code", resource: "gdrive:folder:fldFinance", operation: "create", decision: "allow" }, NAMES))
      .toBe("Always allow Claude Code to add to the Drive folder “Finance”");
    expect(ruleSentence({ agent: "*", resource: "gdrive:folder:fldFinance", operation: "update", decision: "ask" }, NAMES))
      .toBe("Always ask before any agent changes files in the Drive folder “Finance”");
    expect(ruleSentence({ agent: "*", resource: "gdrive:folder:fldFinance", operation: "move", decision: "deny" }, NAMES))
      .toBe("Never let any agent move files into or out of the Drive folder “Finance”");
    expect(ruleSentence({ agent: "*", resource: "gdrive:*", operation: "*", decision: "deny" })).toBe("Never let any agent read all your Google Drive");
    expect(targetPhrase("gdrive:folder:fldUnknown")).toBe("a Drive folder");
    expect(targetPhrase("gdrive:file:docBudget")).toBe("a file in your Google Drive");
    expect(targetPhrase("warden://request/drive")).toBe("your Google Drive");
  });

  it("writes activity lines for each Drive tool", () => {
    const e = (over: Partial<AuditEntry>): AuditEntry => ({ ts: new Date().toISOString(), agent: "claude-code", tool: "gdrive_search", question: null,
      purpose: null, task_id: null, jev: null, items: [], approval_path: "none", weak: false, status: "ok", request_id: null, source: "gdrive", ...over });
    const returned = (n: number) => [{ resource: "gdrive:*", rule: "r", decision: "allow" as const, outcome: "returned", delivered_count: n }];
    const pending = [{ resource: "warden://request/drive", rule: "r", decision: "ask" as const, outcome: "pending" }];
    const blocked = [{ resource: "gdrive:*", rule: "r", decision: "deny" as const, outcome: "denied" }];
    expect(headline(e({ items: returned(3) }))).toBe("Claude Code searched your Google Drive and found 3 files");
    expect(headline(e({ items: returned(0) }))).toBe("Claude Code searched your Google Drive and found no files");
    expect(headline(e({ items: pending }))).toBe("Claude Code wants to search your Google Drive");
    expect(headline(e({ tool: "gdrive_list_folder", args: { folder: "gdrive:folder:fldFinance" }, items: returned(1) }), NAMES)).toBe("Claude Code looked in the Drive folder “Finance” and found 1 file");
    expect(headline(e({ tool: "gdrive_get_file", items: returned(1) }))).toBe("Claude Code saw the details of a file in your Google Drive");
    expect(headline(e({ tool: "gdrive_read_file", items: returned(1) }))).toBe("Claude Code read a file in your Google Drive");
    expect(headline(e({ tool: "gdrive_read_file", status: "not_available", items: blocked }))).toBe("Claude Code tried to read a file in your Google Drive and was blocked");
    expect(headline(e({ tool: "gdrive_create_file", args: { folder: "gdrive:folder:fldFinance", written: true }, items: returned(1) }), NAMES)).toBe("Claude Code added a file to the Drive folder “Finance”");
    expect(headline(e({ tool: "gdrive_upload_file", args: { folder: "gdrive:folder:fldFinance" }, items: pending }), NAMES)).toBe("Claude Code wants to upload a file to the Drive folder “Finance”");
    expect(headline(e({ tool: "gdrive_update_file", args: { written: true }, items: returned(1) }))).toBe("Claude Code changed a file in your Google Drive");
    expect(headline(e({ tool: "gdrive_move_file", args: { to: "gdrive:folder:fldFinance", written: true }, items: returned(1) }), NAMES)).toBe("Claude Code moved a file to the Drive folder “Finance”");
    expect(headline(e({ tool: "owner_decision", items: [{ resource: "gdrive:file:x", rule: "r", decision: "ask", approval: "deny", outcome: "denied" }] })))
      .toBe("You denied a request from Claude Code about your Google Drive");
  });
});

describe("rule targets", () => {
  it("resolves a folder by name, link or URI with the folder lister; a file only by link or URI", async () => {
    const { app } = appWith({ work: ALL });
    const driveFolders = () => app.drive.ownerFolders();
    expect(await resolveTarget(app, "gdrive-folder", "finance", { driveFolders })).toBe("gdrive:folder:fldFinance");
    expect(await resolveTarget(app, "gdrive-folder", "My Drive", { driveFolders })).toBe("gdrive:folder:rootFictional0");
    expect(await resolveTarget(app, "gdrive-folder", "https://drive.google.com/drive/folders/fldArchive", { driveFolders })).toBe("gdrive:folder:fldArchive");
    expect(await resolveTarget(app, "gdrive-folder", "gdrive:folder:fldPrivate", { driveFolders })).toBe("gdrive:folder:fldPrivate");
    expect(await resolveTarget(app, "gdrive-folder", "fldArchive", { driveFolders })).toBe("gdrive:folder:fldArchive");
    await expect(resolveTarget(app, "gdrive-folder", "Nothing", { driveFolders })).rejects.toBeInstanceOf(TargetError);
    expect(await resolveTarget(app, "gdrive-file", "https://docs.google.com/document/d/docBudget/edit", { driveFolders })).toBe("gdrive:file:docBudget");
    await expect(resolveTarget(app, "gdrive-file", "Budget 2026", { driveFolders })).rejects.toThrow(/file link/);
    expect(await resolveTarget(app, "gdrive-all", "", { driveFolders })).toBe("gdrive:*");
    // Offline: a link still works, a name does not.
    const offline = async () => { throw new Error("down"); };
    expect(await resolveTarget(app, "gdrive-folder", "https://drive.google.com/drive/folders/fldX", { driveFolders: offline })).toBe("gdrive:folder:fldX");
    await expect(resolveTarget(app, "gdrive-folder", "Finance", { driveFolders: offline })).rejects.toThrow(/cannot list/);
  });

  it("refuses a folder name when one account's folder list fails, but a link still works", async () => {
    const home = new FakeDriveApi();
    const work = new FakeDriveApi();
    work.store.set("fldWorkFinance", { id: "fldWorkFinance", name: "Finance", mimeType: "application/vnd.google-apps.folder", owners: [{ displayName: "Alex", me: true }] });
    work.list = async () => { throw new Error("fictional outage"); };
    const apis: Record<string, FakeDriveApi> = { "alex@home.example": home, "alex@work.example": work };
    const app = makeApp({}, undefined, { driveApiFor: (row) => apis[row.address]! });
    for (const id of ["home", "work"]) {
      app.emailAccounts.add(id, `alex@${id}.example`, "api");
      app.emailAccounts.setStatus(id, "ok");
      app.googleTokens.save(id, { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 86_400_000, scope: ALL });
    }
    const driveFolders = () => app.drive.ownerFolders();
    // Before this fix, the failed account was skipped and "Finance" became the home account's folder.
    await expect(resolveTarget(app, "gdrive-folder", "Finance", { driveFolders })).rejects.toThrow(/alex@work\.example.*did not save the rule.*folder link/);
    expect(await resolveTarget(app, "gdrive-folder", "https://drive.google.com/drive/folders/fldWorkFinance", { driveFolders })).toBe("gdrive:folder:fldWorkFinance");
    expect(await resolveTarget(app, "gdrive-folder", "gdrive:folder:fldFinance", { driveFolders })).toBe("gdrive:folder:fldFinance");
  });

  it("refuses a folder name when the folder list stopped at the page limit", async () => {
    const { app, api } = appWith({ work: ALL });
    for (let i = 0; i < 500; i++) {
      api.store.set(`fldMany${i}`, { id: `fldMany${i}`, name: `Project ${i}`, mimeType: "application/vnd.google-apps.folder", owners: [{ displayName: "Alex", me: true }] });
    }
    await expect(resolveTarget(app, "gdrive-folder", "Finance", { driveFolders: () => app.drive.ownerFolders() }))
      .rejects.toThrow(/cannot list all your Drive folders.*folder link/);
  });

  it("refuses the 'root' alias as a folder rule target: My Drive must be chosen by name, so the rule has the real ID", async () => {
    const { app } = appWith({ work: ALL });
    const driveFolders = () => app.drive.ownerFolders();
    for (const value of ["gdrive:folder:root", "https://drive.google.com/drive/folders/root"]) {
      await expect(resolveTarget(app, "gdrive-folder", value, { driveFolders })).rejects.toThrow(/My Drive by its name/);
    }
  });
});

describe("connections page", () => {
  it("counts read access as connected, notes read only, and keeps the reconsent command, with no token", () => {
    const { app } = appWith({ alpha: ALL, beta: `${GMAIL_READONLY} ${DRIVE_READONLY}`, gamma: GMAIL_READONLY });
    const view = { whatsapp: { ok: false as const, cause: "not_configured" as const, detail: "x" }, accounts: app.emailAccounts.list(),
      drive: driveAccess(app.emailAccounts, app.googleTokens), calendar: [], notion: NO_NOTION, agents: [] };
    const page = connectionsPage(view, Date.now()).html;
    expect(page).toContain('<h3><button type="button" class="svc-open" data-row-open="google-details" aria-haspopup="dialog" aria-label="Google Drive details">Google Drive</button></h3>');
    expect(page).toMatch(/id="google-drive">[\s\S]*?<span class="count">2 accounts<\/span>[\s\S]*?<span class="pill allow">Healthy<\/span>/);
    expect(page).toContain('<li>Drive <span class="note">read only</span></li>');
    expect(page).toContain("file changes");
    expect(page).toContain("warden google reconsent beta");
    expect(page).toContain("warden google reconsent gamma");
    expect(page).toContain("<dt>Drive</dt><dd>Read files only</dd>");
    expect(page).toContain("<dt>Drive</dt><dd>Off</dd>");
    expect(page).not.toContain("Needs attention");
    expect(page).not.toContain("secret-fictional");
  });

  it("asks to connect Gmail first when no Google account exists", () => {
    const page = connectionsPage({ whatsapp: { ok: false, cause: "not_configured", detail: "x" }, accounts: [], drive: [], calendar: [], notion: NO_NOTION, agents: [] }, Date.now()).html;
    expect(page).toMatch(/id="google-drive">[\s\S]*?data-open="connect-google-drive"/);
    expect(page).toContain("One Google sign-in also asks for Google Calendar and Google Drive.");
  });
});

describe("web app with Drive rules", () => {
  let dir: string; let tokenPath: string; let token: string;
  let web: Awaited<ReturnType<typeof startWeb>> | undefined;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "warden-web-gdrive-")); tokenPath = join(dir, "web-token"); token = ensureWebToken(tokenPath).token; });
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
  async function login() {
    const form = await send("GET", "/login");
    const done = await send("POST", "/login", { cookie: cookieOf(form, "warden_login")!, form: { csrf: csrfOf(form.body), token } });
    const cookie = cookieOf(done, "warden_session")!;
    return { cookie, csrf: csrfOf((await send("GET", "/rules", { cookie })).body) };
  }

  it("adds a per-folder write rule by name, refuses broad write allows, and shows sentences and the Drive card", async () => {
    const { app } = appWith({ work: ALL });
    app.agents.add("claude-code");
    web = await startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath });
    const { cookie, csrf } = await login();
    const create = (form: Record<string, string>) => send("POST", "/rules", { cookie, form: { csrf, agent: "claude-code", operation: "*", note: "", ...form } });
    expect((await create({ kind: "gdrive-folder", target: "Finance", decision: "allow", operation: "create" })).status).toBe(303);
    expect(app.rules.list().map((r) => [r.resource, r.operation, r.decision])).toEqual([["gdrive:folder:fldFinance", "create", "allow"]]);
    expect((await send("GET", "/api/rules/names", { cookie })).status).toBe(200);
    const page = await send("GET", "/rules", { cookie });
    expect(page.body).toContain("Always allow Claude Code to add to the Drive folder “Finance”.");
    expect(page.body).toContain('value="gdrive-folder"');
    expect(page.body).toContain("Changing (Notion, calendar events, Drive files or Gmail drafts)");

    for (const kind of ["gdrive-all", "gdrive-file"]) {
      const bad = await create({ kind, target: kind === "gdrive-file" ? "https://docs.google.com/document/d/docBudget/edit" : "", decision: "allow", operation: "update" });
      expect(bad.status).toBe(400);
      expect(bad.body).toContain("choose one Drive folder");
    }
    expect((await create({ kind: "email-all", target: "", decision: "allow", operation: "move" })).body).toContain("choose one email account");
    expect((await create({ kind: "gdrive-all", target: "", decision: "ask", operation: "digest" })).body).toContain("Google Drive has no digest.");
    expect((await create({ kind: "gdrive-all", target: "", decision: "deny", operation: "move" })).status).toBe(303);

    const services = await send("GET", "/connections", { cookie });
    expect(services.body).toMatch(/id="google-drive">[\s\S]*?Healthy</);
    expect(services.body).toContain("v3-drive.svg");
    expect((await send("GET", "/static/v3-drive.svg")).status).toBe(200);
    expect((await send("GET", "/static/googledrive-simple.svg")).status).toBe(200);
  });
});

describe("review fixes (web)", () => {
  it("a file link in the folder field is refused, not saved as a dead folder rule", async () => {
    const { app } = appWith({ work: ALL });
    await expect(resolveTarget(app, "gdrive-folder", "https://docs.google.com/document/d/FileAbc123/edit", { driveFolders: async () => ({ folders: [], failed: [], truncated: [] }) })).rejects.toBeInstanceOf(TargetError);
  });

  it("an approved search counts its files once", () => {
    const entry: AuditEntry = { ts: new Date().toISOString(), agent: "claude-code", tool: "gdrive_search", question: null, purpose: null, task_id: null, jev: null,
      approval_path: "elicitation", weak: false, status: "ok", request_id: "req_x", source: "gdrive", items: [
        { resource: "gdrive:*", rule: "rule: ask (default)", decision: "ask", outcome: "returned", delivered_count: 3 },
        { resource: "warden://request/drive", rule: "query approval", decision: "ask", approval: "allow_once", outcome: "returned", delivered_count: 3 }] };
    expect(headline(entry)).toBe("Claude Code searched your Google Drive and found 3 files");
  });

  it("the target cache does not keep an empty answer", async () => {
    const { targetCache } = await import("../src/web/pickers.js");
    let calls = 0;
    const cached = targetCache(async () => (++calls === 1 ? [] : [{ resource: "gdrive:folder:a", name: "A", detail: null }]), () => 0);
    expect(await cached()).toEqual([]);
    await Promise.resolve();
    expect((await cached()).map((o) => o.name)).toEqual(["A"]);
    expect(calls).toBe(2);
  });
});
