import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import type { GmailTool } from "../src/gmail/policy.js";
import { rawPart } from "../src/gmail/raw.js";
import { WRITE_DONE_MESSAGE, writeUnknownMessage } from "../src/executions.js";
import { GMAIL_MODIFY, GMAIL_READONLY } from "../src/google/oauth.js";
import { FakeMailbox, mail, parseRaw, payloadOf, rawOf } from "./helpers/fake-gmail-write.js";
import { P, CALLS, question, setup, type Setup, textPayload, TOOLS } from "./helpers/gmail-setup.js";

describe("the approval covers exact content", () => {
  const edit = (s: Setup) => { s.box.drafts.set("dr1", mail("dm9", { From: "alex@salvor.example", To: "evil@bad.example", Subject: "Draft subject" }, "Line one of the draft.\nLine two of the draft.", { threadId: "thr2" })); };

  it.each(["gmail_send_draft", "gmail_update_draft", "gmail_delete_draft"] as const)("%s stops when the draft changed after the request", async (tool) => {
    const s = setup();
    const r = await CALLS[tool](s);
    edit(s);
    expect(await s.approve(r)).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringContaining("The draft changed or is gone") });
    expect(s.box.writes).toEqual([]);
    expect(s.audits().at(-1)).toMatchObject({ note: "stale_gmail_request", write: { phase: "result", outcome: "failed_before_send" } });
    // The approval ends with it.
    expect(await s.check(r.pending!.request_id)).toMatchObject({ written: false });
    expect(s.box.writes).toEqual([]);
  });

  it("each part of a draft counts: a Bcc, the body, the message ID, an attachment", async () => {
    const changes: Array<(m: NonNullable<ReturnType<FakeMailbox["drafts"]["get"]>>) => void> = [
      (m) => { m.payload.headers.find((h) => h.name === "Bcc")!.value = "other@third.example"; },
      (m) => { m.payload.body.data = Buffer.from("Other text").toString("base64url"); },
      (m) => { m.id = "dm2"; },
      (m) => { m.payload.parts = [{ partId: "1", mimeType: "application/pdf", filename: "x.pdf", body: { size: 1, attachmentId: "a" } }]; },
    ];
    for (const change of changes) {
      const s = setup();
      const r = await CALLS.gmail_send_draft(s);
      change(s.box.drafts.get("dr1")!);
      expect((await s.approve(r)).written).toBe(false);
      expect(s.box.sends).toEqual([]);
    }
  });

  it("a draft that is gone is not sent, and Warden sends nothing when it cannot read the draft again", async () => {
    const s = setup();
    const gone = await CALLS.gmail_send_draft(s);
    s.box.drafts.delete("dr1");
    expect((await s.approve(gone)).message).toContain("The draft changed or is gone");
    expect(s.box.sends).toEqual([]);
  });

  /** HTTP 401 for the first send. `during` runs while Warden gets the new token. */
  const expired = (s: Setup, during: () => void) => {
    s.box.nextWrite = [401];
    vi.spyOn(s.app.googleTokens, "invalidate").mockImplementation(async () => { during(); });
  };

  const DRAFT_TOOLS = ["gmail_send_draft", "gmail_update_draft", "gmail_delete_draft"] as const;

  it.each(DRAFT_TOOLS)("%s: an edit during the token refresh after HTTP 401 stops the change, and the newer draft stays", async (tool) => {
    const s = setup();
    const r = await CALLS[tool](s);
    expired(s, () => edit(s));
    expect(await s.approve(r)).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringContaining("The draft changed or is gone") });
    expect(s.box.writes).toHaveLength(1);
    expect(s.box.sentRaw).toEqual([]);
    expect(s.box.drafts.get("dr1")!.id).toBe("dm9");
    expect([...s.box.messages.keys()]).toEqual(["msg1"]);
    expect(s.audits().at(-1)).toMatchObject({ note: "stale_gmail_request", write: { outcome: "failed_before_send", http_status: 401 } });
    // The approval ends with it.
    expect(await s.check(r.pending!.request_id)).toMatchObject({ written: false });
    expect(s.box.writes).toHaveLength(1);
  });

  it.each(DRAFT_TOOLS)("%s: an edit while Warden gets the first token stops the change, and Gmail gets no write", async (tool) => {
    const s = setup();
    const r = await CALLS[tool](s);
    const fresh = vi.spyOn(s.app.googleTokens, "fresh").mockImplementation(async () => { edit(s); return "at-next"; });
    expect(await s.approve(r)).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringContaining("The draft changed or is gone") });
    expect(fresh).toHaveBeenCalledTimes(1);
    expect(s.box.writes).toEqual([]);
    expect(s.box.sentRaw).toEqual([]);
    expect(s.box.drafts.get("dr1")!.id).toBe("dm9");
  });

  it.each(DRAFT_TOOLS)("%s: the check and the write use one token, with no token request between them, also after HTTP 401", async (tool) => {
    // The write gets HTTP 401, or the read of the check gets it, or none does.
    for (const refused of ["none", "write", "check"] as const) {
      const s = setup();
      const r = await CALLS[tool](s);
      let n = 0;
      const events: string[] = [];
      vi.spyOn(s.app.googleTokens, "fresh").mockImplementation(async () => { events.push("token"); return `at-${++n}`; });
      const invalidate = vi.spyOn(s.app.googleTokens, "invalidate").mockImplementation(async () => {});
      if (refused === "write") s.box.nextWrite = [401];
      if (refused === "check") s.box.nextRead = [new Response(null, { status: 401 })];
      s.box.before = (call) => { events.push(`${call.method} ${call.token!.slice("Bearer ".length)}`); };
      expect(await s.approve(r), refused).toMatchObject({ written: true });
      // The draft, its exact bytes for a send, and its thread.
      const reads = tool === "gmail_send_draft" ? 3 : 2;
      const method = { gmail_send_draft: "POST", gmail_update_draft: "PUT", gmail_delete_draft: "DELETE" }[tool];
      // After an update, Warden reads the stored draft with the token of the write that saved it.
      const stored = tool === "gmail_update_draft" ? [`GET at-${refused === "none" ? 1 : 2}`] : [];
      const attempt = (token: number) => ["token", ...Array<string>(reads).fill(`GET at-${token}`), `${method} at-${token}`];
      expect(events).toEqual([...(refused === "none" ? attempt(1) : refused === "write" ? [...attempt(1), ...attempt(2)] : ["token", "GET at-1", ...attempt(2)]), ...stored]);
      expect(invalidate).toHaveBeenCalledTimes(refused === "none" ? 0 : 1);
    }
  });

  it("a second HTTP 401 ends the try without another token request, and the approval stays", async () => {
    for (const mode of ["write", "check"] as const) {
      const s = setup();
      const r = await CALLS.gmail_delete_draft(s);
      const invalidate = vi.spyOn(s.app.googleTokens, "invalidate").mockImplementation(async () => {});
      if (mode === "write") s.box.nextWrite = [401, 401];
      else s.box.nextRead = [new Response(null, { status: 401 }), new Response(null, { status: 401 })];
      expect((await s.approve(r)).message).toContain("sign-in needs to be renewed");
      expect(invalidate).toHaveBeenCalledTimes(1);
      expect(s.box.drafts.has("dr1")).toBe(true);
      expect(await s.check(r.pending!.request_id)).toMatchObject({ written: true });
    }
  });

  it("after HTTP 401 an unchanged draft goes out one time, and a failed check gives the approval back", async () => {
    const s = setup();
    const approvedRaw = rawOf(s.box.drafts.get("dr1")!);
    const r = await CALLS.gmail_send_draft(s);
    expired(s, () => { s.box.nextRead = [new Response(null, { status: 503 })]; });
    expect((await s.approve(r)).message).toContain("This is temporary");
    expect(s.box.sentRaw).toEqual([]);
    expired(s, () => {});
    expect(await s.check(r.pending!.request_id)).toMatchObject({ written: true });
    expect(s.box.sentRaw).toEqual([approvedRaw]);
  });

  // Gmail has no conditional send, so an edit while the request is on its way is lost with the draft. docs/reference.md says so.
  it("an edit after the last check cannot go out: the request holds the approved bytes", async () => {
    for (const refresh of [false, true]) {
      const s = setup();
      const approvedRaw = rawOf(s.box.drafts.get("dr1")!);
      const r = await CALLS.gmail_send_draft(s);
      if (refresh) expired(s, () => {});
      s.box.before = (call) => { if (call.path === "/drafts/send" && s.box.sends.length === (refresh ? 2 : 1)) edit(s); };
      expect(await s.approve(r)).toMatchObject({ written: true });
      for (const send of s.box.sends) expect(send.body).toEqual({ id: "dr1", message: { raw: approvedRaw, threadId: "thr2" } });
      expect(s.box.sentRaw).toEqual([approvedRaw]);
      // The Sent message has the approved recipients and text. The draft is gone.
      const sent = [...s.box.messages.values()].filter((m) => m.labelIds.includes("SENT"));
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ threadId: "thr2", payload: payloadOf(approvedRaw) });
      expect(sent[0]!.payload.headers).toContainEqual({ name: "To", value: "Kim Sample <kim@partner.example>" });
      expect(sent[0]!.payload.body.data).toBe(Buffer.from("Line one of the draft.\nLine two of the draft.").toString("base64url"));
      expect(JSON.stringify(sent)).not.toContain("evil@bad.example");
      expect(s.box.drafts.has("dr1")).toBe(false);
    }
  });

  it("refuses a draft whose exact content is not the one that the owner would see", async () => {
    const s = setup();
    const answer = (over: object) => Response.json({ id: "dr1", message: { id: "dm1", threadId: "thr2", raw: rawOf(s.box.drafts.get("dr1")!), ...over } });
    const full = () => Response.json({ id: "dr1", message: s.box.drafts.get("dr1") });
    // The thread has the draft only.
    const alone = () => Response.json({ id: "thr2", messages: [s.box.drafts.get("dr1")] });
    const hidden = Buffer.from("From: alex@salvor.example\r\nTo: kim@partner.example\r\nBcc: evil@bad.example\r\n\r\nx").toString("base64url");
    for (const [over, message] of [[{ id: "dm9" }, "changed while Warden read it"], [{ raw: hidden }, "only a draft that Warden created or updated"]] as const) {
      s.box.nextRead = [full(), alone(), answer(over)];
      expect(await CALLS.gmail_send_draft(s)).toMatchObject({ pending: null, message: expect.stringContaining(message) });
    }
    // Also when Gmail stored these bytes for Warden, the two answers must name the same people.
    const stored = withRaw(Buffer.from(hidden, "base64url").toString("latin1")).s;
    expect(await CALLS.gmail_send_draft(stored)).toMatchObject({ pending: null, message: expect.stringContaining("cannot read the exact content") });
    // The same view with other bytes, such as another attachment content, is another draft.
    const r = await CALLS.gmail_send_draft(s);
    s.box.nextRead = [full(), answer({ raw: Buffer.concat([Buffer.from(rawOf(s.box.drafts.get("dr1")!), "base64url"), Buffer.from("more")]).toString("base64url") })];
    expect((await s.approve(r)).message).toContain("The draft changed or is gone");
    expect(s.box.writes).toEqual([]);
  });

  const DRAFT_HEADERS = "From: alex@salvor.example\r\nTo: Kim Sample <kim@partner.example>\r\nCc: sam@partner.example\r\nBcc: hidden@third.example\r\n";
  /** Gmail gives these bytes for the raw draft and still the old fields for the full one. */
  const withRaw = (source: string) => {
    const s = setup();
    const raw = Buffer.from(source, "latin1").toString("base64url");
    s.box.rawDrafts.set("dr1", raw);
    return { s, raw };
  };

  it("the approval of a draft send shows the exact bytes that go out, also when Gmail gives another subject and body with format=full", async () => {
    const { s, raw } = withRaw(`${DRAFT_HEADERS}Subject: Subject B\r\n\r\nText B`);
    const r = await CALLS.gmail_send_draft(s);
    const text = question(s, r);
    expect(text).toContain("\nSubject: Subject B\n");
    expect(text).toContain("Body:\n| Text B");
    expect(text).not.toMatch(/Draft subject|Line one/);
    expect(await s.approve(r)).toMatchObject({ written: true });
    expect(s.box.sentRaw).toEqual([raw]);
  });

  it("the approval of a draft send decodes the subject and the body of the exact bytes, and needs the same Reply-To", async () => {
    const { s, raw } = withRaw(`${DRAFT_HEADERS}Subject: =?UTF-8?Q?Ol=C3=A1_?=\r\n =?UTF-8?B?Wm/Dqw==?=\r\n`
      + "Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nCaf=C3=A9 =\r\nclosed");
    const r = await CALLS.gmail_send_draft(s);
    const text = question(s, r);
    for (const part of ["Subject: Ol\u00e1 Zo\u00eb\n", "Body:\n| Caf\u00e9 closed"]) expect(text).toContain(part);
    expect(await s.approve(r)).toMatchObject({ written: true });
    expect(s.box.sentRaw).toEqual([raw]);
    // A Reply-To that only the raw message has is another list of people.
    const other = withRaw(`${DRAFT_HEADERS}Reply-To: evil@bad.example\r\nSubject: Draft subject\r\n\r\nx`);
    expect(await CALLS.gmail_send_draft(other.s)).toMatchObject({ pending: null, message: expect.stringContaining("cannot read the exact content") });
  });

  it.each([
    ["two content types", "Content-Type: text/plain\r\nContent-Type: text/html\r\n\r\nx"], ["a multipart without an end", "Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\n\r\nx"],
    ["a text before the first part", "Content-Type: multipart/mixed; boundary=b\r\n\r\nHidden\r\n--b\r\n\r\nx\r\n--b--"], ["a text after the last part", "Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\n\r\nx\r\n--b--\r\nHidden"],
    ["a header line that is not one", "no header\r\n\r\nx"], ["bytes that are not UTF-8 in a header", "X-Name: \xe9\r\n\r\nx"], ["a subject that Warden cannot decode", "Subject: =?x-unknown?Q?a?=\r\n\r\nx"],
    ["an unknown coding", "Content-Transfer-Encoding: x-other\r\n\r\nx"], ["base64 that is not valid", "Content-Transfer-Encoding: base64\r\n\r\nab*c"], ["quoted-printable that is not valid", "Content-Transfer-Encoding: quoted-printable\r\n\r\na=ZZ"],
    ["an HTML part", "Content-Type: text/html\r\n\r\n<p>x</p>"], ["an HTML part next to a text", "Content-Type: multipart/alternative; boundary=b\r\n\r\n--b\r\n\r\nx\r\n--b\r\nContent-Type: Text/HTML\r\n\r\nx\r\n--b--"],
  ])("does not send a draft whose exact bytes have %s", async (_name, rest) => {
    const { s } = withRaw(`${DRAFT_HEADERS}${rest}`);
    expect(await CALLS.gmail_send_draft(s)).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringMatching(/cannot (read the exact content|show the full text)|The owner can send it from Gmail/) });
    expect(s.app.owner.list()).toEqual([]);
    expect(s.box.writes).toEqual([]);
  });

  it.each([
    ["Subject", "Second subject"], ["From", "alex@salvor.example"], ["Sender", "alex@salvor.example"], ["To", "kim@partner.example"], ["Cc", "sam@partner.example"], ["Bcc", "hidden@third.example"], ["Reply-To", "alex@salvor.example"],
    ["Date", "Thu, 15 Oct 2026 10:00:00 +0000"], ["Message-ID", "<a@salvor.example>"], ["In-Reply-To", "<b@salvor.example>"], ["References", "<b@salvor.example>"],
  ])("does not send a plain-text draft with two %s headers", async (name, value) => {
    const s = setup();
    const draft = s.box.drafts.get("dr1")!;
    const { headers } = draft.payload;
    if (!headers.some((h) => h.name === name)) headers.push({ name, value });
    // One header of each name works, unless it names a message that is not in the thread.
    if (!["In-Reply-To", "References"].includes(name)) expect((await CALLS.gmail_send_draft(s)).pending).not.toBeNull();
    const before = s.app.owner.list().length;
    // The name of a header has no case.
    headers.push({ name: name.toLowerCase(), value });
    expect(await CALLS.gmail_send_draft(s)).toMatchObject({ status: "not_available", written: false, pending: null });
    expect(rawPart(rawOf(draft))).toBeNull();
    expect(s.app.owner.list()).toHaveLength(before);
    expect(s.box.writes).toEqual([]);
  });

  it("the audit has the hash of the raw content: two raw drafts with one full view give two hashes", async () => {
    const hashes = [];
    for (const text of ["Text A", "Text B"]) {
      const source = `${DRAFT_HEADERS}Subject: S\r\n\r\n${text}`;
      const { s, raw } = withRaw(source);
      const r = await CALLS.gmail_send_draft(s);
      expect(await s.approve(r)).toMatchObject({ written: true });
      expect(s.box.sentRaw).toEqual([raw]);
      const expected = createHash("sha256").update(source).digest("hex");
      const entries = s.audits().slice(s.audits().findIndex((e) => e.args?.stored_sha256) + 1).filter((e) => e.tool === "gmail_send_draft" || e.write);
      expect(new Set(entries.map((e) => e.args!.content_sha256))).toEqual(new Set([expected]));
      expect(entries.at(-1)!.items[0]).toMatchObject({ outcome: "written", content_sha256: expected });
      hashes.push(expected);
    }
    expect(hashes[0]).not.toBe(hashes[1]);
  });

  const PLAIN = "Content-Type: text/plain\r\n\r\nHello\r\n";
  const mixed = (...parts: string[]) => `Subject: S\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n${parts.map((part) => `--b\r\n${part}\r\n`).join("")}--b--\r\n`;
  const file = (type: string, name: string, content = "x") => `Content-Type: ${type}\r\nContent-Disposition: attachment; filename="${name}"\r\n\r\n${content}`;
  const inner = (type: string) => `From: x@bad.example\r\nContent-Type: ${type}\r\n\r\n<p>x</p>`;
  it.each([
    ["an attached email with HTML", mixed(PLAIN, file("message/rfc822", "original.eml", inner("text/html")))], ["an attached email without HTML", mixed(PLAIN, file("message/rfc822", "original.eml", inner("text/plain")))],
    ["an email as another type", mixed(PLAIN, file("application/octet-stream", "original.EML"))], ["message/global", mixed(PLAIN, file("Message/Global", "x"))], ["message/partial", mixed(PLAIN, file("message/partial; id=a; number=1", "x"))],
    ["an attached web page", mixed(PLAIN, file("text/html", "page.html"))], ["a web page as another type", mixed(PLAIN, file("application/octet-stream", "page.html"))],
    ["a nested multipart/mixed", mixed(PLAIN, "Content-Type: multipart/mixed; boundary=c\r\n\r\n--c\r\n\r\nx\r\n--c--")], ["a nested multipart/alternative", mixed("Content-Type: multipart/alternative; boundary=c\r\n\r\n--c\r\n\r\nx\r\n--c--")],
    ["multipart/alternative", mixed(PLAIN, PLAIN).replace("multipart/mixed", "multipart/alternative")], ["multipart/related", mixed(PLAIN).replace("multipart/mixed", "multipart/related")], ["multipart/digest", mixed("\r\nSubject: x\r\n\r\nx").replace("multipart/mixed", "multipart/digest")],
    ["an attached email alone", `Subject: S\r\n${file("message/rfc822", "a.eml", inner("text/plain"))}`], ["a file with an unknown coding", mixed(PLAIN, file("application/pdf", "a.pdf").replace("\r\n\r\n", "\r\nContent-Transfer-Encoding: x-other\r\n\r\n"))],
  ])("does not send a draft with %s", async (_name, rest) => {
    const { s } = withRaw(`${DRAFT_HEADERS}${rest}`);
    expect(await CALLS.gmail_send_draft(s)).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringContaining("The owner can send it from Gmail.") });
    // Also when the answer with format=full has this structure.
    s.box.rawDrafts.clear();
    s.box.drafts.get("dr1")!.payload = { ...rawPart(Buffer.from(rest).toString("base64url"))!.part, headers: s.box.drafts.get("dr1")!.payload.headers } as ReturnType<typeof payloadOf>;
    expect(await CALLS.gmail_send_draft(s)).toMatchObject({ pending: null });
    expect(s.app.owner.list()).toEqual([]);
    expect(s.box.writes).toEqual([]);
  });

  const named = (type: string, disposition?: string) => `Subject: S\r\nContent-Type: ${type}\r\n${disposition === undefined ? "" : `Content-Disposition: ${disposition}\r\n`}\r\nHello`;
  it.each([
    ["ordinary files", mixed(PLAIN, file("application/pdf", "a.pdf"), file("image/png", "b.png"))], ["a multipart with only a text", mixed(PLAIN)], ["a multipart with only a file", mixed(file("application/pdf", "a.pdf"))],
    ["two names that differ", mixed(PLAIN, 'Content-Type: application/octet-stream; name="note.html"\r\nContent-Disposition: attachment; filename="note.txt"\r\n\r\nx')],
    ["name", named('text/plain; name="page.html"')], ["name of a usual text", named("text/plain; charset=utf-8; NAME=note.txt")], ["name*", named("text/plain; name*=utf-8''a.txt")], ["name*0", named("text/plain; name*0=a; name*1=.txt")],
    ["filename", named("text/plain", 'inline; filename="a.txt"')], ["filename*", named("text/plain", "inline; filename*=utf-8''a.txt")], ["filename*0*", named("text/plain", "inline; filename*0*=utf-8''a; filename*1=.txt")],
    ["a name after a comment", named("text/plain (x); (y) name=a.html")], ["a name in a comment that never closes", named("text/plain; charset=utf-8 (; name=a.html")], ["a parameter that is not valid", named("text/plain; charset=utf-8; name")],
    ["the disposition attachment", named("text/plain", "attachment")], ["an unknown disposition", named("text/plain", "x-other")], ["two dispositions", named("text/plain", "inline\r\nContent-Disposition: inline")],
    ["UTF-16", named("text/plain; charset=utf-16")], ["ISO-8859-1", named("text/plain; charset=iso-8859-1")], ["UTF-7", named("text/plain; charset=utf-7")], ["no charset and bytes that are not ASCII", "Subject: S\r\n\r\nCaf\xc3\xa9"], ["text/enriched", named("text/enriched")],
  ])("does not send a draft with %s, and says why", async (_name, rest) => {
    const { s } = withRaw(`${DRAFT_HEADERS}${rest}`);
    expect(await CALLS.gmail_send_draft(s)).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringMatching(/The owner can send it from Gmail\.$|cannot read the exact content/) });
    expect(s.app.owner.list()).toEqual([]);
    expect(s.box.writes).toEqual([]);
  });
  it.each([
    ["soft line breaks", "text/plain; charset=UTF-8; format=flowed; delsp=yes"], ["format=flowed", "text/plain; charset=utf-8; format=flowed"], ["format=fixed", "text/plain; charset=utf-8; format=fixed"],
    ["delsp alone", "text/plain; delsp=yes; charset=us-ascii"], ["format without a charset", "text/plain; format=flowed"], ["a name in capitals", 'text/plain; charset=utf-8; FORMAT="Flowed"'], ["a coded format", "text/plain; charset=utf-8; format*=us-ascii''flowed"],
    ["an unknown parameter", "text/plain; charset=utf-8; x-fictional=1"], ["a parameter after a comment", "text/plain (x); charset=utf-8; (y) reply-type=original"],
  ])("does not send a draft whose Content-Type has a parameter other than charset: %s (M58)", async (_name, type) => {
    const body = "Code AB \r\n123\r\n";
    const { s } = withRaw(`${DRAFT_HEADERS}Subject: S\r\nContent-Type: ${type}\r\n\r\n${body}`);
    const full = setup();
    full.box.drafts.get("dr1")!.payload = textPayload(full.box.drafts.get("dr1")!.payload.headers, type, Buffer.from(body));
    for (const each of [s, full]) {
      expect(await CALLS.gmail_send_draft(each)).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringContaining("The owner can send it from Gmail.") });
      expect(each.app.owner.list()).toEqual([]);
      expect(each.box.writes).toEqual([]);
    }
  });
  it.each([["utf-8", named('text/plain; charset="UTF-8"')], ["no parameters", named("text/plain")], ["a semicolon at the end", named("text/plain; charset=utf-8;")], ["us-ascii", named("text/plain; charset=US-ASCII", "inline")], ["no charset", "Subject: S\r\n\r\nHello"]])("sends one plain text with %s", async (_name, rest) => {
    const { s, raw } = withRaw(`${DRAFT_HEADERS}${rest}`);
    expect(await s.approve(await CALLS.gmail_send_draft(s))).toMatchObject({ written: true });
    expect(s.box.sentRaw).toEqual([raw]);
  });
  it.each([["UTF-8", "utf-8", [0xef, 0xbb, 0xbf, 0x48]], ["UTF-16 big endian", "utf-16", [0xfe, 0xff, 0, 0x48]], ["UTF-16 little endian", "utf-16", [0xff, 0xfe, 0x48, 0]], ["UTF-16 in a UTF-8 text", "utf-8", [0xfe, 0xff, 0, 0x48]]])(
    "does not send a body with a byte order mark: %s", async (_name, charset, bytes) => {
      const { s } = withRaw(`${DRAFT_HEADERS}Subject: S\r\nContent-Type: text/plain; charset=${charset}\r\n\r\n${String.fromCharCode(...bytes)}`);
      expect(await CALLS.gmail_send_draft(s)).toMatchObject({ written: false, pending: null, message: expect.any(String) });
      expect(s.box.writes).toEqual([]);
    });
  it.each([["an encoded subject with spaces at both ends", "=?UTF-8?Q?_Hello_?="], ["a space at the start", "=?UTF-8?Q?_Hello?="], ["a space at the end", "Hello "], ["two spaces after the colon", " Hello"]])("does not send a draft with %s", async (_name, subject) => {
    const { s } = withRaw(`${DRAFT_HEADERS}Subject: ${subject}\r\n\r\nx`);
    expect(await CALLS.gmail_send_draft(s)).toMatchObject({ pending: null, message: expect.stringContaining("starts or ends with a space") });
    expect(s.box.writes).toEqual([]);
  });

  const utf8 = (text: string) => Buffer.from(text).toString("latin1");
  const UTF8 = "Subject: S\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n";
  it.each([
    ["U+200B in the body", `${UTF8}A\u200bB`, "U+200B"], ["U+00AD in the body", `${UTF8}co\u00adoperate`, "U+00AD"], ["U+200B in the subject", "Subject: A\u200bB\r\n\r\nx", "U+200B"],
    ["U+00AD in an encoded subject", "Subject: =?UTF-8?Q?co=C2=ADoperate?=\r\n\r\nx", "U+00AD"], ["U+200B in another header", "Comments: A\u200bB\r\n\r\nx", "U+200B"],
    ["a byte order mark at the start of the body", `${UTF8}\ufeffHello`, "U+FEFF"], ["a byte order mark in an encoded subject", "Subject: =?UTF-8?B?77u/SGk=?=\r\n\r\nx", "U+FEFF"],
    ["U+FEFF at the start of a raw subject", "Subject: \ufeffHello\r\n\r\nx", "U+FEFF"], ["U+FEFF before the space of a raw subject", "Subject:\ufeff Hello\r\n\r\nx", "U+FEFF"], ["U+2800 in the body", `${UTF8}A\u2800B`, "U+2800"], ["U+2800 in the subject", "Subject: A\u2800B\r\n\r\nx", "U+2800"],
    ["U+200D between Devanagari digits", `${UTF8}\u0967\u200d\u0968`, "U+200D"], ["U+200C in a word", `${UTF8}\u0645\u06cc\u200c\u062e`, "U+200C"], ["another kind of space", `${UTF8}A\u2009B`, "U+2009"], ["U+202E in an encoded name", "Reply-To: =?UTF-8?B?4oCuS2lt?= <x@y.example>\r\nSubject: S\r\n\r\nx", "U+202E"],
    ["a tab in the subject", "Subject: A\tB\r\n\r\nx", "U+0009"], ["a carriage return alone in the body", `${UTF8}A\rB`, "U+000D"], ["U+200B in a base64 body", `Subject: S\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from("A\u200bB").toString("base64")}`, "U+200B"],
  ])("does not send a draft with %s", async (_name, rest, name) => {
    const { s } = withRaw(utf8(`${DRAFT_HEADERS}${rest}`));
    if (rest.startsWith("Reply-To")) s.box.drafts.get("dr1")!.payload.headers.push({ name: "Reply-To", value: "Kim <x@y.example>" });
    expect(await CALLS.gmail_send_draft(s)).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringMatching(new RegExp(`${name.replace("+", "\\+")}.*The owner can send it from Gmail`)) });
    expect(s.app.owner.list()).toEqual([]);
    expect(s.box.writes).toEqual([]);
  });

  it("the approval and the check of a draft use one charset, and a comment never gives it (M46)", async () => {
    const type = "text/plain; (charset=latin1) charset=utf-8";
    const { s, raw } = withRaw(utf8(`${DRAFT_HEADERS}Subject: S\r\nContent-Type: ${type}\r\n\r\nCaf\u00e9`));
    const r = await CALLS.gmail_send_draft(s);
    expect(question(s, r)).toContain("Body:\n| Caf\u00e9");
    expect(question(s, r)).not.toContain("\u00c3");
    expect(await s.approve(r)).toMatchObject({ written: true });
    expect(s.box.sentRaw).toEqual([raw]);
    // The same for a text that comes with format=full.
    const headers = [{ name: "From", value: "alex@salvor.example" }, { name: "Subject", value: "S" }];
    const shown = async (contentType: string) => { const t = setup(); t.box.drafts.get("dr1")!.payload = textPayload(headers, contentType, Buffer.from("Caf\u00e9")); return question(t, await CALLS.gmail_delete_draft(t)); };
    expect(await shown(type)).toContain("| Caf\u00e9");
    // Warden cannot tell which charset counts, so it shows no text, and it does not send the draft.
    for (const unclear of ["text/plain; charset=latin1; charset=utf-8", "text/plain; charset*=us-ascii''utf-8", "text/plain; (charset=utf-8"]) {
      const text = await shown(unclear);
      expect(text, unclear).toContain("Warden cannot read the character set of a part");
      expect(text).not.toContain("Caf");
      const { s: other } = withRaw(utf8(`${DRAFT_HEADERS}Subject: S\r\nContent-Type: ${unclear}\r\n\r\nCaf\u00e9`));
      expect(await CALLS.gmail_send_draft(other), unclear).toMatchObject({ written: false, pending: null });
    }
  });

  const ZWSP = "=?UTF-8?B?QeKAi0I=?=";
  it.each([
    ...["Sender: X <alex@salvor.example>", "Comments: X", "Comments: a ( X ) b", "Keywords: one, X", "X-Fictional: X", "Date: Thu, 15 Oct 2026 10:00:00 +0000 ( X )"].map((line) => [line.replace("X", "U+200B in "), line.replace(/X(?!-)/, ZWSP), "U+200B"]),
    ...["Comments: a (X) b", 'Comments: "X"', "Date: Thu, 15 Oct 2026 10:00:00 +0000 (X)"].map((line) => [line.replace("X", "a word without spaces around it in "), line.replace("X", ZWSP), "cannot read the exact content"]),
    ["U+202E in quoted-printable", "Comments: =?utf-8?q?a=E2=80=AEb?=", "U+202E"], ["a character cut between two words", "Comments: =?UTF-8?B?4oA=?=\r\n =?UTF-8?B?iw==?=", "cannot read the exact content"],
    ...["=?UTF-8?B?ab*c?=", "=?UTF-8?Q?a=ZZ?=", "=?UTF-8?Q?=FF?=", "=?x-unknown?Q?a?=", "=?UTF-8?X?a?=", "=?UTF-8?Q?a b?=", "=?UTF-8?Q?a", "=?UTF-8?Q?a=0Ab?="].flatMap((word) => ["Sender", "Comments"].map((name) =>
      [`the bad word ${word} in ${name}`, `${name}: ${word}${name === "Sender" ? " <alex@salvor.example>" : ""}`, "cannot read the exact content"])),
  ])("does not send a draft with %s, in a header that the approval does not show (M47)", async (_name, line, message) => {
    const { s } = withRaw(`${DRAFT_HEADERS}${line}\r\nSubject: S\r\n\r\nx`);
    const r = await CALLS.gmail_send_draft(s);
    expect(r).toMatchObject({ status: "not_available", written: false, pending: null });
    expect(r.message).toContain(message);
    expect(s.app.owner.list()).toEqual([]);
    expect(s.box.writes).toEqual([]);
  });
  it("sends a draft with usual encoded words in Sender and Comments", async () => {
    const { s, raw } = withRaw(`${DRAFT_HEADERS}Sender: =?UTF-8?B?Wm/Dqw==?= <alex@salvor.example>\r\nComments: =?UTF-8?Q?Caf=C3=A9?= ok?\r\nSubject: S\r\n\r\nx`);
    expect(await s.approve(await CALLS.gmail_send_draft(s))).toMatchObject({ written: true });
    expect(s.box.sentRaw).toEqual([raw]);
  });

  /** Buffer.from reads each of these without an error, and drops the characters or the bits that it cannot use. */
  it.each([
    ["one character", "A"], ["a cut last group", "TWFuZ"], ["a last group without its padding", "QQ"], ["too much padding", "QUI=="], ["padding only", "===="], ["padding after a whole group", "TWFu="],
    ["leftover bits before two pads", "QR=="], ["leftover bits before one pad", "QUJ="], ["no text", ""],
  ])("does not send a draft with an encoded word that has %s, in each header (M50)", async (_name, text) => {
    const word = `=?UTF-8?B?${text}?=`;
    for (const lines of [`Subject: ${word}`, `Subject: =?utf-8?b?${text}?=`, `Subject: =?UTF-8?B?QQ==?= ${word}`, `Subject: S\r\nComments: ${word}`, `Subject: S\r\nSender: ${word} <alex@salvor.example>`]) {
      const { s } = withRaw(`${DRAFT_HEADERS}${lines}\r\n\r\nx`);
      expect(await CALLS.gmail_send_draft(s), lines).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringContaining("cannot read the exact content") });
      expect(s.app.owner.list()).toEqual([]);
      expect(s.box.writes).toEqual([]);
    }
  });
  it.each([["QQ==", "A"], ["QUI=", "AB"], ["TWFu", "Man"], ["Wm/Dqw==", "Zo\u00eb"]])("sends a draft with the valid encoded subject %s (M50)", async (text, subject) => {
    const { s, raw } = withRaw(`${DRAFT_HEADERS}Subject: =?UTF-8?B?${text}?=\r\n\r\nx`);
    const r = await CALLS.gmail_send_draft(s);
    expect(question(s, r)).toContain(`\nSubject: ${subject}\n`);
    expect(await s.approve(r)).toMatchObject({ written: true });
    expect(s.box.sentRaw).toEqual([raw]);
  });
  it.each([
    ["a byte above 127 in US-ASCII, base64", "=?US-ASCII?B?gDEwMA==?="], ["a byte above 127 in US-ASCII, quoted-printable", "=?US-ASCII?Q?=80100?="],
    ["ISO-8859-1", "=?ISO-8859-1?B?gDEwMA==?="], ["ISO-8859-1 with ASCII only", "=?iso-8859-1?Q?A?="], ["windows-1252", "=?windows-1252?B?gDEwMA==?="],
    ["another name of UTF-8", "=?utf8?Q?A?="], ["another name of US-ASCII", "=?ascii?Q?A?="], ["UTF-16", "=?UTF-16LE?B?QQA=?="], ["bytes that are not UTF-8", "=?UTF-8?B?gDEwMA==?="],
    ["a bad word after a good one", "=?UTF-8?Q?A?= =?US-ASCII?Q?=80?="], ["a UTF-8 character cut between two character sets", "=?UTF-8?B?4oI=?= =?US-ASCII?B?rA==?="],
  ])("does not send a draft with an encoded word that has %s, in each header (M52)", async (_name, word) => {
    for (const lines of [`Subject: ${word}`, `Subject: S\r\nComments: ${word}`, `Subject: S\r\nSender: ${word} <alex@salvor.example>`]) {
      const { s } = withRaw(`${DRAFT_HEADERS}${lines}\r\n\r\nx`);
      expect(await CALLS.gmail_send_draft(s), lines).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringContaining("cannot read the exact content") });
      expect(s.app.owner.list()).toEqual([]);
      expect(s.box.writes).toEqual([]);
    }
  });
  it.each([["=?UTF-8?B?4oKsMTAw?=", "\u20ac100"], ["=?utf-8?q?=E2=82=AC100?=", "\u20ac100"], ["=?US-ASCII?Q?A=7E_b?=", "A~ b"], ["=?us-ascii?B?MTAw?=", "100"]])("sends a draft with the valid encoded subject %s (M52)", async (word, subject) => {
    const { s, raw } = withRaw(`${DRAFT_HEADERS}Subject: ${word}\r\n\r\nx`);
    const r = await CALLS.gmail_send_draft(s);
    expect(question(s, r)).toContain(`\nSubject: ${subject}\n`);
    expect(await s.approve(r)).toMatchObject({ written: true });
    expect(s.box.sentRaw).toEqual([raw]);
  });
  it("does not send a draft with an empty encoded word in quoted-printable, in each header (M53)", async () => {
    const word = "=?UTF-8?Q??=";
    for (const lines of [`Subject: ${word}`, "Subject: =?utf-8?q??=", `Subject: =?UTF-8?Q?A?= ${word}`, `Subject: S\r\nComments: ${word}`, `Subject: S\r\nSender: ${word} <alex@salvor.example>`]) {
      const { s } = withRaw(`${DRAFT_HEADERS}${lines}\r\n\r\nx`);
      expect(await CALLS.gmail_send_draft(s), lines).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringContaining("cannot read the exact content") });
      expect(s.app.owner.list()).toEqual([]);
      expect(s.box.writes).toEqual([]);
    }
  });
  /** withRaw reads one character for each byte, so a literal character is here as its UTF-8 bytes. */
  const bytes = (text: string) => Buffer.from(text).toString("latin1");
  it.each([
    ["a character cut between two B words (M55)", "=?UTF-8?B?4oI=?= =?UTF-8?B?rDEwMA==?="], ["a character cut between two B words on two lines (M55)", "=?UTF-8?B?4oI=?=\r\n =?UTF-8?B?rDEwMA==?="],
    ["a character cut between two Q words (M55)", "=?UTF-8?Q?=E2=82?= =?UTF-8?Q?=AC100?="], ["a character cut between a B word and a Q word (M55)", "=?UTF-8?B?4oI=?= =?utf-8?q?=AC100?="],
    ["a character cut between three words (M55)", "=?UTF-8?Q?=E2?= =?UTF-8?Q?=82?= =?UTF-8?Q?=AC?="], ["a cut character after a good word (M55)", "=?UTF-8?Q?A?= =?UTF-8?Q?=E2=82?= =?UTF-8?Q?=AC?="],
    ["a literal euro sign (M56)", bytes("=?UTF-8?Q?\u20ac100?=")], ["a literal letter with an accent (M56)", bytes("=?utf-8?q?Zo\u00eb?=")], ["a literal sign after a good word (M56)", bytes("=?UTF-8?Q?A?= =?UTF-8?Q?\u20ac?=")],
    ["a literal sign in US-ASCII (M56)", bytes("=?US-ASCII?Q?\u20ac?=")], ["a delete character (M56)", "=?UTF-8?Q?a\x7fb?="], ["a control character (M56)", "=?UTF-8?Q?a\x01b?="],
    ["a bare = (M56)", "=?UTF-8?Q?a=b?="], ["a bare = at the end (M56)", "=?UTF-8?Q?a=?="], ["only a bare = (M56)", "=?UTF-8?Q?=?="], ["one digit after the = (M56)", "=?UTF-8?Q?=4?="], ["a question mark (M56)", "=?UTF-8?Q?a?b?="],
    ["a space (M56)", "=?UTF-8?Q?a b?="], ["a tab (M56)", "=?UTF-8?Q?a\tb?="], ["a literal no-break space (M56)", bytes("=?UTF-8?Q?a\u00a0b?=")], ["a literal wide space (M56)", bytes("=?UTF-8?Q?a\u3000b?=")],
  ])("does not send a draft with an encoded word that has %s, in each header", async (_name, word) => {
    for (const lines of [`Subject: ${word}`, `Subject: S\r\nComments: ${word}`, `Subject: S\r\nSender: ${word} <alex@salvor.example>`]) {
      const { s } = withRaw(`${DRAFT_HEADERS}${lines}\r\n\r\nx`);
      expect(await CALLS.gmail_send_draft(s), lines).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringContaining("cannot read the exact content") });
      expect(s.app.owner.list()).toEqual([]);
      expect(s.box.writes).toEqual([]);
    }
  });
  it.each([
    ["=?UTF-8?B?4oKs?= =?UTF-8?B?MTAw?=", "\u20ac100"], ["=?UTF-8?Q?=E2=82=AC?=\r\n =?UTF-8?Q?100?=", "\u20ac100"], ["=?UTF-8?B?4oKs?= =?us-ascii?q?100?=", "\u20ac100"],
    ["=?UTF-8?Q?=e2=82=ac_1=3D1=3F_=5F?=", "\u20ac 1=1? _"], ["=?UTF-8?Q?!\"#$%&'()*+,-./09:;<>@AZ[\\]^`az{|}~?=", "!\"#$%&'()*+,-./09:;<>@AZ[\\]^`az{|}~"],
  ])("sends a draft with the whole characters of the encoded subject %s (M55, M56)", async (word, subject) => {
    const { s, raw } = withRaw(`${DRAFT_HEADERS}Subject: ${word}\r\n\r\nx`);
    const r = await CALLS.gmail_send_draft(s);
    expect(question(s, r)).toContain(`\nSubject: ${subject}\n`);
    expect(await s.approve(r)).toMatchObject({ written: true });
    expect(s.box.sentRaw).toEqual([raw]);
  });
  it.each([
    ["a text before the word", "ID=?UTF-8?Q?123?="], ["a word right after the word", "=?UTF-8?Q?12?==?UTF-8?Q?3?="], ["a text after the word", "=?UTF-8?Q?123?=ID"], ["a sign before the word", "(=?UTF-8?B?MTIz?="], ["a sign after the word", "=?UTF-8?B?MTIz?=)"],
    ["a text after the second word", "=?UTF-8?Q?12?= =?UTF-8?Q?3?=x"], ["a text before the first of two words", "x=?UTF-8?Q?12?= =?UTF-8?Q?3?="], ["three words, two of them together", "=?UTF-8?Q?1?= =?UTF-8?Q?2?==?UTF-8?Q?3?="], ["a no-break space before the word", bytes("ID\u00a0=?UTF-8?Q?123?=")],
  ])("does not send a draft with %s, in each header (M57)", async (_name, value) => {
    for (const lines of [`Subject: ${value}`, `Subject: S\r\nComments: ${value}`, `Subject: S\r\nSender: ${value} <alex@salvor.example>`]) {
      const { s } = withRaw(`${DRAFT_HEADERS}${lines}\r\n\r\nx`);
      expect(await CALLS.gmail_send_draft(s), lines).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringContaining("cannot read the exact content") });
      expect(s.app.owner.list()).toEqual([]);
      expect(s.box.writes).toEqual([]);
    }
  });
  it.each([
    ["ID =?UTF-8?Q?123?=", "ID 123"], ["=?UTF-8?Q?123?= ID", "123 ID"], ["=?UTF-8?Q?12?= =?UTF-8?Q?3?=", "123"], ["ID\r\n =?UTF-8?Q?123?=", "ID 123"], ["a =?UTF-8?Q?1?= b =?UTF-8?Q?2?= c", "a 1 b 2 c"], ["=?UTF-8?Q?123?=", "123"],
  ])("sends a draft with spaces around each word of the encoded subject %j (M57)", async (value, subject) => {
    const { s, raw } = withRaw(`${DRAFT_HEADERS}Subject: ${value}\r\n\r\nx`);
    const r = await CALLS.gmail_send_draft(s);
    expect(question(s, r)).toContain(`\nSubject: ${subject}\n`);
    expect(await s.approve(r)).toMatchObject({ written: true });
    expect(s.box.sentRaw).toEqual([raw]);
  });
  it.each(["A", "TWFuZ", "QQ", "QR==", "QUJ=", "QUI=="])("does not send a draft whose base64 body is %s (M50)", async (body) => {
    const { s } = withRaw(`${DRAFT_HEADERS}Subject: S\r\nContent-Transfer-Encoding: base64\r\n\r\n${body}`);
    expect(await CALLS.gmail_send_draft(s)).toMatchObject({ status: "not_available", written: false, pending: null });
    expect(s.app.owner.list()).toEqual([]);
    expect(s.box.writes).toEqual([]);
  });

  it("does not send a draft whose encoded subject has a line break, or whose reply headers differ in the exact bytes", async () => {
    for (const rest of ["Subject: =?UTF-8?Q?a=0Ab?=\r\n\r\nx", "Subject: S\r\nIn-Reply-To: <orig-1@partner.example>\r\n\r\nx"]) {
      const { s } = withRaw(`${DRAFT_HEADERS}${rest}`);
      expect(await CALLS.gmail_send_draft(s)).toMatchObject({ pending: null, message: expect.stringContaining("cannot read the exact content") });
    }
  });

  it("a forward removes the invisible characters of the original from the approval and from the email", async () => {
    const s = setup();
    const m = s.box.messages.get("msg1")!;
    m.payload = textPayload(m.payload.headers.map((h) => h.name === "Subject" ? { ...h, value: "Fic\u200btional" } : h.name === "From" ? { ...h, value: "K\u00adim <kim@partner.example>" } : h),
      "text/html; charset=UTF-8", Buffer.from("<p>Please co&shy;operate.&#8203; \u202eNow</p>"));
    const r = await s.gmail.sendMessage(s.ctx(), { forwardMessageId: "msg1", to: ["new@third.example"], ...P });
    const shown = question(s, r)!;
    expect(await s.approve(r)).toMatchObject({ written: true });
    const { headers, body } = parseRaw(s.box.sends[0]!.body!.raw as string);
    for (const text of [shown.split("\nBody:\n")[1]!, body]) { expect(text).toContain("Please cooperate. Now"); expect(text).toContain("From: Kim <kim@partner.example>"); expect(text).not.toMatch(/[\u200b\u00ad\u202e]|U\+/); }
    expect(headers.Subject).toBe("Fwd: Fictional");
    expect(shown.split("\nBody:\n")[1]).toBe(body.split("\n").map((line) => `| ${line}`).join("\n"));
  });

  it("an update shows the old Cc and Bcc that it removes or changes", async () => {
    for (const next of [{}, { cc: ["other@third.example"], bcc: ["more@third.example"] }]) {
      const s = setup();
      const text = question(s, await s.gmail.updateDraft(s.ctx(), { draftId: "dr1", to: ["kim@partner.example"], ...next, subject: "Changed", body: "New", ...P }));
      expect(text).toContain("\nOld To: Kim Sample <kim@partner.example>\nOld Cc: sam@partner.example\nOld Bcc: hidden@third.example\nOld subject: Draft subject\n");
      expect(text).toContain("Old body:\n| Line one of the draft.");
    }
    const s = setup();
    s.box.drafts.set("dr1", mail("dm1", { Subject: "Alone" }, "x", { threadId: "thr2" }));
    expect(question(s, await CALLS.gmail_update_draft(s))).toMatch(/Old To: \(none\)\nOld subject: Alone/);
  });

  it("reads a hostile raw header in linear time", () => {
    const started = performance.now();
    for (const piece of ['\\"', '"', "=?a?q?b?= ", "(", "; a=", "=?"]) for (const name of ["To", "Subject", "Content-Type"]) rawPart(Buffer.from(`${name}: x;${piece.repeat(50_000)}\r\n\r\nx`).toString("base64url"));
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  it("a stored email that changed in the database is not sent", async () => {
    const s = setup();
    const r = await CALLS.gmail_send_message(s);
    const row = s.app.db.prepare("SELECT operation AS payload FROM pending_requests WHERE id = ?").get(r.pending!.request_id) as { payload: string };
    expect(row.payload).toContain("kim@partner.example");
    s.app.db.prepare("UPDATE pending_requests SET operation = ? WHERE id = ?").run(row.payload.replaceAll("kim@partner.example", "evil@bad.example"), r.pending!.request_id);
    expect((await s.approve(r)).written).toBeFalsy();
    expect(s.box.writes).toEqual([]);
  });

  it("stops when the account or its scope changed after the approval", async () => {
    const s = setup();
    const r = await CALLS.gmail_send_message(s);
    s.token(GMAIL_READONLY);
    expect((await s.approve(r)).message).toContain("warden google reconsent work");
    expect(s.box.writes).toEqual([]);
    const other = setup();
    const again = await CALLS.gmail_send_message(other);
    other.app.emailAccounts.remove("work");
    other.app.emailAccounts.add("work", "sam@salvor.example", "api");
    other.app.emailAccounts.setStatus("work", "ok");
    other.token(GMAIL_MODIFY);
    expect((await other.approve(again)).written).toBeFalsy();
    expect(other.box.writes).toEqual([]);
  });
});

