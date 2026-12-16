/**
 * Approval notify (refactor plan, section 3.5): how the owner learns that a request waits, and where the owner answers it.
 * Local: no message, and a link only when the address of the web app is configured. A hosted adapter can send email
 * or a push message later. The link opens the approval page. The link does not approve by itself: the page needs the
 * owner session and a form with the CSRF token.
 */
export interface ApprovalNotice {
  request_id: string;
  agent: string;
  expires_at: string;
  /** The number of items that wait. No item text: a notice holds no private content. */
  items: number;
}

export interface ApprovalNotifier {
  /** The address of the approval page of one request. null: no web address is known. */
  approvalUrl(requestId: string): string | null;
  /** Tell the owner that a request waits. Call it after the commit, never inside a transaction. */
  pending(notice: ApprovalNotice): Promise<void>;
}

/** The default: no link and no message. */
export const noApprovalNotifier: ApprovalNotifier = {
  approvalUrl: () => null,
  pending: async () => undefined,
};

/** The local web app at a known address, such as https://box.example.ts.net:7443. It sends no message. */
export function webApprovalNotifier(origin: string): ApprovalNotifier {
  const base = new URL(origin).origin;
  return {
    approvalUrl: (requestId) => `${base}/approvals/${encodeURIComponent(requestId)}`,
    pending: async () => undefined,
  };
}
