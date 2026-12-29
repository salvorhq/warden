import type { AuditLog } from "../audit.js";
import { INTENT_RECONCILE_AGE_MS } from "../executions.js";
import type { EmailAccountRow } from "../messages/email/accounts.js";
import type { SqlDatabase } from "../ports/sql.js";
import { headerAddresses, rawView, type GmailWriteApi, type MailBody, type MailView, type SavedDraft } from "./api.js";
import { htmlToExactText } from "./html.js";
import { emailHash, threadSubject } from "./mime.js";
import { CLOCK_SKEW_MS, lostSaves, placedDrafts, settleLostSave, type LostSave } from "./origins.js";

/** One lookup reads the content of this many drafts at most, the oldest first, because the lost draft came right after its save. */
const MAX_READ = 100;

const textsOf = (body: MailBody | null): string[] => !body ? [] : "value" in body ? [body.kind === "html" ? htmlToExactText(body.value) : body.value] : body.parts.flatMap(textsOf);
/** Words with one space around each. Layout, upper case and punctuation do not count, because an edit in Gmail can change them. */
const wordsOf = (text: string): string[] => text.normalize("NFKC").toLowerCase()
  // A script without spaces between its words. Each character then counts as a word.
  .replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/gu, " $& ")
  .match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
const phrase = (words: string[]): string => ` ${words.join(" ")} `;
/** This many words in a row that are the same count as copied text. */
const RUN = 3;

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
 * False only when the draft has nothing of the original message: no part of its text, not its subject, none of its people, no number of
 * it, and no line of a forward. Each doubt gives true, also a text or an original message that Warden cannot read.
 */
export function mayHoldCopy(draft: MailView | null, original: MailView | null, account: string): boolean {
  if (!draft?.complete || draft.unreadable || !original?.complete || original.unreadable) return true;
  const text = [draft.subject, ...textsOf(draft.body)].join("\n");
  const has = phrase(wordsOf(text));
  if (has.includes(phrase(["forwarded", "message"]))) return true;
  const people = [original.from, original.to, original.cc].map(headerAddresses);
  if (people.some((list) => list === null || list.some((address) => address !== account.toLowerCase() && text.toLowerCase().includes(address)))) return true;
  const subject = wordsOf(threadSubject(original.subject));
  if (subject.length && has.includes(phrase(subject))) return true;
  return textsOf(original.body).some((copied) => {
    const words = wordsOf(copied);
    if (words.some((word) => word.length > 2 && /\p{N}/u.test(word) && has.includes(phrase([word])))) return true;
    if (words.length <= RUN) return words.length > 0 && has.includes(phrase(words));
    return words.some((_word, i) => i + RUN <= words.length && has.includes(phrase(words.slice(i, i + RUN))));
  });
}

/**
 * Finds the draft of each forward whose save has no known result (HAR-130). Until then, each newer draft can be that forward, so a
 * read holds all of them back (readOrigins). The audit log then has the draft, and no other draft is affected. When Gmail does not
 * have the exact draft, it can be edited, or the save never reached Gmail. Only the drafts that can hold copied text stay tied to the
 * save, and no draft that comes later.
 */
export class LostDrafts {
  constructor(private readonly deps: {
    db: SqlDatabase; audit: Pick<AuditLog, "append">; now: () => Date;
    account: (id: string) => EmailAccountRow | undefined; apiFor: (account: EmailAccountRow) => Pick<GmailWriteApi, "draftsSince" | "rawDraft" | "draft" | "message">;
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
    const read: SavedDraft[] = [];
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
      read.push(draft);
    }
    // The request can still be on its way to Gmail, so the draft can still come.
    if (!over) return;
    const original = await api.message(save.original);
    settleLostSave(this.deps, save, null, [...read.filter((draft) => mayHoldCopy(views.get(draft.id) ?? null, original, account.address)), ...others.slice(MAX_READ)]);
  }
}
