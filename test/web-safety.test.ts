import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app.js";
import { createWebFetchHandler, type LocalSignIn, type WebFetchOptions } from "../src/handlers/web.js";
import { SettingRefusedError, type AdminApi } from "../src/ports/admin.js";
import { LOCAL_TENANT, type OwnerAuth } from "../src/ports/auth.js";
import { LocalConfigProvider } from "../src/ports/config.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import { connectionMark, disconnectIntegration, replaceCredentials } from "../src/runtime/disconnect.js";
import { ensureWebToken } from "../src/web/auth.js";
import { LocalOwnerAuth } from "../src/web/owner-auth.js";
import { removalVersions, vaultDefaultOf } from "../src/web/pages/rules.js";
import { contextFor, itemStates, openWorld } from "./golden/worlds.js";
import { connectGoogle, FakeApprover, makeApp } from "./helpers.js";
import { confirmationDialog } from "./web-confirmation.js";

/** Stage A of the web audit: hosted rule changes, the confirmation without a script, and the error pages. */
const HOST = "owner.warden.example";
const ORIGIN = `https://${HOST}`;
const CSRF = "c".repeat(43);
const BROWSER = { accept: "text/html,application/xhtml+xml,*/*;q=0.8" };

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

function open(app: App = connectGoogle(makeApp()), extra: Partial<WebFetchOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "warden-web-safety-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const own = localAdmin(app, { settings: new LocalConfigProvider(join(dir, "config.yaml")), webTokenPath: join(dir, "web-token") });
  cleanups.push(() => own.close());
  const owner = { on: true };
  const ownerAuth: OwnerAuth = { authenticate: async () => owner.on ? { tenant: LOCAL_TENANT, user: "sam", csrf: CSRF } : null };
  const handler = createWebFetchHandler(app, { tenant: LOCAL_TENANT, ownerAuth, admin: own.admin, assets: new DiskAssetManifest(), originPolicy: new WebOriginPolicy(new Set([HOST])), ...extra });
  const send = async (method: string, path: string, headers: Record<string, string> = {}, body?: string) => {
    const r = await handler(new Request(`${ORIGIN}${path}`, { method, headers: { host: HOST, ...headers }, ...(body === undefined ? {} : { body }) }));
    return { status: r.status, type: r.headers.get("content-type") ?? "", location: r.headers.get("location"), headers: r.headers, body: await r.text() };
  };
  const get = (path: string, headers: Record<string, string> = BROWSER) => send("GET", path, headers);
  const post = (path: string, fields: Record<string, string> = {}, headers: Record<string, string> = {}) => send("POST", path,
    { ...BROWSER, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", ...headers }, new URLSearchParams({ csrf: CSRF, ...fields }).toString());
  return { app, admin: own.admin as AdminApi, owner, send, get, post };
}
type Harness = ReturnType<typeof open>;

const text = (value: string) => value.replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)));
/** The hidden fields of the form on the confirmation page, as a browser sends them. */
function confirmForm(page: string) {
  const step = /<section class="card" id="confirm-step">([\s\S]*?)<\/section>/.exec(page)?.[1] ?? "";
  return {
    question: text(/<p>([\s\S]*?)<\/p>/.exec(step)?.[1] ?? ""),
    action: /action="([^"]+)"/.exec(step)?.[1] ?? "",
    cancel: text(/<a class="button ghost" href="([^"]+)">Cancel<\/a>/.exec(step)?.[1] ?? ""),
    fields: Object.fromEntries([...step.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1]!, text(m[2]!)])),
  };
}
/** The question that the shipped script shows in the modal for a form of a page, with the chosen agent. */
function modalQuestion(page: string, action: string, agent: string): string {
  const tag = new RegExp(`<form method="post" action="${action}"[^>]*>`).exec(page)![0];
  const attributes = new Map([...tag.matchAll(/ (data-[\w-]+)="([^"]*)"/g)].map((m) => [m[1]!, text(m[2]!)]));
  const asked: string[] = [];
  const submits: Array<(event: object) => void> = [];
  const document = {
    addEventListener: (type: string, handler: (event: object) => void) => { if (type === "submit") submits.push(handler); },
    getElementById: (id: string) => id === "confirmation" ? confirmationDialog((question) => asked.push(question)) : null,
    querySelector: () => null, querySelectorAll: () => [],
  };
  runInNewContext(readFileSync(new URL("../web/assets/app.js", import.meta.url), "utf8"),
    { document, window: { addEventListener() {} }, location: { pathname: "/rules", search: "" }, URLSearchParams });
  const target = { getAttribute: (name: string) => attributes.get(name) ?? null, elements: { namedItem: (name: string) => name === "agent" ? { value: agent } : null } };
  for (const submit of submits) submit({ target, submitter: { textContent: "Go" }, preventDefault() {} });
  expect(asked).toHaveLength(1);
  return asked[0]!;
}
/** The version of the removal of one rule, as the commit computes it now. */
const versionNow = (t: Harness, id: number) => removalVersions(t.app.rules.list(), vaultDefaultOf(t.app))(t.app.rules.get(id)!);
const shell = (page: string) => page.includes('class="side-nav"');

describe("a destructive form without the confirmation", () => {
  const rule = { agent: "codex", decision: "deny", operation: "*", note: "" };
  const cases: Array<[name: string, setup: (t: Harness) => Promise<{ path: string; fields: Record<string, string>; from: string; question: string }>, done: (t: Harness) => Promise<boolean>]> = [
    ["delete a rule", async (t) => {
      const { id } = await t.admin.rules.create("vault://person/dob", rule);
      return { path: `/rules/${id}/delete`, fields: {}, from: "/rules", question: "Delete this rule?" };
    }, async (t) => (await t.admin.rules.list()).length === 0],
    ["remove an allowed Drive folder", async (t) => {
      const { id } = await t.admin.rules.create("gdrive:folder:abc123DEF", { ...rule, decision: "allow" });
      return { path: `/rules/${id}/delete`, fields: {}, from: "/connections", question: "Delete this rule?" };
    }, async (t) => (await t.admin.rules.list()).length === 0],
    ["turn off full Drive access", async (t) => {
      const { id } = await t.admin.rules.create("gdrive:*", { ...rule, decision: "allow" });
      return { path: `/rules/${id}/delete`, fields: {}, from: "/rules?connector=google-drive", question: "Turn off full Drive access for Codex?" };
    }, async (t) => (await t.admin.rules.list()).length === 0],
    ["turn on full Drive access", async () => ({ path: "/drive/access/full", fields: { agent: "codex" }, from: "/rules", question: "Give Codex access to all of your Google Drive?" }),
      async (t) => (await t.admin.rules.list()).some((r) => r.resource === "gdrive:*" && r.agent === "codex")],
    ["revoke an agent", async () => ({ path: "/agents/remove", fields: { agent: "codex" }, from: "/agents", question: "Revoke Codex? Its token stops at once." }),
      async (t) => (await t.admin.agents.list()).length === 0],
  ];

  it.each(cases)("%s: asks first and changes nothing, then the confirmed form does it", async (_, setup, done) => {
    const t = open();
    t.app.agents.add("codex");
    const { path, fields, from, question } = await setup(t);
    const before = t.app.audit.tail(100).length;
    const asked = await t.post(path, fields, { referer: `${ORIGIN}${from}` });
    expect([asked.status, asked.location, shell(asked.body)]).toEqual([200, null, true]);
    expect(await done(t)).toBe(false);
    expect(t.app.audit.tail(100)).toHaveLength(before);
    const form = confirmForm(asked.body);
    expect(form).toMatchObject({ action: path, cancel: from, fields: { csrf: CSRF, confirmed: "1", ...fields } });
    expect(form.question).toContain(question);
    const confirmed = await t.post(form.action, form.fields);
    expect(confirmed.status).toBe(303);
    expect(await done(t)).toBe(true);
  });

  it("asks the same question as the modal of the Rules page, with the effect of the removal", async () => {
    const t = open();
    t.app.agents.add("codex");
    const { id } = await t.admin.rules.create("email:*", { agent: "codex", decision: "deny", operation: "*", note: "" });
    await t.admin.rules.create("email:*", { agent: "*", decision: "allow", operation: "*", note: "" });
    const page = (await t.get("/rules")).body;
    const modal = new RegExp(`action="/rules/${id}/delete"[^>]*data-confirm="([^"]*)"`).exec(page)![1]!.replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)));
    expect(modal).toContain("without your approval");
    expect(confirmForm((await t.post(`/rules/${id}/delete`)).body).question).toBe(modal);
  });

  it("two Drive folder rules without a name have different questions, with the target and the note", async () => {
    const t = open();
    t.app.agents.add("codex");
    const rules = [["gdrive:folder:abc123DEF", "Taxes"], ["gdrive:folder:xyz789GHI", "Photos"], ["gdrive:folder:noNote456", ""]] as const;
    const page = async (path: string) => (await t.get(path)).body;
    const asked: string[] = [];
    for (const [resource, note] of rules) {
      const { id } = await t.admin.rules.create(resource, { agent: "codex", decision: "allow", operation: "*", note });
      const { question } = confirmForm((await t.post(`/rules/${id}/delete`)).body);
      expect(question).toContain(`a Drive folder. Target ID: ${resource.split(":").at(-1)}.${note ? ` Note: ${note}.` : ""}`);
      expect(question.includes("Note:")).toBe(note !== "");
      expect(text(new RegExp(`action="/rules/${id}/delete"[^>]*data-confirm="([^"]*)"`).exec(await page("/rules"))![1]!)).toBe(question);
      asked.push(question);
    }
    expect(new Set(asked).size).toBe(rules.length);
    // A target that the sentence names already is not named again.
    for (const [resource, words] of [["email://domain/bank.example", "email with anyone at bank.example."], ["email:work2:*", "email in your work2 account."], ["vault://person/home_address", "“person home address”."]] as const) {
      const { id } = await t.admin.rules.create(resource, { agent: "codex", decision: "deny", operation: "*", note: "" });
      const { question } = confirmForm((await t.post(`/rules/${id}/delete`)).body);
      expect(question).toContain(words);
      expect(question).not.toContain("Target ID");
    }
    // An ID that is also a word of the sentence still shows.
    for (const word of ["Drive", "folder"]) {
      const { id } = await t.admin.rules.create(`gdrive:folder:${word}`, { agent: "codex", decision: "allow", operation: "*", note: "" });
      expect(confirmForm((await t.post(`/rules/${id}/delete`)).body).question).toContain(`a Drive folder. Target ID: ${word}.`);
    }
    // The full Drive switch has its own question. It names the note too.
    const { id } = await t.admin.rules.create("gdrive:*", { agent: "codex", decision: "allow", operation: "*", note: "Trial" });
    expect(confirmForm((await t.post(`/rules/${id}/delete`)).body).question).toContain("Turn off full Drive access for Codex? Note: Trial.");
  });

  it("a new token: the old token works until the confirmation, and the client choice stays", async () => {
    const t = open();
    const { token } = t.app.agents.add("work-laptop");
    const asked = await t.post("/agents/rotate", { agent: "work-laptop", harness: "claude" });
    const form = confirmForm(asked.body);
    expect(form.question).toBe("Make a new token for Work Laptop? The old token stops at once.");
    expect(form.fields).toMatchObject({ agent: "work-laptop", harness: "claude", confirmed: "1" });
    expect(t.app.agents.verify(token)).toBeDefined();
    expect((await t.post(form.action, form.fields)).body).toContain("Token for Work Laptop");
    expect(t.app.agents.verify(token)).toBeUndefined();
  });

  it("only the exact value 1 confirms, and the CSRF token is still necessary", async () => {
    const t = open();
    const { id } = await t.admin.rules.create("vault://person/dob", rule);
    // The version is right in each form, so only the field under test can stop the removal.
    const version = versionNow(t, id);
    expect((await t.post(`/rules/${id}/delete`, { version })).status).toBe(200);
    for (const confirmed of ["", "0", "true", "11"]) expect((await t.post(`/rules/${id}/delete`, { version, confirmed })).status, confirmed).toBe(200);
    expect((await t.post(`/rules/${id}/delete`, { version, confirmed: "1", csrf: "wrong" })).status).toBe(403);
    expect(await t.admin.rules.list()).toHaveLength(1);
    expect((await t.post(`/rules/${id}/delete`, { version, confirmed: "1" })).location).toBe("/rules?ok=deleted");
    expect(await t.admin.rules.list()).toEqual([]);
  });

  it("a rule that changed after the question stays, and the owner gets the question about the new rule", async () => {
    const t = open();
    for (const id of ["codex", "claude-code"]) t.app.agents.add(id);
    const { id } = await t.admin.rules.create("email:*", { ...rule, note: "Old note" });
    const stale = confirmForm((await t.post(`/rules/${id}/delete`)).body);
    const modal = new RegExp(`action="/rules/${id}/delete"[^>]*>.*?name="version" value="([^"]+)"`).exec((await t.get("/rules")).body)![1];
    expect(modal).toBe(stale.fields.version);
    // Another tab changes the rule: first what it does, then only its note.
    for (const [change, shown] of [[{ agent: "claude-code", decision: "ask", operation: "read", note: "Old note" }, "Always ask before Claude Code"], [{ agent: "claude-code", decision: "ask", operation: "read", note: "New <note>" }, "Note: New <note>."]] as const) {
      const before = confirmForm((await t.post(`/rules/${id}/delete`)).body);
      await t.admin.rules.update(id, change);
      const log = t.app.audit.tail(100).length;
      for (const form of [stale, before]) {
        const again = await t.post(form.action, form.fields);
        expect([again.status, again.location, shell(again.body)]).toEqual([409, null, true]);
        expect(text(again.body)).toContain("This rule changed after you opened the confirmation. Nothing was deleted.");
        expect(text(again.body)).toContain(shown);
        expect(confirmForm(again.body).fields.version).toBe(versionNow(t, id));
      }
      expect(await t.admin.rules.get(id)).toMatchObject(change);
      expect(t.app.audit.tail(100)).toHaveLength(log);
    }
    const fresh = confirmForm((await t.post(stale.action, stale.fields)).body);
    expect((await t.post(fresh.action, fresh.fields)).location).toBe("/rules?ok=deleted");
    expect(await t.admin.rules.list()).toEqual([]);
  });

  it("the commit checks the version, so a change during the last owner check does not lose the new rule", async () => {
    const t = open();
    const { id } = await t.admin.rules.create("vault://person/dob", rule);
    const form = confirmForm((await t.post(`/rules/${id}/delete`)).body);
    const remove = t.admin.rules.remove.bind(t.admin.rules);
    vi.spyOn(t.admin.rules, "remove").mockImplementationOnce(async (n, options) => {
      await t.admin.rules.update(id, { ...rule, decision: "allow" });
      return remove(n, options);
    });
    expect((await t.post(form.action, form.fields)).status).toBe(409);
    expect(await t.admin.rules.get(id)).toMatchObject({ decision: "allow" });
  });

  it("the question and the version come from one read, so a change between the reads cannot confirm another rule", async () => {
    const t = open();
    for (const id of ["codex", "claude-code"]) t.app.agents.add(id);
    const { id } = await t.admin.rules.create("vault://person/dob", rule);
    const old = versionNow(t, id);
    const question = confirmForm((await t.post(`/rules/${id}/delete`)).body).question;
    // Another tab changes the rule after the page read it, and before the page reads the list for the effect.
    const list = t.admin.rules.list.bind(t.admin.rules);
    vi.spyOn(t.admin.rules, "list").mockImplementationOnce(async () => {
      await t.admin.rules.update(id, { ...rule, agent: "claude-code", decision: "allow" });
      return list();
    });
    const form = confirmForm((await t.post(`/rules/${id}/delete`)).body);
    expect(form.question).toBe(question);
    expect(form.fields.version).toBe(old);
    // The owner confirmed the old rule, so the new one stays.
    const again = await t.post(form.action, form.fields);
    expect(again.status).toBe(409);
    expect(confirmForm(again.body).question).toContain("Claude Code");
    expect(await t.admin.rules.get(id)).toMatchObject({ agent: "claude-code", decision: "allow" });
  });

  it("another rule that changes the effect of a removal stops it, and the owner gets the question about the new effect", async () => {
    const t = open();
    t.app.agents.add("codex");
    const { id } = await t.admin.rules.create("gdrive:*", { ...rule, decision: "allow" });
    const form = confirmForm((await t.post(`/rules/${id}/delete`)).body);
    expect(form.question).toBe("Turn off full Drive access for Codex?");
    // The modal of the Rules page has the same version, so it gets the same check.
    const modal = new RegExp(`action="/rules/${id}/delete"[^>]*>.*?name="version" value="([^"]+)"`).exec((await t.get("/rules")).body)![1];
    expect(modal).toBe(form.fields.version);
    // This rule keeps the access on, so the owner did not confirm what the removal does now.
    const other = await t.admin.rules.create("gdrive:*", { ...rule, agent: "*", decision: "allow" });
    const log = t.app.audit.tail(100).length;
    const again = await t.post(form.action, form.fields);
    expect([again.status, again.location, shell(again.body)]).toEqual([409, null, true]);
    expect(text(again.body)).toContain("The effect of this removal changed after you opened the confirmation. Nothing was deleted.");
    expect(again.body).not.toContain("This rule changed");
    expect(await t.admin.rules.get(id)).toBeDefined();
    expect(t.app.audit.tail(100)).toHaveLength(log);
    const fresh = confirmForm(again.body);
    expect(fresh.question).toContain("Codex keeps full Drive access without a question from another rule.");
    expect((await t.post(fresh.action, fresh.fields)).location).toBe("/rules?ok=deleted");
    expect((await t.admin.rules.list()).map((r) => r.id)).toEqual([other.id]);
  });

  it("the commit checks the effect too, and a rule that does not change the effect stops nothing", async () => {
    const t = open();
    t.app.agents.add("codex");
    const { id } = await t.admin.rules.create("gdrive:*", { ...rule, decision: "allow" });
    const form = confirmForm((await t.post(`/rules/${id}/delete`)).body);
    // The other rule comes after every check of the handler, right before the transaction.
    const remove = t.admin.rules.remove.bind(t.admin.rules);
    vi.spyOn(t.admin.rules, "remove").mockImplementationOnce(async (n, options) => {
      await t.admin.rules.create("gdrive:*", { ...rule, agent: "*", decision: "allow" });
      return remove(n, options);
    });
    const raced = await t.post(form.action, form.fields);
    expect(raced.status).toBe(409);
    expect(await t.admin.rules.get(id)).toBeDefined();
    await t.admin.rules.create("email:*", rule);
    const next = confirmForm(raced.body);
    expect((await t.post(next.action, next.fields)).location).toBe("/rules?ok=deleted");
  });

  it("the version covers every rule that can take effect, not only the targets that the question names", async () => {
    const t = open();
    t.app.agents.add("codex");
    const { id } = await t.admin.rules.create("gdrive:*", { ...rule, decision: "deny" });
    const folder = (name: string) => t.admin.rules.create(`gdrive:folder:${name}`, { ...rule, decision: "allow" });
    for (const name of ["folderA", "folderB", "folderC"]) await folder(name);
    const fourth = await folder("folderD");
    const form = confirmForm((await t.post(`/rules/${id}/delete`)).body);
    expect(form.question).toContain("4 Allow rules");
    // The count and the words stay the same. Only the fourth target is another one.
    await t.admin.rules.remove(fourth.id);
    const fifth = await folder("folderE");
    const again = await t.post(form.action, form.fields);
    expect(again.status).toBe(409);
    expect(await t.admin.rules.get(id)).toBeDefined();
    const fresh = confirmForm(again.body);
    expect(fresh.question).toBe(form.question);
    expect(fresh.fields.version).not.toBe(form.fields.version);
    // With the first set of rules again, the version is the first one again.
    await t.admin.rules.remove(fifth.id);
    await folder("folderD");
    expect(versionNow(t, id)).toBe(form.fields.version);
  });

  it("the version covers every agent and every Ask folder that the question does not name", async () => {
    const t = open();
    const swap = async (id: number, resource: string, decision: string, from: string, to: string) => {
      const before = versionNow(t, id);
      const old = t.app.rules.list().find((r) => r.resource === resource && r.agent === from)!;
      await t.admin.rules.remove(old.id);
      await t.admin.rules.create(resource, { ...rule, agent: to, decision });
      return versionNow(t, id) !== before;
    };
    const all = async (resource: string, decision: string, count: number) => {
      for (let n = 0; n < count; n++) await t.admin.rules.create(resource, { ...rule, agent: `agent-${n}`, decision });
    };
    // More agents than the text names, each with a rule for a digest of all of Granola.
    vi.spyOn(t.app, "granolaStatus").mockReturnValue({ state: "ok" });
    const meeting = await t.admin.rules.create("granola:meeting:m1", { ...rule, agent: "*" });
    await all("granola:*", "allow", 5);
    expect(await swap(meeting.id, "granola:*", "allow", "agent-4", "agent-x")).toBe(true);
    // More agents with a rule on all of Drive than the text looks at.
    const folder = await t.admin.rules.create("gdrive:folder:shared", { ...rule, agent: "*" });
    await all("gdrive:*", "ask", 12);
    expect(await swap(folder.id, "gdrive:*", "ask", "agent-11", "agent-x")).toBe(true);
    // The text says "a folder that has an Ask rule", without its name.
    const deny = await t.admin.rules.create("gdrive:folder:closed", { ...rule, agent: "solo" });
    const ask = await t.admin.rules.create("gdrive:folder:askA", { ...rule, agent: "solo", decision: "ask" });
    const before = versionNow(t, deny.id);
    await t.admin.rules.remove(ask.id);
    await t.admin.rules.create("gdrive:folder:askB", { ...rule, agent: "solo", decision: "ask" });
    expect(versionNow(t, deny.id)).not.toBe(before);
  });

  it("a new name of a target or an agent is no change of the effect", async () => {
    const t = open();
    t.app.agents.add("codex");
    const { id } = await t.admin.rules.create("gdrive:*", { ...rule, decision: "ask" });
    await t.admin.rules.create("gdrive:folder:abc123DEF", { ...rule, decision: "allow" });
    const form = confirmForm((await t.post(`/rules/${id}/delete`)).body);
    vi.spyOn(t.app.drive, "ownerFolders").mockResolvedValue({ folders: [{ resource: "gdrive:folder:abc123DEF", name: "Taxes" }], failed: [], truncated: [], accounts: [] } as never);
    vi.spyOn(t.admin.agents, "list").mockResolvedValue([{ ...t.app.agents.get("codex")!, label: "Desk robot" }]);
    const renamed = confirmForm((await t.post(`/rules/${id}/delete`)).body);
    expect(renamed.question).toContain("Desk robot");
    expect(renamed.fields.version).toBe(form.fields.version);
    expect((await t.post(form.action, form.fields)).location).toBe("/rules?ok=deleted");
  });

  it("a full Drive rule: the Custom rules form, the Drive access form and the confirmation page ask the same question", async () => {
    const t = open();
    for (const agent of ["codex", "work-bot"]) t.app.agents.add(agent);
    const ids: number[] = [];
    for (const [agent, decision, note] of [["codex", "allow", "Trial"], ["work-bot", "ask", ""], ["*", "allow", ""]] as const) {
      ids.push((await t.admin.rules.create("gdrive:*", { agent, decision, operation: "*", note })).id);
    }
    const page = (await t.get("/rules")).body;
    for (const id of ids) {
      const modals = [...page.matchAll(new RegExp(`action="/rules/${id}/delete"[^>]*data-confirm="([^"]*)"`, "g"))].map((m) => text(m[1]!));
      const { question } = confirmForm((await t.post(`/rules/${id}/delete`)).body);
      expect(modals).toEqual([question, question]);
    }
  });

  it("a rule that another change removed first gives 404, not a success", async () => {
    const t = open();
    const { id } = await t.admin.rules.create("vault://person/dob", rule);
    const form = confirmForm((await t.post(`/rules/${id}/delete`)).body);
    const remove = t.admin.rules.remove.bind(t.admin.rules);
    vi.spyOn(t.admin.rules, "remove").mockImplementationOnce(async (n, options) => {
      await remove(n);
      return remove(n, options);
    });
    const r = await t.post(form.action, form.fields);
    expect([r.status, r.location, shell(r.body)]).toEqual([404, null, true]);
    expect(r.body).toContain("This rule does not exist.");
    expect(t.app.audit.tail(100).filter((row) => row.entry.status === "rule_deleted")).toHaveLength(1);
  });

  it("a confirmation without a version asks again, and a rule that is gone gives 404", async () => {
    const t = open();
    const { id } = await t.admin.rules.create("vault://person/dob", rule);
    const asked = await t.post(`/rules/${id}/delete`, { confirmed: "1" });
    expect(asked.status).toBe(200);
    expect(asked.body).not.toContain("This rule changed");
    expect(await t.admin.rules.list()).toHaveLength(1);
    const form = confirmForm(asked.body);
    await t.admin.rules.remove(id);
    expect((await t.post(form.action, form.fields)).status).toBe(404);
  });

  it("full Drive access: the modal and the confirmation page ask the same question for each agent", async () => {
    const t = open();
    for (const id of ["codex", "work-bot"]) t.app.agents.add(id);
    t.app.emailAccounts.setStatus("work", "ok");
    t.app.googleTokens.save("work", { access_token: "at", refresh_token: "rt", expires_at: Date.now() + 3_600_000, scope: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.readonly" });
    // An agent without a token that still has a rule has the same name, so the pages add the ID.
    await t.admin.rules.create("email:*", { ...rule, agent: "work_bot" });
    for (const [agent, name] of [["*", "any agent"], ["codex", "Codex"], ["work-bot", "Work Bot (work-bot)"]] as const) {
      const question = `Give ${name} access to all of your Google Drive?`;
      expect(confirmForm((await t.post("/drive/access/full", { agent })).body).question).toBe(question);
      for (const path of ["/rules", "/connections"]) expect(modalQuestion((await t.get(path)).body, "/drive/access/full", agent), path).toBe(question);
    }
  });

  it("Cancel goes only to a page of this app", async () => {
    const t = open();
    const { id } = await t.admin.rules.create("vault://person/dob", rule);
    const cancel = async (headers: Record<string, string>) => confirmForm((await t.post(`/rules/${id}/delete`, {}, headers)).body).cancel;
    expect(await cancel({ referer: `${ORIGIN}/rules?connector=notion&ok=created` })).toBe("/rules?connector=notion");
    for (const referer of ["https://evil.example/rules", `${ORIGIN}/agents/rotate`, `${ORIGIN}//evil.example`, "javascript:alert(1)", "nothing"]) expect(await cancel({ referer }), referer).toBe("/rules");
    expect(await cancel({})).toBe("/rules");
  });

  it("the session ended: no question and no data", async () => {
    const t = open();
    const { id } = await t.admin.rules.create("vault://person/dob", rule);
    const get = t.admin.rules.get.bind(t.admin.rules);
    vi.spyOn(t.admin.rules, "get").mockImplementation(async (n) => { t.owner.on = false; return get(n); });
    const r = await t.post(`/rules/${id}/delete`);
    expect([r.status, r.body]).toEqual([401, "Sign in first."]);
  });
});

