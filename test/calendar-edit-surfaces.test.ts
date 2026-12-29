import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { calendarPromptText } from "../src/approvals/elicitation.js";
import { EDIT_CARD, type OwnerSummary } from "../src/application/connector.js";
import { GMAIL_CARD } from "../src/gmail/text.js";
import { approvalPage, approvalsPage } from "../src/web/pages/approvals.js";
import type { CalendarEditResponse } from "../src/calendar/edit-flow.js";
import type { AuditEntry } from "../src/audit.js";
import { createWebFetchHandler } from "../src/handlers/web.js";
import { buildMcpServer } from "../src/mcp/server.js";
import type { AnyTenantContext } from "../src/tenant-context.js";
import { LOCAL_TENANT } from "../src/ports/auth.js";
import { HOSTED } from "../src/ports/profile.js";
import { calendarEditPort } from "../src/hosted-entry.js";
import { createTenantContext } from "../src/tenant-context.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import { renderApprovalDetail } from "../src/cli/detail-views.js";
import { createUi } from "../src/cli/ui.js";
import { headline } from "../src/web/activity.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import { RuleChanges, SELF_HOSTED_WRITES } from "../src/web/rule-changes.js";
import { ruleSentence, verbTable } from "../src/web/words.js";
import { connectGoogle, FakeApprover, makeApp, noGoogleFetch, testConfig } from "./helpers.js";
import { CALLS, FAMILY, ME, P, READ, setup, TOOLS, uri } from "./helpers/fake-calendar-edit.js";
import { hostedApp, hostedPorts } from "./helpers/hosted-app.js";

