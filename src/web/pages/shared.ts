/** Small HTML helpers that more than one page uses. */
import { html, raw } from "../html-core.js";

export const csrfField = (csrf: string) => html`<input type="hidden" name="csrf" value="${csrf}">`;
export const selected = (on: boolean) => (on ? raw(" selected") : "");
export const status = (dot: "allow" | "ask" | "error" | "", text: string) =>
  html`<span class="status${dot === "error" ? " alert" : ""}"><span class="dot ${dot}" aria-hidden="true"></span>${text}</span>`;
export const facts = (rows: Array<[string, unknown]>) => html`<dl class="facts">${rows.filter(([, v]) => v !== null && v !== undefined && v !== "").map(([k, v]) => html`<dt>${k}</dt><dd>${v}</dd>`)}</dl>`;
export const command = (cmd: string) => html`<code>${cmd}</code>`;
export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
