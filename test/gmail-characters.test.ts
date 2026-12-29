import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { gmailPromptText } from "../src/approvals/elicitation.js";
import { renderApprovalDetail } from "../src/cli/detail-views.js";
import { fitExactText } from "../src/cli/list-views.js";
import { plainUi } from "../src/cli/ui.js";
import { hiddenCharacter, withNames, withoutHidden } from "../src/gmail/characters.js";
import { cardText, visible } from "../src/gmail/text.js";
import { html } from "../src/web/html-core.js";
import { approvalPage, heroCard } from "../src/web/pages/approvals.js";
import { parseRaw } from "./helpers/fake-gmail-write.js";
import { P, question, savedByWarden, setup, textPayload } from "./helpers/gmail-setup.js";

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

/** One of each form of an emoji that Unicode recommends (RGI). */
const EMOJI = ["\u{1f600}", "\u2764\ufe0f", "\u00a9\ufe0f", "\u{1f44d}\u{1f3fd}", "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}\u200d\u{1f466}", "\u{1f469}\u{1f3fd}\u200d\u{1f4bb}", "\u2764\ufe0f\u200d\u{1f525}",
  "\u{1f3f3}\ufe0f\u200d\u{1f308}", "\u{1f1e7}\u{1f1ea}", "1\ufe0f\u20e3", "#\ufe0f\u20e3", "*\ufe0f\u20e3", "\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}",
  // Signs that are an emoji already, with the selector that a phone can add.
  "\u2615\ufe0f", "\u26a1\ufe0f", "\u26bd\ufe0f", "\u{1f44d}\ufe0f", "\u{1f567}\ufe0f",
  // The digits, # and * with the selector and without the keycap mark. Unicode lists them too.
  ...[..."0123456789#*"].map((char) => `${char}\ufe0f`)];
const RICH = `${EMOJI.join("")} a${EMOJI.join("b ")} 10\u00a0000\u202f\u20ac`;

