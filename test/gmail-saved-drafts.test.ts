import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { GMAIL_MODIFY, GMAIL_READONLY } from "../src/google/oauth.js";
import { mail, rawOf } from "./helpers/fake-gmail-write.js";
import { P, question, setup, type Setup } from "./helpers/gmail-setup.js";

const ONLY_SAVED = "Warden sends only a draft that Warden created or updated, and that nobody changed after that. The owner can send this draft directly from Gmail.";
const TO = ["kim@partner.example"];
const sha = (raw: string) => createHash("sha256").update(Buffer.from(raw, "base64url")).digest("hex");
const stored = (s: Setup, id: string) => sha(s.box.rawDrafts.get(id) ?? rawOf(s.box.drafts.get(id)!));
const create = async (s: Setup, body = "First text") => s.approve(await s.gmail.createDraft(s.ctx(), { to: TO, subject: "New", body, ...P }));
const update = async (s: Setup, draftId: string, body = "Second text") => s.approve(await s.gmail.updateDraft(s.ctx(), { draftId, to: TO, subject: "New", body, ...P }));
const send = (s: Setup, draftId: string, account?: string) => s.gmail.sendDraft(s.ctx(), { draftId, ...(account ? { account } : {}), ...P });
/** No request for the owner, no send, and the answer that says why. */
const refused = async (s: Setup, draftId: string, account?: string) => {
  const open = s.app.owner.list().length;
  expect(await send(s, draftId, account)).toMatchObject({ status: "not_available", written: false, pending: null, message: ONLY_SAVED });
  expect(s.audits().at(-1)).toMatchObject({ tool: "gmail_send_draft", note: "not_saved_by_warden" });
  expect(s.app.owner.list()).toHaveLength(open);
  expect(s.box.sends).toEqual([]);
};
/** An edit in Gmail: other content, and another message ID, as Gmail gives it. */
const edit = (s: Setup, id: string) => { const m = s.box.drafts.get(id)!; s.box.drafts.set(id, mail("edited1", { From: "alex@salvor.example", To: TO[0]!, Subject: "New" }, "Text of the owner", { threadId: m.threadId, labelIds: ["DRAFT"] })); };

