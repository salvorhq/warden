import { describe, expect, it, vi } from "vitest";
import { Call } from "../src/application/lifecycle.js";
import { FILE_UNAVAILABLE } from "../src/drive/edit-flow.js";
import type { RuleOperation } from "../src/messages/types.js";
import { allow, CALLS, FOLDER, file$, folder$, KIM, link, own, P, sam, setup, status, TOOLS, type Setup } from "./helpers/fake-drive-edit.js";

const OPS: RuleOperation[] = ["*", "read", "search", "create", "update", "move", "delete", "copy", "restore"];
/** Every Allow rule that the database can hold, also the ones that the web app refuses. */
const allowAll = (s: Setup) => {
  for (const who of ["claude-code", "*"]) for (const target of ["gdrive:*", ...[...s.google.files.keys()].flatMap((id) => [file$(id), folder$(id)])]) for (const op of OPS) s.rule(target, "allow", op, who);
};
describe("the floor: no rule can allow it", () => {
  const asks = async (s: Setup, run: () => ReturnType<typeof CALLS.gdrive_copy_file.run>) => {
    allowAll(s);
    // A file rule for a change asks (DrivePolicy), so without it only the floor can ask.
    for (const id of s.google.files.keys()) for (const who of ["claude-code", "*"]) s.app.db.prepare("DELETE FROM rules WHERE agent = ? AND resource = ?").run(who, file$(id));
    expect((await run()).pending).not.toBeNull();
    expect(s.google.writes).toHaveLength(0);
  };
  it.each(["gdrive_trash_file", "gdrive_share_file"] as const)("%s always asks", async (tool) => {
    const s = setup();
    await asks(s, () => CALLS[tool].run(s));
  });
  const copy = (s: Setup, dest: string) => s.edit.copyFile(s.ctx(), { file: file$("budget"), folder: folder$(dest), name: "Copy", ...P });
  it("a copy into a folder that others can use asks", async () => {
    const shared: Array<(s: Setup) => string> = [
      () => "team",
      (s) => { s.google.access.set("private", [own, link]); return "private"; },
      (s) => { s.google.access.set("private", [own, { id: "d", type: "domain", role: "reader", domain: "salvor.example" }]); return "private"; },
      // Google says "shared", but the list names nobody else.
      (s) => { s.google.change("private", { shared: true }); return "private"; },
      (s) => { s.google.change("private", { shared: undefined }); return "private"; },
      // A folder above it is shared.
      (s) => { s.google.add("sub", "Sub", ["team"], { mimeType: FOLDER }); return "sub"; },
      // Somebody else owns it.
      (s) => { s.google.add("theirs", "Theirs", ["root0"], { mimeType: FOLDER, ownedByMe: false, owners: [{ emailAddress: sam.emailAddress }] }, [{ ...sam, role: "owner" }, { ...own, role: "writer" }]); return "theirs"; },
    ];
    for (const [n, dest] of shared.entries()) { const s = setup(); const id = dest(s); await asks(s, () => copy(s, id)).catch((e: Error) => { throw new Error(`case ${n}`, { cause: e }); }); }
  });
  it("a restore of something that others can use asks", async () => {
    const shared: Array<(s: Setup) => string> = [
      () => "oldteam",
      (s) => { s.google.access.set("old", [own, link]); return "old"; },
      (s) => { s.google.access.set("finance", [own, sam]); return "old"; },
      (s) => { s.google.change("work", { shared: true }); return "old"; },
      (s) => { s.google.change("old", { shared: undefined }); return "old"; },
      // The list does not show who has access to the files in a folder.
      () => "oldfolder",
    ];
    for (const [n, file] of shared.entries()) { const s = setup(); const id = file(s); await asks(s, () => CALLS.gdrive_restore_file.run(s, undefined, id)).catch((e: Error) => { throw new Error(`case ${n}`, { cause: e }); }); }
  });
});

