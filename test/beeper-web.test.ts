import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ALL_BEEPER, beeperAccountUri, BEEPER_REQUEST_ITEM } from "../src/beeper/uri.js";
import { ensureWebToken } from "../src/web/auth.js";
import { packageAssetUrls } from "../src/web/assets.js";
import { approvalPage } from "../src/web/pages/approvals.js";
import { connectionsPage } from "../src/web/pages/connections-core.js";
import { startWeb } from "../src/web/server.js";
import { fakeChat, KIM, onCleanup, P, people, SAM, setup, TEAM, tempDir, TOKEN } from "./helpers/fake-beeper.js";

const TEXT = "Lunch at 1 PM?\n\n  Bring the  plan & <notes>.";
const ESCAPED = "Lunch at 1 PM?\n\n  Bring the  plan &#38; &#60;notes&#62;.";
type Form = Array<[string, string]>;

async function web(options: Parameters<typeof setup>[0] = {}) {
  const s = await setup(options);
  const tokenPath = join(tempDir(), "web-token");
  const { token } = ensureWebToken(tokenPath);
  const server = await startWeb(s.app, { hosts: ["127.0.0.1"], port: 0, tokenPath });
  onCleanup(() => server.close());
  const origin = `http://127.0.0.1:${server.port}`;
  let cookie = "";
  const send = (method: string, path: string, form?: Form) => new Promise<{ status: number; location: string | undefined; body: string; cookies: string[] }>((resolve, reject) => {
    const body = form && new URLSearchParams(form).toString();
    const req = httpRequest(`${origin}${path}`, { method, headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { "content-type": "application/x-www-form-urlencoded", origin } : {}) } }, (res) => {
      let text = "";
      res.on("data", (c) => { text += String(c); });
      res.on("end", () => resolve({ status: res.statusCode!, location: res.headers.location, body: text, cookies: res.headers["set-cookie"] ?? [] }));
    });
    req.on("error", reject);
    req.end(body);
  });
  const csrfOf = (page: string) => /name="csrf" value="([^"]+)"/.exec(page)![1]!;
  const login = await send("GET", "/login");
  cookie = login.cookies[0]!.split(";")[0]!;
  const done = await send("POST", "/login", [["csrf", csrfOf(login.body)], ["token", token]]);
  cookie = done.cookies.find((c) => c.startsWith("warden_session="))!.split(";")[0]!;
  const get = async (path: string) => (await send("GET", path)).body;
  const csrf = csrfOf(await get("/connections"));
  return { ...s, get, send, post: (path: string, form: Form = []) => send("POST", path, [["csrf", csrf], ...form]) };
}
const between = (page: string, from: string, to: string) => {
  const start = page.indexOf(from);
  expect(start, from).toBeGreaterThan(-1);
  return page.slice(start, page.indexOf(to, start));
};
const row = (page: string) => between(page, '<tr class="svc" id="beeper">', "</tr>");
const dialogOf = (page: string, id: string) => between(page, `<dialog id="${id}"`, "</dialog>");

const connectionOf = (page: string): [string, string] => ["connection", /name="connection" value="([^"]+)"/.exec(dialogOf(page, "beeper-accounts"))![1]!];

