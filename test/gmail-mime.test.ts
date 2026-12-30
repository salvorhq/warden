import { describe, expect, it } from "vitest";
import { headerAddresses } from "../src/gmail/api.js";
import { contentTypeOf } from "../src/gmail/raw.js";
import { bodyContent, buildMime, checkEmail, emailHash, EmailInputError, exactMessageIds, messageIds, rawMessage, recipients, replyToHeader, replyToValue, subjectText, type EmailContent } from "../src/gmail/mime.js";
import { withoutHidden } from "../src/gmail/characters.js";
import { decodeTextPart } from "../src/messages/email/body.js";
import { visible, visibleLine } from "../src/gmail/text.js";
import { parseRaw } from "./helpers/fake-gmail-write.js";

const email = (over: Partial<EmailContent> = {}): EmailContent => ({
  from: "alex@salvor.example", to: ["kim@partner.example"], cc: [], bcc: [], subject: "Hello", body: "Text", threadId: null, inReplyTo: null, references: [], ...over,
});

describe("the MIME message", () => {
  it("holds every recipient, the threading headers and the exact body, as base64url", () => {
    const parsed = parseRaw(rawMessage(email({ to: ["kim@partner.example", "sam@partner.example"], cc: ["cc@third.example"], bcc: ["bcc@third.example"],
      inReplyTo: "<b@x.example>", references: ["<a@x.example>", "<b@x.example>"], body: "Line one\n\n.\nTo: evil@bad.example\n--boundary\nEnd" })));
    expect(parsed.headers).toMatchObject({ From: "alex@salvor.example", To: "kim@partner.example, sam@partner.example", Cc: "cc@third.example", Bcc: "bcc@third.example",
      "In-Reply-To": "<b@x.example>", References: "<a@x.example> <b@x.example>", "Content-Type": "text/plain; charset=UTF-8" });
    expect(parsed.body).toBe("Line one\n\n.\nTo: evil@bad.example\n--boundary\nEnd");
  });

  it("has one valid Date header from the clock", () => {
    const at = new Date("2026-01-05T03:04:05.678Z");
    expect(buildMime(email(), at)).toMatch(/^Date: Mon, 05 Jan 2026 03:04:05 \+0000\r\n/);
    expect(parseRaw(rawMessage(email(), at)).headers.Date).toBe("Mon, 05 Jan 2026 03:04:05 +0000");
    const before = Math.floor(Date.now() / 1000) * 1000;
    const date = parseRaw(rawMessage(email())).headers.Date!;
    expect(date).toMatch(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} \+0000$/);
    expect(Date.parse(date)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(date)).toBeLessThanOrEqual(Date.now());
  });

  it("encodes UTF-8 subjects and bodies, with short lines and whole characters", () => {
    const subject = "Reunião de orçamento 📅 ".repeat(12).trim();
    const body = "Olá, Zoë 👋\n日本語 ".repeat(200);
    const parsed = parseRaw(rawMessage(email({ subject, body })));
    expect(parsed.headers.Subject).toBe(subject);
    expect(parsed.body).toBe(body);
    for (const line of parsed.source.split("\r\n")) expect(line.length).toBeLessThanOrEqual(76);
    expect(parsed.source).toMatch(/^[\x00-\x7f]*$/);
  });

  it("encodes an ASCII subject that looks like an encoded word, so the reader sees the approved text", () => {
    const tricky = "=?UTF-8?B?ZXZpbA==?=";
    expect(buildMime(email({ subject: tricky }))).not.toContain(`Subject: ${tricky}`);
    expect(buildMime(email({ subject: "Plain" }))).toContain("Subject: Plain\r\n");
  });

  it("gives one hash for one content, and another hash for each changed field", () => {
    const base = emailHash(email());
    expect(emailHash({ ...email() })).toBe(base);
    const changes: Array<Partial<EmailContent>> = [{ from: "x@salvor.example" }, { to: [] }, { cc: ["a@b.example"] }, { bcc: ["a@b.example"] }, { subject: "Hello " }, { body: "Text " },
      { threadId: "t" }, { inReplyTo: "<a@b.example>" }, { references: ["<a@b.example>"] }];
    expect(new Set([base, ...changes.map((c) => emailHash(email(c)))]).size).toBe(changes.length + 1);
  });
});