describe("emoji and no-break spaces", () => {
  it.each(EMOJI)("%s is allowed in a subject and a body, and in no other header", (emoji) => {
    for (const text of [emoji, `a${emoji}b`, emoji + emoji]) for (const where of ["subject", "text"] as const) expect(hiddenCharacter(text, where)).toBeNull();
    expect(hiddenCharacter(emoji, "line") === null).toBe(!/[\u200d\ufe0f\u{e0067}]/u.test(emoji));
  });
  it("a no-break space is allowed in a subject and a body, and in no other header", () => {
    for (const [space, name] of [["\u00a0", "U+00A0"], ["\u202f", "U+202F"]] as const) {
      expect([hiddenCharacter(`a${space}b`), hiddenCharacter(`a${space}b`, "subject"), hiddenCharacter(`a${space}b`, "line"), hiddenCharacter(`a${space}b`, "header")]).toEqual([null, null, name, name]);
    }
  });
  it.each([
    ["a lone joiner", "\u200d", "U+200D"], ["a joiner between letters", "a\u200db", "U+200D"], ["a joiner after an emoji", "\u{1f468}\u200d", "U+200D"], ["a joiner before an emoji", "\u200d\u{1f468}", "U+200D"],
    ["two emoji that make no recommended emoji", "\u{1f600}\u200d\u{1f525}", "U+200D"], ["two joiners", "\u{1f468}\u200d\u200d\u{1f469}", "U+200D"], ["a joiner after a whole emoji", "\u2764\ufe0f\u200d\u{1f525}\u200d", "U+200D"],
    ["a lone selector", "\ufe0f", "U+FE0F"], ["a selector after a letter", "a\ufe0f", "U+FE0F"], ["a second selector after a digit", "1\ufe0f\ufe0f", "U+FE0F"], ["a selector after a space", "1 \ufe0f", "U+FE0F"], ["a joiner after a digit with its selector", "1\ufe0f\u200d", "U+FE0F"], ["a skin tone after a digit with its selector", "1\ufe0f\u{1f3fd}", "U+1F3FD"], ["a second selector", "\u2764\ufe0f\ufe0f", "U+FE0F"], ["a selector after a skin tone", "\u{1f44d}\u{1f3fd}\ufe0f", "U+FE0F"],
    ["a skin tone alone", "\u{1f3fd}", "U+1F3FD"], ["a skin tone after a letter", "a\u{1f3fd}", "U+1F3FD"], ["a second skin tone", "\u{1f44d}\u{1f3fd}\u{1f3fd}", "U+1F3FD"], ["a skin tone after an emoji that has none", "\u{1f600}\u{1f3fd}", "U+1F3FD"],
    ["a skin tone after a selector", "\u2615\ufe0f\u{1f3fd}", "U+1F3FD"], ["a skin tone after a space", "\u{1f44d} \u{1f3fd}", "U+1F3FD"], ["a skin tone after a joined emoji", "\u2764\ufe0f\u200d\u{1f525}\u{1f3fd}", "U+1F3FD"],
    ["a second selector after a listed sign", "\u2615\ufe0f\ufe0f", "U+FE0F"], ["a selector on an emoji that Unicode does not list with it", "\u{1f600}\ufe0f", "U+FE0F"], ["a joiner after a listed sign", "\u2615\ufe0f\u200d", "U+FE0F"], ["a keycap mark after a listed sign", "\u2615\ufe0f\u20e3", "U+20E3"],
    ["a text selector", "\u2764\ufe0e", "U+FE0E"], ["a keycap mark on a letter", "a\ufe0f\u20e3", "U+FE0F"], ["a keycap without its selector", "1\u20e3", "U+20E3"], ["a text selector on a digit", "1\ufe0e", "U+FE0E"],
    ["a keycap with a second selector", "1\ufe0f\ufe0f\u20e3", "U+FE0F"], ["a keycap with a second mark", "#\ufe0f\u20e3\u20e3", "U+20E3"], ["a selector after a keycap", "*\ufe0f\u20e3\ufe0f", "U+FE0F"], ["a keycap with a character in it", "1\ufe0f\u200b\u20e3", "U+200B"],
    ["half a flag", "\u{1f1e7}", "U+1F1E7"], ["a flag that does not exist", "\u{1f1e6}\u{1f1e6}", "U+1F1E6"], ["a flag and a half", "\u{1f1e7}\u{1f1ea}\u{1f1e7}", "U+1F1E7"],
    ["a tag after a letter", "a\u{e0067}", "U+E0067"], ["a flag of a region without its end", "\u{1f3f4}\u{e0067}\u{e0062}", "U+E0067"], ["a hidden tag text after a flag", "\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}\u{e0061}", "U+E0061"],
    ["a direction mark in an emoji", "\u{1f468}\u200e\u200d\u{1f469}", "U+200E"], ["a zero-width space", "\u{1f600}\u200b", "U+200B"], ["a byte order mark", "\ufeff\u{1f600}", "U+FEFF"], ["an object mark", "\ufffc", "U+FFFC"], ["a blank Braille sign", "\u2800", "U+2800"],
    ...["\u202a", "\u202b", "\u202c", "\u202d", "\u202e", "\u2066", "\u2067", "\u2068", "\u2069", "\u200e", "\u200f", "\u061c"].map((mark) => ["a direction mark", mark, `U+${mark.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`]),
  ])("%s is refused", (_name, text, code) => {
    for (const where of ["subject", "text"] as const) expect(hiddenCharacter(text!, where)).toBe(code);
    expect(withNames(text!)).toContain(`[${code}]`);
    expect(hiddenCharacter(withoutHidden(text!))).toBeNull();
  });
  it("each sign that Unicode lists with the emoji selector is allowed, and no other one", () => {
    // The 371 signs of emoji-variation-sequences.txt (Unicode 17), with the digits, # and *. The count and the hash find each change of the list.
    const listed: string[] = [];
    for (let code = 0; code <= 0x10ffff; code++) if (!(code >= 0xd800 && code <= 0xdfff) && hiddenCharacter(`${String.fromCodePoint(code)}\ufe0f`) === null) listed.push(code.toString(16).toUpperCase().padStart(4, "0"));
    expect(listed).toHaveLength(371);
    expect(createHash("sha256").update(listed.join(" ")).digest("hex")).toBe("495be624cd3cec0c23f7e2feb54c47fcc1db88ac7313c1c4e524face5e0d1642");
  });
  it("a skin tone in a name must belong to an emoji too", () => {
    for (const where of ["line", "header"] as const) expect(["\u{1f44d}\u{1f3fd}", "a\u{1f3fd}", "\u{1f44d}\u{1f3fd}\u{1f3fd}"].map((text) => hiddenCharacter(text, where))).toEqual([null, "U+1F3FD", "U+1F3FD"]);
  });
  it("a long body takes no long time", () => {
    const start = performance.now();
    for (const part of ["a", "1", "\u{1f468}\u200d", EMOJI[4]!, "\u2615\ufe0f", "1\ufe0f", "\u{1f3fd}"]) hiddenCharacter(part.repeat(Math.floor(100_000 / part.length)));
    expect(performance.now() - start).toBeLessThan(5_000);
  });

  it("each approval surface shows the exact text, also on narrow lines", async () => {
    const s = setup();
    const r = await s.gmail.sendMessage(s.ctx(), { to: ["kim@partner.example"], subject: RICH, body: `${RICH}\n${RICH}`, ...P });
    const request = s.app.owner.show(r.pending!.request_id)!;
    expect(request.question).toContain(`\nSubject: ${RICH}\n`);
    expect(request.question).toContain(`\n| ${RICH}\n| ${RICH}`);
    expect(gmailPromptText({ agent: "a", question: request.question, purpose: "", items: [] } as unknown as Parameters<typeof gmailPromptText>[0])).toContain(request.question!);
    expect(approvalPage(request, "csrf", 0).html).toContain(html`${`${RICH}\n${RICH}`}`.html);
    expect(heroCard(request, "csrf", 0).html).toContain(html`${`${RICH}\n${RICH}`}`.html);
    const whole = new RegExp("^(?:\\p{RGI_Emoji}|\\p{Emoji}\\ufe0f|[^\\u200d\\ufe0f\\u20e3\\u{1f1e6}-\\u{1f1ff}\\u{e0000}-\\u{e007f}])*$", "v");
    for (const width of [24, 40, 400]) {
      const ui = { ...plainUi(), width };
      const lines = renderApprovalDetail(ui, request);
      // No line breaks inside an emoji, and all lines together have the whole text.
      for (const line of lines) expect(line).toMatch(whole);
      const rail = ui.glyphs.rail;
      const text = lines.filter((line) => line.includes(rail)).map((line) => line.slice(line.indexOf(rail) + rail.length + 1).replace(/^ +/, "")).join("").replace(/ /g, "");
      expect(text).toContain(`Subject:${RICH.replace(/ /g, "")}`);
      expect(text).toContain(`|${RICH.replace(/ /g, "")}|${RICH.replace(/ /g, "")}`);
    }
    expect(await s.approve(r)).toMatchObject({ written: true });
    const sent = parseRaw(s.box.sends[0]!.body!.raw as string);
    expect(sent.headers.Subject).toBe(RICH);
    expect(sent.body).toBe(`${RICH}\n${RICH}`);
  });

  it("a draft of Warden with such a text can be updated and sent, and the approval shows its exact bytes", async () => {
    const s = setup();
    const made = await s.approve(await s.gmail.createDraft(s.ctx(), { to: ["kim@partner.example"], subject: RICH, body: RICH, ...P }));
    expect(made).toMatchObject({ written: true });
    const next = `${RICH} 2`;
    expect(await s.approve(await s.gmail.updateDraft(s.ctx(), { draftId: made.draft_id!, to: ["kim@partner.example"], subject: next, body: next, ...P }))).toMatchObject({ written: true });
    const r = await s.gmail.sendDraft(s.ctx(), { draftId: made.draft_id!, ...P });
    expect(question(s, r)).toContain(`\nSubject: ${next}\nBody:\n| ${next}`);
    expect(await s.approve(r)).toMatchObject({ written: true });
    expect(s.box.sentRaw).toHaveLength(1);
  });

  it.each([["the subject", "Subject", "Hi\u200d"], ["the subject", "Subject", "a\ufe0fb"], ["a name", "To", "\"\u2764\ufe0f\" <kim@partner.example>"], ["a name", "To", "\"A\u00a0B\" <kim@partner.example>"]])("a draft with a refused character in %s is not sent (%s: %s)", async (_name, header, value) => {
    const s = setup();
    const draft = s.box.drafts.get("dr1")!;
    draft.payload.headers = draft.payload.headers.map((h) => h.name === header ? { ...h, value } : h);
    await savedByWarden(s);
    expect(await s.gmail.sendDraft(s.ctx(), { draftId: "dr1", ...P })).toMatchObject({ pending: null, written: false, message: expect.stringContaining("a character that the approval cannot show") });
    expect(s.box.sends).toEqual([]);
  });
  it.each(["\u00a0", "\u202f"])("a draft whose subject starts or ends with a no-break space is not sent", async (space) => {
    for (const subject of [`${space}Hello`, `Hello${space}`]) {
      const s = setup();
      const draft = s.box.drafts.get("dr1")!;
      draft.payload.headers = draft.payload.headers.map((h) => h.name === "Subject" ? { ...h, value: `=?UTF-8?B?${Buffer.from(subject).toString("base64")}?=` } : h);
      await savedByWarden(s);
      expect(await s.gmail.sendDraft(s.ctx(), { draftId: "dr1", ...P })).toMatchObject({ pending: null, message: expect.stringContaining("starts or ends with a space") });
    }
  });
});