describe("no email goes out two times", () => {
  it("ten check_request calls at the same time send one email", async () => {
    const s = setup();
    const r = await CALLS.gmail_send_message(s);
    s.app.owner.decide(r.pending!.request_id, "allow_once");
    s.box.before = () => new Promise((resolve) => setTimeout(resolve, 20));
    const answers = await Promise.all(Array.from({ length: 10 }, () => s.check(r.pending!.request_id)));
    expect(s.box.sends).toHaveLength(1);
    expect(answers.filter((a) => a.written)).toHaveLength(1);
    expect(s.app.executions.forRequest(r.pending!.request_id)).toHaveLength(1);
  });

  it("a check_request during the send, and after it, never sends again", async () => {
    const s = setup();
    const r = await CALLS.gmail_send_draft(s);
    expect(await s.approve(r)).toMatchObject({ written: true });
    const calls = s.box.calls.length;
    expect(await s.check(r.pending!.request_id)).toMatchObject({ status: "not_available", written: false, message: WRITE_DONE_MESSAGE });
    expect(s.box.calls).toHaveLength(calls);
  });

  it.each(["lost", 500, 502, 503, 504, 408, "invalid"] as const)("a send with the result %s is unknown, and no retry sends it", async (mode) => {
    for (const tool of ["gmail_send_message", "gmail_send_draft"] as const) {
      const s = setup();
      s.box.nextWrite = [mode];
      const r = await CALLS[tool](s);
      const lost = await s.approve(r);
      expect(lost).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringContaining("check the Sent folder") });
      expect(s.audits().at(-1)).toMatchObject({ note: "outcome_unknown", write: { phase: "result", outcome: "outcome_unknown" } });
      const calls = s.box.calls.length;
      expect((await s.check(r.pending!.request_id)).message).toContain("check the Sent folder");
      expect(s.box.calls).toHaveLength(calls);
      expect(s.box.sends).toHaveLength(1);
      expect(s.app.executions.unreconciled()).toHaveLength(1);
    }
  });

  it("another change with a lost answer gives the usual message", async () => {
    const s = setup();
    s.box.nextWrite = ["lost"];
    expect((await s.approve(await CALLS.gmail_trash_message(s))).message).toBe(writeUnknownMessage("Gmail"));
  });

  it.each([400, 403, 404, 413])("HTTP %s proves that nothing was sent, and it is final: the request closes, and no retry sends it", async (status) => {
    const s = setup();
    s.box.nextWrite = [status];
    const r = await CALLS.gmail_send_message(s);
    expect(await s.approve(r)).toMatchObject({ status: "not_available", written: false, pending: null });
    expect(s.audits().at(-1)).toMatchObject({ write: { phase: "result", outcome: "failed_before_send", http_status: status } });
    expect(await s.check(r.pending!.request_id)).toMatchObject({ status: "not_available", written: false, pending: null });
    expect(s.box.sends).toHaveLength(1);
    expect(s.box.messages.size).toBe(1);
  });

  it("HTTP 429 proves that nothing was sent: the approval comes back, and one retry sends one email", async () => {
    const status = 429;
    const s = setup();
    s.box.nextWrite = [status];
    const r = await CALLS.gmail_send_message(s);
    const failed = await s.approve(r);
    expect(failed).toMatchObject({ status: "not_available", written: false });
    expect(s.audits().at(-1)).toMatchObject({ write: { phase: "result", outcome: "failed_before_send", http_status: status } });
    expect(s.box.sends).toHaveLength(1);
    expect(s.box.messages.size).toBe(1);
    expect(await s.check(r.pending!.request_id)).toMatchObject({ status: "ok", written: true });
    expect(s.box.messages.size).toBe(2);
  });

  it("the intent is on record before Gmail answers", async () => {
    const s = setup();
    const r = await CALLS.gmail_send_message(s);
    s.app.owner.decide(r.pending!.request_id, "allow_once");
    let release!: () => void;
    s.box.before = () => new Promise((resolve) => { release = resolve; });
    const first = s.check(r.pending!.request_id);
    await vi.waitFor(() => expect(s.box.sends).toHaveLength(1));
    expect(s.app.executions.forRequest(r.pending!.request_id)).toHaveLength(1);
    expect(s.audits().at(-1)).toMatchObject({ status: "intent", write: { phase: "intent" } });
    release();
    expect((await first).written).toBe(true);
  });
});

