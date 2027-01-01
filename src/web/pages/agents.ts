import { eventTime } from "../activity.js";
import { requestKey, type AuditRow } from "./audit.js";
import type { AgentRow } from "../../agents.js";
import type { AgentSettings, AgentSettingsError } from "../../ports/admin.js";
import type { RuleRow } from "../../rules.js";
import { html, raw, glyph, type Raw } from "../html-core.js";
import { agentNames, clockTime, todayAt, when, type AgentNamer } from "../words.js";
import { CLIENT_NAME, clientOf, isAgentClient, type AgentClient, type AgentIdentity } from "../../agent-clients.js";
import { CODEX_INTRO, CODEX_PROMPT_NOTE, CODEX_RUN, codexCommand, codexToml } from "../../codex-setup.js";
import { addButton, agentIcon, csrfField, dialogHeading, info, overflow, pill, plural, selected, table } from "./shared.js";

/* ---------- Agents ---------- */

const HARNESS_LABEL = CLIENT_NAME;
export type Harness = AgentClient;
const HARNESSES = Object.keys(HARNESS_LABEL) as Harness[];
/** The clients that the form offers. The setup text for VS Code stays available to a form that names it. */
const OFFERED: readonly Harness[] = ["codex", "claude", "claude-desktop", "chatgpt", "cursor", "grok", "muse", "custom"];
/** The offered clients, and the client of a form that is not offered. */
const offeredWith = (harness: Harness): readonly Harness[] => OFFERED.includes(harness) ? OFFERED : [...OFFERED, harness];
/** The harness selects only the setup text. An unknown value gives the general text. */
export const harnessOf = (value: string): Harness => isAgentClient(value) ? value : "custom";

/** An agent with its new token. Only the answer of the create form or the rotate form has it. The store keeps only the hash of the token. */
export interface CreatedAgent { id: string; label?: string; token: string; harness: Harness }
/** The client of an agent chooses the setup text after a rotation. An agent of no known client: the rotate form asks for it. */
export const harnessOfAgent = (agent: AgentIdentity): Harness => clientOf(agent) ?? "custom";
export interface AgentForm { id: string; name: string; harness: Harness }
/** A settings form that failed. It keeps the typed values and the revision that the owner saw, but never the secret. */
export interface AgentSettingsForm { agent: string; revision: string; hold: string; url: string; allowPrivate: boolean; error: { field: AgentSettingsError["field"]; message: string } }
/** Only self-hosted Warden gives this. `secret`: Warden made it now, and only this answer has it. */
export interface AgentSettingsView { settings?: ReadonlyMap<string, AgentSettings>; form?: AgentSettingsForm; secret?: { agent: string; value: string } }

/** The MCP address is another listener, and a hosted root has its own. This stands for it when nobody gave the address. */
const MCP_URL = "<warden-mcp-url>";

/**
 * The reviewed version of mcp-remote. npx runs this package with the token in its environment, so a new release must not get
 * the token on its own. Read the new release before you change the number.
 */
const MCP_REMOTE = "mcp-remote@0.19.1";

/** One way to set up a client: where the text goes, and the text. */
interface SetupPart {
  /** The name of the way. Absent when a client has one way only. */
  name?: string;
  /** One line for the steps of the form. */
  where: string;
  text: string;
  /** What the text is, for a screen reader. It gives the copy button its own name, and lets the keyboard focus and scroll the text. */
  label?: string;
  hint: Raw;
  command?: string;
}

/** Text with code in backticks. */
const codeText = (text: string) => text.split("`").map((part, i) => (i % 2 ? html`<code>${part}</code>` : part));

/**
 * The setup of a client. The first part is the default. A text never has the token: a pasted command stays in the shell
 * history, and a config file gets shared. It also has no command that expands the token in a shell: other processes can read
 * the arguments of a command.
 */
