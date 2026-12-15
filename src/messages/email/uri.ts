import emailAddresses from "email-addresses";
import { LABEL_NAME } from "../types.js";

export const ACCOUNT_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const ADDRESS = /^[a-z0-9._%+'-]{1,64}@([a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})*\.[a-z]{2,63})$/;
const DOMAIN = /^[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})*\.[a-z]{2,63}$/;
export const EMAIL_ADDR_URI = /^email:\/\/addr\/([a-z0-9._%+'-]{1,64}@[a-z0-9.-]{1,253})$/;
export const EMAIL_DOMAIN_URI = /^email:\/\/domain\/([a-z0-9.-]{1,253})$/;
export const EMAIL_MESSAGE_URI = /^email:\/\/([a-z0-9][a-z0-9-]{0,31})\/msg\/([A-Za-z0-9_-]{1,64})$/;
export const EMAIL_THREAD_URI = /^email:\/\/([a-z0-9][a-z0-9-]{0,31})\/thread\/([A-Za-z0-9_-]{1,64})$/;
export const ALL_EMAIL = "email:*";
export const ACCOUNT_SCOPE = /^email:([a-z0-9][a-z0-9-]{0,31}):\*$/;

export function normalizeAddress(raw: string): string | null {
  const value = raw.trim().replace(/^<|>$/g, "").toLowerCase();
  return ADDRESS.test(value) ? value : null;
}

export interface ParsedAddress { address: string; name: string | null }

/** null means invalid or unsupported input; [] means a valid empty list. */
export function parseAddressList(raw: string): ParsedAddress[] | null {
  if (!raw.trim()) return [];
  const parsed = emailAddresses.parseAddressList({ input: raw, partial: false, strict: true, rfc6532: false });
  if (!parsed) return null;
  const out: ParsedAddress[] = [];
  for (const node of parsed) {
    const mailboxes = node.type === "group" ? node.addresses : [node];
    for (const mailbox of mailboxes) {
      const address = normalizeAddress(mailbox.address);
      if (!address) return null;
      out.push({ address, name: mailbox.name?.trim() || null });
    }
  }
  return out;
}

export function parseAddress(raw: string): ParsedAddress | null {
  const parsed = parseAddressList(raw);
  return parsed?.length === 1 ? parsed[0]! : null;
}

export const domainOf = (address: string): string => address.slice(address.lastIndexOf("@") + 1);
export const addrUri = (address: string): string => `email://addr/${address.trim().toLowerCase()}`;
export const domainUri = (domain: string): string => `email://domain/${domain.trim().toLowerCase()}`;
export const accountScope = (id: string): string => `email:${id}:*`;
export const messageUri = (account: string, id: string): string => `email://${account}/msg/${id}`;
export const threadUri = (account: string, id: string): string => `email://${account}/thread/${id}`;

export function parseMessageUri(uri: string): { account: string; id: string } | null {
  const match = EMAIL_MESSAGE_URI.exec(uri);
  return match ? { account: match[1]!, id: match[2]! } : null;
}

export type Selector =
  | { kind: "addr"; uri: string; address: string }
  | { kind: "domain"; uri: string; domain: string }
  | { kind: "name"; name: string };

export function parseSelector(text: string): Selector {
  const value = text.trim();
  const addrMatch = EMAIL_ADDR_URI.exec(value);
  const address = normalizeAddress(addrMatch ? addrMatch[1]! : value);
  if (address) return { kind: "addr", uri: addrUri(address), address };
  const domainText = EMAIL_DOMAIN_URI.exec(value)?.[1] ?? (value.startsWith("@") ? value.slice(1).toLowerCase() : null);
  if (domainText && DOMAIN.test(domainText)) return { kind: "domain", uri: domainUri(domainText), domain: domainText };
  return { kind: "name", name: value };
}

export function isEmailResource(resource: string): boolean {
  if (resource === ALL_EMAIL || ACCOUNT_SCOPE.test(resource)) return true;
  if (resource.startsWith("label:")) return LABEL_NAME.test(resource.slice(6));
  const addr = EMAIL_ADDR_URI.exec(resource);
  if (addr) return normalizeAddress(addr[1]!) === addr[1];
  const domain = EMAIL_DOMAIN_URI.exec(resource);
  return domain ? DOMAIN.test(domain[1]!) : false;
}