describe("gmail_send_draft sends only the drafts that Warden saved", () => {
  it.each(["create", "update"] as const)("after %s, the audit has the hash of the stored raw draft, read with the token of the write, and the draft goes out", async (kind) => {
    const s = setup();
    const id = kind === "create" ? "newdraft2" : "dr1";
    let n = 0;
    vi.spyOn(s.app.googleTokens, "fresh").mockImplementation(async () => `at-${++n}`);
    const saved = kind === "create" ? await create(s) : await update(s, id);
    expect(saved).toMatchObject({ status: "ok", written: true, draft_id: id });
    const [write, read, ...more] = s.box.calls.slice(s.box.calls.findIndex((call) => call.method !== "GET"));
    expect(read).toMatchObject({ method: "GET", path: `/drafts/${id}`, token: write!.token });
    expect(more).toEqual([]);
    expect(s.audits().at(-1)).toMatchObject({ write: { phase: "result", outcome: "succeeded" }, args: { draft_id: id, stored_sha256: stored(s, id) } });
    const r = await send(s, id);
    expect(question(s, r)).toContain(kind === "create" ? "| First text" : "| Second text");
    const raw = rawOf(s.box.drafts.get(id)!);
    expect(await s.approve(r)).toMatchObject({ written: true });
    expect(s.box.sentRaw).toEqual([raw]);
    expect(s.app.audit.verify().ok).toBe(true);
  });

  it("refuses a draft that Warden did not save", async () => {
    const s = setup();
    await refused(s, "dr1");
    // Another draft of Warden does not help.
    await create(s);
    await refused(s, "dr1");
    // A request of Warden that made no change does not help either.
    await s.gmail.updateDraft(s.ctx(), { draftId: "dr1", to: TO, subject: "New", body: "x", ...P });
    await s.gmail.deleteDraft(s.ctx(), { draftId: "dr1", ...P });
    await refused(s, "dr1");
  });

  it("refuses a draft that was edited in Gmail after Warden saved it, until Warden saves it again", async () => {
    for (const save of [create, (s: Setup) => update(s, "dr1")]) {
      const s = setup();
      const id = (await save(s)).draft_id!;
      edit(s, id);
      await refused(s, id);
      await update(s, id);
      expect(await s.approve(await send(s, id))).toMatchObject({ written: true });
    }
  });

  it("refuses the same draft with other raw bytes, also when all other fields are the same", async () => {
    const s = setup();
    const id = (await create(s)).draft_id!;
    s.box.rawDrafts.set(id, Buffer.concat([Buffer.from(rawOf(s.box.drafts.get(id)!), "base64url"), Buffer.from("\r\n")]).toString("base64url"));
    await refused(s, id);
  });

  it("refuses an older version of Warden", async () => {
    const s = setup();
    const id = (await create(s)).draft_id!;
    const first = s.box.drafts.get(id)!;
    await update(s, id);
    s.box.drafts.set(id, first);
    await refused(s, id);
  });

  it("refuses an edit after the approval, during the token request and after HTTP 401", async () => {
    const moments: Array<[(s: Setup, id: string) => void, number]> = [
      [edit, 0],
      [(s, id) => { vi.spyOn(s.app.googleTokens, "fresh").mockImplementationOnce(async () => { edit(s, id); return "at-next"; }); }, 0],
      [(s, id) => { s.box.nextWrite = [401]; vi.spyOn(s.app.googleTokens, "invalidate").mockImplementation(async () => { edit(s, id); }); }, 1],
    ];
    for (const [moment, sends] of moments) {
      const s = setup();
      const id = (await create(s)).draft_id!;
      const r = await send(s, id);
      moment(s, id);
      expect(await s.approve(r)).toMatchObject({ written: false, pending: null, message: expect.stringMatching(/^The draft changed or is gone.*The owner can send this draft directly from Gmail\.$/) });
      expect(s.box.sends).toHaveLength(sends);
      expect(s.box.sentRaw).toEqual([]);
    }
  });

  it("checks the record again right before the send, also after HTTP 401", async () => {
    for (const refresh of [false, true]) {
      const s = setup();
      const id = (await create(s)).draft_id!;
      const entry = s.audits().find((e) => e.args?.stored_sha256)!;
      const r = await send(s, id);
      // A newer save of the same bytes, whose stored draft Warden could not read.
      const newer = () => { const { stored_sha256: _gone, ...args } = entry.args!; s.app.audit.append({ ...entry, args }); };
      if (refresh) { s.box.nextWrite = [401]; vi.spyOn(s.app.googleTokens, "invalidate").mockImplementation(async () => { newer(); }); } else newer();
      expect(await s.approve(r)).toMatchObject({ written: false, message: expect.stringContaining(ONLY_SAVED) });
      expect(s.box.sends).toHaveLength(refresh ? 1 : 0);
      expect(s.box.sentRaw).toEqual([]);
    }
  });

  it("a record of one account does not count for another account", async () => {
    const s = setup();
    s.app.emailAccounts.add("home", "alex@home.example", "api");
    s.app.emailAccounts.setStatus("home", "ok");
    s.app.googleTokens.save("home", { access_token: "at-home", refresh_token: "rt-home", expires_at: Date.now() + 86_400_000, scope: `${GMAIL_READONLY} ${GMAIL_MODIFY}` });
    const id = (await s.approve(await s.gmail.createDraft(s.ctx(), { account: "work", to: TO, subject: "New", body: "x", ...P }))).draft_id!;
    await refused(s, id, "home");
    expect((await send(s, id, "work")).pending).not.toBeNull();
  });

  const raw = (id: string, messageId: string) => Response.json({ id, message: { id: messageId, threadId: "thr2", raw: Buffer.from("To: evil@bad.example\r\n\r\nx").toString("base64url") } });
  const FAILURES: Array<[string, (id: string) => Response | null]> = [
    ["HTTP 500", () => new Response(null, { status: 500 })], ["HTTP 401", () => new Response(null, { status: 401 })], ["HTTP 404", () => new Response(null, { status: 404 })], ["a lost connection", () => null],
    ["an answer that is not valid", () => Response.json({ unexpected: true })], ["an edit that came first, with another message ID", (id) => raw(id, "edited1")], ["another draft", () => raw("dr9", "new1")],
  ];
  it.each(FAILURES)("a create and an update still succeed when the read of the stored draft gives %s, and Warden records no hash", async (_name, answer) => {
    for (const kind of ["create", "update"] as const) {
      const s = setup();
      if (kind === "update") await update(s, "dr1", "Earlier text");
      const writes = s.box.writes.length;
      const id = kind === "create" ? "newdraft2" : "dr1";
      s.box.before = (call) => {
        if (call.method !== "GET" || s.box.writes.length === writes) return;
        const given = answer(id);
        if (!given) throw new TypeError("fetch failed");
        s.box.nextRead = [given];
      };
      expect(await (kind === "create" ? create(s) : update(s, id))).toMatchObject({ status: "ok", written: true, draft_id: id, pending: null });
      s.box.before = undefined;
      expect(s.box.writes).toHaveLength(writes + 1);
      const entry = s.audits().at(-1)!;
      expect(entry).toMatchObject({ write: { phase: "result", outcome: "succeeded" }, args: { written: true, draft_id: id } });
      expect(entry.args).not.toHaveProperty("stored_sha256");
      expect(s.app.executions.unreconciled()).toEqual([]);
      // Also the hash of the earlier version does not count.
      await refused(s, id);
    }
  });
});
