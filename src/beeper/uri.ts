/** Beeper rule targets: all of Beeper, one account, or one chat. Every ID is percent-encoded, so a ':' in it cannot fake a level. Portable. */
export const ALL_BEEPER = "beeper:*";
/** The one approval item of a Beeper request. */
export const BEEPER_REQUEST_ITEM = "warden://request/beeper";

const PART = "[A-Za-z0-9._%-]{1,1500}";
export const BEEPER_ACCOUNT_URI = new RegExp(`^beeper:account:(${PART})$`);
export const BEEPER_CHAT_URI = new RegExp(`^beeper:chat:(${PART}):(${PART})$`);

const encode = (id: string): string => encodeURIComponent(id).replace(/[!'()*~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
/** One spelling for each ID: a rule on another spelling would never match. */
function decode(part: string): string | null {
  try { const id = decodeURIComponent(part); return encode(id) === part ? id : null; } catch { return null; }
}

/** An ID as Beeper gives it. Longer values, control characters and broken text are refused. */
export const isBeeperId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 500 && value.isWellFormed() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value) && value !== "." && value !== "..";

export const beeperAccountUri = (account: string): string => `beeper:account:${encode(account)}`;
export const beeperChatUri = (account: string, chat: string): string => `beeper:chat:${encode(account)}:${encode(chat)}`;

export function parseBeeperAccount(uri: string): string | null {
  const match = BEEPER_ACCOUNT_URI.exec(uri);
  const account = match && decode(match[1]!);
  return isBeeperId(account) ? account : null;
}
export function parseBeeperChat(uri: string): { account: string; chat: string } | null {
  const match = BEEPER_CHAT_URI.exec(uri);
  const [account, chat] = match ? [decode(match[1]!), decode(match[2]!)] : [null, null];
  return isBeeperId(account) && isBeeperId(chat) ? { account, chat } : null;
}
/** A rule target for Beeper. */
export const isBeeperResource = (resource: string): boolean =>
  resource === ALL_BEEPER || parseBeeperAccount(resource) !== null || parseBeeperChat(resource) !== null;
