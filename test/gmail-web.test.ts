import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { calendarAccess } from "../src/calendar/accounts.js";
import { driveAccess } from "../src/drive/accounts.js";
import { gmailAccess } from "../src/gmail/accounts.js";
import { GMAIL_MODIFY, GMAIL_READONLY } from "../src/google/oauth.js";
import { ensureWebToken } from "../src/web/auth.js";
import { connectionsPage, needAttention, type ConnectionsView } from "../src/web/pages.js";
import { editRulePage, rulesPage, ruleRemoval } from "../src/web/pages/rules.js";
import { startWeb } from "../src/web/server.js";
import { RuleChanges, SELF_HOSTED_WRITES, SOURCE_WRITES } from "../src/web/rule-changes.js";
import { headline } from "../src/web/activity.js";
import { TARGET_FORM } from "../src/web/targets.js";
import { gmailTargets, newGmailPhrases, ruleSentence, verbTable } from "../src/web/words.js";
import { FakeApprover, makeApp } from "./helpers.js";
import { FakeMailbox, mail } from "./helpers/fake-gmail-write.js";

const NOW = Date.parse("2026-10-27T12:00:00Z");
const NO_NOTION = { state: "not_connected" as const, workspace: null, tools: 0, hidden: [], changed: [], reviewedAt: null };
const P = { purpose: "A fictional test" };

function appWith(scope: string, path: "api" | "mcp" = "api") {
  const box = new FakeMailbox();
  const app = makeApp({}, undefined, { googleFetch: box.fetch });
  app.emailAccounts.add("work", "alex@salvor.example", path);
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", { access_token: "at-secret-fictional", refresh_token: "rt-secret-fictional", expires_at: Date.now() + 86_400_000, scope });
  const agent = app.agents.add("claude-code", { approvalMode: "owner" }).agent;
  return { app, box, ctx: { agent, approver: new FakeApprover("elicitation") } };
}

describe("Integrations", () => {
  const show = (scope: string, path: "api" | "mcp" = "api", hosted = false) => {
    const { app } = appWith(scope, path);
    const view: ConnectionsView = { whatsapp: { ok: false, cause: "not_configured", detail: "x" }, accounts: app.emailAccounts.list(), calendar: calendarAccess(app.emailAccounts, app.googleTokens),
      drive: driveAccess(app.emailAccounts, app.googleTokens), gmail: gmailAccess(app.emailAccounts, app.googleTokens), notion: NO_NOTION, agents: [] };
    const page = connectionsPage(view, NOW, undefined, undefined, hosted).html;
    const at = page.indexOf('<tr class="svc" id="gmail">');
    return { page, row: page.slice(at, page.indexOf("</tr>", at)), attention: needAttention(view, NOW) };
  };

  it("shows Read-only for an old sign-in, as healthy, with a quiet command", () => {
    const { page, row, attention } = show(GMAIL_READONLY);
    expect(row).toContain("Healthy");
    expect(row).toContain("Read-only");
    expect(row).not.toContain("Needs attention");
    expect(attention).toBe(0);
    expect(page).toContain("warden google reconsent work");
  });

  it("the account details say what can still ask before a new draft", () => {
    expect(show(`${GMAIL_READONLY} ${GMAIL_MODIFY}`).page).toContain("Read email, save new drafts without approval (an Ask rule for drafts, or a purpose check that fails or is not available, can still ask you), and change drafts, labels and email (each send asks you)");
    // Warden Cloud has no purpose check.
    expect(show(`${GMAIL_READONLY} ${GMAIL_MODIFY}`, "api", true).page).toContain("Read email, save new drafts without approval (an Ask rule for drafts can still ask you), and change drafts, labels and email (each send asks you)");
  });
  it("shows Read and write with gmail.modify", () => {
    for (const scope of [`${GMAIL_READONLY} ${GMAIL_MODIFY}`, GMAIL_MODIFY]) {
      const { row, attention } = show(scope);
      expect(row).toContain("Read and write");
      expect(row).toContain("Healthy");
      expect(attention).toBe(0);
    }
  });

  it("shows Read-only for the MCP path, with its command", () => {
    const { page, row } = show(`${GMAIL_READONLY} ${GMAIL_MODIFY}`, "mcp");
    expect(row).toContain("Read-only");
    expect(page).toContain("warden google path work api");
  });

  it("the tool block of the MCP path does not pause the API path, and it stays for a switch back", () => {
    const { app } = appWith(`${GMAIL_READONLY} ${GMAIL_MODIFY}`, "mcp");
    const view = () => ({ whatsapp: { ok: false, cause: "not_configured", detail: "x" }, accounts: app.emailAccounts.list(), calendar: calendarAccess(app.emailAccounts, app.googleTokens),
      drive: driveAccess(app.emailAccounts, app.googleTokens), gmail: gmailAccess(app.emailAccounts, app.googleTokens), notion: NO_NOTION, agents: [] }) as ConnectionsView;
    const paused = "Warden paused this account because Gmail changed.";
    app.emailAccounts.setToolBlocked("work", true);
    expect(connectionsPage(view(), NOW).html).toContain(paused);
    app.emailAccounts.setPath("work", "api");
    app.emailAccounts.setStatus("work", "ok");
    const page = connectionsPage(view(), NOW).html;
    const at = page.indexOf('<tr class="svc" id="gmail">');
    const row = page.slice(at, page.indexOf("</tr>", at));
    expect(row).toContain("Healthy");
    expect(row).toContain("Read and write");
    expect(page).not.toContain(paused);
    expect(needAttention(view(), NOW)).toBe(0);
    app.emailAccounts.setPath("work", "mcp");
    app.emailAccounts.setStatus("work", "ok");
    expect(app.emailAccounts.get("work")!.tool_blocked).toBe(1);
    expect(connectionsPage(view(), NOW).html).toContain(paused);
    app.close();
  });
});