function setupParts(harness: Harness, url: string): readonly SetupPart[] {
  const json = (key: "servers" | "mcpServers", server: object) => JSON.stringify({ [key]: { warden: server } }, null, 2);
  const http = (bearer: string) => ({ type: "http", url, headers: { Authorization: bearer } });
  const replace = html`Replace <code>&lt;token&gt;</code> with the token.`;
  if (harness === "codex") return [
    // Codex CLI and Codex Desktop both read this file. An app of macOS does not get the variables of a shell, so bearer_token_env_var fails there.
    { name: "Codex CLI and Codex Desktop", where: "Add or update the Warden entry in the file ~/.codex/config.toml.", text: codexToml(url), label: "Codex configuration",
      hint: html`${codeText(CODEX_INTRO)}`, command: codexCommand(url) },
  ];
  // Claude Code itself replaces ${WARDEN_TOKEN} when it reads .mcp.json.
  if (harness === "claude") return [{ where: "Add the configuration to the file .mcp.json in your project.", text: json("mcpServers", http("Bearer ${WARDEN_TOKEN}")),
    hint: html`Add this to the file <code>.mcp.json</code> in your project. Set the environment variable <code>WARDEN_TOKEN</code> to the token before you start Claude Code. Do not write the token in the file.` }];
  if (harness === "claude-desktop") return [
    { name: "Custom connector", where: "In Claude, open Connectors, select Add custom connector, and use the MCP URL and this request header.",
      text: "Authorization: Bearer <token>",
      hint: html`In Claude, open Connectors and select Add custom connector. Use the MCP URL below and add this request header. ${replace} Claude connects from the internet, so the address must be public. Use the local server when the address is private, or when your version has no request headers.` },
    // Claude Desktop reads only local servers from its file. mcp-remote is the local server that calls Warden.
    { name: "Local server", where: "Add the configuration to the file claude_desktop_config.json.",
      text: json("mcpServers", { command: "npx", args: ["-y", MCP_REMOTE, url, "--header", "Authorization:${WARDEN_AUTH}"], env: { WARDEN_AUTH: "Bearer <token>" } }),
      hint: html`Add this to the file <code>claude_desktop_config.json</code>. ${replace} The file then holds the token, so do not share it. It runs the npm package <code>${MCP_REMOTE}</code>, which gets the token. Keep the version number. Then start Claude Desktop again.` },
  ];
  // ChatGPT takes the address in its own form, and its sign-in gives the token.
  if (harness === "chatgpt") return [{ where: "Add the address as a custom connector in the settings of ChatGPT. The address must be public and offer an OAuth sign-in.", text: url,
    hint: html`In ChatGPT, open the settings for connectors and add a custom connector with this address. ChatGPT connects from the internet, so the address must be public and must offer an OAuth sign-in. A Warden that takes only tokens does not work with ChatGPT.` }];
  return [{ where: `Add the configuration to the MCP settings of ${harness === "custom" ? "your client" : HARNESS_LABEL[harness]}.`,
    text: json(harness === "vscode" ? "servers" : "mcpServers", http("Bearer <token>")), hint: replace }];
}

const copyBox = (label: string | Raw, text: string, button = "Copy", primary = false, name?: string, summary?: string) => {
  const block = html`<pre${name ? html` tabindex="0" role="group" aria-label="${name}"` : ""}><code>${text}</code></pre>`;
  return html`<div class="field${summary ? " more" : ""}"><strong>${label}</strong><div class="copy-box">${summary ? html`<details class="word"><summary>${summary}</summary>${block}</details>` : block}
<button type="button"${raw(primary ? ' class="gold"' : ' class="ghost"')} data-copy${name ? html` aria-label="${button}: ${name}"` : ""}>${glyph("copy")}${button}</button></div></div>`;
};

const setupPart = (part: SetupPart) => part.command ? html`<div class="tab-part">
${copyBox(part.hint, part.text, "Copy", false, part.label)}
${copyBox(html`${codeText(CODEX_RUN)}`, part.command, "Copy", false, "Codex command", "Setup command")}
<p class="more muted">${CODEX_PROMPT_NOTE}</p></div>` : html`<div class="tab-part">${copyBox(part.name ?? "Configuration", part.text, "Copy setup", false, part.label)}
<p class="hint">${part.hint}</p></div>`;

const addressHint = (url: string) => url === MCP_URL
  ? html`<p class="hint">Replace <code>${MCP_URL}</code> with the MCP address of your Warden. For a Warden on this computer, the default is <code>http://127.0.0.1:7410/mcp</code>. With <code>mcp.socket_path</code> in config.yaml, Warden has no such address: use the address of the proxy in front of the socket.</p>` : "";

/** The token is in its own block, one time. The setup texts, one tab for each client, name it only with a placeholder. */
const createdCard = (created: CreatedAgent, url: string, nameOf: AgentNamer) => html`<section class="card" id="new-token">
<h2>${glyph("key")}Token for ${nameOf(created.id)}</h2>
<p>Copy the token now. Warden shows it only once.</p>
${copyBox("Token", created.token, "Copy token")}
</section>
<section class="card harness" id="new-agent" aria-labelledby="client-title">
<h2 id="client-title">Set up your client</h2>
<fieldset class="tabs"><legend class="sr">Your client</legend>
${offeredWith(created.harness).map((key) => html`<input type="radio" class="sr" name="client" id="tab-${key}"${key === created.harness ? raw(" checked") : ""}><label for="tab-${key}">${HARNESS_LABEL[key]}</label>`)}
</fieldset>
${offeredWith(created.harness).map((key) => html`<div class="tab-panel" data-tab="${key}">
${setupParts(key, url).map(setupPart)}</div>`)}
${copyBox("MCP URL", url, "Copy MCP URL")}
${addressHint(url)}
</section>`;

