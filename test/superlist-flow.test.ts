import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app.js";
import { ElicitationApprover, superlistPromptText } from "../src/approvals/elicitation.js";
import type { CallContext } from "../src/core.js";
import { approvalFrame } from "../src/cli/approve-interactive.js";
import { renderApprovalDetail } from "../src/cli/detail-views.js";
import { renderApprovals } from "../src/cli/list-views.js";
import { sweepFinished } from "../src/cli/service.js";
import { plainUi } from "../src/cli/ui.js";
import { createWebFetchHandler } from "../src/handlers/web.js";
import { LOCAL_TENANT } from "../src/ports/auth.js";
import { LocalConfigProvider } from "../src/ports/config.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { connectSuperlist } from "../src/superlist/connect.js";
import { SuperlistVault } from "../src/superlist/credentials.js";
import type { SuperlistRequest } from "../src/superlist/flow.js";
import { SuperlistSource } from "../src/superlist/source.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import type { ApprovalPrompt, ApprovalResult } from "../src/types.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import { approvalPage, approvalsPage, heroCard, queuePreview, withdrawQuestion } from "../src/web/pages/approvals.js";
import { FakeApprover, makeApp } from "./helpers.js";
import { ACME, CLIENTS, HOME, NEW_TASK, ORPHAN, startFakeSuperlist, T_BRIEF, T_BULB, T_INBOX } from "./helpers/fake-superlist.js";

const PURPOSE = "Add the commitments of a fictional meeting";
const list = (id: string) => `superlist:list:${id}`;
const INBOX = "superlist:inbox";
const TITLE = "Send Priya Example the signed offer";
const NOTES = "Agreed in the weekly call.\n- [ ] Attach the PDF\nTitle: a line that looks like a field";
const CREATE: SuperlistRequest = { tool: "superlist_create_task", title: TITLE, notes: NOTES, list_uuid: ACME, due_date: "2027-01-08" };
const allow = (p: ApprovalPrompt): ApprovalResult => ({ kind: "answered", answers: Object.fromEntries(p.items.map((i) => [i.uri, "allow_once" as const])) });
const deny = (p: ApprovalPrompt): ApprovalResult => ({ kind: "answered", answers: Object.fromEntries(p.items.map((i) => [i.uri, "deny" as const])) });

let home: string;
let fake: Awaited<ReturnType<typeof startFakeSuperlist>>;
let app: App;
let clock: number;
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "warden-superlist-"));
  fake = await startFakeSuperlist();
  clock = Date.now();
  const vault = new SuperlistVault(home);
  await connectSuperlist({ mcpUrl: fake.mcpUrl, vault, store: (_credentials, save) => save(), out: () => undefined, openUrl: async (url) => { await fake.approve(url); } });
  app = makeApp({}, () => new Date(clock), { superlistHome: home }, `superlist: { mcp_url: "${fake.mcpUrl}" }`);
  fake.calls.length = 0;
});
afterEach(async () => { app.close(); await fake.close(); rmSync(home, { recursive: true, force: true }); });

function agent(id = "bot", o: { mode?: "client" | "owner"; approver?: FakeApprover; chat?: boolean } = {}) {
  const { agent: row, token } = app.agents.add(id, { approvalMode: o.mode ?? "client", chatApproval: o.chat ?? false });
  const approver = o.approver ?? new FakeApprover("elicitation");
  const ctx = { agent: row, approver, isAuthorized: () => app.agents.verify(token)?.id === id } as unknown as CallContext;
  return { ctx, approver, run: (request: SuperlistRequest) => app.superlist.run(ctx, { purpose: PURPOSE }, request) };
}
const upstream = () => fake.calls.map((c) => c.tool);
const audit = () => app.audit.tail(200).map((t) => t.entry);
/** Every stored byte of the pending tables. */
const stored = () => JSON.stringify([app.db.prepare("SELECT * FROM pending_requests").all(), app.db.prepare("SELECT * FROM pending_items").all(), app.db.prepare("SELECT * FROM write_executions").all()]);
const auditText = () => JSON.stringify(audit());
const SECRET_TEXT = [TITLE, "Agreed in the weekly call", "Attach the PDF"];
const holdsText = () => SECRET_TEXT.some((s) => stored().includes(s));
/** Makes a stored request look like one from before the list names: other words, and for a read no name. */
const makeOlder = (id: string, words: string, read = false) => app.db.prepare(`UPDATE pending_requests SET operation = json_set(operation, '$.payload.content.words', ?${
  read ? ", '$.payload.content.list', NULL" : ""}) WHERE id = ?`).run(words, id);

