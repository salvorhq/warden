import { describe, expect, it, vi } from "vitest";
import { MAX_CONTENTS_MS, MAX_ITEMS, MAX_LISTS, MAX_SUBFOLDER_READS } from "../src/drive/edit-api.js";
import { FILE_CHANGED } from "../src/drive/edit-flow.js";
import { FakeApprover } from "./helpers.js";
import { allow, CALLS, DOC, file$, FOLDER, folder$, json, KIM, ME, setup, status, type Setup } from "./helpers/fake-drive-edit.js";

const FOLDER_TOOLS = ["gdrive_trash_file", "gdrive_restore_file", "gdrive_share_file"] as const;
type FolderTool = typeof FOLDER_TOOLS[number];
const SECRET = /secret|Secret|salary|Salary|deny rule|blocked/i;
const UNCHECKED = "Warden cannot make this change: it cannot check every item in this folder.";

/** The folder "box" with a plain file, the subfolder "secret" and the file "salary" in it. For a restore, all of it is in the trash. */
function box(tool: FolderTool): Setup {
  const s = setup();
  const bin = tool === "gdrive_restore_file";
  const inside = bin ? { trashed: true, explicitlyTrashed: false } : {};
  s.google.add("box", "Box", ["finance"], { mimeType: FOLDER, ...(bin ? { trashed: true, explicitlyTrashed: true } : {}) });
  s.google.add("plain", "Plain", ["box"], inside);
  s.google.add("secret", "Secret plans", ["box"], { mimeType: FOLDER, ...inside });
  s.google.add("salary", "Salary list", ["secret"], inside);
  return s;
}
const run = (s: Setup, tool: FolderTool, approver?: FakeApprover) => CALLS[tool].run(s, approver, "box");

describe("a deny rule on an item inside the folder", () => {
  const RULES: Array<[string, (s: Setup) => void, string]> = [
    ["a file in a subfolder", (s) => s.rule(file$("salary"), "deny"), "1 item in this folder: “Salary list”."],
    ["a subfolder, with everything in it", (s) => s.rule(folder$("secret"), "deny", "read"), "2 items in this folder: the folder “Secret plans”, “Salary list”."],
    ["all agents", (s) => s.rule(file$("salary"), "deny", "update", "*"), "1 item in this folder: “Salary list”."],
    ["the owner of an item", (s) => { s.google.change("salary", { owners: [{ emailAddress: "Sam@Friend.example" }] }); s.rule("email://domain/friend.example", "deny"); }, "1 item in this folder: “Salary list”."],
  ];
  it.each(FOLDER_TOOLS.flatMap((tool) => RULES.map((r) => [tool, ...r] as const)))("%s: warns the owner about %s, and tells the agent nothing", async (tool, _what, act, words) => {
    const s = box(tool);
    act(s);
    const plain = box(tool);
    const r = await run(s, tool);
    expect(s.rows(r).Warning).toContain(`Deny rules cover ${words}`);
    // The answer is the one of a folder without blocked items.
    const other = await run(plain, tool);
    const same = (x: typeof r) => JSON.stringify(x).replaceAll(x.pending!.request_id, "ID");
    expect(same(r)).toBe(same(other));
    expect(plain.rows(other)).not.toHaveProperty("Warning");
    const done = await s.approve(r);
    expect(done).toMatchObject({ changed: true });
    expect(JSON.stringify([r, done])).not.toMatch(SECRET);
    expect(JSON.stringify(s.audits())).not.toMatch(/Secret|Salary/);
  });
  it("no allow rule skips the question", async () => {
    const s = box("gdrive_restore_file");
    for (const id of ["box", "finance", "work", "secret"]) for (const op of ["restore", "update", "*"] as const) s.rule(folder$(id), "allow", op);
    s.rule(file$("salary"), "deny");
    expect((await run(s, "gdrive_restore_file")).pending).not.toBeNull();
    expect(s.google.writes).toHaveLength(0);
  });
  it("a long list names the first items and counts the others", async () => {
    const s = box("gdrive_trash_file");
    for (let i = 0; i < 30; i++) s.google.add(`s${i}`, `Slip ${String(i).padStart(2, "0")}`, ["secret"]);
    s.rule(folder$("secret"), "deny");
    const warning = s.rows(await run(s, "gdrive_trash_file")).Warning!;
    expect(warning).toContain("Deny rules cover 32 items in this folder: the folder “Secret plans”, “Salary list”, “Slip 00”");
    expect(warning).toContain("“Slip 07” and 22 more.");
    expect(warning).not.toContain("Slip 08");
  });
  it("a file needs no look inside, and a copy never does", async () => {
    for (const tool of ["gdrive_trash_file", "gdrive_copy_file"] as const) {
      const s = setup();
      await CALLS[tool].run(s);
      expect(s.google.calls.some((c) => c.params.q)).toBe(false);
    }
  });
});

