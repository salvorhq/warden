/**
 * Shared connector prep: the one helper that cuts text from an agent or an upstream service to one line.
 * Every connector prompt uses it, so a name or a query cannot fake a prompt line. It removes every Unicode control,
 * format and separator character (Cc, Cf, Zl, Zp: also direction marks and zero-width characters), joins white space,
 * and cuts the text to `max` characters with an ellipsis. This is the stricter version from the Notion branch.
 */
export function oneLine(value: string, max: number): string {
  const text = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * approval text that the owner must see in full. It is one line, like oneLine, but it is not cut below `max`.
 * Only a hard limit may cut it, and then the text says how much is missing. It never cuts silently.
 */
export function fullLine(value: string, max = 100_000): string {
  const text = oneLine(value, Number.MAX_SAFE_INTEGER);
  return text.length > max ? `${text.slice(0, max)} [${text.length - max} more characters not shown]` : text;
}
