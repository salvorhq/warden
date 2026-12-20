import { ALL_DRIVE, FOLDER_URI } from "../../drive/uri.js";
import type { RuleRow } from "../../rules.js";
import { html, raw, type Raw } from "../html-core.js";
import { kindOf, TARGET_FORM, takesOperation } from "../targets.js";
import { agentName, DECISION_PHRASE, ruleSentence, targetPhrase, verbPhrase, verbSourceOf, verbTable, when, type ChatNames, type VerbSource } from "../words.js";
import { csrfField, selected, status } from "./shared.js";
import { CONNECTOR_NAME, type ConnectorId } from "./connections-core.js";

/* ---------- Rules ---------- */

const OPERATIONS = [["*", "Any kind of request"], ["search", "Searching"], ["read", "Opening and reading"], ["digest", "Getting a digest"], ["transcript", "Reading transcripts"], ["private_notes", "Reading private notes"],
  ["create", "Adding (Notion pages, calendar events or Drive files)"], ["update", "Changing (Notion or Drive files)"], ["move", "Moving (Notion or Drive files)"], ["comment", "Commenting (Notion)"], ["delete", "Deleting (Notion)"]] as const;

interface RuleFormValues { agent: string; decision: string; operation: string; note: string }
type Decision = "allow" | "deny" | "ask";
const asDecision = (value: string): Decision => (value === "deny" || value === "ask" ? value : "allow");

const decisionSelect = (value: string) => html`<label class="word"><span class="sr">What Warden does</span><select name="decision">${(["allow", "deny", "ask"] as const).map((d) => html`<option value="${d}"${selected(value === d)}>${DECISION_PHRASE[d]}</option>`)}</select></label>`;
const agentSelect = (value: string, agents: string[]) => html`<label class="word"><span class="sr">Which agent</span><select name="agent">
<option value="*"${selected(value === "*" || value === "")}>any agent</option>${[...new Set([...agents, ...(value && value !== "*" ? [value] : [])])].map((a) => html`<option value="${a}"${selected(value === a)}>${agentName(a)}</option>`)}</select></label>`;
/** the verb between the agent and the target. app.js changes it when the decision, the operation or the target type changes. */
const verbGlue = (decision: string, operation: string, vault: boolean, source: VerbSource | null = null) =>
  html`<span class="glue" id="verb" data-verbs="${JSON.stringify(verbTable())}"${vault ? raw(" data-vault") : ""}${source ? raw(` data-source="${source}"`) : ""}>${verbPhrase(asDecision(decision), vault ? "*" : operation, vault, source)}</span>`;

function extraFields(rule: RuleFormValues, withOperation: boolean): Raw {
  return html`<label><span>Note <span class="optional">(optional)</span></span><input name="note" value="${rule.note}" maxlength="200" placeholder="A reminder for yourself, such as Bank"></label>
${withOperation ? html`<details class="more options"${rule.operation !== "*" ? raw(" open") : ""}><summary>More options</summary>
<label id="op-field">Only apply when the agent is <select name="operation">${OPERATIONS.map(([o, label]) => html`<option value="${o}"${selected(rule.operation === o)}>${label}</option>`)}</select></label></details>`
    : html`<input type="hidden" name="operation" value="*">`}`;
}

/**
 * the Google Drive access section. Without a rule an agent has no access to Drive.
 * "Allow a folder" makes an allow rule for the folder (any kind of request). It covers the folder and every subfolder.
 * "Full Drive access" makes an allow rule for all of Drive. It is off until the owner turns it on.
 */
