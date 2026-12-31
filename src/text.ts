/** Keep the whole value. JSON escapes straight double quotes, but leaves these look-alikes intact. */
export function neutralizeQuoteLookalikes(value: string): string {
  return value.replace(/[\p{Pi}\p{Pf}\u201e\u2033\u2036\u3003\u02dd\u02ba\u275d-\u2760\u276e\u276f\u301d-\u301f\uff02]/gu, "'");
}

/** Only the surrounding quotes may delimit a name in an approval summary. */
export function quotedName(value: string): string {
  return `“${neutralizeQuoteLookalikes(value).replaceAll('"', "'")}”`;
}

/**
 * The start of a text, `max` UTF-16 units or less, that never ends inside an emoji or another character of several code units.
 * When the first character alone is longer than `max`, only its code points stay whole, so the result still shows something.
 */
function startOf(text: string, max: number): string {
  if (text.length <= max) return text;
  // The character at the cut can be a pair of units. Nothing after it can move its start.
  const start = new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text.slice(0, max + 2)).containing(max)?.index ?? 0;
  return text.slice(0, start || (/[\ud800-\udbff]/.test(text[max - 1] ?? "") ? max - 1 : max));
}

/**
 * Shared connector prep: the one helper that cuts text from an agent or an upstream service to one line.
 * Every connector prompt uses it, so a name or a query cannot fake a prompt line. It removes every Unicode control,
 * format and separator character (Cc, Cf, Zl, Zp: also direction marks and zero-width characters), joins white space,
 * and cuts the text to `max` characters with an ellipsis, between two whole characters. This is the stricter version from the Notion branch.
 */
export function oneLine(value: string, max: number): string {
  const text = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();
  return text.length > max ? `${startOf(text, max - 1)}…` : text;
}

/**
 * approval text that the owner must see in full. It is one line, like oneLine, but it is not cut below `max`.
 * Only a hard limit may cut it, and then the text says how much is missing. It never cuts silently.
 */
export function fullLine(value: string, max = 100_000): string {
  const text = oneLine(value, Number.MAX_SAFE_INTEGER);
  const shown = startOf(text, max);
  return text.length > max ? `${shown} [${text.length - shown.length} more characters not shown]` : text;
}
