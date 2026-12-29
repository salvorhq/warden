/**
 * The one character policy for an email that Warden sends and for its approval: an allowlist of Unicode general categories.
 * Letters, marks, numbers, punctuation, symbols and the usual space are allowed, and in a body also a line feed and a tab.
 * A subject and a body can also have the two no-break spaces, each emoji that Unicode recommends for general interchange (RGI),
 * and each sign that Unicode lists with the emoji selector. The joiners, the variation selectors and the other invisible parts of
 * an emoji are allowed only inside such an emoji. A skin tone is allowed only as a part of an emoji too, also in every other header.
 * Every other character is refused or removed: a format character (also each other joiner), a control character, a line or
 * paragraph separator, another space, and a private, unassigned or lone surrogate character.
 */
const CATEGORIES = "\\p{L}\\p{M}\\p{N}\\p{P}\\p{S} ";
/**
 * The characters of these categories that a reader cannot see. Unicode calls the first group "default ignorable": the Hangul
 * fillers, the variation selectors and others. The others are the blank Braille pattern and other blank signs. The terminal
 * writes some of them as a space (src/cli/list-views.ts), so the approval could not show them.
 */
const BLANK = "\\p{Default_Ignorable_Code_Point}\\u2800\\ufffc\\u{13441}\\u{13442}\\u{16fe4}\\u{1d159}";
const NO_BREAK = "\\u00a0\\u202f";
/** The letters of a flag and the keycap mark. They are a part of an emoji, or they are not allowed. */
const EMOJI_PARTS = "\\u{1f1e6}-\\u{1f1ff}\\u20e3";
/** The five skin tones. Alone they are a visible sign, but after another character they can look like a part of it. */
const TONES = "\\u{1f3fb}-\\u{1f3ff}";
/** One whole emoji: a sign with its variation selector or its skin tone, a flag, a keycap or a joined emoji. The longest one counts. */
const RGI = `[\\p{RGI_Emoji}--[${TONES}]]`;
/**
 * The signs that Unicode also lists with the emoji selector, but that RGI has only without it, because they are an emoji already.
 * Source: emoji-variation-sequences.txt of Unicode 17, without the signs of \p{RGI_Emoji} and without the digits, # and *.
 * JavaScript has no property for this list. Before a joiner, only a whole RGI emoji counts. KEY has those other twelve signs.
 */
const PRESENTED = `[\\u231a\\u231b\\u23e9-\\u23ec\\u23f0\\u23f3\\u25fd\\u25fe\\u2614\\u2615\\u2648-\\u2653\\u267f\\u2693\\u26a1\\u26aa\\u26ab\\u26bd\\u26be\\u26c4\\u26c5\\u26ce\\u26d4\\u26ea\\u26f2\\u26f3\\u26f5\\u26fa\\u26fd\\u2705\\u270a\\u270b\\u2728\\u274c\\u274e\\u2753-\\u2755\\u2757\\u2795-\\u2797\\u27b0\\u27bf\\u2b1b\\u2b1c\\u2b50\\u2b55`
  + `\\u{1f004}\\u{1f21a}\\u{1f22f}\\u{1f30d}-\\u{1f30f}\\u{1f315}\\u{1f31c}\\u{1f378}\\u{1f393}\\u{1f3a7}\\u{1f3ac}-\\u{1f3ae}\\u{1f3c2}\\u{1f3c4}\\u{1f3c6}\\u{1f3ca}\\u{1f3e0}\\u{1f3ed}\\u{1f408}\\u{1f415}\\u{1f41f}\\u{1f426}\\u{1f442}\\u{1f446}-\\u{1f449}\\u{1f44d}\\u{1f44e}\\u{1f453}\\u{1f46a}\\u{1f47d}\\u{1f4a3}\\u{1f4b0}\\u{1f4b3}\\u{1f4bb}\\u{1f4bf}\\u{1f4cb}\\u{1f4da}\\u{1f4df}\\u{1f4e4}-\\u{1f4e6}\\u{1f4ea}-\\u{1f4ed}\\u{1f4f7}\\u{1f4f9}-\\u{1f4fb}\\u{1f508}\\u{1f50d}\\u{1f512}\\u{1f513}\\u{1f550}-\\u{1f567}\\u{1f610}\\u{1f687}\\u{1f68d}\\u{1f691}\\u{1f694}\\u{1f698}\\u{1f6ad}\\u{1f6b2}\\u{1f6b9}\\u{1f6ba}\\u{1f6bc}]\\ufe0f(?!\\u200d)`;