describe("the opt-in: one exact folder", () => {
  const cases = [["gdrive_restore_file", "finance", "restore"], ["gdrive_copy_file", "private", "copy"]] as const;
  it.each(cases)("%s runs without a question with a rule on %s for %s", async (tool, folder, op) => {
    const s = setup();
    s.rule(folder$(folder), "allow", op);
    expect(await CALLS[tool].run(s)).toMatchObject({ status: "ok", changed: true, pending: null });
    expect(s.google.writes).toHaveLength(1);
    expect(s.execution()).toEqual(["succeeded"]);
  });
  const wider = cases.flatMap(([tool, folder, op]) => ["gdrive:*", folder$("root0"), folder$("work"), folder$(folder), file$(CALLS[tool].file)].map((target) => [tool, target, folder, op] as const));
  it.each(wider)("%s asks with a rule on %s that is not the exact one", async (tool, target, folder, op) => {
    for (const each of OPS) {
      if (target === folder$(folder) && each === op) continue;
      const s = setup();
      s.rule(target, "allow", each);
      // The rule for the change alone would close the folder for reads, and the other way around.
      if (target.startsWith("gdrive:folder:") && each !== "*") s.rule(target, "allow", "*");
      expect((await CALLS[tool].run(s)).changed, `${target} ${each}`).toBe(false);
      expect(s.google.writes, `${target} ${each}`).toHaveLength(0);
    }
  });
  it("a copy asks when the agent cannot read the file without a question", async () => {
    const s = setup();
    s.rule(folder$("private"), "allow", "copy");
    s.rule(folder$("finance"), "ask");
    expect((await CALLS.gdrive_copy_file.run(s)).pending).not.toBeNull();
  });
  it("the rules of an older installation allow no copy and no restore, on any target and for any agent", async () => {
    for (const [tool, folder] of cases) {
      const s = setup();
      for (const who of ["claude-code", "*"]) for (const target of ["gdrive:*", folder$("root0"), folder$("work"), folder$(folder)]) for (const op of ["*", "read", "search", "create", "update", "move"] as const) s.rule(target, "allow", op, who);
      expect((await CALLS[tool].run(s)).pending, tool).not.toBeNull();
      expect(s.google.writes).toHaveLength(0);
    }
  });
  it("one opt-in never allows the other change", async () => {
    for (const [tool, folder, op] of cases) {
      const s = setup();
      s.rule(folder$(folder), "allow", op === "copy" ? "restore" : "copy");
      expect((await CALLS[tool].run(s)).pending, tool).not.toBeNull();
    }
  });
  it("an opt-in gives no access of its own, and it closes nothing for the other Drive tools", async () => {
    for (const [tool, folder, op] of cases) {
      const s = setup({ access: false });
      s.rule(folder$(folder), "allow", op);
      if (tool === "gdrive_copy_file") s.rule(folder$("finance"), "allow");
      expect(await CALLS[tool].run(s), tool).toMatchObject({ status: "not_available", pending: null, message: FILE_UNAVAILABLE });
      const t = setup();
      const read = (id: string) => t.app.drivePolicy.decide({ agent: "claude-code", operation: "read", target: { levels: [[id]] }, purposeFit: 1 }).kind;
      expect(read(folder)).toBe("allow");
      t.rule(folder$(folder), "allow", op);
      expect(read(folder)).toBe("allow");
    }
  });
  it("an Ask rule wins over the opt-in: of the agent, for the same kind of change on the folder, or on the file", async () => {
    for (const [tool, folder, op] of cases) {
      const base = op === "copy" ? "create" : "update";
      for (const act of [(s: Setup) => s.rule(folder$(folder), "ask", op), (s: Setup) => s.rule(folder$(folder), "ask", base), (s: Setup) => s.rule(folder$(folder), "ask", base, "*"), (s: Setup) => s.rule(file$(CALLS[tool].file), "ask")]) {
        const s = setup();
        s.rule(folder$(folder), "allow", op, "*");
        act(s);
        expect((await CALLS[tool].run(s)).pending, tool).not.toBeNull();
        expect(s.google.writes).toHaveLength(0);
      }
      const s = setup();
      s.rule(folder$(folder), "allow", op, "*");
      expect(await CALLS[tool].run(s), tool).toMatchObject({ changed: true });
    }
  });
  it("a purpose that does not fit asks, also with the opt-in", async () => {
    for (const [tool, folder, op] of cases) {
      const s = setup();
      s.rule(folder$(folder), "allow", op);
      const spy = vi.spyOn(Call.prototype, "purpose").mockResolvedValueOnce(0);
      try { expect((await CALLS[tool].run(s)).pending, tool).not.toBeNull(); } finally { spy.mockRestore(); }
      expect(s.google.writes).toHaveLength(0);
    }
  });
  it("stops when somebody gets access, or when the rule goes away, before the write", async () => {
    for (const [tool, folder, op] of cases) for (const act of [
      (s: Setup) => { s.google.access.set(folder, [own, sam]); }, (s: Setup) => { s.rule(folder$(folder), "ask", op); }, (s: Setup) => { s.google.change(tool === "gdrive_restore_file" ? "work" : "root0", { shared: true }); },
    ]) {
      const s = setup();
      s.rule(folder$(folder), "allow", op);
      const spy = vi.spyOn(Call.prototype, "send").mockImplementationOnce(function (this: Call, ...args) { act(s); spy.mockRestore(); return this.send(...args) as never; });
      expect(await CALLS[tool].run(s), tool).toMatchObject({ status: "not_available", changed: false });
      expect(s.google.writes).toHaveLength(0);
      expect(s.execution()).toEqual(["failed_before_send"]);
    }
  });
});