const secretCard = (secret: { agent: string; value: string }, nameOf: AgentNamer) => html`<section class="card" id="new-webhook-secret">
<div class="info-title"><h2>${glyph("key")}Webhook secret for ${nameOf(secret.agent)}</h2>${pill("ask", "Shown only once")}
${info("new-webhook-secret-info", "the webhook secret", html`<p>Copy the secret now and store it in the receiver. Warden does not show it again. If you lose it, set another secret in the settings of the agent.</p>`)}</div>
${copyBox("Webhook secret", secret.value, "Copy secret")}
</section>`;

const suggestions: Readonly<Record<Harness, string>> = Object.freeze({ claude: "claude-code", "claude-desktop": "claude-desktop", codex: "codex", chatgpt: "chatgpt", cursor: "cursor", grok: "grok-bot", muse: "muse-code", vscode: "vscode", custom: "custom-mcp" });

/** The questions before a token stops. The confirmation page asks the same ones. */
export const rotateQuestion = (name: string) => `Make a new token for ${name}? The old token stops at once.`;
export const revokeQuestion = (name: string) => `Revoke ${name}? Its token stops at once.`;

export const removeWebhookQuestion = (name: string) => `Remove the webhook of ${name}? Warden stops its messages at once.`;

type Usage = { last: string; requests: number };

/** Count an agent call once, even if a later log entry records its delivery. */
export function agentUsage(rows: AuditRow[], now: number) {
  const today = todayAt(now);
  const seen = new Set<string>();
  const usage = new Map<string, Usage>();
  for (const { entry } of rows) {
    if (entry.agent === "owner" || entry.rule || entry.tool_change || entry.trust || entry.withdrawal ||
      ["owner_decision", "request_expired", "check_request", "approve_request", "write_reconcile", "beeper_draft_ended", "webhook_delivery"].includes(entry.tool) ||
      entry.write?.phase === "intent" || entry.write?.phase === "receipt") continue;
    const time = eventTime(entry);
    const item = usage.get(entry.agent) ?? { last: time, requests: 0 };
    if (Date.parse(item.last) < Date.parse(time)) item.last = time;
    const request = requestKey(entry);
    if (today(time) && (!request || !seen.has(request))) item.requests++;
    if (request) seen.add(request);
    usage.set(entry.agent, item);
  }
  return usage;
}

/** One dialog for each agent, after the table. The row menu opens it. */
function settingsDialog(a: AgentRow, settings: AgentSettings, csrf: string, nameOf: AgentNamer, failed?: AgentSettingsForm): Raw {
  const id = `settings-${a.id}`;
  const name = nameOf(a.id);
  const hook = settings.webhook;
  const wrong = failed?.error.field;
  const hold = failed ? failed.hold : String(settings.holdInUse);
  const url = failed ? failed.url : hook?.url ?? "";
  const field = (key: AgentSettingsError["field"]) => html`id="${id}-${key}" name="${key}"${key === wrong ? html` aria-invalid="true" aria-describedby="${id}-error" autofocus` : ""}`;
  const title = (key: string, label: string, help: Raw) => html`<div class="info-title"><label for="${id}-${key}">${label}</label>${info(`${id}-${key}-info`, label, help)}</div>`;
  return html`<dialog id="${id}" class="agent-settings" aria-labelledby="${id}-title"${failed ? raw(" data-retry") : ""}>
<div class="between"><h2 id="${id}-title">${agentIcon(a.id, nameOf.client?.(a.id))}Settings for ${name}</h2>
<button class="plain" type="button" data-dismiss aria-label="Close">${glyph("close")}</button></div>
${failed ? html`<p class="flash error" id="${id}-error" role="alert">${failed.error.message}</p>` : ""}
<form method="post" action="/agents/settings">${csrfField(csrf)}<input type="hidden" name="agent" value="${a.id}"><input type="hidden" name="revision" value="${failed?.revision ?? settings.revision}">
<div class="setting">${title("approval_hold", "Wait for approval (seconds)", html`<p>Warden keeps the call open for this time, so your answer can go back in the same call. Use 0 to ${settings.maxHold}. With 0, the call returns at once. Keep this below the tool timeout of the client.</p>`)}
<input type="number" ${field("approval_hold")} value="${hold}" min="0" max="${settings.maxHold}" step="1" inputmode="numeric"></div>
<div class="setting">${title("webhook_url", "Webhook URL", html`<p>Warden sends a signed message to this address when a request has an answer. The message has no private data. Use an https address.</p>`)}
<input type="url" ${field("webhook_url")} value="${url}" placeholder="${hook && !hook.readable ? "Enter the URL again" : "https://"}" maxlength="2048" autocomplete="off" spellcheck="false"></div>
<div class="setting">${title("webhook_secret", "Webhook secret", html`<p>The receiver uses the secret to check that a message is from Warden. Leave this empty to keep the secret. For a new webhook, Warden makes a secret and shows it once.</p>`)}
<input type="password" ${field("webhook_secret")} placeholder="${hook?.readable ? "Set" : "Not set"}" maxlength="256" autocomplete="new-password" spellcheck="false"></div>
<div class="setting check"><input type="checkbox" id="${id}-webhook_allow_private" name="webhook_allow_private" value="1"${(failed ? failed.allowPrivate : hook?.allowPrivate) ? raw(" checked") : ""}>
${title("webhook_allow_private", "Allow private network addresses", html`<p>Turn this on only when the receiver is on this computer or in your own network.</p>`)}</div>
<div class="actions"><button type="button" class="ghost" data-dismiss>Cancel</button><button class="gold">Save</button></div>
</form></dialog>`;
}