describe("the Integrations page", () => {
  it("refuses an account form of an earlier connection, and one without a connection", async () => {
    const w = await web({ select: null });
    const old = connectionOf(await w.get("/connections?beeper=accounts"));
    await w.app.beeper!.admin.disconnect();
    await w.app.beeper!.admin.connect({ url: w.beeper.url, token: TOKEN });
    for (const form of [[old, ["account", "telegram"]], [["account", "telegram"]]] as Form[]) {
      const r = await w.post("/beeper/accounts", form);
      expect(r.status).toBe(400);
      expect(r.body).toContain("The Beeper connection changed.");
    }
    expect(w.app.beeper!.status().accounts).toEqual([]);
  });

  it("shows the account ID when two accounts have the same name", async () => {
    const w = await web({ select: null });
    w.beeper.accounts.push({ accountID: "telegram2", network: "Telegram", status: "connected", user: { id: "@me2", fullName: "Alex Example" } });
    const choices = dialogOf(await w.get("/connections?beeper=accounts"), "beeper-accounts");
    expect(choices).toContain("Alex Example, telegram<");
    expect(choices).toContain("Alex Example, telegram2<");
    expect(choices).not.toContain("Alex Work, slack");
  });

  it("shows a quiet Connect button, and one gold button in the form", async () => {
    const w = await web({ connect: false });
    const page = await w.get("/connections");
    expect(row(page)).toContain('aria-label="Connect Beeper">Connect</a>');
    expect(row(page)).not.toMatch(/Not connected|pill|class="[^"]*gold/);
    const form = dialogOf(page, "connect-beeper");
    expect(form).toContain('type="password" name="token"');
    expect(form).toContain('value="127.0.0.1:23373"');
    expect(form.match(/class="gold"/g)).toHaveLength(1);
    expect(form).toContain('id="beeper-token-info"');
  });

  it("connects, asks for the accounts, and saves them", async () => {
    const w = await web({ connect: false });
    expect(await w.post("/beeper/connect", [["url", w.beeper.url.replace("http://", "")], ["token", TOKEN]])).toMatchObject({ status: 303, location: "/connections?beeper=accounts" });
    const picker = await w.get("/connections?beeper=accounts");
    expect(picker).not.toContain(TOKEN);
    const choices = dialogOf(picker, "beeper-accounts");
    expect(choices.match(/type="checkbox"/g)).toHaveLength(3);
    expect(choices).not.toContain(" checked");
    expect(row(picker)).toContain("No account chosen");
    const connection = connectionOf(picker);
    expect(await w.post("/beeper/accounts", [connection, ["account", "telegram"], ["account", "signal"]])).toMatchObject({ status: 303, location: "/connections?ok=beeper-accounts" });
    const page = await w.get("/connections?ok=beeper-accounts");
    expect(page).toContain("The Beeper accounts are saved.");
    expect(row(page)).toContain('<h3>Beeper</h3><p><span class="count">2 accounts</span></p>');
    expect(row(page)).toContain('href="/connections?beeper=accounts">Accounts</a>');
    expect(row(page)).toContain(">Healthy<");
    expect(w.app.beeper!.status().accounts.map((a) => a.id)).toEqual(["telegram", "signal"]);
    // No box: the owner takes every account away.
    await w.post("/beeper/accounts", [connection]);
    expect(w.app.beeper!.status().accounts).toEqual([]);
  });

  it("shows one account by name on line 2", async () => {
    const w = await web({ select: ["telegram"] });
    expect(row(await w.get("/connections"))).toMatch(/<h3>Beeper<\/h3><p>.*Telegram \(Alex Example\)/);
  });

  it("puts an error in the form, keeps the address, and never repeats the token", async () => {
    const w = await web({ connect: false });
    const remote = await w.post("/beeper/connect", [["url", "beeper.example:23373"], ["token", TOKEN]]);
    expect(remote.status).toBe(400);
    expect(remote.body).toContain("Warden connects to Beeper only on this Mac.");
    expect(dialogOf(remote.body, "connect-beeper")).toContain("data-retry");
    expect(dialogOf(remote.body, "connect-beeper")).toContain('value="beeper.example:23373"');
    const wrong = await w.post("/beeper/connect", [["url", w.beeper.url], ["token", `${TOKEN}-wrong`]]);
    expect(wrong.body).toContain("Beeper refused the token.");
    for (const r of [remote, wrong]) expect(r.body).not.toContain(TOKEN);
  });

  it("does not replace a connection, and refuses a form without the CSRF token", async () => {
    const w = await web();
    expect((await w.post("/beeper/connect", [["url", w.beeper.url], ["token", TOKEN]])).status).toBe(409);
    for (const path of ["/beeper/connect", "/beeper/accounts", "/beeper/disconnect"]) expect((await w.send("POST", path, [["confirmed", "1"]])).status, path).toBe(403);
    expect(w.app.beeper!.status().accounts).toHaveLength(2);
  });

  it("warns in the modal, and asks first when the browser has no script", async () => {
    const w = await web();
    w.rule(SAM, "allow");
    w.rule(KIM, "deny");
    const page = await w.get("/connections");
    expect(row(page)).toContain('data-open="disconnect-beeper"');
    expect(row(page)).not.toContain("deletes its token");
    expect(dialogOf(page, "disconnect-beeper")).toContain("Your Deny rules stay.");
    const asked = await w.post("/beeper/disconnect");
    expect(asked.body).toContain("Disconnect Beeper?");
    expect(w.app.beeper!.status().state).toBe("ok");
    expect(await w.post("/beeper/disconnect", [["confirmed", "1"]])).toMatchObject({ status: 303, location: "/connections?ok=beeper-disconnected" });
    expect(w.app.beeper!.status().state).toBe("not_connected");
    expect(w.app.rules.list().map((r) => r.resource)).toEqual([KIM]);
  });

  it("does not name Beeper on a page of hosted Warden", () => {
    const none = { state: "not_connected" as const, workspace: null, tools: 0, hidden: [], changed: [], reviewedAt: null };
    const page = connectionsPage({ whatsapp: { ok: false, cause: "not_configured", detail: "x" }, accounts: [], calendar: [], drive: [], notion: none, agents: [] }, Date.now(), "csrf", packageAssetUrls, undefined, true).html;
    expect(page).not.toMatch(/beeper/i);
  });
});

