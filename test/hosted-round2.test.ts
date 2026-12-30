/**
 * Hosted no-storage, review round 2 (findings 1, 4 to 7, 17 to 19). Each test runs the real flows of a hosted context
 * against the fake Google (AppOptions.googleFetch), with a guard that the flow reached the step that it checks.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOSTED_OPERATION_FORMAT, NO_CONNECTION_ID_MESSAGE, UNAVAILABLE_ATTACHMENT_TEXT, type AttachmentText } from "../src/hosted-entry.js";
import { HOSTED_PARTICIPANT } from "../src/messages/email/flow.js";
import { HOSTED_UNREADABLE_QUESTION, HOSTED_WITHDRAWN_QUESTION } from "../src/application/lifecycle.js";
import { GoogleCalendarApi } from "../src/calendar/api.js";
import { GoogleDriveApi } from "../src/drive/api.js";
import { FOLDER_MIME } from "../src/drive/uri.js";
import { FakeApprover, makeApp } from "./helpers.js";
import { canary, fakeGoogle, IDS, isTool, type FakeGoogle } from "./helpers/fake-google-fetch.js";
import { ALL_SCOPES, hostedApp as hosted, NOW, ScopeOnlyTokens, upstream, type HostedOptions } from "./helpers/hosted-app.js";
import { dumpAll, hits } from "./helpers/sqlite-dump.js";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const RANGE = { time_min: "2026-12-15T00:00:00Z", time_max: "2026-12-20T00:00:00Z" };
const FILE = `gdrive:file:${IDS.file}`;
type Delivered = { status: string; pending?: unknown; message?: string | null; chats: Array<{ chat: string; messages: Array<{ attachments?: Array<{ id?: string }> }> }> };
const handlesOf = (a: Delivered) => a.chats.flatMap((c) => c.messages.flatMap((m) => (m.attachments ?? []).map((x) => x.id).filter((id): id is string => !!id)));
const attachmentCalls = (h: { google: FakeGoogle }, from: number) => h.google.calls.slice(from).filter((u) => u.includes("/attachments/"));
const requestIdOf = (r: { pending: { request_id: string } | null }) => {
  expect(r.pending?.request_id, JSON.stringify(r).slice(0, 300)).toMatch(/^req_/);
  return r.pending!.request_id;
};
const search = (h: ReturnType<typeof hosted>) => h.app.messages.search(h.ctx(), { query: "plan", purpose: "find the plan", source: "email" } as never) as Promise<Delivered & { pending: { request_id: string } | null }>;

async function delivered(o: HostedOptions = {}) {
  const h = hosted(o);
  const requestId = requestIdOf(await search(h));
  h.app.owner.decide(requestId, "allow_once");
  const answer = await h.app.lifecycle.resume(h.ctx(), requestId) as Delivered;
  expect(answer.status).toBe("ok");
  const handle = handlesOf(answer)[0];
  expect(handle).toMatch(/^att_/);
  return { ...h, answer, handle: handle!, requestId, mark: h.google.calls.length };
}

/** An address that the address parser accepts and the URI grammar refuses: a domain of 267 characters (labels of 63). */
function longAddress() {
  const local = canary("longpeer").toLowerCase();
  return { local, address: `${local}@${["a", "b", "c", "d"].map((x) => x.repeat(63)).join(".")}.example.org` };
}

