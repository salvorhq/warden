import { describe, expect, it } from "vitest";
import { WRITE_DONE_MESSAGE } from "../src/executions.js";
import { DRIVE, DRIVE_READONLY, GMAIL_READONLY } from "../src/google/oauth.js";
import { isFinishedDriveOperation } from "../src/drive/finished.js";
import { SourceUnavailableError } from "../src/messages/types.js";
import { FakeApprover, makeApp } from "./helpers.js";
import { FakeDriveApi } from "./helpers/fake-drive.js";

const P = { purpose: "Prepare the weekly review" };
const TEXT = "Fictional secret plan";
const BASE64 = Buffer.from(TEXT).toString("base64");
/** The content, its Base64, the names and the description of the calls below. */
const CONTENT = new RegExp(`${TEXT}|${BASE64.slice(0, 20)}|Board memo|About the memo`);
const DAY = 86_400_000;
const FOLDER = "gdrive:folder:fldFinance";

function setup() {
  const api = new FakeDriveApi();
  const clock = { now: new Date("2026-10-15T12:00:00Z") };
  const app = makeApp({}, () => clock.now, { driveApiFor: () => api });
  app.emailAccounts.add("work", "alex@salvor.example", "api");
  app.emailAccounts.setStatus("work", "ok");
  app.googleTokens.save("work", { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: clock.now.getTime() + 365 * DAY, scope: `${GMAIL_READONLY} ${DRIVE_READONLY} ${DRIVE}` });
  app.agents.add("claude-code", { approvalMode: "owner" });
  app.rules.setOwnerRule("*", "gdrive:*", "ask", "*");
  const ctx = () => ({ agent: app.agents.get("claude-code")!, approver: new FakeApprover("elicitation") });
  const operation = (id: string) => (app.db.prepare("SELECT operation FROM pending_requests WHERE id = ?").pluck().get(id)) as string;
  /** Each row of each table that a Drive write uses. */
  const rows = () => ["pending_requests", "pending_items", "write_executions", "audit"].map((table) => JSON.stringify(app.db.prepare(`SELECT * FROM ${table}`).all())).join("\n");
  const kept = (id: string) => expect(operation(id)).toContain(BASE64);
  const cleared = (id: string) => {
    expect(rows()).not.toMatch(CONTENT);
    const { payload } = JSON.parse(operation(id)) as { payload: unknown };
    expect(isFinishedDriveOperation(payload)).toBe(true);
    expect(app.owner.show(id)).not.toHaveProperty("unreadable");
    expect(app.owner.show(id).question).toContain("Warden removed the content and the name");
    expect(app.audit.verify().ok).toBe(true);
  };
  const check = (id: string) => app.warden.checkRequest(ctx(), id) as unknown as Promise<{ status: string; message: string | null; written: boolean }>;
  return { app, api, clock, ctx, rows, kept, cleared, check, operation };
}
type Setup = ReturnType<typeof setup>;
const CALLS = {
  gdrive_create_file: (s: Setup) => s.app.drive.createFile(s.ctx(), { name: "Board memo", folder: FOLDER, type: "document", content: TEXT, ...P }),
  gdrive_upload_file: (s: Setup) => s.app.drive.uploadFile(s.ctx(), { name: "Board memo.txt", folder: FOLDER, mime_type: "text/plain", data_base64: BASE64, ...P }),
  gdrive_update_file: (s: Setup) => s.app.drive.updateFile(s.ctx(), { file: "docBudget", name: "Board memo", description: "About the memo", content: TEXT, ...P }),
};
const TOOLS = Object.keys(CALLS) as Array<keyof typeof CALLS>;
async function open(tool: keyof typeof CALLS): Promise<{ s: Setup; id: string }> {
  const s = setup();
  const id = (await CALLS[tool](s)).pending!.request_id;
  s.kept(id);
  return { s, id };
}

describe.each(TOOLS)("%s: a finished request keeps no file content", (tool) => {
  it("after the write, and a retry still gets the first result", async () => {
    const { s, id } = await open(tool);
    s.app.owner.decide(id, "allow_once");
    s.kept(id);
    expect(await s.check(id)).toMatchObject({ status: "ok", written: true });
    s.cleared(id);
    const writes = s.api.calls.filter((c) => /^(create|update):/.test(c)).length;
    expect(await s.check(id)).toMatchObject({ written: false, message: WRITE_DONE_MESSAGE });
    expect(s.api.calls.filter((c) => /^(create|update):/.test(c))).toHaveLength(writes);
    s.cleared(id);
  });
  it("after a denial", async () => {
    const { s, id } = await open(tool);
    s.app.owner.decide(id, "deny");
    s.cleared(id);
    expect(await s.check(id)).toMatchObject({ status: "not_available", written: false });
  });
  it("after a withdrawn approval", async () => {
    const { s, id } = await open(tool);
    s.app.owner.decide(id, "allow_once");
    s.app.owner.withdraw(id);
    s.cleared(id);
  });
  it.each([false, true])("after the expiry, with no reader but the cleanup job (approved: %s)", async (approved) => {
    const { s, id } = await open(tool);
    if (approved) s.app.owner.decide(id, "allow_once");
    s.app.pending.sweepFinished();
    s.kept(id);
    s.clock.now = new Date(s.clock.now.getTime() + 2 * DAY);
    s.app.pending.sweepFinished();
    s.cleared(id);
    expect(s.app.pending.get(id)!.items[0]!.state).toBe("expired");
  });
  it("after a write with an unknown result", async () => {
    const { s, id } = await open(tool);
    s.app.owner.decide(id, "allow_once");
    const lost = async (): Promise<never> => { throw new SourceUnavailableError("fictional outage", { status: 503 }); };
    s.api.create = lost; s.api.update = lost;
    await s.check(id);
    expect(s.app.db.prepare("SELECT state FROM write_executions").pluck().all()).toEqual(["outcome_unknown"]);
    s.cleared(id);
  });
  it("a rate limit gives the approval back, so the content stays for the next try", async () => {
    const { s, id } = await open(tool);
    s.app.owner.decide(id, "allow_once");
    const [create, update] = [s.api.create, s.api.update];
    const limited = async (): Promise<never> => { throw new SourceUnavailableError("fictional limit", { status: 429 }); };
    s.api.create = limited; s.api.update = limited;
    await s.check(id);
    s.app.pending.sweepFinished();
    s.kept(id);
    s.api.create = create; s.api.update = update;
    expect(await s.check(id)).toMatchObject({ written: true });
    s.cleared(id);
  });
});

describe("the other requests of Google Drive", () => {
  it("a row from before this rule loses its content in the next cleanup", async () => {
    const { s, id } = await open("gdrive_create_file");
    const before = s.operation(id);
    s.app.owner.decide(id, "deny");
    s.app.db.prepare("UPDATE pending_requests SET operation = ? WHERE id = ?").run(before, id);
    s.app.pending.sweepFinished();
    s.cleared(id);
  });
  it("a finished read and a finished move stay as they are", async () => {
    const s = setup();
    for (const answer of [await s.app.drive.readFile(s.ctx(), { file: "docBudget", ...P }), await s.app.drive.moveFile(s.ctx(), { file: "docBudget", folder: "gdrive:folder:fldArchive", ...P })]) {
      const id = answer.pending!.request_id;
      const before = s.operation(id);
      s.app.owner.decide(id, "deny");
      s.app.pending.sweepFinished();
      expect(s.operation(id)).toBe(before);
    }
  });
});