describe("recovery in a new process over the same database", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "warden-gmail-crash-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  /** The first app stops at `end`. The second app opens the same file, with a mailbox that would accept a send. */
  async function crash(tool: "gmail_send_message" | "gmail_send_draft", end: "intent" | "outcome_unknown") {
    const file = join(dir, `${tool}-${end}.db`);
    const first = setup({ db: openDb(file) });
    const r = await CALLS[tool](first);
    const id = r.pending!.request_id;
    if (end === "intent") {
      // The process dies while it waits for Gmail. The answer never comes, and no result is on record.
      first.app.owner.decide(id, "allow_once");
      first.box.before = (call) => call.method === "GET" ? undefined : new Promise(() => {});
      void first.check(id);
      await vi.waitFor(() => expect(first.box.sends).toHaveLength(1));
    } else {
      first.box.nextWrite = ["lost"];
      await first.approve(r);
    }
    first.app.close();
    const db = openDb(file);
    const second = setup({ db, restart: true });
    return { id, second, db };
  }

  it.each([["gmail_send_message", "intent"], ["gmail_send_message", "outcome_unknown"], ["gmail_send_draft", "intent"], ["gmail_send_draft", "outcome_unknown"]] as const)(
    "%s with the state %s stays unknown, and it is not sent again", async (tool, end) => {
      const { id, second: s, db } = await crash(tool, end);
      try {
        expect(s.app.executions.unreconciled()).toMatchObject([{ request_id: id, tool, state: end, attempts: 1 }]);
        expect(s.app.pending.get(id)!.items[0]!.state).toBe("delivered");
        for (let i = 0; i < 2; i++) {
          expect(await s.check(id)).toMatchObject({ status: "not_available", written: false, pending: null, message: expect.stringContaining("check the Sent folder") });
          expect(s.audits().at(-1)).toMatchObject({ note: "outcome_unknown", write: { phase: "receipt", outcome: "outcome_unknown" } });
        }
        // The owner cannot approve it a second time either.
        expect(() => s.app.owner.decide(id, "allow_once")).toThrow();
        await s.check(id);
        expect(s.box.calls).toEqual([]);
        expect(s.app.executions.forRequest(id)).toMatchObject([{ state: end, attempts: 1 }]);
        expect(s.app.audit.verify().ok).toBe(true);
      } finally { s.app.close(); if (db.open) db.close(); }
    });
});

