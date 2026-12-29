/** The short pages around the console: a refusal, an error, an unavailable part and the confirmation without a script. */
import { glyph, html, type Raw } from "../html-core.js";
import { csrfField } from "./shared.js";

/** One link of a notice. The first one is the gold button of the view, when `primary` is set. */
export interface NoticeLink { href: string; label: string; primary?: boolean }

const links = (list: readonly NoticeLink[]) => list.length
  ? html`<div class="actions">${list.map((link) => html`<a class="button${link.primary ? " gold" : " ghost"}" href="${link.href}">${link.label}</a>`)}</div>` : "";

/** What happened, in the same weight as an empty state, and the way out. */
export const notice = (text: string, list: readonly NoticeLink[]): Raw =>
  html`<div class="empty" role="status">${glyph("alert")}<p>${text}</p>${links(list)}</div>`;

/** A full page with one notice. */
export const noticePage = (heading: string, text: string, list: readonly NoticeLink[]): Raw =>
  html`<div class="heading between"><h1>${heading}</h1></div>
<section class="panel notice-panel">${notice(text, list)}</section>`;

export const DASHBOARD: NoticeLink = { href: "/", label: "Dashboard" };

/** One destructive form that arrived without the `confirmed` field. */
export interface Confirmation {
  /** The same question as in the confirmation modal, with what the change does. */
  question: string;
  /** The address of the form. The confirmed form goes to the same address. */
  action: string;
  /** The words of the button that does it. */
  label: string;
  /** The fields of the form, sent again. */
  fields: ReadonlyArray<readonly [name: string, value: string]>;
  /** The page that the form came from, always a path of this app. */
  cancel: string;
  /** false: the gold button, as in the modal. Default: the danger button. */
  danger?: boolean;
}

/** The confirmation step for a browser without a script. With a script, the modal of layout() does this. */
export const confirmPage = ({ question, action, label, fields, cancel, danger = true }: Confirmation, csrf: string): Raw =>
  html`<div class="heading between"><h1>Confirm action</h1></div>
<section class="card" id="confirm-step"><p>${question}</p>
<form method="post" action="${action}" class="actions">${csrfField(csrf)}${fields.map(([name, value]) => html`<input type="hidden" name="${name}" value="${value}">`)}<input type="hidden" name="confirmed" value="1">
<a class="button ghost" href="${cancel}">Cancel</a><button class="${danger ? "danger" : "gold"}">${label}</button></form></section>`;
