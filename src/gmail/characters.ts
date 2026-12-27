/**
 * The one character policy for an email that Warden sends and for its approval: an allowlist of Unicode general categories.
 * Letters, marks, numbers, punctuation, symbols and the usual space are allowed, and in a body also a line feed and a tab.
 * Every other character is refused or removed: a format character (also each joiner), a control character, a line or paragraph
 * separator, another space, and a private, unassigned or lone surrogate character.
 */
const CATEGORIES = "\\p{L}\\p{M}\\p{N}\\p{P}\\p{S} ";
/**
 * The characters of these categories that a reader cannot see. Unicode calls the first group "default ignorable": the Hangul
 * fillers, the variation selectors and others. The others are the blank Braille pattern and other blank signs. The terminal
 * writes some of them as a space (src/cli/list-views.ts), so the approval could not show them.
 */
const BLANK = "\\p{Default_Ignorable_Code_Point}\\u2800\\ufffc\\u{13441}\\u{13442}\\u{16fe4}\\u{1d159}";
const outside = (extra: string): string => `[^${CATEGORIES}${extra}]|[${BLANK}]`;
const IN_LINE = new RegExp(outside(""), "u");
const IN_TEXT = new RegExp(outside("\\n\\t"), "u");
const EVERY = outside("\\n\\t");

const nameOf = (char: string): string => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;

/** The name of the first character that is not allowed, such as "U+200B". null: every approval shows the text exactly as it is. "line": a header, which has no line feed and no tab. */
export function hiddenCharacter(text: string, where: "line" | "text" = "text"): string | null {
  const found = (where === "line" ? IN_LINE : IN_TEXT).exec(text);
  return found && nameOf(found[0]);
}
/** The text with a visible name in the place of each such character. Another kind of space stays. Only for a text that Warden shows and does not send. */
export const withNames = (text: string): string => text.replace(new RegExp(EVERY, "gu"), (char) => /\p{Zs}/u.test(char) ? char : `[${nameOf(char)}]`);
/** The text without these characters. Another kind of space becomes the usual one, so two words stay two words. Warden shows and sends this one text. */
export const withoutHidden = (text: string): string => text.replace(/\p{Zs}/gu, " ").replace(new RegExp(EVERY, "gu"), "");