function agentRow(a: AgentRow, rules: number, csrf: string, now: number, url: string, nameOf: AgentNamer, usage?: Usage | null, settings?: AgentSettings): Raw {
  const name = nameOf(a.id);
  const action = (path: string, body: Raw, confirm: string) => html`<form method="post" action="/agents/${path}" class="inline"${path !== "rotate" ? html` data-confirm-style="danger"` : ""} data-confirm="${confirm}">${csrfField(csrf)}<input type="hidden" name="agent" value="${a.id}">${body}</form>`;
  return html`<tr>
<td><div class="agent-id"><span class="who">${agentIcon(a.id, nameOf.client?.(a.id))}${name}</span><small>Created ${when(a.created_at, now)}</small></div></td>
<td>${pill("allow", "Active")}</td><td>${usage ? clockTime(usage.last, now) : usage === null ? "Unavailable" : "No recent activity"}</td>
<td><a href="/audit?agent=${encodeURIComponent(a.id)}">${usage === null ? "Unavailable" : plural(usage?.requests ?? 0, "request", "requests")}</a></td>
<td>${a.chat_approval ? "Chat enabled" : a.approval_mode === "client" ? "Client" : "Owner"}</td>
<td><a class="agent-rules" href="/rules">${plural(rules, "rule", "rules")}</a></td>
<td>${overflow(name, html`<button type="button" data-copy="${url}" aria-label="Copy the MCP URL for ${name}">${glyph("copy")}Copy MCP URL</button>
<details><summary class="button" aria-label="Manage ${name}">Details</summary>
<div class="agent-manage"><span class="mono">${a.id}</span><div class="copy-box"><code>${url}</code></div>${addressHint(url)}</div></details>
${settings ? html`<button type="button" data-open="settings-${a.id}" aria-label="Settings for ${name}">Settings</button>` : ""}
${action("rotate", html`${!clientOf(a) ? html`<select name="harness" aria-label="Client of ${name}">${HARNESSES.map((key) => html`<option value="${key}"${selected(key === "custom")}>${HARNESS_LABEL[key]}</option>`)}</select>` : ""}<button>Rotate token</button>`, rotateQuestion(name))}
${settings?.webhook ? action("webhook/remove", html`<input type="hidden" name="revision" value="${settings.revision}"><button class="danger" aria-label="Remove the webhook of ${name}">Remove webhook</button>`, removeWebhookQuestion(name)) : ""}
${action("remove", html`<button class="danger" aria-label="Revoke ${name}">Remove agent</button>`, revokeQuestion(name))}`)}</td></tr>`;
}

