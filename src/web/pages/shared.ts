/** Small HTML helpers that more than one page uses. */
import { clientOf, type AgentClient } from "../../agent-clients.js";
import { agentName, type AgentNamer } from "../words.js";
import { glyph, html, raw, type Raw } from "../html-core.js";
import { SERVICE_NAME, type ServiceId } from "../services.js";

export const csrfField = (csrf: string) => html`<input type="hidden" name="csrf" value="${csrf}">`;
export const selected = (on: boolean) => (on ? raw(" selected") : "");
export const status = (dot: "allow" | "ask" | "error" | "", text: string) =>
  html`<span class="status${dot === "error" ? " alert" : ""}"><span class="dot ${dot}" aria-hidden="true"></span>${text}</span>`;
export const facts = (rows: Array<[string, unknown]>) => html`<dl class="facts">${rows.filter(([, v]) => v !== null && v !== undefined && v !== "").map(([k, v]) => html`<dt>${k}</dt><dd>${v}</dd>`)}</dl>`;
export const command = (cmd: string) => html`<code>${cmd}</code>`;
export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The mark of the client of an agent. An agent of an unknown client gets the general mark. */
export function agentIcon(id: string, client: AgentClient | undefined = clientOf({ id })) {
  const key = id === "owner" || id === "*" ? id : client ?? "custom";
  const icon = key === "owner" ? glyph("user") : key === "*" ? glyph("agents") : key === "muse" || key === "cursor" || key === "custom" ? glyph(key)
    : key === "vscode" ? glyph("editor") : "";
  return html`<span class="tile" data-harness="${key}">${icon}</span>`;
}

/** `nameOf`: the names on a page with a list of agents, where two agents can have the same name (agentNames). */
export const who = (id: string, nameOf: AgentNamer = agentName) => html`<span class="who">${agentIcon(id, nameOf.client?.(id))}${id === "*" ? "Any agent" : nameOf(id)}</span>`;

/** The mark of a service. Its name stands next to it, so the mark itself says nothing. */
export const serviceIcon = (service: ServiceId) =>
  html`<span class="tile" data-service="${service}" aria-hidden="true">${service === "rules" ? glyph("rules") : service === "warden" || service === "label" ? glyph("shield") : ""}</span>`;
export const serviceChip = (service: ServiceId) => html`<span class="who">${serviceIcon(service)}${SERVICE_NAME[service]}</span>`;

/** Who asks for what: the agent, an arrow, the service. */
export const flow = (agent: string, service: ServiceId, nameOf: AgentNamer = agentName): Raw =>
  html`<span class="flow">${who(agent, nameOf)}<span class="flow-arrow">${glyph("arrow")}<span class="sr"> to </span></span>${serviceChip(service)}</span>`;

export type PillTone = "allow" | "ask" | "deny" | "info" | "";
export const pill = (tone: PillTone, text: string) => html`<span class="pill ${tone}">${text}</span>`;

/** The steps behind a button. A native details element, so it needs no script. */
export const popover = (label: unknown, tone: "" | " ghost" | " quiet" | " gold" | " icon-only", steps: Raw, aria?: string) => html`<details class="connect">
<summary class="button small${tone}"${aria ? html` aria-label="${aria}"` : ""}>${label}</summary>
<div class="connect-panel">${steps}</div>
</details>`;

export const info = (id: string, label: string, body: Raw) => html`<div class="info-wrap">
<button type="button" class="info-button" aria-label="About ${label}" aria-expanded="false" aria-controls="${id}">i</button>
<div class="info-panel" tabindex="0" id="${id}" hidden>${body}</div></div>`;

export const detailHeading = (title: string, href: string, back: string) =>
  html`<div class="heading between detail-heading"><h1>${title}</h1><a href="${href}">← ${back}</a></div>`;

/** Native disclosure keeps the actions available with no script. */
export const overflow = (label: string, actions: Raw) => html`<details class="overflow">
<summary class="button small" aria-label="More actions for ${label}">${glyph("ellipsis")}</summary>
<div class="overflow-panel">${actions}</div></details>`;

export const addButton = (name: "agent" | "rule") =>
  html`<button class="gold" type="button" data-open="add-${name}">${glyph("plus")}Add ${name === "rule" ? "custom rule" : name}</button>`;

export const dialogHeading = (name: "agent" | "rule") =>
  html`<div class="between"><h2 id="modal-title">${glyph(name === "rule" ? "rules" : "agents")}Add ${name === "rule" ? "custom rule" : name}</h2>
<button class="plain" type="button" data-dismiss aria-label="Close">${glyph("close")}</button></div>`;

export const queueState = (count: number) => html`<span class="queue-state">${glyph(count ? "clock" : "verified")}${count ? plural(count, "pending request", "pending requests") : "No pending requests"}</span>`;

export const table = (label: string, style: string, columns: (string | Raw)[], rows: Raw[]) => html`<div class="scroll" tabindex="0" role="region" aria-label="${label}">
<table class="${style}"><thead><tr>${columns.map(column => html`<th scope="col">${column}</th>`)}</tr></thead>
<tbody>${rows}</tbody></table></div>`;
