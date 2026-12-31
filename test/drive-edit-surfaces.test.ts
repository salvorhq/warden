import { driveEditPort } from "../src/hosted-entry.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { drivePromptText } from "../src/approvals/elicitation.js";
import type { AuditEntry } from "../src/audit.js";
import { renderApprovalDetail } from "../src/cli/detail-views.js";
import { createUi } from "../src/cli/ui.js";
import type { DriveEditResponse } from "../src/drive/edit-flow.js";
import { DRIVE_READONLY } from "../src/google/oauth.js";
import { buildMcpServer } from "../src/mcp/server.js";
import { HOSTED } from "../src/ports/profile.js";
import { createTenantContext, type AnyTenantContext } from "../src/tenant-context.js";
import { headline } from "../src/web/activity.js";
import { ruleRemoval } from "../src/web/pages/rules.js";
import { RuleChanges, RuleInputError, SELF_HOSTED_WRITES } from "../src/web/rule-changes.js";
import { ruleSentence, verbTable } from "../src/web/words.js";
import { connectGoogle, FakeApprover, makeApp, noGoogleFetch, testConfig } from "./helpers.js";
import { allow, CALLS, file$, FOLDER, folder$, KIM, link, ME, own, P, sam, setup, TOOLS, type Setup } from "./helpers/fake-drive-edit.js";
import { hostedApp, hostedPorts } from "./helpers/hosted-app.js";
import { ownerWeb } from "./helpers/owner-web.js";