describe("Withdraw approval", () => {
  async function approved() {
    const world = await openWorld("vault");
    const ctx = contextFor(world, new FakeApprover("none"), "owner");
    const { request_id: id } = (await world.read(ctx) as { pending: { request_id: string } }).pending;
    const t = open(world.app);
    await t.admin.approvals.decide(id, "allow_once");
    return { world, id, t };
  }

  it("the list and the details page name the request and the effect in the modal", async () => {
    const { id, t } = await approved();
    const title = /class="subject"[^>]*>([^<]+)</.exec((await t.get("/approvals")).body)![1]!;
    for (const path of ["/approvals", `/approvals/${id}`]) {
      const { body } = await t.get(path);
      const form = new RegExp(`<form method="post" action="/approvals/${id}/withdraw"[^>]*>`).exec(body)![0];
      expect(form).toContain('data-confirm-style="danger"');
      expect(form).toContain(title);
      expect(form).toContain("This denies the request. It works only before the delivery starts.");
      expect(body.replace(form, "")).not.toContain("denies the request");
    }
  });

  it("asks first without a script, keeps the approval, and withdraws after the confirmation", async () => {
    const { world, id, t } = await approved();
    const asked = await t.post(`/approvals/${id}/withdraw`, { sort: "oldest" }, { referer: `${ORIGIN}/approvals/${id}?sort=oldest` });
    expect(itemStates(world, id)).toEqual(["approved_once"]);
    const form = confirmForm(asked.body);
    expect(form.question).toMatch(/^Withdraw the approval for ".+ from Golden Agent"\? This denies the request\./);
    expect(form.cancel).toBe(`/approvals/${id}?sort=oldest`);
    const done = await t.post(form.action, form.fields);
    expect([done.status, done.location]).toEqual([303, "/approvals?ok=withdrawn&sort=oldest"]);
    expect(itemStates(world, id)).toEqual(["denied"]);
  });

  it("names the selected item, and withdraws only that item", async () => {
    const t = open();
    t.app.agents.add("codex");
    const items = [["vault://person/dob", "Date of birth"], ["vault://preferences/wines", "Favorite wines"]].map(([uri, description]) => ({ uri: uri!, description: description!, reason: "ask" }));
    const make = (some: typeof items) => t.app.pending.create({ agent: "codex", approvalMode: "owner", question: "Which gift?", purpose: "Buy a gift", taskId: null, items: some }, 24).id;
    const id = make(items);
    await t.admin.approvals.decide(id, "allow_once");
    const form = confirmForm((await t.post(`/approvals/${id}/withdraw`, { resource: items[1]!.uri })).body);
    expect(form.question).toBe('Withdraw the approval for "Favorite wines" in the request "Which gift?" from Codex? This denies only this item. The other items in the request do not change. It works only before the delivery starts.');
    expect(form.fields.resource).toBe(items[1]!.uri);
    // Without an item, the question is about the whole request, as before.
    expect(confirmForm((await t.post(`/approvals/${id}/withdraw`)).body).question).toBe('Withdraw the approval for "Which gift?" from Codex? This denies the request. It works only before the delivery starts.');
    expect((await t.post(form.action, form.fields)).status).toBe(303);
    expect((await t.admin.approvals.show(id)).items.map((item) => [item.resource, item.state])).toEqual([[items[0]!.uri, "approved_once"], [items[1]!.uri, "denied"]]);
    // The only item of a request: there are no other items to speak of.
    const single = make(items.slice(0, 1));
    await t.admin.approvals.decide(single, "allow_once");
    const { question } = confirmForm((await t.post(`/approvals/${single}/withdraw`, { resource: items[0]!.uri })).body);
    expect(question).toContain('Withdraw the approval for "Date of birth" in the request');
    expect(question).not.toContain("other items");
  });

  it("a request with only some approved items: both confirmations name the items that the withdrawal denies", async () => {
    const t = open();
    t.app.agents.add("codex");
    // An approval needs an item that the vault has. The descriptions are free words.
    const uris = t.app.vault.all().filter((item) => item.hasValue).slice(0, 8).map((item) => item.uri);
    expect(uris).toHaveLength(8);
    const make = (names: string[]) => t.app.pending.create({ agent: "codex", approvalMode: "owner", question: "Which gift?", purpose: "Buy a gift", taskId: null,
      items: names.map((description, n) => ({ uri: uris[n]!, description, reason: "ask" })) }, 24).id;
    const states = async (id: string) => (await t.admin.approvals.show(id)).items.map((item) => item.state);
    /** The modal attribute and the confirmation page have the same question. The list has only a request without a pending item. */
    const question = async (id: string, paths = [`/approvals/${id}`]) => {
      const asked = [confirmForm((await t.post(`/approvals/${id}/withdraw`)).body).question];
      for (const path of paths) asked.push(text(new RegExp(`action="/approvals/${id}/withdraw"[^>]*data-confirm="([^"]*)"`).exec((await t.get(path)).body)![1]!));
      expect(new Set(asked).size).toBe(1);
      return asked[0]!;
    };
    const allow = (id: string, n: number) => t.admin.approvals.decide(id, "allow_once", { resource: uris[n]! });
    const START = 'Withdraw the approval for "Which gift?" from Codex? ';
    const END = " It works only before the delivery starts.";

    const one = make(["Date of birth", "Favorite wines"]);
    await allow(one, 0);
    expect(await question(one)).toBe(`${START}This denies only the approved item "Date of birth". 1 pending item stays pending.${END}`);
    const form = confirmForm((await t.post(`/approvals/${one}/withdraw`)).body);
    expect((await t.post(form.action, form.fields)).status).toBe(303);
    expect(await states(one)).toEqual(["denied", "pending"]);

    const two = make(["Date of birth", "Favorite wines", "Home address", "Shoe size"]);
    await allow(two, 0);
    await allow(two, 2);
    expect(await question(two)).toBe(`${START}This denies only the approved items "Date of birth" and "Home address". 2 pending items stay pending.${END}`);

    // No item waits: the other one is denied already.
    const answered = make(["Date of birth", "Favorite wines"]);
    await allow(answered, 0);
    await t.admin.approvals.decide(answered, "deny", { resource: uris[1]! });
    expect(await question(answered, ["/approvals", `/approvals/${answered}`])).toBe(`${START}This denies only the approved item "Date of birth". The other items in the request do not change.${END}`);

    // The same description two times: the address says which one.
    const same = make(["Address", "Address"]);
    await allow(same, 1);
    expect(await question(same)).toContain(`the approved item "Address" (${uris[1]}). 1 pending item stays pending.`);

    const many = make(Array.from({ length: 8 }, (_, n) => `Item ${n}`));
    for (let n = 0; n < 7; n++) await allow(many, n);
    expect(await question(many)).toContain('"Item 3", "Item 4" and 2 more items. 1 pending item stays pending.');
  });

  it("an item approved after the question stays: the withdrawal gives 409 and asks about the items of now", async () => {
    const t = open();
    t.app.agents.add("codex");
    const [a, b] = t.app.vault.all().filter((item) => item.hasValue).map((item) => item.uri) as [string, string];
    const states = async (id: string) => (await t.admin.approvals.show(id)).items.map((item) => item.state);
    const make = async () => {
      const { id } = t.app.pending.create({ agent: "codex", approvalMode: "owner", question: "Which gift?", purpose: "Buy a gift", taskId: null,
        items: [{ uri: a, description: "Item A", reason: "ask" }, { uri: b, description: "Item B", reason: "ask" }] }, 24);
      await t.admin.approvals.decide(id, "allow_once", { resource: a });
      return id;
    };
    const id = await make();
    const form = confirmForm((await t.post(`/approvals/${id}/withdraw`, { sort: "oldest" })).body);
    expect(form.question).toContain('only the approved item "Item A"');
    // The modal of the details page has the same version, so it gets the same check.
    const modal = new RegExp(`action="/approvals/${id}/withdraw"[^>]*>[^]*?name="version" value="([^"]+)"`).exec((await t.get(`/approvals/${id}`)).body)![1];
    expect(modal).toBe(form.fields.version);
    await t.admin.approvals.decide(id, "allow_once", { resource: b });
    const log = t.app.audit.tail(100).length;
    const again = await t.post(form.action, form.fields);
    expect([again.status, again.location, shell(again.body)]).toEqual([409, null, true]);
    expect(again.body).toContain("The approved items changed after you opened the confirmation. Nothing was withdrawn.");
    expect(await states(id)).toEqual(["approved_once", "approved_once"]);
    expect(t.app.audit.tail(100)).toHaveLength(log);
    const fresh = confirmForm(again.body);
    expect(fresh.question).toContain("This denies the request.");
    expect(fresh.fields.sort).toBe("oldest");
    expect((await t.post(fresh.action, fresh.fields)).location).toBe("/approvals?ok=withdrawn&sort=oldest");
    expect(await states(id)).toEqual(["denied", "denied"]);

    // The commit has the check, so an approval after every check of the handler stays too.
    const raced = await make();
    const first = confirmForm((await t.post(`/approvals/${raced}/withdraw`)).body);
    const withdraw = t.admin.approvals.withdraw.bind(t.admin.approvals);
    vi.spyOn(t.admin.approvals, "withdraw").mockImplementationOnce(async (n, options) => {
      await t.admin.approvals.decide(raced, "allow_once", { resource: b });
      return withdraw(n, options);
    });
    expect((await t.post(first.action, first.fields)).status).toBe(409);
    expect(await states(raced)).toEqual(["approved_once", "approved_once"]);
    // A withdrawal of one item does not depend on the other items. Without a version, the server asks.
    const single = await make();
    const one = confirmForm((await t.post(`/approvals/${single}/withdraw`, { resource: a })).body);
    await t.admin.approvals.decide(single, "allow_once", { resource: b });
    expect((await t.post(one.action, { resource: a, confirmed: "1" })).status).toBe(200);
    expect(await states(single)).toEqual(["approved_once", "approved_once"]);
    expect((await t.post(one.action, one.fields)).status).toBe(303);
    expect(await states(single)).toEqual(["denied", "approved_once"]);
  });

  it("the question about one item tells apart two items with the same description", async () => {
    const t = open();
    t.app.agents.add("codex");
    const uris = t.app.vault.all().filter((item) => item.hasValue).slice(0, 3).map((item) => item.uri);
    const { id } = t.app.pending.create({ agent: "codex", approvalMode: "owner", question: "Which gift?", purpose: "Buy a gift", taskId: null,
      items: ["Address", "Address", "Shoe size"].map((description, n) => ({ uri: uris[n]!, description, reason: "ask" })) }, 24);
    await t.admin.approvals.decide(id, "allow_once");
    const question = async (resource: string) => confirmForm((await t.post(`/approvals/${id}/withdraw`, { resource })).body).question;
    for (const uri of uris.slice(0, 2)) expect(await question(uri)).toContain(`Withdraw the approval for "Address" (${uri}) in the request`);
    expect(await question(uris[2]!)).toContain('Withdraw the approval for "Shoe size" in the request');
  });

  it("tells apart two items whose descriptions differ only after the part that the question shows", async () => {
    const t = open();
    t.app.agents.add("codex");
    const uris = t.app.vault.all().filter((item) => item.hasValue).slice(0, 2).map((item) => item.uri);
    const { id } = t.app.pending.create({ agent: "codex", approvalMode: "owner", question: "Which gift?", purpose: "Buy a gift", taskId: null,
      items: ["one", "two"].map((end, n) => ({ uri: uris[n]!, description: `${"a".repeat(200)} ${end}`, reason: "ask" })) }, 24);
    await t.admin.approvals.decide(id, "allow_once");
    const asked = await Promise.all(uris.map(async (resource) => confirmForm((await t.post(`/approvals/${id}/withdraw`, { resource })).body).question));
    expect(asked[0]).not.toBe(asked[1]);
    for (const [n, uri] of uris.entries()) expect(asked[n]).toContain(`(${uri}) in the request`);
  });

  it("asks nothing when the request has no approval to withdraw", async () => {
    const world = await openWorld("vault");
    const { request_id: id } = (await world.read(contextFor(world, new FakeApprover("none"), "owner")) as { pending: { request_id: string } }).pending;
    const t = open(world.app);
    const refused = async (reason: string, fields: Record<string, string> = {}) => {
      // The confirmed form gets the same answer, from the check at the commit.
      for (const confirmed of [{}, { confirmed: "1" }]) {
        const r = await t.post(`/approvals/${id}/withdraw`, { ...fields, ...confirmed } as Record<string, string>);
        expect([r.status, r.body.includes(reason), r.body.includes('id="confirm-step"')]).toEqual([409, true, false]);
      }
    };
    await refused("The request is not approved. Deny it instead.");
    expect(itemStates(world, id)).toEqual(["pending"]);
    await t.admin.approvals.decide(id, "allow_once");
    await refused("The request has no such item.", { resource: "vault://person/other" });
    // The approval goes away between the question and the answer.
    const form = confirmForm((await t.post(`/approvals/${id}/withdraw`)).body);
    await t.admin.approvals.withdraw(id);
    expect((await t.post(form.action, form.fields)).status).toBe(409);
    await refused("No approval remains to withdraw.");
  });
});