describe("the items that Warden checks", () => {
  it.each([
    ["gdrive_trash_file", "It is in the trash already.", "They are all in the trash already.", "2 of them are in the trash already. If you approve, the others go to the trash too."],
    ["gdrive_share_file", "It is in the trash. If you approve, this person can get access to it too.", "They are all in the trash. If you approve, this person can get access to all of them.",
      "2 of them are in the trash. If you approve, this person can get access to all of them."],
  ] as const)("%s also finds the blocked items in a subfolder that is in the trash, and says what happens to them", async (tool, one, all, some) => {
    const bin = () => {
      const s = box(tool);
      s.google.change("secret", { trashed: true, explicitlyTrashed: true });
      s.google.change("salary", { trashed: true });
      return s;
    };
    const a = bin();
    a.rule(file$("salary"), "deny");
    expect(a.rows(await run(a, tool)).Warning).toBe(`Deny rules cover 1 item in this folder: “Salary list”. ${one}`);
    const b = bin();
    b.rule(folder$("secret"), "deny");
    const r = await run(b, tool);
    expect(b.rows(r).Warning).toBe(`Deny rules cover 2 items in this folder: the folder “Secret plans”, “Salary list”. ${all}`);
    expect(await b.approve(r)).toMatchObject({ changed: true });
    const c = bin();
    c.rule(folder$("secret"), "deny"); c.rule(file$("plain"), "deny");
    expect(c.rows(await run(c, tool)).Warning).toBe(`Deny rules cover 3 items in this folder: the folder “Secret plans”, “Plain”, “Salary list”. ${some}`);
  });
  it("a restore looks at the items in the trash and at the others", async () => {
    const s = box("gdrive_restore_file");
    s.google.change("plain", { trashed: false });
    s.rule(file$("plain"), "deny"); s.rule(file$("salary"), "deny");
    expect(s.rows(await run(s, "gdrive_restore_file")).Warning).toContain("2 items in this folder: “Plain”, “Salary list”.");
  });
  it("reads each page", async () => {
    const s = box("gdrive_trash_file");
    s.google.listSize = 1;
    s.google.add("last", "Last", ["box"]);
    s.rule(file$("last"), "deny");
    expect(s.rows(await run(s, "gdrive_trash_file")).Warning).toContain("“Last”");
  });
});

