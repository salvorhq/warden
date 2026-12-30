import { CATEGORIES, type Category } from "../types.js";

export interface GmailQueryInput {
  query?: string | null;
  selector?: { kind: "addr"; address: string } | { kind: "domain"; domain: string } | { kind: "name"; name: string } | null;
  from?: string | null;
  since?: string | null;
  until?: string | null;
  categories: Category[] | null;
  inboxOnly?: boolean;
  excludes: string[];
  maxExcludes: number;
}

const PLAIN = /^[A-Za-z0-9@._%+'-]+$/;
export function gmailValue(value: string): string {
  const clean = value.replace(/["(){}]/g, " ").replace(/\s+/g, " ").trim();
  return PLAIN.test(clean) ? clean : `"${clean}"`;
}
const epoch = (iso: string) => Math.floor(Date.parse(iso) / 1000);

/**
 * No -bcc: for a denied person: it would hide sent email. The rules count the Bcc of a draft after the search.
 * (<agent query>) in:anywhere <categories> <selector> <filters> <negative filters>.
 * The agent's text stays inside one group. Brackets in it are removed, so it cannot close the group.
 */
export function buildGmailQuery(p: GmailQueryInput): { q: string; excluded: number } {
  const parts: string[] = [];
  if (p.query?.trim()) {
    let text = p.query.replace(/[(){}]/g, " ");
    if ((text.match(/"/g) ?? []).length % 2) text = text.replace(/"/g, " ");
    text = text.replace(/\s+/g, " ").trim();
    if (text) parts.push(`(${text})`);
  }
  parts.push(p.inboxOnly ? "in:inbox" : "in:anywhere");
  if (p.categories && p.categories.length && p.categories.length < CATEGORIES.length) {
    parts.push(`{${p.categories.map((c) => `category:${c}`).join(" ")}}`);
  }
  if (p.selector) {
    const v = gmailValue(p.selector.kind === "addr" ? p.selector.address : p.selector.kind === "domain" ? p.selector.domain : p.selector.name);
    parts.push(`{from:${v} to:${v} cc:${v} bcc:${v}}`);
  }
  if (p.from) parts.push(p.from.trim().toLowerCase() === "me" ? "from:me" : `from:${gmailValue(p.from)}`);
  if (p.since) parts.push(`after:${epoch(p.since)}`);
  if (p.until) parts.push(`before:${epoch(p.until)}`);
  const excludes = p.excludes.slice(0, p.maxExcludes);
  for (const value of excludes) { const v = gmailValue(value); parts.push(`-from:${v} -to:${v} -cc:${v}`); }
  return { q: parts.join(" "), excluded: excludes.length };
}