describe("words", () => {
  it("names each rule for a Gmail change", () => {
    const sentence = (operation: string, decision: "allow" | "ask" | "deny") => ruleSentence({ agent: "claude-code", resource: "email:work:*", operation, decision } as never);
    for (const operation of ["create", "update", "move", "delete"]) expect(sentence(operation, "deny")).toMatch(/^Never let Claude Code /);
    expect(new Set(["create", "update", "move", "delete"].map((operation) => sentence(operation, "ask"))).size).toBe(4);
  });

  it("a Deny for all actions names reads and writes in a rule and in Activity", () => {
    const { app } = appWith(GMAIL_MODIFY);
    const rule = { agent: "claude-code", resource: "email:work:*", operation: "*", decision: "deny" as const };
    const words = "Never let Claude Code read, change or send email in your work account";
    expect(ruleSentence(rule)).toBe(words);
    const entry = { agent: "owner", tool: "rule_change", rule: { action: "create", after: { ...rule, source: "owner", note: null } } } as unknown as Parameters<typeof headline>[0];
    expect(headline(entry)).toBe(`Rule added: ${words}`);
    // An Allow for all actions never allows a change, so its words stay.
    expect(ruleSentence({ ...rule, decision: "allow" })).toBe("Always allow Claude Code to read email in your work account");
    app.close();
  });

  it("names each tool in Activity", async () => {
    const { app, ctx } = appWith(GMAIL_MODIFY);
    await app.gmail!.sendMessage(ctx, { to: ["kim@partner.example"], subject: "Secret subject", body: "x", ...P });
    await app.gmail!.trashMessage(ctx, { messageId: "msg1", ...P });
    const lines = app.audit.tail(10).filter((row) => row.entry.source === "gmail").map((row) => headline(row.entry));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^Claude Code wants to send /);
    expect(lines[1]).toMatch(/^Claude Code wants to move .*Trash/);
    expect(lines.join()).not.toMatch(/Secret|kim@/);
  });
});