async function connect(app: AnyTenantContext, id = "claude-code") {
  const server = buildMcpServer(app, testConfig(), app.agents.get(id)!);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  await Promise.all([server.connect(b), client.connect(a)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}
type Result = { isError?: boolean; structuredContent?: Record<string, unknown>; content: Array<{ text: string }> };
const ARGS = { gdrive_trash_file: {}, gdrive_restore_file: {}, gdrive_copy_file: { folder: folder$("private"), name: "Budget copy" }, gdrive_share_file: { email: KIM, role: "reader" } } as const;

describe("the MCP tools", () => {
  it("make a request, and check_request gives the result in the declared shape", async () => {
    for (const tool of TOOLS) {
      const s = setup({ chat: true });
      const { client, close } = await connect(s.app);
      expect((await client.listTools()).tools.map((t) => t.name)).toContain(tool);
      expect(client.getInstructions()).toContain(tool);
      const r = await client.callTool({ name: tool, arguments: { file: file$(CALLS[tool].file), ...ARGS[tool], ...P } }) as Result;
      expect(r.structuredContent, tool).toMatchObject({ status: "ok", changed: false, pending: { items: ["Google Drive change"] } });
      const request_id = (r.structuredContent!.pending as { request_id: string }).request_id;
      const said = await client.callTool({ name: "approve_request", arguments: { request_id, decision: "allow_once" } }) as Result;
      expect(JSON.stringify(said)).toContain("approve_request cannot approve it");
      expect(s.state(request_id)).toBe("pending");
      s.app.owner.decide(request_id, "allow_once");
      const done = await client.callTool({ name: "check_request", arguments: { request_id } }) as Result;
      expect(done.structuredContent).toMatchObject({ status: "ok", changed: true, file_uri: file$(CALLS[tool].file), new_file_uri: tool === "gdrive_copy_file" ? file$("copy1") : null });
      expect(s.google.writes).toHaveLength(1);
      await close();
    }
  });
  it("the schema takes no owner role", async () => {
    const s = setup();
    const { client, close } = await connect(s.app);
    for (const role of ["owner", "organizer"]) expect((await client.callTool({ name: "gdrive_share_file", arguments: { file: file$("budget"), email: KIM, role, ...P } }) as Result).isError).toBe(true);
    expect(s.google.calls).toHaveLength(0);
    await close();
  });
  it("an account that can only read gets an answer with the command, and no file is read", async () => {
    const s = setup({ scope: DRIVE_READONLY });
    const { client, close } = await connect(s.app);
    for (const tool of TOOLS) expect(JSON.stringify(await client.callTool({ name: tool, arguments: { file: file$("budget"), ...ARGS[tool], ...P } }))).toContain("warden google reconsent work");
    expect(s.google.calls).toHaveLength(0);
    await close();
  });
});

describe("the messages to an MCP client that shows forms", () => {
  const FOLDERS = [["gdrive_trash_file", "finance"], ["gdrive_restore_file", "oldfolder"], ["gdrive_share_file", "finance"]] as const;
  /** Every message from Warden to the client, from the first call to the end of the request. */
  async function talk(tool: typeof TOOLS[number], target: string, blocked: boolean, answer?: "allow_once") {
    const s = setup();
    const inside = { trashed: tool === "gdrive_restore_file" };
    s.google.add("secret", "Secret plans", [target], { mimeType: FOLDER, ...inside });
    s.google.add("salary", "Salary list", ["secret"], inside);
    if (blocked) s.rule(folder$("secret"), "deny");
    const server = buildMcpServer(s.app, testConfig(), s.app.agents.get("claude-code")!);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const sent: unknown[] = [];
    const send = b.send.bind(b);
    b.send = (message, options) => { sent.push(structuredClone(message)); return send(message, options); };
    const client = new Client({ name: "t", version: "1" }, { capabilities: { elicitation: { form: {} } } });
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      if (!answer) return { action: "cancel" as const };
      const fields = Object.keys((request.params as { requestedSchema: { properties: object } }).requestedSchema.properties);
      return { action: "accept" as const, content: Object.fromEntries(fields.map((f) => [f, answer])) };
    });
    await Promise.all([server.connect(b), client.connect(a)]);
    const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args }) as Result).structuredContent!;
    const uri = s.google.files.get(target)!.mimeType === FOLDER ? folder$(target) : file$(target);
    const first = await call(tool, { file: uri, ...ARGS[tool], ...P });
    const id = (first.pending as { request_id: string } | null)?.request_id;
    let owner = "";
    if (id) {
      owner = s.app.owner.show(id).question!;
      for (let i = 0; i < 2; i++) expect(await call("check_request", { request_id: id })).toMatchObject({ changed: false, pending: { request_id: id } });
      s.app.owner.decide(id, "allow_once");
      expect(await call("check_request", { request_id: id })).toMatchObject({ changed: true });
    }
    await client.close(); await server.close();
    const text = JSON.stringify(sent);
    return { s, first, owner, text: id ? text.replaceAll(id, "ID") : text, forms: sent.filter((m) => (m as { method?: string }).method === "elicitation/create").length };
  }
  it.each(FOLDERS)("%s on a folder: no form and no word about blocked items, also on each check_request", async (tool, target) => {
    const [with_, without] = [await talk(tool, target, true), await talk(tool, target, false)];
    expect(with_.owner).toContain("Deny rules cover 2 items in this folder: the folder “Secret plans”, “Salary list”.");
    expect(without.owner).not.toContain("Deny rules");
    for (const { text, forms } of [with_, without]) {
      expect(forms).toBe(0);
      expect(text).not.toMatch(/Secret plans|Salary|gdrive:\w+:(secret|salary)|Deny rules/);
    }
    // The client gets the same messages in the same order.
    expect(with_.text).toBe(without.text);
    expect(with_.s.audits().filter((e) => e.request_id).map((e) => e.approval_path)).not.toContain("elicitation");
  });
  it.each(TOOLS)("%s on a file opens no form either: the owner answers in Warden", async (tool) => {
    const { s, first, forms } = await talk(tool, CALLS[tool].file, false, "allow_once");
    expect(forms).toBe(0);
    expect(first).toMatchObject({ changed: false });
    expect(s.google.writes).toHaveLength(1);
  });
});

