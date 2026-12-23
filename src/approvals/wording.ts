/**
 * the words that tell an agent how to ask the owner about a pending request.
 * The owner sees two choices and the items in plain words. The request ID and the purpose
 * stay between the agent and Warden: the agent passes the request ID only to approve_request.
 */
const CHOICES = "Offer exactly two choices: Allow once and Deny. " +
  "Name only the listed items, in plain words, such as a meeting title and date. " +
  "Do not show the request ID or the purpose in chat. Use the request ID only in approve_request.";

const call = (requestId?: string) => requestId
  ? `call approve_request with request_id=${requestId} and decision=allow_once or decision=deny.`
  : "call approve_request with allow_once or deny.";

/** Native mode: the agent asks with its own native question tool. */
export function nativeApprovalText(requestId?: string): string {
  return `Use your own native question tool to ask the owner. ${CHOICES} ` +
    "The choice applies to all listed items. Wait for the owner's answer to this request. " +
    `Then ${call(requestId)} A cancel means deny. Never infer approval from an earlier answer or from the task itself. ` +
    "If your native question tool is unavailable, leave this request pending and tell the owner.";
}

/** Chat mode: the agent asks the owner in its chat. */
export function chatApprovalText(): string {
  return `Ask the owner in chat. ${CHOICES} After the owner's answer, ${call()}`;
}

/**
 * The wording profile: the sentences that depend on where Warden runs (refactor plan, section 4, "Pending text").
 * The self-hosted profile is the default. Its text names the local command and is the text of every release until now.
 * The hosted profile names no command and no machine: the owner answers on the approval page.
 */
export interface Wording {
  /** The owner must answer. The long form: the vault, Granola and Notion use it. `link` is approval_url, when it is known. */
  ownerReview(requestId: string, link?: string): string;
  /** The owner must answer. The short form: messages, Gmail, Google Calendar and Google Drive use it. */
  ownerRun(requestId: string, link?: string): string;
}

/**
 * The link stands between two spaces, with no punctuation and no line break after it. The text is also sent inside JSON,
 * where a line break is the two characters "\n", and a client that finds links in text would take them into the link.
 */
const openLink = (link: string) => link.startsWith("/")
  ? `open ${link} in the Warden web app and answer this request there`
  : `open ${link} and answer this request there`;

export const selfHostedWording: Wording = {
  ownerReview: (requestId, link) => (link
    ? `Ask the owner to ${openLink(link)}, or to review it with warden approval show ${requestId}. `
    : `Ask the owner to review this request with warden approval show ${requestId}. `) +
    "Only the owner can approve it on the Warden Mac. Wait for the owner, then call check_request. Do not approve it yourself.",
  ownerRun: (requestId, link) => (link
    ? `Ask the owner to ${openLink(link)}, or to run warden approval show ${requestId}. `
    : `Ask the owner to run warden approval show ${requestId}. `) + "Then call check_request.",
};

export const hostedWording: Wording = {
  ownerReview: (_requestId, link) => `Ask the owner to ${link ? openLink(link) : "open the Warden approval page and answer this request"}. ` +
    "Only the owner can approve it there. Wait for the owner, then call check_request. Do not approve it yourself.",
  ownerRun: (_requestId, link) => `Ask the owner to ${link ? openLink(link) : "open the Warden approval page and answer this request"}. Then call check_request.`,
};