async function connect(app: AnyTenantContext, id = "claude-code") {
  const server = buildMcpServer(app, testConfig(), app.agents.get(id)!);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  await Promise.all([server.connect(b), client.connect(a)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}
type Result = { isError?: boolean; structuredContent?: Record<string, unknown>; content: Array<{ text: string }> };

describe("the MCP tools", () => {
  it("show with the Calendar write scope only", async () => {
    for (const scope of [undefined, READ]) {
      const s = setup(scope ? { scope } : {});
      const { client, close } = await connect(s.app);
      const names = (await client.listTools()).tools.map((t) => t.name);
      for (const tool of [...TOOLS, "gcal_create_event"]) expect(names.includes(tool), tool).toBe(!scope);
      for (const tool of TOOLS) expect((client.getInstructions() ?? "").includes(tool)).toBe(!scope);
      await close();
    }
  });
  it("make a request, and check_request gives the result in the declared shape", async () => {
    const s = setup({ chat: true });
    const { client, close } = await connect(s.app);
    const args = { gcal_update_event: { title: "New title" }, gcal_delete_event: {}, gcal_respond_event: { response: "declined" } } as const;
    for (const tool of TOOLS) {
      const r = await client.callTool({ name: tool, arguments: { event: uri(CALLS[tool].event), ...args[tool], ...P } }) as Result;
      expect(r.structuredContent, tool).toMatchObject({ status: "ok", changed: false, pending: { items: ["Google Calendar change"] } });
      const request_id = (r.structuredContent!.pending as { request_id: string }).request_id;
      const said = await client.callTool({ name: "approve_request", arguments: { request_id, decision: "allow_once" } }) as Result;
      expect(JSON.stringify(said)).toContain("approve_request cannot approve it");
      expect(s.state(request_id)).toBe("pending");
      s.app.owner.decide(request_id, "allow_once");
      const done = await client.callTool({ name: "check_request", arguments: { request_id } }) as Result;
      expect(done.structuredContent).toMatchObject({ status: "ok", changed: true, event_uri: uri(CALLS[tool].event) });
      s.google.put(ME, { ...s.google.get(CALLS[tool].event)!, status: "confirmed" });
    }
    expect(s.google.writes).toHaveLength(3);
    await close();
  });
  it("a read-only account gets a tool error, and no event is read", async () => {
    const s = setup({ accounts: ["work", "home"] });
    s.app.googleTokens.save("home", { ...s.app.googleTokens.load("home")!, scope: `https://www.googleapis.com/auth/gmail.readonly ${READ}` });
    const { client, close } = await connect(s.app);
    const r = await client.callTool({ name: "gcal_delete_event", arguments: { event: uri("solo"), account: "home", ...P } }) as Result;
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("cannot change an event");
    expect(s.google.calls).toHaveLength(0);
    await close();
  });
});

describe("a hosted context without the port cannot change an event", () => {
  it("has no flow, no connector and no tool, and it has them only when the root gives the port", async () => {
    const { app } = hostedApp();
    expect(app.calendarEdit).toBeNull();
    const opted = createTenantContext({ ...hostedPorts(), calendarEdit: calendarEditPort(noGoogleFetch) }, { googleFetch: noGoogleFetch, watch: false });
    expect(opted.calendarEdit).not.toBeNull();
    expect(opted.lifecycle.connectors().map((c) => c.id)).toContain("gcal_edit");
    expect(app.lifecycle.connectors().map((c) => c.id)).not.toContain("gcal_edit");
    app.toolSet.available = () => true;
    app.agents.add("hosted-bot");
    const { client, close } = await connect(app, "hosted-bot");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("gcal_create_event");
    for (const tool of TOOLS) expect(tools.map((t) => t.name)).not.toContain(tool);
    expect(JSON.stringify(tools.find((t) => t.name === "check_request")!.outputSchema)).not.toContain("event_uri");
    expect(client.getInstructions()).not.toContain("gcal_update_event");
    await close();
  });
});

describe("the hosted entry", () => {
  it("reaches the modules that change an event, only through the port that the root gives", async () => {
    const script = "../scripts/check-hosted-imports.mjs";
    const { hostedSourceFiles } = await import(script) as { hostedSourceFiles: (entries?: string[], o?: { root: string }) => string[] };
    const root = fileURLToPath(new URL("..", import.meta.url));
    const edits = (files: string[]) => files.filter((file) => /^src\/(calendar\/edit-|(mcp|runtime)\/calendar-edit)/.test(file));
    const hosted = hostedSourceFiles(undefined, { root });
    // The walk reaches the modules that use the port.
    expect(hosted).toEqual(expect.arrayContaining(["src/hosted-entry.ts", "src/tenant-context.ts", "src/mcp/server.ts", "src/web/pages/approvals.ts"]));
    // Both roots reach each of them. A hosted context without the port has none of the tools (the test above).
    for (const files of [hosted, hostedSourceFiles(["src/app.ts"], { root })]) expect(edits(files)).toEqual(["api", "card", "event", "flow", "policy"].map((name) => `src/calendar/edit-${name}.ts`).concat("src/mcp/calendar-edit.ts", "src/runtime/calendar-edit.ts"));
  }, 60_000);
});

const HOST = "owner.warden.example";
const settings = { load: async () => { throw new Error("no settings"); }, update: async () => { throw new Error("no settings"); } } as never;
async function web(app: ReturnType<typeof makeApp>, hosted = false) {
  const { admin, close } = localAdmin(app, { settings, webTokenPath: "/nonexistent/web-token" });
  const handler = createWebFetchHandler(app, { tenant: LOCAL_TENANT, admin, assets: new DiskAssetManifest(), originPolicy: new WebOriginPolicy(new Set([HOST])), hosted: { enabled: hosted },
    ownerAuth: { authenticate: async () => ({ tenant: LOCAL_TENANT, user: "sam", csrf: "c".repeat(43) }) } });
  const get = async (path: string) => {
    const answer = await handler(new Request(`https://${HOST}${path}`, { headers: { host: HOST } }));
    expect(answer.status, path).toBe(200);
    return (await answer.text()).replaceAll("&quot;", '"').replaceAll("&#34;", '"');
  };
  return { admin, close, get };
}

describe("rules in the web app", () => {
  it("self-hosted has rules for changes and deletions, and hosted has none", async () => {
    for (const hosted of [false, true]) {
      const app = connectGoogle(makeApp({}, undefined, { googleFetch: noGoogleFetch, ...(hosted ? { ports: { profile: HOSTED } } : {}) }));
      app.agents.add("codex");
      const { admin, close, get } = await web(app, hosted);
      try {
        const input = (decision: string, operation: string) => ({ agent: "codex", decision, operation, note: "" }) as never;
        const cal = `gcal:calendar:${FAMILY}`;
        const kept = await admin.rules.create(cal, input("deny", "*"));
        if (hosted) {
          for (const op of ["update", "delete"]) await expect(admin.rules.create(cal, input("deny", op))).rejects.toThrow(/rules can limit changes of this kind/);
          await expect(admin.rules.update(kept.id, input("allow", "update"))).rejects.toThrow(/rules can limit changes of this kind/);
        } else {
          await admin.rules.create(cal, input("allow", "update"));
          await admin.rules.create("gcal:*", input("deny", "delete"));
          await expect(admin.rules.create("gcal:*", input("allow", "update"))).rejects.toThrow("choose one calendar");
          await expect(admin.rules.create(cal, input("allow", "delete"))).rejects.toThrow("Warden always asks before an agent deletes an event");
        }
        const all = [await get("/rules"), await get(`/rules/${kept.id}/edit`)].join("\n");
        for (const word of ["change events in", "delete events from", "Changing (Notion, calendar events, Drive files or Gmail drafts)"]) expect(all.includes(word), word).toBe(!hosted);
        const rows = all.split("</tr>").filter(row => row.includes('class="rule-row"'));
        const allow = rows.find(row => row.includes("Changing events without guests ·"));
        expect(Boolean(allow)).toBe(!hosted);
        if (allow) expect(allow).toContain("Events with guests always ask");
        expect(all.includes("deletes an event or answers an invitation")).toBe(!hosted);
        expect(all).not.toContain("Changing calendar events ·");
      } finally { close(); app.close(); }
    }
  });
  it("leaves the scope of Ask and Deny unchanged", async () => {
    const s = setup();
    s.rule(`gcal:calendar:${FAMILY}`, "ask", "update");
    s.rule("gcal:*", "deny", "update");
    const { get, close } = await web(s.app);
    try {
      const page = await get("/rules");
      expect(page.match(/Changing calendar events ·/g)).toHaveLength(2);
      expect(page).not.toContain("Events with guests always ask");
    } finally { close(); }
  });
  it("the default rule changes refuse the new operations", () => {
    const app = makeApp({});
    const input = { agent: "*", decision: "deny", operation: "update", note: "" };
    expect(() => new RuleChanges(app.db, app.rules, app.audit).create("gcal:*", input)).toThrow(/rules can limit/);
    expect(new RuleChanges(app.db, app.rules, app.audit, undefined, undefined, SELF_HOSTED_WRITES).create("gcal:*", input).operation).toBe("update");
  });
  it("reads naturally", () => {
    const rule = (decision: "allow" | "ask" | "deny", operation: string) => ruleSentence({ agent: "claude-code", resource: `gcal:calendar:${FAMILY}`, operation, decision }, new Map([[`gcal:calendar:${FAMILY}`, { name: "Family", kind: "calendar" as const }]]));
    expect(rule("allow", "update")).toBe("Always allow Claude Code to change events without guests in your calendar “Family”");
    expect(rule("ask", "update")).toBe("Always ask before Claude Code changes events in your calendar “Family”");
    expect(rule("deny", "update")).toBe("Never let Claude Code change events in your calendar “Family”");
    expect(verbTable()["allow|update|0|gcal"]).toBe("to change events without guests in");
    expect(rule("ask", "delete")).toBe("Always ask before Claude Code deletes events from your calendar “Family”");
    expect(verbTable()["deny|update|0|gcal"]).toBe("change events in");
    expect(verbTable(true)["deny|update|0|gcal"]).toBeUndefined();
    expect(verbTable(true)["deny|create|0|gcal"]).toBe("add events to");
  });
});

describe("the approval in the web app", () => {
  it.each(TOOLS)("%s: the queue and the details show the whole change", async (tool) => {
    const s = setup();
    s.google.change(CALLS[tool].event, { summary: "<b>Bold</b>" });
    const id = s.idOf(await CALLS[tool].run(s));
    const { get, close } = await web(s.app);
    try {
      const action = { gcal_update_event: "Update", gcal_delete_event: "Delete", gcal_respond_event: "Accept" }[tool];
      const queue = await get("/approvals?sort=oldest");
      for (const page of [queue, await get(`/approvals/${id}?sort=oldest`)]) {
        expect(page).toContain("event-review");
        expect(page).toContain(action);
        expect(page).toContain("“&#60;b&#62;Bold&#60;/b&#62;”");
        expect(page).not.toContain("<b>Bold</b>");
        expect(page.replace(/<[^>]+>/g, "")).not.toMatch(/req_|Arguments|content_sha256|warden:\/\/request/);
        for (const word of ["Google Calendar", "Organizer", "Repeats", "sam@partner.example", "Google decides who gets an email.", P.purpose]) expect(page).toContain(word);
        const form = page.split(`<form method="post" action="/approvals/${id}"`)[1]!.split("</form>")[0]!;
        expect(form).toContain(`name="csrf" value="${"c".repeat(43)}"`);
        expect(form).toContain('name="sort" value="oldest"');
        expect(form).toContain('class="gold" data-choice="once" name="decision" value="allow_once"');
        expect(form).toContain('data-choice="deny" name="decision" value="deny"');
        expect(form).not.toContain("open=add");
        if (tool === "gcal_respond_event") expect(page).toMatch(/Your reply.*Before.*no answer yet.*After.*Yes \(accepted\)/);
        if (tool === "gcal_delete_event") expect(page).toContain("the event is canceled");
      }
      expect(queue).toContain('class="panel feature event-review"');
      expect(queue).toContain("data-deny-only");
    } finally { close(); }
  });

  it("shows all five changes, both guest lists and the time zone before the answer", async () => {
    const s = setup();
    const id = s.idOf(await s.edit.updateEvent(s.ctx(), {
      event: uri("team"), title: "Budget", location: "", description: "<script>  &\nAgenda",
      start: "2026-10-17T14:00:00+01:00", end: "2026-10-17T15:00:00+01:00",
      remove_attendees: ["sam@partner.example"], add_attendees: ["kim@partner.example"], ...P,
    }));
    const r = s.app.owner.show(id)!;
    for (const html of [approvalPage(r, "token", 0), approvalsPage([r], 0, [], "token", 10)]) {
      const card = html.html.split('class="event-actions"')[0]!;
      expect(card.match(/class="event-pair"/g)).toHaveLength(5);
      for (const text of ["Planning", "Budget", "Room 1, Sample Street", "(no location)", "Bring the card", "&#60;script&#62;  &#38;\\nAgenda",
        "Fri 16 Oct 2026 · 10:00 AM to 11:30 AM", "Sat 17 Oct 2026 · 2:00 PM to 3:00 PM", "Lisbon time (UTC+01:00)",
        "sam@partner.example", "Sam Example", "Removed", "kim@partner.example", "Added", "https://meet.example/abc", "Notify guests"]) expect(card).toContain(text);
      expect(card).not.toMatch(/<script>|<details|<summary/);
    }
  });

  it("retains both offsets when the same hour occurs twice", async () => {
    const s = setup();
    s.google.change("team", { start: { dateTime: "2026-10-25T01:15:00+01:00", timeZone: "Europe/Lisbon" },
      end: { dateTime: "2026-10-25T01:15:00+00:00", timeZone: "Europe/Lisbon" } });
    const id = s.idOf(await CALLS.gcal_delete_event.run(s));
    expect(approvalPage(s.app.owner.show(id)!, "token", 0).html).toContain("1:15 AM UTC+01:00 to 1:15 AM UTC+00:00 (Europe/Lisbon time)");
  });

  it("keeps other Calendar rows review-only, with their own links and deny forms", async () => {
    const s = setup();
    const requests = [];
    for (const tool of TOOLS) requests.push(s.app.owner.show(s.idOf(await CALLS[tool].run(s)))!);
    const queue = approvalsPage(requests, 0, [], "token", 10, "oldest").html;
    expect(queue.match(/data-deny-only/g)).toHaveLength(3);
    const rows = queue.split("<tbody>")[1]!.split("</tbody>")[0]!;
    expect(rows).toContain("Delete “Planning”");
    expect(rows).toContain("Accept “Board dinner”");
    expect(rows).not.toContain('data-choice="once"');
    for (const r of requests.slice(1)) {
      expect(rows).toContain(`class="subject exact" href="/approvals/${r.id}?sort=oldest"`);
      expect(rows).toContain(`action="/approvals/${r.id}"`);
    }
    expect(rows.match(/data-choice="deny"/g)).toHaveLength(2);
  });

  it("keeps withdrawal, the cleared state, expiry and the deny-only fallback", async () => {
    const s = setup();
    const id = s.idOf(await CALLS.gcal_delete_event.run(s));
    const r = s.app.owner.show(id)!;
    const card = r[EDIT_CARD]!;
    const fallback = approvalPage({ ...r, [EDIT_CARD]: { headline: card.headline, rows: card.rows } }, "token", 0).html;
    expect(fallback).toContain("<dt>Notifications</dt>");
    expect(fallback).toContain("sam@partner.example");
    expect(fallback).not.toMatch(/<dt>Request|<dt>Arguments|content_sha256/);
    const unreadable = approvalPage({ ...r, [EDIT_CARD]: undefined, operation: null, unreadable: true, question: "Calendar change" }, "token", 0).html;
    expect(unreadable).toContain("You can only deny it");
    expect(unreadable).toContain('data-choice="deny"');
    expect(unreadable).not.toMatch(/data-choice="once"|event-review|<dt>Request|warden:\/\/request/);
    s.app.owner.decide(id, "allow_once");
    const approved = approvalPage(s.app.owner.show(id)!, "token", 0, null, "oldest").html;
    expect(approved).toContain(`action="/approvals/${id}/withdraw"`);
    for (const name of ["csrf", "version", "sort"]) expect(approved).toContain(`name="${name}"`);
    expect(approved).not.toContain("data-choice");
    s.app.owner.withdraw(id);
    const other = s.idOf(await CALLS.gcal_update_event.run(s));
    s.clock.now = new Date(s.clock.now.getTime() + 2 * 86400000);
    for (const [key, state] of [[id, "Denied"], [other, "Expired"]] as const) {
      const done = approvalPage(s.app.owner.show(key)!, "token", 0).html;
      expect(done).toContain(state);
      expect(done).toContain("Warden removed the event details");
      expect(done).not.toMatch(/Planning|event-review|data-choice|req_|Arguments|warden:\/\/request/);
    }
  });

  it.each(["gmail", "drive"])("keeps the normal %s details and actions", (service) => {
    const r: OwnerSummary = {
      id: "req_other", agent: "codex", approval_mode: "owner", question: "Change a file", purpose: "Test", task_id: null,
      created_at: "2026-10-15T12:00:00Z", expires_at: "2026-10-16T12:00:00Z", operation: { op: "update", args: { key: "value" } },
      items: [{ resource: `warden://request/${service}`, state: "pending", description: "Change", reason: "Approval", count: null }],
    };
    if (service === "gmail") r[GMAIL_CARD] = { headline: "Change a draft", rows: [], blocks: [{ label: "Body", value: "Hello" }] };
    else r[EDIT_CARD] = { headline: "Change a file", title: "File", rows: [["File name", "Budget"]] };
    const detail = approvalPage(r, "token", 0).html;
    expect(detail).toContain("<dt>Request</dt><dd>req_other</dd>");
    expect(detail).toContain("<dt>Arguments</dt>");
    if (service === "gmail") expect(detail).toContain('<div class="email-text">Hello</div>');
    else {
      expect(detail).toContain("<h2>File</h2>");
      expect(detail).toContain("<dt>File name</dt><dd>Budget</dd>");
    }
    for (const page of [detail, approvalsPage([r], 0, [], "token", 10).html]) {
      expect(page).not.toContain("event-review");
      expect(page).toContain('class="quiet" data-choice="once"');
    }
    const cleared = { ...r, [EDIT_CARD]: undefined, [GMAIL_CARD]: undefined };
    const done = approvalPage({ ...cleared, items: [{ ...r.items[0]!, state: "denied" }] }, "token", 0).html;
    expect(done).toContain("<dt>Request</dt><dd>req_other</dd>");
    expect(done).toContain(`warden://request/${service} · Denied`);
    expect(done).not.toContain("data-choice");
    const unreadable = approvalPage({ ...cleared, unreadable: true, operation: null }, "token", 0).html;
    expect(unreadable).toContain("<dt>Request</dt><dd>req_other</dd>");
    expect(unreadable).toContain("You can only deny it");
    expect(unreadable).toContain('data-choice="deny"');
    expect(unreadable).not.toContain('data-choice="once"');
  });
});

describe("the approval in the CLI", () => {
  it.each(TOOLS)("%s: shows each row of the change, and the JSON holds the same text", async (tool) => {
    const s = setup();
    const id = s.idOf(await CALLS[tool].run(s));
    const request = s.app.owner.show(id)!;
    // The CLI wraps a long row, so the comparison ignores white space.
    const flat = (text: string) => text.replace(/[\s│|]+/g, "");
    const shown = flat(renderApprovalDetail(createUi({ stream: { isTTY: true, write() {} }, columns: 96, env: { NO_COLOR: "1" } }), request).join("\n"));
    for (const line of request.question!.split("\n")) expect(shown).toContain(flat(line));
    expect(JSON.parse(JSON.stringify(request)).question).toContain("Notifications: ");
  });
});

describe("the same words in the web app, the CLI and the form", () => {
  /** The three surfaces of one request, without the white space of the CLI layout. */
  async function surfaces(s: ReturnType<typeof setup>, run: (approver: FakeApprover) => Promise<CalendarEditResponse>) {
    const approver = new FakeApprover("elicitation");
    const id = s.idOf(await run(approver));
    const { get, close } = await web(s.app);
    try {
      const flat = (text: string) => text.replace(/[\s│|]+/g, "");
      return { flat, texts: {
        page: flat((await get(`/approvals/${id}`)).replaceAll("&#39;", "'")), queue: flat((await get("/approvals")).replaceAll("&#39;", "'")),
        cli: flat(renderApprovalDetail(createUi({ stream: { isTTY: true, write() {} }, columns: 96, env: { NO_COLOR: "1" } }), s.app.owner.show(id)!).join("\n")),
        form: flat(calendarPromptText(approver.prompts[0]!)) } };
    } finally { close(); }
  }
  it("a double quotation mark stays a double quotation mark in each field", async () => {
    const sign = 'Bay 2, 12" clearance';
    for (const field of ["title", "location", "description", "calendar"] as const) {
      const s = setup();
      if (field === "calendar") s.google.calendars[0]!.summary = sign;
      const { flat, texts } = await surfaces(s, (a) => s.edit.updateEvent(s.ctx(a), { event: uri("solo"), title: "Other", ...(field === "calendar" ? {} : { [field]: sign }), ...P }));
      for (const [name, text] of Object.entries(texts)) {
        expect(text, `${field} ${name}`).toContain(flat(`“${sign}”`));
        expect(text, `${field} ${name}`).not.toContain(flat("12' clearance"));
      }
    }
  });
  it("an answer to an invitation names all guests, and the request asks Google to notify them", async () => {
    const s = setup();
    const { flat, texts } = await surfaces(s, (a) => CALLS.gcal_respond_event.run(s, a));
    for (const [name, text] of Object.entries(texts)) {
      expect(text, name).toContain(flat("Warden asks Google to notify all guests of your answer. The organizer, boss@corp.example, and the other guests can see it. Google decides who gets an email."));
      expect(text, name).not.toContain(flat("Google tells the organizer"));
    }
    await s.approve(await CALLS.gcal_respond_event.run(s));
    expect(s.google.writes[0]!.sendUpdates).toBe("all");
  });
});

/** The three views of one request with every space, and with only the layout of the CLI taken away. */
async function exactViews(s: ReturnType<typeof setup>, run: (approver: FakeApprover) => Promise<CalendarEditResponse>, columns = 96) {
  const approver = new FakeApprover("elicitation");
  const r = await run(approver);
  const id = s.idOf(r);
  const { get, close } = await web(s.app);
  try {
    const plain = (page: string) => page.replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
    const card = (await get(`/approvals/${id}`)).split('aria-label="Calendar approval">')[1]!.split("</section>")[0]!;
    const content = (html: string) => plain(html.replace(/<[^>]*>/g, ""));
    const webRows: Record<string, string> = {
      Title: content(card.match(/<h2>.*?<bdi class="exact">(.*?)<\/bdi>/)![1]!),
      Calendar: content(card.match(/<div class="event-account">(.*?)<\/div>/)![1]!),
      Notifications: content(card.match(/<div class="event-notice">.*?<p>(.*?)<\/p>/)![1]!),
    };
    for (const [, label, value] of card.matchAll(/<dt>(.*?)<\/dt><dd class="exact">(.*?)<\/dd>/gs)) {
      webRows[label === "Guests now" ? "Guests" : label!] = content(value!);
    }
    for (const [, label, before, after] of card.matchAll(/<div class="event-pair"><h3>(.*?)<\/h3><div>.*?Before<\/span>(.*?)<\/div><div>.*?After<\/span>(.*?)<\/div>/gs)) {
      webRows[`${label} before`] = content(before!);
      webRows[`${label} after`] = content(after!);
    }
    const cli = renderApprovalDetail(createUi({ stream: { isTTY: true, write() {} }, columns, env: { NO_COLOR: "1" } }), s.app.owner.show(id)!)
      .map((line) => /^ {13}[│|] (.*)$/.exec(line.replace(/^ {2}Question {3}/, " ".repeat(13)))?.[1]).filter((line) => line !== undefined)
      // The view starts the next part of a wrapped row with two spaces.
      .reduce((all, line) => line.startsWith("  ") ? all + line.slice(2) : `${all}\n${line}`, "");
    const rows = (text: string) => Object.fromEntries(text.split("\n").filter((l) => l.includes(": ")).map((l) => [l.slice(0, l.indexOf(": ")), l.slice(l.indexOf(": ") + 2)]));
    return { r, queue: plain(await get("/approvals")), web: webRows,
      cli: rows(cli), form: rows(calendarPromptText(approver.prompts[0]!)) };
  } finally { close(); }
}
const VIEWS = ["web", "cli", "form"] as const;

describe("the approval shows exactly the text that Google gets", () => {
  /** The text that the codes of the approval stand for. */
  const decode = (shown: string) => shown.slice(1, -1).replace(/\\(?:u\{([0-9A-F]+)\}|(.))/g, (_, code: string | undefined, sign: string) => code ? String.fromCodePoint(parseInt(code, 16)) : ({ n: "\n", t: "\t" })[sign] ?? sign);
  const texts: Array<[string, string, string]> = [
    ["consecutive spaces", "A  B    C", "“A  B    C”"], ["a rainbow flag", "Party 🏳️‍🌈 now", "“Party 🏳️‍🌈 now”"], ["other emoji", "👩‍💻 ❤️ 1️⃣ 👍🏽 🇵🇹 🏴󠁧󠁢󠁥󠁮󠁧󠁿", "“👩‍💻 ❤️ 1️⃣ 👍🏽 🇵🇹 🏴󠁧󠁢󠁥󠁮󠁧󠁿”"],
    ["the sign for a line break", "A ↵ B", "“A ↵ B”"], ["a line break", "A\nB", "“A\\nB”"], ["the letters of a line break", "A\\nB", "“A\\\\nB”"], ["a tab", "A\tB", "“A\\tB”"],
    ["a special space", "A\u00a0B", "“A\\u{00A0}B”"], ["the letters of a special space", "A\\u{00A0}B", "“A\\\\u{00A0}B”"], ["spaces around line breaks", "A \n  B", "“A \\n  B”"],
    ["Persian text", "می\u200cخواهم", "“می\u200cخواهم”"], ["an emoji with a joiner that is not in the Unicode list", "👩\u200d🚒\u200d🐕", "“👩\u200d🚒\u200d🐕”"], ["a zero-width space", "A\u200bB", "“A\\u{200B}B”"],
    ["a long text", `${"word  and 🏳️‍🌈 more ".repeat(30)}${"x".repeat(150)}${"🏳️‍🌈".repeat(40)}`, `“${"word  and 🏳️‍🌈 more ".repeat(30)}${"x".repeat(150)}${"🏳️‍🌈".repeat(40)}”`],
  ];
  it.each(texts)("%s, in each view and in the PATCH", async (_, value, shown) => {
    const s = setup();
    const one = !/[\n\t]/.test(value);
    const short = one && value.length <= 300;
    const fields = { description: value, ...(one && value.length <= 500 ? { location: value } : {}), ...(short ? { title: value } : {}) };
    for (const columns of [60, 96]) {
      const views = await exactViews(s, (a) => s.edit.updateEvent(s.ctx(a), { event: uri("solo"), ...fields, ...P }), columns);
      for (const name of VIEWS) {
        expect(views[name]["Description after"], name).toBe(shown);
        expect(decode(views[name]["Description after"]!)).toBe(value);
        if (fields.location) expect(views[name]["Location after"], name).toBe(shown);
        if (fields.title) expect(views[name]["Title after"], name).toBe(shown);
      }
      if (columns === 96) expect(await s.approve(views.r)).toMatchObject({ changed: true });
    }
    expect(s.google.writes).toHaveLength(1);
    expect(s.google.writes[0]!.body).toEqual({ description: value, ...(fields.location ? { location: value } : {}), ...(fields.title ? { summary: value } : {}) });
  });
  it("no two of these texts look the same", () => { expect(new Set(texts.map(([, , shown]) => shown)).size).toBe(texts.length); });
  it("the names of the calendar, the organizer and a guest keep every sign", async () => {
    const s = setup();
    const name = "A  B 🏳️‍🌈 ↵";
    s.google.calendars[0]!.summary = name;
    s.google.change("invite", { organizer: { email: "boss@corp.example", displayName: name }, attendees: [{ email: ME, self: true }, { email: "sam@partner.example", displayName: name }] });
    const views = await exactViews(s, (a) => CALLS.gcal_respond_event.run(s, a));
    for (const view of VIEWS) for (const label of ["Calendar", "Organizer", "Guests"]) expect(views[view][label], `${view} ${label}`).toContain(`“${name}”`);
    expect(views.queue).toContain(`<bdi class="exact">“${name}”</bdi>`);
  });
  it("an unchanged text with a carriage return, a joiner or a control character is readable in each view", async () => {
    const s = setup();
    s.google.calendars[0]!.summary = "می\u200cخواهم";
    s.google.change("team", { summary: "A\u202eB", description: "Agenda\r\nBudget review" });
    const views = await exactViews(s, (a) => CALLS.gcal_delete_event.run(s, a));
    for (const name of VIEWS) {
      expect(views[name], name).toMatchObject({ Title: "“A\\u{202E}B”", Description: "“Agenda\\r\\nBudget review”" });
      expect(views[name].Calendar, name).toContain("“می\u200cخواهم”");
    }
  });
  it("the style sheet keeps the spaces of the card", async () => {
    const css = await readFile(new URL("../web/assets/app.css", import.meta.url), "utf8");
    expect(css).toContain(".exact { white-space: pre-wrap;");
    expect(css).toContain(".request.review-required .exact { white-space: pre }");
  });
});

describe("the words about notifications", () => {
  it.each([true, undefined])("a change and a deletion with notify_guests %s ask Google, and promise no email", async (notify_guests) => {
    for (const [tool, what] of [["gcal_update_event", "about this change"], ["gcal_delete_event", "that the event is canceled"]] as const) {
      const s = setup();
      const input = { event: uri("team"), notify_guests, ...P };
      const views = await exactViews(s, (a) => tool === "gcal_delete_event" ? s.edit.deleteEvent(s.ctx(a), input) : s.edit.updateEvent(s.ctx(a), { ...input, title: "New title" }));
      for (const name of VIEWS) {
        expect(views[name].Notifications, `${tool} ${name}`).toBe(`Warden asks Google to notify the guests ${what}. Google decides who gets an email.`);
      }
      await s.approve(views.r);
      expect(s.google.writes[0]!.sendUpdates).toBe("all");
    }
  });
  it.each([["gcal_update_event", "change"], ["gcal_delete_event", "removal"]] as const)("%s with notify_guests false says only what Warden does", async (tool, what) => {
    const s = setup();
    const input = { event: uri("team"), notify_guests: false, ...P };
    const views = await exactViews(s, (a) => tool === "gcal_delete_event" ? s.edit.deleteEvent(s.ctx(a), input) : s.edit.updateEvent(s.ctx(a), { ...input, title: "New title" }));
    for (const name of VIEWS) expect(views[name].Notifications, name).toBe(`Warden does not ask Google to notify the guests. The ${what} can still appear in their calendars.`);
    await s.approve(views.r);
    expect(s.google.writes[0]!.sendUpdates).toBe("none");
  });
  it.each([200, 201, 202])("an answer to an event with %s guests says who can see it", async (count) => {
    const s = setup();
    const attendees = [{ email: ME, self: true, responseStatus: "needsAction" }, ...Array.from({ length: count - 1 }, (_, i) => ({ email: `guest${i}@partner.example`, responseStatus: "accepted" }))];
    s.google.change("invite", { attendees });
    const views = await exactViews(s, (a) => CALLS.gcal_respond_event.run(s, a));
    const seen = count > 200 ? "The organizer, boss@corp.example, can see it. The event has more than 200 guests, so Google does not share it with the other guests." : "The organizer, boss@corp.example, and the other guests can see it.";
    for (const name of VIEWS) expect(views[name].Notifications, name).toBe(`Warden asks Google to notify all guests of your answer. ${seen} Google decides who gets an email.`);
  });
  it("the tools say the same", async () => {
    const s = setup();
    const { client, close } = await connect(s.app);
    const { tools } = await client.listTools();
    const of = (name: string) => tools.find((t) => t.name === name)!;
    expect(of("gcal_respond_event").description).toContain("Google decides who gets an email. The organizer can see the answer. The other guests can see it too, unless the event has more than 200 guests.");
    for (const name of ["gcal_update_event", "gcal_delete_event"]) expect(of(name).inputSchema.properties!.notify_guests).toMatchObject({ default: true, description: "Ask Google to notify the guests about it. Google decides who gets an email. Default true. With false, Warden does not ask Google." });
    await close();
  });
});

describe("activity lines", () => {
  const e = (tool: AuditEntry["tool"], over: Partial<AuditEntry> = {}): AuditEntry => ({ ts: new Date().toISOString(), agent: "claude-code", tool, question: null, purpose: null, task_id: null, jev: null, items: [], approval_path: "none", weak: false,
    status: "ok", request_id: null, source: "gcal", args: { calendar: FAMILY, changed: true }, ...over });
  const names = new Map([[`gcal:calendar:${FAMILY}`, { name: "Family", kind: "calendar" as const }]]);
  it("say what happened", () => {
    expect(headline(e("gcal_update_event"), names)).toBe("Claude Code changed an event in your calendar “Family”");
    expect(headline(e("gcal_delete_event"), names)).toBe("Claude Code deleted an event from your calendar “Family”");
    expect(headline(e("gcal_respond_event"), names)).toBe("Claude Code answered an invitation in your calendar “Family”");
    expect(headline(e("gcal_delete_event", { status: "not_available", args: {} }))).toBe("Claude Code tried to delete an event from your calendar");
    expect(headline(e("gcal_update_event", { args: {}, items: [{ resource: "warden://request/calendar", rule: "r", decision: "ask", outcome: "pending" }] }))).toBe("Claude Code wants to change an event in your calendar");
  });
});
