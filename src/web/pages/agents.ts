import type { AgentRow, ApprovalMode } from "../../agents.js";
import type { RuleRow } from "../../rules.js";
import { html, raw, glyph, type Raw } from "../html-core.js";
import { agentNames, when, type AgentNamer } from "../words.js";
import { addButton, agentIcon, csrfField, dialogHeading, pill, selected, who } from "./shared.js";

/* ---------- Agents ---------- */

const MODE_LABEL: Readonly<Record<ApprovalMode, string>> = Object.freeze({
  client: "It asks you in its own app",
  owner: "You answer in this app",
  native: "It asks you with its own prompt",
});
export const isApprovalMode = (value: string): value is ApprovalMode => Object.hasOwn(MODE_LABEL, value);

const HARNESS_LABEL = Object.freeze({
  claude: "Claude Code", codex: "Codex", cursor: "Cursor", grok: "Grok Bot", muse: "Muse Code", vscode: "VS Code", custom: "Custom MCP",
});
export type Harness = keyof typeof HARNESS_LABEL;
const HARNESSES = Object.keys(HARNESS_LABEL) as Harness[];
/** The clients that the form offers. The setup text for VS Code stays available to a form that names it. */
const OFFERED: readonly Harness[] = ["claude", "codex", "grok", "muse", "cursor", "custom"];
/** The harness selects only the setup text. An unknown value gives the general text. */
export const harnessOf = (value: string): Harness => Object.hasOwn(HARNESS_LABEL, value) ? value as Harness : "custom";

/** An agent with its new token. Only the answer of the create form or the rotate form has it. The store keeps only the hash of the token. */
export interface CreatedAgent { id: string; token: string; harness: Harness }
/**
 * The client that an agent ID names, such as "claude-code". It chooses the setup text after a rotation. The store keeps
 * no client, so for any other ID the rotate form asks for it.
 */
export const harnessOfAgent = (id: string): Harness => harnessOf(id.split(/[-_]/)[0]!);
export interface AgentForm { id: string; mode: string; harness: Harness }

/** The MCP address is another listener, and a hosted root has its own. This stands for it when nobody gave the address. */
const MCP_URL = "<warden-mcp-url>";

/**
 * The setup text of a client. It never has the token: a pasted command stays in the shell history, and a config file gets
 * shared. It also has no command that expands the token in a shell: other processes can read the arguments of a command.
 */
function snippet(harness: Harness, url: string): string {
  if (harness === "codex") return `codex mcp add warden --url "${url}" --bearer-token-env-var WARDEN_TOKEN`;
  // Claude Code itself replaces ${WARDEN_TOKEN} when it reads .mcp.json.
  const bearer = harness === "claude" ? "Bearer ${WARDEN_TOKEN}" : "Bearer <token>";
  const server = { warden: { type: "http", url, headers: { Authorization: bearer } } };
  return JSON.stringify(harness === "vscode" ? { servers: server } : { mcpServers: server }, null, 2);
}

const tokenHint = (harness: Harness) =>
  harness === "claude" ? html`Add this to the file <code>.mcp.json</code> in your project. Set the environment variable <code>WARDEN_TOKEN</code> to the token before you start Claude Code. Do not write the token in the file.`
    : harness === "codex" ? html`Set the environment variable <code>WARDEN_TOKEN</code> to the token. Codex reads it each time it starts.`
      : html`Replace <code>&lt;token&gt;</code> with the token.`;

const copyBox = (label: string, text: string, button = "Copy") => html`<div class="field"><strong>${label}</strong><div class="copy-box"><pre><code>${text}</code></pre>
<button type="button" data-copy>${glyph("copy")}${button}</button></div></div>`;
const addressHint = (url: string) => url === MCP_URL
  ? html`<p class="hint">Replace <code>${MCP_URL}</code> with the MCP address of your Warden. For a Warden on this computer, the default is <code>http://127.0.0.1:7410/mcp</code>. With <code>mcp.socket_path</code> in config.yaml, Warden has no such address: use the address of the proxy in front of the socket.</p>` : "";

/** The token is in its own block, one time. The setup text names it only with a placeholder. */
const createdCard = (created: CreatedAgent, url: string, nameOf: AgentNamer) => html`<section class="card" id="new-token">
<h2>${glyph("key")}Token of ${nameOf(created.id)}</h2>
<p>This is the token of <code>${created.id}</code>. Warden shows it one time. Copy it now.</p>
${copyBox("Token", created.token)}
</section>
<section class="card" id="new-agent">
<h2>Setup for ${HARNESS_LABEL[created.harness]}</h2>
${copyBox("Endpoint", url)}
${copyBox("Configuration", snippet(created.harness, url), "Copy setup")}
<p class="hint">${tokenHint(created.harness)}</p>
${addressHint(url)}
</section>`;

const modeOptions = (current: string) => Object.entries(MODE_LABEL).map(([value, label]) => html`<option value="${value}"${selected(value === current)}>${label}</option>`);

const suggestions: Readonly<Record<Harness, string>> = Object.freeze({ claude: "claude-code", codex: "codex", cursor: "cursor", grok: "grok-bot", muse: "muse-code", vscode: "vscode", custom: "custom-mcp" });

const where = (harness: Harness) => harness === "claude" ? "Add the configuration to the file .mcp.json in your project."
  : harness === "codex" ? "Run the configuration command in a terminal." : `Add the configuration to the MCP settings of ${harness === "custom" ? "your client" : HARNESS_LABEL[harness]}.`;