describe("the character allowlist", () => {
  const { allowed, refused } = groups();

  it("alone, only letters, marks, numbers, punctuation, symbols, the space, the two no-break spaces, the line feed and the tab", () => {
    expect(allowed.replace(/[\p{L}\p{M}\p{N}\p{P}\p{S} \u00a0\u202f\n\t]/gu, "")).toBe("");
    const no = new Set(refused);
    for (const code of [0, 0x07, 0x0b, 0x0d, 0x1b, 0x7f, 0x85, 0xad, 0x34f, 0x115f, 0x1160, 0x1680, 0x180e, 0x2003, 0x200b, 0x200c, 0x200d, 0x200e, 0x2028, 0x2029, 0x202a, 0x202e, 0x2060, 0x2066, 0x2069, 0x200f, 0x61c, 0x20e3, 0x1f1e6, 0x1f1ff, 0x1f3fb, 0x1f3ff, 0x2800, 0x3000, 0x3164,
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
    expect(withoutHidden("a\u2003b\u2800c\u200dd\ufe0fe\u202ef")).toBe("a bcdef");
    // Each allowed emoji and each no-break space stays, also in a forward.
    for (const text of [...EMOJI, "a\u00a0b\u202fc"]) { expect(withoutHidden(text)).toBe(text); expect(withNames(text)).toBe(text); }
    expect(withNames("a\u2800b\u200dc")).toBe("a[U+2800]b[U+200D]c");
  });
});

describe("text that an agent gives", () => {
  it.each([["U+2800", "A\u2800B"], ["U+200D", "\u0967\u200d\u0968"], ["U+200D", "\u{1f468}\u200d\u{1f469}"], ["U+200C", "\u0645\u06cc\u200c\u062e"], ["U+FEFF", "\ufeffHello"], ["U+E0061", "A\u{e0061}"], ["U+FE0F", "A\ufe0f"], ["U+202E", "A\u202eB"], ["U+2003", "A\u2003B"]])("%s is refused in the subject, the body and a name", async (name, bad) => {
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
    for (const subject of [" Hello", "Hello ", " ", "\u00a0Hello", "Hello\u00a0", "\u202fHello", "Hello\u202f", "\u00a0"]) expect(await s.gmail.sendMessage(s.ctx(), { to: ["kim@partner.example"], subject, body: "x", ...P })).toMatchObject({ pending: null, message: "The subject cannot start or end with a space." });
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
  expect(body).toContain("One\u00a0two \u{1f468}\u{1f469} AB \u0967\u0968");
  expect(shown.split("\nBody:\n")[1]).toBe(body.split("\n").map((line) => `| ${line}`).join("\n"));
  // The cut at 500 characters leaves no space at the end.
  expect(headers.Subject).toMatch(/^Fwd: Fictional\u00a0budget x+(?! )/);
  expect(shown).toContain(`\nSubject: ${headers.Subject}\n`);
});
