import { describe, expect, it, vi } from "vitest";
import { Call } from "../src/application/lifecycle.js";
import { ChatApprover } from "../src/approvals/chat.js";
import { FILE_CHANGED } from "../src/drive/edit-flow.js";
import { FakeApprover } from "./helpers.js";
import { allow, CALLS, DOC, limited, published, FOLDER, file$, folder$, json, KIM, link, ME, own, P, sam, setup, status, TOOLS, type Setup } from "./helpers/fake-drive-edit.js";

const NAMES = /Budget|Old plan|Finance|Private|Alex|alex@|kim@/;
const BODY = {
  gdrive_trash_file: { method: "PATCH", path: "budget", body: { trashed: true } },
  gdrive_restore_file: { method: "PATCH", path: "old", body: { trashed: false } },
  gdrive_copy_file: { method: "POST", path: "budget/copy", body: { name: "Budget copy", parents: ["private"] } },
  gdrive_share_file: { method: "POST", path: "budget/permissions", body: { type: "user", role: "reader", emailAddress: KIM } },
} as const;

describe("the write of each tool", () => {
  it.each(TOOLS)("%s waits for the owner, writes one time, and gives no name to the agent", async (tool) => {
    const s = setup();
    const { file, run } = CALLS[tool];
    const first = await run(s);
    expect(first).toMatchObject({ status: "ok", source: "gdrive", account: "work", file_uri: file$(file), new_file_uri: null, changed: false, pending: { items: ["Google Drive change"] } });
    expect(s.google.writes).toHaveLength(0);
    const done = await s.approve(first);
    expect(done).toMatchObject({ status: "ok", changed: true, pending: null, file_uri: file$(file), new_file_uri: tool === "gdrive_copy_file" ? file$("copy1") : null });
    expect(JSON.stringify([first, done])).not.toMatch(NAMES);
    expect(s.google.writes).toHaveLength(1);
    expect(s.google.writes[0]).toMatchObject({ ...BODY[tool], redirect: "error", token: "at-work" });
    expect(s.google.writes[0]!.body).toEqual(BODY[tool].body);
    // No write can reach a shared drive, and no copy takes the default visibility of an organization.
    expect(s.google.writes[0]!.params).not.toHaveProperty("supportsAllDrives");
    expect(s.google.writes[0]!.params.ignoreDefaultVisibility).toBe(tool === "gdrive_copy_file" ? "true" : undefined);
    expect(s.google.writes[0]!.params.sendNotificationEmail).toBe(tool === "gdrive_share_file" ? "true" : undefined);
    expect(s.execution()).toEqual(["succeeded"]);
    // A retry reads the first result.
    expect(await s.check(s.idOf(first))).toMatchObject({ changed: false, message: expect.stringContaining("already") });
    expect(s.google.writes).toHaveLength(1);
    // The audit has an intent and a result, a hash, and no name and no address.
    const entries = s.audits().filter((e) => e.write);
    expect(entries.map((e) => e.write!.phase).sort()).toEqual(["intent", "receipt", "result"]);
    expect(entries.find((e) => e.write!.phase === "result")!.args).toMatchObject({ written: true, content_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(JSON.stringify(s.audits())).not.toMatch(NAMES);
    expect(s.app.audit.verify().ok).toBe(true);
  });
  it("works on a folder for each tool other than copy", async () => {
    for (const [tool, id] of [["gdrive_trash_file", "finance"], ["gdrive_restore_file", "oldfolder"], ["gdrive_share_file", "finance"]] as const) {
      const s = setup();
      const r = await CALLS[tool].run(s, undefined, id);
      expect(r.file_uri).toBe(folder$(id));
      expect(await s.approve(r)).toMatchObject({ changed: true });
    }
  });
  it.each(["reader", "commenter", "writer"] as const)("shares as %s with an email", async (role) => {
    const s = setup();
    expect(await s.approve(await s.edit.shareFile(s.ctx(), { file: file$("budget"), email: "Kim@Partner.example", role, send_notification_email: true, ...P }))).toMatchObject({ changed: true });
    expect(s.google.writes[0]).toMatchObject({ params: { sendNotificationEmail: "true" }, body: { type: "user", role, emailAddress: KIM } });
  });
  it("a share sends an email by default, and none when the agent says so. The approval binds the choice", async () => {
    for (const [given, sent, words] of [[undefined, true, "Warden asks Google to send an email to this person."], [true, true, "Warden asks Google to send an email to this person."], [false, false, "Warden asks Google to send no email."]] as const) {
      const s = setup();
      const r = await s.edit.shareFile(s.ctx(), { file: file$("budget"), email: KIM, role: "reader", ...(given === undefined ? {} : { send_notification_email: given }), ...P });
      expect(s.rows(r).Notification).toBe(words);
      expect(s.app.owner.show(s.idOf(r)).operation!.args).toMatchObject({ notify: sent });
      // A stored choice that is not the approved one does not count.
      const { operation } = s.app.db.prepare("SELECT operation FROM pending_requests").get() as { operation: string };
      s.app.db.prepare("UPDATE pending_requests SET operation = ?").run(operation.replace(`"notify":${sent}`, `"notify":${!sent}`));
      expect(s.app.owner.show(s.idOf(r)).unreadable).toBe(true);
      s.app.db.prepare("UPDATE pending_requests SET operation = ?").run(operation);
      expect(await s.approve(r)).toMatchObject({ changed: true });
      expect(s.google.writes[0]!.params.sendNotificationEmail).toBe(String(sent));
    }
  });
  it("never sends a DELETE request", async () => {
    for (const tool of TOOLS) {
      const s = setup();
      expect(await s.approve(await CALLS[tool].run(s))).toMatchObject({ changed: true });
      expect(s.google.calls.map((c) => c.method)).not.toContain("DELETE");
    }
  });
});

describe("who can approve", () => {
  it.each(TOOLS)("%s: approve_request never approves, but it can deny", async (tool) => {
    const s = setup({ chat: true });
    const r = await CALLS[tool].run(s, new ChatApprover());
    expect(r.pending!.message).not.toContain("approve_request");
    const id = s.idOf(r);
    for (const approver of [new ChatApprover(), undefined]) {
      expect(await s.app.warden.approveRequest(s.ctx(approver), id, "allow_once")).toMatchObject({ changed: false, message: expect.stringContaining("needs the owner's own answer") });
      expect(s.state(id)).toBe("pending");
    }
    await s.app.warden.approveRequest(s.ctx(new ChatApprover()), id, "deny");
    expect(s.state(id)).toBe("denied");
    expect(s.google.writes).toHaveLength(0);
  });
  it.each(TOOLS)("%s: the owner approves in a form, or denies in Warden", async (tool) => {
    const s = setup();
    expect(await CALLS[tool].run(s, allow())).toMatchObject({ changed: true });
    const t = setup();
    const r = await CALLS[tool].run(t);
    t.app.owner.decide(t.idOf(r), "deny");
    expect(await t.check(t.idOf(r))).toMatchObject({ status: "not_available", changed: false });
    expect(t.google.writes).toHaveLength(0);
  });
  it("another agent cannot use the request", async () => {
    const s = setup();
    const r = await CALLS.gdrive_trash_file.run(s);
    s.app.owner.decide(s.idOf(r), "allow_once");
    const { agent } = s.app.agents.add("other", {});
    expect(await s.app.warden.checkRequest({ agent, approver: allow() }, s.idOf(r))).toMatchObject({ status: "not_available" });
    expect(s.google.writes).toHaveLength(0);
  });
});

/** Changes of each fact that the approval shows. */
const drifts = (tool: typeof TOOLS[number]): Array<[string, (s: Setup) => void]> => {
  const id = CALLS[tool].file;
  const capability = { gdrive_trash_file: "canTrash", gdrive_restore_file: "canUntrash", gdrive_copy_file: "canCopy", gdrive_share_file: "canShare" }[tool];
  return [
    ["the name", (s) => s.google.change(id, { name: "Other" })], ["a no-break space in the name", (s) => s.google.change(id, { name: `${s.google.files.get(id)!.name as string}\u00a0` })],
    ["the type", (s) => s.google.change(id, { mimeType: "application/pdf" })], ["the folder", (s) => s.google.change(id, { parents: ["work"] })],
    ["the name of the folder", (s) => s.google.change("finance", { name: "Other" })], ["the owner", (s) => s.google.change(id, { owners: [{ emailAddress: ME, displayName: "New name", me: true }] })],
    ["the trash", (s) => s.google.change(id, { trashed: tool !== "gdrive_restore_file", explicitlyTrashed: tool !== "gdrive_restore_file" })], ["a new person", (s) => { s.google.access.set(id, [own, sam]); }],
    ["a link", (s) => { s.google.access.set(id, [own, link]); }], ["an access list that Google hides", (s) => { s.google.onRead = (path) => path === `${id}/permissions` ? json(403) : undefined; }],
    ["published access", (s) => { s.google.access.set(id, [own, published]); }], ["limited access", (s) => { s.google.access.set(id, [own, limited]); }],
    ["the capability", (s) => s.google.can(id, capability, false)], ["a shared drive", (s) => s.google.change(id, { driveId: "drive1" })], ["a deletion", (s) => { s.google.files.delete(id); }],
    ...(tool === "gdrive_restore_file" ? [["published access to the folder", (s) => { s.google.access.set("finance", [own, published]); }], ["access to the folder", (s) => { s.google.access.set("finance", [own, sam]); }]] as Array<[string, (s: Setup) => void]> : []),
    ...(tool === "gdrive_copy_file" ? [["the name of the destination", (s) => s.google.change("private", { name: "Other" })], ["the place of the destination", (s) => s.google.change("private", { parents: ["work"] })],
      ["published access to the destination", (s) => { s.google.access.set("private", [own, published]); }], ["limited access to the destination", (s) => { s.google.access.set("private", [own, limited]); }],
      ["access to the destination", (s) => { s.google.access.set("private", [own, sam]); }], ["the destination in the trash", (s) => s.google.change("private", { trashed: true })],
      ["the capability of the destination", (s) => s.google.can("private", "canAddChildren", false)], ["a deleted destination", (s) => { s.google.files.delete("private"); }]] as Array<[string, (s: Setup) => void]> : []),
  ];
};
describe("the file must be the approved one", () => {
  const each = TOOLS.flatMap((tool) => drifts(tool).map(([what, act]) => [tool, what, act] as const));
  it.each(each)("%s: a change of %s after the approval stops the write and ends the approval", async (tool, what, act) => {
    const s = setup();
    const id = s.idOf(await CALLS[tool].run(s));
    s.app.owner.decide(id, "allow_once");
    act(s);
    expect(await s.check(id), what).toMatchObject({ status: "not_available", changed: false, pending: null, message: FILE_CHANGED });
    expect(s.google.writes, what).toHaveLength(0);
    expect(s.execution()).toEqual(["failed_before_send"]);
    expect(s.state(id)).toBe("denied");
  });
  const denied = TOOLS.map((tool) => [tool, "the rules (a deny)", (s: Setup) => { s.rule(folder$("work"), "deny"); }] as const);
  it.each([...each, ...denied])("%s: after HTTP 401, the second try reads everything again and finds a change of %s", async (tool, what, act) => {
    const s = setup();
    const id = s.idOf(await CALLS[tool].run(s));
    s.app.owner.decide(id, "allow_once");
    s.google.nextWrite = [() => { act(s); return json(401); }];
    expect(await s.check(id), what).toMatchObject({ status: "not_available", changed: false, pending: null });
    expect(s.google.writes, what).toHaveLength(1);
    expect(s.execution()).toEqual(["failed_before_send"]);
    expect(s.state(id)).toBe("denied");
  });
  it.each(TOOLS)("%s: after HTTP 401 without a change, a new token, new reads and one more try", async (tool) => {
    const s = setup();
    const r = await CALLS[tool].run(s);
    s.google.nextWrite = [status(401)];
    const before = s.google.calls.length;
    expect(await s.approve(r)).toMatchObject({ changed: true });
    const calls = s.google.calls.slice(before);
    const first = calls.findIndex((c) => c.method !== "GET");
    // Each try reads the file, its access list and its folders with its own token.
    const [one, two] = [calls.slice(0, first), calls.slice(first + 1, -1)];
    expect(two.map((c) => c.path).sort()).toEqual(one.map((c) => c.path).sort());
    expect(one.map((c) => c.path)).toEqual(expect.arrayContaining([CALLS[tool].file, `${CALLS[tool].file}/permissions`, "finance", "work", ...(tool === "gdrive_copy_file" ? ["private", "private/permissions"] : []), ...(tool === "gdrive_restore_file" ? ["finance/permissions"] : [])]));
    expect(new Set(one.map((c) => c.token))).toEqual(new Set(["at-work"]));
    expect(new Set(two.map((c) => c.token))).toEqual(new Set(["at-work-1"]));
  });
  it("check_request shows no form for a file that changed, and neither does a change during the purpose check", async () => {
    const s = setup();
    const id = s.idOf(await CALLS.gdrive_share_file.run(s));
    s.google.access.set("budget", [own, sam]);
    const approver = allow();
    expect(await s.check(id, approver)).toMatchObject({ message: FILE_CHANGED, pending: null });
    const t = setup();
    const spy = vi.spyOn(Call.prototype, "purpose").mockImplementationOnce(async () => { t.google.change("budget", { name: "Other" }); return 1; });
    try { expect(await CALLS.gdrive_share_file.run(t, approver)).toMatchObject({ message: FILE_CHANGED, pending: null }); } finally { spy.mockRestore(); }
    expect(approver.prompts).toHaveLength(0);
    expect(t.app.owner.list()).toHaveLength(0);
  });
  it("a new account with the same name cannot use the approval", async () => {
    const s = setup();
    const id = s.idOf(await CALLS.gdrive_trash_file.run(s));
    s.app.owner.decide(id, "allow_once");
    s.app.db.prepare("UPDATE email_accounts SET created_at = '2030-01-01T00:00:00.000Z'").run();
    expect(await s.check(id)).toMatchObject({ status: "not_available", changed: false });
    expect(s.google.writes).toHaveLength(0);
  });
});

describe("the result of the write", () => {
  const lost = () => { throw new TypeError("socket closed"); };
  it.each(TOOLS)("%s: an unknown result is never sent again", async (tool) => {
    for (const answer of [lost, status(500), status(503), () => new Response("no json"), () => json(200, { id: "another" })]) {
      const s = setup();
      const id = s.idOf(await CALLS[tool].run(s));
      s.app.owner.decide(id, "allow_once");
      s.google.nextWrite = [answer];
      expect(await s.check(id)).toMatchObject({ changed: false, new_file_uri: null });
      expect(s.execution()).toEqual(["outcome_unknown"]);
      expect(await s.check(id)).toMatchObject({ changed: false, message: expect.stringContaining("does not know") });
      expect(s.google.writes).toHaveLength(1);
    }
  });
  it.each(TOOLS)("%s: a rate limit gives the approval back, and a refusal ends it", async (tool) => {
    // HTTP 400 to a share with an email is no proof, so it is not in this list for a share.
    for (const [answer, state] of [[status(429), "approved_once"], [status(403, "userRateLimitExceeded"), "approved_once"], [status(403, "insufficientFilePermissions"), "denied"], ...(tool === "gdrive_share_file" ? [] : [[status(400), "denied"] as const]), [status(404), "denied"]] as const) {
      const s = setup();
      const id = s.idOf(await CALLS[tool].run(s));
      s.app.owner.decide(id, "allow_once");
      s.google.nextWrite = [answer];
      expect(await s.check(id)).toMatchObject({ changed: false });
      expect(s.execution()).toEqual(["failed_before_send"]);
      expect(s.state(id)).toBe(state);
      if (state === "approved_once") expect(await s.check(id)).toMatchObject({ changed: true });
    }
  });
  it("HTTP 400 to a share with an email is no proof, because Google can share the file and fail to send the email", async () => {
    const s = setup();
    const r = await s.edit.shareFile(s.ctx(), { file: file$("budget"), email: KIM, role: "reader", send_notification_email: true, ...P });
    s.google.nextWrite = [status(400, "invalidSharingRequest")];
    await s.approve(r);
    expect(s.execution()).toEqual(["outcome_unknown"]);
    const t = setup();
    const q = await t.edit.shareFile(t.ctx(), { file: file$("budget"), email: KIM, role: "reader", send_notification_email: false, ...P });
    t.google.nextWrite = [status(400)];
    await t.approve(q);
    expect(t.execution()).toEqual(["failed_before_send"]);
  });
  it("an answer with another kind of access is no success", async () => {
    for (const answer of [{ type: "group", role: "reader", emailAddress: KIM }, { type: "user", role: "writer", emailAddress: KIM }, { type: "user", role: "reader", emailAddress: "other@partner.example" },
      { type: "user", role: "reader" }, { type: "user", role: "reader", emailAddress: null }, { type: "user", role: "reader", emailAddress: "" }]) {
      const s = setup();
      s.google.nextWrite = [() => json(200, { id: "p", ...answer })];
      expect(await s.approve(await CALLS.gdrive_share_file.run(s))).toMatchObject({ changed: false });
      expect(s.execution()).toEqual(["outcome_unknown"]);
    }
  });
  it("the address in the answer can have other letter sizes", async () => {
    const s = setup();
    s.google.nextWrite = [() => json(200, { id: "p", type: "user", role: "reader", emailAddress: "Kim@Partner.Example" })];
    expect(await s.approve(await CALLS.gdrive_share_file.run(s))).toMatchObject({ changed: true });
  });
  it("a failed read before the write leaves the approval for a retry", async () => {
    const s = setup();
    const id = s.idOf(await CALLS.gdrive_trash_file.run(s));
    s.app.owner.decide(id, "allow_once");
    s.google.onRead = () => json(503);
    expect(await s.check(id)).toMatchObject({ changed: false });
    expect(s.state(id)).toBe("approved_once");
    s.google.onRead = () => undefined;
    expect(await s.check(id)).toMatchObject({ changed: true });
  });
});

describe("the limits of version 1", () => {
  const refused = async (tool: typeof TOOLS[number], act: (s: Setup) => void, reason: string) => {
    const s = setup();
    act(s);
    expect(await CALLS[tool].run(s, allow()), `${tool}: ${reason}`).toMatchObject({ status: "not_available", changed: false, pending: null, message: expect.stringContaining(`Warden cannot make this change: ${reason}`) });
    expect(s.google.writes).toHaveLength(0);
    expect(s.app.owner.list()).toHaveLength(0);
  };
  it.each(TOOLS)("%s refuses a shared drive, a shortcut and an unreadable access list", async (tool) => {
    const id = CALLS[tool].file;
    await refused(tool, (s) => s.google.change(id, { driveId: "drive1" }), "it is in a shared drive");
    await refused(tool, (s) => s.google.change("work", { driveId: "drive1" }), "it is in a shared drive");
    await refused(tool, (s) => s.google.change(id, { mimeType: "application/vnd.google-apps.shortcut" }), "it is a shortcut");
    await refused(tool, (s) => s.google.change(id, { owners: [] }), "Warden cannot read its owner");
    const list = "Warden cannot read the whole list of people with access to it";
    for (const code of [403, 404]) await refused(tool, (s) => { s.google.onRead = (path) => path === `${id}/permissions` ? json(code) : undefined; }, list);
    for (const answer of [{}, { permissions: null }]) await refused(tool, (s) => { s.google.onRead = (path) => path === `${id}/permissions` ? json(200, answer) : undefined; }, list);
    // An entry without a type, a role or an identity, a role that Warden does not know, a list without an owner and a list that is too long.
    for (const entry of [{ id: "x", role: "reader" }, { id: "x", type: "user", emailAddress: "a@b.example" }, { id: "x", type: "user", role: "reader" }, { id: "x", type: "group", role: "reader" }, { id: "x", type: "domain", role: "reader" },
      { id: "x", type: "user", role: "organizer", emailAddress: "a@b.example" }, { type: "anyone", role: "reader" }]) await refused(tool, (s) => { s.google.access.set(id, [own, entry]); }, list);
    await refused(tool, (s) => { s.google.access.set(id, []); }, list);
    await refused(tool, (s) => { s.google.access.set(id, [own, ...Array.from({ length: 200 }, (_, i) => ({ ...sam, id: `s${i}` }))]); }, list);
  });
  const PUBLISHED = "it has published access";
  const LIMITED = "it has limited access: some people can see its details";
  it.each(TOOLS)("%s refuses published access, limited access and a view that Warden does not know", async (tool) => {
    const places = [[CALLS[tool].file, ""], ...(tool === "gdrive_copy_file" ? [["private", " (the destination folder)"]] : []), ...(tool === "gdrive_restore_file" ? [["finance", " (the folder that holds it)"]] : [])] as Array<[string, string]>;
    for (const [id, where] of places) {
      for (const [entry, reason] of [[published, PUBLISHED], [limited, LIMITED], [{ ...sam, view: "other" }, "it has a kind of access that Warden does not know"], [{ ...sam, view: null }, "it has a kind of access that Warden does not know"]] as const) {
        await refused(tool, (s) => { s.google.access.set(id, [own, entry]); }, reason);
        const s = setup();
        s.google.access.set(id, [own, entry]);
        expect((await CALLS[tool].run(s)).message).toContain(`${where}. Tell the owner`);
      }
    }
  });
  it("an opt-in does not skip published or limited access", async () => {
    for (const entry of [published, limited]) {
      await refused("gdrive_copy_file", (s) => { s.rule(folder$("private"), "allow", "copy"); s.google.access.set("private", [own, entry]); }, "it has");
      await refused("gdrive_restore_file", (s) => { s.rule(folder$("finance"), "allow", "restore"); s.google.access.set("finance", [own, entry]); }, "it has");
    }
  });
  it.each(TOOLS)("%s asks for published access on every page of every access list, also after HTTP 401", async (tool) => {
    const s = setup();
    s.google.pageSize = 1;
    const id = CALLS[tool].file;
    s.google.access.set(id, [own, sam]);
    const r = await CALLS[tool].run(s);
    s.google.nextWrite = [status(401)];
    expect(await s.approve(r)).toMatchObject({ changed: true });
    const lists = s.google.calls.filter((c) => c.method === "GET" && c.path.endsWith("/permissions"));
    expect(lists.filter((c) => c.path === `${id}/permissions` && c.params.pageToken).length).toBeGreaterThanOrEqual(3);
    for (const c of lists) expect(c.params.includePermissionsForView, c.path).toBe("published");
    // An entry on the last page counts too.
    await refused(tool, (t) => { t.google.pageSize = 1; t.google.access.set(id, [own, sam, published]); }, PUBLISHED);
  });
  it.each(TOOLS)("%s refuses two owners, and an owner in the access list that is not the owner of the file", async (tool) => {
    const list = "Warden cannot read the whole list of people with access to it";
    const two = "Google gives two different owners for it";
    for (const id of [CALLS[tool].file, ...(tool === "gdrive_copy_file" ? ["private"] : []), ...(tool === "gdrive_restore_file" ? ["finance"] : [])]) {
      await refused(tool, (s) => { s.google.access.set(id, [own, { ...sam, role: "owner" }]); }, list);
      await refused(tool, (s) => { s.google.access.set(id, [{ ...sam, type: "group", role: "owner" }]); }, list);
      await refused(tool, (s) => { s.google.access.set(id, [{ ...sam, role: "owner" }, { ...own, role: "writer" }]); }, two);
    }
    // The same address with other letter sizes is the same owner.
    const s = setup();
    s.google.access.set(CALLS[tool].file, [{ ...own, emailAddress: "Alex@Salvor.example" }]);
    expect((await CALLS[tool].run(s)).pending).not.toBeNull();
  });
  it("reads every page of the access list", async () => {
    const s = setup();
    s.google.pageSize = 2;
    s.google.access.set("budget", [own, ...Array.from({ length: 6 }, (_, i) => ({ ...sam, id: `s${i}`, emailAddress: `guest${i}@friend.example` }))]);
    const access = s.rows(await CALLS.gdrive_share_file.run(s))["Current access"]!;
    for (let i = 0; i < 6; i++) expect(access).toContain(`guest${i}@friend.example`);
  });
  it("checks the state and the capabilities before it asks", async () => {
    await refused("gdrive_trash_file", (s) => s.google.change("budget", { trashed: true }), "it is in the trash already");
    await refused("gdrive_restore_file", (s) => s.google.change("old", { trashed: false }), "it is not in the trash");
    await refused("gdrive_restore_file", (s) => s.google.change("old", { explicitlyTrashed: false }), "a folder above it is in the trash");
    await refused("gdrive_restore_file", (s) => s.google.change("work", { trashed: true }), "a folder above it is in the trash");
    await refused("gdrive_restore_file", (s) => { s.google.access.set("finance", []); }, "Warden cannot read the whole list of people with access to it (the folder that holds it)");
    for (const tool of ["gdrive_copy_file", "gdrive_share_file"] as const) await refused(tool, (s) => s.google.change("budget", { trashed: true }), "it is in the trash");
    for (const [tool, capability, reason] of [["gdrive_trash_file", "canTrash", "move it to the trash"], ["gdrive_restore_file", "canUntrash", "restore it"], ["gdrive_copy_file", "canCopy", "copy it"], ["gdrive_share_file", "canShare", "share it"]] as const) {
      for (const value of [false, undefined]) await refused(tool, (s) => s.google.can(CALLS[tool].file, capability, value), `the owner's Google account cannot ${reason}`);
    }
  });
  it("refuses a folder as the source of a copy, and a bad destination", async () => {
    await refused("gdrive_copy_file", (s) => s.google.change("budget", { mimeType: FOLDER }), "Google Drive cannot copy a folder");
    await refused("gdrive_copy_file", (s) => s.google.change("private", { mimeType: DOC }), "the destination is not a folder");
    await refused("gdrive_copy_file", (s) => s.google.change("private", { mimeType: "application/vnd.google-apps.shortcut" }), "it is a shortcut (the destination folder)");
    await refused("gdrive_copy_file", (s) => s.google.change("private", { driveId: "d" }), "it is in a shared drive (the destination folder)");
    await refused("gdrive_copy_file", (s) => s.google.change("private", { trashed: true }), "it is in the trash (the destination folder)");
    await refused("gdrive_copy_file", (s) => s.google.can("private", "canAddChildren", false), "the owner's Google account cannot add files to the destination folder");
    await refused("gdrive_copy_file", (s) => { s.google.access.set("private", []); }, "Warden cannot read the whole list of people with access to it (the destination folder)");
  });
  it("refuses My Drive itself, and a person who has access already", async () => {
    const s = setup();
    for (const tool of ["gdrive_trash_file", "gdrive_share_file"] as const) expect(await CALLS[tool].run(s, allow(), "root0")).toMatchObject({ pending: null, message: expect.stringContaining("it is My Drive itself") });
    await refused("gdrive_share_file", (t) => { t.google.access.set("budget", [own, { ...sam, emailAddress: "Kim@Partner.example" }]); }, "this person has access already");
    expect(s.google.writes).toHaveLength(0);
  });
});

describe("the input", () => {
  const none = async (run: (s: Setup) => Promise<{ status: string; message: string | null }>, message?: string) => {
    const s = setup();
    expect(await run(s)).toMatchObject({ status: "not_available", pending: null, ...(message ? { message: expect.stringContaining(message) } : {}) });
    expect(s.google.calls).toHaveLength(0);
  };
  it("refuses root and a text that is no uri", async () => {
    for (const file of ["root", " root ", "gdrive:file:root", "gdrive:folder:root", "", "gcal:event:a:b", "https://example.com/file/d/abc", "a b"]) {
      await none((s) => s.edit.trashFile(s.ctx(allow()), { file, ...P }), "Give a uri");
      await none((s) => s.edit.copyFile(s.ctx(allow()), { file: file$("budget"), folder: file, name: "x", ...P }), "Give the uri of the destination folder");
    }
    await none((s) => s.edit.copyFile(s.ctx(allow()), { file: file$("budget"), folder: folder$("budget"), name: "x", ...P }), "not the file itself");
  });
  it("shares with one person only, and never makes an owner", async () => {
    for (const email of ["", "anyone", "partner.example", "@partner.example", `${KIM}, sam@friend.example`, `${KIM} sam@friend.example`, `<${KIM}>`, "Kim <kim@partner.example>", 5]) await none((s) => s.edit.shareFile(s.ctx(allow()), { file: file$("budget"), email: email as string, role: "reader", ...P }), "email");
    for (const role of ["owner", "organizer", "fileOrganizer", "", undefined]) await none((s) => s.edit.shareFile(s.ctx(allow()), { file: file$("budget"), email: KIM, role: role as "reader", ...P }), "cannot make another person the owner");
  });
  it("refuses control and direction signs in the texts of the agent, and names the sign", async () => {
    for (const [sign, code] of [["\n", "U+000A"], ["\t", "U+0009"], ["\r", "U+000D"], ["\0", "U+0000"], ["\u007f", "U+007F"], ["\u0085", "U+0085"], ["\u202e", "U+202E"], ["\u2066", "U+2066"]] as const) {
      for (const text of [`a${sign}b`, `ab${sign}`]) await none((s) => s.edit.copyFile(s.ctx(allow()), { file: file$("budget"), folder: folder$("private"), name: text, ...P }), code);
      await none((s) => s.edit.shareFile(s.ctx(allow()), { file: file$("budget"), email: `${KIM}${sign}`, role: "reader", ...P }), code);
    }
    for (const name of ["", "  ", "x".repeat(256), "\ud800"]) await none((s) => s.edit.copyFile(s.ctx(allow()), { file: file$("budget"), folder: folder$("private"), name, ...P }), "name");
  });
  it("refuses a new name with a space at the start or at the end, and never removes it", async () => {
    for (const name of [" Plan", "Plan ", "\u00a0Plan", "Plan\u00a0", "Plan\u3000"]) await none((s) => s.edit.copyFile(s.ctx(allow()), { file: file$("budget"), folder: folder$("private"), name, ...P }), "Remove the spaces at the start and at the end of the name.");
    for (const name of [" ", "\u00a0"]) await none((s) => s.edit.copyFile(s.ctx(allow()), { file: file$("budget"), folder: folder$("private"), name, ...P }), "not empty");
  });
  it("writes the new name exactly as the approval shows it", async () => {
    for (const [name, shown] of [["Plan  🏳️‍🌈 12\"", "“Plan  🏳️‍🌈 12\"”"], ["A\u00a0B", "“A\\u{00A0}B”"], ["A\u200bB", "“A\\u{200B}B”"], ["C:\\n", "“C:\\\\n”"]] as const) {
      const s = setup();
      const r = await s.edit.copyFile(s.ctx(), { file: file$("budget"), folder: folder$("private"), name, ...P });
      expect(s.rows(r)["Name of the copy"]).toBe(shown);
      expect(await s.approve(r)).toMatchObject({ changed: true });
      expect(s.google.writes[0]!.body!.name).toBe(name);
    }
  });
  it.each(TOOLS)("%s takes a file with any name", async (tool) => {
    for (const name of ["Plan 🎉 👩‍💻", "Plan\u00a02026", "A\u202eB", "A\nOwner: nobody", "“x” \" y"]) {
      const s = setup();
      s.google.change(CALLS[tool].file, { name }); s.google.change("finance", { name });
      const r = await CALLS[tool].run(s);
      const rows = s.rows(r);
      expect(rows.Owner).toBe(`you, ${ME}`);
      if (name.includes("\u00a0")) expect(rows["File name"]).toBe("“Plan 2026”");
      expect(await s.approve(r), name).toMatchObject({ changed: true });
    }
  });
});

describe("several accounts", () => {
  it("the first account that can see the file serves it, and the approval names it", async () => {
    const s = setup({ accounts: ["home", "work"] });
    s.google.fetch = new Proxy(s.google.fetch, {});
    s.google.onRead = (path) => s.google.calls.at(-1)!.token === "at-home" && path.startsWith("budget") ? json(404) : undefined;
    const r = await CALLS.gdrive_share_file.run(s, new FakeApprover("elicitation"));
    expect(r.account).toBe("work");
    expect(s.rows(r)["Google account"]).toBe(`${ME} (work)`);
  });
});
