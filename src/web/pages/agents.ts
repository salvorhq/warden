import type { AgentRow, ApprovalMode } from "../../agents.js";
import type { RuleRow } from "../../rules.js";
import { html, raw, glyph, type Raw } from "../html-core.js";
import { agentName, when } from "../words.js";
import { addButton, agentIcon, csrfField, dialogHeading, selected, trash, who } from "./shared.js";

/* ---------- Agents ---------- */

const MODE_LABEL: Readonly<Record<ApprovalMode, string>> = Object.freeze({
  client: "It asks you in its own app",
  owner: "You answer in this app",
  native: "It asks you with its own prompt",
});
export const isApprovalMode = (value: string): value is ApprovalMode => Object.hasOwn(MODE_LABEL, value);

const HARNESS_LABEL = Object.freeze({
  claude: "Claude Code", codex: "Codex", cursor: "Cursor", grok: "Grok Bot", vscode: "VS Code", custom: "Custom MCP",
});
export type Harness = keyof typeof HARNESS_LABEL;
/** The harness selects only the setup text. An unknown value gives the general text. */
export const harnessOf = (value: string): Harness => Object.hasOwn(HARNESS_LABEL, value) ? value as Harness : "custom";

/** A new agent with its token. Only the answer of the create form has it. The store keeps only the hash of the token. */
export interface CreatedAgent { id: string; token: string; harness: Harness }
export interface AgentForm { id: string; mode: string; harness: Harness }

/** The web app does not know the MCP address: it is another listener, and a hosted root has its own. */
const MCP_URL = "<warden-mcp-url>";

/**
 * The setup text of a client. It never has the token: a pasted command stays in the shell history, and a config file gets
 * shared. It also has no command that expands the token in a shell: other processes can read the arguments of a command.
 */
function snippet(harness: Harness): string {
  if (harness === "codex") return `codex mcp add warden --url "${MCP_URL}" --bearer-token-env-var WARDEN_TOKEN`;
  // Claude Code itself replaces ${WARDEN_TOKEN} when it reads .mcp.json.
  const bearer = harness === "claude" ? "Bearer ${WARDEN_TOKEN}" : "Bearer <token>";
  const server = { warden: { type: "http", url: MCP_URL, headers: { Authorization: bearer } } };
  return JSON.stringify(harness === "vscode" ? { servers: server } : { mcpServers: server }, null, 2);
}

const tokenHint = (harness: Harness) =>
  harness === "claude" ? html`Add this to the file <code>.mcp.json</code> in your project. Set the environment variable <code>WARDEN_TOKEN</code> to the token before you start Claude Code. Do not write the token in the file.`
    : harness === "codex" ? html`Set the environment variable <code>WARDEN_TOKEN</code> to the token. Codex reads it each time it starts.`
      : html`Replace <code>&lt;token&gt;</code> with the token.`;

/** The token is in its own block, one time. The setup text names it only with a placeholder. */
const createdCard = (created: CreatedAgent) => html`<section class="card" id="new-token">
<h2>Token of ${agentName(created.id)}</h2>
<p>This is the token of <code>${created.id}</code>. Warden shows it one time. Copy it now.</p>
<div class="copy-box"><pre><code>${created.token}</code></pre>
<button type="button" data-copy>${glyph("copy")}Copy</button></div>
</section>
<section class="card" id="new-agent">
<h2>Setup for ${HARNESS_LABEL[created.harness]}</h2>
<div class="copy-box"><pre><code>${snippet(created.harness)}</code></pre>
<button type="button" data-copy>${glyph("copy")}Copy setup</button></div>
<p class="hint">${tokenHint(created.harness)}</p>
<p class="hint">Replace <code>${MCP_URL}</code> with the MCP address of your Warden. For a Warden on this computer, the default is <code>http://127.0.0.1:7410/mcp</code>.</p>
</section>`;

const modeOptions = (current: string) => Object.entries(MODE_LABEL).map(([value, label]) => html`<option value="${value}"${selected(value === current)}>${label}</option>`);

const suggestions = Object.freeze({ claude: "claude-code", codex: "codex", cursor: "cursor", grok: "grok-bot", vscode: "vscode", custom: "custom-mcp" });

/** `agents` is null when the list cannot be read after an agent was added. The page must still show the token. */
export function agentsPage(agents: AgentRow[] | null, rules: RuleRow[], csrf: string, now: number, created?: CreatedAgent, input?: AgentForm): Raw {
  const form = input ?? { id: "", mode: "client", harness: "claude" };
  const own = (id: string) => rules.filter((rule) => rule.agent === id).length;
  return html`<div class="heading between"><h1>Agents</h1>${addButton("agent")}</div>
${created ? createdCard(created) : ""}
<section class="panel"><h2 class="section-title">${glyph("agents")}Connected agents</h2>
${agents === null ? html`<p class="muted empty">The list cannot be read now. Copy the token first. Then open the <a href="/agents">Agents</a> page again.</p>`
    : agents.length ? html`<table class="data agents-table"><thead><tr><th>Agent</th><th>Agent ID</th><th>Approval mode</th><th>Rules</th><th>Remove</th></tr></thead>
<tbody>${agents.map((a) => html`<tr>
<td>${who(a.id)}<p>Added ${when(a.created_at, now)}</p></td><td><code>${a.id}</code></td>
<td><form method="post" action="/agents/mode" class="inline">${csrfField(csrf)}<input type="hidden" name="agent" value="${a.id}">
<select name="mode" aria-label="Approval mode of ${a.id}">${modeOptions(a.approval_mode)}</select><button>Update</button></form></td>
<td><span class="pill">${own(a.id)}<span class="sr"> rules</span></span></td>
<td><form method="post" action="/agents/remove" data-confirm="Remove the agent ${a.id}? Its token stops at once.">${csrfField(csrf)}<input type="hidden" name="agent" value="${a.id}">${trash(`Remove ${a.id}`)}</form></td>
</tr>`)}</tbody></table>`
    : html`<p class="muted empty">No agent is connected yet.</p>`}</section>
<p class="hint">Reconnect the client after you change its approval mode. The rules of a removed agent stay on the <a href="/rules">Rules</a> page. A new agent with the same ID gets them.</p>
<dialog id="add-agent" aria-labelledby="modal-title"${input ? raw(" data-retry") : ""}>
${dialogHeading("agent")}
<form method="post" action="/agents">${csrfField(csrf)}
<fieldset id="setup"><legend>Choose a client</legend>
${(Object.keys(HARNESS_LABEL) as Harness[]).map((key) => html`<label>
<input type="radio" name="harness" value="${key}" data-suggestion="${suggestions[key]}"${key === form.harness ? raw(" checked") : ""}>
<span class="who">${agentIcon(key)}${HARNESS_LABEL[key]}</span></label>`)}
</fieldset>
<label>Agent ID <input name="id" value="${form.id}" placeholder="claude-code" maxlength="64" autocomplete="off" required></label>
<label>Approval mode <select name="approval_mode">${modeOptions(form.mode)}</select></label>
<div id="preview" aria-live="polite">${(Object.keys(HARNESS_LABEL) as Harness[]).map((key) =>
    html`<div data-preview="${key}"${key !== form.harness ? raw(" hidden") : ""}><strong>Setup for ${HARNESS_LABEL[key]}</strong><pre><code>${snippet(key)}</code></pre></div>`)}</div>
<div class="actions"><button type="button" data-dismiss>Cancel</button><button class="gold">Add agent</button></div>
</form></dialog>`;
}