describe("the approval pages", () => {
  it("show the account, the chat, the people and the exact text of a send, with no Always allow", async () => {
    const w = await web();
    const id = (await w.flow.sendMessage(w.ctx(), { chat: SAM, text: TEXT, ...P })).pending!.request_id;
    const page = await w.get(`/approvals/${id}`);
    const main = page.slice(page.indexOf("<main"));
    for (const text of ["Telegram", "Alex Example", "Sam", "Text to send"]) expect(main).toContain(text);
    for (const hidden of ["<dt>Call</dt>", "<dt>Arguments</dt>", "<dt>Chat ID</dt>", "text_sha256", "!sam:local"]) expect(main).not.toContain(hidden);
    expect(main).toContain(`aria-label="Exact text">${ESCAPED}</div>`);
    expect(main).not.toMatch(/open=add/);
    const cards = await w.get("/approvals");
    expect(cards).toContain(ESCAPED);
    expect(cards.slice(cards.indexOf("<main"))).not.toMatch(/open=add/);
    expect(await w.post("/rules", [["kind", "beeper-chat"], ["target", SAM], ["agent", "*"], ["decision", "allow"], ["operation", "send"]])).toMatchObject({ status: 400 });
  });

  it("show the chat ID when two chats have the same name", async () => {
    const w = await web();
    w.beeper.chats.push(fakeChat("!sam7:local", "telegram", "Sam"));
    const id = (await w.flow.sendMessage(w.ctx(), { chat: SAM, text: TEXT, ...P })).pending!.request_id;
    expect(await w.get(`/approvals/${id}`)).toMatch(/<dt>Chat ID<\/dt><dd>!sam:local/);
    expect(await w.get("/approvals")).toContain("Chat ID: !sam:local");
  });

  it("show no raw call for a read, and keep it for another integration", async () => {
    const w = await web();
    const id = (await w.flow.search(w.ctx(), { query: "lunch", ...P })).pending!.request_id;
    const page = await w.get(`/approvals/${id}`);
    expect(page).toContain("Search your Beeper messages for");
    expect(page).not.toMatch(/<dt>(Call|Arguments)<\/dt>/);
    const other = approvalPage({ ...w.app.owner.show(id), items: [{ resource: "whatsapp://request/query", description: "x", reason: "x", state: "pending", count: null }] }, "csrf", Date.now());
    expect(String(other.html ?? other)).toMatch(/<dt>Call<\/dt>.*<dt>Arguments<\/dt>/s);
  });

  it("show every participant on the card", async () => {
    const w = await web();
    const names = Array.from({ length: 22 }, (_, i) => `Guest${i + 1}`);
    w.beeper.chat("!team:local").participants = people(...names);
    await w.flow.sendMessage(w.ctx(), { chat: TEAM, text: TEXT, ...P });
    expect(await w.get("/approvals")).toContain(names.join(", "));
  });

  it("offer an exact rule for a draft", async () => {
    const w = await web();
    const id = (await w.flow.createDraft(w.ctx(), { chat: SAM, text: TEXT, ...P })).pending!.request_id;
    const page = await w.get(`/approvals/${id}`);
    expect(page).toContain("Text of the draft");
    expect(page).toContain(`aria-label="Exact text">${ESCAPED}</div>`);
    const link = /href="(\/rules\?open=add[^"]*)"/.exec(page)![1]!.replaceAll("&#38;", "&").replaceAll("&amp;", "&");
    const params = new URLSearchParams(link.split("?")[1]);
    expect([params.get("resource"), params.get("operation")]).toEqual([SAM, "create"]);
  });

  it("warn about the draft that stays in Beeper", async () => {
    const w = await web();
    const { response } = await w.approved(w.flow.createDraft(w.ctx(), { chat: SAM, text: TEXT, ...P }));
    const id = (await w.flow.sendDraft(w.ctx(), { draft_id: response.beeper!.draft!.draft_id, ...P })).pending!.request_id;
    expect(await w.get(`/approvals/${id}`)).toContain("The draft can stay in Beeper after the send.");
  });

  it("show no text after the request ends", async () => {
    const w = await web();
    const id = (await w.flow.sendMessage(w.ctx(), { chat: SAM, text: TEXT, ...P })).pending!.request_id;
    w.app.owner.decide(id, "deny");
    for (const path of [`/approvals/${id}`, "/approvals", "/audit"]) expect(await w.get(path), path).not.toContain("Bring the");
  });
});

