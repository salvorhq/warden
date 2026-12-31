import { mkdirSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ALL_BEEPER, beeperAccountUri, beeperChatUri, BEEPER_REQUEST_ITEM } from "../src/beeper/uri.js";
import { ensureWebToken } from "../src/web/auth.js";
import { packageAssetUrls } from "../src/web/assets.js";
import { approvalPage } from "../src/web/pages/approvals.js";
import { connectionsPage } from "../src/web/pages/connections-core.js";
import { startWeb } from "../src/web/server.js";
import { fakeChat, IN_MERGE, KIM, MERGED, onCleanup, P, people, SAM, SECRET, setup, TEAM, tempDir, TOKEN } from "./helpers/fake-beeper.js";

const TEXT = "Lunch at 1 PM?\n\n  Bring the  plan & <notes>.";
const ESCAPED = "Lunch at 1 PM?\n\n  Bring the  plan &#38; &#60;notes&#62;.";
type Form = Array<[string, string]>;

/** A new draft needs no approval by default. An Ask rule makes the request, and then it goes, so the pages show no extra rule. */
async function askedDraft(w: Awaited<ReturnType<typeof setup>>, input: Parameters<typeof w.flow.createDraft>[1]) {
  w.app.rules.setOwnerRule("*", ALL_BEEPER, "ask", "create");
  const asked = await w.flow.createDraft(w.ctx(), input);
  for (const rule of w.app.rules.list()) if (rule.agent === "*" && rule.resource === ALL_BEEPER && rule.operation === "create") w.app.rules.remove(rule.id);
  return asked;
}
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
const inZone = (zone: string) => {
  const saved = process.env.WARDEN_TIME_ZONE;
  process.env.WARDEN_TIME_ZONE = zone;
  onCleanup(() => { if (saved === undefined) delete process.env.WARDEN_TIME_ZONE; else process.env.WARDEN_TIME_ZONE = saved; });
};
const inUtc = () => inZone("UTC");
/** The words that the owner sees, without the attributes. */
const seen = (page: string) => page.slice(page.indexOf("<main")).replace(/<[^>]*>/g, " ");
const row = (page: string) => between(page, '<tr class="svc" id="beeper">', "</tr>");
const dialogOf = (page: string, id: string) => between(page, `<dialog id="${id}"`, "</dialog>");

/** The connection counter in the Add rule form. */
const openedIn = (page: string): [string, string] => ["opened", /name="opened" value="([^"]*)"/.exec(between(page, '<dialog id="add-rule"', "</dialog>"))![1]!];
const connectionOf = (page: string): [string, string] => ["connection", /name="connection" value="([^"]+)"/.exec(dialogOf(page, "beeper-accounts"))![1]!];

