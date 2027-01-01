import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import type { InStream } from "../src/cli/prompts.js";
import { initHome } from "../src/setup/init.js";
import { ensureWebToken } from "../src/web/auth.js";
import { startWeb, type WebServer } from "../src/web/server.js";
import { headline, statusText } from "../src/web/activity.js";
import { agentUsage } from "../src/web/pages/agents.js";
import { AUDIT_KINDS, matchesKind, type AuditKind } from "../src/web/pages/audit.js";
import { makeApp } from "./helpers.js";

/** HAR-144: only the owner can see and change the approval settings of an agent, in the web app and with the local command. */
const SECRET = "fictional-secret-0123456789-abcdefgh";
const URL_1 = "https://127.0.0.1/first";
let dir: string;
let app: ReturnType<typeof makeApp>;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "warden-settings-")); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

describe("the web app", () => {
  let web: WebServer;
  let cookie = "";
  let csrf = "";
  const send = (method: string, path: string, form?: Record<string, string>, own = cookie, headers: Record<string, string> = {}) => new Promise<{ status: number; location?: string | undefined; cookies: string[]; cache?: string | undefined; body: string }>((resolve, reject) => {
    const body = form && new URLSearchParams(form).toString();
    const req = request({ host: "127.0.0.1", port: web.port, method, path, headers: { Host: `127.0.0.1:${web.port}`, Cookie: own, ...(body !== undefined ? { "Content-Type": "application/x-www-form-urlencoded" } : {}), ...headers } }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; }).on("end", () => resolve({ status: res.statusCode!, location: res.headers.location, cookies: res.headers["set-cookie"] ?? [], cache: res.headers["cache-control"], body: text }));
    });
    req.on("error", reject).end(body);
  });
  const token = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
  const revision = () => app.webhooks!.settings("bot")!.revision;
  const settings = (more: Record<string, string>) => send("POST", "/agents/settings", { csrf, agent: "bot", revision: revision(), approval_hold: "10", webhook_url: "", webhook_secret: "", ...more });

  beforeEach(async () => {
    app = makeApp();
    app.agents.add("bot");
    app.agents.add("grok-bot", { client: "grok" });
    const tokenPath = join(dir, "web-token");
    const { token: access } = ensureWebToken(tokenPath);
    web = await startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath });
    cookie = "";
    const form = await send("GET", "/login");
    const done = await send("POST", "/login", { csrf: token(form.body), token: access }, form.cookies[0]!.split(";")[0]);
    cookie = done.cookies.find((c) => c.startsWith("warden_session="))!.split(";")[0]!;
    csrf = token((await send("GET", "/agents")).body);
  });
  afterEach(async () => { await web.close(); app.close(); });

  it("shows one dialog for each agent, with the limits of its client", async () => {
    const { body } = await send("GET", "/agents");
    expect(body).toContain('data-open="settings-bot"');
    expect(/<dialog id="settings-bot"[\s\S]*?<\/dialog>/.exec(body)![0]).toMatch(/max="55"/);
    const grok = /<dialog id="settings-grok-bot"[\s\S]*?<\/dialog>/.exec(body)![0];
    expect(grok).toMatch(/max="12"/);
    expect(grok).toContain("Keep this below the tool timeout of the client.");
    expect(grok).not.toMatch(/[\u2013\u2014]/);
    expect(body).not.toContain("Remove webhook");
    const ids = [...body.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("stores the settings, keeps the secret, and shows a made secret one time on a page that is not stored", async () => {
    const made = await settings({ approval_hold: "5", webhook_url: URL_1, webhook_allow_private: "1" });
    expect(made).toMatchObject({ status: 200, location: undefined });
    expect(made.cache).toContain("no-store");
    const secret = /whsec_[A-Za-z0-9_-]{43}/.exec(made.body)![0];
    const page = await send("GET", "/agents");
    expect(page.body).not.toContain(secret);
    expect(page.body).toContain(URL_1);
    expect(page.body).toContain('placeholder="Set"');
    expect(page.body).toContain("Remove webhook");
    expect(app.webhooks!.settings("bot")).toMatchObject({ hold: 5, webhook: { url: URL_1, allowPrivate: true } });
    expect(await settings({ approval_hold: "", webhook_url: URL_1, webhook_secret: SECRET, webhook_allow_private: "1" })).toMatchObject({ status: 303, location: "/agents?ok=settings-saved" });
    expect(app.webhooks!.settings("bot")!.hold).toBeNull();
    expect((await send("GET", "/agents?ok=settings-saved")).body).not.toContain(SECRET);
  });

  it("shows the made secret also when the list cannot be read after the change", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const list = app.agents.list.bind(app.agents);
    let calls = 0;
    vi.spyOn(app.agents, "list").mockImplementation(() => { if (app.webhooks!.settings("bot")!.webhook && ++calls) throw new Error("broken"); return list(); });
    const made = await settings({ webhook_url: URL_1, webhook_allow_private: "1" });
    expect(calls).toBeGreaterThan(0);
    expect(made.body).toMatch(/whsec_[A-Za-z0-9_-]{43}/);
    expect(made.body).toContain("Copy the secret first.");
  });

  it.each([
    ["webhook_url", { webhook_url: URL_1, webhook_secret: SECRET }, "private network address"],
    ["webhook_url", { webhook_url: "http://hooks.example.test/", webhook_secret: SECRET }, "https://"],
    ["webhook_secret", { webhook_url: URL_1, webhook_secret: "fictional-short", webhook_allow_private: "1" }, "32 to 256"],
    ["approval_hold", { approval_hold: "56" }, "0 to 55"],
    ["approval_hold", { approval_hold: "ten" }, "whole number"],
  ] as const)("a wrong %s opens the dialog again and changes nothing", async (field, form, message) => {
    const reply = await settings(form);
    expect(reply.status).toBe(400);
    const dialog = /<dialog id="settings-bot"[\s\S]*?<\/dialog>/.exec(reply.body)![0];
    expect(dialog).toContain("data-retry");
    expect(dialog).toMatch(new RegExp(`name="${field}" aria-invalid="true" aria-describedby="settings-bot-error" autofocus`));
    expect(dialog).toContain(message);
    if ("webhook_url" in form) expect(dialog).toContain(form.webhook_url);
    expect(reply.body).not.toContain(SECRET);
    expect(reply.body).not.toContain("fictional-short");
    expect(app.webhooks!.settings("bot")).toMatchObject({ hold: null, webhook: null });
  });

  it("removes the webhook after a question", async () => {
    await app.webhooks!.save("bot", { webhookUrl: URL_1, webhookSecret: SECRET, allowPrivate: true });
    const ask = await send("POST", "/agents/webhook/remove", { csrf, agent: "bot", revision: revision() });
    expect(ask.body).toContain("Remove the webhook of Bot?");
    expect(app.webhooks!.settings("bot")!.webhook).not.toBeNull();
    const fields = Object.fromEntries([...ask.body.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
    expect(await send("POST", "/agents/webhook/remove", { ...fields, csrf })).toMatchObject({ status: 303, location: "/agents?ok=webhook-removed" });
    expect(app.webhooks!.settings("bot")!.webhook).toBeNull();
    expect((await send("POST", "/agents/webhook/remove", { ...fields, csrf })).status).toBe(404);
  });

  it("refuses a request without the session, without the CSRF token, and with the token of an agent", async () => {
    const form = { csrf, agent: "bot", revision: revision(), approval_hold: "0", webhook_url: "" };
    const agentToken = app.agents.rotate("bot");
    for (const path of ["/agents/settings", "/agents/webhook/remove"]) {
      expect((await send("POST", path, form, "")).status).not.toBe(200);
      expect((await send("POST", path, { ...form, csrf: "wrong" })).status).toBe(403);
      expect((await send("POST", path, form, "", { Authorization: `Bearer ${agentToken}` })).status).not.toBe(200);
    }
    expect(app.webhooks!.settings("bot")!.hold).toBeNull();
    expect((await settings({ agent: "nobody" })).status).toBe(404);
  });

  it("a form that is older than the webhook or the agent changes nothing, and the page shows the settings of now", async () => {
    await app.webhooks!.save("bot", { webhookUrl: URL_1, webhookSecret: SECRET, allowPrivate: true });
    const page = (await send("GET", "/agents")).body;
    const dialog = /<dialog id="settings-bot"[\s\S]*?<\/dialog>/.exec(page)![0];
    const old = /name="revision" value="([^"]+)"/.exec(dialog)![1]!;
    expect(old).toBe(revision());
    // A form that failed keeps the revision that the owner saw.
    const failed = await settings({ approval_hold: "56", revision: old });
    expect(/<dialog id="settings-bot"[\s\S]*?<\/dialog>/.exec(failed.body)![0]).toContain(`name="revision" value="${old}"`);
    app.webhooks!.remove("bot", old);
    const stale = { revision: old, approval_hold: "3", webhook_url: URL_1, webhook_secret: SECRET, webhook_allow_private: "1" };
    const reply = await settings(stale);
    expect(reply.status).toBe(409);
    expect(reply.body).toContain("The settings changed at the same time.");
    expect(reply.body).not.toContain("data-retry");
    expect(app.webhooks!.settings("bot")).toMatchObject({ hold: null, webhook: null });
    app.agents.remove("bot");
    app.agents.add("bot");
    expect((await settings({ ...stale, webhook_url: "" })).status).toBe(409);
    expect((await settings({ revision: "" })).status).toBe(409);
    await app.webhooks!.save("bot", { webhookUrl: URL_1, webhookSecret: SECRET, allowPrivate: true });
    expect((await send("POST", "/agents/webhook/remove", { csrf, agent: "bot", revision: old, confirmed: "1" })).status).toBe(409);
    expect(app.webhooks!.settings("bot")).toMatchObject({ hold: null, webhook: { url: URL_1 } });
  });

  it.each([["before the settings are read", 1, "Second agent"], ["after the settings are read", 2, "First agent"]] as const)("an agent that is replaced %s: the page shows the name and the revision of one agent", async (_name, call, shown) => {
    app.agents.remove("bot");
    app.agents.add("bot", { label: "First agent" });
    const first = revision();
    const list = app.agents.list.bind(app.agents);
    let calls = 0;
    vi.spyOn(app.agents, "list").mockImplementation(() => {
      const replace = () => { app.agents.remove("bot"); app.agents.add("bot", { label: "Second agent" }); };
      calls++;
      if (call === 2 && calls === 2) replace();
      const rows = list();
      if (call === 1 && calls === 1) replace();
      // The first list has the first agent, and the list of the names has the second one, or the other way round.
      return rows;
    });
    const { body } = await send("GET", "/agents");
    vi.mocked(app.agents.list).mockRestore();
    expect(calls).toBeGreaterThanOrEqual(2);
    const second = revision();
    const dialog = /<dialog id="settings-bot"[\s\S]*?<\/dialog>/.exec(body)![0];
    expect(dialog).toContain(`Settings for ${shown}`);
    expect(dialog).toContain(`name="revision" value="${shown === "First agent" ? first : second}"`);
    expect(body).not.toContain(shown === "First agent" ? "Second agent" : "First agent");
  });

  it("two pages that change only the wait: the second one gets 409, and the first value stays", async () => {
    const old = revision();
    expect((await settings({ revision: old, approval_hold: "5" })).status).toBe(303);
    const reply = await settings({ revision: old, approval_hold: "7" });
    expect(reply.status).toBe(409);
    expect(reply.body).toContain("The settings changed at the same time.");
    expect(app.webhooks!.settings("bot")!.hold).toBe(5);
    expect((await settings({ approval_hold: "7" })).status).toBe(303);
    expect(app.webhooks!.settings("bot")!.hold).toBe(7);
  });

  it("the page with a made secret has its explanation behind the info button, and says in view that it shows only once", async () => {
    const made = await settings({ webhook_url: URL_1, webhook_allow_private: "1" });
    const card = /<section class="card" id="new-webhook-secret">[\s\S]*?<\/section>/.exec(made.body)![0];
    expect(card).toContain("Shown only once");
    expect(card).toMatch(/id="new-webhook-secret-info" hidden><p>Copy the secret now/);
    expect(card.match(/<p>/g)).toHaveLength(1);
  });

  it("Activity shows the attempts of a webhook in Everything only", async () => {
    const entry = { ts: new Date().toISOString(), agent: "bot", tool: "webhook_delivery" as const, question: null, purpose: null, task_id: null, jev: null, items: [], approval_path: "none" as const, weak: false, request_id: "req_a" };
    app.audit.append({ ...entry, status: "ok", webhook: { event_id: "evt_a", attempt: 2, outcome: "delivered" } });
    app.audit.append({ ...entry, status: "failed", webhook: { event_id: "evt_a", attempt: 1, outcome: "timeout" } });
    for (const { entry } of app.audit.tail(2)) for (const kind of Object.keys(AUDIT_KINDS) as AuditKind[]) expect(matchesKind(entry, kind)).toBe(kind === "all");
    for (const [kind, count] of [["all", 2], ["requests", 0]] as const) {
      const { body } = await send("GET", `/audit?view=flat&kind=${kind}`);
      expect(body.match(/<li class="entry">/g) ?? []).toHaveLength(count);
    }
  });

  it("a session that ends during the lookup of the host changes nothing", async () => {
    const save = app.webhooks!.save.bind(app.webhooks!);
    vi.spyOn(app.webhooks!, "save").mockImplementation(async (id, input, authorized) => { await send("POST", "/logout", { csrf }); return save(id, input, authorized); });
    const reply = await settings({ approval_hold: "0", webhook_url: URL_1, webhook_secret: SECRET, webhook_allow_private: "1" });
    expect(reply.status).toBe(303);
    expect(reply.location).toMatch(/login/);
    expect(app.webhooks!.settings("bot")).toMatchObject({ hold: null, webhook: null });
  });

  it("names a delivery on Activity in plain words, and counts it as no use of the agent", async () => {
    const entry = { ts: new Date().toISOString(), agent: "bot", tool: "webhook_delivery" as const, question: null, purpose: null, task_id: null, jev: null, items: [], approval_path: "none" as const, weak: false,
      status: "failed", request_id: "req_a", webhook: { event_id: "evt_a", attempt: 1, outcome: "timeout" as const } };
    const seq = app.audit.append(entry) as unknown;
    expect(seq).toBeDefined();
    expect(headline(entry)).toBe("Warden could not tell Bot that a request has an answer");
    expect(headline({ ...entry, status: "ok" })).toBe("Warden told Bot that a request has an answer");
    expect(statusText("failed")).toBe("Failed");
    expect(agentUsage([{ seq: 1, entry }], Date.now()).size).toBe(0);
    for (const path of ["/audit", "/", "/agents", `/audit/${app.audit.tail(1)[0]!.seq}`]) expect((await send("GET", path)).status).toBe(200);
  });
});