describe("Superlist list names on approvals", () => {
  const read = { tool: "superlist_get_list", list_uuid: ACME } as const;
  for (const call of [read, CREATE]) {
    it.each(["Acme launch", " \n\u200b "])(`${call.tool} shows the stored name and the ID for %j without a lookup`, async (name) => {
      fake.state.titles[ACME] = name;
      const r = await agent("bot", { mode: "owner" }).run(call);
      const id = r.pending!.request_id;
      expect(JSON.stringify(r)).not.toContain("Acme launch");
      expect(JSON.stringify(r)).not.toContain(ACME);
      const calls = upstream();
      fake.state.titles[ACME] = "Renamed";
      const request = app.owner.show(id);
      expect(request.items[0]!.resource).toBe(list(ACME));
      const label = name === "Acme launch" ? `“Acme launch” (${ACME})` : ACME;
      const detail = approvalPage(request, "csrf", clock).html;
      expect(detail).toContain(encodeURIComponent(list(ACME)));
      for (const text of views(id)) {
        expect(text).toContain(label);
        expect(text).not.toContain("Untitled");
      }
      expect(upstream()).not.toContain("get_lists");
      expect(await app.owner.display(id)).toBeNull();
      app.owner.decide(id, "deny", list(ACME));
      expect(upstream()).toEqual(calls);
      expect(stored() + auditText()).not.toContain("Acme launch");
    });
  }

  it("keeps every byte of an older open request, with the ID", async () => {
    const repeated = `List: “Acme launch” (${ACME})`;
    const notes = `  ${repeated}  \n    - [ ] Keep  both  spaces`;
    const a = agent("bot", { mode: "owner" });
    const id = (await a.run({ ...CREATE, title: repeated, notes })).pending!.request_id;
    const words = app.owner.show(id).question!;
    expect(words).toContain(`${repeated}\nTitle: ${repeated}\n`);
    // Also a request that stored only the name shows the ID. The text of the task stays the same.
    makeOlder(id, words.replace(repeated, "List: “Acme launch”"));
    const before = stored();
    expect(app.owner.show(id).question).toBe(words);
    expect(app.owner.list()[0]!.question).toBe(words);
    expect(stored()).toBe(before);
    app.owner.decide(id, "allow_once");
    await app.superlist.resume(a.ctx, id);
    expect(fake.made[0]).toMatchObject({ title: repeated, content: notes, list_uuid: ACME });
  });

  /** The text that the owner sees in each view of one request: its page, the web queue and the terminal. Line breaks and table borders become spaces. */
  const views = (id: string): string[] => {
    const visible = (html: string) => html.replace(/<[^>]*>/g, "");
    const request = app.owner.show(id);
    const row = app.owner.list().find((r) => r.id === id)!;
    const page = visible(approvalPage(request, "csrf", clock).html);
    const cli = renderApprovalDetail(plainUi(), request).join("\n");
    return [page, page.split("What it covers")[1]!, visible(heroCard(request, "csrf", clock).html), JSON.stringify(queuePreview(row)),
      cli, cli.split("Items")[1]!, renderApprovals(plainUi(), [row]).join("\n")].map((text) => text.replace(/[\s│]+/g, " "));
  };

  for (const call of [read, CREATE]) {
    it.each(["Acme launch", " acme \u200b LAUNCH "])(`${call.tool} shows the ID of two lists with the same name (%j)`, async (other) => {
      fake.state.titles[HOME] = other;
      const a = agent("bot", { mode: "owner" });
      const first = (await a.run(call)).pending!.request_id;
      const second = (await a.run({ ...call, list_uuid: HOME })).pending!.request_id;
      const calls = upstream();
      for (const [id, own, not] of [[first, ACME, HOME], [second, HOME, ACME]] as const) {
        for (const text of views(id)) {
          expect(text).toMatch(new RegExp(`“acme launch” \\(${own}\\)`, "i"));
          expect(text).not.toContain(not);
        }
      }
      expect(upstream()).toEqual(calls);
    });

    it(`${call.tool} shows the ID after a long list name`, async () => {
      fake.state.titles[ACME] = "Acme · " + "Launch".repeat(75);
      const id = (await agent("bot", { mode: "owner" }).run(call)).pending!.request_id;
      for (const text of views(id)) expect(text.replaceAll(" ", "")).toContain(`(${ACME})`);
      const request = app.owner.show(id);
      const first = { ...request, id: "first", created_at: new Date(clock + 1000).toISOString() };
      const queue = approvalsPage([first, request], clock, [], "csrf", 10).html;
      const row = queue.split("<tbody>")[1]!.split("</tbody>")[0]!;
      expect(row).toContain(call.tool === "superlist_get_list" ? "Read “Acme" : "Create task in “Acme");
      // The ID must be outside both elements that can end in an ellipsis.
      expect(row).toContain(`</a></span>\n<bdi class="list-id">${ACME}</bdi>\n<p class="lines">`);
      if (call.tool === "superlist_create_task") expect(row).toContain(`Title: ${TITLE}`);
      const css = readFileSync(new URL("../web/assets/app.css", import.meta.url), "utf8");
      expect(css).toMatch(/^\.list-id \{[^}]*white-space: normal;[^}]*overflow-wrap: anywhere/m);
      for (const page of [heroCard(request, "csrf", clock), approvalPage(request, "csrf", clock)]) {
        expect(page.html).toContain(`</strong> <bdi class="list-id">(${ACME})</bdi>`);
      }
      expect(withdrawQuestion(request)).toContain(`(${ACME})`);
      const others = Array.from({ length: 10 }, (_, n) => ({ ...request, id: `other-${n}`,
        items: [{ ...request.items[0]!, resource: list(HOME) }] }));
      for (const width of [32, 48, 80, 96]) {
        const ui = { ...plainUi(), width, rows: 14 };
        const frame = approvalFrame(ui, [...others, request, ...others], others.length);
        expect(frame.length).toBeLessThanOrEqual(ui.rows);
        expect(frame.join("").replaceAll(" ", "")).toContain(ACME);
      }
    });

    it(`${call.tool} works when Superlist does not offer get_lists`, async () => {
      const vault = new SuperlistVault(home);
      const credentials = vault.load()!;
      const { get_lists: _missing, ...tools } = credentials.fingerprint!.tools;
      vault.save({ ...credentials, fingerprint: { ...credentials.fingerprint!, tools } });
      fake.state.drop = ["get_lists"];
      const r = await agent("bot", { mode: "owner" }).run(call);
      expect(r).toMatchObject({ status: "ok", pending: { request_id: expect.any(String) } });
      for (const text of views(r.pending!.request_id)) expect(text).toContain(`“Acme launch” (${ACME})`);
      expect(upstream()).not.toContain("get_lists");
    });

    it(`${call.tool} stores no request when the account changes during the read of the list`, async () => {
      fake.state.onCall = () => {
        fake.state.onCall = undefined;
        const vault = new SuperlistVault(home);
        vault.save({ ...vault.load()!, connection: "another-connection" });
      };
      const r = await agent("bot", { mode: "owner" }).run(call);
      expect(fake.state.onCall).toBeUndefined();
      expect(r).toMatchObject({ superlist: null, pending: null });
      expect(app.owner.list()).toHaveLength(0);
    });
  }

  it("the form shows the name and the ID, and Warden still adds the task", async () => {
    const approver = new FakeApprover("elicitation", allow);
    const r = await agent("bot", { approver }).run(CREATE);
    expect(superlistPromptText(approver.prompts[0]!)).toContain(`List: “Acme launch” (${ACME})\n`);
    expect(r.superlist?.created).toBeTruthy();
    expect(upstream()).not.toContain("get_lists");
  });

  it("a repeated task keeps its open request when another list gets or loses the same name", async () => {
    const a = agent("bot", { mode: "owner" });
    const run = () => app.superlist.run({ ...a.ctx, changesWait: false }, { purpose: PURPOSE }, CREATE);
    const unique = (await run()).pending!.request_id;
    fake.state.titles[HOME] = "Acme launch";
    expect((await run()).pending!.request_id).toBe(unique);
    app.owner.decide(unique, "deny");
    const same = (await run()).pending!.request_id;
    expect(same).not.toBe(unique);
    for (const text of views(same)) expect(text).toContain(`“Acme launch” (${ACME})`);
    fake.state.titles[HOME] = "Home";
    expect((await run()).pending!.request_id).toBe(same);
    expect(app.owner.list()).toHaveLength(1);
  });

  it("a repeated task gets a new request for another list with the same name", async () => {
    fake.state.titles[HOME] = "Acme launch";
    const a = agent("bot", { mode: "owner" });
    const run = (list_uuid: string) => app.superlist.run({ ...a.ctx, changesWait: false }, { purpose: PURPOSE }, { ...CREATE, list_uuid } as SuperlistRequest);
    expect((await run(HOME)).pending!.request_id).not.toBe((await run(ACME)).pending!.request_id);
  });

  it.each([read, CREATE])("two older $tool requests with the same list name show their IDs", async (call) => {
    const a = agent("bot", { mode: "owner" });
    fake.state.titles[HOME] = "Acme launch";
    for (const id of [ACME, HOME]) {
      const request = (await a.run({ ...call, list_uuid: id })).pending!.request_id;
      const words = app.owner.show(request).question!;
      // An older read had only the name. An older new task had the ID too.
      makeOlder(request, call.tool === read.tool ? words.replace(` (${id})`, "") : words, call.tool === read.tool);
      for (const text of views(request)) expect(text).toContain(`“Acme launch” (${id})`);
    }
  });

  it("shows only the ID for an older new task in a list with no name", async () => {
    fake.state.titles[ACME] = " ";
    const id = (await agent("bot", { mode: "owner" }).run(CREATE)).pending!.request_id;
    const words = app.owner.show(id).question!;
    makeOlder(id, words.replace(`List: ${ACME}`, `List: “Untitled” (${ACME})`));
    expect(app.owner.show(id).question).toBe(words);
  });

  it("the chat of the agent shows the name and the ID of a list", async () => {
    const a = agent("bot", { approver: new FakeApprover("chat"), chat: true });
    const first = await a.run(read);
    const again = await app.superlist.resume(a.ctx, first.pending!.request_id);
    for (const r of [first, again]) for (const text of [r.pending!.message, r.pending!.items[0]]) expect(text).toContain(`“Acme launch” (${ACME})`);
  });

  it("keeps the ID of an older request to read a list with no name", async () => {
    fake.state.titles[ACME] = " ";
    const a = agent("bot", { approver: new FakeApprover("chat"), chat: true });
    const id = (await a.run(read)).pending!.request_id;
    // Before the list names, the words had "Untitled" and the request had no name.
    const legacy = app.owner.show(id).question!.replace(ACME, "“Untitled”");
    expect(legacy).toContain("Read the Superlist list “Untitled”:");
    makeOlder(id, legacy, true);
    for (const text of [...views(id), (await app.superlist.resume(a.ctx, id)).pending!.message]) {
      expect(text).toContain(ACME);
      expect(text).not.toContain("Untitled");
    }
  });

  it("shows the name and the ID of a list that is really called Untitled", async () => {
    fake.state.titles[ACME] = "Untitled";
    const id = (await agent("bot", { mode: "owner" }).run(read)).pending!.request_id;
    for (const text of views(id)) expect(text).toContain(`“Untitled” (${ACME})`);
  });

  it("quotes the list name in a chat read and escapes it on the owner page", async () => {
    fake.state.titles[ACME] = 'Acme “team”\n<b>"launch"</b>';
    const r = await agent("bot", { approver: new FakeApprover("chat"), chat: true }).run(read);
    expect(r.pending!.message).toContain(`“Acme 'team' <b>'launch'</b>” (${ACME})`);
    const page = approvalPage(app.owner.show(r.pending!.request_id), "csrf", clock).html;
    expect(page).toContain("&#60;b&#62;");
    expect(page).not.toContain("<b>");
  });
});

