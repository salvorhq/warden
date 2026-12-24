import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app.js";
import { createWebFetchHandler, type LocalSignIn, type WebFetchOptions } from "../src/handlers/web.js";
import type { AdminApi } from "../src/ports/admin.js";
import { LOCAL_TENANT, type OwnerAuth } from "../src/ports/auth.js";
import { LocalConfigProvider } from "../src/ports/config.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import { ensureWebToken } from "../src/web/auth.js";
import { LocalOwnerAuth } from "../src/web/owner-auth.js";
import { contextFor, itemStates, openWorld } from "./golden/worlds.js";
import { FakeApprover, makeApp } from "./helpers.js";

/** Stage A of the web audit: read-only hosted rules, the confirmation without a script, and the error pages. */
const HOST = "owner.warden.example";
const ORIGIN = `https://${HOST}`;
const CSRF = "c".repeat(43);
const BROWSER = { accept: "text/html,application/xhtml+xml,*/*;q=0.8" };

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

function open(app: App = makeApp(), extra: Partial<WebFetchOptions> = {}) {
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

/** The hidden fields of the form on the confirmation page, as a browser sends them. */
function confirmForm(page: string) {
  const step = /<section class="card" id="confirm-step">([\s\S]*?)<\/section>/.exec(page)?.[1] ?? "";
  const text = (value: string) => value.replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)));
  return {
    question: text(/<p>([\s\S]*?)<\/p>/.exec(step)?.[1] ?? ""),
    action: /action="([^"]+)"/.exec(step)?.[1] ?? "",
    cancel: text(/<a class="button" href="([^"]+)">Cancel<\/a>/.exec(step)?.[1] ?? ""),
    fields: Object.fromEntries([...step.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1]!, text(m[2]!)])),
  };
}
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
    for (const confirmed of ["", "0", "true", "11"]) expect((await t.post(`/rules/${id}/delete`, { confirmed })).status).toBe(200);
    expect((await t.post(`/rules/${id}/delete`, { confirmed: "1", csrf: "wrong" })).status).toBe(403);
    expect(await t.admin.rules.list()).toHaveLength(1);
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
      await t.admin.rules.create(resource, { agent, decision, operation: "*", note: "" });
    }
    return t;
  }

  it("shows the rules and the Drive access without a control that changes them", async () => {
    const t = await filled();
    for (const path of ["/rules", "/rules?connector=google-drive", "/rules?connector=gmail", "/rules?open=add&resource=vault%3A%2F%2Fperson%2Fdob", "/connections"]) {
      const page = (await t.get(path)).body;
      expect(page, path).not.toMatch(MUTATION);
      expect(page, path).not.toContain("If you remove this rule");
    }
    const rules = (await t.get("/rules")).body;
    expect(rules).toContain("bank.example");
    expect(rules).toContain("Rules are read-only in hosted Warden.");
    expect((await t.get("/connections")).body).toContain("Google Drive access");
    // The self-hosted pages keep every control.
    const self = await filled({});
    for (const path of ["/rules", "/connections"]) for (const action of ["/drive/access/folder", "/drive/access/full", "/rules/1/delete"]) expect((await self.get(path)).body, path).toContain(`action="${action}"`);
    expect((await self.get("/rules")).body).toMatch(/id="add-rule"[\s\S]*action="\/rules"/);
  });

  it("shows WhatsApp last, muted and with no action", async () => {
    const page = (await (await filled()).get("/rules")).body;
    const rows = page.slice(page.indexOf('id="defaults-title"'), page.indexOf("</tbody>", page.indexOf('id="defaults-title"'))).split("<tr").slice(2);
    expect(rows).toHaveLength(6);
    expect(rows.at(-1)).toMatch(/class="unavailable" aria-disabled="true"[\s\S]*WhatsApp[\s\S]*Self-hosted macOS only/);
    expect(rows.at(-1)).not.toMatch(/<a |<button|<select/);
    expect((await (await filled({})).get("/rules")).body).not.toContain("Self-hosted macOS only");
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
        ["/rules/1/delete", { confirmed: "1" }], ["/drive/access/full", { agent: "codex", confirmed: "1" }],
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

  it("offers no confirmation and no edit form, and calls no command without a confirmation", async () => {
    const t = await filled();
    const remove = vi.spyOn(t.admin.rules, "remove");
    const create = vi.spyOn(t.admin.rules, "create");
    for (const r of [await t.post("/rules/1/delete"), await t.post("/drive/access/full", { agent: "codex" }), await t.get("/rules/1/edit")]) {
      expect(r.status).toBe(403);
      expect(r.body).not.toMatch(/<form/);
    }
    expect(remove).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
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

  it("a bad answer form shows the Approvals queue with the reason", async () => {
    const t = open();
    const decide = vi.spyOn(t.admin.approvals, "decide");
    for (const [path, fields, reason] of [["/approvals/bulk", { decision: "maybe", request: "req_a" }, "Choose an answer."], ["/approvals/bulk", { decision: "deny" }, "Choose 1 to 100 requests."],
      ["/approvals/req_a", { decision: "maybe" }, "Choose an answer."]] as Array<[string, Record<string, string>, string]>) {
      const r = await t.post(path, fields);
      expect(r.status).toBe(400);
      expect(r.body).toContain(`<p class="flash error" role="status">${reason}</p>`);
      expect(r.body).toContain("<h1>Approvals</h1>");
    }
    expect(decide).not.toHaveBeenCalled();
  });
});

describe("the sign-in card after a refusal", () => {
  function signIn() {
    const dir = mkdtempSync(join(tmpdir(), "warden-web-safety-login-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "web-token");
    ensureWebToken(path);
    const auth: LocalSignIn & OwnerAuth = new LocalOwnerAuth(path);
    return { auth, t: open(makeApp(), { ownerAuth: auth, signIn: auth }) };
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
    expect(r.body).toContain("Too many failed logins. Wait 5 minutes, then log in again.");
    expect((await t.post("/login", {}, { accept: "*/*" })).body).toBe("Too many failed logins. Try again later.");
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
});