/** Somebody changes the subfolder "secret" between the list of its parent and the read after its own list. The account can still list it. */
const atSecondRead = (s: Setup, fields: Record<string, unknown>) => { s.google.onRead = (path) => { if (path === "secret") s.google.change("secret", fields); }; };
const SAM = [{ displayName: "Sam Example", emailAddress: "sam@friend.example", me: false }];
const CHANGED: Array<[string, (s: Setup) => void]> = [
  ["name", (s) => atSecondRead(s, { name: "Other plans" })],
  ["type", (s) => atSecondRead(s, { mimeType: "application/vnd.google-apps.document" })],
  ["parent", (s) => atSecondRead(s, { parents: ["team"] })],
  ["owner", (s) => atSecondRead(s, { owners: SAM, ownedByMe: false })],
  ["trash state", (s) => atSecondRead(s, { trashed: !s.google.files.get("secret")!.trashed })],
  ["shared drive", (s) => atSecondRead(s, { driveId: "drive1" })],
  ["shared drive (none now)", (s) => { s.google.change("secret", { driveId: "drive1" }); atSecondRead(s, { driveId: undefined }); }],
];
/** The folder itself has these facts in every second read only: the one after the look inside. */
const atTargetReread = (s: Setup, fields: Record<string, unknown>) => {
  let n = 0;
  s.google.onRead = (path) => path === "box" && ++n % 2 === 0 ? json(200, { ...s.google.files.get("box")!, ...fields }) : undefined;
};
const CHANGED_TARGET: Array<[string, (s: Setup) => void]> = [
  ["name", (s) => atTargetReread(s, { name: "Other" })],
  ["type", (s) => atTargetReread(s, { mimeType: DOC })],
  ["parent folder", (s) => atTargetReread(s, { parents: ["private"] })],
  // The address stays the one in the access list. Without that, Warden refuses the folder for another reason.
  ["owner", (s) => atTargetReread(s, { owners: [{ displayName: "Alex Example", emailAddress: ME, me: false }] })],
];
const TROUBLE: Array<[string, (s: Setup) => void]> = [
  ["too many items", (s) => { s.google.listSize = MAX_ITEMS + 1; for (let i = 0; i <= MAX_ITEMS; i++) s.google.add(`n${i}`, "N", ["box"], { trashed: s.google.files.get("box")!.trashed }); }],
  ["too many pages", (s) => { s.google.onRead = (path) => path === "in/box" ? json(200, { files: [], nextPageToken: "again" }) : undefined; }],
  ["folders that are too deep", (s) => { for (let i = 0; i < 60; i++) s.google.add(`d${i}`, "D", [i ? `d${i - 1}` : "box"], { mimeType: FOLDER, trashed: s.google.files.get("box")!.trashed }); }],
  ["a cycle", (s) => { s.google.onRead = (path) => path === "in/secret" ? json(200, { files: [{ ...s.google.files.get("box")!, parents: ["secret"] }] }) : undefined; }],
  ["HTTP 403 in a subfolder", (s) => { s.google.onRead = (path) => path === "in/secret" ? json(403) : undefined; }],
  ["HTTP 503", (s) => { s.google.onRead = (path) => path === "in/box" ? json(503) : undefined; }],
  ["an answer that is not a list", (s) => { s.google.onRead = (path) => path === "in/box" ? json(200, {}) : undefined; }],
  ["a search that Google did not complete", (s) => { s.google.incomplete = true; }],
  ["an item without an owner", (s) => s.google.change("plain", { owners: [] })],
  ["an item without a trash state", (s) => s.google.change("plain", { trashed: undefined })],
  ["an item without a name", (s) => s.google.change("plain", { name: undefined })],
  ["an item that is in a folder outside too", (s) => s.google.change("plain", { parents: ["box", "team"] })],
  ["the folder itself, which the account cannot list", (s) => s.google.can("box", "canListChildren", false)],
  ["the folder itself, and Google does not say if the account can list it", (s) => s.google.can("box", "canListChildren", undefined)],
  ["a subfolder that the account cannot list", (s) => s.google.can("secret", "canListChildren", false)],
  ["a subfolder, and Google does not say if the account can list it", (s) => s.google.can("secret", "canListChildren", undefined)],
  ["a deeper subfolder that the account cannot list", (s) => { s.google.add("deep", "Deep", ["secret"], { mimeType: FOLDER, trashed: s.google.files.get("box")!.trashed }); s.google.can("deep", "canListChildren", false); }],
  ["the folder itself, which the account cannot list any more after the look inside", (s) => { s.google.onRead = (path) => { if (path === "in/secret") s.google.can("box", "canListChildren", false); }; }],
  ["the folder itself, which the account can list only after the look inside", (s) => { let n = 0; s.google.onRead = (path) => { if (path === "box") s.google.can("box", "canListChildren", ++n > 1); }; }],
  ["a subfolder that the account cannot list any more when Warden lists it", (s) => { s.google.onRead = (path) => { if (path === "in/secret") s.google.can("secret", "canListChildren", false); }; }],
  ["a subfolder that the account cannot list any more after its first page", (s) => {
    s.google.listSize = 1;
    s.google.add("slip", "Slip", ["secret"], { trashed: s.google.files.get("box")!.trashed });
    let n = 0;
    s.google.onRead = (path) => { if (path === "in/secret" && ++n === 2) s.google.can("secret", "canListChildren", false); };
  }],
  ["a deeper subfolder that the account cannot list any more when Warden lists it", (s) => {
    s.google.add("deep", "Deep", ["secret"], { mimeType: FOLDER, trashed: s.google.files.get("box")!.trashed });
    s.google.onRead = (path) => { if (path === "in/deep") s.google.can("deep", "canListChildren", false); };
  }],
  ["a subfolder, and Google does not say after the list if the account can list it", (s) => { s.google.onRead = (path) => { if (path === "secret") s.google.can("secret", "canListChildren", undefined); }; }],
  ...[403, 404, 429, 503].map((code): [string, (s: Setup) => void] => [`HTTP ${code} when Warden reads a subfolder after its list`, (s) => { s.google.onRead = (path) => path === "secret" ? json(code) : undefined; }]),
  ...CHANGED.map(([what, act]): [string, (s: Setup) => void] => [`a subfolder with a changed ${what} when Warden reads it after its list`, act]),
  ...CHANGED_TARGET.map(([what, act]): [string, (s: Setup) => void] => [`the folder itself with a changed ${what} when Warden reads it after the look inside`, act]),
  ["a folder that is inside the folder and above it, because it moved during the check", (s) => {
    // "work" is in "secret" during the look inside. It is above "box" again when Warden follows the chain of folders.
    let n = 0;
    const moved = { ...s.google.files.get("work")!, parents: ["secret"] };
    s.google.onRead = (path) => path === "in/secret" ? json(200, { files: [moved] }) : path === "in/work" ? json(200, { files: [] }) : path === "work" && ++n % 2 ? json(200, moved) : undefined;
  }],
  ["a blocked file listed two times, because it moved between two subfolders. Only the first record is different", (s) => {
    // The last record has the approved facts, so only the two records show the change.
    s.google.add("other", "Other", ["box"], { mimeType: FOLDER, trashed: s.google.files.get("box")!.trashed });
    const { trashed } = s.google.files.get("salary")!;
    s.google.onRead = (path) => {
      if (path === "in/secret") s.google.change("salary", { parents: ["secret"], trashed: !trashed });
      if (path === "in/other") s.google.change("salary", { parents: ["other"], trashed });
    };
  }],
  ["a file listed two times, because it moved to a deeper folder", (s) => { s.google.onRead = (path) => { if (path === "in/secret") s.google.change("plain", { parents: ["secret"] }); }; }],
  ["a file listed two times with the same facts, because it is in two folders inside the folder", (s) => s.google.change("plain", { parents: ["box", "secret"] })],
  ["a file listed two times, on two pages of one list", (s) => {
    let n = 0;
    s.google.onRead = (path) => path === "in/secret" ? json(200, { files: [s.google.files.get("salary")!], ...(++n % 2 ? { nextPageToken: "more" } : {}) }) : undefined;
  }],
  ["the folder itself listed in its own items, as a file", (s) => { s.google.onRead = (path) => path === "in/secret" ? json(200, { files: [{ ...s.google.files.get("box")!, mimeType: DOC, parents: ["secret"] }] }) : undefined; }],
];
describe("a folder that Warden cannot check completely", () => {
  it.each(["gdrive_trash_file", "gdrive_copy_file", "gdrive_share_file"] as const)("%s of a file does not need folders that the account can list", async (tool) => {
    const s = setup();
    for (const id of ["finance", "work", "private"]) s.google.can(id, "canListChildren", false);
    expect(await s.approve(await CALLS[tool].run(s))).toMatchObject({ changed: true });
  });
  it("has limits for the requests", () => { expect(MAX_LISTS).toBe(100); expect(MAX_SUBFOLDER_READS).toBe(100); });
  it("the reads of the subfolders do not use up the list requests", async () => {
    // One list is for the folder itself. "secret" is one of the subfolders. A new request looks inside the folder two times.
    const full = box("gdrive_trash_file");
    for (let i = 0; i < MAX_LISTS - 2; i++) full.google.add(`f${i}`, "F", ["box"], { mimeType: FOLDER });
    expect((await run(full, "gdrive_trash_file")).pending).not.toBeNull();
    expect(full.google.calls.filter((c) => c.params.q)).toHaveLength(2 * MAX_LISTS);
    expect(full.google.calls.filter((c) => /^(f\d+|secret)$/.test(c.path))).toHaveLength(2 * (MAX_LISTS - 1));
    const more = box("gdrive_trash_file");
    for (let i = 0; i < MAX_LISTS - 1; i++) more.google.add(`f${i}`, "F", ["box"], { mimeType: FOLDER });
    expect(await run(more, "gdrive_trash_file")).toMatchObject({ status: "not_available", pending: null, message: expect.stringContaining(UNCHECKED) });
  });
  it("the time limit includes the reads of the subfolders", async () => {
    const real = Date.now;
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      for (const [spent, done] of [[MAX_CONTENTS_MS - 5000, true], [MAX_CONTENTS_MS + 1, false]] as const) {
        let late = 0;
        vi.spyOn(Date, "now").mockImplementation(() => real() + late);
        const s = box("gdrive_trash_file");
        s.google.onRead = (path) => { if (path === "in/secret") { late += spent; timeout.mockClear(); } };
        const r = await run(s, "gdrive_trash_file");
        expect(r.pending !== null).toBe(done);
        expect(s.google.calls.some((c) => c.path === "secret")).toBe(done);
        // The first request after the list is the read of the subfolder. It gets only the time that is left.
        if (done) expect(timeout.mock.calls[0]![0]).toBeLessThanOrEqual(5000);
        else expect(r.message).toContain(UNCHECKED);
      }
    } finally { vi.restoreAllMocks(); }
  });
  it.each(FOLDER_TOOLS.flatMap((tool) => TROUBLE.map((t) => [tool, ...t] as const)))("%s refuses it: %s. Blocked items do not change the answer", async (tool, _what, act) => {
    const answers = [false, true].map(async (blocked) => {
      const s = box(tool);
      if (blocked) s.rule(file$("salary"), "deny");
      act(s);
      const r = await run(s, tool, allow());
      expect(r).toMatchObject({ status: "not_available", changed: false, pending: null, message: expect.stringContaining(UNCHECKED) });
      expect(s.google.writes).toHaveLength(0);
      expect(s.app.owner.list()).toHaveLength(0);
      return JSON.stringify(r);
    });
    const [one, two] = await Promise.all(answers);
    expect(one).toBe(two);
  });
});