describe("a hosted context without the port cannot change a file", () => {
  it("has no flow, no connector and no tool, and it has them only when the root gives the port", async () => {
    const { app } = hostedApp();
    expect(app.driveEdit).toBeNull();
    const opted = createTenantContext({ ...hostedPorts(), driveEdit: driveEditPort(noGoogleFetch) }, { googleFetch: noGoogleFetch, watch: false });
    expect(opted.driveEdit).not.toBeNull();
    expect(opted.lifecycle.connectors().map((c) => c.id)).toContain("gdrive_edit");
    expect(app.lifecycle.connectors().map((c) => c.id)).not.toContain("gdrive_edit");
    app.toolSet.available = () => true;
    app.agents.add("hosted-bot");
    const { client, close } = await connect(app, "hosted-bot");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("gdrive_move_file");
    for (const tool of TOOLS) expect(tools.map((t) => t.name)).not.toContain(tool);
    expect(JSON.stringify(tools.find((t) => t.name === "check_request")!.outputSchema)).not.toContain("new_file_uri");
    expect(client.getInstructions()).not.toContain("gdrive_trash_file");
    await close();
  });
  it("its entry reaches the modules that change a file, only through the port that the root gives", async () => {
    const script = "../scripts/check-hosted-imports.mjs";
    const { hostedSourceFiles } = await import(script) as { hostedSourceFiles: (entries?: string[], o?: { root: string }) => string[] };
    const root = fileURLToPath(new URL("..", import.meta.url));
    const edits = (files: string[]) => files.filter((f) => /^src\/(drive\/edit-|(mcp|runtime)\/drive-edit)/.test(f));
    for (const files of [hostedSourceFiles(undefined, { root }), hostedSourceFiles(["src/app.ts"], { root })]) expect(edits(files)).toEqual(["api", "card", "file", "flow", "policy"].map((name) => `src/drive/edit-${name}.ts`).concat("src/mcp/drive-edit.ts", "src/runtime/drive-edit.ts"));
  }, 60_000);
});