describe("access", () => {
  it.each(TOOLS)("%s: without a rule the agent has no access, and the answer is the one for an unknown file", async (tool) => {
    const s = setup({ access: false });
    const closed = await CALLS[tool].run(s);
    expect(closed).toEqual({ status: "not_available", source: "gdrive", account: null, file_uri: null, new_file_uri: null, changed: false, pending: null, message: FILE_UNAVAILABLE });
    const t = setup();
    expect(await CALLS[tool].run(t, undefined, "missing")).toMatchObject({ status: "not_available", pending: null, message: FILE_UNAVAILABLE });
    expect(s.app.owner.list()).toHaveLength(0);
  });
  it.each(["gdrive_copy_file", "gdrive_share_file"] as const)("%s: an agent that cannot read the file cannot use it", async (tool) => {
    // A Deny, and a folder that is open only for changes.
    for (const act of [(s: Setup) => s.rule(file$("budget"), "deny", "read"), (s: Setup) => s.rule(folder$("finance"), "deny", "read"), (s: Setup) => s.rule("gdrive:*", "deny", "read"), (s: Setup) => s.rule(folder$("finance"), "allow", "update")]) {
      const s = setup();
      act(s);
      expect(await CALLS[tool].run(s, allow())).toMatchObject({ status: "not_available", pending: null, changed: false });
      expect(s.app.owner.list()).toHaveLength(0);
    }
  });
  it("a chain of folders that Google does not show denies the call", async () => {
    for (const tool of TOOLS) {
      const s = setup();
      s.google.files.delete("root0");
      expect(await CALLS[tool].run(s, allow()), tool).toMatchObject({ status: "not_available", message: FILE_UNAVAILABLE });
    }
  });
  it("needs the Drive write scope, and one account that sees the file", async () => {
    const s = setup({ scope: "https://www.googleapis.com/auth/drive.readonly" });
    expect(await CALLS.gdrive_trash_file.run(s)).toMatchObject({ status: "not_available", message: expect.stringContaining("warden google reconsent work") });
    expect(s.google.calls).toHaveLength(0);
  });
});