/** Changes of the check between the approval and the write. */
const DRIFTS: Array<[string, (s: Setup) => void]> = [
  ["a new deny rule", (s) => s.rule(file$("plain"), "deny")],
  ["a deny rule that is gone", (s) => { s.app.db.prepare("DELETE FROM rules WHERE resource = ?").run(file$("salary")); }],
  ["a blocked item that left", (s) => s.google.change("salary", { parents: ["team"] })],
  ["a blocked item with another trash state", (s) => s.google.change("salary", { trashed: !s.google.files.get("salary")!.trashed })],
  ["a new item in a blocked folder", (s) => s.google.add("new", "New", ["hidden"], { trashed: s.google.files.get("box")!.trashed })],
  ["another blocked item in place of the first", (s) => { s.google.change("salary", { parents: ["team"] }); s.google.add("salary2", "Salary list", ["secret"], { trashed: s.google.files.get("box")!.trashed }); s.rule(file$("salary2"), "deny"); }],
  ...TROUBLE.filter(([what]) => /pages|503|404|cycle|can list|cannot list|changed|listed/.test(what)),
];
describe("the check must be the approved one", () => {
  const start = async (tool: FolderTool) => {
    const s = box(tool);
    s.google.add("hidden", "Hidden", ["box"], { mimeType: FOLDER, trashed: s.google.files.get("box")!.trashed });
    s.rule(file$("salary"), "deny"); s.rule(folder$("hidden"), "deny");
    const id = s.idOf(await run(s, tool));
    s.app.owner.decide(id, "allow_once");
    return { s, id };
  };
  const cases = FOLDER_TOOLS.flatMap((tool) => DRIFTS.map((d) => [tool, ...d] as const));
  it.each(cases)("%s: %s after the approval stops the write and ends the approval", async (tool, _what, act) => {
    const { s, id } = await start(tool);
    act(s);
    expect(await s.check(id)).toMatchObject({ status: "not_available", changed: false, pending: null, message: FILE_CHANGED });
    expect(s.google.writes).toHaveLength(0);
    expect(s.state(id)).toBe("denied");
  });
  it.each(cases)("%s: after HTTP 401, the second try finds %s", async (tool, _what, act) => {
    const { s, id } = await start(tool);
    s.google.nextWrite = [() => { act(s); return json(401); }];
    expect(await s.check(id)).toMatchObject({ status: "not_available", changed: false, pending: null, message: FILE_CHANGED });
    expect(s.google.writes).toHaveLength(1);
    expect(s.state(id)).toBe("denied");
  });
  it.each([
    ["comes back from the trash", { trashed: false, explicitlyTrashed: false }],
    ["gets an owner with a deny rule", { owners: SAM, ownedByMe: false }],
  ].flatMap(([what, fields]) => [false, true].map((retry) => [what, retry ? "after HTTP 401" : "before the first write", fields, retry] as const)))("an empty subfolder in the trash that %s during the check %s ends the approval", async (what, _when, fields, retry) => {
    const s = setup();
    s.google.add("box", "Box", ["finance"], { mimeType: FOLDER });
    s.google.add("secret", "Secret plans", ["box"], { mimeType: FOLDER, trashed: true, explicitlyTrashed: true });
    if (what === "comes back from the trash") s.rule(folder$("secret"), "deny");
    else s.rule("email://domain/friend.example", "deny");
    const id = s.idOf(await run(s, "gdrive_trash_file"));
    s.app.owner.decide(id, "allow_once");
    const act = () => atSecondRead(s, fields as Record<string, unknown>);
    if (retry) s.google.nextWrite = [() => { act(); return json(401); }];
    else act();
    expect(await s.check(id)).toMatchObject({ status: "not_available", changed: false, pending: null, message: FILE_CHANGED });
    expect(s.google.writes).toHaveLength(retry ? 1 : 0);
    expect(s.state(id)).toBe("denied");
  });
  /** The change is over when the check ends, so the last facts are the approved ones. Only the two different records of the folder show it. */
  const BRIEF: Array<[string, FolderTool, Record<string, unknown>, Record<string, unknown> | null]> = [
    ["trash state", "gdrive_trash_file", { trashed: true, explicitlyTrashed: true }, { trashed: false, explicitlyTrashed: false }],
    ["name", "gdrive_trash_file", { name: "Other" }, { name: "Box" }],
    ["owner", "gdrive_share_file", { owners: [{ displayName: "Kim", emailAddress: KIM, me: false }] }, null],
    ["parent folder", "gdrive_restore_file", { parents: ["private"] }, { parents: ["finance"] }],
  ];
  it.each(BRIEF.flatMap(([what, tool, during, after]) => [false, true].map((retry) => [tool, what, retry ? "after HTTP 401" : "before the first write", during, after, retry] as const)))("%s: the %s of the folder itself changes back during the check %s, and that ends the approval", async (tool, what, _when, during, after, retry) => {
    const s = box(tool);
    s.rule(file$("salary"), "deny");
    // The blocked item is in the trash on its own when the owner approves.
    if (what === "trash state") s.google.change("salary", { trashed: true, explicitlyTrashed: true });
    const id = s.idOf(await run(s, tool));
    s.app.owner.decide(id, "allow_once");
    const approved = s.google.files.get("box")!;
    const act = () => {
      s.google.change("box", during);
      if (what === "trash state") s.google.change("salary", { trashed: true, explicitlyTrashed: false });
      let n = 0;
      s.google.onRead = (path) => {
        if (path !== "box" || ++n !== 2) return;
        s.google.change("box", after ?? { owners: approved.owners });
        if (what === "trash state") s.google.change("salary", { trashed: false });
      };
    };
    if (retry) s.google.nextWrite = [() => { act(); return json(401); }];
    else act();
    expect(await s.check(id)).toMatchObject({ status: "not_available", changed: false, pending: null, message: FILE_CHANGED });
    expect(s.google.writes).toHaveLength(retry ? 1 : 0);
    expect(s.state(id)).toBe("denied");
  });
  it.each(FOLDER_TOOLS)("%s: HTTP 401 without a change reads the items again with the new token", async (tool) => {
    const { s, id } = await start(tool);
    s.google.nextWrite = [status(401)];
    const before = s.google.calls.length;
    expect(await s.check(id)).toMatchObject({ changed: true });
    expect(new Set(s.google.calls.slice(before).filter((c) => c.params.q).map((c) => c.token))).toEqual(new Set(["at-work", "at-work-1"]));
  });
  it.each([["a list", "in/secret"], ["the read of a subfolder after its list", "secret"]])("HTTP 401 to %s gets a new token too", async (_what, at) => {
    const s = box("gdrive_trash_file");
    let first = true;
    s.google.onRead = (path) => path === at && first ? (first = false, json(401)) : undefined;
    const r = await run(s, "gdrive_trash_file");
    expect(r.pending).not.toBeNull();
    first = true;
    expect(await s.approve(r)).toMatchObject({ changed: true });
  });
  it("a missing scope gives the same answer for a list and for the read of a subfolder after its list", async () => {
    const [list, read] = await Promise.all(["in/secret", "secret"].map(async (at) => {
      const s = box("gdrive_trash_file");
      s.google.onRead = (path) => path === at ? json(403, { error: { errors: [{ reason: "insufficientPermissions" }] } }) : undefined;
      return run(s, "gdrive_trash_file");
    }));
    expect(read).toEqual(list);
    expect(read).toMatchObject({ changed: false, pending: null });
    expect(read!.message).not.toContain(UNCHECKED);
  });
  it("another item without a deny rule does not end the approval", async () => {
    const { s, id } = await start("gdrive_trash_file");
    s.google.add("more", "More", ["box"]);
    expect(await s.check(id)).toMatchObject({ changed: true });
  });
  it("reads the folder itself after its items, so that its access is the newest fact", async () => {
    const { s, id } = await start("gdrive_share_file");
    const before = s.google.calls.length;
    await s.check(id);
    const calls = s.google.calls.slice(before);
    expect(calls.findIndex((c) => c.path === "box/permissions")).toBeGreaterThan(calls.findLastIndex((c) => c.params.q !== undefined));
  });
});