describe("Superlist lists in the approval queue", () => {
  const READ = { tool: "superlist_get_list", list_uuid: ACME } as const;
  const SCOPE = "Its tasks, due dates and the names of the lists in it";
  /** The queue row of one request, below a newer request that takes the large card. */
  const rowOf = (id: string) => {
    const request = app.owner.show(id);
    const newer = { ...request, id: "newer", created_at: new Date(clock + 1000).toISOString() };
    return approvalsPage([newer, request], clock, [], "csrf", 10).html.split("<tbody>")[1]!.split("</tbody>")[0]!;
  };
  /** Sends the bulk form of the owner with "Allow once". */
  const bulkAllow = async (id: string) => {
    const own = localAdmin(app, { settings: new LocalConfigProvider(join(home, "config.yaml")), webTokenPath: join(home, "web-token"), chain: {} });
    const host = "owner.warden.example";
    const csrf = "c".repeat(43);
    try {
      const handler = createWebFetchHandler(app, { tenant: LOCAL_TENANT, ownerAuth: { authenticate: async () => ({ tenant: LOCAL_TENANT, user: "sam", csrf }) },
        admin: own.admin, assets: new DiskAssetManifest(), originPolicy: new WebOriginPolicy(new Set([host])) });
      return await handler(new Request(`https://${host}/approvals/bulk`, { method: "POST",
        headers: { host, origin: `https://${host}`, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf, decision: "allow_once", request: id }).toString() }));
    } finally { own.close(); }
  };
  const expectInline = async (id: string) => {
    const row = rowOf(id);
    expect(row).toContain('value="allow_once"');
    expect(row).not.toContain("data-deny-only");
    // Without this class, no style cuts the texts of the row.
    expect(row).not.toContain("review-required");
    expect(row.split("</div></div></td>")[0]).not.toContain("…");
    expect((await bulkAllow(id)).headers.get("location")).toBe("/approvals?ok=bulk-decided");
    expect(app.owner.show(id).items[0]!.state).toBe("approved_once");
  };
  const expectDetails = async (id: string) => {
    const row = rowOf(id);
    expect(row).not.toContain('value="allow_once"');
    expect(row).toContain("data-deny-only");
    expect(row).toContain('class="request list-row review-required"');
    const answer = await bulkAllow(id);
    expect(answer.status).toBe(409);
    expect(await answer.text()).toContain("Open Details");
    expect(app.owner.show(id).items[0]!.state).toBe("pending");
  };

  it.each([["Acme launch", "Read “Acme launch”"], [" ", "Read a Superlist list"], ["N".repeat(93), `Read “${"N".repeat(93)}”`]])(
    "a read of the list %j shows everything in its row, and allows it there and in bulk", async (name, title) => {
      fake.state.titles[ACME] = name;
      const id = (await agent("bot", { mode: "owner" }).run(READ)).pending!.request_id;
      const row = rowOf(id);
      for (const text of [`>${title}</a>`, `<bdi class="list-id">${ACME}</bdi>`, `<p class="lines">${SCOPE}</p>`, PURPOSE]) expect(row).toContain(text);
      await expectInline(id);
    });

  it("a read requires Details when its row cannot show the full name or the full purpose", async () => {
    const a = agent("bot", { mode: "owner" });
    fake.state.titles[ACME] = "N".repeat(94);
    await expectDetails((await a.run(READ)).pending!.request_id);
    fake.state.titles[ACME] = "Acme launch";
    await expectDetails((await app.superlist.run(a.ctx, { purpose: "p".repeat(161) }, READ)).pending!.request_id);
  });

  it("a read requires Details when its question does not say what it covers", async () => {
    const id = (await agent("bot", { mode: "owner" }).run(READ)).pending!.request_id;
    makeOlder(id, "Read the Superlist list “Acme launch”: other words");
    await expectDetails(id);
  });

  it("a new task requires Details, and its row shows the purpose also after long notes", async () => {
    const a = agent("bot", { mode: "owner" });
    for (const notes of [null, "n".repeat(500)]) {
      const id = (await a.run({ ...CREATE, notes })).pending!.request_id;
      expect(rowOf(id)).toContain(`<p class="lines">${PURPOSE}</p>`);
      await expectDetails(id);
    }
  });

  it("the style sheet cuts the texts of a list row only when the owner must open Details", () => {
    const css = readFileSync(new URL("../web/assets/app.css", import.meta.url), "utf8");
    expect(css).toMatch(/^\.request\.review-required :is\(\.request-title,\.lines\) \{[^}]*text-overflow: ellipsis/m);
    expect(css).not.toMatch(/\.list-row[^{]*\{[^}]*(nowrap|hidden|ellipsis|line-clamp)/);
  });
});

describe("Superlist reads", () => {
  it("asks once by default, and returns the data only after the owner's answer", async () => {
    const approver = new FakeApprover("elicitation", allow);
    const a = agent("bot", { approver });
    const lists = await a.run({ tool: "superlist_list_lists" });
    expect(lists.superlist?.lists?.map((l) => l.title)).toEqual(["Client work", "Acme launch", "Home", "Shared with me"]);
    expect(lists.superlist).toMatchObject({ total: 4, truncated: false, withheld: false });
    expect(approver.prompts).toHaveLength(1);
    expect(approver.prompts[0]!.superlist).toEqual({ write: false });
    const denied = agent("other", { approver: new FakeApprover("elicitation", deny) });
    expect(await denied.run({ tool: "superlist_inbox" })).toMatchObject({ status: "not_available", superlist: null });
  });

  it("gives enough to find a duplicate: titles, status and due dates, and never the list content or an address", async () => {
    app.rules.setOwnerRule("bot", "superlist:*", "allow");
    const a = agent();
    const found = await a.run({ tool: "superlist_search", query: "acme" });
    expect(found.superlist?.results).toEqual([{ type: "task", uuid: T_BRIEF, title: "Send the brief to Acme" }, { type: "list", uuid: ACME, title: "Acme launch" }]);
    const one = await a.run({ tool: "superlist_get_list", list_uuid: `list:${ACME.toUpperCase()}` });
    expect(one.superlist).toMatchObject({ list: { uuid: ACME }, tasks: [{ uuid: T_BRIEF, due_date: "2027-01-08", status: "open" }], total: 1, truncated: false });
    const inbox = await a.run({ tool: "superlist_inbox" });
    expect(inbox.superlist?.tasks).toMatchObject([{ uuid: T_INBOX, due_date: "2027-01-05" }]);
    const task = await a.run({ tool: "superlist_get_task", task_uuid: T_BRIEF });
    expect(task.superlist?.task).toMatchObject({ title: "Send the brief to Acme", notes: "Ask Sam Example for the logo.", notes_truncated: false });
    expect(JSON.stringify([found, one, inbox, task])).not.toMatch(/PRIVATE LIST CONTENT|app\.example|sam@example\.com/);
    expect(a.approver.prompts).toHaveLength(0);
  });

  it("a deny wins: on a list, above it, on the inbox, for any agent, and next to an allow for everything", async () => {
    app.rules.setOwnerRule("bot", "superlist:*", "allow");
    app.rules.setOwnerRule("bot", list(ACME), "allow");
    app.rules.setOwnerRule("*", list(CLIENTS), "deny");
    const a = agent("bot", { approver: new FakeApprover("elicitation", allow) });
    expect((await a.run({ tool: "superlist_get_list", list_uuid: ACME })).superlist).toBeNull();
    expect(audit().at(-1)!.items[0]).toMatchObject({ resource: list(ACME), decision: "deny", outcome: "denied" });
    // The other lists stay open. The answer says that something is held back.
    const lists = await a.run({ tool: "superlist_list_lists" });
    expect(lists.superlist?.lists?.map((l) => l.uuid)).toEqual([HOME]);
    expect(lists.superlist).toMatchObject({ withheld: true, total: null });
    // Superlist does not say in which list a task is, so a deny on any list denies a task that is read by its ID or found by a search.
    expect((await a.run({ tool: "superlist_get_task", task_uuid: T_BULB })).superlist).toBeNull();
    expect((await a.run({ tool: "superlist_search", query: "bulb" })).superlist).toBeNull();
    expect((await a.run({ tool: "superlist_get_list", list_uuid: HOME })).superlist?.tasks).toHaveLength(1);
    expect(a.approver.prompts).toHaveLength(0);
  });

  it("a deny on the inbox closes no list whose place is known", async () => {
    app.rules.setOwnerRule("bot", "superlist:*", "allow");
    app.rules.setOwnerRule("bot", INBOX, "deny");
    const a = agent();
    expect((await a.run({ tool: "superlist_get_list", list_uuid: HOME })).superlist?.tasks).toHaveLength(1);
    expect((await a.run({ tool: "superlist_list_lists" })).superlist?.lists).toHaveLength(4);
    expect((await a.run({ tool: "superlist_inbox" })).superlist).toBeNull();
    expect((await a.run({ tool: "superlist_get_task", task_uuid: T_BULB })).superlist).toBeNull();
  });

  it("an unknown place never passes an ask or a deny on some list", async () => {
    app.rules.setOwnerRule("bot", "superlist:*", "allow");
    app.rules.setOwnerRule("bot", list(HOME), "ask");
    const a = agent();
    expect((await a.run({ tool: "superlist_get_list", list_uuid: ORPHAN })).pending).not.toBeNull();
    app.rules.setOwnerRule("bot", list(HOME), "deny");
    expect(await a.run({ tool: "superlist_get_list", list_uuid: ORPHAN })).toMatchObject({ superlist: null, pending: null });
  });

  it("an ask on a list inside another list asks before the names inside leave (review M1)", async () => {
    app.rules.setOwnerRule("bot", list(CLIENTS), "allow");
    app.rules.setOwnerRule("bot", list(ACME), "ask");
    const a = agent("bot", { mode: "owner" });
    const r = await a.run({ tool: "superlist_get_list", list_uuid: CLIENTS });
    expect(r.superlist).toBeNull();
    expect(r.pending!.message).toContain("a list inside this one");
    expect(JSON.stringify(r)).not.toMatch(new RegExp(`Acme|${ACME}`));
    app.owner.decide(r.pending!.request_id, "allow_once");
    expect((await app.superlist.resume(a.ctx, r.pending!.request_id)).superlist?.sublists).toEqual([{ uuid: ACME, title: "Acme launch" }]);
    // A deny still holds back only the list inside.
    app.rules.setOwnerRule("bot", list(ACME), "deny");
    expect((await a.run({ tool: "superlist_get_list", list_uuid: CLIENTS })).superlist).toMatchObject({ list: { uuid: CLIENTS }, sublists: [], withheld: true });
  });

  it("a rule that turns to deny while the owner answers holds the data back", async () => {
    const approver = new FakeApprover("elicitation", (p) => { app.rules.setOwnerRule("*", "superlist:*", "deny"); return allow(p); });
    const r = await agent("bot", { approver }).run({ tool: "superlist_inbox" });
    expect(r.superlist).toBeNull();
    expect(JSON.stringify(r)).not.toContain("Call the bank");
  });

  it("says when Superlist returned only a part", async () => {
    fake.state.truncated = true;
    app.rules.setOwnerRule("bot", "superlist:*", "allow");
    const a = agent();
    for (const call of [{ tool: "superlist_inbox" }, { tool: "superlist_list_lists" }, { tool: "superlist_get_list", list_uuid: HOME }] as const) {
      expect((await a.run(call)).superlist?.truncated).toBe(true);
    }
  });

  it("chat can approve a read, but only for an agent with chat approval", async () => {
    const a = agent("bot", { approver: new FakeApprover("chat"), chat: true });
    const r = await a.run({ tool: "superlist_inbox" });
    expect(r.pending?.items[0]).toBe("Read your Superlist inbox: its tasks and due dates");
    const done = await app.superlist.resume(a.ctx, r.pending!.request_id, "allow_once");
    expect(done.superlist?.tasks).toHaveLength(1);
  });
});