describe("hosted audit: an address outside the URI grammar is never copied (review round 2, finding 1)", () => {
  for (const field of ["from", "to", "cc"] as const) {
    it(`a ${field} address with a domain over 253 characters: delivered to the agent, zero copies in every table`, async () => {
      const google = fakeGoogle();
      const long = longAddress();
      if (field === "from") google.mail.from = `Long Peer <${long.address}>`;
      else if (field === "to") google.mail.to = [google.c.owner, long.address];
      else google.mail.cc = [long.address];
      const h = await delivered({ google });
      // Guard: the parser took the address, and the agent got it.
      expect(JSON.stringify(h.answer)).toContain(long.address);
      expect((await h.app.attachments.get(h.ctx(), h.handle)).status).toBe("ok");
      expect(hits(dumpAll(h.db), { long: long.local })).toEqual([]);
      expect(h.store()).toEqual([]);
    });
  }

  it("a deny rule on such an address: the message is denied, and only the owner's own rule holds the address", async () => {
    const google = fakeGoogle();
    const long = longAddress();
    google.mail.cc = [long.address];
    const h = hosted({ google });
    h.app.rules.setOwnerRule("*", `email://addr/${long.address}`, "deny");
    const id = requestIdOf(await search(h));
    h.app.owner.decide(id, "allow_once");
    const answer = await h.app.lifecycle.resume(h.ctx(), id) as Delivered;
    // Guard: Gmail answered with the message, and the deny removed it.
    expect(h.google.calls.some((u) => isTool(u, "search_threads"))).toBe(true);
    expect(answer.chats).toEqual([]);
    expect(h.app.audit.tail(1)[0]!.entry.items.find((i) => i.outcome === "denied")).toMatchObject({ resource: HOSTED_PARTICIPANT, decision: "deny" });
    expect(hits(dumpAll(h.db), { long: long.local })).toEqual(["rules.resource: long"]);
  });

  it("candidates and a resolved name with such an address: zero copies in every table", async () => {
    const google = fakeGoogle();
    const long = longAddress();
    const name = canary("longname");
    google.mail.cc = [`${google.c.ccPeerName} <${google.c.ccPeer}>`, `${name} <${long.address}>`];
    const h = hosted({ google });
    const clarify = requestIdOf(await h.app.messages.read(h.ctx(), { chat: "CANARY", purpose: "find the thread", source: "email" } as never));
    h.app.owner.decide(clarify, "allow_once");
    const candidates = await h.app.lifecycle.resume(h.ctx(), clarify) as { status: string; candidates?: Array<{ chat: string }> };
    // Guard: the long address is one of the candidates.
    expect(candidates.status).toBe("clarify");
    expect(candidates.candidates!.map((c) => c.chat)).toContain(`email://addr/${long.address}`);
    const resolved = requestIdOf(await h.app.messages.read(h.ctx(), { chat: name, purpose: "find the thread", source: "email" } as never));
    h.app.owner.decide(resolved, "allow_once");
    const answer = await h.app.lifecycle.resume(h.ctx(), resolved) as Delivered;
    // Guard: the name resolved to the long address, and the second Gmail query used it.
    expect(answer.status).toBe("ok");
    expect(h.google.calls.some((u) => (new URL(u).searchParams.get("query") ?? "").includes(long.local))).toBe(true);
    expect(hits(dumpAll(h.db), { long: long.local })).toEqual([]);
  });

  it("forms that the parser refuses (a quoted local part, unicode) make the message invalid, and nothing is copied", async () => {
    for (const odd of [(l: string) => `"${l} x"@example.org`, (l: string) => `${l}ä@example.org`]) {
      const google = fakeGoogle();
      const local = canary("oddpeer").toLowerCase();
      google.mail.cc = [odd(local)];
      const h = hosted({ google });
      const id = requestIdOf(await search(h));
      h.app.owner.decide(id, "allow_once");
      const answer = await h.app.lifecycle.resume(h.ctx(), id) as Delivered;
      expect(h.google.calls.some((u) => isTool(u, "search_threads"))).toBe(true);
      expect(answer.chats).toEqual([]);
      expect(hits(dumpAll(h.db), { local })).toEqual([]);
    }
  });
});