describe("warden agent settings", () => {
  const lines: string[] = [];
  const run = async (args: string, stdin?: string) => {
    lines.length = 0;
    const write = (line: string) => { lines.push(line); };
    const code = await runCli(["agent", ...args.split(" ")], { out: write, err: write, in: Readable.from(stdin === undefined ? [] : [stdin]) as unknown as InStream });
    return { code, text: lines.join("\n") };
  };
  beforeEach(async () => {
    vi.stubEnv("WARDEN_HOME", join(dir, "warden"));
    initHome({ name: "Alex", aliases: [], noTailscale: true }, { out: () => undefined, err: () => undefined });
    await run("add bot");
  });

  it("shows, changes and removes the settings, and never shows a typed secret", async () => {
    const list = (await run("list")).text;
    expect((await run("settings bot")).text).toBe("Wait for approval: 10 seconds (default)\nWebhook URL: Not set");
    const saved = await run(`settings bot --approval-hold 0 --webhook-url ${URL_1} --webhook-secret-stdin --webhook-allow-private yes`, `${SECRET}\n`);
    expect(saved).toMatchObject({ code: 0 });
    expect(saved.text).toContain(`Wait for approval: 0 seconds\nWebhook URL: ${URL_1}\nWebhook secret: Set\nPrivate network addresses: Allowed`);
    expect(saved.text).not.toContain(SECRET);
    expect((await run("settings bot --new-webhook-secret")).text).toMatch(/Webhook secret \(shown once, store it now\):\nwhsec_[A-Za-z0-9_-]{43}\n/);
    expect((await run("settings bot")).text).not.toMatch(/whsec_/);
    expect((await run("settings bot --approval-hold default")).text).toContain("10 seconds (default)");
    expect((await run("list")).text).toBe(list);
    expect((await run("settings bot --remove-webhook")).code).toBe(0);
    expect((await run("settings bot")).text).toContain("Webhook URL: Not set");
  });

  it.each([
    ["settings", "needs one <id>"], ["settings nobody", 'No agent "nobody"'], ["settings bot --approval-hold 56", "0 to 55"], ["settings bot --approval-hold x", "whole number"],
    ["settings bot --webhook-allow-private maybe", "yes or no"], ["settings bot --remove-webhook --approval-hold 1", "without other options"], ["settings bot --remove-webhook", "has no webhook"],
    ["settings bot --webhook-secret-stdin --new-webhook-secret", "not both"], ["settings bot --webhook-secret-stdin", "empty"], [`settings bot --webhook-url ${URL_1}`, "private network address"], ["settings bot --webhook-secret x", "webhook-secret"],
  ])("refuses: %s", async (args, message) => {
    const { code, text } = await run(args);
    expect(code).toBe(1);
    expect(text).toContain(message);
    expect((await run("settings bot")).text).toBe("Wait for approval: 10 seconds (default)\nWebhook URL: Not set");
  });
});