describe("Superlist: a new task", () => {
  it("asks by default. The form shows the list, the full title, the due date and the notes, and Superlist gets exactly that", async () => {
    const approver = new FakeApprover("elicitation", allow);
    const r = await agent("bot", { approver }).run(CREATE);
    const prompt = approver.prompts[0]!;
    expect(prompt.superlist).toEqual({ write: true });
    const text = superlistPromptText(prompt);
    for (const line of ["bot wants to create a Superlist task.", `List: “Acme launch” (${ACME})`, `Title: ${TITLE}`, "Due: Friday, January 8, 2027",
      "Notes (1 checklist line becomes a subtask):", "| Agreed in the weekly call.", "| - [ ] Attach the PDF", "| Title: a line that looks like a field"]) expect(text).toContain(line);
    expect(r).toMatchObject({ status: "ok", superlist: { created: { task_uuid: NEW_TASK } } });
    expect(fake.made).toEqual([{ title: TITLE, content: NOTES, list_uuid: ACME, due_date: "2027-01-08" }]);
  });

  it("the owner page and the owner queue show the same full text", async () => {
    const a = agent("bot", { mode: "owner" });
    const r = await a.run({ ...CREATE, due_date: "2027-01-08 15:00" });
    expect(r.pending).not.toBeNull();
    // The agent gets no words of the task back, and it must not answer itself.
    expect(JSON.stringify(r)).not.toContain(TITLE);
    const request = app.owner.list()[0]!;
    expect(request.question).toContain("Due: Friday, January 8, 2027 at 3:00 PM (your Superlist time zone, no reminder)");
    for (const page of [approvalPage(request, "csrf", clock).html, heroCard(request, "csrf", clock).html]) {
      expect(page).toContain('<p class="lines exact">');
      for (const part of ["Acme launch", TITLE, "3:00 PM", "| - [ ] Attach the PDF"]) expect(page).toContain(part);
    }
    app.owner.decide(request.id, "allow_once");
    const done = await app.superlist.resume(a.ctx, r.pending!.request_id);
    expect(done.superlist?.created?.task_uuid).toBe(NEW_TASK);
    // Superlist adds a reminder to a due time on its own. The approval says that there is none.
    expect(fake.made).toEqual([{ title: TITLE, content: NOTES, list_uuid: ACME, due_date: "2027-01-08 15:00:00", reminder: null }]);
  });

  it("without a list the task goes to the inbox, and only the given fields leave", async () => {
    const approver = new FakeApprover("elicitation", allow);
    await agent("bot", { approver }).run({ tool: "superlist_create_task", title: "  Call the plumber  " });
    expect(superlistPromptText(approver.prompts[0]!)).toMatch(/List: Inbox\n.*Title: Call the plumber\n.*Due: none\n.*Notes: none/);
    expect(fake.made).toEqual([{ title: "Call the plumber" }]);
  });

  it("chat approval cannot approve it, but chat can deny it", async () => {
    const a = agent("bot", { approver: new FakeApprover("chat"), chat: true });
    const r = await a.run(CREATE);
    expect(JSON.stringify(r)).not.toContain(TITLE);
    const id = r.pending!.request_id;
    const refused = await app.superlist.resume(a.ctx, id, "allow_once");
    expect(refused.superlist).toBeNull();
    expect(refused.message).toContain("in Warden or in a form, or an exact rule. Chat approval cannot approve it");
    // Without a wait, a change shows no form.
    expect((await app.superlist.resume({ ...a.ctx, changesWait: false }, id, "allow_once")).message).toContain("in Warden, or an exact rule. Chat approval cannot approve it");
    expect(audit().at(-1)).toMatchObject({ note: "write_needs_owner" });
    expect(upstream()).not.toContain("add_task");
    expect(app.owner.list()).toHaveLength(1);
    await app.superlist.resume(a.ctx, id, "deny");
    expect(app.owner.list()).toHaveLength(0);
    expect(holdsText()).toBe(false);
  });

  it("only an exact create rule on the list or the inbox skips the question", async () => {
    const a = agent();
    const asks = async (request: SuperlistRequest = CREATE) => (await a.run(request)).pending !== null;
    for (const [resource, operation] of [["superlist:*", "*"], ["superlist:*", "create"], [list(CLIENTS), "create"], [list(ACME), "*"], [list(ACME), "read"], [list(HOME), "create"], [INBOX, "create"]] as const) {
      const rule = app.rules.setOwnerRule("bot", resource, "allow", operation);
      expect(await asks(), `${resource} ${operation}`).toBe(true);
      app.rules.remove(rule.id);
    }
    expect(fake.made).toHaveLength(0);
    app.rules.setOwnerRule("bot", list(ACME), "allow", "create");
    expect((await a.run(CREATE)).superlist?.created).toEqual({ task_uuid: NEW_TASK });
    app.rules.setOwnerRule("bot", INBOX, "allow", "create");
    expect((await a.run({ tool: "superlist_create_task", title: "Call the plumber" })).superlist?.created).toBeTruthy();
    expect(fake.made).toHaveLength(2);
  });

  it("a deny wins over the exact allow, at any level and also after the approval", async () => {
    app.rules.setOwnerRule("bot", list(ACME), "allow", "create");
    const a = agent("bot", { mode: "owner" });
    for (const [who, resource, operation] of [["*", "superlist:*", "*"], ["*", list(CLIENTS), "create"], ["bot", list(CLIENTS), "*"]] as const) {
      const rule = app.rules.setOwnerRule(who, resource, "deny", operation);
      expect(await a.run(CREATE)).toMatchObject({ superlist: null, pending: null });
      app.rules.remove(rule.id);
    }
    app.rules.setOwnerRule("bot", list(ACME), "ask", "create");
    const r = await a.run(CREATE);
    app.owner.decide(r.pending!.request_id, "allow_once");
    app.rules.setOwnerRule("*", "superlist:*", "deny", "create");
    expect((await app.superlist.resume(a.ctx, r.pending!.request_id)).superlist).toBeNull();
    expect(fake.made).toHaveLength(0);
    expect(holdsText()).toBe(false);
  });

  it("closes the request when the list has another name than the one the owner approved", async () => {
    const a = agent("bot", { mode: "owner" });
    const r = await a.run(CREATE);
    app.owner.decide(r.pending!.request_id, "allow_once");
    fake.state.titles[ACME] = "Public board";
    const done = await app.superlist.resume(a.ctx, r.pending!.request_id);
    expect(done.message).toContain("name of the list changed");
    expect(fake.made).toHaveLength(0);
    expect(holdsText()).toBe(false);
  });

  it("a list that moves under a denied list while the form is open gets no task (review B1)", async () => {
    app.rules.setOwnerRule("*", list(HOME), "deny", "create");
    const approver = new FakeApprover("elicitation", (p) => { fake.state.parents[ACME] = HOME; return allow(p); });
    const r = await agent("bot", { approver }).run(CREATE);
    expect(approver.prompts).toHaveLength(1);
    expect(r).toMatchObject({ status: "not_available", superlist: null, pending: null });
    expect(audit().at(-1)!.items.at(-1)).toMatchObject({ decision: "deny", outcome: "denied" });
    expect(fake.made).toHaveLength(0);
    expect(holdsText()).toBe(false);
  });

  it("a list that gets another name while the form is open gets no task (review B1)", async () => {
    const approver = new FakeApprover("elicitation", (p) => { fake.state.titles[ACME] = "Public board"; return allow(p); });
    const r = await agent("bot", { approver }).run(CREATE);
    expect(r.message).toContain("name of the list changed");
    expect(audit().at(-1)).toMatchObject({ note: "list_changed" });
    expect(fake.made).toHaveLength(0);
    expect(holdsText()).toBe(false);
  });

  it("shows every space of nested notes, on the web and in the terminal (review M4)", async () => {
    const a = agent("bot", { mode: "owner" });
    const notes = "- [ ] Outer\n    - [ ] Four  spaces   in\n\t- [ ] One tab in\n  \tcode\tx";
    await a.run({ ...CREATE, notes });
    const request = app.owner.list()[0]!;
    const lines = ["| - [ ] Outer", "|     - [ ] Four  spaces   in", "|     - [ ] One tab in", "|     code    x"];
    expect(request.question!.split("\n").slice(-4)).toEqual(lines);
    const page = approvalPage(request, "csrf", clock).html;
    for (const html of [page, heroCard(request, "csrf", clock).html]) expect(/<p class="lines exact">([\s\S]*?)<\/p>/.exec(html)![1]).toContain(lines.join("\n"));
    // The browser must not join the spaces of a Superlist request. The other sources keep their own format.
    const css = readFileSync(new URL("../web/assets/app.css", import.meta.url), "utf8");
    expect(css).toMatch(/^\.lines\.exact \{ white-space: pre-wrap \}/m);
    expect(css).toMatch(/^\.lines \{ white-space: pre-line;/m);
    const other = { ...request, question: "Change a page\nTitle: a  b", items: [{ ...request.items[0]!, resource: "notion:page:x" }] };
    expect(approvalPage(other, "csrf", clock).html).toContain("<dt>Question</dt><dd>Change a page\nTitle: a  b</dd>");
    expect(heroCard(other, "csrf", clock).html).toContain('<p class="lines">Title: a  b</p>');
    const terminal = renderApprovalDetail(plainUi(), request).join("\n");
    for (const line of lines) expect(terminal).toContain(line);
    app.owner.decide(request.id, "allow_once");
    await app.superlist.resume(a.ctx, request.id);
    expect(fake.made[0]!.content).toBe(notes);
  });

  it("refuses input that the approval cannot show exactly", async () => {
    const a = agent();
    const task = (over: Partial<Extract<SuperlistRequest, { tool: "superlist_create_task" }>>): SuperlistRequest => ({ tool: "superlist_create_task", title: "A task", ...over });
    for (const bad of [task({ title: " " }), task({ title: "x".repeat(501) }), task({ title: "two\nlines" }), task({ title: "abc\u202edef" }), task({ title: "zero\u200bwidth" }),
      task({ notes: "tag \u{e0041}" }), task({ notes: "n".repeat(10_001) }), task({ due_date: "2027-02-30" }), task({ due_date: "tomorrow" }), task({ list_uuid: "not-a-list" })]) {
      const r = await a.run(bad);
      expect(r).toMatchObject({ status: "not_available", pending: null, superlist: null });
      expect(r.message).toMatch(/title|notes|due date|list ID/);
    }
    expect(upstream()).toEqual([]);
  });
});

describe("Superlist: one execution", () => {
  const approved = async () => {
    const a = agent("bot", { mode: "owner" });
    const r = await a.run(CREATE);
    app.owner.decide(r.pending!.request_id, "allow_once");
    return { a, id: r.pending!.request_id };
  };

  it("one approval makes one task, also when two calls race", async () => {
    const { a, id } = await approved();
    const [x, y] = await Promise.all([app.superlist.resume(a.ctx, id), app.superlist.resume(a.ctx, id)]);
    expect([x, y].filter((r) => r.superlist?.created)).toHaveLength(1);
    expect((await app.superlist.resume(a.ctx, id)).superlist).toBeNull();
    expect(fake.made).toHaveLength(1);
  });

  it("a call that waits for a lost create hears that the result is unknown, not to submit again (review M2)", async () => {
    fake.state.add = "lost";
    const { a, id } = await approved();
    const both = await Promise.all([app.superlist.resume(a.ctx, id), app.superlist.resume(a.ctx, id)]);
    for (const r of both) {
      expect(r.superlist).toBeNull();
      expect(r.message).toContain("Do not submit it again");
      expect(r.message).not.toContain("Submit a new request");
    }
    expect(fake.made).toHaveLength(1);
    expect(fake.calls.filter((c) => c.tool === "add_task")).toHaveLength(1);
  });

  it("records the intent before the call and the result after it", async () => {
    let atCall: string[] = [];
    fake.state.onAdd = () => { atCall = (app.db.prepare("SELECT state FROM write_executions").all() as Array<{ state: string }>).map((r) => r.state); };
    const { a, id } = await approved();
    await app.superlist.resume(a.ctx, id);
    expect(atCall).toEqual(["intent"]);
    expect(app.db.prepare("SELECT state FROM write_executions").all()).toEqual([{ state: "succeeded" }]);
    const outcomes = audit().flatMap((e) => e.items.map((i) => i.outcome));
    expect(outcomes.indexOf("intent")).toBeGreaterThan(-1);
    expect(outcomes.indexOf("written")).toBeGreaterThan(outcomes.indexOf("intent"));
  });

  it.each(["lost", "contradiction"] as const)("an unknown result (%s) is never sent again, and the content is cleared", async (mode) => {
    fake.state.add = mode;
    const { a, id } = await approved();
    const r = await app.superlist.resume(a.ctx, id);
    expect(r).toMatchObject({ status: "upstream_error", superlist: null });
    expect(app.db.prepare("SELECT state FROM write_executions").all()).toEqual([{ state: "outcome_unknown" }]);
    fake.state.add = "ok";
    const again = await app.superlist.resume(a.ctx, id);
    expect(again.superlist).toBeNull();
    expect(again.message).toMatch(/not know|unknown/i);
    expect(fake.calls.filter((c) => c.tool === "add_task")).toHaveLength(1);
    expect(holdsText()).toBe(false);
  });

  it("an exact rule does not repeat an unknown result either", async () => {
    app.rules.setOwnerRule("bot", list(ACME), "allow", "create");
    fake.state.add = "lost";
    const r = await agent().run(CREATE);
    expect(r).toMatchObject({ status: "upstream_error", superlist: null });
    expect(fake.calls.filter((c) => c.tool === "add_task")).toHaveLength(1);
  });

  it("a clear refusal gives the approval back, and shows no Superlist text", async () => {
    fake.state.add = "refused";
    const { a, id } = await approved();
    const r = await app.superlist.resume(a.ctx, id);
    expect(r.message).toBe("Superlist did not accept the task. No task was added.");
    expect(JSON.stringify(r) + auditText()).not.toContain("secret upstream text");
    fake.state.add = "ok";
    expect((await app.superlist.resume(a.ctx, id)).superlist?.created).toBeTruthy();
    expect(fake.made).toHaveLength(1);
  });

  it("a changed add_task tool stops the create before it is sent", async () => {
    const { a, id } = await approved();
    fake.state.drop = ["add_task"];
    expect((await app.superlist.resume(a.ctx, id)).superlist).toBeNull();
    expect(app.superlistStatus()).toEqual({ state: "blocked" });
    expect(fake.made).toHaveLength(0);
    fake.state.drop = [];
    expect((await app.superlist.resume(a.ctx, id)).superlist?.created).toBeTruthy();
  });
});

/** Stops the first call of a tool until open() runs. */
function gate(tool: string) {
  let open!: () => void;
  const opened = new Promise<void>((r) => { open = r; });
  const reached = new Promise<void>((hit) => {
    fake.state.onCall = (name) => { if (name !== tool) return; fake.state.onCall = undefined; hit(); return opened; };
  });
  return { open, reached };
}
const OTHER = "00000000-0000-4000-8000-0000000000b2";
/** The sign-in of account B. store() puts it in the place of account A, as another process does. */
async function accountB(expired = false) {
  const other = mkdtempSync(join(tmpdir(), "warden-superlist-b-"));
  try {
    const vault = new SuperlistVault(other);
    fake.state.account = OTHER;
    await connectSuperlist({ mcpUrl: fake.mcpUrl, vault, store: (_credentials, save) => save(), out: () => undefined, openUrl: async (url) => { await fake.approve(url); } });
    const signIn = vault.load()!;
    if (expired) signIn.tokens.expires_at = 0;
    fake.calls.length = 0;
    fake.calledBy.length = 0;
    return { store: () => new SuperlistVault(home).save(signIn) };
  } finally { rmSync(other, { recursive: true, force: true }); }
}

describe("Superlist: a new task in self-hosted Warden does not wait (HAR-125)", () => {
  const start = () => {
    const a = agent();
    // The approver shows forms, and the call must not use it.
    const run = (request: SuperlistRequest, more: Partial<CallContext> = {}) => app.superlist.run({ ...a.ctx, changesWait: false, ...more }, { purpose: PURPOSE }, request);
    return { a, run };
  };

  it("returns the pending request with no form, and a repeated equal task gets the same request", async () => {
    const { a, run } = start();
    const first = await run(CREATE);
    expect(first).toMatchObject({ status: "ok", superlist: null, pending: { request_id: expect.stringMatching(/^req_/) } });
    expect(audit().at(-1)).toMatchObject({ approval_path: "owner", items: [{ outcome: "pending" }] });
    const { request_id } = first.pending!;
    expect((await run(CREATE)).pending!.request_id).toBe(request_id);
    expect((await run({ ...CREATE, title: "Another title" } as SuperlistRequest)).pending!.request_id).not.toBe(request_id);
    expect(a.approver.prompts).toHaveLength(0);
    app.owner.decide(request_id, "allow_once");
    expect((await app.superlist.resume({ ...a.ctx, changesWait: false }, request_id)).superlist?.created).toBeTruthy();
    expect(fake.made).toHaveLength(1);
  });

  it.each(["new", "older"])("a repeated task keeps its %s request, and every owner view shows the list name and the ID", async (age) => {
    const { a, run } = start();
    const id = (await run(CREATE)).pending!.request_id;
    if (age === "older") {
      // Another version stored other words for the same task.
      makeOlder(id, app.owner.show(id).question!.replace(` (${ACME})`, ""));
    }
    const before = stored();
    expect((await run(CREATE)).pending!.request_id).toBe(id);
    expect(stored()).toBe(before);
    const queue = app.owner.list();
    expect(queue).toHaveLength(1);
    const request = app.owner.show(id);
    const visible = (html: string) => html.replace(/<[^>]*>/g, "");
    for (const text of [visible(approvalPage(request, "csrf", clock).html), visible(heroCard(request, "csrf", clock).html), JSON.stringify(queuePreview(queue[0]!)),
      renderApprovalDetail(plainUi(), request).join("\n"), renderApprovals(plainUi(), queue).join("\n")]) {
      expect(text.replace(/[\s│]+/g, " ")).toContain(`“Acme launch” (${ACME})`);
    }
    // A client that waits for the owner opens the form on the same request.
    const approver = new FakeApprover("elicitation", allow);
    expect((await app.superlist.resume({ ...a.ctx, approver }, id)).superlist?.created).toBeTruthy();
    const form = superlistPromptText(approver.prompts[0]!);
    expect(form).toContain(`List: “Acme launch” (${ACME})\n`);
    expect(fake.made).toHaveLength(1);
  });

  it("a repeated task gets a new request when the list has another name now", async () => {
    const { run } = start();
    const id = (await run(CREATE)).pending!.request_id;
    fake.state.titles[ACME] = "Renamed";
    const next = (await run(CREATE)).pending!.request_id;
    expect(next).not.toBe(id);
    expect(app.owner.show(next).question).toContain(`List: “Renamed” (${ACME})\n`);
  });

  it("two equal reads get two requests", async () => {
    const { run } = start();
    const read = async () => (await run({ tool: "superlist_inbox" })).pending!.request_id;
    expect(await read()).not.toBe(await read());
  });

  it("a caller that goes away leaves a pending entry, and its repeated call finds the request", async () => {
    const { run } = start();
    const gone = new AbortController();
    const create = app.pending.create.bind(app.pending);
    vi.spyOn(app.pending, "create").mockImplementationOnce((...args) => { const request = create(...args); gone.abort(); return request; });
    await run(CREATE, { signal: gone.signal }).catch(() => null);
    const [request] = app.owner.list();
    expect(audit().at(-1)).toMatchObject({ tool: "superlist_create_task", status: "ok", note: "caller_gone", request_id: request!.id, items: [{ decision: "ask", outcome: "pending" }] });
    expect((await run(CREATE)).pending!.request_id).toBe(request!.id);
    expect(fake.made).toHaveLength(0);
  });

  it("a caller that lost its authority keeps the failure entry", async () => {
    const { a, run } = start();
    const gone = new AbortController();
    let authorized = true;
    const lost = { signal: gone.signal, isAuthorized: () => authorized };
    const create = app.pending.create.bind(app.pending);
    vi.spyOn(app.pending, "create").mockImplementationOnce((...args) => { const request = create(...args); authorized = false; gone.abort(); return request; });
    const before = audit().length;
    await expect(run(CREATE, lost)).rejects.toThrow();
    const [request] = app.owner.list();
    const failed = { status: "not_available", note: "operation_failed", items: [] };
    expect(audit()).toHaveLength(before + 1);
    expect(audit().at(-1)).toMatchObject({ tool: "superlist_create_task", request_id: request!.id, ...failed });
    await expect(app.superlist.resume({ ...a.ctx, changesWait: false, ...lost }, request!.id)).rejects.toThrow();
    expect(audit()).toHaveLength(before + 2);
    expect(audit().at(-1)).toMatchObject({ tool: "check_request", ...failed });
    expect(fake.made).toHaveLength(0);
  });
});

describe("Superlist: what changes during a call (review 3)", () => {
  const waiting = async (request = CREATE) => { const a = agent("bot", { mode: "owner" }); return { a, id: (await a.run(request)).pending!.request_id }; };
  const state = (id: string) => app.pending.get(id)!.items[0]!.state;

  it.each(["refused", "429"] as const)("B1: after a refusal (%s), a request that only a rule approved asks the owner again", async (mode) => {
    const { a, id } = await waiting();
    const rule = app.rules.setOwnerRule("bot", list(ACME), "allow", "create");
    fake.state.add = mode;
    expect((await app.superlist.resume(a.ctx, id)).superlist).toBeNull();
    expect(state(id)).toBe("pending");
    app.rules.remove(rule.id);
    fake.state.add = "ok";
    expect((await app.superlist.resume(a.ctx, id)).pending).not.toBeNull();
    expect(fake.made).toHaveLength(0);
    // The owner can still answer it.
    app.owner.decide(id, "allow_once");
    expect((await app.superlist.resume(a.ctx, id)).superlist?.created).toBeTruthy();
    expect(fake.made).toHaveLength(1);
  });

  it("B1: after a refusal, the owner's own approval stays, also when a rule allowed the task too", async () => {
    const { a, id } = await waiting();
    app.owner.decide(id, "allow_once");
    const rule = app.rules.setOwnerRule("bot", list(ACME), "allow", "create");
    fake.state.add = "refused";
    await app.superlist.resume(a.ctx, id);
    app.rules.remove(rule.id);
    expect(state(id)).toBe("approved_once");
    fake.state.add = "ok";
    expect((await app.superlist.resume(a.ctx, id)).superlist?.created).toBeTruthy();
  });

  it.each([false, true])("B2: an account that arrives between the last check and the token gets no task (its token is expired: %s)", async (expired) => {
    const { a, id } = await waiting({ tool: "superlist_create_task", title: TITLE });
    app.owner.decide(id, "allow_once");
    const b = await accountB(expired);
    const create = SuperlistSource.prototype.create;
    const swap = vi.spyOn(SuperlistSource.prototype, "create").mockImplementation(function (this: SuperlistSource, call, connection, sending) {
      return create.call(this, call, connection, () => { sending(); b.store(); });
    });
    const r = await app.superlist.resume(a.ctx, id);
    swap.mockRestore();
    expect(r.superlist).toBeNull();
    expect(r.message).toContain("No task was added");
    expect(fake.made).toHaveLength(0);
    expect(fake.calledBy).not.toContain(OTHER);
    // Warden knows that it sent nothing. The request of the old account closes.
    expect(app.db.prepare("SELECT state FROM write_executions").all()).toEqual([{ state: "failed_before_send" }]);
    expect(state(id)).toBe("denied");
    expect(holdsText()).toBe(false);
  });

  it("B2: an account that arrives while Superlist refuses the token gets no task from the retry", async () => {
    app.rules.setOwnerRule("bot", INBOX, "allow", "create");
    const b = await accountB();
    fake.state.add = "401";
    // A retry would find a server that takes the task.
    const first = vi.fn();
    fake.state.onAdd = () => { if (first.mock.calls.length) fake.state.add = "ok"; else b.store(); first(); };
    expect((await agent().run({ tool: "superlist_create_task", title: TITLE })).superlist).toBeNull();
    expect(first).toHaveBeenCalledTimes(1);
    expect(fake.made).toHaveLength(0);
    expect(app.db.prepare("SELECT state FROM write_executions").all()).toEqual([{ state: "failed_before_send" }]);
    // The sign-in of account B is not marked as expired.
    expect(new SuperlistVault(home).load()!.tokens.expires_at).toBeGreaterThan(Date.now());
  });

  it("B2: a read never continues in another account", async () => {
    app.rules.setOwnerRule("bot", "superlist:*", "allow");
    app.rules.setOwnerRule("bot", list(HOME), "ask");
    const b = await accountB();
    fake.state.onCall = () => { fake.state.onCall = undefined; b.store(); };
    const r = await agent().run({ tool: "superlist_get_list", list_uuid: ACME });
    expect(r).toMatchObject({ superlist: null, pending: null });
    expect(audit().at(-1)).toMatchObject({ note: "connection_changed" });
    expect(fake.calledBy).toHaveLength(1);
    expect(fake.calledBy).not.toContain(OTHER);
  });

  it("B2: a read stops when its sign-in is lost between two lists, and does not count the list above as unknown", async () => {
    app.rules.setOwnerRule("bot", "superlist:*", "allow");
    app.rules.setOwnerRule("bot", list(HOME), "allow");
    fake.refreshTokens.clear();
    fake.state.onCall = () => { fake.state.onCall = undefined; new SuperlistVault(home).invalidate(); };
    expect((await agent().run({ tool: "superlist_get_list", list_uuid: ACME })).superlist).toBeNull();
    expect(audit().at(-1)).toMatchObject({ note: "needs_reconnect" });
  });

  it("B2: a lost sign-in at the send is not an unknown result", async () => {
    const { a, id } = await waiting({ tool: "superlist_create_task", title: TITLE });
    app.owner.decide(id, "allow_once");
    fake.refreshTokens.clear();
    const create = SuperlistSource.prototype.create;
    const swap = vi.spyOn(SuperlistSource.prototype, "create").mockImplementation(function (this: SuperlistSource, call, connection, sending) {
      return create.call(this, call, connection, () => { sending(); new SuperlistVault(home).invalidate(); });
    });
    expect((await app.superlist.resume(a.ctx, id)).message).not.toContain("Do not submit it again");
    swap.mockRestore();
    expect(audit().at(-1)).toMatchObject({ note: "needs_reconnect" });
    expect(state(id)).toBe("approved_once");
    expect(fake.made).toHaveLength(0);
  });

  it.each(["form", "owner"] as const)("B3: a list that moves under a denied list during a read approval (%s) stays closed", async (by) => {
    app.rules.setOwnerRule("*", list(HOME), "deny");
    const read: SuperlistRequest = { tool: "superlist_get_list", list_uuid: ACME };
    const move = () => { fake.state.parents[ACME] = HOME; };
    let r;
    if (by === "form") r = await agent("bot", { approver: new FakeApprover("elicitation", (p) => { move(); return allow(p); }) }).run(read);
    else {
      const a = agent("bot", { approver: new FakeApprover("elicitation", (p) => { move(); app.owner.decide(p.requestId, "allow_once"); return { kind: "pending" }; }) });
      r = await a.run(read);
    }
    expect(r).toMatchObject({ status: "not_available", superlist: null, pending: null });
    expect(JSON.stringify(r)).not.toContain("Send the brief");
    expect(audit().at(-1)!.items.at(-1)).toMatchObject({ decision: "deny", outcome: "denied" });
  });

  it("B3: a list that leaves the denied list during the approval opens nothing either", async () => {
    app.rules.setOwnerRule("*", list(CLIENTS), "deny");
    const approver = new FakeApprover("elicitation", (p) => { fake.state.parents[ACME] = null; return allow(p); });
    const r = await agent("bot", { approver }).run({ tool: "superlist_list_lists" });
    expect(r.superlist?.lists?.map((l) => l.uuid)).toEqual([HOME]);
    expect(r.superlist).toMatchObject({ withheld: true, total: null });
  });

  it.each([
    ["the list names", { tool: "superlist_list_lists" }, HOME],
    ["a search", { tool: "superlist_search", query: "me" }, HOME],
    ["the lists inside a list", { tool: "superlist_get_list", list_uuid: CLIENTS }, ACME],
  ] as Array<[string, SuperlistRequest, string]>)("M1: a new allow rule during the approval of %s opens no row that was held back", async (_name, request, held) => {
    const rule = app.rules.setOwnerRule("bot", list(held), "deny");
    const approver = new FakeApprover("elicitation", (p) => { app.rules.remove(rule.id); app.rules.setOwnerRule("bot", list(held), "allow"); return allow(p); });
    const r = await agent("bot", { approver }).run(request);
    expect(approver.prompts).toHaveLength(1);
    expect(r.superlist).toMatchObject({ withheld: true });
    expect(JSON.stringify(r)).not.toContain(held);
  });

  it.each(["lost", "ok"] as const)("M2: a late call learns the result of the first one (%s), not to submit again, also when the list got another name", async (mode) => {
    const { a, id } = await waiting();
    app.owner.decide(id, "allow_once");
    fake.state.add = mode;
    fake.state.onAdd = () => { fake.state.titles[ACME] = "Public board"; };
    const late = gate("get_list");
    const second = app.superlist.resume(a.ctx, id);
    await late.reached;
    await app.superlist.resume(a.ctx, id);
    expect(fake.made).toHaveLength(1);
    late.open();
    const r = await second;
    expect(r.superlist).toBeNull();
    expect(r.message).not.toMatch(/Submit a new/);
    expect(r.message).toMatch(mode === "lost" ? /Do not submit it again/ : /already|done|made/i);
    expect(audit().at(-1)!.write).toMatchObject({ phase: "receipt" });
    expect(fake.made).toHaveLength(1);
  });

  it("M2: a late call whose lookup fails, or whose account is gone, learns the first result too", async () => {
    for (const end of ["lookup", "account"] as const) {
      const a = agent(`bot-${end}`, { mode: "owner" });
      fake.state.add = "ok";
      const id = (await a.run(CREATE)).pending!.request_id;
      app.owner.decide(id, "allow_once");
      fake.state.add = "lost";
      const late = gate("get_list");
      const second = app.superlist.resume(a.ctx, id);
      await late.reached;
      await app.superlist.resume(a.ctx, id);
      if (end === "lookup") delete fake.state.titles[ACME];
      else new SuperlistVault(home).remove();
      late.open();
      expect((await second).message, end).toContain("Do not submit it again");
      fake.state.titles[ACME] = "Acme launch";
    }
  });

  it("M3: a request whose sign-in goes during the second lookup closes, and its text goes", async () => {
    app.rules.setOwnerRule("bot", list(HOME), "deny", "create");
    const { a, id } = await waiting();
    app.owner.decide(id, "allow_once");
    // The lookup reads the list, and then the list above it. The second request finds no sign-in.
    fake.state.onCall = () => { fake.state.onCall = undefined; new SuperlistVault(home).remove(); };
    const r = await app.superlist.resume(a.ctx, id);
    expect(r.message).toContain("connection changed");
    expect(state(id)).toBe("denied");
    expect(holdsText()).toBe(false);
  });

  it("M3: a caller that leaves does not keep the request of a gone sign-in open", async () => {
    app.rules.setOwnerRule("bot", list(HOME), "deny", "create");
    const { a, id } = await waiting();
    const abort = new AbortController();
    fake.state.onCall = () => { fake.state.onCall = undefined; new SuperlistVault(home).remove(); abort.abort(); };
    await expect(app.superlist.resume({ ...a.ctx, signal: abort.signal }, id)).rejects.toThrow();
    expect(state(id)).toBe("denied");
    expect(holdsText()).toBe(false);
  });

  it("M4: the terminal keeps the spaces at the end of a line, which make a Markdown line break", async () => {
    const notes = "First line  \nSecond line";
    const { a, id } = await waiting({ ...CREATE, notes });
    const request = app.owner.list()[0]!;
    expect(request.question).toContain("| First line  \n");
    expect(renderApprovalDetail(plainUi(), request).join("\n")).toContain("| First line  \n");
    expect(approvalPage(request, "csrf", clock).html).toContain("| First line  \n");
    // The words after it are about a task, not about messages.
    const shown = renderApprovalDetail(plainUi(), request).join(" ");
    expect(shown).toContain("this one new task");
    expect(shown).not.toContain("message query");
    app.owner.decide(id, "allow_once");
    await app.superlist.resume(a.ctx, id);
    expect(fake.made[0]!.content).toBe(notes);
  });
});

describe("Superlist: stored task text", () => {
  const open = async () => { const a = agent("bot", { mode: "owner" }); return { a, id: (await a.run(CREATE)).pending!.request_id }; };

  it("is there only while the request is open", async () => {
    await open();
    expect(holdsText()).toBe(true);
    // The item and the audit log never have it.
    expect(JSON.stringify(app.db.prepare("SELECT * FROM pending_items").all())).not.toContain(TITLE);
    expect(auditText()).not.toContain(TITLE);
  });

  it("goes after a deny, a withdrawal and a completed create, and the metadata stays", async () => {
    const denied = await open();
    app.owner.decide(denied.id, "deny");
    expect(holdsText()).toBe(false);
    expect(app.pending.get(denied.id)!.payload!.payload).toMatchObject({ source: "superlist", tool: "superlist_create_task", content: null, args: { count: 1 } });
    const a = denied.a;
    const second = (await a.run(CREATE)).pending!.request_id;
    app.owner.decide(second, "allow_once");
    expect(holdsText()).toBe(true);
    app.owner.withdraw(second);
    expect(holdsText()).toBe(false);
    expect((await app.superlist.resume(a.ctx, second)).superlist).toBeNull();
    const third = (await a.run(CREATE)).pending!.request_id;
    app.owner.decide(third, "allow_once");
    await app.superlist.resume(a.ctx, third);
    expect(holdsText()).toBe(false);
    expect(fake.made).toHaveLength(1);
    // A second call still knows that the work is done.
    expect((await app.superlist.resume(a.ctx, third)).message).toMatch(/already|done|made/i);
    expect(auditText()).not.toContain(TITLE);
  });

  it("goes with a removed integration, also for a removed agent, with one audit entry for each request (review M3)", async () => {
    const { a, id } = await open();
    app.owner.decide(id, "allow_once");
    const waits = (await a.run(CREATE)).pending!.request_id;
    app.agents.remove("bot");
    expect(app.owner.list()).toHaveLength(0);
    // When the audit entry fails, nothing changes and the error goes up.
    const append = vi.spyOn(app.audit, "append").mockImplementation(() => { throw new Error("disk full"); });
    expect(() => app.pending.closeAll("superlist:", "superlist")).toThrow("disk full");
    append.mockRestore();
    expect(app.pending.get(id)!.items[0]!.state).toBe("approved_once");
    expect(holdsText()).toBe(true);
    expect(app.pending.closeAll("superlist:", "superlist")).toBe(2);
    expect(holdsText()).toBe(false);
    for (const closed of [id, waits]) expect(audit().filter((e) => e.note === "integration_reset" && e.request_id === closed)).toHaveLength(1);
    expect(app.pending.closeAll("superlist:", "superlist")).toBe(0);
  });

  it("goes when the request expires and no agent comes back", async () => {
    const { a, id } = await open();
    clock += 1000 * 3_600_000;
    app.pending.sweep();
    expect(holdsText()).toBe(false);
    expect((await app.superlist.resume(a.ctx, id)).message).toContain("expired");
    expect(fake.made).toHaveLength(0);
  });

  it("goes within a minute in the running service, and only the service has the timer", async () => {
    await open();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const stop = sweepFinished(app.pending);
      expect(holdsText()).toBe(true);
      clock += 1000 * 3_600_000;
      vi.advanceTimersByTime(60_000);
      expect(holdsText()).toBe(false);
      stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("goes after a crash during the call, when the result can no longer arrive", async () => {
    const { id } = await open();
    app.owner.decide(id, "allow_once");
    app.pending.claimDelivery(id, [list(ACME)]);
    app.executions.begin({ commandId: "0".repeat(64), requestId: id, agent: "bot", source: "superlist", tool: "superlist_create_task", resource: list(ACME), intentSeq: 1 });
    app.pending.sweep();
    expect(holdsText()).toBe(true); // the call can still be in progress
    clock += 3_600_000;
    app.pending.sweep();
    expect(holdsText()).toBe(false);
  });

  describe("the agent repeats the task in the purpose and the task ID (review 6 M1)", () => {
    const REPEATS = { purpose: `Add this: ${TITLE}`, task_id: `task ${TITLE}` };
    const start = async (o: Parameters<typeof agent>[1] = { mode: "owner" }) => {
      const a = agent("bot", o);
      const r = await app.superlist.run(a.ctx, REPEATS, CREATE);
      return { ctx: a.ctx, r, id: r.pending?.request_id ?? "" };
    };
    const row = (id: string) => app.db.prepare("SELECT purpose, task_id FROM pending_requests WHERE id = ?").get(id);
    /** No stored byte has the text: the request, its items, its write command, and each audit entry. */
    const clean = (id?: string) => {
      expect(stored() + auditText()).not.toContain(TITLE);
      const entries = audit().filter((e) => e.source === "superlist" || (id !== undefined && e.request_id === id));
      expect(entries.length).toBeGreaterThan(0);
      for (const e of entries) expect(e).toMatchObject({ purpose: null, task_id: null });
      if (id !== undefined) expect(row(id)).toEqual({ purpose: "", task_id: null });
      expect(app.audit.verify().ok).toBe(true);
    };

    it("the owner reads them while the request is open, and the audit log never has them", async () => {
      const { id } = await start();
      expect(app.owner.list()[0]).toMatchObject({ id, purpose: REPEATS.purpose, task_id: REPEATS.task_id });
      app.owner.decide(id, "allow_once");
      expect(row(id)).toEqual(REPEATS);
      expect(auditText()).not.toContain(TITLE);
    });

    it.each(["deny", "withdraw", "expire", "disconnect", "disconnect after the approval"])("they go after: %s", async (end) => {
      const { ctx, id } = await start();
      if (end === "withdraw" || end === "disconnect after the approval") app.owner.decide(id, "allow_once");
      if (end === "deny") app.owner.decide(id, "deny");
      else if (end === "withdraw") app.owner.withdraw(id);
      else if (end === "expire") { clock += 1000 * 3_600_000; app.pending.sweep(); }
      else expect(app.pending.closeAll("superlist:", "superlist")).toBe(1);
      clean(id);
      expect((await app.superlist.resume(ctx, id)).superlist).toBeNull();
      expect(fake.made).toHaveLength(0);
      clean(id);
    });

    it("they go after a deny in the chat of the agent", async () => {
      const { ctx, id } = await start({ chat: true });
      await app.superlist.resume(ctx, id, "deny");
      expect(app.pending.get(id)!.items[0]!.state).toBe("denied");
      clean(id);
    });

    it.each(["allow_once", "deny"] as const)("a declined form of a read leaves it for the chat, and they go after the chat answer: %s", async (answer) => {
      const a = agent("bot", { chat: true });
      const ctx = { ...a.ctx, approver: new ElicitationApprover(async () => ({ action: "decline" }), 1000, () => "item", true) };
      const r = await app.superlist.run(ctx, REPEATS, { tool: "superlist_search", query: TITLE });
      const id = r.pending!.request_id;
      expect(app.pending.get(id)!.items[0]!.state).toBe("pending");
      // The agent asks in its chat now, so it needs the words of the request.
      expect(r.pending!.items[0]).toContain(TITLE);
      const end = await app.lifecycle.resume({ ...a.ctx, approver: new FakeApprover("chat") }, id, answer) as { status: string };
      expect(end.status).toBe(answer === "deny" ? "not_available" : "ok");
      expect(app.pending.get(id)!.items[0]!.state).toBe(answer === "deny" ? "denied" : "delivered");
      clean(id);
    });

    it.each(["decline", "accept"] as const)("a form that does not allow a new task denies it, also with chat approval (%s), and they go", async (action) => {
      const a = agent("bot", { chat: true });
      const ctx = { ...a.ctx, approver: new ElicitationApprover(async () => ({ action, content: {} }), 1000, () => "item", true) };
      await app.superlist.run(ctx, REPEATS, CREATE);
      const { id } = app.db.prepare("SELECT id FROM pending_requests").get() as { id: string };
      expect(app.pending.get(id)!.items[0]!.state).toBe("denied");
      expect(fake.made).toHaveLength(0);
      clean(id);
    });

    it("they go after a deny rule closes the request", async () => {
      const { ctx, id } = await start();
      app.rules.setOwnerRule("*", list(ACME), "deny", "create");
      await app.superlist.resume(ctx, id);
      clean(id);
    });

    it.each([["ok", "succeeded"], ["lost", "outcome_unknown"]] as const)("they go after the create (%s), and the claim still stops a second one", async (mode, state) => {
      fake.state.add = mode;
      const { ctx, id } = await start();
      app.owner.decide(id, "allow_once");
      await app.superlist.resume(ctx, id);
      clean(id);
      expect(app.pending.get(id)!.items[0]!.state).toBe("delivered");
      expect(app.executions.forRequest(id)).toMatchObject([{ state }]);
      const calls = upstream().filter((t) => t === "add_task").length;
      await app.superlist.resume(ctx, id);
      expect(upstream().filter((t) => t === "add_task")).toHaveLength(calls);
      const intent = audit().find((e) => e.request_id === id && e.status === "intent");
      expect(intent).toMatchObject({ source: "superlist", args: { count: 1 }, items: [{ resource: list(ACME), outcome: "intent" }, { outcome: "claimed" }] });
      expect(intent!.args).toHaveProperty("call_sha256");
      clean(id);
    });

    it("they stay for the retry after a refusal, and go with it", async () => {
      fake.state.add = "refused";
      const { ctx, id } = await start();
      app.owner.decide(id, "allow_once");
      await app.superlist.resume(ctx, id);
      expect(row(id)).toEqual(REPEATS);
      expect(auditText()).not.toContain(TITLE);
      fake.state.add = "ok";
      await app.superlist.resume(ctx, id);
      expect(fake.made).toHaveLength(1);
      clean(id);
    });

    it("they are not stored for a direct call that a rule allows, for a read or for a call that is not valid", async () => {
      app.rules.setOwnerRule("*", list(ACME), "allow", "create");
      app.rules.setOwnerRule("*", "superlist:*", "allow", "*");
      const { ctx, r } = await start();
      expect(r.superlist?.created).toBeTruthy();
      expect((await app.superlist.run(ctx, REPEATS, { tool: "superlist_search", query: TITLE })).status).toBe("ok");
      await app.superlist.run(ctx, REPEATS, { tool: "superlist_get_list", list_uuid: TITLE });
      expect(app.db.prepare("SELECT id FROM pending_requests").all()).toEqual([]);
      expect(audit().filter((e) => e.source === "superlist")).toHaveLength(4);
      clean();
    });
  });

  it("the query of a search and the names of a read go too", async () => {
    const a = agent("bot", { mode: "owner" });
    const id = (await a.run({ tool: "superlist_search", query: "confidential merger" })).pending!.request_id;
    expect(stored()).toContain("confidential merger");
    app.owner.decide(id, "allow_once");
    await app.superlist.resume(a.ctx, id);
    expect(stored() + auditText()).not.toContain("confidential merger");
  });
});

describe("Superlist credentials", () => {
  it("never reach an answer, the audit log or the console", async () => {
    const log = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")];
    const a = agent("bot", { approver: new FakeApprover("elicitation", allow) });
    fake.expireAccess(); // a 401, then one refresh
    const r = await a.run({ tool: "superlist_inbox" });
    expect(r.status).toBe("ok");
    fake.expireAccess();
    fake.refreshTokens.clear();
    const lost = await a.run({ tool: "superlist_inbox" });
    expect(lost.superlist).toBeNull();
    const seen = JSON.stringify([r, lost]) + auditText() + stored() + JSON.stringify(log.map((l) => l.mock.calls));
    expect(seen).not.toMatch(/sat-|srt-/);
    for (const l of log) l.mockRestore();
  });

  it("calls only the six upstream tools", async () => {
    app.rules.setOwnerRule("bot", "superlist:*", "allow");
    app.rules.setOwnerRule("bot", INBOX, "allow", "create");
    const a = agent();
    await a.run({ tool: "superlist_list_lists" }); await a.run({ tool: "superlist_get_list", list_uuid: HOME }); await a.run({ tool: "superlist_inbox" });
    await a.run({ tool: "superlist_get_task", task_uuid: T_BULB }); await a.run({ tool: "superlist_search", query: "bulb" }); await a.run({ tool: "superlist_create_task", title: "One" });
    expect([...new Set(upstream())].sort()).toEqual(["add_task", "get_list", "get_lists", "get_task", "inbox", "search"]);
  });
});