describe("hosted attachment handle: a proof of the message identity (review round 2, finding 4)", () => {
  it("the proof is a salted hash, another for each handle, and holds no participant or name", async () => {
    const a = await delivered();
    const b = await delivered({ google: fakeGoogle(a.google.c) });
    const proof = (h: typeof a) => /proof=([^;]+)/.exec((h.db.prepare("SELECT type FROM attachment_handles").get() as { type: string }).type)![1]!;
    expect(proof(a)).not.toBe(proof(b));
    expect(hits([{ table: "attachment_handles", column: "type", value: proof(a) }], upstream(a.google.c))).toEqual([]);
  });

  it("a participant change with no deny gives not_available, and no bytes are read", async () => {
    const h = await delivered();
    h.google.mail.cc = ["Another Peer <another-peer@elsewhere.example>"];
    expect(await h.app.attachments.get(h.ctx(), h.handle)).toEqual({ status: "not_available" });
    expect(attachmentCalls(h, h.mark)).toEqual([]);
    // Guard: the unchanged message delivers.
    h.google.mail.cc = [`${h.google.c.ccPeerName} <${h.google.c.ccPeer}>`];
    expect((await h.app.attachments.get(h.ctx(), h.handle)).status).toBe("ok");
  });

  it("the same part ID with another size, or at another position of the complete part list, gives not_available", async () => {
    const h = await delivered();
    const original = h.google.mail.parts[0]!;
    h.google.mail.parts = [{ ...original, size: original.text.length + 1 }];
    expect(await h.app.attachments.get(h.ctx(), h.handle)).toEqual({ status: "not_available" });
    // A new part before it: the part ID and its nth stay, the index in the complete list changes.
    h.google.mail.parts = [{ partId: "9", filename: "other.pdf", attachmentId: "a9", text: "other" }, original];
    expect(await h.app.attachments.get(h.ctx(), h.handle)).toEqual({ status: "not_available" });
    // Another part of the list changes, the handle's part keeps its ID, size and index.
    h.google.mail.parts = [original, { partId: "9", filename: "other.pdf", attachmentId: "a9", text: "other" }];
    expect(await h.app.attachments.get(h.ctx(), h.handle)).toEqual({ status: "not_available" });
    expect(attachmentCalls(h, h.mark)).toEqual([]);
    // Guard: the unchanged message delivers.
    h.google.mail.parts = [original];
    expect((await h.app.attachments.get(h.ctx(), h.handle)).status).toBe("ok");
  });

  it("a handle row with another locator key, or a type without the proof, gives not_available", async () => {
    const h = await delivered();
    const row = h.db.prepare("SELECT type, locator FROM attachment_handles").get() as { type: string; locator: string };
    h.db.prepare("UPDATE attachment_handles SET locator = ?").run(JSON.stringify({ ...JSON.parse(row.locator), name: "x" }));
    expect(await h.app.attachments.get(h.ctx(), h.handle)).toEqual({ status: "not_available" });
    h.db.prepare("UPDATE attachment_handles SET locator = ?, type = ?").run(row.locator, row.type.replace(/; proof=[^;]+/, ""));
    expect(await h.app.attachments.get(h.ctx(), h.handle)).toEqual({ status: "not_available" });
    h.db.prepare("UPDATE attachment_handles SET type = ?").run(row.type);
    expect((await h.app.attachments.get(h.ctx(), h.handle)).status).toBe("ok");
  });
});

