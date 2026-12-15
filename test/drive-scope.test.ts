import { describe, expect, it } from "vitest";
import { Ancestry, AncestryError, MAX_LOOKUPS } from "../src/drive/ancestry.js";
import { DRIVE, DRIVE_READONLY, GMAIL_READONLY } from "../src/google/oauth.js";
import type { ApiFile } from "../src/drive/api.js";
import { FakeApprover, makeApp } from "./helpers.js";
import { FakeDriveApi, ROOT } from "./helpers/fake-drive.js";

/** no Drive access without an owner rule. A folder rule covers the folder and everything below it. Fictional data only. */
const ALL = `${GMAIL_READONLY} ${DRIVE_READONLY} ${DRIVE}`;
const P = { purpose: "Prepare the owner's budget review" };
const NOW = new Date("2026-10-15T12:00:00Z");
const FOLDER = "application/vnd.google-apps.folder";
const DOC = "application/vnd.google-apps.document";
const ME = { displayName: "Alex Example", emailAddress: "alex@salvor.example", me: true };
const SAM = { displayName: "Sam Example", emailAddress: "sam@partner.example", me: false };

const tree: ApiFile[] = [
  { id: "fldQ4", name: "Q4", mimeType: FOLDER, parents: ["fldFinance"], owners: [ME] },
  { id: "fldDeep", name: "Deep", mimeType: FOLDER, parents: ["fldQ4"], owners: [ME] },
  { id: "docQ4", name: "Q4 plan", mimeType: DOC, parents: ["fldQ4"], owners: [ME] },
  { id: "docDeep", name: "Deep note", mimeType: DOC, parents: ["fldDeep"], owners: [ME] },
  { id: "fldVault", name: "Vault", mimeType: FOLDER, parents: ["fldPrivate"], owners: [ME] },
  { id: "docVault", name: "Vault note", mimeType: DOC, parents: ["fldVault"], owners: [ME] },
  { id: "fldCycA", name: "Cycle A", mimeType: FOLDER, parents: ["fldCycB"], owners: [ME] },
  { id: "fldCycB", name: "Cycle B", mimeType: FOLDER, parents: ["fldCycA"], owners: [ME] },
  { id: "docCyc", name: "Cycle note", mimeType: DOC, parents: ["fldCycA"], owners: [ME] },
  // A folder that Sam shared with the owner: no parent that the owner can see. A subfolder and files inside it.
  { id: "fldSamShared", name: "Sam's folder", mimeType: FOLDER, owners: [SAM] },
  { id: "docInShared", name: "Sam plan", mimeType: DOC, parents: ["fldSamShared"], owners: [SAM] },
  { id: "fldSamSub", name: "Sam sub", mimeType: FOLDER, parents: ["fldSamShared"], owners: [SAM] },
  { id: "docSamDeep", name: "Sam deep", mimeType: DOC, parents: ["fldSamSub"], owners: [ME] },
  // A folder that Sam shared and the owner added to Finance: it has a visible parent, but the owner does not own it.
  { id: "fldSamAdded", name: "Sam added", mimeType: FOLDER, parents: ["fldFinance"], owners: [SAM] },
  { id: "docSamAdded", name: "Sam added note", mimeType: DOC, parents: ["fldSamAdded"], owners: [ME] },
  // A shortcut in Archive that points to a file in the Vault folder under Private.
  { id: "lnkVault", name: "Vault shortcut", mimeType: "application/vnd.google-apps.shortcut", parents: ["fldArchive"], owners: [ME],
    shortcutDetails: { targetId: "docVault", targetMimeType: DOC } },
];