/** Each target that a Deny can name. Sam owns the file here. */
const denials = (tool: typeof TOOLS[number]): Array<[string, RuleOperation]> => {
  const op = ({ gdrive_trash_file: "delete", gdrive_restore_file: "restore", gdrive_copy_file: "read", gdrive_share_file: "update" } as const)[tool];
  return [[file$(CALLS[tool].file), op], [folder$("finance"), op], [folder$("finance"), "read"], [folder$("work"), "*"], [folder$("root0"), op], ["gdrive:*", op], ["email:work:*", "*"],
    ["email://addr/sam@friend.example", "*"], ["email://domain/friend.example", "read"], ["label:vip", "*"],
    ...(tool === "gdrive_trash_file" ? [[folder$("finance"), "update"]] as Array<[string, RuleOperation]> : []),
    ...(tool === "gdrive_restore_file" ? (["delete", "update", "move"] as const).flatMap((each) => [[file$("old"), each], [folder$("finance"), each], ["gdrive:*", each]] as Array<[string, RuleOperation]>) : []),
    ...(tool === "gdrive_copy_file" ? [[folder$("private"), "create"], [folder$("private"), "copy"], [folder$("finance"), "copy"], ["gdrive:*", "create"], [folder$("private"), "*"], [file$("private"), "*"], [folder$("root0"), "create"]] as Array<[string, RuleOperation]> : []),
    ...(tool === "gdrive_share_file" ? [[`email://addr/${KIM}`, "*"], ["email://domain/partner.example", "*"], ["label:rival", "*"]] as Array<[string, RuleOperation]> : [])];
};
const owned = () => {
  const s = setup();
  for (const id of ["budget", "old"]) {
    s.google.change(id, { ownedByMe: false, shared: true, owners: [{ displayName: "Sam Example", emailAddress: "Sam@Friend.example" }] });
    s.google.access.set(id, [{ ...sam, role: "owner" }, { ...own, role: "writer" }]);
  }
  s.app.labels.add("email://addr/sam@friend.example", "vip");
  s.app.labels.add(`email://addr/${KIM}`, "rival");
  return s;
};
describe("deny rules win", () => {
  it.each(TOOLS.flatMap((tool) => ["claude-code", "*"].map((who) => [tool, who] as const)))("%s: before the approval, no request reaches the owner (rule for %s)", async (tool, who) => {
    expect((await CALLS[tool].run(owned())).pending).not.toBeNull();
    for (const [resource, operation] of denials(tool)) {
      const s = owned();
      s.rule(folder$("finance"), "allow", "update"); s.rule(folder$("finance"), "allow", "*");
      s.rule(resource, "deny", operation, who);
      expect(await CALLS[tool].run(s, allow()), `${resource} ${operation} ${who}`).toMatchObject({ status: "not_available", changed: false, pending: null, account: null, file_uri: null });
      expect(s.google.writes).toHaveLength(0);
      expect(s.app.owner.list()).toHaveLength(0);
      expect(JSON.stringify(s.audits().filter((e) => e.tool === tool))).not.toMatch(/friend\.example|partner\.example/);
    }
  });
  it("a deny on the ID, the account or the new person stops the call before a request to Google", async () => {
    for (const target of [file$("budget"), "email:work:*", "email://domain/partner.example"]) {
      const s = setup();
      s.rule(target, "deny");
      expect(await CALLS.gdrive_share_file.run(s)).toMatchObject({ message: FILE_UNAVAILABLE });
      expect(s.google.calls).toHaveLength(0);
    }
  });
  const moments = TOOLS.flatMap((tool) => (["request", "approval", "read"] as const).map((when) => [tool, when] as const));
  it.each(moments)("%s: a deny that comes after the %s stops the write", async (tool, when) => {
    for (const [resource, operation] of denials(tool)) {
      const s = owned();
      const id = s.idOf(await CALLS[tool].run(s));
      const deny = () => { s.rule(resource, "deny", operation); };
      if (when === "request") deny();
      s.app.owner.decide(id, "allow_once");
      if (when === "approval") deny();
      if (when === "read") s.google.onRead = () => deny();
      expect(await s.check(id), `${resource} ${operation} ${when}`).toMatchObject({ status: "not_available", changed: false });
      expect(s.state(id)).toBe("denied");
      expect(s.google.writes, resource).toHaveLength(0);
    }
  });
  it("a Deny for the trash stops a restore before the approval, before the write and after HTTP 401, also with the opt-in", async () => {
    for (const target of [file$("old"), folder$("finance"), folder$("work"), "gdrive:*"]) for (const who of ["claude-code", "*"]) for (const optIn of [false, true]) {
      const make = () => { const s = setup(); if (optIn) s.rule(folder$("finance"), "allow", "restore"); return s; };
      const what = `${target} ${who} ${optIn}`;
      const before = make();
      before.rule(target, "deny", "delete", who);
      expect(await CALLS.gdrive_restore_file.run(before, allow()), what).toMatchObject({ status: "not_available", changed: false, pending: null });
      expect(before.app.owner.list()).toHaveLength(0);
      expect(before.google.writes).toHaveLength(0);
      for (const retry of [false, true]) {
        const s = make();
        const deny = () => { s.rule(target, "deny", "delete", who); };
        // The Deny comes during the last read before the write, or with the HTTP 401 to the write.
        const spy = vi.spyOn(Call.prototype, "send").mockImplementationOnce(function (this: Call, ...args) {
          if (retry) s.google.nextWrite = [() => { deny(); return status(401)(); }]; else deny();
          spy.mockRestore();
          return this.send(...args) as never;
        });
        expect(await CALLS.gdrive_restore_file.run(s, allow()), `${what} ${retry}`).toMatchObject({ status: "not_available", changed: false, pending: null });
        expect(s.google.writes).toHaveLength(retry ? 1 : 0);
        expect(s.execution()).toEqual(["failed_before_send"]);
        expect(s.google.files.get("old")!.trashed).toBe(true);
      }
    }
  });
  it.each(TOOLS)("%s: a move under a denied folder after the approval stops the write", async (tool) => {
    const s = setup();
    s.google.add("secret", "Secret", ["root0"], { mimeType: FOLDER });
    s.rule(folder$("secret"), "deny");
    const id = s.idOf(await CALLS[tool].run(s));
    s.app.owner.decide(id, "allow_once");
    s.google.change("work", { parents: ["secret"] });
    expect(await s.check(id)).toMatchObject({ status: "not_available", changed: false });
    expect(s.google.writes).toHaveLength(0);
    expect(s.execution()).toEqual(["failed_before_send"]);
    expect(s.state(id)).toBe("denied");
  });
});