describe("a copy reads a folder two times when it is above the file and the destination, or is the destination", () => {
  /** Each pass reads the folder two times. The second record has another name. */
  const differ = (s: Setup, folder: string) => {
    let n = 0;
    s.google.onRead = (path) => path === folder && ++n % 2 === 0 ? json(200, { ...s.google.files.get(folder)!, name: "Other" }) : undefined;
  };
  const copy = (s: Setup, dest: string) => s.edit.copyFile(s.ctx(), { file: file$("budget"), folder: folder$(dest), name: "Budget copy", purpose: "Sort the fictional plans" });
  const PLACES = [["the destination itself", "finance", "finance"], ["a folder above both", "sub", "work"]] as const;
  const start = () => { const s = setup(); s.google.add("sub", "Sub", ["work"], { mimeType: FOLDER }); return s; };
  it.each(PLACES)("two different records of %s refuse the request", async (_what, dest, folder) => {
    const s = start();
    differ(s, folder);
    expect(await copy(s, dest)).toMatchObject({ status: "not_available", changed: false, pending: null, message: expect.stringContaining("a folder changed during the check") });
    expect(s.app.owner.list()).toHaveLength(0);
  });
  it.each(PLACES.flatMap((p) => [false, true].map((retry) => [...p, retry] as const)))("two different records of %s end the approval (destination %s, folder %s, after HTTP 401: %s)", async (_what, dest, folder, retry) => {
    const s = start();
    const id = s.idOf(await copy(s, dest));
    s.app.owner.decide(id, "allow_once");
    if (retry) s.google.nextWrite = [() => { differ(s, folder); return json(401); }];
    else differ(s, folder);
    expect(await s.check(id)).toMatchObject({ status: "not_available", changed: false, pending: null, message: FILE_CHANGED });
    expect(s.google.writes).toHaveLength(retry ? 1 : 0);
    expect(s.state(id)).toBe("denied");
  });
  it.each(PLACES)("the same records of %s do not stop the copy", async (_what, dest) => {
    const s = start();
    expect(await s.approve(await copy(s, dest))).toMatchObject({ changed: true });
  });
});