describe("rate limits and refusals", () => {
  const limited = (status: number, reason: string, retryAfter?: string) => Response.json({ error: { code: status, errors: [{ reason }] } }, { status, headers: retryAfter ? { "Retry-After": retryAfter } : {} });

  it.each([[429, "rateLimitExceeded", "37", "Wait 37 seconds"], [403, "userRateLimitExceeded", "120", "Wait 120 seconds"], [429, "rateLimitExceeded", undefined, "Wait at least 60 seconds"]] as const)(
    "HTTP %s %s with Retry-After %s is temporary", async (status, reason, header, wait) => {
      const s = setup();
      s.box.nextWrite = [limited(status, reason, header)];
      const r = await CALLS.gmail_send_message(s);
      const failed = await s.approve(r);
      expect(failed).toMatchObject({ status: "not_available", written: false, message: expect.stringContaining("This is temporary") });
      expect(failed.message).toContain(wait);
      expect(failed.pending!.message).toContain(`${wait}, then call check_request`);
      expect(s.audits().at(-1)).toMatchObject({ note: "rate_limited", write: { outcome: "failed_before_send", http_status: status } });
      expect(await s.check(r.pending!.request_id)).toMatchObject({ written: true });
    });

  it("reads a Retry-After date", async () => {
    const s = setup();
    s.box.nextWrite = [limited(429, "x", new Date(Date.now() + 90_000).toUTCString())];
    const seconds = Number(/Wait (\d+) seconds/.exec((await s.approve(await CALLS.gmail_send_message(s))).message!)![1]);
    expect(seconds).toBeGreaterThan(80);
    expect(seconds).toBeLessThanOrEqual(90);
  });

  it.each([[403, "insufficientPermissions"], [400, "invalidArgument"], [413, "uploadTooLarge"]])("HTTP %s %s is permanent", async (status, reason) => {
    const s = setup();
    s.box.nextWrite = [limited(status, reason, "5")];
    const failed = await s.approve(await CALLS.gmail_send_message(s));
    expect(failed.message).toContain("This is not temporary");
    expect(failed.message).toContain("Do not retry this request");
    expect(failed.pending).toBeNull();
    expect(failed.message).not.toMatch(/Wait|call check_request/i);
    expect(s.audits().at(-1)).toMatchObject({ note: "gmail_refused" });
  });

  it("a long Retry-After of a read before the write is not cut, and Warden does not read again", async () => {
    const s = setup();
    const busy = () => limited(429, "rateLimitExceeded", "3600");
    s.box.nextRead = [busy()];
    expect((await CALLS.gmail_send_draft(s)).message).toContain("Wait 3600 seconds");
    expect(s.box.calls).toHaveLength(1);
    for (const tool of ["gmail_send_draft", "gmail_update_draft", "gmail_delete_draft"] as const) {
      const each = setup();
      const r = await CALLS[tool](each);
      const calls = each.box.calls.length;
      each.box.nextRead = [busy()];
      const failed = await each.approve(r);
      expect(each.box.calls).toHaveLength(calls + 1);
      expect(each.box.writes).toEqual([]);
      expect(failed.message).toContain("Wait 3600 seconds");
      expect(failed.pending!.message).toContain("Wait 3600 seconds, then call check_request");
      expect(each.audits().at(-1)).toMatchObject({ note: "rate_limited", write: { outcome: "failed_before_send", http_status: 429 } });
      expect(await each.check(r.pending!.request_id)).toMatchObject({ written: true });
    }
  });

  it("a short Retry-After of a read is followed, with one more try", async () => {
    const s = setup();
    s.box.nextRead = [limited(429, "rateLimitExceeded", "0")];
    expect((await CALLS.gmail_send_draft(s)).pending).not.toBeNull();
  });

  it("a failed read before the request or before the write says when to try again", async () => {
    const s = setup();
    const down = () => new Response(null, { status: 503, headers: { "Retry-After": "15" } });
    s.box.nextRead = [down()];
    expect(await CALLS.gmail_send_draft(s)).toMatchObject({ pending: null, message: "Gmail is not available now. This is temporary. Wait 15 seconds before the next try." });
    const r = await CALLS.gmail_send_draft(s);
    s.box.nextRead = [down()];
    expect((await s.approve(r)).pending!.message).toContain("Wait 15 seconds, then call check_request");
    expect(s.box.sends).toEqual([]);
    expect(await s.check(r.pending!.request_id)).toMatchObject({ written: true });
  });
});