describe("rules in the web app", () => {
  it("self-hosted has a Deny for the trash and no Allow or Ask, and hosted has none", async () => {
    for (const hosted of [false, true]) {
      const app = connectGoogle(makeApp({}, undefined, { googleFetch: noGoogleFetch, ...(hosted ? { ports: { profile: HOSTED } } : {}) }));
      app.agents.add("codex");
      const { admin, close, get } = await ownerWeb(app, hosted);
      try {
        const input = (decision: string, operation: string) => ({ agent: "codex", decision, operation, note: "" }) as never;
        const folder = folder$("finance");
        if (hosted) {
          await admin.rules.create(folder, input("deny", "*"));
          await expect(admin.rules.create(folder, input("deny", "delete"))).rejects.toThrow(/rules can limit changes of this kind/);
          for (const decision of ["allow", "ask", "deny"]) for (const op of ["copy", "restore"]) await expect(admin.rules.create(folder, input(decision, op))).rejects.toThrow("Choose one kind of request, or any.");
        } else {
          for (const target of [folder, file$("budget"), "gdrive:*"]) await admin.rules.create(target, input("deny", "delete"));
          for (const decision of ["allow", "ask"]) await expect(admin.rules.create(folder, input(decision, "delete"))).rejects.toThrow("Warden always asks before an agent moves a Drive file to the trash. Choose Deny.");
          await admin.rules.create(folder, input("allow", "update"));
        }
        const all = await get("/rules");
        expect(all.includes("trash files in")).toBe(!hosted);
        expect(all.includes("Moving Drive files to the trash ·")).toBe(!hosted);
      } finally { close(); app.close(); }
    }
  });
  it("self-hosted has an Allow for a copy and a restore on one folder only, off by default, and hosted shows neither", async () => {
    for (const hosted of [false, true]) {
      const app = connectGoogle(makeApp({}, undefined, { googleFetch: noGoogleFetch, ...(hosted ? { ports: { profile: HOSTED } } : {}) }));
      app.agents.add("codex");
      const { admin, close, get } = await ownerWeb(app, hosted);
      try {
        const input = (decision: string, operation: string) => ({ agent: "codex", decision, operation, note: "" }) as never;
        const form = await get("/rules");
        for (const op of ["copy", "restore"]) expect(form.includes(`<option value="${op}"`), `${hosted} ${op}`).toBe(!hosted);
        if (hosted) { expect(form).not.toContain("Copying"); continue; }
        expect(app.rules.list()).toEqual([]);
        for (const op of ["copy", "restore"]) {
          for (const target of ["gdrive:*", file$("budget")]) await expect(admin.rules.create(target, input("allow", op))).rejects.toThrow("choose one Drive folder");
          await expect(admin.rules.create("notion:page:0123456789abcdef0123456789abcdef", input("deny", op))).rejects.toThrow(RuleInputError);
          await admin.rules.create(folder$("finance"), input("allow", op));
          await admin.rules.create("gdrive:*", input("deny", op));
        }
        const all = await get("/rules");
        expect(all).toContain("Copying Drive files ·");
        expect(all).toContain("Restoring Drive files from the trash ·");
        // The folder is still closed: the opt-in gives no access.
        expect(all).toContain("It needs another rule that gives access to the folder.");
        const rule = app.rules.find("codex", "gdrive:*", "owner", "copy")!;
        expect(await get(`/rules/${rule.id}/edit`)).toContain("copy files into");
        const changes = new RuleChanges(app.db, app.rules, app.audit, undefined, undefined, SELF_HOSTED_WRITES);
        expect(changes.update(rule.id, { agent: "codex", decision: "ask", operation: "copy", note: "" })).toMatchObject({ decision: "ask" });
      } finally { close(); app.close(); }
    }
  });
  it("the removal of a Deny names the opt-in that can take effect", async () => {
    for (const [deny, opens, words] of [["delete", "restore", "restoring files from the trash"], ["create", "copy", "copying files"]] as const) {
      const app = makeApp({}, undefined, { googleFetch: noGoogleFetch });
      app.rules.setOwnerRule("*", "gdrive:*", "allow");
      app.rules.setOwnerRule("*", folder$("finance"), "allow", opens);
      const rule = app.rules.setOwnerRule("*", folder$("work"), "deny", deny);
      const { question } = ruleRemoval(rule, app.rules.list());
      expect(question).toContain(`Without a question: ${words}.`);
      app.close();
    }
  });
  it("the default rule changes refuse the new operation, and the words read naturally", () => {
    const app = makeApp({});
    expect(() => new RuleChanges(app.db, app.rules, app.audit).create("gdrive:*", { agent: "*", decision: "deny", operation: "delete", note: "" })).toThrow(/rules can limit/);
    expect(ruleSentence({ agent: "claude-code", resource: folder$("finance"), operation: "delete", decision: "deny" }, new Map([[folder$("finance"), { name: "Finance", kind: "folder" as const }]]))).toMatch(/^Never let Claude Code trash files in .*“Finance”/);
    expect(verbTable()["deny|delete|0|gdrive"]).toBe("trash files in");
    expect(verbTable(true)["deny|delete|0|gdrive"]).toBeUndefined();
    expect(ruleSentence({ agent: "claude-code", resource: folder$("finance"), operation: "copy", decision: "allow" })).toBe("Always allow Claude Code to copy files into a Drive folder");
    expect(ruleSentence({ agent: "claude-code", resource: folder$("finance"), operation: "restore", decision: "allow" })).toBe("Always allow Claude Code to restore files from the trash in a Drive folder");
    expect(Object.keys(verbTable(true)).filter((key) => /copy|restore/.test(key))).toEqual([]);
    expect(verbTable(true)["deny|move|0|gdrive"]).toBe("move files into or out of");
  });
});