describe("the Integrations page", () => {
  it("names a problem that a disconnect does not solve, and offers no disconnect", async () => {
    const w = await web();
    // The database has no record of a connection, as another database would.
    w.app.db.exec("DELETE FROM integration_changes");
    const page = await w.get("/connections");
    expect(row(page)).not.toMatch(/Disconnect|Reconnect|Reauthenticate/);
    const details = dialogOf(page, "beeper-details");
    expect(details).toContain("Warden has no record of the stored Beeper connection in this database.");
    expect(details).toContain("db_path");
    expect(details).not.toMatch(/Disconnect|Reconnect|Reauthenticate/);
    const refused = await w.post("/beeper/disconnect", [["confirmed", "1"]]);
    const again = await w.post("/beeper/connect", [["token", TOKEN], ["url", w.beeper.url]]);
    for (const { status, body } of [refused, again]) {
      expect(status).toBe(409);
      expect(seen(body)).toMatch(/Warden has no record of the stored Beeper connection in this database\..*db_path/);
      expect(body).not.toContain("Disconnect it first");
    }
  });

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
    expect(row(picker)).toContain("</h3></div>");
    const connection = connectionOf(picker);
    expect(await w.post("/beeper/accounts", [connection, ["account", "telegram"], ["account", "signal"]])).toMatchObject({ status: 303, location: "/connections?ok=beeper-accounts" });
    const page = await w.get("/connections?ok=beeper-accounts");
    expect(page).toContain("The Beeper accounts are saved.");
    expect(row(page)).toContain('<h3><button type="button" class="svc-open" data-row-open="beeper-details" aria-haspopup="dialog" aria-label="Beeper details">Beeper</button></h3><p><span class="count">2 accounts</span></p>');
    expect(row(page)).toContain('href="/connections?beeper=accounts">Accounts</a>');
    expect(row(page)).toContain(">Healthy<");
    expect(w.app.beeper!.status().accounts.map((a) => a.id)).toEqual(["telegram", "signal"]);
    // No box: the owner takes every account away.
    await w.post("/beeper/accounts", [connection]);
    expect(w.app.beeper!.status().accounts).toEqual([]);
  });

  it("shows no count for one account, and names it in Details", async () => {
    const w = await web({ select: ["telegram"] });
    const page = await w.get("/connections");
    expect(row(page)).toMatch(/<h3><button[^>]* class="svc-open"[^>]*>Beeper<\/button><\/h3><\/div>/);
    expect(dialogOf(page, "beeper-details")).toContain("<dt>Accounts</dt><dd>Telegram (Alex Example)</dd>");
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

  it("shows what to do when an old key stops the connection", async () => {
    const w = await web({ connect: false });
    mkdirSync(join(w.home, "key"));
    const failed = await w.post("/beeper/connect", [["url", w.beeper.url], ["token", TOKEN]]);
    expect(failed.status).toBe(400);
    expect(failed.body).toContain("Delete it, then connect Beeper again.");
    expect(failed.body).not.toContain(TOKEN);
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
  /** What the owner reads: no tags, no attributes and no addresses of links. */
  const cardOf = (page: string) => between(page, 'class="panel feature chat-review"', "</section>");

  it("show the chat, then the exact text, then the people of a send, with no Always allow", async () => {
    const w = await web();
    const id = (await w.flow.sendMessage(w.ctx(), { chat: TEAM, text: TEXT, ...P })).pending!.request_id;
    const page = await w.get(`/approvals/${id}`);
    const cards = await w.get("/approvals");
    const dashboard = await w.get("/");
    for (const main of [page.slice(page.indexOf("<main")), cardOf(cards), cardOf(dashboard)]) {
      const order = ["Send a message to “Team lunch”", "Telegram (Alex Example)", "Text to send", `aria-label="Exact text">${ESCAPED}</div>`, "<bdi>Sam</bdi>", "<bdi>Kim</bdi>", "3 in all, with you", "Plan lunch with Sam", 'value="allow_once"'].map((part) => main.indexOf(part));
      expect(order).not.toContain(-1);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(main.match(/class="gold"/g)).toHaveLength(1);
      expect(main).toContain('name="csrf"');
      expect(main).not.toMatch(/open=add/);
    }
    for (const view of [page, cards, dashboard]) for (const hidden of [id, "!team:local", "text_sha256", "beeper:chat", "warden://", "Chat ID", "Arguments"]) expect(seen(view), hidden).not.toContain(hidden);
    expect(cards).toContain('aria-label="Select Send a message to “Team lunch”" data-deny-only');
    expect(await w.post("/rules", [["kind", "beeper-chat"], ["target", SAM], ["agent", "*"], ["decision", "allow"], ["operation", "send"]])).toMatchObject({ status: 400 });
  });

  it("show the longest text in full, and only Details in its queue row", async () => {
    const w = await web();
    const text = `${"Long line. ".repeat(900)}The end.`;
    const id = (await w.flow.sendMessage(w.ctx(), { chat: SAM, text, ...P })).pending!.request_id;
    expect(await w.get(`/approvals/${id}`)).toContain(`aria-label="Exact text">${text}</div>`);
    expect(cardOf(await w.get("/approvals"))).toContain(`>${text}</div>`);
    w.pass(1);
    await askedDraft(w, { chat: TEAM, text: TEXT, ...P });
    const queue = between(await w.get("/approvals"), "<tr data-request>", "</tr>");
    expect(queue).toContain(">Send a message to “Sam”</a>");
    expect(queue).toContain("Long line. Long line.");
    expect(queue).toContain("data-deny-only");
    expect(queue).not.toContain('value="allow_once"');
    expect(seen(`<main>${queue}`)).not.toContain(id);
    expect((await w.post("/approvals/bulk", [["request", id], ["decision", "allow_once"]])).status).toBe(409);
  });

  it("tell two chats with the same name apart by their details, without the chat ID", async () => {
    const w = await web();
    const person = (id: string, phoneNumber: string) => ({ ...people("Sam"), items: [people().items[0]!, { id, fullName: "Sam", phoneNumber, isSelf: false }] });
    w.beeper.chat("!sam:local").participants = person("@sam", "+15550101");
    w.beeper.chats.push(fakeChat("!sam7:local", "telegram", "Sam", { participants: person("@sam7", "+15550107") }));
    const OTHER = SAM.replace("sam", "sam7");
    const ids: string[] = [];
    for (const chat of [SAM, OTHER]) for (const ask of [
      () => w.flow.sendMessage(w.ctx(), { chat, text: TEXT, ...P }), () => askedDraft(w, { chat, text: TEXT, ...P }),
      () => w.flow.read(w.ctx(), { chat, ...P }), () => w.flow.search(w.ctx(), { chat, query: "lunch", ...P }),
    ]) {
      const answer = await ask();
      for (const hidden of ["+1555010", "Alex Example"]) expect(JSON.stringify(answer)).not.toContain(hidden);
      ids.push(answer.pending!.request_id);
    }
    for (const [n, id] of ids.entries()) {
      const page = await w.get(`/approvals/${id}`);
      expect(page).toContain(`<bdi>Sam (${n < 4 ? "+15550101" : "+15550107"})</bdi>`);
      expect(page).not.toContain(n < 4 ? "+15550107" : "+15550101");
      expect(page).toContain("<dt>Chat type</dt><dd>Direct chat</dd>");
      expect(page).toMatch(/<dt>Last activity<\/dt><dd><time datetime="2026-10-15T09:00:00.000Z" data-exact>/);
      expect(page).toContain("Another chat in this account has the same name. Check the participants");
      expect(seen(page)).not.toContain("!sam");
    }
    const queue = await w.get("/approvals");
    expect(seen(queue)).not.toContain("!sam");
    for (const phone of ["+15550101", "+15550107"]) expect(between(queue, "<tbody", "</tbody>")).toContain(`Direct chat with Sam (${phone}) · `);
    // The end of a request clears the details.
    expect(w.stored()).toContain("+15550101");
    for (const id of ids) w.app.owner.decide(id, "deny");
    expect(w.stored()).not.toContain("+1555010");
  });

  it.each([
    ["the chat type", { type: "group" as const }, false],
    ["the last activity", { lastActivity: "2026-10-14T09:00:00Z" }, false],
    ["the number of participants", { participants: people("Sam", "Kim") }, false],
    ["nothing", {}, true],
    ["only the seconds of the last activity", { lastActivity: "2026-10-15T09:00:30Z" }, true],
    ["a list of participants that is not complete", { participants: { ...people("Kim"), hasMore: true } }, true],
  ])("say if the details are enough when the other chat differs in %s", async (_name, over, alike) => {
    const w = await web();
    w.beeper.chats.push(fakeChat("!sam7:local", "telegram", "Sam", { participants: people("Sam"), ...over }));
    const id = (await w.flow.read(w.ctx(), { chat: SAM, ...P })).pending!.request_id;
    const page = await w.get(`/approvals/${id}`);
    expect(page.includes("Warden cannot tell them apart.")).toBe(alike);
    expect(page.includes("has the same name. Check")).toBe(!alike);
  });

  it("keep the warning when Beeper cannot search the names, and show no warning for a clear name", async () => {
    const w = await web();
    const clear = await w.get(`/approvals/${(await w.flow.read(w.ctx(), { chat: SAM, ...P })).pending!.request_id}`);
    expect(clear).not.toContain("Check which chat this is");
    for (const part of ["<bdi>Sam</bdi>", "2 in all, with you", "<dt>Chat type</dt><dd>Direct chat</dd>", "<dt>Last activity</dt>"]) expect(clear).toContain(part);
    w.beeper.searchFault = 500;
    expect(await w.get(`/approvals/${(await w.flow.read(w.ctx(), { chat: SAM, ...P })).pending!.request_id}`)).toContain("Warden cannot tell them apart.");
  });

  const rowsOf = (page: string) => [...page.matchAll(/<tr data-request>.*?<\/tr>/gs)].map((m) => m[0]);
  const lineOf = (row: string) => between(row, '<p class="lines chat-line">', "</p>");

  it("put the message or the purpose first in a queue row, then the account, with no warning in the row", async () => {
    const w = await web();
    w.beeper.chats.push(fakeChat("!sam7:local", "telegram", "Sam"));
    const read = (await w.flow.read(w.ctx(), { chat: SAM, purpose: "Plan\nlunch" })).pending!.request_id;
    expect(cardOf(await w.get("/approvals"))).toContain("Check which chat this is");
    w.pass(1);
    await w.flow.sendMessage(w.ctx(), { chat: SAM, text: TEXT, ...P });
    w.pass(1);
    await askedDraft(w, { chat: TEAM, text: TEXT, ...P });
    w.pass(1);
    await w.flow.listChats(w.ctx(), P);
    const [draft, send, asked] = rowsOf(await w.get("/approvals")) as [string, string, string];
    for (const row of [draft, send]) {
      expect(lineOf(row)).toMatch(/^<p class="lines chat-line"><span>Lunch at 1 PM\? Bring the plan &#38; &#60;notes&#62;\.<\/span><span>Telegram \(Alex Example\)<\/span>/);
      expect(row).not.toMatch(/info-button|value="allow_once"/);
    }
    expect(lineOf(asked)).toContain("<span>Direct chat with Sam · Plan lunch</span><span>Telegram (Alex Example)</span>");
    expect(asked).toContain('value="allow_once"');
    expect(asked).toContain(">Read messages in “Sam”</a>");
    expect(asked).toContain("<h3>Read the newest messages in “Sam”</h3>");
    for (const row of [draft, send, asked]) expect(row.replace(/<div class="info-panel".*?(?=<p class="lines)/s, "")).not.toContain("Another chat");
    // An approved request that waits for the agent, and the question of its withdrawal.
    w.app.owner.decide(read, "allow_once");
    const approved = between(await w.get("/approvals"), "Approved, not delivered yet", "</section>");
    expect(approved).toContain("Read the newest messages in “Sam”");
    expect(approved).not.toContain("!sam");
    expect(await w.get(`/approvals/${read}`)).toContain("Withdraw approval");
  });

  it("show a late difference between two chats in the queue row that has Allow once", async () => {
    const w = await web();
    const guests = Array.from({ length: 21 }, (_, i) => `Guest${i + 1}`);
    Object.assign(w.beeper.chat("!team:local"), { title: "Team", participants: people(...guests, "Kim") });
    w.beeper.chats.push(fakeChat("!team7:local", "telegram", "Team", { type: "group", participants: people(...guests, "Lee") }));
    for (const chat of [TEAM, TEAM.replace("team", "team7")]) { await w.flow.read(w.ctx(), { chat, ...P }); w.pass(1); }
    await w.flow.listChats(w.ctx(), P);
    const rows = rowsOf(await w.get("/approvals"));
    expect(rows).toHaveLength(2);
    for (const [i, name, other] of [[0, "Lee", "Kim"], [1, "Kim", "Lee"]] as const) {
      const about = between(rows[i]!, 'class="info-panel"', '<p class="lines');
      for (const part of [`<bdi>${name}</bdi>`, "23 in all, with you", "Group chat", "data-exact", "Telegram (Alex Example)", "Check the participants", P.purpose]) expect(about).toContain(part);
      expect(rows[i]).not.toContain(`<bdi>${other}</bdi>`);
      expect(rows[i]).toContain('value="allow_once"');
      expect(seen(`<main>${rows[i]}`)).not.toContain("!team");
    }
  });

  // The queue and the bulk handler ask for Details when the stored question is longer than 100 characters.
  it.each([
    ["a long account ID and a short phone number", "a".repeat(36), { phoneNumber: "+1555" }, true],
    ["a short account ID and a long email address", "tg", { email: `alex.${"x".repeat(40)}@mail.example` }, false],
  ])("offer Allow once for a read by the stored question, not by the label, with %s", async (_name, accountID, handle, review) => {
    const w = await web({ select: null });
    w.beeper.accounts.push({ accountID, network: "Telegram", status: "connected", user: { id: "@me2", fullName: "Alex Example", ...handle } });
    w.beeper.chats.push(fakeChat("!sam8:local", accountID, "Sam"));
    await w.app.beeper!.admin.select(["telegram", accountID]);
    const id = (await w.flow.read(w.ctx(), { chat: beeperChatUri(accountID, "!sam8:local"), purpose: "Lunch" })).pending!.request_id;
    const question = `Read the newest messages in the Beeper chat “Sam”, Telegram (Alex Example, ${accountID}).`;
    expect(w.app.owner.show(id).question).toBe(question);
    expect(question.length > 100).toBe(review);
    w.pass(1);
    await w.flow.listChats(w.ctx(), P);
    const [row] = rowsOf(await w.get("/approvals")) as [string];
    expect(row).toContain(Object.values(handle)[0]);
    expect(seen(`<main>${row}`)).not.toContain(accountID);
    expect(row.includes('value="allow_once"')).toBe(!review);
    expect(row.includes("data-deny-only")).toBe(review);
    expect((await w.post("/approvals/bulk", [["request", id], ["decision", "allow_once"]])).status).toBe(review ? 409 : 303);
    expect(w.app.owner.show(id).items[0]!.state).toBe(review ? "pending" : "approved_once");
  });

  it("keep each Beeper row of the queue at two lines", () => {
    const css = readFileSync(new URL("../web/assets/app.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.chat-row \.request-title \{[^}]*white-space: nowrap/);
    expect(css).toMatch(/\.chat-line \{[^}]*white-space: nowrap/);
    expect(css).toMatch(/\.chat-line span \{ flex: 1 1 0; min-width: 0; max-width: max-content;[^}]*text-overflow: ellipsis/);
  });

  it("do not say which messages a finished read had", async () => {
    const w = await web();
    w.beeper.moreMessages = "older-1";
    const { response } = await w.approved(w.flow.read(w.ctx(), { chat: SAM, ...P }));
    const id = (await w.flow.read(w.ctx(), { chat: SAM, cursor: response.beeper!.next_cursor!, ...P })).pending!.request_id;
    expect(await w.get(`/approvals/${id}`)).toContain("Read older messages in “Sam”");
    w.app.owner.decide(id, "allow_once");
    await w.app.warden.checkRequest(w.ctx(), id);
    const page = await w.get(`/approvals/${id}`);
    expect(page).toContain("<bdi>Read messages</bdi>");
    expect(page).not.toMatch(/Read (the newest|older) messages/);
  });

  it("show the exact limits of a search", async () => {
    const w = await web();
    inZone("Asia/Kolkata");
    const id = (await w.flow.search(w.ctx(), { query: "lunch", after: "2026-10-01T09:00:00.25Z", before: "2026-10-01T09:00:59Z", ...P })).pending!.request_id;
    const text = seen(await w.get(`/approvals/${id}`)).replace(/\s+/g, " ");
    expect(text).toContain("after Thu, 1 Oct 2026, 2:30:00.250 PM UTC+05:30");
    expect(text).toContain("before Thu, 1 Oct 2026, 2:30:59 PM UTC+05:30");
  });

  it("show each part of a search and a list, and keep the raw call for another integration", async () => {
    const w = await web();
    const id = (await w.flow.search(w.ctx(), { query: "lunch", after: "2026-10-01T09:00:00Z", ...P })).pending!.request_id;
    const page = await w.get(`/approvals/${id}`);
    for (const part of ["Search messages for “lunch”", "2 accounts", "<bdi>Telegram (Alex Example)</bdi>", "<bdi>Signal (+15550000)</bdi>", 'datetime="2026-10-01T09:00:00.000Z"']) expect(page).toContain(part);
    expect(page).not.toMatch(/<dt>(Call|Arguments|Request)<\/dt>/);
    const list = (await w.flow.listChats(w.ctx(), { query: "Sam", ...P })).pending!.request_id;
    expect(await w.get(`/approvals/${list}`)).toMatch(/List your chats with a name like “Sam”.*the agent gets the name, IDs, network/s);
    const other = approvalPage({ ...w.app.owner.show(id), items: [{ resource: "whatsapp://request/query", description: "x", reason: "x", state: "pending", count: null }] }, "csrf", Date.now());
    expect(String(other.html ?? other)).toMatch(/<dt>Call<\/dt>.*<dt>Arguments<\/dt>/s);
  });

  it("show every participant on the card, each with its own mark", async () => {
    const w = await web();
    const names = [...Array.from({ length: 21 }, (_, i) => `Guest${i + 1}`), "Kim, <b>Lee</b>"];
    w.beeper.chat("!team:local").participants = people(...names);
    await w.flow.sendMessage(w.ctx(), { chat: TEAM, text: TEXT, ...P });
    const card = cardOf(await w.get("/approvals"));
    for (const name of names.slice(0, 21)) expect(card).toContain(`<li><bdi>${name}</bdi></li>`);
    expect(card).toContain("<li><bdi>Kim, &#60;b&#62;Lee&#60;/b&#62;</bdi></li>");
  });

  it("tell the agent nothing about the people or the account before the approval", async () => {
    const w = await web();
    const answer = JSON.stringify(await w.flow.sendMessage(w.ctx(), { chat: TEAM, text: TEXT, ...P }));
    for (const hidden of ["Kim", "Alex Example", "Team lunch"]) expect(answer).not.toContain(hidden);
  });

  it("let the owner only deny a request that this Warden cannot read", async () => {
    const w = await web();
    const id = (await w.flow.sendMessage(w.ctx(), { chat: SAM, text: TEXT, ...P })).pending!.request_id;
    const { id: request, agent, approval_mode, question, purpose, task_id, created_at, expires_at, items } = w.app.owner.show(id);
    const page = approvalPage({ id: request, agent, approval_mode, question, purpose, task_id, created_at, expires_at, items, operation: null, unreadable: true }, "csrf", Date.now()).html;
    expect(page).toContain("You can only deny it.");
    expect(page).not.toContain("allow_once");
    expect(page).toContain('value="deny"');
  });

  it("offer an exact rule for a draft", async () => {
    const w = await web();
    const id = (await askedDraft(w, { chat: SAM, text: TEXT, ...P })).pending!.request_id;
    const page = await w.get(`/approvals/${id}`);
    expect(page).toContain("Write a draft for “Sam”");
    expect(page).toContain("Text of the draft");
    expect(page).toContain("Nothing is sent");
    expect(page).toContain(`aria-label="Exact text">${ESCAPED}</div>`);
    const link = /href="(\/rules\?open=add[^"]*)"/.exec(page)![1]!.replaceAll("&#38;", "&").replaceAll("&amp;", "&");
    const params = new URLSearchParams(link.split("?")[1]);
    expect([params.get("resource"), params.get("operation")]).toEqual([SAM, "create"]);
  });

  it("warn about the draft that stays in Beeper", async () => {
    const w = await web();
    const { response } = await w.approved(askedDraft(w, { chat: SAM, text: TEXT, ...P }));
    const id = (await w.flow.sendDraft(w.ctx(), { draft_id: response.beeper!.draft!.draft_id, ...P })).pending!.request_id;
    const page = await w.get(`/approvals/${id}`);
    expect(page).toContain("Send a draft to “Sam”");
    expect(page).toContain("The draft can stay in Beeper after the send.");
    expect(seen(page)).not.toContain(response.beeper!.draft!.draft_id);
  });

  it("show no text after the request ends", async () => {
    const w = await web();
    const id = (await w.flow.sendMessage(w.ctx(), { chat: SAM, text: TEXT, ...P })).pending!.request_id;
    w.app.owner.decide(id, "deny");
    for (const path of [`/approvals/${id}`, "/approvals", "/audit"]) expect(await w.get(path), path).not.toContain("Bring the");
  });
});

describe("the rules and the activity", () => {
  it("say in plain words what an Allow rule covers, and that sends always ask", async () => {
    const w = await web();
    w.rule(SAM, "allow", "create");
    w.rule(beeperAccountUri("telegram"), "allow");
    w.rule(beeperAccountUri("signal"), "deny");
    w.rule(KIM, "ask", "read");
    w.rule("whatsapp://chat/1", "allow");
    const help = "In Beeper, Warden always asks";
    for (const [path, shown] of [["/rules", true], ["/rules?connector=beeper", true], ["/rules?connector=gmail", false]] as const) expect((await w.get(path)).includes(help), path).toBe(shown);
    const rows = [...(await w.get("/rules")).matchAll(/<tr class="rule-row".*?<\/tr>/gs)].map((m) => m[0]);
    const row = (words: string) => rows.find((r) => r.includes(`<span class="rule-scope">${words}`))!;
    for (const words of ["Writing drafts · a Beeper chat whose name is unavailable", "Searching and reading · a Beeper account whose name is unavailable"]) expect(row(words)).toContain("Sends always ask</span> · Added");
    expect(rows.filter((r) => r.includes("Sends always ask"))).toHaveLength(2);
  });

  it("name the Beeper targets, and filter on them", async () => {
    const w = await web();
    w.rule(ALL_BEEPER, "ask");
    w.rule(beeperAccountUri("signal"), "deny");
    w.rule(SAM, "allow", "create");
    w.rule("whatsapp://chat/1", "allow");
    const page = await w.get("/rules?connector=beeper");
    expect(page).toContain("Writing drafts · a Beeper chat whose name is unavailable");
    expect(page).not.toContain("whatsapp://chat/1");
    await w.flow.listChats(w.ctx(w.allow()), P);
    expect(await w.get("/audit?integration=beeper")).toMatch(/<option value="beeper" selected/);
  });
});

describe("the names on the rules", () => {
  const RAW = /![a-z0-9]+:local|beeper:(?:chat|account):|Target ID/;
  type Labels = Record<string, { scope: string; sentence: string; question: string; target: string }>;
  const labelsOf = async (w: Awaited<ReturnType<typeof web>>) => {
    const { names } = JSON.parse(await w.get("/api/rules/names")) as { names: Labels };
    return { names, scopes: Object.values(names).map((n) => n.scope) };
  };

  it("name the chat, the network and the user, and no ID", async () => {
    const w = await web();
    w.rule(TEAM, "allow", "create");
    w.rule(beeperAccountUri("signal"), "deny");
    // Before the names come, the page has plain words.
    const first = await w.get("/rules");
    expect(first).toContain("Writing drafts · a Beeper chat whose name is unavailable");
    expect(first).toContain("Any kind of request · a Beeper account whose name is unavailable");
    expect(seen(first)).not.toMatch(RAW);
    const { names, scopes } = await labelsOf(w);
    expect(scopes.sort()).toEqual(["Any kind of request · your Beeper account Signal (+15550000)", "Writing drafts · the Beeper chat “Team lunch”, in Telegram (Alex Example)"]);
    expect(JSON.stringify(Object.values(names).map(({ scope, sentence, question, target }) => [scope, sentence, question, target]))).not.toMatch(RAW);
    // The next page has the names at once, also in the question before a removal and on the edit page.
    const page = await w.get("/rules");
    expect(page).toContain("the Beeper chat “Team lunch”, in Telegram (Alex Example)");
    expect(page).toContain("Sends always ask</span> · Added");
    for (const rule of w.app.rules.list()) {
      const asked = await w.post(`/rules/${rule.id}/delete`);
      expect(asked.body).toContain(rule.resource === TEAM ? "in the Beeper chat “Team lunch”, in Telegram (Alex Example)." : "your Beeper account Signal (+15550000).");
      for (const body of [asked.body, await w.get(`/rules/${rule.id}/edit`)]) expect(seen(body)).not.toMatch(RAW);
    }
    expect(w.stored()).not.toContain("Team lunch");
    expect(w.beeper.writes()).toEqual([]);
  });

  it("tell two chats with the same name apart by the people, and say when that is not enough", async () => {
    inUtc();
    const w = await web();
    const person = (id: string, phoneNumber: string) => ({ ...people("Sam"), items: [people().items[0]!, { id, fullName: "Sam", phoneNumber, isSelf: false }] });
    w.beeper.chat("!sam:local").participants = person("@sam", "+15550101");
    w.beeper.chats.push(fakeChat("!sam7:local", "telegram", "Sam", { participants: person("@sam7", "+15550107") }));
    w.rule(SAM, "allow");
    w.rule(SAM.replace("sam", "sam7"), "deny");
    expect((await labelsOf(w)).scopes.sort()).toEqual(["Any kind of request · the Beeper chat “Sam”, a direct chat with Sam (+15550107), in Telegram (Alex Example), last active Thu, 15 Oct 2026, 9:00 AM",
      "Searching and reading · the Beeper chat “Sam”, a direct chat with Sam (+15550101), in Telegram (Alex Example), last active Thu, 15 Oct 2026, 9:00 AM"]);
    w.beeper.chat("!sam7:local").participants = person("@sam7", "+15550101");
    w.rule(TEAM, "deny");
    expect((await labelsOf(w)).scopes.filter((s) => s.includes("(another chat looks the same)"))).toHaveLength(2);
  });

  it("give no name of an account that is not chosen, of a merged chat or of another person", async () => {
    const w = await web();
    for (const target of [SECRET, MERGED, IN_MERGE, beeperAccountUri("slack")]) w.rule(target, "deny");
    expect((await w.send("GET", "/api/rules/names")).status).toBe(503);
    expect(w.beeper.calls.some((c) => c.path.includes("!secret:local"))).toBe(false);
    w.rule(KIM, "deny");
    expect((await labelsOf(w)).scopes).toEqual(["Any kind of request · the Beeper chat “Kim”, in Signal (+15550000)"]);
    // The owner takes the account away: the older answer does not count.
    await w.app.beeper!.admin.select(["telegram"]);
    expect(await w.get("/rules")).not.toContain("“Kim”");
    // The account ID has another person now.
    w.beeper.accounts[0]!.user = { id: "@other", fullName: "Other Person" };
    w.rule(beeperAccountUri("telegram"), "deny");
    expect((await w.send("GET", "/api/rules/names")).body).not.toMatch(/Other Person|Alex Example/);
  });

  it("keep the account names, and the plain words for a chat, when Beeper does not answer", async () => {
    const w = await web();
    w.rule(SAM, "deny");
    w.rule(beeperAccountUri("telegram"), "deny");
    await w.beeper.stop();
    expect((await labelsOf(w)).scopes).toEqual(["Any kind of request · your Beeper account Telegram (Alex Example)"]);
    expect(await w.get("/rules")).toContain("a Beeper chat whose name is unavailable");
  });

  it("tell two accounts with the same name apart on a rule and on an approval, without the account ID", async () => {
    const w = await web({ select: null });
    w.beeper.accounts.push({ accountID: "telegram2", network: "Telegram", status: "connected", user: { id: "@me2", fullName: "Alex Example", phoneNumber: "+15550002" } });
    await w.app.beeper!.admin.select(["telegram", "telegram2"]);
    w.rule(beeperAccountUri("telegram2"), "deny");
    expect((await labelsOf(w)).scopes).toEqual(["Any kind of request · your Beeper account Telegram (Alex Example, +15550002)"]);
    const ask = async () => seen(await w.get(`/approvals/${(await w.flow.sendMessage(w.ctx(), { chat: SAM, text: TEXT, ...P })).pending!.request_id}`));
    w.beeper.accounts[0]!.user = { id: "@me", fullName: "Alex Example", phoneNumber: "+15550001" };
    expect(await ask()).toContain("Telegram (Alex Example, +15550001)");
    w.beeper.accounts[0]!.user = { id: "@me", fullName: "Alex Example", phoneNumber: "+15550002" };
    const page = await ask();
    expect(page).toContain("Telegram (Alex Example, one of 2 accounts with this name)");
    expect(page).not.toMatch(/telegram2|, telegram\b/);
  });

  /** Two chosen accounts that Beeper describes in the same way. Each has one direct chat "Sam", with another person. */
  const twinAccounts = async (user: Record<string, unknown> = { fullName: "Alex Example" }) => {
    const w = await web({ select: null });
    w.beeper.accounts[0]!.user = { id: "@me", ...user };
    w.beeper.accounts.push({ accountID: "telegram2", network: "Telegram", status: "connected", user: { id: "@me2", ...user } });
    const sam = (id: string, phoneNumber: string) => ({ ...people("Sam"), items: [people().items[0]!, { id, fullName: "Sam", phoneNumber, isSelf: false }] });
    w.beeper.chat("!sam:local").participants = sam("@sam", "+15550101");
    w.beeper.chats.push(fakeChat("!sam8:local", "telegram2", "Sam", { participants: sam("@sam8", "+15550108") }));
    await w.app.beeper!.admin.select(["telegram", "telegram2"]);
    return { ...w, twins: [[SAM, "+15550101", "+15550108"], [beeperChatUri("telegram2", "!sam8:local"), "+15550108", "+15550101"]] as const };
  };

  it("show the details of the chat when two accounts look the same", async () => {
    inUtc();
    const w = await twinAccounts();
    for (const [chat, own, other] of w.twins) {
      for (const ask of [() => w.flow.sendMessage(w.ctx(), { chat, text: TEXT, ...P }), () => askedDraft(w, { chat, text: TEXT, ...P }), () => w.flow.read(w.ctx(), { chat, ...P })]) {
        const answer = await ask();
        expect(JSON.stringify(answer)).not.toContain("+1555");
        const page = await w.get(`/approvals/${answer.pending!.request_id}`);
        for (const part of ["Telegram (Alex Example, one of 2 accounts with this name)", `<bdi>Sam (${own})</bdi>`, "<dt>Chat type</dt><dd>Direct chat</dd>", "<dt>Last activity</dt>"]) expect(page).toContain(part);
        expect(page).not.toContain(other);
      }
      w.rule(chat, "deny");
    }
    expect((await labelsOf(w)).scopes.sort()).toEqual(["+15550101", "+15550108"].map((phone) =>
      `Any kind of request · the Beeper chat “Sam”, a direct chat with Sam (${phone}), in Telegram (Alex Example, one of 2 accounts with this name), last active Thu, 15 Oct 2026, 9:00 AM`));
  });

  it("show the whole name and phone number of each person when two people have the same long name", async () => {
    const w = await twinAccounts();
    const name = "Sam Example ".repeat(20).trim();
    for (const id of ["!sam:local", "!sam8:local"]) w.beeper.chat(id).participants.items[1]!.fullName = name;
    for (const [chat, own, other] of w.twins) {
      const id = (await w.flow.sendMessage(w.ctx(), { chat, text: TEXT, ...P })).pending!.request_id;
      const page = await w.get(`/approvals/${id}`);
      expect(page).toContain(`<bdi>${name} (${own})</bdi>`);
      expect(page).not.toContain(other);
    }
  });

  it("never show the ID of a person without a name, and keep the answer for the agent", async () => {
    const w = await twinAccounts({});
    const RAW_USER = /@(me|ba_)/;
    const nobody = { ...people("Sam"), items: [people().items[0]!, { id: "@ba_1:local-telegram.localhost", isSelf: false }] };
    w.beeper.chat("!sam:local").participants = nobody;
    w.beeper.chat("!sam8:local").participants = nobody;
    const id = (await w.flow.sendMessage(w.ctx(), { chat: SAM, text: TEXT, ...P })).pending!.request_id;
    const page = await w.get(`/approvals/${id}`);
    expect(page).toContain("<bdi>Unknown person</bdi>");
    expect(page).toContain("Telegram (Unknown person, one of 2 accounts with this name)");
    w.rule(SAM, "deny", "search");
    w.rule(beeperAccountUri("telegram2"), "ask");
    const { scopes } = await labelsOf(w);
    expect(scopes).toHaveLength(2);
    expect(scopes.join()).toContain("a direct chat with Unknown person");
    for (const view of [page, await w.get("/approvals"), await w.get("/"), scopes.join(), await w.get("/rules"), await w.get("/connections"), await w.get("/connections?beeper=accounts")]) expect(view).not.toMatch(RAW_USER);
    const { response } = await w.approved(w.flow.listChats(w.ctx(), { account: "telegram2", ...P }));
    expect(response.beeper!.chats.map((c) => c.participants)).toEqual([["@ba_1:local-telegram.localhost"]]);
  });

  it("show the phone number of a person without a name, also when it is the ID", async () => {
    const w = await web();
    w.beeper.chat("!sam:local").participants = { ...people("Sam"), items: [people().items[0]!, { id: "+15550101", phoneNumber: "+15550101", isSelf: false }] };
    expect(await w.get(`/approvals/${(await w.flow.sendMessage(w.ctx(), { chat: SAM, text: TEXT, ...P })).pending!.request_id}`)).toContain("<bdi>+15550101</bdi>");
  });

  it.each([["beeper-account"], ["whatsapp-chat"], ["label"], ["vault"]])("clear the exact target when the form without a script comes back with the type %s", async (kind) => {
    const w = await web();
    const r = await w.post("/rules", [["kind", kind], ["target", SAM], ["agent", "claude-code"], ["decision", "deny"], ["operation", "*"], ["note", "My note"]]);
    expect(r.status).toBe(400);
    expect(between(r.body, '<label id="target-field">', "</label>")).toMatch(/<input name="target" value=""/);
    expect(r.body).toContain('value="My note"');
    expect(r.body).not.toContain("!sam");
    expect(r.body).not.toContain("%21sam");
    expect(w.app.rules.list()).toEqual([]);
  });

  it("show the name of the chat in the form from Always allow, and save the exact target", async () => {
    const w = await web();
    const query = new URLSearchParams({ open: "add", agent: "claude-code", resource: SAM, operation: "create" });
    // The link of a request names the request, so the form gets its connection counter.
    query.set("request", (await askedDraft(w, { chat: SAM, text: TEXT, ...P })).pending!.request_id);
    const page = await w.get(`/rules?${query}`);
    const field = between(page, '<label id="target-field">', "</label>");
    expect(field).toContain(`type="hidden" data-chosen name="target" value="${SAM}"`);
    expect(field).toContain("<output>the Beeper chat “Sam”, in Telegram (Alex Example)</output>");
    expect(seen(page)).not.toContain("!sam");
    expect((await w.post("/rules", [["kind", "beeper-chat"], ["target", SAM], ["agent", "claude-code"], ["decision", "allow"], ["operation", "create"], openedIn(page)])).status).toBe(303);
    expect(w.app.rules.list()).toMatchObject([{ resource: SAM, operation: "create", decision: "allow" }]);
    // Without a target, the owner still gives one.
    expect(between(await w.get("/rules?connector=beeper"), '<label id="target-field">', "</label>")).toMatch(/<input name="target" value="" placeholder="beeper:chat:/);
  });

  it("save no Allow rule from a page or a request of an earlier connection, or while Beeper is not connected", async () => {
    const w = await web();
    const allow = (page: string) => w.post("/rules", [["kind", "beeper-chat"], ["target", SAM], ["agent", "claude-code"], ["decision", "allow"], ["operation", "read"], openedIn(page)]);
    const id = (await w.flow.read(w.ctx(), { chat: SAM, ...P })).pending!.request_id;
    const link = /href="(\/rules\?[^"]+)"/.exec(await w.get(`/approvals/${id}`))![1]!.replaceAll("&#38;", "&");
    expect(new URLSearchParams(link.slice("/rules?".length)).get("request")).toBe(id);
    const old = await w.get("/rules");
    await w.app.beeper!.admin.disconnect();
    const off = await allow(await w.get("/rules"));
    expect(off.status).toBe(400);
    expect(off.body).toContain("Beeper is not connected, so Warden did not save this Always allow rule.");
    await w.app.beeper!.admin.connect({ url: w.beeper.url, token: TOKEN });
    await w.app.beeper!.admin.select(["telegram"]);
    // The ended request has no text any more, but it keeps the number of its connection.
    for (const page of [old, await w.get(link)]) {
      const r = await allow(page);
      expect(r.status).toBe(400);
      expect(r.body).toContain("The connection to Beeper changed after this page or request was made");
    }
    expect(w.app.rules.list()).toEqual([]);
    // A Deny rule needs no connection and no current page.
    expect((await w.post("/rules", [["kind", "beeper-chat"], ["target", SAM], ["agent", "claude-code"], ["decision", "deny"], ["operation", "*"], openedIn(old)])).status).toBe(303);
    expect((await allow(await w.get("/rules"))).status).toBe(303);
  });

  it("tell the agent no name", async () => {
    const w = await web();
    w.rule(TEAM, "ask");
    await labelsOf(w);
    expect(JSON.stringify(await w.flow.read(w.ctx(), { chat: TEAM, ...P }))).not.toMatch(/Team lunch|Alex Example/);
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