function agentRow(a: AgentRow, rules: number, csrf: string, now: number, url: string, nameOf: AgentNamer): Raw {
  const action = (name: string, body: Raw, confirm: string) => html`<form method="post" action="/agents/${name}" class="inline" data-confirm="${confirm}">${csrfField(csrf)}<input type="hidden" name="agent" value="${a.id}">${body}</form>`;
  return html`<li class="agent-row">
<div class="agent-id">${who(a.id, nameOf)}${pill("allow", "Active")}<p>Added ${when(a.created_at, now)}</p></div>
<div class="agent-endpoint copy-box"><div><code>${url}</code><p><code class="masked">wdn_********</code> · ID <span class="mono">${a.id}</span> · <a href="/rules">${rules === 1 ? "1 rule" : `${rules} rules`}</a>${a.chat_approval ? " · can also ask in the chat" : ""}</p></div></div>
<form method="post" action="/agents/mode" class="inline agent-mode">${csrfField(csrf)}<input type="hidden" name="agent" value="${a.id}">
<select name="mode" aria-label="Approval mode of ${a.id}">${modeOptions(a.approval_mode)}</select><button>Update</button></form>
<div class="actions"><button type="button" data-copy="${url}" aria-label="Copy the MCP endpoint of ${a.id}">${glyph("copy")}Copy</button>
${action("rotate", html`${harnessOfAgent(a.id) === "custom" ? html`<select name="harness" aria-label="Client of ${a.id}">${HARNESSES.map((key) => html`<option value="${key}"${selected(key === "custom")}>${HARNESS_LABEL[key]}</option>`)}</select>` : ""}<button aria-label="Rotate the token of ${a.id}">Rotate</button>`, `Make a new token for ${a.id}? The old token stops at once.`)}
${action("remove", html`<button class="danger" aria-label="Revoke ${a.id}">Revoke</button>`, `Remove the agent ${a.id}? Its token stops at once.`)}</div></li>`;
}

/** `agents` is null when the list cannot be read after an agent was added. The page must still show the token. */
export function agentsPage(agents: AgentRow[] | null, rules: RuleRow[], csrf: string, now: number, created?: CreatedAgent, input?: AgentForm, mcpUrl?: string): Raw {
  const url = mcpUrl ?? MCP_URL;
  // The rules of a removed agent stay, so its name counts here too, as on the Rules page.
  const nameOf = agentNames([...(agents ?? []).map((a) => a.id), ...rules.map((r) => r.agent), ...(created ? [created.id] : [])]);
  const form = input ?? { id: "", mode: "client", harness: "claude" };
  // A form that failed keeps its client, also one that is not offered.
  const offered = OFFERED.includes(form.harness) ? OFFERED : [...OFFERED, form.harness];
  const own = (id: string) => rules.filter((rule) => rule.agent === id).length;
  return html`<div class="heading between"><h1>Agents</h1>${addButton("agent")}</div>
${created ? createdCard(created, url, nameOf) : ""}
<section class="panel" aria-labelledby="agents-title"><div class="panel-head"><h2 id="agents-title">Connected agents &amp; MCP endpoints</h2></div>
${agents === null ? html`<p class="muted empty">The list cannot be read now. Copy the token first. Then open the <a href="/agents">Agents</a> page again.</p>`
    : agents.length ? html`<ul class="agent-list">${agents.map((a) => agentRow(a, own(a.id), csrf, now, url, nameOf))}</ul>`
    : html`<p class="muted empty">No agent is connected yet.</p>`}</section>
${agents?.length ? addressHint(url) : ""}
<p class="hint">Reconnect the client after you change its approval mode. The rules of a removed agent stay on the <a href="/rules">Rules</a> page. A new agent with the same ID gets them.</p>
<dialog id="add-agent" aria-labelledby="modal-title"${input ? raw(" data-retry") : ""}>
${dialogHeading("agent")}
<form method="post" action="/agents">${csrfField(csrf)}
<fieldset id="setup"><legend>Choose a client</legend>
${offered.map((key) => html`<label>
<input type="radio" name="harness" value="${key}" data-suggestion="${suggestions[key]}"${key === form.harness ? raw(" checked") : ""}>
<span class="who">${agentIcon(key)}${HARNESS_LABEL[key]}</span></label>`)}
</fieldset>
<div class="form-grid"><label>Agent ID <input name="id" value="${form.id}" placeholder="claude-code" maxlength="64" autocomplete="off" required></label>
<label>Approval mode <select name="approval_mode">${modeOptions(form.mode)}</select></label></div>
<div id="preview" aria-live="polite">${offered.map((key) => html`<div data-preview="${key}"${key !== form.harness ? raw(" hidden") : ""}>
<ol class="setup-steps"><li>Select Add agent. Warden makes the token.</li><li>Copy the token. Warden shows it one time.</li><li>${where(key)}</li><li>Start ${HARNESS_LABEL[key]} again.</li></ol>
${copyBox("Configuration", snippet(key, url))}</div>`)}
${copyBox("Endpoint", url)}
<div class="field"><strong>Token</strong><p>The next page shows the token with a Copy button.</p></div></div>
<div class="actions"><button type="button" data-dismiss>Cancel</button><button class="gold">Add agent</button></div>
</form></dialog>`;
}