describe("Always allow", () => {
  async function pages(extra: Partial<WebFetchOptions>) {
    const world = await openWorld("vault");
    const { request_id: id } = (await world.read(contextFor(world, new FakeApprover("none"), "owner")) as { pending: { request_id: string } }).pending;
    const t = open(world.app, extra);
    // A second request, so the Approvals page has the card and a table row.
    const [request] = await t.admin.approvals.list();
    vi.spyOn(t.admin.approvals, "list").mockResolvedValue([request!, { ...request!, id: "req_second" }]);
    return Promise.all(["/", "/approvals", `/approvals/${id}`].map(async (path) => [path, (await t.get(path)).body] as const));
  }

  it("shows on the Dashboard, the Approvals page and the details page only when Warden has a rule form", async () => {
    for (const [path, body] of await pages({})) expect(body.split("Always allow").length - 1, path).toBe(path === "/approvals" ? 2 : 1);
    for (const [path, body] of await pages({ hosted: { enabled: true } })) {
      expect(body, path).not.toContain("Always allow");
      expect(body, path).not.toContain("/rules?");
      expect(body, path).not.toContain("data-options");
      expect(body, path).toMatch(/<button class="quiet" data-choice="once" name="decision" value="allow_once">[\s\S]*?Allow once<\/button>/);
      expect(body, path).toContain('name="decision" value="deny">Deny</button>');
    }
  });
});