it("the owner can save an Ask and a Deny for new drafts, and the pages name it", () => {
  for (const [hosted, sources] of [[false, SELF_HOSTED_WRITES], [true, SOURCE_WRITES]] as const) {
    const { app } = appWith(GMAIL_MODIFY);
    const changes = new RuleChanges(app.db, app.rules, app.audit, undefined, undefined, sources);
    for (const resource of ["email:*", "email:work:*", "email://addr/x@y.example", "email://domain/y.example", ...(hosted ? [] : ["beeper:*", "beeper:account:telegram"])]) for (const decision of ["ask", "deny"]) {
      const saved = changes.create(resource, { agent: "*", decision, operation: "create", note: "" });
      expect(saved, resource).toMatchObject({ resource, decision, operation: "create" });
      const edit = editRulePage(saved, [], "csrf", undefined, undefined, [saved], undefined, [], undefined, hosted).html;
      expect(edit).toContain(`Now: ${ruleSentence(saved, undefined, undefined, hosted)}.`);
      expect(edit).toMatch(/<option value="create"[^>]* selected/);
      app.rules.remove(saved.id);
    }
    const page = rulesPage([], [], "csrf", NOW, undefined, undefined, undefined, undefined, undefined, hosted).html;
    expect(page).toMatch(/<option value="create"[^>]*>Adding \([^<]*Gmail drafts/);
    expect(page).toContain("“Ask me” here does not ask before a new draft. A Deny rule still blocks it.");
    expect(page).not.toMatch(/also asks before each new draft|unless you choose “Ask me”/);
    // The hosted service has no other rule for a change of Gmail, and no Allow for a draft that passes without one.
    if (hosted) for (const [decision, operation] of [["allow", "create"], ["ask", "update"], ["deny", "delete"]] as const) expect(() => changes.create("email:work:*", { agent: "*", decision, operation, note: "" })).toThrow();
    app.close();
  }
});

it("the rule editor and the saved rule name the same target", () => {
  const targets = (resource: string, hosted = false) => gmailTargets(resource, hosted);
  for (const resource of ["email://addr/x@y.example", "email://domain/y.example", "email:work:*", "email:*"]) {
    for (const [key, target] of Object.entries(targets(resource)!)) {
      const [decision, operation] = key.split("|") as ["allow" | "ask" | "deny", string];
      expect(ruleSentence({ agent: "codex", resource, operation, decision }).endsWith(` ${target}`), key).toBe(true);
    }
  }
  expect(targets("email://addr/x@y.example")).toMatchObject({ "deny|*": "email with x@y.example", "allow|*": "emails from x@y.example" });
  // In the hosted service, a Deny for all actions and each rule for new drafts also cover a draft to the address.
  for (const [key, target] of Object.entries(targets("email://addr/x@y.example", true)!)) {
    const [decision, operation] = key.split("|") as ["allow" | "ask" | "deny", string];
    expect(ruleSentence({ agent: "codex", resource: "email://addr/x@y.example", operation, decision }, undefined, undefined, true).endsWith(` ${target}`), key).toBe(true);
  }
  expect(targets("email://addr/x@y.example", true)).toMatchObject({ "deny|*": "email with x@y.example", "deny|create": "email with x@y.example", "ask|create": "email with x@y.example", "ask|*": "emails from x@y.example", "allow|*": "emails from x@y.example" });
  // The other integrations keep their one phrase.
  expect(targets("notion:*")).toBeNull();
});

describe("the web app", () => {
  let dir: string;
  let web: Awaited<ReturnType<typeof startWeb>> | undefined;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "warden-gmail-web-")); });
  afterEach(async () => { await web?.close(); web = undefined; rmSync(dir, { recursive: true, force: true }); });

  async function signIn(app: ReturnType<typeof makeApp>) {
    const tokenPath = join(dir, "web-token");
    const { token } = ensureWebToken(tokenPath);
    web = await startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath });
    const port = web.port;
    const send = (method: string, path: string, cookie = "", form?: Record<string, string>) => new Promise<{ status: number; cookies: string[]; body: string }>((resolve, reject) => {
      const body = form ? new URLSearchParams(form).toString() : undefined;
      const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: { Host: `127.0.0.1:${port}`, ...(cookie ? { Cookie: cookie } : {}),
        ...(body !== undefined ? { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": String(Buffer.byteLength(body)), Origin: `http://127.0.0.1:${port}` } : {}) } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode!, cookies: res.headers["set-cookie"] ?? [], body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.end(body);
    });
    const cookieOf = (cookies: string[], name: string) => cookies.find((c) => c.startsWith(`${name}=`))!.split(";")[0]!;
    const csrfOf = (page: string) => /name="csrf" value="([^"]+)"/.exec(page)![1]!;
    const form = await send("GET", "/login");
    const cookie = cookieOf((await send("POST", "/login", cookieOf(form.cookies, "warden_login"), { csrf: csrfOf(form.body), token })).cookies, "warden_session");
    const csrf = csrfOf((await send("GET", "/rules", cookie)).body);
    return { get: (path: string) => send("GET", path, cookie), post: (path: string, fields: Record<string, string>) => send("POST", path, cookie, { csrf, ...fields }) };
  }

  it("shows the whole email on the approval card and on the details page", async () => {
    const { app, ctx, box } = appWith(GMAIL_MODIFY);
    const to = Array.from({ length: 30 }, (_, i) => `person${i}@partner.example`);
    const body = [...Array.from({ length: 200 }, (_, i) => `Paragraph ${i} of the text.`), "<script>alert(1)</script>", "The last line."].join("\n");
    const r = await app.gmail!.sendMessage(ctx, { to, cc: ["cc@third.example"], bcc: ["hidden@third.example"], subject: "The whole subject <b>", body, ...P });
    const web = await signIn(app);
    for (const path of ["/approvals", `/approvals/${r.pending!.request_id}`]) {
      const page = (await web.get(path)).body;
      for (const address of to) expect(page, `${path} ${address}`).toContain(address);
      for (const part of ["cc@third.example", "hidden@third.example", "alex@salvor.example (work)", "Paragraph 0 of the text.", "Paragraph 199 of the text.", "The last line."]) expect(page, `${path} ${part}`).toContain(part);
      expect(page).toMatch(/The whole subject (&lt;|&#60;)b(&gt;|&#62;)/);
      expect(page).not.toContain("<script>alert(1)");
      expect(page).not.toContain("Always allow");
    }
    expect(box.sends).toEqual([]);
  });

  it("an allow on the page is a denial when a deny rule applies now, and the page says so", async () => {
    const { app, ctx, box } = appWith(GMAIL_MODIFY);
    const id = (await app.gmail!.sendMessage(ctx, { to: ["kim@partner.example"], subject: "S", body: "x", ...P })).pending!.request_id;
    const web = await signIn(app);
    app.rules.setOwnerRule("claude-code", "email://addr/kim@partner.example", "deny", "*");
    const answered = await web.post(`/approvals/${id}`, { decision: "allow_once" });
    expect([answered.status, app.pending.get(id)!.items[0]!.state]).toEqual([303, "denied"]);
    expect(app.audit.tail(1)[0]!.entry).toMatchObject({ tool: "owner_decision", approved_by: { surface: "web" }, items: [{ decision: "deny", ignored_answer: "allow_once" }] });
    const page = (await web.get(`/approvals/${id}`)).body;
    expect(page).toContain("Denied");
    expect(page).not.toMatch(/Allow this one Gmail change|<dt>Purpose|<dt>Task/);
    expect(box.sends).toEqual([]);
  });

  it("an empty subject and body have their own label, and never look like a placeholder text", async () => {
    const { app, ctx } = appWith(GMAIL_MODIFY);
    const send = (subject: string, body: string) => app.gmail!.sendMessage(ctx, { to: ["kim@partner.example"], subject, body, ...P });
    const [empty, literal] = [await send("", ""), await send("(empty)", "(empty)")];
    const web = await signIn(app);
    const page = async (r: typeof empty) => (await web.get(`/approvals/${r.pending!.request_id}`)).body;
    for (const label of ["Subject", "Body"]) {
      expect(await page(empty)).toContain(`<dt>${label} (empty)</dt>`);
      expect(await page(literal)).toContain(`<dt>${label}</dt>`);
      expect(await page(literal)).not.toContain(`<dt>${label} (empty)</dt>`);
    }
  });

  it("shows the exact labels and the target of a label change", async () => {
    const { app, ctx } = appWith(GMAIL_MODIFY);
    const r = await app.gmail!.modifyLabels(ctx, { messageId: "msg1", addLabels: ["Fictional Project"], removeLabels: ["INBOX"], ...P });
    const page = (await (await signIn(app)).get(`/approvals/${r.pending!.request_id}`)).body;
    for (const part of ["Add labels", "Fictional Project", "Remove labels", "Inbox", "Fictional budget", "kim@partner.example"]) expect(page).toContain(part);
  });

  it("shows the recipients, the subject and the whole body for a label change, Trash and a draft deletion", async () => {
    const { app, ctx, box } = appWith(GMAIL_MODIFY);
    const lines = Array.from({ length: 200 }, (_, i) => `Paragraph ${i} of the old text.`);
    const headers = { From: "kim@partner.example", To: "to@third.example", Cc: "cc@third.example", Bcc: "bcc@third.example", Subject: "The old subject" };
    box.messages.set("msg1", mail("msg1", headers, lines.join("\n")));
    box.drafts.set("dr1", mail("dm1", headers, lines.join("\n")));
    const requests = [await app.gmail!.modifyLabels(ctx, { messageId: "msg1", removeLabels: ["INBOX"], ...P }), await app.gmail!.trashMessage(ctx, { messageId: "msg1", ...P }),
      await app.gmail!.deleteDraft(ctx, { draftId: "dr1", ...P })];
    const web = await signIn(app);
    for (const r of requests) {
      const page = (await web.get(`/approvals/${r.pending!.request_id}`)).body;
      for (const part of ["to@third.example", "cc@third.example", "bcc@third.example", "The old subject", lines.join("\n")]) expect(page).toContain(part);
    }
  });

  it("saves an exact Gmail rule, and refuses each allow that would do nothing", async () => {
    const { app } = appWith(GMAIL_MODIFY);
    const web = await signIn(app);
    const create = (fields: Record<string, string>) => web.post("/rules", { agent: "claude-code", note: "", decision: "allow", ...fields });
    for (const operation of ["create", "update", "move"]) {
      expect((await create({ kind: "email-account", target: "work", operation })).status, operation).toBe(303);
      expect((await create({ kind: "email-all", target: "", operation })).body).toContain("choose one email account");
      expect((await create({ kind: "email-domain", target: "partner.example", operation })).body).toContain("choose one email account");
    }
    expect((await create({ kind: "email-account", target: "work", operation: "delete" })).body).toContain("Warden always asks before an agent deletes a draft or moves an email to Trash.");
    expect((await create({ kind: "email-account", target: "work", operation: "delete", decision: "deny" })).status).toBe(303);
    expect(app.rules.list().map((r) => `${r.resource} ${r.operation} ${r.decision}`).sort()).toEqual(["email:work:* create allow", "email:work:* delete deny", "email:work:* move allow", "email:work:* update allow"]);
    const page = (await web.get("/rules")).body;
    expect(page).toContain("Deleting (Notion, calendar events and Gmail with Deny or Ask only, or moving Drive files to the trash with Deny only)");
  });

  it("the Scope column names the same target as the saved rule and the editor", async () => {
    const { app } = appWith(GMAIL_MODIFY);
    const scope = async (resource: string, decision: "allow" | "ask" | "deny", operation: "*" | "read" | "create") => {
      for (const rule of app.rules.list()) app.rules.remove(rule.id);
      app.rules.setOwnerRule("claude-code", resource, decision, operation);
      const rule = app.rules.list()[0]!;
      const shown = /<span class="rule-scope">([^<]*)<\/span>/.exec(rulesPage([rule], [], "csrf", NOW).html)![1]!;
      const hosted = /<span class="rule-scope">([^<]*)<\/span>/.exec(rulesPage([rule], [], "csrf", NOW, undefined, undefined, undefined, undefined, undefined, true).html)![1]!;
      expect(shown.endsWith(` · ${gmailTargets(resource, false)![`${decision}|${operation}`]}`), shown).toBe(true);
      return { shown, hosted };
    };
    expect(await scope("email://addr/x@y.example", "deny", "*")).toEqual({ shown: "Any kind of request · email with x@y.example", hosted: "Any kind of request · email with x@y.example" });
    expect(await scope("email://domain/y.example", "deny", "*")).toEqual({ shown: "Any kind of request · email with anyone at y.example", hosted: "Any kind of request · email with anyone at y.example" });
    expect(await scope("email://addr/x@y.example", "deny", "read")).toEqual({ shown: "Opening, reading, changing and sending · email with x@y.example", hosted: "Opening, reading, changing and sending · email with x@y.example" });
    expect((await scope("email:work:*", "deny", "read")).hosted).toBe("Opening, reading, changing and sending · email in your work account");
    expect(await scope("email://addr/x@y.example", "ask", "create")).toEqual({ shown: "Saving new drafts · email with x@y.example", hosted: "Saving new drafts · email with x@y.example" });
    expect(await scope("email://domain/y.example", "ask", "*")).toEqual({ shown: "Any kind of request · emails from anyone at y.example", hosted: "Any kind of request · emails from anyone at y.example" });
    expect((await scope("email://addr/x@y.example", "allow", "read")).shown).toBe("Opening and reading · emails from x@y.example");
    expect((await scope("email://addr/x@y.example", "allow", "*")).shown).toBe("Any kind of request · emails from x@y.example");
    app.close();
  });

  it("a deny on a label names its effect on Gmail changes, and the hosted words stay (M43)", () => {
    const { app } = appWith(GMAIL_MODIFY);
    const show = (decision: "allow" | "ask" | "deny", operation: "*" | "read" | "search", hosted: boolean) => {
      for (const rule of app.rules.list()) app.rules.remove(rule.id);
      app.rules.setOwnerRule("claude-code", "label:partner", decision, operation);
      const rule = app.rules.list()[0]!;
      const scope = /<span class="rule-scope">([^<]*)<\/span>/.exec(rulesPage([rule], [], "csrf", NOW, undefined, undefined, undefined, undefined, undefined, hosted).html)![1]!;
      const sentence = ruleSentence(rule, undefined, undefined, hosted);
      const edit = editRulePage(rule, [], "csrf", undefined, undefined, [rule], undefined, [], undefined, hosted).html;
      // The editor, the saved rule and the question before a removal use the same words.
      expect(edit).toContain(`Now: ${sentence}.`);
      expect(ruleRemoval(rule, [rule], undefined, undefined, [], hosted).question).toContain(sentence);
      expect(sentence).toContain(` ${/<span class="glue" id="verb"[^>]*>([^<]*)<\/span>/.exec(edit)![1]!} anything labelled partner`);
      return [sentence, scope];
    };
    expect(show("deny", "read", false)).toEqual(["Never let Claude Code open, read, change or send anything labelled partner", "Opening, reading, changing and sending · anything labelled partner"]);
    expect(show("deny", "*", false)).toEqual(["Never let Claude Code read, change or send anything labelled partner", "Any kind of request · anything labelled partner"]);
    expect(show("deny", "read", true)).toEqual(["Never let Claude Code open and read anything labelled partner", "Opening and reading · anything labelled partner"]);
    expect(show("deny", "*", true)).toEqual(["Never let Claude Code read anything labelled partner", "Any kind of request · anything labelled partner"]);
    // Every other rule on a label stops no Gmail change, so its words are the same in both.
    for (const [decision, operation] of [["deny", "search"], ["ask", "read"], ["ask", "*"], ["allow", "read"], ["allow", "*"]] as const) expect(show(decision, operation, false)).toEqual(show(decision, operation, true));
    expect(Object.keys(verbTable(true)).filter((key) => key.endsWith("|label"))).toEqual([]);
    expect(verbTable()).toMatchObject({ "deny|read|0|label": "open, read, change or send", "deny|*|0|label": "read, change or send" });
    app.close();
  });

  describe("the form for a new rule has the target words of the saved rule (M66)", () => {
    const DECISIONS = ["allow", "deny", "ask"] as const;
    const OPERATIONS = ["*", "search", "read", "digest", "create", "update", "move", "delete"] as const;
    const form = (hosted: boolean) => rulesPage([], ["claude-code"], "csrf", NOW, undefined, undefined, undefined, undefined, undefined, hosted).html;
    const option = (html: string, kind: string) => {
      const [, attributes, text] = new RegExp(`<option value="${kind}"([^>]*)>([^<]*)</option>`).exec(html)!;
      const attribute = (name: string) => new RegExp(` ${name}="([^"]*)"`).exec(attributes!)?.[1]?.replaceAll("&#34;", '"').replaceAll("&quot;", '"') ?? null;
      return { text, ask: attribute("data-ask"), phrases: attribute("data-phrases") };
    };

    it.each([["email-address", "email://addr/", "kim@partner.example"], ["email-domain", "email://domain/", "partner.example"]] as const)("%s, for each decision and action", (kind, prefix, value) => {
      const { app } = appWith(GMAIL_MODIFY);
      const phrases = JSON.parse(option(form(false), kind).phrases!) as Record<string, string>;
      expect(phrases).toEqual(newGmailPhrases(kind, false));
      const edit = gmailTargets(prefix + value, false)!;
      for (const decision of DECISIONS) for (const operation of OPERATIONS) {
        const phrase = phrases[`${decision}|${operation}`];
        expect(`${phrase} ${value}`, `${decision} ${operation}`).toBe(edit[`${decision}|${operation}`]);
        if (operation === "digest") continue;
        app.rules.setOwnerRule("claude-code", prefix + value, decision, operation);
        const rule = app.rules.list()[0]!;
        expect(ruleSentence(rule), `${decision} ${operation}`).toContain(`${phrase} ${value}`);
        app.rules.remove(rule.id);
      }
      // A deny covers the emails to a person or a domain too, and a rule for reads alone does not.
      expect(phrases["deny|*"]).not.toBe(phrases["allow|read"]);
      app.close();
    });
    it("the words that the page shows first match the choice of the form", () => {
      const html = form(false);
      const chosen = (name: string) => new RegExp(`<select name="${name}">.*?<option value="([^"]*)"[^>]* selected`, "s").exec(html)?.[1];
      const key = `${chosen("decision")}|${chosen("operation") ?? "*"}`;
      for (const kind of ["email-address", "email-domain"]) expect(option(html, kind).text).toBe(newGmailPhrases(kind, false)![key]);
      expect(option(html, "email-domain").ask).toBe("Email domain");
    });
    it("no other target changes, and the hosted service has the words of its own rules", () => {
      const [local, hosted] = [form(false), form(true)];
      expect([...local.matchAll(/data-phrases=/g)]).toHaveLength(2);
      expect([...hosted.matchAll(/data-phrases=/g)]).toHaveLength(2);
      for (const kind of ["email-address", "email-domain"] as const) {
        const shown = option(hosted, kind);
        expect(shown).toMatchObject({ text: TARGET_FORM[kind].phrase, ask: option(local, kind).ask });
        expect(JSON.parse(shown.phrases!)).toEqual(newGmailPhrases(kind, true));
      }
      expect(newGmailPhrases("email-account", false)).toBeNull();
      expect(newGmailPhrases("email-address", true)).toMatchObject({ "deny|*": "email with", "ask|create": "email with", "ask|*": "emails from", "deny|read": "email with", "ask|read": "emails from" });
    });
    it("the page changes the words with the decision and the action", () => {
      const phrases = newGmailPhrases("email-domain", false)!;
      const domain = { textContent: "", getAttribute: () => JSON.stringify(phrases) };
      const values: Record<string, string> = { decision: "ask", operation: "*" };
      const runs: Record<string, () => void> = {};
      const listen = (type: string, run: () => void) => { const before = runs[type]; runs[type] = () => { before?.(); run(); }; };
      const element = () => ({ replaceChildren: () => undefined, dataset: {}, className: "", textContent: "" });
      const icon = { dataset: { harness: "custom" }, cloneNode: element };
      const others: Record<string, object> = { "agent-icons": { content: { children: [icon], querySelector: () => icon } }, "agent-preview": element(), "service-preview": element(), "decision-preview": element() };
      const kind = { value: "email-domain", form: { elements: { namedItem: (name: string) => ({ value: values[name], selectedOptions: [{ textContent: "", dataset: {}, getAttribute: () => "" }] }) }, addEventListener: listen }, addEventListener: () => undefined, selectedOptions: [{ getAttribute: () => "" }] };
      const document = { addEventListener: () => undefined, getElementById: (id: string) => id === "kind" ? kind : others[id] ?? null, createElement: element, querySelector: () => null, querySelectorAll: (query: string) => query === "#kind option[data-phrases]" ? [domain] : [] };
      runInNewContext(readFileSync(new URL("../web/assets/app.js", import.meta.url), "utf8"), { document, window: { addEventListener: listen }, location: { pathname: "/rules", search: "" }, URLSearchParams });
      expect(domain.textContent).toBe(phrases["ask|*"]);
      for (const type of ["change", "pageshow"]) for (const decision of DECISIONS) for (const operation of OPERATIONS) {
        Object.assign(values, { decision, operation });
        runs[type]!();
        expect(domain.textContent).toBe(phrases[`${decision}|${operation}`]);
      }
    });
  });

  it("the removal of a deny rule names the Gmail actions that an Allow rule then permits", () => {
    const { app } = appWith(GMAIL_MODIFY);
    for (const operation of ["create", "update", "move"] as const) app.rules.setOwnerRule("claude-code", "email:work:*", "allow", operation);
    app.rules.setOwnerRule("claude-code", "email://addr/x@y.example", "deny", "*");
    const rules = app.rules.list();
    const deny = rules.find((rule) => rule.decision === "deny")!;
    const ask = (hosted: boolean) => ruleRemoval(deny, rules, undefined, undefined, [], hosted).question;
    expect(ask(false)).toMatch(/Without a question: saving new drafts, changing drafts and changing labels\.$/);
    expect(ask(true)).toMatch(/Without a question: adding, changing and moving\.$/);
    // The form on the Rules page asks the same question.
    expect(rulesPage(rules, [], "csrf", NOW).html).toContain("Without a question: saving new drafts, changing drafts and changing labels.");
    app.close();
  });

  it.each(["email://addr/kim@partner.example", "email://domain/partner.example", "email:*", "label:partner"])("the removal of a deny of reads on %s names the Gmail change that then needs no approval", async (resource) => {
    const { app, ctx } = appWith(GMAIL_MODIFY);
    app.labels.add("email://domain/partner.example", "partner");
    app.rules.setOwnerRule("claude-code", "email:work:*", "allow", "create");
    app.rules.setOwnerRule("claude-code", resource, "deny", "read");
    const draft = () => app.gmail!.createDraft(ctx, { to: ["kim@partner.example"], subject: "New", body: "Body", ...P });
    expect(await draft()).toMatchObject({ written: false, pending: null });
    const rules = app.rules.list();
    const deny = rules.find((rule) => rule.decision === "deny")!;
    const warning = "This can let 1 Allow rule take effect for Claude Code without your approval: 1 email account rule. Without a question: saving new drafts.";
    expect(ruleRemoval(deny, rules).question).toContain(warning);
    const web = await signIn(app);
    const form = new RegExp(`action="/rules/${deny.id}/delete"[^>]*data-confirm="([^"]*)"`).exec((await web.get("/rules")).body)![1]!;
    expect(form).toContain(warning);
    // The hosted service writes nothing in Gmail, so its question stays the same.
    expect(ruleRemoval(deny, rules, undefined, undefined, [], true).question).not.toContain("This can let");
    app.rules.remove(deny.id);
    expect(await draft()).toMatchObject({ written: true });
  });

  it("the removal of a deny of reads names no change without an Allow rule for it", () => {
    const { app } = appWith(GMAIL_MODIFY);
    app.rules.setOwnerRule("claude-code", "email:work:*", "allow", "read");
    app.rules.setOwnerRule("claude-code", "email://addr/x@y.example", "deny", "read");
    app.rules.setOwnerRule("claude-code", "email://addr/x@y.example", "deny", "search");
    app.rules.setOwnerRule("claude-code", "email:work:*", "allow", "create");
    const rules = app.rules.list();
    const ask = (operation: string) => ruleRemoval(rules.find((rule) => rule.decision === "deny" && rule.operation === operation)!, rules).question;
    expect(ask("read")).toMatch(/Without a question: reading and saving new drafts\.$/);
    // A deny of searches stops no Gmail change.
    expect(ask("search")).not.toContain("Without a question");
    app.close();
  });

  it("the approval, its details and the Dashboard keep the spaces of a header", async () => {
    const { app, ctx, box } = appWith(GMAIL_MODIFY);
    box.drafts.set("dr1", mail("dm1", { From: "alex@salvor.example", "Reply-To": '"Zoë  Z" <a@b.org>', To: "kim@partner.example", Subject: "First  second" }, "x"));
    const r = await app.gmail!.deleteDraft(ctx, { draftId: "dr1", ...P });
    const web = await signIn(app);
    for (const path of ["/", "/approvals", `/approvals/${r.pending!.request_id}`]) {
      const page = (await web.get(path)).body;
      expect(page, path).toContain('<dt>Reply-To</dt><dd><span class="email-header">&#34;Zoë  Z&#34; &#60;a@b.org&#62;</span></dd>');
      expect(page, path).toContain('<dt>Subject</dt><dd><span class="email-header">First  second</span></dd>');
    }
    const css = readFileSync(new URL("../web/assets/app.css", import.meta.url), "utf8");
    expect(css).toMatch(/\n\.email-header \{[^}]*white-space: pre-wrap/);
  });
});