function setup(opts: { allowed?: Array<[string, "allow" | "ask" | "deny", string?]> } = {}) {
  const api = new FakeDriveApi();
  for (const f of tree) api.store.set(f.id, structuredClone(f));
  const app = makeApp({}, () => NOW, { driveApiFor: () => api });
  app.emailAccounts.add("work", "alex@salvor.example", "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: NOW.getTime() + 3_600_000 * 24 * 365, scope: ALL });
  const agent = app.agents.add("claude-code", {}).agent;
  const rule = (resource: string, decision: "allow" | "ask" | "deny", op: "*" | "search" | "read" | "create" | "update" | "move" = "*", who = agent.id) =>
    app.rules.setOwnerRule(who, resource, decision, op);
  for (const [resource, decision, op] of opts.allowed ?? []) rule(resource, decision, (op ?? "*") as "*");
  const approver = () => new FakeApprover("elicitation");
  const ctx = (a: FakeApprover = approver()) => ({ agent: app.agents.get(agent.id)!, approver: a });
  const content = (r: { content: { text: string | null } | null }) => r.content?.text ?? null;
  const read = (file: string, a?: FakeApprover) => app.drive.readFile(ctx(a), { file, ...P });
  const writes = () => api.calls.filter((c) => /^(create|update):/.test(c));
  return { app, api, rule, ctx, read, writes, agent, content };
}
const allowed = (...ids: string[]): Array<[string, "allow"]> => ids.map((id) => [`gdrive:folder:${id}`, "allow"]);
/** A refusal that looks like an unknown ID: no files, no question, no message. */
const refused = (r: { status: string; files: unknown[]; content: unknown; pending: unknown; message: string | null; written?: boolean }) => {
  expect(r.status).toBe("not_available");
  expect(r.files).toEqual([]);
  expect(r.content).toBeNull();
  expect(r.pending).toBeNull();
  expect(r.written ?? false).toBe(false);
};

describe("default: no access without a rule", () => {
  it("read, get, search, list and every write are denied with zero rules, and nothing is asked or sent", async () => {
    const s = setup();
    const a = new FakeApprover("elicitation");
    refused(await s.read("docBudget", a));
    refused(await s.app.drive.getFile(s.ctx(a), { file: "docBudget", ...P }));
    refused(await s.app.drive.search(s.ctx(a), { query: "budget", ...P }));
    refused(await s.app.drive.search(s.ctx(a), { ...P }));
    refused(await s.app.drive.listFolder(s.ctx(a), { ...P }));
    refused(await s.app.drive.listFolder(s.ctx(a), { folder: "gdrive:folder:fldFinance", ...P }));
    refused(await s.app.drive.createFile(s.ctx(a), { name: "Plan", folder: "gdrive:folder:fldFinance", type: "document", ...P }));
    refused(await s.app.drive.uploadFile(s.ctx(a), { name: "a.pdf", folder: "gdrive:folder:fldFinance", mime_type: "application/pdf", data_base64: Buffer.from("%PDF fictional").toString("base64"), ...P }));
    refused(await s.app.drive.updateFile(s.ctx(a), { file: "docBudget", name: "Budget v2", ...P }));
    refused(await s.app.drive.moveFile(s.ctx(a), { file: "docBudget", folder: "gdrive:folder:fldArchive", ...P }));
    expect(a.prompts).toEqual([]);
    expect((s.app.db.prepare("SELECT COUNT(*) AS n FROM pending_requests").get() as { n: number }).n).toBe(0);
    expect(s.api.calls.filter((c) => /^(export|download|list|create|update|generateId)/.test(c))).toEqual([]);
    expect(s.api.updated).toEqual([]);
    const audits = s.app.audit.tail(50).map((t) => t.entry).filter((e) => e.source === "gdrive");
    expect(audits).toHaveLength(10);
    expect(audits.every((e) => e.status === "not_available" && e.items.every((i) => i.outcome === "denied" || i.outcome === "not_returned"))).toBe(true);
  });

  it("a rule for another agent gives this agent nothing", async () => {
    const s = setup();
    s.app.agents.add("codex", {});
    s.rule("gdrive:folder:fldFinance", "allow", "*", "codex");
    refused(await s.read("docBudget"));
  });

  it("a file rule alone gives no access", async () => {
    const s = setup();
    s.rule("gdrive:file:docBudget", "allow", "read");
    refused(await s.read("docBudget"));
  });
});

describe("an allowed folder covers its subfolders", () => {
  it("reads and lists below an allowed folder, at any depth, without a question", async () => {
    const s = setup({ allowed: allowed("fldFinance") });
    const a = new FakeApprover("elicitation");
    expect(s.content(await s.read("docBudget", a))).toContain("Budget 2026");
    expect((await s.read("docDeep", a)).content).not.toBeNull();
    const listed = await s.app.drive.listFolder(s.ctx(a), { folder: "gdrive:folder:fldDeep", ...P });
    expect(listed.files.map((f) => f.id)).toEqual(["docDeep"]);
    expect(a.prompts).toEqual([]);
  });

  it("a file in a nested folder under a non-allowed parent is denied", async () => {
    const s = setup({ allowed: allowed("fldArchive") });
    refused(await s.read("docQ4"));
    refused(await s.read("docDeep"));
    refused(await s.app.drive.listFolder(s.ctx(), { folder: "gdrive:folder:fldDeep", ...P }));
    expect((await s.read("pdfScan")).content).not.toBeNull();
  });

  it("a subfolder that is explicitly allowed under a non-allowed parent is accessible, and its parent is not", async () => {
    const s = setup({ allowed: allowed("fldVault") });
    expect((await s.read("docVault")).content).not.toBeNull();
    expect((await s.app.drive.listFolder(s.ctx(), { folder: "gdrive:folder:fldVault", ...P })).files.map((f) => f.id)).toEqual(["docVault"]);
    refused(await s.read("txtNotes"));
    refused(await s.app.drive.listFolder(s.ctx(), { folder: "gdrive:folder:fldPrivate", ...P }));
  });

  it("the nearest rule decides between allow and ask; a deny anywhere above wins", async () => {
    const s = setup({ allowed: [["gdrive:folder:fldFinance", "allow"], ["gdrive:folder:fldQ4", "ask"]] });
    const a = new FakeApprover("elicitation");
    expect((await s.read("docBudget", a)).content).not.toBeNull();
    expect(a.prompts).toHaveLength(0);
    await s.read("docQ4", a);
    expect(a.prompts).toHaveLength(1);
    s.rule("gdrive:folder:fldFinance", "deny", "*", "*");
    refused(await s.read("docBudget"));
    refused(await s.read("docDeep"));
  });
});

describe("no stale cache: the folders are read again for every call", () => {
  it("a file moved from an allowed folder to a non-allowed folder is denied afterwards, and the reverse", async () => {
    const s = setup({ allowed: allowed("fldFinance") });
    expect((await s.read("docBudget")).content).not.toBeNull();
    // Someone moves the file in Google Drive, outside Warden.
    s.api.store.get("docBudget")!.parents = ["fldPrivate"];
    refused(await s.read("docBudget"));
    s.api.store.get("txtNotes")!.parents = ["fldFinance"];
    expect((await s.read("txtNotes")).content).not.toBeNull();
    // A folder that moves takes its files with it.
    s.api.store.get("fldQ4")!.parents = ["fldPrivate"];
    refused(await s.read("docQ4"));
    s.api.store.get("fldQ4")!.parents = ["fldFinance"];
    expect((await s.read("docQ4")).content).not.toBeNull();
  });

  it("an approved write on a file that moved to a non-allowed folder does not run", async () => {
    const s = setup({ allowed: allowed("fldFinance") });
    const asked = await s.app.drive.updateFile(s.ctx(new FakeApprover("elicitation")), { file: "docBudget", name: "Budget v2", ...P });
    expect(asked.pending).not.toBeNull();
    s.api.store.get("docBudget")!.parents = ["fldPrivate"];
    const again = await s.app.drive.updateFile(s.ctx(new FakeApprover("elicitation", (p) => ({ kind: "answered", answers: { [p.items[0]!.uri]: "allow_once" } }))), { file: "docBudget", name: "Budget v2", ...P });
    refused(again);
    expect(s.writes()).toEqual([]);
  });
});

describe("writes need access to the folders", () => {
  it("create and upload need an allowed target folder", async () => {
    const s = setup({ allowed: allowed("fldFinance") });
    refused(await s.app.drive.createFile(s.ctx(), { name: "Plan", folder: "gdrive:folder:fldPrivate", type: "document", ...P }));
    refused(await s.app.drive.uploadFile(s.ctx(), { name: "a.pdf", folder: "gdrive:folder:fldArchive", mime_type: "application/pdf", data_base64: Buffer.from("%PDF fictional").toString("base64"), ...P }));
    expect(s.writes()).toEqual([]);
    // A subfolder of an allowed folder is fine. The rule is not exact, so Warden still asks.
    const ask = await s.app.drive.createFile(s.ctx(), { name: "Plan", folder: "gdrive:folder:fldDeep", type: "document", ...P });
    expect(ask.pending).not.toBeNull();
    expect(s.writes()).toEqual([]);
  });

  it("an exact create rule on a folder covers its subfolders", async () => {
    const s = setup();
    s.rule("gdrive:folder:fldFinance", "allow", "create");
    const made = await s.app.drive.createFile(s.ctx(), { name: "Plan", folder: "gdrive:folder:fldDeep", type: "document", ...P });
    expect(made.written).toBe(true);
    // The rule is for create only. It gives no read access.
    refused(await s.read("docDeep"));
  });

  it("update needs access to the folders above the file", async () => {
    const s = setup({ allowed: allowed("fldArchive") });
    refused(await s.app.drive.updateFile(s.ctx(), { file: "docQ4", name: "Plan v2", ...P }));
    expect((await s.app.drive.updateFile(s.ctx(), { file: "pdfScan", name: "Scan v2", ...P })).pending).not.toBeNull();
    expect(s.writes()).toEqual([]);
  });

  it("move needs access to both the folder it leaves and the folder it enters", async () => {
    const run = (s: ReturnType<typeof setup>, file: string, to: string) => s.app.drive.moveFile(s.ctx(), { file, folder: `gdrive:folder:${to}`, ...P });
    // Source allowed, destination not.
    const one = setup({ allowed: [["gdrive:folder:fldFinance", "allow", "move"]] });
    refused(await run(one, "docBudget", "fldArchive"));
    // Destination allowed, source not.
    const two = setup({ allowed: [["gdrive:folder:fldArchive", "allow", "move"]] });
    refused(await run(two, "docBudget", "fldArchive"));
    // Both allowed: the exact move rules let it through.
    const both = setup({ allowed: [["gdrive:folder:fldFinance", "allow", "move"], ["gdrive:folder:fldArchive", "allow", "move"]] });
    const moved = await run(both, "docBudget", "fldArchive");
    expect(moved.written).toBe(true);
    expect(both.api.store.get("docBudget")!.parents).toEqual(["fldArchive"]);
    expect([one, two].flatMap((s) => s.api.updated)).toEqual([]);
  });
});

describe("shared with me, search and list", () => {
  it("a shared item with no allowed ancestor is denied, also when other folders are allowed", async () => {
    const s = setup({ allowed: allowed("fldFinance", ROOT) });
    refused(await s.read("docShared"));
    refused(await s.app.drive.getFile(s.ctx(), { file: "docShared", ...P }));
    refused(await s.app.drive.updateFile(s.ctx(), { file: "docShared", name: "x", ...P }));
  });

  it("search keeps only the files below an allowed folder", async () => {
    const s = setup({ allowed: allowed("fldArchive", "fldVault") });
    const a = new FakeApprover("elicitation");
    const r = await s.app.drive.search(s.ctx(a), { ...P });
    expect(r.status).toBe("ok");
    expect(a.prompts).toEqual([]);
    // The allowed folders themselves are in the result too.
    const ids = r.files.map((f) => f.id).sort();
    expect(ids).toEqual(["docVault", "fldArchive", "fldVault", "pdfScan", "sheetTrips"]);
    expect(ids).not.toEqual(expect.arrayContaining(["docBudget", "txtNotes", "docShared", "docQ4"]));
    const named = await s.app.drive.search(s.ctx(a), { query: "budget", ...P });
    expect(named.files).toEqual([]);
    expect(named.status).toBe("ok");
  });

  it("a search with ask rules asks first, then still keeps only the files in scope", async () => {
    const s = setup({ allowed: [["gdrive:folder:fldArchive", "ask"]] });
    const a = new FakeApprover("elicitation");
    expect((await s.app.drive.search(s.ctx(a), { ...P })).pending).not.toBeNull();
    const answered = await s.app.drive.search(s.ctx(new FakeApprover("elicitation", (p) => ({ kind: "answered", answers: { [p.items[0]!.uri]: "allow_once" } }))), { ...P });
    expect(answered.files.map((f) => f.id).sort()).toEqual(["fldArchive", "pdfScan", "sheetTrips"]);
  });

  it("a list never shows a file outside the allowed folders", async () => {
    const s = setup({ allowed: allowed("fldFinance") });
    s.api.store.get("docQ4")!.parents = ["fldFinance", "fldPrivate"];
    s.rule("gdrive:folder:fldPrivate", "deny", "*", "*");
    const finance = await s.app.drive.listFolder(s.ctx(), { folder: "gdrive:folder:fldFinance", ...P });
    expect(finance.files.map((f) => f.id)).not.toContain("docQ4");
    expect(finance.files.map((f) => f.id)).toEqual(expect.arrayContaining(["docBudget", "fldQ4"]));
  });
});

describe("Full Drive access", () => {
  it("a rule on all of Drive gives access to every folder, including shared drives", async () => {
    const s = setup({ allowed: [["gdrive:*", "allow"]] });
    const a = new FakeApprover("elicitation");
    for (const file of ["docBudget", "txtNotes", "docDeep", "docVault", "docTeam", "pdfScan"]) {
      expect((await s.read(file, a)).content, file).not.toBeNull();
    }
    expect((await s.app.drive.search(s.ctx(a), { ...P })).files.length).toBeGreaterThan(5);
    expect((await s.app.drive.listFolder(s.ctx(a), { ...P })).files.length).toBeGreaterThan(0);
    expect(a.prompts).toEqual([]);
  });

  it("is off when the rule is gone, and a write still asks", async () => {
    const s = setup({ allowed: [["gdrive:*", "allow"]] });
    expect((await s.app.drive.updateFile(s.ctx(), { file: "docBudget", name: "Budget v2", ...P })).pending).not.toBeNull();
    s.app.rules.remove(s.app.rules.find(s.agent.id, "gdrive:*", "owner", "*")!.id);
    refused(await s.read("docBudget"));
  });

  it("a shared item with no folder is still reachable under Full Drive access, but it always asks", async () => {
    const s = setup({ allowed: [["gdrive:*", "allow"]] });
    const a = new FakeApprover("elicitation");
    const r = await s.read("docShared", a);
    expect(r.pending).not.toBeNull();
    expect(a.prompts).toHaveLength(1);
  });

  it("a deny on a folder still wins under Full Drive access", async () => {
    const s = setup({ allowed: [["gdrive:*", "allow"], ["gdrive:folder:fldPrivate", "deny"]] });
    refused(await s.read("txtNotes"));
    refused(await s.read("docVault"));
    expect((await s.read("docBudget")).content).not.toBeNull();
  });
});

describe("fail closed", () => {
  it("a parent lookup error denies the call, and the call works again when Drive answers", async () => {
    const s = setup({ allowed: allowed("fldFinance") });
    s.api.failParentsOf.add("fldFinance");
    refused(await s.read("docBudget"));
    refused(await s.app.drive.listFolder(s.ctx(), { folder: "gdrive:folder:fldFinance", ...P }));
    expect(s.api.calls.filter((c) => c.startsWith("export"))).toEqual([]);
    s.api.failParentsOf.clear();
    expect((await s.read("docBudget")).content).not.toBeNull();
  });

  it("an error while Warden checks again after the approval stops the call", async () => {
    const s = setup({ allowed: [["gdrive:folder:fldFinance", "ask"]] });
    const a = new FakeApprover("elicitation", (p) => {
      s.api.failParentsOf.add("fldFinance");
      return { kind: "answered", answers: { [p.items[0]!.uri]: "allow_once" } };
    });
    const r = await s.read("docBudget", a);
    expect(r.content).toBeNull();
    expect(s.api.calls.filter((c) => c.startsWith("export"))).toEqual([]);
  });

  it("a cycle of folders ends; it gives access only through an allowed folder in the cycle", async () => {
    const none = setup({ allowed: allowed("fldFinance") });
    refused(await none.read("docCyc"));
    expect(none.api.parentCalls.length).toBeLessThan(10);
    const inside = setup({ allowed: allowed("fldCycB") });
    expect((await inside.read("docCyc")).content).not.toBeNull();
  });

  it("a very deep chain is denied", async () => {
    const s = setup({ allowed: allowed("fldTop") });
    let parent = "fldTop";
    for (let i = 0; i < 60; i++) {
      s.api.store.set(`fldL${i}`, { id: `fldL${i}`, name: `L${i}`, mimeType: FOLDER, parents: [parent], owners: [ME] });
      parent = `fldL${i}`;
    }
    s.api.store.set("docLow", { id: "docLow", name: "Low", mimeType: DOC, parents: [parent], owners: [ME] });
    s.api.store.set("fldTop", { id: "fldTop", name: "Top", mimeType: FOLDER, parents: [ROOT], owners: [ME] });
    refused(await s.read("docLow"));
  });
});

describe("review fixes", () => {
  it("a deny for any operation wins over an allow for one operation on the same folder", async () => {
    const s = setup({ allowed: [["gdrive:folder:fldFinance", "allow", "read"]] });
    s.rule("gdrive:folder:fldFinance", "deny", "*");
    refused(await s.read("docBudget"));
  });

  it("a folder in the chain that Drive does not show fails closed", async () => {
    const s = setup({ allowed: allowed("fldFinance") });
    s.api.store.get("docBudget")!.parents = ["fldGone"];
    refused(await s.read("docBudget"));
  });

  it("a filtered search page gives no next-page token, so it cannot show hidden matches", async () => {
    const s = setup({ allowed: allowed("fldArchive") });
    const r = await s.app.drive.search(s.ctx(), { limit: 2, ...P });
    expect(r.next_page_token).toBeNull();
  });
});

describe("review fixes, round 2", () => {
  const update = (s: ReturnType<typeof setup>, file: string) => s.app.drive.updateFile(s.ctx(), { file, name: "Renamed", ...P });
  const create = (s: ReturnType<typeof setup>, folder: string) =>
    s.app.drive.createFile(s.ctx(), { name: "New", folder, type: "document", content: "# New", ...P });

  it("a read-only folder under a read-write folder denies writes there; Warden does not walk up to the parent", async () => {
    const s = setup({ allowed: [["gdrive:folder:fldFinance", "allow"], ["gdrive:folder:fldQ4", "allow", "read"]] });
    refused(await update(s, "docQ4"));
    refused(await create(s, "gdrive:folder:fldQ4"));
    // The nearest rule decides also for a folder further down.
    refused(await update(s, "docDeep"));
    expect(s.writes()).toEqual([]);
    expect(s.content(await s.read("docQ4"))).not.toBeNull();
    // The read-write folder above still asks for a write in its own files.
    expect((await update(s, "docBudget")).pending).not.toBeNull();
  });

  it("a read-only rule for all agents closes the folder too, and the agent's own rule comes first", async () => {
    const s = setup({ allowed: [["gdrive:folder:fldFinance", "allow"]] });
    s.rule("gdrive:folder:fldQ4", "allow", "read", "*");
    refused(await update(s, "docQ4"));
    s.rule("gdrive:folder:fldQ4", "allow", "update");
    expect((await update(s, "docQ4")).written).toBe(true);
  });

  it("a Full Drive rule for reads only gives no write access", async () => {
    const s = setup({ allowed: [["gdrive:*", "allow", "read"]] });
    expect(s.content(await s.read("docBudget"))).not.toBeNull();
    refused(await update(s, "docBudget"));
  });

  it("a file with a parent ID that is not valid fails closed, also next to an allowed folder", async () => {
    const s = setup({ allowed: allowed("fldFinance") });
    s.api.store.get("docBudget")!.parents = ["fldFinance", "bad/../id"];
    refused(await s.read("docBudget"));
    s.api.store.get("fldQ4")!.parents = ["fldFinance", "not valid"];
    refused(await s.read("docQ4"));
    expect(s.api.calls.filter((c) => c.startsWith("export"))).toEqual([]);
  });

  it("Full Drive access always asks for a file inside a shared-with-me folder, at any depth", async () => {
    const s = setup({ allowed: [["gdrive:*", "allow"]] });
    for (const file of ["docInShared", "docSamDeep"]) {
      const a = new FakeApprover("elicitation");
      const r = await s.read(file, a);
      expect(r.pending, file).not.toBeNull();
      expect(r.content).toBeNull();
      expect(a.prompts).toHaveLength(1);
    }
    // The shared folder itself asks for a list. The owner's own files do not ask.
    expect((await s.app.drive.listFolder(s.ctx(), { folder: "gdrive:folder:fldSamShared", ...P })).pending).not.toBeNull();
    expect(s.content(await s.read("docBudget"))).not.toBeNull();
  });

  it("a shared folder that the owner added under an allowed folder still asks; a search leaves its files out", async () => {
    const s = setup({ allowed: allowed("fldFinance") });
    expect((await s.read("docSamAdded")).pending).not.toBeNull();
    const r = await s.app.drive.listFolder(s.ctx(), { folder: "gdrive:folder:fldSamAdded", ...P });
    expect(r.pending).not.toBeNull();
    const found = await s.app.drive.search(s.ctx(), { query: "Sam", ...P });
    expect(found.files.map((f) => f.id)).not.toContain("docSamAdded");
    // Files in a shared drive are not "shared with me".
    const team = setup({ allowed: [["gdrive:*", "allow"]] });
    expect(team.content(await team.read("docTeam"))).not.toBeNull();
  });

  it("the 'root' alias resolves to the real My Drive ID, and rules on that ID decide", async () => {
    const s = setup({ allowed: allowed(ROOT) });
    const list = await s.app.drive.listFolder(s.ctx(), { folder: "root", ...P });
    expect(list.files.map((f) => f.id)).toContain("fldFinance");
    s.rule(`gdrive:folder:${ROOT}`, "allow", "create");
    expect((await create(s, "root")).written).toBe(true);
    expect(s.api.created.at(-1)!.meta.parents).toEqual([ROOT]);
    // A deny on the real root ID stops the alias too.
    s.rule(`gdrive:folder:${ROOT}`, "deny", "*", "*");
    refused(await s.app.drive.listFolder(s.ctx(), { folder: "root", ...P }));
    // A rule on the alias itself names no real folder, so it gives nothing.
    const alias = setup({ allowed: [["gdrive:folder:root", "allow"]] });
    refused(await alias.app.drive.listFolder(alias.ctx(), { folder: "root", ...P }));
    refused(await alias.read("docBudget"));
  });

  it("a shortcut in an allowed folder whose target is in a denied folder gives no access to the target", async () => {
    const s = setup({ allowed: [["gdrive:folder:fldArchive", "allow"], ["gdrive:folder:fldPrivate", "deny"]] });
    const details = await s.app.drive.getFile(s.ctx(), { file: "lnkVault", ...P });
    expect(details.files[0]).toMatchObject({ type: "shortcut", shortcut_to: "gdrive:file:docVault" });
    const viaShortcut = await s.read("lnkVault");
    expect(viaShortcut.content).toBeNull();
    refused(await s.read(details.files[0]!.shortcut_to!));
    refused(await s.app.drive.getFile(s.ctx(), { file: details.files[0]!.shortcut_to!, ...P }));
    expect(s.api.calls.filter((c) => c.startsWith("export") || c.startsWith("download"))).toEqual([]);
  });

  it("running out of the lookup budget (MAX_LOOKUPS) fails closed, below the depth limit", async () => {
    // Each level holds 10 folders, and each folder has all 10 folders of the next level as parents.
    const build = (levels: number) => {
      const s = setup({ allowed: allowed("fldTop") });
      s.api.store.set("fldTop", { id: "fldTop", name: "Top", mimeType: FOLDER, parents: [ROOT], owners: [ME] });
      const ids = (l: number) => Array.from({ length: 10 }, (_, i) => `fldW${l}x${i}`);
      for (let l = 0; l < levels; l++) {
        for (const id of ids(l)) s.api.store.set(id, { id, name: id, mimeType: FOLDER, parents: l === levels - 1 ? ["fldTop"] : ids(l + 1), owners: [ME] });
      }
      s.api.store.set("docWide", { id: "docWide", name: "Wide", mimeType: DOC, parents: ids(0), owners: [ME] });
      return s;
    };
    const within = build(30);
    expect(within.content(await within.read("docWide"))).not.toBeNull();
    const over = build(45);
    refused(await over.read("docWide"));
    expect(over.api.parentCalls.length).toBeLessThanOrEqual(MAX_LOOKUPS);
    expect(over.api.calls.filter((c) => c.startsWith("export"))).toEqual([]);
  });
});

describe("Ancestry", () => {
  const graph = (edges: Record<string, string[]>) => (id: string) => Promise.resolve(id in edges ? { parents: edges[id]!, shared: false } : null);

  it("lists the levels nearest first; a folder with two paths counts once", async () => {
    const a = new Ancestry(graph({ a: ["b", "c"], b: ["d"], c: ["d"], d: [] }));
    expect(await a.levels(["a"])).toEqual([["a"], ["b", "c"], ["d"]]);
  });

  it("stops on a cycle without more lookups than folders", async () => {
    let lookups = 0;
    const a = new Ancestry((id) => { lookups++; return graph({ a: ["b"], b: ["c"], c: ["a"] })(id); });
    expect(await a.levels(["a"])).toEqual([["a"], ["b"], ["c"]]);
    expect(lookups).toBe(3);
  });

  it("throws at the depth limit and at the lookup limit", async () => {
    const chain: Record<string, string[]> = { ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`f${i}`, [`f${i + 1}`]])), f10: [] };
    await expect(new Ancestry(graph(chain), { maxDepth: 5 }).levels(["f0"])).rejects.toBeInstanceOf(AncestryError);
    await expect(new Ancestry(graph(chain), { maxLookups: 3 }).levels(["f0"])).rejects.toBeInstanceOf(AncestryError);
    expect((await new Ancestry(graph(chain), { maxDepth: 20 }).levels(["f0"])).length).toBe(11);
  });

  it("passes a lookup error to the caller", async () => {
    await expect(new Ancestry(() => Promise.reject(new Error("outage"))).levels(["a"])).rejects.toThrow("outage");
  });

  it("a parent ID that fails the ID pattern throws (fail closed); it is never dropped", async () => {
    await expect(new Ancestry(graph({ a: ["../evil", "b"], b: [] })).levels(["a"])).rejects.toBeInstanceOf(AncestryError);
    await expect(new Ancestry(graph({ a: ["b"], b: ["bad id"] })).levels(["a"])).rejects.toBeInstanceOf(AncestryError);
    await expect(new Ancestry(graph({ b: [] })).levels(["b", "x/y"])).rejects.toBeInstanceOf(AncestryError);
    expect(() => new Ancestry(graph({})).seed("f", { parents: ["ok", "no.dots"], shared: false })).toThrow(AncestryError);
  });

  it("does not keep anything between two objects", async () => {
    let calls = 0;
    const edges: Record<string, string[]> = { a: ["b"], b: [] };
    const get = (id: string) => { calls++; return graph(edges)(id); };
    await new Ancestry(get).levels(["a"]);
    edges.a = ["c"]; edges.c = [];
    expect(await new Ancestry(get).levels(["a"])).toEqual([["a"], ["c"]]);
    expect(calls).toBe(4);
  });
});