it("the page without a script hides only the checkboxes of the bulk selection", () => {
  const css = readFileSync(new URL("../web/assets/app.css", import.meta.url), "utf8");
  const hidden = /@media \(scripting: none\) \{\s*([^{]+)\{ display: none \}/.exec(css)![1]!.split(",").map((part) => part.trim());
  expect(hidden.filter((part) => part.includes("checkbox"))).toEqual(["input[type=checkbox][form=selection]"]);
  expect(hidden).toContain("#all");
});

describe("hosted rules and Drive access", () => {
  /** The refusal class of the hosted AdminApi. It lives outside this repository, so the handler knows it by name. */
  class HostedAdminRefusedError extends Error {}
  const hosted = { hosted: { enabled: true } };
  const MUTATION = /action="\/(?:rules|drive)|\/edit"|data-open="add-rule"|id="add-rule"|<select name="decision"|<select name="agent"/;
  async function filled(extra: Partial<WebFetchOptions> = hosted) {
    const t = open(makeApp(), extra);
    t.app.agents.add("codex");
    for (const [resource, agent, decision] of [["gdrive:*", "codex", "ask"], ["gdrive:folder:abc123DEF", "codex", "allow"], ["email:*", "*", "deny"], ["email://domain/bank.example", "codex", "allow"]] as const) {
      // Straight into the store: most of these pages show an integration that is not connected.
      t.app.rules.setOwnerRule(agent, resource, decision);
    }
    return t;
  }

  const between = (page: string, from: string, to: string) => { const at = page.indexOf(from); expect(at, from).toBeGreaterThan(-1); return page.slice(at, page.indexOf(to, at)); };
  const defaultsTable = (page: string) => between(page, 'id="defaults-title"', "</table>");
  /** One default cell as the page shows it: the address, the hidden fields and the select. */
  const cellOf = (page: string, label: string) => {
    const form = [...defaultsTable(page).matchAll(/<form method="post" action="([^"]+)" class="default-cell"[\s\S]*?<\/form>/g)].find(([body]) => body.includes(`aria-label="${label}"`));
    expect(form, label).toBeDefined();
    return { action: form![1]!, select: between(form![0], "<select", "</select>"),
      fields: Object.fromEntries([...form![0].matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1]!, text(m[2]!)])) };
  };
  /** Granola and Gmail are connected. The other integrations are not. */
  function connect(t: Harness) {
    t.app.emailAccounts.add("work", "alex@work.example", "api");
    t.app.emailAccounts.setStatus("work", "ok");
    vi.spyOn(t.app, "granolaStatus").mockReturnValue({ state: "ok" });
    return t;
  }
  const modes = [["hosted", hosted], ["self-hosted", {}]] as Array<[string, Partial<WebFetchOptions>]>;

  it.each(modes)("shows each control that changes a rule or the Drive access on the Rules page (%s)", async (_, extra) => {
    const t = await filled(extra);
    const page = (await t.get("/rules")).body;
    for (const action of ["/drive/access/folder", "/drive/access/full", "/rules/1/delete"]) expect(page).toContain(`action="${action}"`);
    expect(page).toContain('data-open="add-rule"');
    expect(page).toMatch(/id="add-rule"[\s\S]*action="\/rules"/);
    expect(page).toContain('href="/rules/4/edit"');
    expect(page).toContain("Choose the default access for each agent and integration.");
    expect(page).not.toContain("Rules are read-only");
  });

  it("the hosted Integrations page shows the Drive access without a form, and names the Rules page", async () => {
    const t = await filled();
    expect((await t.get("/connections")).body).not.toContain("Google Drive access");
    connect(t);
    t.app.googleTokens.save("work", { access_token: "at", refresh_token: "rt", expires_at: Date.now() + 3_600_000, scope: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.readonly" });
    const page = (await t.get("/connections")).body;
    expect(page).toContain("Google Drive access");
    expect(page).not.toMatch(MUTATION);
    expect(page).not.toContain("Rules are read-only");
    expect(between(page, 'id="drive-info"', "</div>")).toContain('<a href="/rules?connector=google-drive">Rules</a>');
  });

  it.each(modes)("a default cell of a connected integration is a dropdown, and Connect is a button (%s)", async (_, extra) => {
    const page = (await connect(await filled(extra)).get("/rules")).body;
    const granola = cellOf(page, "Granola for Codex").select;
    expect(granola).toContain('class="decision ask"');
    expect(granola).toContain('<option value="" selected disabled>No default</option>');
    for (const [value, label] of [["ask", "Ask me"], ["allow", "Allow"], ["deny", "Deny"]]) expect(granola).toContain(`<option value="${value}">${label}</option>`);
    // The inherited Deny of any agent stays a dropdown too.
    expect(cellOf(page, "Gmail for Codex").select).toContain('class="decision deny"');
    const table = defaultsTable(page);
    expect(table).toMatch(/<a class="button ghost connect-button" aria-label="Connect Notion" href="\/connections#notion"><svg [^>]*class="icon plus"[\s\S]*?<\/svg>Connect<\/a>/);
    expect(table).not.toMatch(/class="pill[^"]*">(?:Connect|No default|Ask me|Allow|Deny)</);
    if (extra.hosted) expect(table).toContain('<span class="pill ">Self-hosted macOS only</span>');
  });

  it.each(modes)("saves a first Granola default, changes it and removes it (%s)", async (_, extra) => {
    const t = connect(await filled(extra));
    const first = cellOf((await t.get("/rules")).body, "Granola for Codex");
    expect(first.action).toBe("/rules");
    expect(await t.post(first.action, { ...first.fields, decision: "allow" })).toMatchObject({ status: 303, location: "/rules?ok=created" });
    const rule = (await t.admin.rules.list()).find((r) => r.resource === "granola:*")!;
    expect(rule).toMatchObject({ agent: "codex", decision: "allow", operation: "*", source: "owner" });
    const saved = cellOf((await t.get("/rules")).body, "Granola for Codex");
    expect(saved.action).toBe(`/rules/${rule.id}`);
    expect(saved.select).toContain('<option value="allow" selected>Allow</option>');
    expect(await t.post(saved.action, { ...saved.fields, decision: "deny" })).toMatchObject({ status: 303, location: "/rules?ok=updated" });
    expect(await t.admin.rules.get(rule.id)).toMatchObject({ decision: "deny" });
    const ask = confirmForm((await t.post(`/rules/${rule.id}/delete`)).body);
    expect((await t.post(ask.action, { ...ask.fields, confirmed: "1" })).status).toBe(303);
    expect(cellOf((await t.get("/rules")).body, "Granola for Codex").select).toContain("selected disabled>No default<");
    expect(t.app.audit.tail(3).map(({ entry }) => entry.status).sort()).toEqual(["rule_created", "rule_deleted", "rule_updated"]);
  });

  it.each(modes)("requires a current confirmation to clear a default in the matrix (%s)", async (_, extra) => {
    const t = connect(await filled(extra));
    const { id } = await t.admin.rules.create("granola:*", { agent: "codex", decision: "deny", operation: "*", note: "" });
    const cell = cellOf((await t.get("/rules")).body, "Granola for Codex");
    expect(cell.select).toContain('<option value="remove">No default</option>');
    const fields = { ...cell.fields, decision: "remove" };
    expect((await t.post(cell.action, { ...fields, csrf: "invalid" })).status).toBe(403);
    const step = confirmForm((await t.post(cell.action, fields)).body);
    expect(step.action).toBe(cell.action);
    expect(step.fields).toMatchObject({ version: cell.fields.version, decision: "remove" });
    expect(await t.admin.rules.get(id)).toMatchObject({ decision: "deny" });
    expect((await t.post(cell.action, { ...fields, decision: "ask" })).status).toBe(303);
    const stale = await t.post(step.action, { ...step.fields, confirmed: "1" });
    expect(stale.status).toBe(409);
    expect(await t.admin.rules.get(id)).toMatchObject({ decision: "ask" });
    const fresh = confirmForm(stale.body);
    expect((await t.post(fresh.action, { ...fresh.fields, confirmed: "1" })).status).toBe(303);
    expect(await t.admin.rules.get(id)).toBeFalsy();
  });

  it.each(modes)("creates, edits and deletes a custom rule, with the question and the version (%s)", async (_, extra) => {
    const t = await filled(extra);
    connectGoogle(t.app);
    expect((await t.post("/rules", { kind: "email-address", target: "sam@bank.example", agent: "codex", decision: "ask", operation: "read", note: "Bank" })).location).toBe("/rules?ok=created");
    const { id } = (await t.admin.rules.list()).find((r) => r.resource === "email://addr/sam@bank.example")!;
    const edit = await t.get(`/rules/${id}/edit`);
    expect([edit.status, edit.body.includes(`action="/rules/${id}"`)]).toEqual([200, true]);
    expect((await t.post(`/rules/${id}`, { agent: "codex", decision: "deny", operation: "read", note: "" })).location).toBe("/rules?ok=updated");
    expect(await t.admin.rules.get(id)).toMatchObject({ decision: "deny", note: null });
    // Without `confirmed` the answer is the question. An old version deletes nothing.
    const step = await t.post(`/rules/${id}/delete`);
    const ask = confirmForm(step.body);
    expect([step.status, ask.action]).toEqual([200, `/rules/${id}/delete`]);
    await t.admin.rules.update(id, { agent: "codex", decision: "allow", operation: "read", note: "" });
    expect((await t.post(ask.action, { ...ask.fields, confirmed: "1" })).status).toBe(409);
    expect(await t.admin.rules.get(id)).toBeDefined();
    const again = confirmForm((await t.post(ask.action)).body);
    expect((await t.post(again.action, { ...again.fields, confirmed: "1" })).location).toBe("/rules?ok=deleted");
    expect(await t.admin.rules.get(id)).toBeUndefined();
  });

  it("a rule form that was open before a disconnect saves no Always allow rule, and tells the owner why", async () => {
    const t = open();
    expect((await t.get("/rules?open=add&agent=codex&resource=email%3A*")).status).toBe(200);
    t.app.emailAccounts.remove("work");
    const saved = await t.post("/rules", { kind: "email-all", target: "", agent: "codex", decision: "allow", operation: "read", note: "" });
    expect(saved.status).toBe(400);
    expect(text(saved.body)).toContain("Google is not connected, so Warden did not save this Always allow rule. Connect it first.");
    const folder = await t.post("/drive/access/full", { agent: "codex", confirmed: "1" });
    expect(folder.status).toBe(400);
    expect(t.app.rules.list()).toEqual([]);
    expect((await t.post("/rules", { kind: "email-all", target: "", agent: "codex", decision: "deny", operation: "read", note: "" })).status).toBe(303);
  });

  /** The app of a test with its own credential folders, so a disconnect touches no other file. */
  const homeApp = () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-web-reconnect-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return connectGoogle(makeApp({}, undefined, { googleHome: join(dir, "google"), notionHome: join(dir, "notion"), granolaHome: join(dir, "granola") }));
  };
  const CHANGED = "The connection to Google changed after this page or request was made";
  const openedIn = (page: string) => [...page.matchAll(/name="opened" value="([^"]*)"/g)].map((m) => m[1]!);
  /** The number of each kind of form on the Rules page. */
  const formNumbers = (page: string) => {
    const of = (form: RegExp) => [...new Set([...page.matchAll(/<form method="post"[\s\S]*?<\/form>/g)].filter((m) => form.test(m[0])).flatMap((m) => openedIn(m[0])))];
    return { add: of(/^[^>]*action="\/rules" class="builder"/), defaults: of(/^[^>]*class="default-cell"/), drive: of(/^[^>]*action="\/drive\/access\//) };
  };
  /** A disconnect, and a new sign-in as warden google connect stores it. */
  const reconnect = (app: App) => {
    disconnectIntegration(app, { provider: "google", account: "work" });
    replaceCredentials(app, { provider: "google", account: "work" }, null, () => connectGoogle(app));
  };

  it("no form from before a disconnect saves an Always allow rule after a new connection", async () => {
    const t = open(homeApp());
    const { id } = await t.admin.rules.create("email:*", { agent: "codex", decision: "ask", operation: "*", note: "" });
    const rules = (await t.get("/rules")).body;
    const edit = (await t.get(`/rules/${id}/edit`)).body;
    // Each form that can save an allow rule has the number: the default rules, the new rule, both Drive forms and the edit page.
    for (const page of [rules, edit]) {
      const forms = [...page.matchAll(/<form method="post" action="(\/rules|\/rules\/\d+|\/drive\/access\/(?:folder|full))"[\s\S]*?<\/form>/g)];
      expect(forms.length).toBeGreaterThan(0);
      for (const form of forms) expect(form[0], form[1]).toMatch(/name="opened" value="\d+"/);
    }
    const opened = openedIn(rules)[0]!;
    reconnect(t.app);
    const allow = { agent: "codex", decision: "allow", operation: "*", note: "" };
    const old: Array<[string, Record<string, string>]> = [
      ["/rules", { ...allow, kind: "email-all", target: "" }],
      ["/rules", { ...allow, kind: "gdrive-all", target: "", confirmed_drive: "1" }],
      [`/rules/${id}`, allow],
      ["/drive/access/folder", { agent: "codex", folder: "https://drive.google.com/drive/folders/abc123DEF" }],
      ["/drive/access/full", { agent: "codex", confirmed: "1" }],
    ];
    // The number of the old page, and an older page without a number.
    for (const time of [{ opened }, {}] as Array<Record<string, string>>) for (const [path, fields] of old) {
      const refused = await t.post(path, { ...fields, ...time });
      expect(refused.status, path).toBe(400);
      expect(text(refused.body), path).toContain(CHANGED);
      // The form that comes back is still the old one, so a second Save cannot pass. The other forms of the page are new.
      const [was, now] = [[time.opened ?? ""], [connectionMark(t.app.db)]];
      if (path === "/rules") expect(formNumbers(refused.body)).toEqual({ add: was, defaults: now, drive: now });
      else if (path.startsWith("/drive/")) expect(formNumbers(refused.body)).toEqual({ add: now, defaults: now, drive: was });
      else expect(openedIn(refused.body)).toEqual(was);
    }
    // The confirmation page without a script keeps the number.
    const step = confirmForm((await t.post("/drive/access/full", { agent: "codex", opened })).body);
    expect(step.fields.opened).toBe(opened);
    expect((await t.post(step.action, { ...step.fields, confirmed: "1" })).status).toBe(400);
    expect(t.app.rules.list().filter((r) => r.decision === "allow")).toEqual([]);
    // A deny needs no check, and a new page works.
    expect((await t.post("/rules", { ...allow, decision: "deny", kind: "email-all", target: "", agent: "grok", opened })).status).toBe(303);
    expect((await t.post("/rules", { ...allow, kind: "email-all", target: "", agent: "cursor", opened: openedIn((await t.get("/rules")).body)[0]! })).status).toBe(303);
  });

  it("the Always allow link of an old request keeps the number of the request, also when the page is new", async () => {
    const t = open(homeApp());
    const ask = () => t.app.pending.create({ agent: "codex", question: "Read", purpose: "Read the mail", taskId: null, connections: connectionMark(t.app.db),
      items: [{ uri: "email:*", description: "Mail", reason: "Rule", count: null } as never], payload: { connector: "email", version: 1, payload: {} } }, 1).id;
    const request = ask();
    const asked = connectionMark(t.app.db);
    reconnect(t.app);
    for (const link of [`&request=${request}`, "&request=req_none", ""]) {
      const page = (await t.get(`/rules?open=add&agent=codex&resource=email%3A*&operation=read${link}`)).body;
      const now = [connectionMark(t.app.db)];
      expect(formNumbers(page)).toEqual({ add: [link.endsWith(request) ? asked : ""], defaults: now, drive: now });
      const saved = await t.post("/rules", { kind: "email-all", target: "", agent: "codex", decision: "allow", operation: "read", note: "", opened: formNumbers(page).add[0]! });
      expect(saved.status).toBe(400);
      expect(text(saved.body)).toContain(CHANGED);
    }
    expect(t.app.rules.list()).toEqual([]);
    // A request to the new connection works.
    const page = (await t.get(`/rules?open=add&agent=codex&resource=email%3A*&operation=read&request=${ask()}`)).body;
    expect((await t.post("/rules", { kind: "email-all", target: "", agent: "codex", decision: "allow", operation: "read", note: "", opened: formNumbers(page).add[0]! })).status).toBe(303);
  });

  it("the other forms on the page of an old Always allow link still save", async () => {
    const t = open(homeApp());
    const request = t.app.pending.create({ agent: "codex", question: "Read", purpose: "Read the mail", taskId: null, connections: connectionMark(t.app.db),
      items: [{ uri: "email:*", description: "Mail", reason: "Rule", count: null } as never], payload: { connector: "email", version: 1, payload: {} } }, 1).id;
    reconnect(t.app);
    const link = (await t.get(`/rules?open=add&agent=codex&resource=email%3A*&operation=read&request=${request}`)).body;
    const refused = (await t.post("/rules", { kind: "email-all", target: "", agent: "codex", decision: "allow", operation: "read", note: "", opened: formNumbers(link).add[0]! })).body;
    // The page of the link, and the page after its Add rule form was refused.
    for (const [agent, page] of [["codex", link], ["cursor", refused]] as const) {
      const { defaults, drive } = formNumbers(page);
      expect((await t.post("/rules", { kind: "email-all", agent, decision: "allow", operation: "*", note: "", opened: defaults[0]! })).status).toBe(303);
      expect((await t.post("/drive/access/folder", { agent, folder: "https://drive.google.com/drive/folders/abc123DEF", opened: drive[0]! })).status).toBe(303);
    }
  });

  it("a page takes its number before it reads the connections", async () => {
    const t = open(homeApp());
    const { id } = await t.admin.rules.create("email:*", { agent: "codex", decision: "ask", operation: "*", note: "" });
    const list = t.app.rules.list.bind(t.app.rules);
    for (const path of ["/rules", `/rules/${id}/edit`]) {
      const before = connectionMark(t.app.db);
      // The account changes while Warden makes the page.
      vi.spyOn(t.app.rules, "list").mockImplementationOnce(() => { const rows = list(); reconnect(t.app); return rows; });
      const page = (await t.get(path)).body;
      expect(new Set(openedIn(page)), path).toEqual(new Set([before]));
      expect(connectionMark(t.app.db)).not.toBe(before);
    }
  });

  it("the hosted forms and commands have no page number, because the host owns the connections", async () => {
    const t = await filled();
    const create = vi.spyOn(t.admin.rules, "create");
    expect((await t.get("/rules")).body).not.toContain('name="opened"');
    await t.post("/rules", { kind: "email-all", target: "", agent: "codex", decision: "ask", operation: "read", note: "", opened: "x" });
    expect(create.mock.calls.at(-1)![1]).not.toHaveProperty("opened");
  });

  it.each(modes)("opens a Drive folder and, after the question, all of Drive (%s)", async (_, extra) => {
    const t = await filled(extra);
    connectGoogle(t.app);
    t.app.agents.add("claude-code");
    vi.spyOn(t.app.drive, "ownerFolders").mockResolvedValue({ folders: [], failed: [], truncated: [], accounts: [] } as never);
    expect((await t.post("/drive/access/folder", { agent: "claude-code", folder: "https://drive.google.com/drive/folders/fld456GHI" })).location).toBe("/rules?ok=drive-folder");
    const ask = confirmForm((await t.post("/drive/access/full", { agent: "claude-code" })).body);
    expect(ask.question).toContain("Google Drive");
    expect((await t.admin.rules.list()).some((r) => r.agent === "claude-code" && r.resource === "gdrive:*")).toBe(false);
    expect((await t.post(ask.action, { ...ask.fields, confirmed: "1" })).location).toBe("/rules?ok=drive-full");
    expect((await t.admin.rules.list()).filter((r) => r.agent === "claude-code").map((r) => [r.resource, r.decision]).sort()).toEqual([["gdrive:*", "allow"], ["gdrive:folder:fld456GHI", "allow"]]);
  });

  const allDrive = async (t: Harness, agent: string) => (await t.admin.rules.list()).filter((r) => r.agent === agent && r.resource === "gdrive:*").map((r) => [r.decision, r.operation]);

  it.each(modes)("without a script, a first Drive default of Allow asks the question about full Drive access (%s)", async (_, extra) => {
    const t = connect(await filled(extra));
    t.app.googleTokens.save("work", { access_token: "at", refresh_token: "rt", expires_at: Date.now() + 3_600_000, scope: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.readonly" });
    t.app.agents.add("claude-code");
    const cell = cellOf((await t.get("/rules")).body, "Google Drive for Claude Code");
    expect(cell.action).toBe("/rules");
    const step = await t.post(cell.action, { ...cell.fields, decision: "allow" });
    const ask = confirmForm(step.body);
    // The same question as the form for full Drive access.
    const full = confirmForm((await t.post("/drive/access/full", { agent: "claude-code" })).body);
    expect([step.status, ask.action, ask.question]).toEqual([200, "/rules", full.question]);
    expect(ask.fields).toMatchObject({ kind: "gdrive-all", agent: "claude-code", decision: "allow", operation: "*", confirmed_drive: "1" });
    expect(await allDrive(t, "claude-code")).toEqual([]);
    // The confirmed form keeps each check.
    expect((await t.post(ask.action, { ...ask.fields, csrf: "wrong" })).status).toBe(403);
    expect((await t.post(ask.action, ask.fields, { origin: "https://evil.example" })).status).toBe(403);
    expect(await allDrive(t, "claude-code")).toEqual([]);
    expect(await t.post(ask.action, ask.fields)).toMatchObject({ status: 303, location: "/rules?ok=created" });
    expect(await allDrive(t, "claude-code")).toEqual([["allow", "*"]]);
  });

  it.each(modes)("without a script, a change of a Drive default to Allow asks the same question (%s)", async (_, extra) => {
    const t = await filled(extra);
    connectGoogle(t.app);
    const step = await t.post("/rules/1", { agent: "codex", decision: "allow", operation: "*", note: "Trial" });
    const ask = confirmForm(step.body);
    expect([step.status, ask.action, ask.question]).toEqual([200, "/rules/1", "Give Codex access to all of your Google Drive?"]);
    expect(await t.admin.rules.get(1)).toMatchObject({ decision: "ask" });
    expect((await t.post(ask.action, ask.fields)).location).toBe("/rules?ok=updated");
    expect(await t.admin.rules.get(1)).toMatchObject({ agent: "codex", decision: "allow", operation: "*", note: "Trial" });
    // The access is on. A new note opens nothing, but another agent does.
    expect((await t.post("/rules/1", { agent: "codex", decision: "allow", operation: "*", note: "New" })).status).toBe(303);
    expect(confirmForm((await t.post("/rules/1", { agent: "*", decision: "allow", operation: "*", note: "New" })).body).question).toContain("any agent");
    expect(await t.admin.rules.get(1)).toMatchObject({ agent: "codex", note: "New" });
  });

  it.each(modes)("asks about full Drive access for an empty kind of request, and for no narrower or closed Drive rule (%s)", async (_, extra) => {
    const t = await filled(extra);
    connectGoogle(t.app);
    // An empty kind of request also means any kind.
    for (const path of ["/rules", "/rules/1"]) {
      const step = await t.post(path, { kind: "gdrive-all", agent: " codex ", decision: "allow", operation: "", note: "" });
      expect([step.status, confirmForm(step.body).question], path).toEqual([200, "Give Codex access to all of your Google Drive?"]);
    }
    expect(await allDrive(t, "codex")).toEqual([["ask", "*"]]);
    for (const [agent, decision, operation] of [["*", "deny", "*"], ["cursor", "ask", "*"], ["cursor", "allow", "read"]]) {
      expect((await t.post("/rules", { kind: "gdrive-all", agent: agent!, decision: decision!, operation: operation!, note: "" })).status).toBe(303);
    }
    // A bad value gets its reason, not a question.
    const bad = await t.post("/rules", { kind: "gdrive-all", agent: "codex", decision: "allow", operation: "*", note: "x".repeat(5000) });
    expect([bad.status, bad.body.includes("Keep the note to"), bad.body.includes('id="confirm-step"')]).toEqual([400, true, false]);
  });

  it.each(modes)("confirmed=1 alone does not turn on full Drive access through a rule form, but confirmed_drive=1 does (%s)", async (_, extra) => {
    const t = await filled(extra);
    connectGoogle(t.app);
    const add = { kind: "gdrive-all", agent: "claude-code", decision: "allow", operation: "*", note: "" };
    const change = { agent: "codex", decision: "allow", operation: "*", note: "" };
    for (const [path, fields, agent, before] of [["/rules", add, "claude-code", []], ["/rules/1", change, "codex", [["ask", "*"]]]] as const) {
      for (const confirmed_drive of [undefined, "", "0", "true"]) {
        const step = await t.post(path, { ...fields, confirmed: "1", ...(confirmed_drive === undefined ? {} : { confirmed_drive }) });
        const ask = confirmForm(step.body);
        expect([step.status, ask.action, ask.fields.confirmed_drive], path).toEqual([200, path, "1"]);
        expect(ask.question).toMatch(/^Give .+ access to all of your Google Drive\?$/);
        expect(await allDrive(t, agent)).toEqual(before);
      }
      expect((await t.post(path, { ...fields, confirmed_drive: "1", csrf: "wrong" })).status).toBe(403);
      expect(await allDrive(t, agent)).toEqual(before);
      expect((await t.post(path, { ...fields, confirmed_drive: "1" })).status).toBe(303);
      expect(await allDrive(t, agent)).toEqual([["allow", "*"]]);
    }
    // The form for full Drive access keeps its own field.
    expect((await t.post("/drive/access/full", { agent: "cursor", confirmed_drive: "1" })).status).toBe(200);
    expect(await allDrive(t, "cursor")).toEqual([]);
  });

  /** Runs `change` after the handler reads the rule and before it saves, as a second request can do. */
  const raceBeforeSave = (t: Harness, change: () => Promise<unknown>) => {
    const get = t.admin.rules.get.bind(t.admin.rules);
    vi.spyOn(t.admin.rules, "get").mockImplementationOnce(async (id) => { const row = await get(id); await change(); return row; });
  };

  it.each(modes)("a note change does not turn full Drive access on again after another request changed the rule (%s)", async (_, extra) => {
    const full = { agent: "codex", decision: "allow", operation: "*", note: "" };
    for (const other of [{ ...full, decision: "deny" }, { ...full, decision: "ask" }, { ...full, operation: "read" }, { ...full, agent: "claude-code", confirmed_drive: "1" }]) {
      // `confirmed` alone is the answer to another question.
      for (const confirmed of [{}, { confirmed: "1" }] as Array<Record<string, string>>) {
        const t = await filled(extra);
        connectGoogle(t.app);
        t.app.agents.add("claude-code");
        expect((await t.post("/rules/1", { ...full, confirmed_drive: "1" })).location).toBe("/rules?ok=updated");
        raceBeforeSave(t, async () => expect((await t.post("/rules/1", other)).location).toBe("/rules?ok=updated"));
        const step = await t.post("/rules/1", { ...full, note: "Trial", ...confirmed });
        const ask = confirmForm(step.body);
        expect([step.status, ask.action, ask.question]).toEqual([409, "/rules/1", "Give Codex access to all of your Google Drive?"]);
        expect(step.body).toContain("This rule changed before Warden saved your change. Nothing was saved.");
        expect(await t.admin.rules.get(1)).toMatchObject({ agent: other.agent, decision: other.decision, operation: other.operation, note: null });
        expect(t.app.audit.tail(2).map(({ entry }) => entry.rule?.after?.decision).sort()).toEqual(["allow", other.decision].sort());
        // The owner can still answer the question.
        expect(ask.fields).toMatchObject({ agent: "codex", decision: "allow", operation: "*", note: "Trial", confirmed_drive: "1" });
        expect((await t.post(ask.action, { ...ask.fields, csrf: "wrong" })).status).toBe(403);
        expect((await t.post(ask.action, ask.fields)).location).toBe("/rules?ok=updated");
        expect(await t.admin.rules.get(1)).toMatchObject({ agent: "codex", decision: "allow", operation: "*", note: "Trial" });
      }
    }
  });

  it.each(modes)("a new full Drive rule always needs its question, and never replaces a rule that another request saved (%s)", async (_, extra) => {
    const add = { kind: "gdrive-all", agent: "codex", decision: "allow", operation: "*", note: "" };
    for (const [path, fields, done] of [["/rules", add, { confirmed_drive: "1" }], ["/drive/access/full", { agent: "codex" }, { confirmed: "1" }]] as const) {
      const t = await filled(extra);
      connectGoogle(t.app);
      expect((await t.post("/rules/1", { ...add, confirmed_drive: "1" })).status).toBe(303);
      // The access is on, and the request still gets the question.
      expect((await t.post(path, fields)).status, path).toBe(200);
      await t.admin.rules.update(1, { agent: "codex", decision: "deny", operation: "*", note: "" });
      expect((await t.post(path, fields)).status, path).toBe(200);
      expect((await t.post(path, { ...fields, ...done })).status, path).toBe(400);
      expect(await allDrive(t, "codex")).toEqual([["deny", "*"]]);
    }
  });

  it.each(modes)("the Default rules table has no warning in a row, and the note without a script has them all (%s)", async (_, extra) => {
    const page = (await connect(await filled(extra)).get("/rules")).body;
    const table = between(page, '<table class="matrix">', "</table>");
    expect(table).not.toMatch(/<p[ >]/);
    expect(cellOf(page, "Gmail for Codex").select).toContain("Inherited (Deny)");
    const note = between(page, "<noscript>", "</noscript>");
    expect(page.indexOf("<noscript>")).toBeLessThan(page.indexOf('<table class="matrix">'));
    // The words of each modal question that names other rules.
    const asked = [...table.matchAll(/ data-confirm-(?:allow|ask|deny)="[^"]*\? ([^"]+)"/g)].map((m) => m[1]!);
    expect(asked.length).toBeGreaterThan(0);
    for (const warning of asked) expect(note).toContain(warning);
    expect(note).toContain("<b>Gmail for Codex.</b> If you choose Ask me or Allow: This can let 1 Allow rule take effect");
  });

  /** Sends one form of a page through the real app.js. `fields`: what the browser sends after the owner accepts, or null when app.js asks nothing. */
  function submitForm(page: string, pattern: RegExp, values: Record<string, string>) {
    const tag = pattern.exec(page)?.[0];
    expect(tag, String(pattern)).toBeDefined();
    const attributes = Object.fromEntries([...tag!.matchAll(/ ([a-z-]+)="([^"]*)"/g)].map((m) => [m[1]!, text(m[2]!)]));
    const questions: string[] = [];
    const extra: Array<{ name: string; value: string; remove(): void }> = [];
    let submit!: (e: object) => void, accept!: () => void, sent: Record<string, string> | null = null;
    const dialog = confirmationDialog((question) => questions.push(question));
    const message = dialog.querySelector("#confirm-message");
    const document = {
      addEventListener: (type: string, run: (e: object) => void) => { if (type === "submit") submit = run; },
      getElementById: (id: string) => id !== "confirmation" ? null : { ...dialog, close() {}, querySelector: (selector: string) => selector === "#confirm-message" ? message
        : { addEventListener: (_: string, run: () => void) => { if (selector === "[data-accept]") accept = run; } } },
      querySelectorAll: () => [], querySelector: () => null,
      createElement: () => { const field = { name: "", value: "", remove: () => { extra.splice(extra.indexOf(field), 1); } }; return field; },
    };
    runInNewContext(readFileSync(new URL("../web/assets/app.js", import.meta.url), "utf8"), { document, window: { addEventListener() {} }, location: { pathname: "/rules", search: "" }, URLSearchParams });
    const form = {
      getAttribute: (name: string) => attributes[name] ?? null,
      elements: { namedItem: (name: string) => name in values ? { value: values[name] } : null },
      append: (field: (typeof extra)[number]) => extra.push(field),
      requestSubmit: () => { sent = { ...values, ...Object.fromEntries(extra.map((f) => [f.name, f.value])) }; submit({ target: form, preventDefault() { throw new Error("a second question"); } }); },
    };
    submit({ target: form, preventDefault() {}, submitter: null });
    if (questions.length) accept();
    expect(extra).toEqual([]);
    return { question: questions.join(" | "), fields: sent as Record<string, string> | null };
  }
  const ADD = /<form method="post" action="\/rules" class="builder"[^>]*>/;
  const EDIT = /<form method="post" action="\/rules\/\d+" class="card builder"[^>]*>/;
  const WARNING = /^This can let 1 Allow rule take effect .*Drive file rule/;

  it.each(modes)("with a script, the Add and Edit forms ask about full Drive access before their other warning, one time (%s)", async (_, extra) => {
    const t = await filled(extra);
    connectGoogle(t.app);
    t.app.agents.add("claude-code");
    await t.admin.rules.create("gdrive:file:file123ABC", { agent: "claude-code", decision: "allow", operation: "*", note: "" });
    await t.admin.rules.create("gdrive:*", { agent: "claude-code", decision: "deny", operation: "*", note: "" });
    const { id } = (await t.admin.rules.list()).find((r) => r.agent === "claude-code" && r.resource === "gdrive:*")!;
    const full = "Give Claude Code access to all of your Google Drive? ";
    const values = { agent: "claude-code", decision: "allow", operation: "*", note: "" };
    const edit = (await t.get(`/rules/${id}/edit`)).body;

    const changed = submitForm(edit, EDIT, values);
    expect(changed.question.startsWith(full), changed.question).toBe(true);
    expect(changed.question.slice(full.length)).toMatch(WARNING);
    expect(changed.fields).toMatchObject({ confirmed: "1", confirmed_drive: "1" });
    // Narrower than full Drive access: only the old question, and no confirmed_drive.
    for (const change of [{ decision: "ask" }, { operation: "read" }]) {
      const other = submitForm(edit, EDIT, { ...values, ...change });
      expect(other.question).toMatch(/^Change this rule\? This can let /);
      expect(other.fields).toMatchObject({ confirmed: "1" });
      expect(other.fields).not.toHaveProperty("confirmed_drive");
    }
    expect((await t.post(`/rules/${id}`, changed.fields!)).location).toBe("/rules?ok=updated");
    expect(await allDrive(t, "claude-code")).toEqual([["allow", "*"]]);
    // The access is on, so a new note asks nothing.
    const note = submitForm((await t.get(`/rules/${id}/edit`)).body, EDIT, { ...values, note: "New" });
    expect(note).toEqual({ question: "", fields: null });
    expect((await t.post(`/rules/${id}`, { ...values, note: "New" })).status).toBe(303);

    await t.admin.rules.remove(id);
    const page = (await t.get("/rules")).body;
    // The scope field does not count for all of Drive, empty or not.
    for (const target of ["", "Finance"]) {
      const added = submitForm(page, ADD, { ...values, kind: "gdrive-all", target });
      expect(added.question.startsWith(full), added.question).toBe(true);
      expect(added.question.slice(full.length)).toMatch(WARNING);
      expect(added.fields).toMatchObject({ confirmed: "1", confirmed_drive: "1" });
    }
    const folder = submitForm(page, ADD, { ...values, kind: "gdrive-folder", target: "Finance" });
    expect(folder.question).toMatch(/^Save this rule\? This can let /);
    expect(folder.fields).not.toHaveProperty("confirmed_drive");
    // No other warning for this agent: app.js asks nothing, and the page of the server asks.
    const plain = { ...values, agent: "codex", kind: "gdrive-all", target: "" };
    expect(submitForm(page, ADD, plain)).toEqual({ question: "", fields: null });
    await t.admin.rules.remove(1);
    expect(confirmForm((await t.post("/rules", plain)).body).question).toBe("Give Codex access to all of your Google Drive?");
    expect((await t.post("/rules", submitForm(page, ADD, { ...values, kind: "gdrive-all", target: "" }).fields!)).location).toBe("/rules?ok=created");
    expect(await allDrive(t, "claude-code")).toEqual([["allow", "*"]]);
  });

  it.each(modes)("with a script, a Drive default asks about full Drive access one time, with the name that the server uses (%s)", async (_, extra) => {
    const t = connect(await filled(extra));
    t.app.googleTokens.save("work", { access_token: "at", refresh_token: "rt", expires_at: Date.now() + 3_600_000, scope: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.readonly" });
    // Two agents with one name. The second one has no rule on all of Drive.
    vi.spyOn(t.admin.agents, "list").mockResolvedValue((await t.admin.agents.list()).flatMap((a) => [{ ...a, label: "Helper" }, { ...a, id: "helper-two", label: "Helper" }]) as never);
    const page = (await t.get("/rules")).body;
    const cells = [...defaultsTable(page).matchAll(/<form method="post" action="(\/rules(?:\/\d+)?)" class="default-cell" data-full-drive[\s\S]*?<\/form>/g)];
    expect(cells).toHaveLength(2);
    const questions = [];
    for (const [form, action] of cells) {
      const fields = Object.fromEntries([...form.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1]!, text(m[2]!)]));
      const done = submitForm(form, /<form[^>]*>/, { ...fields, decision: "allow" });
      const { question } = confirmForm((await t.post(action!, { ...fields, decision: "allow", confirmed: "1" })).body);
      expect(question).toMatch(/^Give .+ access to all of your Google Drive\?$/);
      expect(done.question.startsWith(question), done.question).toBe(true);
      expect(done.question.split("Google Drive?")).toHaveLength(2);
      expect(done.fields).toMatchObject({ confirmed: "1", confirmed_drive: "1" });
      expect((await t.post(action!, done.fields!)).status).toBe(303);
      questions.push(question);
    }
    expect(new Set(questions).size).toBe(2);
  });

  /** One form of a page: its opening tag, and the agent that the browser sends when the owner changes nothing. */
  const agentForm = (page: string, pattern: RegExp) => {
    const at = page.search(pattern);
    expect(at, String(pattern)).toBeGreaterThan(-1);
    const select = between(page.slice(at, page.indexOf("</form>", at)), '<select name="agent">', "</select>");
    const options = [...select.matchAll(/<option value="([^"]*)"( selected)?>([^<]*)/g)].map((m) => ({ value: text(m[1]!), selected: Boolean(m[2]), name: text(m[3]!) }));
    expect(options.filter((o) => o.selected), select).toHaveLength(1);
    // The server saves each value without spaces, so no option may have another value.
    for (const { value } of options) expect(value).toBe(value.trim() || "*");
    expect(new Set(options.map((o) => o.value)).size).toBe(options.length);
    return options.find((o) => o.selected)!;
  };
  /** An agent value from an address or a form, the agent that the server saves, and its name in the question. */
  const PADDED = [["   ", "*", "any agent"], ["\t\u00a0", "*", "any agent"], ["", "*", "any agent"], ["  claude-code  ", "claude-code", "Claude Code"]] as const;
  /** A Drive file rule for Claude Code, so the modal has a question of its own for this agent and for any agent. */
  const withFileRule = async (extra: Partial<WebFetchOptions>) => {
    const t = await filled(extra);
    t.app.agents.add("claude-code");
    connectGoogle(t.app);
    await t.admin.rules.create("gdrive:file:file123ABC", { agent: "claude-code", decision: "allow", operation: "*", note: "" });
    return t;
  };

  it.each(modes)("the Add form names the agent that the server saves, for an agent value with spaces (%s)", async (_, extra) => {
    for (const [given, agent, name] of PADDED) {
      const full = `Give ${name} access to all of your Google Drive?`;
      const fields = { kind: "gdrive-all", target: "", decision: "allow", operation: "*", note: "" };
      // The address of the form, and the page that shows the form again after an error.
      const pages = [
        (t: Harness) => t.get(`/rules?open=add&resource=${encodeURIComponent("gdrive:*")}&agent=${encodeURIComponent(given)}`),
        (t: Harness) => t.post("/rules", { ...fields, agent: given, note: "x".repeat(5000) }),
      ];
      for (const open of pages) {
        const t = await withFileRule(extra);
        const { body } = await open(t);
        const chosen = agentForm(body, ADD);
        expect(chosen).toMatchObject({ value: agent, name });
        // With a script: one question, with the name.
        const done = submitForm(body, ADD, { ...fields, agent: chosen.value });
        expect(done.question.startsWith(`${full} `), done.question).toBe(true);
        expect(done.question.slice(full.length + 1)).toMatch(/^This can let 1 Allow rule take effect .*Drive file rule/);
        expect(done.fields).toMatchObject({ agent, confirmed_drive: "1" });
        // Without a script: the same question, for the value of the form and for the first value.
        for (const value of [chosen.value, given]) {
          const ask = confirmForm((await t.post("/rules", { ...fields, agent: value })).body);
          expect(ask.question).toBe(full);
        }
        expect(await allDrive(t, agent)).toEqual([]);
        expect((await t.post("/rules", done.fields!)).location).toBe("/rules?ok=created");
        expect(await allDrive(t, agent)).toEqual([["allow", "*"]]);
      }
    }
  });

  it.each(modes)("the Edit form names the agent that the server saves, after an error with an agent value with spaces (%s)", async (_, extra) => {
    for (const [given, agent, name] of PADDED) {
      const t = await withFileRule(extra);
      const full = `Give ${name} access to all of your Google Drive?`;
      const fields = { decision: "allow", operation: "*", note: "" };
      const retry = await t.post("/rules/1", { ...fields, agent: given, note: "x".repeat(5000) });
      expect(retry.status).toBe(400);
      const chosen = agentForm(retry.body, EDIT);
      expect(chosen).toMatchObject({ value: agent, name });
      const tag = EDIT.exec(retry.body)![0];
      const questions = JSON.parse(text(/ data-full-drive="([^"]*)"/.exec(tag)![1]!)) as Record<string, string>;
      expect(questions[agent]).toBe(full);
      expect(Object.keys(questions).every((key) => key === key.trim() && key)).toBe(true);
      // With a script. Another rule can add its warning after this question.
      const done = submitForm(retry.body, EDIT, { ...fields, agent: chosen.value });
      if (done.fields?.confirmed_drive) expect(done.question.startsWith(full), done.question).toBe(true);
      // Without a script, or when the script has no question.
      const ask = confirmForm((await t.post("/rules/1", { ...fields, agent: chosen.value })).body);
      expect(ask.question).toBe(full);
      expect((await t.post(ask.action, ask.fields)).location).toBe("/rules?ok=updated");
      expect(await t.admin.rules.get(1)).toMatchObject({ agent, decision: "allow" });
    }
  });

  it.each(modes)("the Google Drive access forms name the agent that the server saves, after an error with an agent value with spaces (%s)", async (_, extra) => {
    const FULL = /<form method="post" action="\/drive\/access\/full"[^>]*>/;
    for (const [given, agent, name] of PADDED) {
      // The hosted Integrations page has no form for the access.
      for (const from of extra.hosted ? [{}] : [{}, { drive_from: "/connections" }] as Array<Record<string, string>>) {
        const t = await withFileRule(extra);
        vi.spyOn(t.app.drive, "ownerFolders").mockResolvedValue({ folders: [], failed: [], truncated: [], accounts: [] } as never);
        const retry = await t.post("/drive/access/folder", { agent: given, folder: "", ...from });
        expect(retry.status).toBe(400);
        expect(agentForm(retry.body, /<form method="post" action="\/drive\/access\/folder"/)).toMatchObject({ value: agent, name });
        const chosen = agentForm(retry.body, FULL);
        expect(chosen).toMatchObject({ value: agent, name });
        const done = submitForm(retry.body, FULL, { agent: chosen.value });
        const ask = confirmForm((await t.post("/drive/access/full", { agent: given })).body);
        expect([done.question, ask.question]).toEqual(Array(2).fill(`Give ${name} access to all of your Google Drive?`));
        expect((await t.post("/drive/access/full", done.fields!)).status).toBe(303);
        expect(await allDrive(t, agent)).toEqual([["allow", "*"]]);
      }
    }
  });

  it("/rules shows no message for a key that every object has", async () => {
    const t = await filled();
    const plain = (await t.get("/rules")).body;
    for (const key of ["constructor", "toString", "__proto__", "hasOwnProperty"]) expect((await t.get(`/rules?ok=${key}`)).body, key).toBe(plain);
    expect((await t.get("/rules?ok=created")).body).toContain("The rule is saved.");
  });

  it("the hosted rule routes refuse a bad CSRF token, another origin and a lost session", async () => {
    const t = await filled();
    const before = await t.admin.rules.list();
    const fields = { kind: "granola-all", agent: "codex", decision: "allow", operation: "*", note: "", confirmed: "1", version: "any", folder: "abc123DEF" };
    for (const path of ["/rules", "/rules/4", "/rules/4/delete", "/drive/access/folder", "/drive/access/full"]) {
      expect((await t.post(path, { ...fields, csrf: "wrong" })).status, path).toBe(403);
      expect((await t.post(path, fields, { origin: "https://evil.example" })).status, path).toBe(403);
      t.owner.on = false;
      expect((await t.post(path, fields)).status, path).toBe(401);
      t.owner.on = true;
    }
    t.owner.on = false;
    expect((await t.get("/rules/4/edit")).status).toBe(401);
    t.owner.on = true;
    expect(await t.admin.rules.list()).toEqual(before);
  });

  it("shows WhatsApp last, muted and with no action", async () => {
    const page = (await (await filled()).get("/rules")).body;
    const rows = page.slice(page.indexOf('id="defaults-title"'), page.indexOf("</tbody>", page.indexOf('id="defaults-title"'))).split("<tr").slice(2);
    expect(rows).toHaveLength(6);
    expect(rows.at(-1)).toMatch(/class="unavailable" aria-disabled="true"[\s\S]*WhatsApp[\s\S]*Self-hosted macOS only/);
    expect(rows.at(-1)).not.toMatch(/<a |<button|<select/);
    expect((await (await filled({})).get("/rules")).body).not.toContain("Self-hosted macOS only");
  });

  const refusals = () => [new HostedAdminRefusedError("secret-detail"), Object.assign(new Error("secret-detail"), { name: "HostedAdminRefusedError" })];
  it.each([
    ["one answer", "decide", "/approvals/req_a", { decision: "allow_once", sort: "oldest" }, "change", "/approvals?sort=oldest"],
    ["a bulk answer", "decide", "/approvals/bulk", { decision: "deny", request: "req_a" }, "change", "/approvals"],
    ["a withdrawal", "withdraw", "/approvals/req_a/withdraw", { confirmed: "1", version: "any" }, "change", "/approvals"],
    ["the check of the log", "verify", "/settings/verify-audit", {}, "check", "/settings"],
  ] as Array<[string, "decide" | "withdraw" | "verify", string, Record<string, string>, string, string]>)("a refusal of the AdminApi is a 403 page in the shell, for %s", async (_, command, path, fields, what, back) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const error of refusals()) {
      const t = await filled();
      const refuse = command === "verify" ? vi.spyOn(t.admin.audit, "verify") : vi.spyOn(t.admin.approvals, command);
      refuse.mockRejectedValue(error);
      const r = await t.post(path, fields);
      expect(refuse).toHaveBeenCalledTimes(1);
      expect([r.status, r.type, shell(r.body), r.body.includes("secret-detail")]).toEqual([403, "text/html; charset=utf-8", true, false]);
      expect(r.body).toContain(`This Warden does not allow this ${what} here. Nothing changed.`);
      expect(r.body).toContain(`href="${back}">Back to `);
      // A session that ended meanwhile gets no refusal page.
      refuse.mockImplementation(async () => { t.owner.on = false; throw error; });
      expect((await t.post(path, fields)).status).toBe(401);
    }
    expect(log).not.toHaveBeenCalled();
  });

  it("a bulk answer that the AdminApi refused in part does not say that nothing changed", async () => {
    const t = await filled();
    const decide = vi.spyOn(t.admin.approvals, "decide").mockResolvedValueOnce({ changed: 1, denied: 1 } as never).mockRejectedValueOnce(refusals()[0]);
    const r = await t.send("POST", "/approvals/bulk", { ...BROWSER, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, `csrf=${CSRF}&decision=deny&request=req_a&request=req_b`);
    expect(decide).toHaveBeenCalledTimes(2);
    expect([r.status, r.location]).toEqual([303, "/approvals?ok=bulk-partial"]);
  });

  it("a refusal of the AdminApi is a 403 page in the shell, for each rule and Drive form", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const renamed = Object.assign(new Error("secret-detail"), { name: "HostedAdminRefusedError" });
    for (const error of [new HostedAdminRefusedError("secret-detail"), renamed]) {
      const t = await filled();
      for (const command of ["create", "update", "remove"] as const) vi.spyOn(t.admin.rules, command).mockRejectedValue(error);
      vi.spyOn(t.app.drive, "ownerFolders").mockResolvedValue({ folders: [], failed: [], truncated: [], accounts: [] } as never);
      for (const [path, fields] of [
        ["/rules", { kind: "vault", target: "vault://person/dob", agent: "codex", decision: "deny" }],
        ["/rules/1", { agent: "codex", decision: "deny", operation: "*", note: "" }],
        ["/rules/1/delete", { confirmed: "1", version: "any" }], ["/drive/access/full", { agent: "codex", confirmed: "1" }],
        ["/drive/access/folder", { agent: "codex", folder: "https://drive.google.com/drive/folders/abc123DEF" }],
      ] as Array<[string, Record<string, string>]>) {
        const r = await t.post(path, fields);
        expect([path, r.status, r.type, shell(r.body), r.body.includes("secret-detail")]).toEqual([path, 403, "text/html; charset=utf-8", true, false]);
        expect(r.body).toContain("This Warden does not allow this change here.");
      }
      expect(await t.admin.rules.list()).toHaveLength(4);
    }
    expect(log).not.toHaveBeenCalled();
  });

  it.each(modes)("an update that changes no rule, or that has a bad value, keeps the form with the reason (%s)", async (_, extra) => {
    const t = await filled(extra);
    vi.spyOn(t.admin.rules, "update").mockResolvedValueOnce(undefined);
    for (const [decision, reason] of [["deny", "Only owner rules can change."], ["maybe", "Choose what Warden does: allow, deny or ask."]] as const) {
      const r = await t.post("/rules/4", { agent: "codex", decision, operation: "*", note: "" });
      expect([r.status, r.body.includes(reason), r.body.includes('action="/rules/4"')]).toEqual([400, true, true]);
    }
    expect(await t.admin.rules.get(4)).toMatchObject({ decision: "allow" });
  });
});

it("a default cell has a visible chevron and field, and Connect does not look like a badge", () => {
  const css = readFileSync(new URL("../web/assets/app.css", import.meta.url), "utf8");
  const rule = (selector: string) => { const at = css.indexOf(`\n${selector} {`); expect(at, selector).toBeGreaterThan(-1); return css.slice(at, css.indexOf("}", at)); };
  expect(rule(".decision")).toMatch(/background-image: [^;]*url\('\/static\/v3-chevron\.svg'\)/);
  expect(rule(".decision")).toMatch(/border-color: /);
  // A narrower field cuts "Inherited (Ask me)".
  expect(rule(".decision")).toContain("flex: none; width: 184px;");
  expect(rule(".decision:hover")).toMatch(/border-color: /);
  // On a phone the field is narrower, so its Save button shows next to it. The name of the integration can use two lines.
  const phone = css.slice(css.indexOf("\n@media (max-width: 540px) {"));
  expect(phone).toMatch(/\n  \.decision \{ width: 150px;/);
  // Only the default rules do this. A long agent name in the Google Drive access table must still wrap.
  expect(phone).toMatch(/\n  \.matrix:not\(\.drive-table\) tbody th:first-child \{ white-space: normal; overflow-wrap: normal \}/);
  expect(css).not.toMatch(/\.matrix tbody th:first-child \{[^}]*overflow-wrap/);
  // The smallest phones have an even narrower field.
  expect(css.slice(css.indexOf("\n@media (max-width: 380px) {"))).toMatch(/\n  \.decision \{ width: 138px;/);
  // The hidden Save keeps its space, so the columns do not move. Without a script it stays visible.
  const scripted = css.slice(css.indexOf("\n@media (scripting: enabled) {"));
  expect(scripted.slice(0, scripted.indexOf("\n}"))).toContain("\n  .default-cell:not(.changed) .cell-save { visibility: hidden }");
  expect(css.match(/[^\n]*\.cell-save[^\n]*display: none/)).toBeNull();
  // No tone rule resets the image with the background shorthand.
  expect(css).not.toMatch(/\.decision\.(?:ask|allow|deny) \{[^}]*background:/);
  // Connect has the outline of the ghost button. Its own rule must not replace the shared colors.
  for (const style of ["secondary", "ghost"]) {
    expect(rule(`:is(button,.button).${style}`)).toMatch(/background: [^;]+; border-color: /);
    expect(rule(`:is(button,.button).${style}:hover`)).toMatch(/border-color: /);
  }
  expect(rule("main a.connect-button")).not.toMatch(/background|border|color/);
});

describe("error pages for a browser", () => {
  it("an unknown address has its own page, with no rule on it", async () => {
    const t = open();
    await t.admin.rules.create("email://domain/bank.example", { agent: "*", decision: "deny", operation: "*", note: "" });
    const r = await t.get("/nothing");
    expect([r.status, shell(r.body)]).toEqual([404, true]);
    expect(r.body).toContain("<h1>Page not found</h1>");
    expect(r.body).toContain('<a class="button gold" href="/">Dashboard</a>');
    expect(r.body).not.toContain("bank.example");
    expect(r.body).not.toContain("Default rules");
  });

  it("a refusal is a page for a browser and plain text for each other caller", async () => {
    const t = open();
    const form = { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" };
    const calls: Array<[status: number, heading: string, plain: string, method: string, path: string, headers: Record<string, string>, body?: string]> = [
      [400, "Bad request", "Bad request.", "GET", "//evil.example/rules", {}],
      [405, "Method not allowed", "Method not allowed.", "PUT", "/rules", {}],
      [421, "Wrong address", "Host not allowed.", "GET", "/rules", { host: "evil.example" }],
      [403, "The form expired", "The form expired. Reload the page and try again.", "POST", "/rules", form, "csrf=wrong"],
      [403, "Request refused", "Cross-origin request refused.", "POST", "/rules", { ...form, origin: "https://evil.example" }, "csrf=x"],
      [415, "The form was not sent", "Send a form.", "POST", "/rules", { ...form, "content-type": "text/plain" }, "csrf=x"],
      [413, "The form was not sent", "The form is too large.", "POST", "/rules", form, "x".repeat(17 * 1024)],
    ];
    for (const [status, heading, plain, method, path, headers, body] of calls) {
      const page = await t.send(method, path, { ...BROWSER, ...headers }, body);
      expect([heading, page.status, page.type]).toEqual([heading, status, "text/html; charset=utf-8"]);
      expect(page.body).toContain(`<h1>${heading}</h1>`);
      const text = await t.send(method, path, { accept: "application/json", ...headers }, body);
      expect([heading, text.status, text.body]).toEqual([heading, status, plain]);
      expect(text.headers.get("allow")).toBe(page.headers.get("allow"));
    }
    // The menu shows only after the owner check. An API address never gets a page.
    expect(shell((await t.send("GET", "/rules", { ...BROWSER, host: "evil.example" })).body)).toBe(false);
    expect(shell((await t.post("/rules", { csrf: "wrong" })).body)).toBe(true);
    expect((await t.send("PUT", "/api/rules", BROWSER)).body).toBe("Method not allowed.");
  });

  it("a refusal whose page fails is the plain text with the same status", async () => {
    const broken = new DiskAssetManifest();
    vi.spyOn(broken, "url").mockImplementation(() => { throw new Error("asset-secret"); });
    const t = open(makeApp(), { assets: broken });
    const form = { ...BROWSER, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" };
    for (const [status, plain, headers] of [[403, "The form expired. Reload the page and try again.", form], [403, "Cross-origin request refused.", { ...form, origin: "https://evil.example" }], [415, "Send a form.", { ...form, "content-type": "text/plain" }]] as const) {
      const r = await t.send("POST", "/rules", headers, "csrf=wrong");
      expect([r.status, r.type, r.body]).toEqual([status, "text/plain; charset=utf-8", plain]);
    }
  });

  it.each([
    [400, "Bad request.", "GET", "//evil.example/rules", {}, null],
    [405, "Method not allowed.", "PUT", "/rules", {}, "GET, HEAD, POST"],
    [421, "Host not allowed.", "GET", "/rules", { host: "evil.example" }, null],
  ] as const)("a %i refusal whose page fails keeps its status and its headers", async (status, plain, method, path, headers, allow) => {
    const broken = new DiskAssetManifest();
    vi.spyOn(broken, "url").mockImplementation(() => { throw new Error("asset-secret"); });
    const t = open(makeApp(), { assets: broken });
    const r = await t.send(method, path, { ...BROWSER, ...headers });
    expect([r.status, r.type, r.body, r.headers.get("allow")]).toEqual([status, "text/plain; charset=utf-8", plain, allow]);
  });

  it("a caller that refuses HTML with q=0 gets the plain text", async () => {
    const t = open();
    for (const [accept, page] of [
      ["text/plain, text/html;q=0", false], ["text/html; q=0.000, */*", false], ["TEXT/HTML;level=1;Q=0", false], ["application/json, text/html-sandboxed", false],
      ["text/html", true], ["text/html;q=0.001", true], ["text/plain, Text/HTML ; q=0.9", true], [BROWSER.accept, true],
    ] as const) {
      const r = await t.send("PUT", "/rules", { accept });
      expect([accept, r.status, r.type]).toEqual([accept, 405, `text/${page ? "html" : "plain"}; charset=utf-8`]);
      if (!page) expect(r.body).toBe("Method not allowed.");
    }
  });

  it("an unexpected error is a neutral page with Retry, and never shows its message", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const t = open();
    vi.spyOn(t.admin.rules, "list").mockRejectedValue(new RangeError("db-secret"));
    const r = await t.get("/rules?connector=gmail");
    expect([r.status, shell(r.body)]).toEqual([500, true]);
    expect(r.body).toContain('href="/rules?connector=gmail">Retry</a>');
    expect(r.body).toContain('href="/">Dashboard</a>');
    expect(r.body).not.toMatch(/db-secret|Internal error/);
    // After a form, Retry opens the page of the form again. It never repeats the change.
    vi.spyOn(t.admin.rules, "create").mockRejectedValue(new RangeError("db-secret"));
    const posted = await t.post("/rules", { kind: "vault", target: "vault://person/dob", agent: "codex", decision: "deny" }, { referer: `${ORIGIN}/rules` });
    expect([posted.status, posted.body.includes('href="/rules">Retry</a>')]).toEqual([500, true]);
    expect((await t.get("/api/rules")).body).toBe("Internal error.");
    expect(log.mock.calls.flat().join("\n")).not.toContain("db-secret");
  });

  it("a failed read of the log is an Activity page with Retry", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const t = open();
    vi.spyOn(t.admin.audit, "page").mockRejectedValue(new TypeError("db-secret"));
    const r = await t.get("/audit?kind=rules");
    expect([r.status, shell(r.body)]).toEqual([503, true]);
    expect(r.body).toContain("<h1>Activity</h1>");
    expect(r.body).toContain('href="/audit?kind=rules">Retry</a>');
    expect(r.body).not.toContain("db-secret");
    expect(log.mock.calls).toEqual([["[warden-web] error: TypeError"]]);
  });

  it.each(["text/plain, text/html;q=0", "application/json", "*/*"])("a failed read of the log is plain text for Accept: %s", async (accept) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const t = open();
    vi.spyOn(t.admin.audit, "page").mockRejectedValue(new TypeError("db-secret"));
    const r = await t.get("/audit?kind=rules", { accept });
    expect([r.status, r.type, r.body]).toEqual([503, "text/plain; charset=utf-8", "Warden cannot read the activity now."]);
    const browser = await t.get("/audit?kind=rules");
    expect([browser.status, browser.type, shell(browser.body)]).toEqual([503, "text/html; charset=utf-8", true]);
    expect(log.mock.calls.flat()).toEqual(Array(2).fill("[warden-web] error: TypeError"));
    // A session that ended during the read gets no answer about the log.
    vi.spyOn(t.admin.audit, "page").mockImplementation(async () => { t.owner.on = false; throw new TypeError("db-secret"); });
    expect((await t.get("/audit", { accept })).status).toBe(401);
  });

  it("a failure of the Activity page itself is the 500 page, not a failed read", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const t = open();
    vi.spyOn(t.admin.audit, "chain").mockResolvedValue({ get ok(): boolean { throw new RangeError("render-secret"); } } as never);
    for (const path of ["/audit", "/audit?sort=oldest"]) {
      const r = await t.get(path);
      expect([r.status, r.body.includes("<h1>Something went wrong</h1>"), r.body.includes("cannot read the activity")]).toEqual([500, true, false]);
    }
    expect(log.mock.calls.flat()).toEqual(Array(2).fill("[warden-web] error: RangeError"));
  });

  it("a bad answer form shows the Approvals queue with the reason", async () => {
    const t = open();
    const decide = vi.spyOn(t.admin.approvals, "decide");
    for (const [path, fields, reason] of [["/approvals/bulk", { decision: "maybe", request: "req_a" }, "Choose an answer."], ["/approvals/bulk", { decision: "deny" }, "Choose 1 to 100 requests."],
      ["/approvals/req_a", { decision: "maybe" }, "Choose an answer."]] as Array<[string, Record<string, string>, string]>) {
      const r = await t.post(path, fields);
      expect(r.status).toBe(400);
      expect(r.body).toContain(`<p class="flash error" role="status">${reason}</p>`);
      expect(r.body).toContain("<h1>Approvals</h1>");
      for (const accept of ["application/json", "text/plain", "*/*"]) {
        const plain = await t.post(path, fields, { accept });
        expect([plain.status, plain.type, plain.body]).toEqual([400, "text/plain; charset=utf-8", reason]);
      }
    }
    expect(decide).not.toHaveBeenCalled();
  });
});

describe("the sign-in card after a refusal", () => {
  function signIn() {
    const dir = mkdtempSync(join(tmpdir(), "warden-web-safety-login-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "web-token");
    const { token } = ensureWebToken(path);
    const auth: LocalSignIn & OwnerAuth = new LocalOwnerAuth(path);
    return { auth, token, t: open(makeApp(), { ownerAuth: auth, signIn: auth }) };
  }
  const card = (body: string) => body.includes('action="/login" class="card login"');

  it("an expired form and a bad form type give a fresh sign-in form", async () => {
    const { t } = signIn();
    const expired = await t.post("/login", { token: "x", request: "req_abc" });
    expect([expired.status, card(expired.body)]).toEqual([403, true]);
    expect(expired.body).toContain("The form expired. Enter the access token again.");
    expect(expired.body).toContain('name="request" value="req_abc"');
    const cookie = /__Host-warden_login=([^;]+)/.exec(expired.headers.get("set-cookie")!)![1]!;
    expect(expired.body).toContain(`name="csrf" value="${cookie}"`);
    const type = await t.post("/login", {}, { "content-type": "text/plain" });
    expect([type.status, card(type.body)]).toEqual([415, true]);
    expect((await t.post("/login", {}, { accept: "*/*" })).body).toBe("The form expired. Reload the page and try again.");
  });

  it("too many attempts say how long to wait", async () => {
    const { auth, t } = signIn();
    vi.spyOn(auth, "blocked").mockReturnValue(241);
    const r = await t.post("/login", { token: "x" });
    expect([r.status, r.headers.get("retry-after"), card(r.body)]).toEqual([429, "241", true]);
    expect(r.body).toContain("Too many failed logins. Wait 5 minutes, then sign in again.");
    expect((await t.post("/login", {}, { accept: "*/*" })).body).toBe("Too many failed logins. Try again later.");
  });

  it("too many attempts keep the request of the approval link for the next try", async () => {
    const { auth, token, t } = signIn();
    const blocked = vi.spyOn(auth, "blocked").mockReturnValue(60);
    const wait = await t.post("/login", { token: "x", request: "req_abc" });
    expect(wait.status).toBe(429);
    const fields = Object.fromEntries([...wait.body.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
    expect(fields.request).toBe("req_abc");
    // Only a request ID comes back, and a form that cannot be read is still a 429.
    expect((await t.post("/login", { request: "https://evil.example" })).body).not.toContain('name="request"');
    expect((await t.post("/login", {}, { "content-type": "text/plain" })).status).toBe(429);
    blocked.mockReturnValue(0);
    const cookie = wait.headers.get("set-cookie")!.split(";")[0]!;
    const done = await t.post("/login", { ...fields, token }, { cookie });
    expect([done.status, done.location]).toEqual([303, "/approvals/req_abc"]);
  });
});

describe("a tool change setting", () => {
  it("goes back to the page where the owner saved it", async () => {
    const t = open();
    vi.spyOn(t.admin.trust, "setMode").mockResolvedValue({} as never);
    vi.spyOn(t.admin.trust, "modes").mockResolvedValue({ auto: false });
    const settings = (await t.get("/settings")).body;
    expect(settings).toContain('name="return_to" value="/settings"');
    expect((await t.get("/connections")).body).not.toContain('name="return_to"');
    const fields = { target: "notion", mode: "strict" };
    expect((await t.post("/tool-changes", { ...fields, return_to: "/settings" })).location).toBe("/settings?ok=tool-changes#tool-changes");
    for (const extra of [{}, { return_to: "https://evil.example" }]) expect((await t.post("/tool-changes", { ...fields, ...extra } as Record<string, string>)).location).toBe("/connections?ok=tool-changes");
    expect((await t.get("/settings?ok=tool-changes")).body).toContain("Saved.");
    const bad = await t.post("/tool-changes", { target: "x", mode: "y", return_to: "/settings" });
    expect([bad.status, bad.body.includes("Choose a connector and a setting."), bad.body.includes("<h1>Settings</h1>")]).toEqual([400, true, true]);
  });

  it("a refusal is a 403 page where the owner saved it, for each refusal class, and plain text for each other caller", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    class HostedAdminRefusedError extends Error {}
    const SETTING = "The setting could not be saved. Check config.yaml on the server.";
    const HOSTED = "This Warden does not allow this change here. Nothing changed.";
    for (const [error, message, plainStatus] of [[new SettingRefusedError("secret-detail"), SETTING, 400], [new HostedAdminRefusedError("secret-detail"), HOSTED, 403],
      [Object.assign(new Error("secret-detail"), { name: "HostedAdminRefusedError" }), HOSTED, 403]] as const) {
      const t = open();
      vi.spyOn(t.admin.trust, "setMode").mockRejectedValue(error);
      for (const [extra, heading] of [[{ return_to: "/settings" }, "Settings"], [{}, "Integrations"]] as Array<[Record<string, string>, string]>) {
        const fields = { target: "notion", mode: "strict", ...extra };
        const r = await t.post("/tool-changes", fields);
        expect([r.status, r.type, shell(r.body)]).toEqual([403, "text/html; charset=utf-8", true]);
        expect(r.body).toContain(`<h1>${heading}</h1>`);
        expect(r.body).toContain(`<p class="flash error" role="status">${message}</p>`);
        expect(r.body).not.toContain("secret-detail");
        const plain = await t.post("/tool-changes", fields, { accept: "application/json" });
        expect([plain.status, plain.type, plain.body]).toEqual([plainStatus, "text/plain; charset=utf-8", message]);
      }
    }
    expect(log).not.toHaveBeenCalled();
  });

  it("a bad form gives plain text to a caller that is no browser", async () => {
    const t = open();
    for (const accept of ["application/json", "text/plain", "*/*"]) for (const extra of [{}, { return_to: "/settings" }]) {
      const r = await t.post("/tool-changes", { target: "x", mode: "y", ...extra } as Record<string, string>, { accept });
      expect([r.status, r.type, r.body]).toEqual([400, "text/plain; charset=utf-8", "Choose a connector and a setting."]);
    }
  });
});
