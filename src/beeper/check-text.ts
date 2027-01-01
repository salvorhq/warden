/** The text of a draft or a message. Portable: both sides of the bridge and self-hosted Warden use it. */

/** The most characters of one draft or message. A chat can have a lower limit. */
export const MAX_TEXT = 10_000;

/**
 * Characters that an owner cannot see or that change the order of the text on the screen. The owner approves the text that
 * they see, so Warden refuses these. A line break, a tab and the joiners of emoji and of some scripts stay allowed.
 */
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\u115f\u1160\u3164\uffa0\ufeff\ufff9-\ufffb]|[\u{e0000}-\u{e007f}]/u;

/** The exact text of a draft or a send, or the reason why Warden refuses it. CRLF becomes LF before the owner sees it. */
export function checkText(value: unknown): { text: string } | { refused: string } {
  if (typeof value !== "string" || !value.trim()) return { refused: "Give the text of the message." };
  const text = value.replace(/\r\n/g, "\n");
  if (text.length > MAX_TEXT) return { refused: `Keep the text to ${MAX_TEXT} characters or less.` };
  if (!text.isWellFormed() || HIDDEN.test(text)) return { refused: "The text has a hidden or control character. Remove it and try again." };
  return { text };
}