describe("hosted: a connection ID is required (review round 2, finding 5)", () => {
  it("a token port that gives the scope only (as the current hosted source) issues no request and no handle in any connector", async () => {
    const h = hosted({ tokens: new ScopeOnlyTokens(new Map([["work", ALL_SCOPES]])) });
    h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "ask");
    const cal = await h.app.calendar.listEvents(h.ctx(), { calendar: IDS.calendar, ...RANGE, purpose: "plan" }) as { status: string; pending: unknown; message: string | null };
    const drive = await h.app.drive.getFile(h.ctx(), { file: FILE, purpose: "read" }) as { status: string; pending: unknown; message: string | null };
    const mail = await search(h);
    for (const r of [cal, drive, mail]) expect([r.status, r.pending, r.message]).toEqual(["not_available", null, NO_CONNECTION_ID_MESSAGE]);
    // A rule delivery issues nothing either: the email call stops before any Gmail read.
    h.app.rules.setOwnerRule("*", "email:*", "allow");
    const direct = await search(h);
    expect([direct.status, direct.chats]).toEqual(["not_available", []]);
    expect(h.db.prepare("SELECT (SELECT COUNT(*) FROM pending_requests) AS requests, (SELECT COUNT(*) FROM attachment_handles) AS handles").get()).toEqual({ requests: 0, handles: 0 });
    expect(h.app.audit.tail(4).map((r) => r.entry.note)).toEqual(["no_connection_id", "no_connection_id", "no_connection_id", "no_connection_id"]);
    expect(h.google.calls.some((u) => new URL(u).hostname.startsWith("gmail"))).toBe(false);
  });

  it("a stored request without a generation, or a current port without one, does not deliver (Calendar, Drive, Gmail)", async () => {
    for (const change of ["stored", "current"] as const) {
      const h = hosted();
      h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "ask");
      const ids = [requestIdOf(await h.app.calendar.listEvents(h.ctx(), { calendar: IDS.calendar, ...RANGE, purpose: "plan" })),
        requestIdOf(await h.app.drive.getFile(h.ctx(), { file: FILE, purpose: "read" })), requestIdOf(await search(h))];
      for (const id of ids) {
        h.app.owner.decide(id, "allow_once");
        if (change === "stored") {
          const row = JSON.parse((h.db.prepare("SELECT operation FROM pending_requests WHERE id = ?").get(id) as { operation: string }).operation);
          if (row.payload.account) delete row.payload.account.generation;
          else delete row.payload.accountIdentities.work.generation;
          h.db.prepare("UPDATE pending_requests SET operation = ? WHERE id = ?").run(JSON.stringify(row), id);
        }
      }
      if (change === "current") h.tokens.generations.delete("work");
      for (const id of ids) expect((await h.app.lifecycle.resume(h.ctx(), id) as { status: string }).status, `${change} ${id}`).toBe("not_available");
      // Guard: with the generation back, the same approvals deliver.
      if (change === "current") {
        h.tokens.generations.set("work", "g1");
        for (const id of ids) expect((await h.app.lifecycle.resume(h.ctx(), id) as { status: string }).status).toBe("ok");
      }
    }
  });

  it("a handle without a current generation gives not_available", async () => {
    const h = await delivered();
    h.tokens.generations.delete("work");
    expect(await h.app.attachments.get(h.ctx(), h.handle)).toEqual({ status: "not_available" });
    h.tokens.generations.set("work", "g1");
    expect((await h.app.attachments.get(h.ctx(), h.handle)).status).toBe("ok");
  });
});