describe("the rules and the activity", () => {
  it("name the Beeper targets, and filter on them", async () => {
    const w = await web();
    w.rule(ALL_BEEPER, "ask");
    w.rule(beeperAccountUri("signal"), "deny");
    w.rule(SAM, "allow", "create");
    w.rule("whatsapp://chat/1", "allow");
    const page = await w.get("/rules?connector=beeper");
    expect(page).toContain("Writing drafts · the Beeper chat");
    expect(page).not.toContain("whatsapp://chat/1");
    await w.flow.listChats(w.ctx(w.allow()), P);
    expect(await w.get("/audit?integration=beeper")).toMatch(/<option value="beeper" selected/);
  });
});

describe("the deletion of a Deny rule for reads", () => {
  it.each([["the chat", SAM], ["the account", beeperAccountUri("telegram")], ["all of Beeper", ALL_BEEPER]])("warns about the drafts that a rule allows, on %s", async (_name, target) => {
    const w = await web();
    w.rule(SAM, "allow", "create");
    w.rule(target, "deny", "read");
    const deny = w.app.rules.list().find((r) => r.decision === "deny")!;
    const formOf = async () => between(await w.get("/rules?connector=beeper"), `action="/rules/${deny.id}/delete"`, "</form>");
    const form = await formOf();
    expect(form).toMatch(/This can let 1 Allow rule take effect .*1 Beeper chat rule.* Without a question: adding\./);
    const version = /name="version" value="([^"]+)"/.exec(form)![1]!;
    // Another rule for drafts makes the confirmation old.
    w.rule(TEAM, "allow", "create");
    if (target !== SAM) {
      await w.post(`/rules/${deny.id}/delete`, [["version", version], ["confirmed", "1"]]);
      expect(w.app.rules.list().some((r) => r.id === deny.id)).toBe(true);
      expect(await formOf()).toContain("2 Allow rules");
    }
  });

  it("does not warn while another Deny rule still blocks the drafts", async () => {
    const w = await web();
    w.rule(SAM, "allow", "create");
    w.rule(SAM, "deny", "read");
    w.app.rules.setOwnerRule("*", SAM, "deny", "read");
    const deny = w.app.rules.list().find((r) => r.decision === "deny")!;
    expect(between(await w.get("/rules?connector=beeper"), `action="/rules/${deny.id}/delete"`, "</form>")).not.toContain("take effect");
  });
});

describe("the Activity page", () => {
  it("does not say that the approval of one request covers all chats", async () => {
    const w = await web();
    await w.approved(w.flow.sendMessage(w.ctx(), { chat: SAM, text: TEXT, ...P }));
    const { seq, entry } = w.app.audit.tail(20).find((t) => t.entry.tool === "owner_decision")!;
    expect(entry.items[0]!.resource).toBe(BEEPER_REQUEST_ITEM);
    const covers = between(await w.get(`/audit/${seq}`), "<h2>What it covers</h2>", "</ul>");
    expect(covers).toContain("this Beeper request");
    expect(covers).not.toContain("all your Beeper chats");
  });
});