/** `agents` is null when the list cannot be read after an agent was added or a secret was made. The page must still show the token or the secret. */
export function agentsPage(agents: AgentRow[] | null, rules: RuleRow[], csrf: string, now: number, created?: CreatedAgent, input?: AgentForm, mcpUrl?: string, known: readonly AgentIdentity[] = [], hosted = false, history: AuditRow[] | null = [], approval: AgentSettingsView = {}): Raw {
  const usage = history && agentUsage(history, now);
  const url = mcpUrl ?? MCP_URL;
  // The rules of a removed agent stay, so its name counts here too, as on the Rules page.
  const nameOf = agentNames([...known, ...agents ?? [], ...rules.map((r) => r.agent), ...created ? [{ id: created.id, ...(created.label ? { label: created.label } : {}) }] : []]);
  const form = input ?? { id: "", name: "", harness: "codex" };
  // A form that failed keeps its client, also one that is not offered.
  const offered = offeredWith(form.harness);
  // Hosts can retain names after revocation. A failed list gives no evidence of inactivity.
  const active = new Set(agents?.map((a) => a.id));
  // In hosted mode, edge supplies the inactive list and the tenant can see only one page of active agents.
  const inactive = !hosted && agents ? known.filter((a) => !active.has(a.id)) : [];
  const own = (id: string) => rules.filter((rule) => rule.agent === id).length;
  return html`<div class="heading between"><h1>Agents</h1>${addButton("agent")}</div>
${created ? createdCard(created, url, nameOf) : ""}${approval.secret ? secretCard(approval.secret, nameOf) : ""}
<section class="panel" aria-labelledby="agents-title"><h2 class="sr" id="agents-title">Connected agents</h2>
${agents === null || !agents.length ? "" : table("Agents", "people", ["Agent", "Status", "Last active", history?.length && history[0]!.seq > 1
    ? html`<div class="info-title">Today${info("usage-info", "Agent activity", html`Last active and Today use the latest ${history.length} audit entries.`)}</div>`
    : "Today", "Approvals", html`<div class="info-title">Rules
${info("agent-rules-info", "agent rules", html`<p>When you revoke an agent, its rules stay on the <a href="/rules">Rules</a> page. A new agent with the same ID gets them.</p>`)}</div>`, html`<span class="sr">Actions</span>`], agents.map(a => agentRow(a, own(a.id), csrf, now, url, nameOf, usage && usage.get(a.id), approval.settings?.get(a.id))))}
${agents === null ? html`<p class="muted empty">The list cannot be read now. Copy the ${approval.secret ? "secret" : "token"} first. Then open the <a href="/agents">Agents</a> page again.</p>`
    : agents.length ? ""
    : html`<p class="muted empty">No agents yet. Add your first one.</p>`}</section>
${inactive.length ? html`<details class="panel inactive"><summary>Expired and revoked <span class="count">${inactive.length}</span></summary>
<ul>${inactive.map((a) => html`<li class="agent-row"><span class="who">${agentIcon(a.id, nameOf.client?.(a.id))}${nameOf(a.id)}</span>${pill("", "Inactive")}</li>`)}</ul></details>` : ""}
${(agents ?? []).map((a) => { const own = approval.settings?.get(a.id); return own ? settingsDialog(a, own, csrf, nameOf, approval.form?.agent === a.id ? approval.form : undefined) : ""; })}
<dialog id="add-agent" aria-labelledby="modal-title"${input ? raw(" data-retry") : ""}>
${dialogHeading("agent")}
<form method="post" action="/agents">${csrfField(csrf)}
<fieldset id="setup"><legend>Choose a client</legend>
${offered.map((key) => html`<label>
<input type="radio" name="harness" value="${key}" data-suggestion="${suggestions[key]}" data-name="${key === "custom" ? "" : HARNESS_LABEL[key]}"${key === form.harness ? raw(" checked") : ""}>
<span class="who">${agentIcon(key)}${HARNESS_LABEL[key]}</span></label>`)}
</fieldset>
<div class="form-grid"><label>Name <input name="name" value="${form.name}" placeholder="Codex on my Mac" maxlength="64" autocomplete="off"></label>
<label>Agent ID <input name="id" value="${form.id}" placeholder="claude-code" maxlength="64" autocomplete="off" required></label></div>
<div id="preview" aria-live="polite">${offered.map((key) => [key, setupParts(key, url)[0]!] as const).map(([key, part]) => html`<div data-preview="${key}"${key !== form.harness ? raw(" hidden") : ""}>
<ol class="setup-steps"><li>Select Add agent.</li><li>Copy the token. Warden shows it only once.</li><li>${part.where}</li><li>Start ${key === "custom" ? "your client" : HARNESS_LABEL[key]} again.</li></ol>
${copyBox(part.name ?? "Configuration", part.text)}</div>`)}
${copyBox("MCP URL", url)}</div>
<div class="actions"><button type="button" class="ghost" data-dismiss>Cancel</button><button class="gold">Add agent</button></div>
</form></dialog>`;
}
