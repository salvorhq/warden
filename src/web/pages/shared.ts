/** Small HTML helpers that more than one page uses. */
import { agentName } from "../words.js";
import { glyph, html, raw } from "../html-core.js";

export const csrfField = (csrf: string) => html`<input type="hidden" name="csrf" value="${csrf}">`;
export const selected = (on: boolean) => (on ? raw(" selected") : "");
export const status = (dot: "allow" | "ask" | "error" | "", text: string) =>
  html`<span class="status${dot === "error" ? " alert" : ""}"><span class="dot ${dot}" aria-hidden="true"></span>${text}</span>`;
export const facts = (rows: Array<[string, unknown]>) => html`<dl class="facts">${rows.filter(([, v]) => v !== null && v !== undefined && v !== "").map(([k, v]) => html`<dt>${k}</dt><dd>${v}</dd>`)}</dl>`;
export const command = (cmd: string) => html`<code>${cmd}</code>`;
export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export const trash = (label: string) => html`<button class="trash-button" aria-label="${label}" title="${label}">${glyph("trash")}</button>`;

export function agentIcon(id: string) {
  const key = id.split(/[-_]/)[0];
  const icon = key === "cursor" ? glyph("cursor") : key === "vscode" ? glyph("editor")
    : id === "*" ? glyph("agents") : key === "claude" || key === "codex" || key === "grok" ? "" : glyph("custom");
  return html`<span class="tile" data-harness="${key}">${icon}</span>`;
}

export const who = (id: string) => html`<span class="who">${agentIcon(id)}${agentName(id)}</span>`;

export const addButton = (name: "agent" | "rule") =>
  html`<button class="gold" type="button" data-open="add-${name}">${glyph("plus")}Add ${name}</button>`;

export const dialogHeading = (name: "agent" | "rule") =>
  html`<div class="between"><h2 id="modal-title">${glyph(name === "rule" ? "rules" : "agents")}Add ${name}</h2>
<button class="plain" type="button" data-dismiss aria-label="Close">${glyph("close")}</button></div>`;