describe("hosted Drive: the place is read again after the download (review round 2, finding 6)", () => {
  const denied = "den1";
  const addDenied = (h: ReturnType<typeof hosted>) => {
    h.google.files[denied] = { id: denied, name: "Denied", mimeType: FOLDER_MIME, parents: [IDS.root], owners: [{ me: true }] };
    h.app.rules.setOwnerRule("*", `gdrive:folder:${denied}`, "deny");
  };
  async function approvedRead(h: ReturnType<typeof hosted>) {
    h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "ask");
    const id = requestIdOf(await h.app.drive.readFile(h.ctx(), { file: FILE, purpose: "read" }));
    h.app.owner.decide(id, "allow_once");
    return id;
  }

  it("a file that moves to a denied folder during the download is not delivered", async () => {
    const h = hosted();
    addDenied(h);
    const id = await approvedRead(h);
    h.google.during.hook = (url) => { if (isTool(url.href, "download_file_content")) h.google.files[IDS.file]!.parents = [denied]; };
    const r = await h.app.lifecycle.resume(h.ctx(), id) as { status: string; content: unknown };
    expect([r.status, r.content ?? null]).toEqual(["not_available", null]);
    expect(h.app.audit.tail(1)[0]!.entry.note).toBe("file_changed");
    // Guard: the download happened, then the file was read again.
    const media = h.google.calls.findIndex((u) => isTool(u, "download_file_content"));
    expect(media).toBeGreaterThan(-1);
    expect(h.google.calls.slice(media + 1).some((u) => isTool(u, "get_file_metadata") && new URL(u).searchParams.get("fileId") === IDS.file)).toBe(true);
  });

  it("a folder above that moves under a denied folder during the download: the current place denies the delivery", async () => {
    const h = hosted();
    addDenied(h);
    const id = await approvedRead(h);
    h.google.during.hook = (url) => { if (isTool(url.href, "download_file_content")) h.google.files[IDS.folder]!.parents = [denied]; };
    const r = await h.app.lifecycle.resume(h.ctx(), id) as { status: string; content: unknown };
    expect([r.status, r.content ?? null]).toEqual(["not_available", null]);
    expect(h.app.audit.tail(1)[0]!.entry.note).toBe("denied");
  });

  it("a new version during the download, and a version that Drive does not give, refuse the delivery", async () => {
    for (const version of ["8", undefined]) {
      const h = hosted();
      const id = await approvedRead(h);
      h.google.during.hook = (url) => {
        if (!isTool(url.href, "download_file_content")) return;
        if (version === undefined) delete h.google.files[IDS.file]!.version; else h.google.files[IDS.file]!.version = version;
      };
      const r = await h.app.lifecycle.resume(h.ctx(), id) as { status: string };
      expect(r.status, String(version)).toBe("not_available");
      expect(h.app.audit.tail(1)[0]!.entry.note).toBe("file_changed");
    }
    // Guard: an unchanged file delivers.
    const g = hosted();
    const id = await approvedRead(g);
    expect((await g.app.lifecycle.resume(g.ctx(), id) as { status: string }).status).toBe("ok");
  });

  it("a list: a folder that moves under a denied folder during the list read gives no files", async () => {
    const h = hosted();
    addDenied(h);
    h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "ask");
    const id = requestIdOf(await h.app.drive.listFolder(h.ctx(), { folder: `gdrive:folder:${IDS.folder}`, purpose: "see the folder" }));
    h.app.owner.decide(id, "allow_once");
    h.google.during.hook = (url) => { if (isTool(url.href, "search_files")) h.google.files[IDS.folder]!.parents = [denied]; };
    const r = await h.app.lifecycle.resume(h.ctx(), id) as { status: string; files: unknown[] };
    expect([r.status, r.files]).toEqual(["not_available", []]);
  });
});

describe("hosted rule handle: the purpose is decided again with the threshold of the fetch context (review round 2, finding 7)", () => {
  it("issued with a fit of 0.8 at a minimum of 0.7: a context with 0.85 refuses it, a context with 0.7 delivers it", async () => {
    const a = hosted({ purposeFit: 0.8 });
    a.app.rules.setOwnerRule("*", "email:*", "allow");
    const answer = await search(a);
    // Guard: a rule delivery with a rule handle that holds the score.
    expect([answer.status, answer.pending]).toEqual(["ok", null]);
    const handle = handlesOf(answer)[0]!;
    expect((a.db.prepare("SELECT via, type FROM attachment_handles").get() as { via: string; type: string })).toMatchObject({ via: "rule", type: expect.stringMatching(/; fit=0\.8$/) });
    const strict = hosted({ db: a.db, google: a.google, setUp: false, config: (c) => { c.thresholds.purpose_fit_min = 0.85; } });
    expect(await strict.app.attachments.get(strict.ctx(), handle)).toEqual({ status: "not_available" });
    const same = hosted({ db: a.db, google: a.google, setUp: false });
    expect((await same.app.attachments.get(same.ctx(), handle)).status).toBe("ok");
  });

  it("a rule handle row without the fit parameter gives not_available", async () => {
    const h = hosted();
    h.app.rules.setOwnerRule("*", "email:*", "allow");
    const handle = handlesOf(await search(h))[0]!;
    const { type } = h.db.prepare("SELECT type FROM attachment_handles").get() as { type: string };
    h.db.prepare("UPDATE attachment_handles SET type = ?").run(type.replace(/; fit=.*$/, ""));
    expect(await h.app.attachments.get(h.ctx(), handle)).toEqual({ status: "not_available" });
  });
});