function driveAccess(rules: RuleRow[], agents: string[], csrf: string, names: ChatNames, deleteForm: (r: RuleRow) => Raw, state: DriveForm): Raw {
  const owner = rules.filter((r) => r.source === "owner");
  const folders = owner.filter((r) => FOLDER_URI.test(r.resource) && r.operation === "*" && r.decision === "allow");
  const full = owner.filter((r) => r.resource === ALL_DRIVE && r.operation === "*" && r.decision === "allow");
  const known = [...names].filter(([resource, v]) => FOLDER_URI.test(resource) && v.kind === "folder").map(([, v]) => v.name);
  const who = (r: RuleRow) => (r.agent === "*" ? "Any agent" : agentName(r.agent));
  return html`<h2 class="section">Google Drive access</h2>
<p class="lead">Agents have no access to your Google Drive until you allow a folder here. An allowed folder includes every folder inside it.
A folder that you do not allow stays closed, and so do its subfolders, unless you allow a subfolder too. Changes to files still ask you.</p>
<form method="post" action="/drive/access/folder" class="card builder">${csrfField(csrf)}
<h3>Allow a folder</h3>
<div class="sentence">
${agentSelect(state.agent, agents)}
<label class="word grow"><span class="sr">Folder name or link</span><input name="folder" value="${state.folder}" placeholder="Folder name or link, such as Finance" list="drive-folders" autocomplete="off"></label>
<datalist id="drive-folders">${known.map((n) => html`<option value="${n}">`)}</datalist>
</div>
<div class="form-actions"><button>Allow this folder</button></div>
</form>
${folders.length ? html`<ul class="rules">${folders.map((r) => html`<li class="rule">
<span class="dot allow" aria-hidden="true"></span>
<div class="rule-text"><p class="sentence-line">${who(r)} can use ${targetPhrase(r.resource, names)}, and the folders inside it.</p></div>
<div class="actions">${deleteForm(r)}</div></li>`)}</ul>`
    : html`<p class="muted empty">No folder is allowed. No agent can use your Google Drive.</p>`}
<section class="card" id="drive-full">
<h3>Full Drive access <span class="tag ${full.length ? "deny" : "ok"}">${full.length ? "On" : "Off"}</span></h3>
<p class="hint">This is an option. It is off by default. When it is on, the agent can reach every file and folder in your Google Drive, including shared drives and files that others shared with you.
Folders that you block with a “never” rule stay blocked. Changes to files still ask you.</p>
${full.length ? html`<ul class="rules">${full.map((r) => html`<li class="rule">
<span class="dot allow" aria-hidden="true"></span>
<div class="rule-text"><p class="sentence-line">Full Drive access is on for ${who(r).toLowerCase()}.</p></div>
<div class="actions"><form method="post" action="/rules/${r.id}/delete" class="inline" data-confirm="Turn off full Drive access for ${who(r)}?">${csrfField(csrf)}<button>Turn off</button></form></div></li>`)}</ul>` : ""}
<form method="post" action="/drive/access/full" class="inline-form" data-confirm="Give this agent access to all of your Google Drive?">${csrfField(csrf)}
${agentSelect(state.agent, agents)}
<button class="danger">Turn on full Drive access</button>
</form>
</section>
<p class="hint">A rule for one file never opens it. It only changes what Warden does with a file inside an allowed folder.</p>`;
}

export interface DriveForm { agent: string; folder: string }

/** the connector of a rule target, for the Rules page filter. Labels and vault items belong to no connector. */
const CONNECTOR_OF_KIND: Array<[string, ConnectorId]> = [["email-", "gmail"], ["gcal-", "google-calendar"], ["gdrive-", "google-drive"], ["notion-", "notion"], ["granola-", "granola"], ["whatsapp-", "whatsapp"]];
export const connectorOf = (resource: string): ConnectorId | null => {
  const kind = kindOf(resource);
  return CONNECTOR_OF_KIND.find(([prefix]) => kind.startsWith(prefix))?.[1] ?? null;
};
/** The first target type in the rule form when the page shows one connector. */
const FIRST_KIND: Record<ConnectorId, string> = { gmail: "email-address", "google-calendar": "gcal-calendar", "google-drive": "gdrive-folder", notion: "notion-page", granola: "granola-folder", whatsapp: "whatsapp-chat" };