/** A digit, # or * with the emoji selector. Unicode lists these twelve too. Before a keycap mark, only a whole keycap of RGI counts. */
const KEY = "[0-9#*]\\ufe0f(?![\\u200d\\u20e3])";
/**
 * One sign that nothing joins, such as U+1F600. It is here only for speed: a search in the whole RGI list for each sign would
 * block the server for seconds in a long text of emoji. Only these characters can continue an emoji: the variation selector,
 * the joiner, the keycap mark, a skin tone, a letter of a flag and a tag.
 */
const SINGLE = `[\\p{Emoji}--[0-9#*\\u{1f1e6}-\\u{1f1ff}${TONES}]](?![\\ufe0f\\u200d${EMOJI_PARTS}${TONES}\\u{e0020}-\\u{e007f}])`;
const EMOJI = `${SINGLE}|${PRESENTED}|${KEY}|${RGI}`;

const strict = (extra: string): string => `\\p{RGI_Emoji_Modifier_Sequence}|([^${CATEGORIES}${extra}]|[${BLANK}${TONES}])`;
const composed = (extra: string): string => `${EMOJI}|([^${CATEGORIES}${NO_BREAK}${extra}]|[${BLANK}${EMOJI_PARTS}${TONES}])`;
/** The first group of each pattern is a refused character. A match without it is a whole emoji. */
// module-state-ok: shared constants; matchAll uses a copy, and replace starts at 0 and leaves lastIndex at 0
const PATTERN = {
  /** One header that is not a subject, such as an address with its name. No emoji with invisible parts and no no-break space. */
  line: new RegExp(strict(""), "gv"),
  /** The same for a header that the approval does not show. It can have a tab between two parameters. */
  header: new RegExp(strict("\\n\\t"), "gv"),
  subject: new RegExp(composed(""), "gv"),
  text: new RegExp(composed("\\n\\t"), "gv"),
} as const;

// module-state-ok: a shared constant; it is used only with String.match, which starts at 0 and leaves lastIndex at 0
const WHOLE = new RegExp(`${EMOJI}|.`, "gsv");

const nameOf = (char: string): string => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;

/** The name of the first character that is not allowed, such as "U+200B". null: every approval shows the text exactly as it is. "text": a body. */
export function hiddenCharacter(text: string, where: keyof typeof PATTERN = "text"): string | null {
  for (const [, refused] of text.matchAll(PATTERN[where])) if (refused !== undefined) return nameOf(refused);
  return null;
}
/** The text with a visible name in the place of each such character. Another kind of space stays. Only for a text that Warden shows and does not send. */
export const withNames = (text: string): string => text.replace(PATTERN.text, (found: string, refused?: string) => refused === undefined || /\p{Zs}/u.test(refused) ? found : `[${nameOf(refused)}]`);
/** The text without these characters. Another kind of space, except a no-break space, becomes the usual one, so two words stay two words. Warden shows and sends this one text. */
export const withoutHidden = (text: string): string => text.replace(PATTERN.text, (found: string, refused?: string) => refused === undefined ? found : /\p{Zs}/u.test(refused) ? " " : "");
/** The text in parts that must stay together on one line: each whole emoji, and each other character. */
export const wholeCharacters = (text: string): string[] => text.match(WHOLE) ?? [];
