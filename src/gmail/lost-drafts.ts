import type { AuditLog } from "../audit.js";
import { INTENT_RECONCILE_AGE_MS } from "../executions.js";
import type { EmailAccountRow } from "../messages/email/accounts.js";
import type { SqlDatabase } from "../ports/sql.js";
import { headerAddresses, rawView, type GmailWriteApi, type MailView } from "./api.js";
import { emailHash } from "./mime.js";
import { CLOCK_SKEW_MS, lostSaves, placedDrafts, settleLostSave, type LostSave } from "./origins.js";

/** One lookup reads the content of this many drafts at most, the oldest first, because the lost draft came right after its save. */
const MAX_READ = 100;

/** True when this is the draft with the content of the save (EmailContent, emailHash). Gmail can add a line break at the end of the text. */
function isSave(view: MailView, account: string, hash: string): boolean {
  if (!view.body || !("value" in view.body) || view.body.kind !== "text" || view.attachments.length) return false;
  const [from, to, cc, bcc] = [view.from, view.to, view.cc, view.bcc].map(headerAddresses);
  if (!to || !cc || !bcc || from?.length !== 1 || from[0] !== account.toLowerCase()) return false;
  const body = view.body.value.replace(/\r\n/g, "\n");
  return [body, body.replace(/\n$/, "")].some((text) =>
    emailHash({ from: account, to, cc, bcc, subject: view.subject, body: text, threadId: null, inReplyTo: null, references: [] }) === hash);
}

/**
 * Finds the draft of each forward whose save has no known result (HAR-130). Until then, each newer draft can be that forward, so a
 * read holds all of them back (readOrigins). The audit log then has the draft, and no other draft is affected. When Gmail does not
 * have the exact draft, it can be edited, or the save never reached Gmail. Nothing in a draft proves that it has no copied text. So
 * each draft of that time that no other save made stays tied to the save, and no draft that comes later.
 */
export class LostDrafts {
  constructor(private readonly deps: {
    db: SqlDatabase; audit: Pick<AuditLog, "append">; now: () => Date;
    account: (id: string) => EmailAccountRow | undefined; apiFor: (account: EmailAccountRow) => Pick<GmailWriteApi, "draftsSince" | "rawDraft" | "draft">;
  }) {}

  /** Never throws. After a failure nothing is recorded, the drafts stay held back, and the next read tries again. */
  async find(accountId: string): Promise<void> {
    try {
      const lost = lostSaves(this.deps.db, accountId);
      const account = lost.length ? this.deps.account(accountId) : undefined;
      if (!account) return;
      const api = this.deps.apiFor(account);
      const views = new Map<string, MailView | null>();
      for (const save of lost) await this.settle(save, account, api, views);
    } catch { /* Gmail is not available now. */ }
  }

  private async settle(save: LostSave, account: EmailAccountRow, api: ReturnType<LostDrafts["deps"]["apiFor"]>, views: Map<string, MailView | null>): Promise<void> {
    // Read the time first: the list must be newer than the end of the call.
    const over = this.deps.now().getTime() - save.changed > INTENT_RECONCILE_AGE_MS;
    const listed = await api.draftsSince(new Date(save.started - CLOCK_SKEW_MS));
    const placed = placedDrafts(this.deps.db, account.id);
    // Gmail gives the newest one first.
    const others = listed.filter((draft) => !placed.has(draft.id)).reverse();
    for (const draft of others.slice(0, MAX_READ)) {
      if (!views.has(draft.id)) {
        const content = await api.rawDraft(draft.id);
        if (!content) continue;
        // An edit during the lookup gives other bytes. The view is then the newer one, and the thread is the same.
        views.set(draft.id, rawView(content) ?? await api.draft(draft.id));
      }
      const view = views.get(draft.id)!;
      if (view && save.hash !== null && isSave(view, account.address, save.hash)) {
        settleLostSave(this.deps, save, { ...draft, messageId: view.id }, []);
        return;
      }
    }
    // Before that, the request can still be on its way to Gmail, so the draft can still come.
    if (over) settleLostSave(this.deps, save, null, others);
  }
}