describe("hosted audit: no upstream measurement (review round 2, finding 17)", () => {
  it("Drive content: the audit arguments are exactly the agent's arguments, with no size and no truncation flag", async () => {
    const h = hosted();
    h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "ask");
    const id = requestIdOf(await h.app.drive.readFile(h.ctx(), { file: FILE, purpose: "read" }));
    const publicArgs = JSON.parse((h.db.prepare("SELECT operation FROM pending_requests WHERE id = ?").get(id) as { operation: string }).operation).payload.publicArgs;
    h.app.owner.decide(id, "allow_once");
    const r = await h.app.lifecycle.resume(h.ctx(), id) as { status: string; content: { text: string } };
    expect(r.content.text).toBe(h.google.c.fileText);
    const entry = h.app.audit.tail(1)[0]!.entry;
    expect(entry.args).toEqual(publicArgs);
    // The content hash stays: the hosted invariant permits it.
    expect(entry.items[0]!.content_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("attachment text: the audit arguments are exactly the format and the text status", async () => {
    const attachmentText: AttachmentText = { slots: undefined, transcribe: UNAVAILABLE_ATTACHMENT_TEXT.transcribe,
      extract: async (_t, b) => ({ status: "ok", chars: b.length, truncated: false, text: b.toString("utf8") }) };
    const h = await delivered({ attachmentText });
    const r = await h.app.attachments.get(h.ctx(), h.handle, { format: "text" });
    expect(r.status).toBe("ok");
    expect(h.app.audit.tail(1)[0]!.entry.args).toEqual({ format: "text", text_status: "ok" });
  });

  it("self-hosted: the same entries keep their measurements (compatibility pin)", async () => {
    const google = fakeGoogle();
    vi.stubGlobal("fetch", google.fetch);
    const app = makeApp({}, () => NOW);
    app.emailAccounts.add("work", google.c.owner, "api");
    app.emailAccounts.setStatus("work", "ok");
    app.googleTokens.save("work", { access_token: "at-fictional-local", refresh_token: "rt-fictional", expires_at: Date.now() + 3_600_000 * 24 * 365, scope: ALL_SCOPES });
    const agent = app.agents.add("agent-one", { approvalMode: "owner" }).agent;
    const ctx = () => ({ agent: app.agents.get(agent.id)!, approver: new FakeApprover("elicitation") });
    app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "ask");
    const id = requestIdOf(await app.drive.readFile(ctx(), { file: FILE, purpose: "read" }));
    expect(JSON.parse((app.db.prepare("SELECT operation FROM pending_requests WHERE id = ?").get(id) as { operation: string }).operation).payload).not.toHaveProperty("format");
    app.owner.decide(id, "allow_once");
    await app.lifecycle.resume(ctx(), id);
    expect(app.audit.tail(1)[0]!.entry.args).toMatchObject({ size: google.c.fileText.length, truncated: false });
  });
});

describe("hosted: a request of an older format is never shown, returned or copied (review round 2, finding 18)", () => {
  /** A request as an older core stored it: no format marker, and an upstream name in its question and summary. */
  function seedOld(h: ReturnType<typeof hosted>, id: string, name: string) {
    const row = JSON.parse((h.db.prepare("SELECT operation FROM pending_requests WHERE id = ?").get(id) as { operation: string }).operation);
    delete row.payload.format;
    row.payload.summary = `List the events in your calendar “${name}”.`;
    h.db.prepare("UPDATE pending_requests SET operation = ?, question = ? WHERE id = ?").run(JSON.stringify(row), row.payload.summary, id);
  }

  it("Calendar and Drive: resume, the owner page summary, the display and a denial copy no old text", async () => {
    const h = hosted();
    h.app.rules.setOwnerRule("*", `gdrive:folder:${IDS.folder}`, "ask");
    const cal = requestIdOf(await h.app.calendar.listEvents(h.ctx(), { calendar: IDS.calendar, ...RANGE, purpose: "plan" }));
    const drive = requestIdOf(await h.app.drive.getFile(h.ctx(), { file: FILE, purpose: "read" }));
    // Guard: the new requests carry the marker.
    for (const id of [cal, drive]) expect(JSON.parse((h.db.prepare("SELECT operation FROM pending_requests WHERE id = ?").get(id) as { operation: string }).operation).payload.format).toBe(HOSTED_OPERATION_FORMAT);
    const marker = canary("oldname");
    const outputs: unknown[] = [];
    for (const id of [cal, drive]) {
      seedOld(h, id, marker);
      const before = h.app.audit.head().seq;
      outputs.push(await h.app.lifecycle.resume(h.ctx(), id));
      const shown = h.app.owner.show(id);
      expect(shown).toMatchObject({ question: HOSTED_UNREADABLE_QUESTION, unreadable: true });
      outputs.push(shown, h.app.owner.list(), await h.app.owner.display(id));
      h.app.owner.decide(id, "deny");
      outputs.push(h.app.audit.tail(h.app.audit.head().seq - before).map((r) => r.entry));
    }
    expect(hits([{ table: "answer", column: "all", value: JSON.stringify(outputs) }], { marker })).toEqual([]);
    expect(hits(dumpAll(h.db).filter((c) => c.table === "audit"), { marker })).toEqual([]);
  });

  it("a withdrawal writes a fixed question, also for a request that became unreadable after its approval", async () => {
    const h = hosted();
    const id = requestIdOf(await h.app.calendar.listEvents(h.ctx(), { calendar: IDS.calendar, ...RANGE, purpose: "plan" }));
    h.app.owner.decide(id, "allow_once");
    const marker = canary("oldname");
    seedOld(h, id, marker);
    expect(h.app.owner.withdraw(id)).toEqual({ changed: 1 });
    const entry = h.app.audit.tail(1)[0]!.entry;
    expect(entry).toMatchObject({ status: "approval_withdrawn", question: HOSTED_WITHDRAWN_QUESTION });
    expect(hits(dumpAll(h.db).filter((c) => c.table === "audit"), { marker })).toEqual([]);
  });
});

describe("hosted attachment: the final check before every result that discloses upstream data (review round 2, finding 19)", () => {
  it("a handle that expires during the text extraction gives not_available", async () => {
    const clock = { at: NOW.getTime() };
    let during = () => {};
    const attachmentText: AttachmentText = { slots: undefined, transcribe: UNAVAILABLE_ATTACHMENT_TEXT.transcribe,
      extract: async (_t, b) => { during(); return { status: "ok", chars: b.length, truncated: false, text: b.toString("utf8") }; } };
    const h = await delivered({ attachmentText, now: () => new Date(clock.at) });
    const ttl = h.app.attachments.limits.ttlMinutes * 60_000;
    during = () => { clock.at = NOW.getTime() + ttl + 1_000; };
    expect(await h.app.attachments.get(h.ctx(), h.handle, { format: "text" })).toEqual({ status: "not_available" });
    expect(h.app.audit.tail(1)[0]!.entry.note).toBe("expired");
    // Guard: the bytes were read, so the final check stopped the text.
    expect(attachmentCalls(h, h.mark)).toHaveLength(1);
  });

  it("a rule change during an oversized attachment read gives not_available, not the size", async () => {
    // Round 4, finding 4: no handle is issued over the cap, so the part is small at issuance (no size field) and over the cap at the fetch.
    const oversized = (google: FakeGoogle) => { google.mail.parts = [{ ...google.mail.parts[0]!, size: null, text: "tiny" }]; return google; };
    const grow = (google: FakeGoogle) => { google.mail.parts = [{ ...google.mail.parts[0]!, text: google.c.attachmentText }]; };
    const small = (c: { attachments: { max_bytes: number } }) => { c.attachments.max_bytes = 10; };
    const h = await delivered({ google: oversized(fakeGoogle()), config: small as never });
    grow(h.google);
    h.google.during.hook = (url) => { if (url.pathname.includes("/attachments/")) h.app.rules.setOwnerRule("*", `email://addr/${h.google.c.ccPeer}`, "deny"); };
    expect(await h.app.attachments.get(h.ctx(), h.handle)).toEqual({ status: "not_available" });
    expect(h.app.audit.tail(1)[0]!.entry.note).toBe("denied");
    // Guard: with no rule change the same read is not a denial. Round 5, minor 27: bytes over the cap cannot be checked
    // against the issuance, so the answer is not_available with no size, and the note is not "denied".
    const g = await delivered({ google: oversized(fakeGoogle()), config: small as never });
    grow(g.google);
    const mark = g.google.calls.length;
    expect(await g.app.attachments.get(g.ctx(), g.handle)).toEqual({ status: "not_available" });
    expect(g.app.audit.tail(1)[0]!.entry.note).toBe("source_failed");
    expect(g.google.calls.slice(mark).filter((u) => u.includes("/attachments/"))).toHaveLength(1);
  });
});

describe("the Google API classes stop the token wait and a retry wait at the signal (review round 2, finding 8)", () => {
  const hang = () => new Promise<string>(() => {});
  it("Calendar and Drive: a token that never comes ends at the abort", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}"));
    const cal = new GoogleCalendarApi({ base: "https://www.googleapis.com/calendar/v3", account: "work", bearer: hang, refresh: async () => {}, fetchImpl });
    const drive = new GoogleDriveApi({ base: "https://www.googleapis.com/drive/v3", upload: "https://www.googleapis.com/upload/drive/v3", account: "work", bearer: hang, refresh: async () => {}, fetchImpl });
    for (const read of [(s: AbortSignal) => cal.calendars({ signal: s, readOnly: true }), (s: AbortSignal) => drive.get(IDS.file, { signal: s, readOnly: true })]) {
      const stop = new AbortController();
      const started = Date.now();
      const pending = read(stop.signal);
      setTimeout(() => stop.abort(), 20);
      await expect(pending).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(1_000);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("Calendar and Drive: a 429 with a long Retry-After ends at the abort, and a display read never refreshes after a 401", async () => {
    const limited = vi.fn(async () => new Response("{}", { status: 429, headers: { "retry-after": "60" } }));
    const refresh = vi.fn(async () => {});
    const cal = new GoogleCalendarApi({ base: "https://www.googleapis.com/calendar/v3", account: "work", bearer: async () => "at-fictional", refresh, fetchImpl: limited });
    const drive = new GoogleDriveApi({ base: "https://www.googleapis.com/drive/v3", upload: "https://www.googleapis.com/upload/drive/v3", account: "work", bearer: async () => "at-fictional", refresh, fetchImpl: limited });
    // A controlled clock (review round 3, minor 21): the abort must end the retry wait, and no retry may follow it.
    vi.useFakeTimers();
    for (const read of [(s: AbortSignal) => cal.calendars({ signal: s }), (s: AbortSignal) => drive.get(IDS.file, { signal: s })]) {
      limited.mockClear();
      const stop = new AbortController();
      const state: { done: boolean; error?: unknown } = { done: false };
      read(stop.signal).then(() => { state.done = true; }, (error: unknown) => { state.done = true; state.error = error; });
      await vi.advanceTimersByTimeAsync(0);
      // The first answer was a 429: the read waits for the retry.
      expect([limited.mock.calls.length, state.done]).toEqual([1, false]);
      stop.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(state.done).toBe(true);
      expect((state.error as Error | undefined)?.name).toBe("AbortError");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(limited).toHaveBeenCalledTimes(1);
    }
    vi.useRealTimers();
    const denied = vi.fn(async () => new Response("{}", { status: 401 }));
    const cal401 = new GoogleCalendarApi({ base: "https://www.googleapis.com/calendar/v3", account: "work", bearer: async () => "at-fictional", refresh, fetchImpl: denied });
    await expect(cal401.calendars({ readOnly: true })).rejects.toThrow();
    const drive401 = new GoogleDriveApi({ base: "https://www.googleapis.com/drive/v3", upload: "https://www.googleapis.com/upload/drive/v3", account: "work", bearer: async () => "at-fictional", refresh, fetchImpl: denied });
    await expect(drive401.get(IDS.file, { readOnly: true })).rejects.toThrow();
    expect(refresh).not.toHaveBeenCalled();
  });
});