const VIEWS = ["web", "cli", "form"] as const;
/** The rows of one request in the web app, the CLI and the form. */
async function views(s: Setup, run: (approver: FakeApprover) => Promise<DriveEditResponse>) {
  const approver = new FakeApprover("elicitation");
  const r = await run(approver);
  const id = s.idOf(r);
  const { get, close } = await ownerWeb(s.app);
  try {
    const raw = await get(`/approvals/${id}`);
    const plain = raw.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
    const card = /<h2>(File|Folder)<\/h2><div class="exact">.*/s.exec(plain)!;
    const cli = renderApprovalDetail(createUi({ stream: { isTTY: true, write() {} }, columns: 96, env: { NO_COLOR: "1" } }), s.app.owner.show(id)!)
      .map((line) => /^ {13}[│|] (.*)$/.exec(line.replace(/^ {2}Question {3}/, " ".repeat(13)))?.[1]).filter((line) => line !== undefined)
      // The view starts the next part of a wrapped row with two spaces.
      .reduce((all, line) => line.startsWith("  ") ? all + line.slice(2) : `${all}\n${line}`, "");
    const rows = (text: string) => Object.fromEntries(text.split("\n").filter((l) => l.includes(": ")).map((l) => [l.slice(0, l.indexOf(": ")), l.slice(l.indexOf(": ") + 2)]));
    return { r, raw, title: card[1], queue: await get("/approvals"), web: Object.fromEntries([...card[0].matchAll(/<dt>(.*?)<\/dt><dd>(.*?)<\/dd>/gs)].map((m) => [m[1]!, m[2]!])) as Record<string, string>,
      cli: rows(cli) as Record<string, string>, form: (approver.prompts[0] ? rows(drivePromptText(approver.prompts[0])) : null) as Record<string, string> };
  } finally { close(); }
}

