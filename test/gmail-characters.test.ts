import { describe, expect, it } from "vitest";
import { gmailPromptText } from "../src/approvals/elicitation.js";
import { fitExactText } from "../src/cli/list-views.js";
import { hiddenCharacter, withNames, withoutHidden } from "../src/gmail/characters.js";
import { cardText, visible } from "../src/gmail/text.js";
import { html } from "../src/web/html-core.js";
import { parseRaw } from "./helpers/fake-gmail-write.js";
import { P, question, setup, textPayload } from "./helpers/gmail-setup.js";

/** Every code point, in the two groups of the allowlist. */
const groups = () => {
  let allowed = "";
  const refused: number[] = [];
  for (let code = 0; code <= 0x10ffff; code++) {
    const char = String.fromCodePoint(code);
    if (hiddenCharacter(char) === null) allowed += char; else refused.push(code);
  }
  return { allowed, refused };
};

describe("the character allowlist", () => {
  const { allowed, refused } = groups();

  it("has only letters, marks, numbers, punctuation, symbols, the space, the line feed and the tab", () => {
    expect(allowed.replace(/[\p{L}\p{M}\p{N}\p{P}\p{S} \n\t]/gu, "")).toBe("");
    const no = new Set(refused);
    for (const code of [0, 0x07, 0x0b, 0x0d, 0x1b, 0x7f, 0x85, 0xa0, 0xad, 0x34f, 0x115f, 0x1160, 0x1680, 0x180e, 0x2003, 0x200b, 0x200c, 0x200d, 0x200e, 0x2028, 0x2029, 0x202e, 0x202f, 0x2060, 0x2066, 0x2800, 0x3000, 0x3164,
      0xd800, 0xdfff, 0xe000, 0xfe0f, 0xfeff, 0xffa0, 0xfffe, 0xe0001, 0xe0061, 0xe0100, 0x10ffff]) expect(no.has(code), code.toString(16)).toBe(true);
    for (const text of ["Ol\u00e1, Zo\u00eb!", "\u65e5\u672c\u8a9e", "\u0928\u092e\u0938\u094d\u0924\u0947", "\u0645\u0631\u062d\u0628\u0627", "\u{1f600} \u20ac5 + 3 = \u00bd", "e\u0301"]) expect(hiddenCharacter(text)).toBeNull();
  });

  it("each approval surface shows every allowed character as it is", () => {
    expect(visible(allowed)).toBe(allowed);
    const lines = allowed.split("\n");
    for (const line of lines) expect(fitExactText(line, Number.MAX_SAFE_INTEGER, 0).join("")).toBe(line);
    const question = cardText({ headline: "Send a new email.", rows: [], blocks: [{ label: "Body", value: allowed }] });
    expect(gmailPromptText({ agent: "a", question, purpose: "", items: [] } as unknown as Parameters<typeof gmailPromptText>[0])).toContain(lines.map((line) => `| ${line}`).join("\n"));
    const page = html`${allowed}`.html.replace(/&#(\d+);/g, (_m, code: string) => String.fromCodePoint(Number(code))).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    expect(page).toBe(allowed);
  });

  it("a header has no line feed and no tab", () => {
    expect(["\n", "\t"].map((char) => [hiddenCharacter(char), hiddenCharacter(char, "line")])).toEqual([[null, "U+000A"], [null, "U+0009"]]);
  });

  it("the text of Warden keeps no refused character, and another space becomes the usual one", () => {
    expect(withoutHidden(`a\u00a0b\u2800c\u200dd\ufe0fe\u202ef`)).toBe("a bcdef");
    expect(withNames("a\u2800b\u200dc")).toBe("a[U+2800]b[U+200D]c");
  });
});

describe("text that an agent gives", () => {
  it.each([["U+2800", "A\u2800B"], ["U+200D", "\u0967\u200d\u0968"], ["U+200D", "\u{1f468}\u200d\u{1f469}"], ["U+200C", "\u0645\u06cc\u200c\u062e"], ["U+FEFF", "\ufeffHello"], ["U+00A0", "A\u00a0B"], ["U+E0061", "A\u{e0061}"]])("%s is refused in the subject, the body and a name", async (name, bad) => {
    const good = { to: ["kim@partner.example"], subject: "S", body: "x", ...P };
    for (const change of [{ subject: bad }, { body: bad }, { to: [`"${bad}" <kim@partner.example>`] }]) {
      const s = setup();
      const input = { ...good, ...change };
      for (const r of [await s.gmail.sendMessage(s.ctx(), input), await s.gmail.createDraft(s.ctx(), input), await s.gmail.updateDraft(s.ctx(), { ...input, draftId: "dr1" })]) {
        expect(r).toMatchObject({ pending: null, written: false, message: expect.stringContaining(name) });
      }
      expect(s.box.calls).toEqual([]);
    }
  });

  it("a space at an end of the subject is refused", async () => {
    const s = setup();
    for (const subject of [" Hello", "Hello ", " "]) expect(await s.gmail.sendMessage(s.ctx(), { to: ["kim@partner.example"], subject, body: "x", ...P })).toMatchObject({ pending: null, message: "The subject cannot start or end with a space." });
  });
});

it("a forward shows and sends one text without the refused characters of the original", async () => {
  const s = setup();
  const m = s.box.messages.get("msg1")!;
  m.payload = textPayload(m.payload.headers.map((h) => h.name === "Subject" ? { ...h, value: ` Fic\u2800tional\u00a0budget ${"x".repeat(473)} yyyy` } : h), "text/html; charset=UTF-8", Buffer.from("<p>One&nbsp;two &#x1f468;&#x200d;&#x1f469; A&#x2800;B &#x967;&zwj;&#x968;</p>"));
  const r = await s.gmail.sendMessage(s.ctx(), { forwardMessageId: "msg1", to: ["new@third.example"], ...P });
  const shown = question(s, r)!;
  expect(await s.approve(r)).toMatchObject({ written: true });
  const { headers, body } = parseRaw(s.box.sends[0]!.body!.raw as string);
  expect(body).toContain("One two \u{1f468}\u{1f469} AB \u0967\u0968");
  expect(shown.split("\nBody:\n")[1]).toBe(body.split("\n").map((line) => `| ${line}`).join("\n"));
  // The cut at 500 characters leaves no space at the end.
  expect(headers.Subject).toMatch(/^Fwd: Fictional budget x+/);
  expect(shown).toContain(`\nSubject: ${headers.Subject}\n`);
});
