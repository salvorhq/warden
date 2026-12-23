/**
 * Approval notify (refactor plan, section 3.5): how the owner learns that a request waits, and where the owner answers it.
 * Local: no message, and a link. The link is absolute when the address of the web app is configured, else a path. A hosted adapter can send email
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
  /** The address of the approval page of one request, or its path in the web app. null: this host gives no link. */
  approvalUrl(requestId: string): string | null;
  /** Tell the owner that a request waits. Call it after the commit, never inside a transaction. */
  pending(notice: ApprovalNotice): Promise<void>;
}

/** No link and no message. */
export const noApprovalNotifier: ApprovalNotifier = {
  approvalUrl: () => null,
  pending: async () => undefined,
};

/**
 * The web app sends no message. With an origin, such as https://box.example.ts.net:7443, the link is absolute.
 * Without one, it is the path of the page.
 */
export function webApprovalNotifier(origin?: string): ApprovalNotifier {
  const base = origin === undefined ? "" : new URL(origin).origin;
  return {
    approvalUrl: (requestId) => `${base}/approvals/${encodeURIComponent(requestId)}`,
    pending: async () => undefined,
  };
}

/** The public address of the web app: web.approval_origin, else the first web address of web.public_origins. */
export function approvalOrigin(web: { approval_origin?: string; public_origins: readonly string[] }): string | undefined {
  if (web.approval_origin) return web.approval_origin;
  const first = web.public_origins.find((origin) => /^https?:\/\//i.test(origin));
  return first === undefined ? undefined : new URL(first).origin;
}