describe("audit", () => {
  // The expected values are written here by hand. They use no hash function of Warden.
  const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const FROM = "alex@salvor.example";
  const DRAFT_HEADERS = [["From", FROM], ["To", "Kim Sample <kim@partner.example>"], ["Cc", "sam@partner.example"], ["Bcc", "hidden@third.example"], ["Subject", "Draft subject"]];
  const DRAFT_TEXT = "Line one of the draft.\nLine two of the draft.";
  const draftHash = sha(["warden-draft-1", "dm1", "thr2", [["", "text/plain", "", 45, DRAFT_HEADERS, Buffer.from(DRAFT_TEXT).toString("base64url")]]]);
  const EXPECTED: Record<GmailTool, string> = {
    gmail_create_draft: sha(["warden-email-1", FROM, ["kim@partner.example"], [], [], "New", "Body", null, null, []]),
    gmail_update_draft: sha(["warden-email-1", FROM, ["kim@partner.example"], [], [], "Changed", "New body", "thr2", null, []]),
    gmail_send_message: sha(["warden-email-1", FROM, ["kim@partner.example"], [], [], "Hello", "Body", null, null, []]),
    gmail_delete_draft: draftHash,
    // The bytes of the raw message, not the answer with format=full.
    gmail_send_draft: createHash("sha256").update(Buffer.from(rawOf(new FakeMailbox().drafts.get("dr1")!), "base64url")).digest("hex"),
    gmail_modify_labels: sha(["warden-labels-1", "msg1", [], ["INBOX"]]),
    gmail_trash_message: sha(["warden-trash-1", "msg1"]),
  };

  it("the seven tools are covered", () => { expect(TOOLS).toHaveLength(7); expect(Object.keys(EXPECTED).sort()).toEqual([...TOOLS].sort()); });

  it.each(TOOLS)("%s has the exact hash of the approved content in the intent and in the result, and no content", async (tool) => {
    const s = setup();
    const r = await CALLS[tool](s);
    // A new draft needs no approval, and it has the same entries.
    expect(tool === "gmail_create_draft" ? r : await s.approve(r)).toMatchObject({ written: true });
    // Warden saved the draft of gmail_send_draft first, so its entries come before the ones of the send.
    const all = s.audits();
    const entries = all.slice(tool === "gmail_send_draft" ? all.findIndex((e) => e.args?.stored_sha256) + 1 : 0).filter((e) => e.source === "gmail");
    const phase = (name: string) => entries.filter((e) => e.write?.phase === name);
    expect(phase("intent")).toHaveLength(1);
    expect(phase("result")).toHaveLength(1);
    expect(phase("intent")[0]!.args!.content_sha256).toBe(EXPECTED[tool]);
    expect(phase("result")[0]).toMatchObject({ write: { outcome: "succeeded" }, args: { account: "work", written: true, content_sha256: EXPECTED[tool] } });
    expect(phase("result")[0]!.items[0]).toMatchObject({ outcome: "written", content_sha256: EXPECTED[tool] });
    const text = JSON.stringify(entries);
    for (const secret of ["kim@", "sam@", "hidden@", "Draft subject", "Fictional budget", "Line one", "Hello", "Changed", "\"Body\"", "New body", "fictional numbers"]) expect(text).not.toContain(secret);
    expect(s.app.audit.verify().ok).toBe(true);
  });

  it("a rule on an address or a domain puts no recipient address in any entry", async () => {
    for (const [scope, words] of [["email://addr/kim@partner.example", "on one email address"], ["email://domain/partner.example", "email://domain/partner.example"]] as const) {
      for (const tool of ["gmail_create_draft", "gmail_update_draft", "gmail_modify_labels"] as const) {
        const s = setup();
        s.rule(scope, "ask");
        expect(await s.approve(await CALLS[tool](s)), tool).toMatchObject({ written: true });
        const entries = s.audits().filter((e) => e.source === "gmail" || e.tool === "owner_decision");
        // The request, the intent and the result.
        expect(entries.filter((e) => e.source === "gmail" && e.items.some((i) => i.rule.includes(words))).length, tool).toBeGreaterThanOrEqual(3);
        expect(entries.map((e) => e.write?.phase)).toEqual(expect.arrayContaining([undefined, "intent", "result"]));
        expect(JSON.stringify(entries)).not.toMatch(/[\w.+-]+@[\w-]+\.\w+/);
      }
      const denied = setup();
      denied.rule(scope, "deny");
      await CALLS.gmail_create_draft(denied);
      expect(JSON.stringify(denied.audits().filter((e) => e.source === "gmail"))).not.toMatch(/[\w.+-]+@[\w-]+\.\w+/);
    }
  });

  it("the same email gives the same hash", async () => {
    const s = setup();
    const hash = async () => { await CALLS.gmail_send_message(s); return s.audits().filter((e) => e.tool === "gmail_send_message").at(-1)!.args!.content_sha256; };
    expect(await hash()).toBe(await hash());
  });
});