describe("the character set of a text part", () => {
  const decode = (bytes: number[] | Buffer, type: string) => {
    const read = contentTypeOf({ headers: [{ name: "Content-Type", value: type }] });
    return read && decodeTextPart(Buffer.from(bytes as number[]).toString("base64url"), read.charset);
  };

  it.each([
    [Buffer.from("Café", "latin1"), "text/plain; charset=ISO-8859-1", "Café"], [Buffer.from("Café", "latin1"), 'text/plain; format=flowed; CharSet="iso-8859-1"', "Café"],
    [[0x93, 0x48, 0x69, 0x94, 0x80], "text/plain; charset=windows-1252", "\u201cHi\u201d\u20ac"], [[0x93, 0xfa], "text/html; charset=Shift_JIS", "日"],
    [Buffer.from("Café"), "text/plain; charset=utf-8", "Café"], [Buffer.from("Café"), "text/plain", "Café"], [Buffer.from("Hi"), "text/plain; charset=us-ascii (Plain)", "Hi"], [[0x7f], "text/plain; charset=ascii", "\x7f"],
    [Buffer.from("Café"), 'text/plain; name="a; charset=latin1"; charset=utf-8', "Café"], [[0xfe, 0xff, 0, 0x48], "text/plain; charset=utf-16", "H"],
  ])("reads %j of %s", (bytes, type, text) => { expect(decode(bytes, type)).toBe(text); });

  it.each([[Buffer.from("Café"), "text/plain; charset=us-ascii"], [[0x80], "text/plain; charset=ASCII"], [[0x43, 0xe9], "text/plain; charset=utf-8"], [[0x43, 0xe9], "text/plain"], [[0x41], "text/plain; charset=x-unknown"], [[0x41], "text/plain; charset=utf-7"], [[0x81], "text/plain; charset=shift_jis"]])(
    "says that %j of %s is unreadable", (bytes, type) => { expect(decode(bytes, type)).toBeNull(); });

  it("refuses data that is not base64url", () => { expect(decodeTextPart("not base64!", null)).toBeNull(); });
});

