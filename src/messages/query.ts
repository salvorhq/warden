export const MAX_TERMS = 20;
export class QueryValidationError extends Error {}

/** Case-insensitive, Unicode-safe comparison form. */
export function normalize(text: string): string {
  return text.normalize("NFC").toLowerCase();
}

/** Spec §4.4: words are terms; text in double quotes is one phrase. */
export function parseQuery(query: string): string[] {
  if (query.length > 500) throw new QueryValidationError("Use at most 500 characters in the query.");
  const terms: string[] = [];
  for (const match of query.matchAll(/"([^"]*)"|([^\s"]+)/g)) {
    const term = normalize((match[1] ?? match[2] ?? "").trim().replace(/\s+/g, " "));
    if (term && !terms.includes(term)) terms.push(term);
  }
  if (terms.length > MAX_TERMS) throw new QueryValidationError("Use at most 20 distinct search terms.");
  return terms;
}