describe("the approval in the web app, the CLI and the form", () => {
  const YOU = `Only you, ${ME} (owner)`;
  const ROWS = {
    gdrive_trash_file: { "File name": "“Budget”", Type: "Google Doc", Folder: "“Finance”", Owner: `you, ${ME}`, "Current access": YOU, "After the change": "Google deletes a file in the trash after 30 days. Until then, you can restore it.", "Google account": `${ME} (work)` },
    gdrive_restore_file: { "File name": "“Old plan”", Folder: "“Finance”", Owner: `you, ${ME}`, "Access after the restore": YOU, "Access to the folder “Finance”": YOU, "Google account": `${ME} (work)` },
    gdrive_copy_file: { "File name": "“Budget”", "Name of the copy": "“Budget copy”", "Destination folder": "“Private”, inside “My Drive”", "Access to the destination folder": YOU, "Owner of the destination folder": `you, ${ME}`, "Google account": `${ME} (work)` },
    gdrive_share_file: { "File name": "“Budget”", "Share with": KIM, "New role": "reader, can view", Notification: "Warden asks Google to send an email to this person.", Owner: `you, ${ME}`, "Current access": YOU, "Google account": `${ME} (work)` },
  };
  it.each(TOOLS)("%s: each view shows the same whole change", async (tool) => {
    const s = setup();
    const v = await views(s, (a) => CALLS[tool].run(s, a));
    expect(v.title).toBe("File");
    for (const name of VIEWS) expect(v[name], name).toMatchObject(ROWS[tool]);
    // No rule can cover the request here, and the queue has no approval without the details.
    expect(v.raw).not.toContain("open=add");
    expect(v.queue).toContain("data-deny-only");
    expect(Object.keys(v.web)).not.toContain("Contents");
  });
  it("a folder has a warning about its contents", async () => {
    for (const [tool, id, warning] of [["gdrive_trash_file", "finance", "Everything in this folder goes to the trash with it, also the folders inside it."],
      ["gdrive_restore_file", "oldfolder", "Everything in this folder comes back with it, also the folders inside it. People with access to a file in it can open that file again."],
      ["gdrive_share_file", "finance", "This person gets access to this folder. Files and subfolders normally inherit that access. Some subfolders can restrict access."]] as const) {
      const s = setup();
      const v = await views(s, (a) => CALLS[tool].run(s, a, id));
      expect(v.title).toBe("Folder");
      // A form goes through the agent's app, so a folder has none.
      expect(v.form).toBeNull();
      for (const name of ["web", "cli"] as const) expect(v[name], `${tool} ${name}`).toMatchObject({ Contents: warning, "Folder name": expect.any(String) });
    }
  });
  it("shows everybody with access, the widest access first", async () => {
    const s = setup();
    s.google.access.set("budget", [own, sam, { id: "g", type: "group", role: "commenter", emailAddress: "team@friend.example", displayName: "Team" }, { id: "d", type: "domain", role: "reader", domain: "salvor.example" }, link]);
    const v = await views(s, (a) => CALLS.gdrive_share_file.run(s, a));
    for (const name of VIEWS) {
      const access = v[name]["Current access"]!;
      const at = ["anyone with the link (reader, can view)", "everyone at salvor.example with the link (reader, can view)", "the group “Team” team@friend.example (commenter, can comment)", `you, ${ME} (owner)`, "“Sam Example” sam@friend.example (writer, can edit)"].map((part) => access.indexOf(part));
      expect(at[0], access).toBe(0);
      expect(at).toEqual([...at].sort((a, b) => a - b));
      expect(at).not.toContain(-1);
    }
  });
  it("a copy into a shared folder says who can open the copy, and a share without an email says so", async () => {
    const s = setup();
    const v = await views(s, (a) => s.edit.copyFile(s.ctx(a), { file: file$("budget"), folder: folder$("team"), name: "Copy", ...P }));
    for (const name of VIEWS) expect(v[name]).toMatchObject({ "Who can open the copy": "Everybody with access to the destination folder", "Access to the destination folder": expect.stringContaining("sam@friend.example") });
    const t = setup();
    const w = await views(t, (a) => t.edit.shareFile(t.ctx(a), { file: file$("budget"), email: KIM, role: "writer", send_notification_email: false, ...P }));
    for (const name of VIEWS) expect(w[name]).toMatchObject({ "New role": "writer, can edit", Notification: "Warden asks Google to send no email." });
  });
  it("a name in Google Drive cannot add a row or HTML, and a new name keeps every sign", async () => {
    const s = setup();
    s.google.change("budget", { name: "<b>Bold</b>\nOwner: nobody" });
    s.google.add("odd", "Odd\u202e", ["root0"], { mimeType: FOLDER });
    const name = "A  B 🏳️‍🌈 12\" \u00a0 C";
    const v = await views(s, (a) => s.edit.copyFile(s.ctx(a), { file: file$("budget"), folder: folder$("odd"), name, ...P }));
    expect(v.raw).not.toContain("<b>Bold</b>");
    for (const view of VIEWS) {
      expect(v[view]["Name of the copy"], view).toBe("“A  B 🏳️‍🌈 12\" \\u{00A0} C”");
      expect(v[view].Owner, view).toBe(`you, ${ME}`);
      expect(v[view]["Destination folder"], view).not.toContain("\u202e");
    }
  });
});

describe("the activity page", () => {
  it.each(TOOLS)("%s: the wait, the change and the block have their own words", async (tool) => {
    const s = setup();
    const said = () => s.audits().filter((e) => e.tool === tool).map((e) => headline(e as AuditEntry));
    await CALLS[tool].run(s);
    const verb = { gdrive_trash_file: "move", gdrive_restore_file: "restore", gdrive_copy_file: "copy", gdrive_share_file: "share" }[tool];
    expect(said().join("\n")).toMatch(new RegExp(`wants to ${verb} a file`));
    // The owner answers in the form of the same call.
    await CALLS[tool].run(s, allow());
    const past = { gdrive_trash_file: "moved", gdrive_restore_file: "restored", gdrive_copy_file: "copied", gdrive_share_file: "shared" }[tool];
    expect(said().join("\n")).toMatch(new RegExp(`Claude Code ${past} a file`));
    const t = setup();
    t.rule("gdrive:*", "deny");
    await CALLS[tool].run(t);
    expect(t.audits().map((e) => headline(e as AuditEntry)).join("\n")).toMatch(new RegExp(`tried to ${verb} a file .*was blocked`));
  });
});