describe("input checks", () => {
  it.each(["kim@partner.example\r\nBcc: evil@bad.example", "kim@partner.example\nX: y", "kim@partner.example\u2028", "kim@partner.example\0", "a@b.example, c@d.example", "not an address", "kim@", ""])(
    "refuses the recipient %j", (value) => { expect(() => recipients("To", [value])).toThrow(EmailInputError); });

  it("refuses a line break and a control character in the subject", () => {
    for (const bad of ["Hi\r\nBcc: evil@bad.example", "Hi\nthere", "Hi\rthere", "a\u2029b", "a\0b", "\ud800", "x".repeat(501)]) expect(() => subjectText(bad)).toThrow(EmailInputError);
  });

  it("refuses a header with a message ID that is not valid", () => {
    for (const bad of ["<a@b.example>\r\nBcc: evil@bad.example", "a@b.example", "<a b@c.example>", "<>", "<é@b.example>",
      "<a@b@c>", "<a@>", "<@b.example>", "<a..b@c.example>", "<.a@b.example>", "<a@b.example.>", "<a@b,c>", `<${"a".repeat(500)}@b.example>`]) {
      expect(exactMessageIds(bad), bad).toBeNull();
      expect(exactMessageIds(`<ok@b.example> ${bad}`), bad).toBeNull();
    }
    for (const good of ["<a@b.example>", "<a.b+c=d/e$f@host>", "<a@[127.0.0.1]>", '<"a b"@x>'.replace(" ", "."), "<CA+x_y-z@mail.gmail.com>"]) expect(exactMessageIds(good)).toEqual([good]);
    for (const bad of ["<a@b.example>\r\n junk <c@d.example>", "<a@b.example> <broken", "<a@b.example> <c@d@e>"]) expect(exactMessageIds(bad)).toBeNull();
    expect(exactMessageIds("<a@b.example>\r\n <c@d.example>")).toEqual(["<a@b.example>", "<c@d.example>"]);
  });

  it("permits only the separators and comments of RFC 5322 between message IDs", () => {
    const [a, b] = ["<a@b.example>", "<c@d.example>"];
    for (const between of ["", " ", "\t", "\r\n ", " \r\n\t ", " (a comment) ", "(a)(b)", " (one (nested \\) <x@y.example>) two\r\n three) "]) {
      expect(exactMessageIds(`${a}${between}${b}`), JSON.stringify(between)).toEqual([a, b]);
    }
    expect(exactMessageIds(` (first) ${a} (last) `)).toEqual([a]);
    for (const between of ["\u00a0", "\n", "\r", "\r\n", "\n ", "\r ", "\u2003", "\v", "\f", ",", " (open ", " close) ", " (é) ", " (a\nb) ", " (a\\"]) {
      expect(exactMessageIds(`${a}${between}${b}`), JSON.stringify(between)).toBeNull();
    }
    for (const bad of ["", " ", "\t", "\r\n ", "(only a comment)", `${a}\n`, `\u00a0${a}`]) expect(exactMessageIds(bad), JSON.stringify(bad)).toBeNull();
    // The message does not have the header.
    expect(exactMessageIds(null)).toEqual([]);
  });

  it("keeps every message ID of a long thread, in its order", () => {
    const ids = Array.from({ length: 80 }, (_, i) => `<${i}@b.example>`);
    expect(exactMessageIds(ids.join(" "))).toEqual(ids);
  });

  it("writes a Reply-To header with the same names and addresses", () => {
    for (const [value, header] of [
      ["team@partner.example", "team@partner.example"], ['"Team, One" <a@x.example>, b@x.example', '"Team,\r\n One" <a@x.example>,\r\n b@x.example'],
      ["=?UTF-8?B?Wm/Dqw==?= <z@x.example>", "=?UTF-8?B?Wm/Dqw==?= <z@x.example>"],
      ['Zoë <z@x.example>, "A \\"B\\"" <b@x.example>', '=?UTF-8?B?Wm/Dqw==?=\r\n <z@x.example>,\r\n "A \\"B\\""\r\n <b@x.example>'],
      ['Zoë <"user name"@example.org>', '=?UTF-8?B?Wm/Dqw==?=\r\n <"user name"@example.org>'],
      ['Zoë <"a\\"b@c, d"@x.example>, <"user"@x.example>', '=?UTF-8?B?Wm/Dqw==?=\r\n <"a\\"b@c, d"@x.example>,\r\n "user"@x.example'],
      ['Zo <"user name"@example.org>', 'Zo <"user name"@example.org>'],
      // The names keep every space, and ASCII stays as it is.
      ['"Zo\u00eb  Z" <a@b.org>', `=?UTF-8?B?${Buffer.from("Zo\u00eb  Z").toString("base64")}?=\r\n <a@b.org>`],
      ['"Zo  Z" <a@b.org>, "A,  B" <"john" @example.org>', '"Zo  Z" <a@b.org>,\r\n "A,\r\n  B" <"john" @example.org>'],
      ['Zo\u00eb <z@x.example>, "A  B" <a@b.org>, A  B <a@b.org>', '=?UTF-8?B?Wm/Dqw==?=\r\n <z@x.example>,\r\n "A  B"\r\n <a@b.org>,\r\n A  B\r\n <a@b.org>'],
    ] as const) expect(replyToHeader(value)).toBe(header);
    expect(replyToValue("Team\r\n\t<a@x.example>")).toBe("Team <a@x.example>");
    expect(replyToValue("a@x.example,\r\n\tb@x.example\t")).toBe("a@x.example, b@x.example");
    expect(replyToValue(" ")).toBeUndefined();
    // A tab in a name, an address or a comment stays, and then Warden refuses the header.
    for (const tab of ['Zo\u00eb <"user\tname"@example.org>', 'Zo <"user\tname"@example.org>', '"A\t<B" <a@x.example>', "A\tB <a@x.example>", "a@x.example (x,\ty)"]) {
      expect(replyToValue(tab)).toBe(tab);
      expect(() => replyToHeader(tab), tab).toThrow(EmailInputError);
    }
    for (const bad of ["not an address", "a@x.example\r\nBcc: evil@bad.example", "a@x.example, ", "é@x.example", "Zoë (hey) <a@x.example>", 'Zoë <"john" @example.org>', 'Zoë "Q" <a@x.example>', 'Zoë <"é b"@x.example>', "T: Zoë <a@x.example>;", "\ud800 <a@x.example>", `${"a".repeat(901)} <a@x.example>`]) {
      expect(() => replyToHeader(bad), bad).toThrow(EmailInputError);
    }
  });

  it("the hash covers Reply-To", () => {
    expect(new Set([email(), email({ replyTo: "a@x.example" }), email({ replyTo: "b@x.example" })].map(emailHash)).size).toBe(3);
  });

  it("removes the display name and a repeated address, and keeps CRLF as one line feed", () => {
    expect(recipients("To", ["Your Bank <kim@partner.example>", "KIM@partner.example"])).toEqual(["kim@partner.example"]);
    expect(bodyContent("a\r\nb\nc")).toBe("a\nb\nc");
    for (const bad of ["a\rb", "a\0b", "a\x1b[2Jb", "\udc00", "x".repeat(100_001)]) expect(() => bodyContent(bad)).toThrow(EmailInputError);
  });

  it("needs a recipient for a send only, and limits the number of recipients", () => {
    expect(() => checkEmail(email({ to: [] }), true)).toThrow("at least one recipient");
    expect(checkEmail(email({ to: [] }), false).to).toEqual([]);
    expect(() => checkEmail(email({ to: Array.from({ length: 101 }, (_, i) => `p${i}@x.example`) }), false)).toThrow("at most 100 recipients");
  });

  it("reads the addresses of a header, and says null when it cannot", () => {
    expect(headerAddresses('"Sample, Kim" <kim@partner.example>, Zoë <zoe@third.example>')).toEqual(["kim@partner.example", "zoe@third.example"]);
    expect(headerAddresses(" ")).toEqual([]);
    expect(headerAddresses("kim at partner")).toBeNull();
  });

  it("shows hidden characters to the owner", () => {
    expect(visible("a\u202eb\u200bc\nd")).toBe("a[U+202E]b[U+200B]c\nd");
    // Each joiner is refused outside a whole emoji: between two people that make no emoji, in a Persian word and between two Devanagari digits.
    for (const text of ["\u{1f468}\u200d\u{1f469}", "\u0645\u06cc\u200c\u062e", "\u0967\u200d\u0968"]) {
      expect(() => bodyContent(text)).toThrow(EmailInputError);
      expect(() => subjectText(text)).toThrow(EmailInputError);
      expect(withoutHidden(text)).toBe(text.replace(/[\u200c\u200d\ufe0f]/g, ""));
    }
    for (const [text, clean, name] of [["a\u200db", "ab", "U+200D"], ["co\u00adop", "coop", "U+00AD"], ["b\ufe0f", "b", "U+FE0F"], ["a\u3164b", "ab", "U+3164"], ["\u{e000}\u{1f467}", "\u{1f467}", "U+E000"], ["a\u2800b", "ab", "U+2800"], ["x\ufeff", "x", "U+FEFF"]] as const) {
      expect(withoutHidden(text)).toBe(clean);
      expect(visible(text)).toContain(`[${name}]`);
      expect(() => bodyContent(text)).toThrow(name);
      expect(() => subjectText(text)).toThrow(name);
    }
    expect(visibleLine("Subject\nTo: x@y.example")).toBe("Subject To: x@y.example");
  });
});

describe("messageIds, for a lookup", () => {
  const a = "<a@b.example>"; const b = "<c@d.example>";
  it.each([
    [`${a} (${b})`, [a]], [`(${b}) ${a}`, [a]], [`${a} (x (${b}) ${b})`, [a]],
    // Not valid: Warden recovers the IDs, but never one of a comment.
    [`Mail of Monday ${a}`, [a]], [`Mail ${a} (${b})`, [a]], [`Mail (${b}) ${a}`, [a]], [`Mail ${a} (${b}`, [a]], [`Mail (\\) ${b}) ${a}`, [a]], [`Mail (é ${b}) ${a}`, [a]],
    // A bracket in a quoted text or in an ID starts no comment.
    [`"a ( b" ${a}`, [a]], [`" ( ${a}`, []], [`Mail <"(x"@b.example> ${a}`, ['<"(x"@b.example>', a]], ["no id", []], ["", []],
  ])("%s", (header, ids) => { expect(messageIds(header)).toEqual(ids); });
  it("a long header without a valid form takes little time", () => {
    const started = Date.now();
    for (const part of ["<", '"', '\\"', "(", "\\", '<"', "(<"]) messageIds(`x ${part.repeat(200_000)}`);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});