export function rulesPage(rules: RuleRow[], agents: string[], csrf: string, now: number,
  form?: { kind: string; target: string; agent: string; decision: string; operation: string; note: string }, names?: ChatNames, drive: DriveForm = { agent: "*", folder: "" },
  connector?: ConnectorId): Raw {
  // /rules?connector=<id> shows only the rules of one connector. The Connections page links here.
  const shown = connector ? rules.filter((r) => connectorOf(r.resource) === connector) : rules;
  const owner = shown.filter((r) => r.source === "owner");
  const grants = shown.filter((r) => r.source === "grant");
  const f = form ?? { kind: connector ? FIRST_KIND[connector] : "email-address", target: "", agent: "*", decision: "allow", operation: "*", note: "" };
  const deleteForm = (r: RuleRow) => html`<form method="post" action="/rules/${r.id}/delete" class="inline" data-confirm="${`Delete this rule? ${ruleSentence(r, names)}.`}">${csrfField(csrf)}<button class="danger">Delete</button></form>`;
  return html`<h1>Rules</h1>
<p class="lead">Rules decide what your agents get without asking you. Agents can only ask for a one-time OK. They cannot make rules.</p>
${connector ? html`<p class="filter-note" role="status">${status("ask", "")}Only the rules for <strong>${CONNECTOR_NAME[connector]}</strong>. <a href="/rules">Show all rules</a></p>` : ""}
${!connector || connector === "google-drive" ? driveAccess(rules, agents, csrf, names ?? new Map(), deleteForm, drive) : ""}
<h2 class="section">Add a rule</h2>
<form method="post" action="/rules" class="card builder">${csrfField(csrf)}
<div class="sentence">
${decisionSelect(f.decision)}
${agentSelect(f.agent, agents)}
${verbGlue(f.decision, f.operation, f.kind === "vault", f.kind.startsWith("gcal-") ? "gcal" : f.kind.startsWith("gdrive-") ? "gdrive" : null)}
<label class="word"><span class="sr">What it covers</span><select name="kind" id="kind">${Object.entries(TARGET_FORM).map(([k, v]) => html`<option value="${k}" data-ask="${v.ask}" data-placeholder="${v.placeholder}"${selected(f.kind === k)}>${v.phrase}</option>`)}</select></label>
<label class="word grow" id="target-field"><span class="sr">Which one</span><input name="target" value="${f.target}" placeholder="${TARGET_FORM[f.kind as keyof typeof TARGET_FORM]?.placeholder ?? ""}" autocomplete="off"></label>
</div>
${extraFields(f, true)}
<div class="form-actions"><button>Add rule</button></div>
</form>
<h2 class="section">Your rules</h2>
${owner.length ? html`<ul class="rules">${owner.map((r) => html`<li class="rule">
<span class="dot ${r.decision}" aria-hidden="true"></span>
<div class="rule-text"><p class="sentence-line">${ruleSentence(r, names)}.</p>
<p class="muted small">${r.note ? html`${r.note} · ` : ""}Added ${when(r.created_at, now)}</p></div>
<div class="actions"><a class="button quiet" href="/rules/${r.id}/edit">Edit</a>${deleteForm(r)}</div></li>`)}</ul>`
    : html`<p class="muted empty">${connector ? `No rules for ${CONNECTOR_NAME[connector]} yet.` : "No rules yet."} Warden asks you every time.</p>`}
${grants.length ? html`<h2 class="section">Older permissions</h2>
<p class="hint">Earlier versions of Warden saved these when you chose “Always allow”. Warden no longer does this. You can remove them.</p>
<ul class="rules">${grants.map((r) => html`<li class="rule">
<span class="dot ${r.decision}" aria-hidden="true"></span>
<div class="rule-text"><p class="sentence-line">${ruleSentence(r, names)}.</p><p class="muted small">Added ${when(r.created_at, now)}</p></div>
<div class="actions">${deleteForm(r)}</div></li>`)}</ul>` : ""}`;
}

export function editRulePage(rule: RuleRow, agents: string[], csrf: string, input?: RuleFormValues, names?: ChatNames): Raw {
  const v = input ?? { agent: rule.agent, decision: rule.decision, operation: rule.operation, note: rule.note ?? "" };
  const withOperation = takesOperation(rule.resource);
  return html`<p class="back"><a href="/rules">← Back to rules</a></p>
<h1>Change a rule</h1>
<p class="lead">Now: ${ruleSentence(rule, names)}.</p>
<form method="post" action="/rules/${rule.id}" class="card builder">${csrfField(csrf)}
<div class="sentence">
${decisionSelect(v.decision)}
${agentSelect(v.agent, agents)}
${verbGlue(v.decision, v.operation, !withOperation, verbSourceOf(rule.resource))}
<span class="phrase">${targetPhrase(rule.resource, names)}</span>
</div>
${extraFields(v, withOperation)}
<p class="hint">To cover something else, add a new rule and delete this one.</p>
<div class="form-actions"><button>Save</button> <a class="button quiet" href="/rules">Cancel</a></div>
</form>`;
}
