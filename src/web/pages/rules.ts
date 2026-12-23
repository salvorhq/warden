import { EVENT_URI } from "../../calendar/uri.js";
import { DrivePolicy, type DriveTarget } from "../../drive/policy.js";
import { ALL_DRIVE, FILE_URI, fileUri, FOLDER_URI, folderUri, isDriveResource } from "../../drive/uri.js";
import type { DriveOperationName } from "../../messages/types.js";
import { WRITE_OPS, type NotionOp } from "../../notion/types.js";
import type { RuleRow } from "../../rules.js";
import { glyph, html, raw, type Raw } from "../html-core.js";
import { CONNECTOR_IDS, CONNECTOR_NAME, SERVICE_NAME, type ConnectorId, type ServiceId } from "../services.js";
import { kindOf, TARGET_FORM, takesOperation, type TargetKind } from "../targets.js";
import { agentName, DECISION_PHRASE, ruleSentence, targetPhrase, verbPhrase, verbSourceOf, verbTable, when, type ChatNames, type VerbSource } from "../words.js";
import { addButton, agentIcon, csrfField, dialogHeading, flow, pill, selected, serviceChip, status, trash, who } from "./shared.js";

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

/** `after`: what the removal changes (driveAfterRemoval), for the question. */
function deleteForm(r: RuleRow, csrf: string, names?: ChatNames, after = ""): Raw {
  const sentence = ruleSentence(r, names);
  return html`<form method="post" action="/rules/${r.id}/delete" class="inline" data-confirm="Delete this rule? ${sentence}.${after ? ` ${after}` : ""}">${csrfField(csrf)}${trash(`Delete rule: ${sentence}`)}</form>`;
}

const DRIVE_OPS: readonly DriveOperationName[] = ["search", "read", "create", "update", "move"];

const DRIVE_READS: readonly DriveOperationName[] = ["search", "read"];
const DRIVE_WORD: Partial<Record<DriveOperationName, string>> = { search: "searching", read: "reading", create: "adding files", update: "changing files", move: "moving files" };
const driveWords = (ops: readonly DriveOperationName[]): string => {
  const words = ops.map((op) => DRIVE_WORD[op] ?? op);
  return words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : words.join("");
};

/** The decision for each kind of request. null: no rule opens it and no rule blocks it, so it is closed. */
type DriveByOperation = Map<DriveOperationName, Decision | null>;
/** "mixed": the kinds of request do not get the same decision, so no single word is true for all of them. */
type DriveSummary = Decision | "mixed" | null;

/** One file, or the folders above a place, the nearest first. No level: all of Drive. */
type DrivePlace = Pick<DriveTarget, "file" | "levels">;

/**
 * What an agent gets in one place of Drive, by the rules that apply now, for each kind of request.
 * DrivePolicy decides, as for a real call, so the page cannot say something else than Warden does.
 */
function driveAt(rules: RuleRow[], agent: string, place: DrivePlace): DriveByOperation {
  const resources = new Set([ALL_DRIVE, ...place.levels.flat().map(folderUri), ...(place.file ? [fileUri(place.file)] : [])]);
  const owner = rules.filter((r) => r.source === "owner" && (r.agent === agent || r.agent === "*") && resources.has(r.resource));
  const allFor = (who: string, resource: string) => owner.filter((r) => r.agent === who && r.resource === resource);
  const policy = new DrivePolicy({ list: () => owner, allFor, find: (who, resource, _source, operation = "*") => allFor(who, resource).find((r) => r.operation === operation) }, 0);
  return new Map(DRIVE_OPS.map((operation) => {
    const d = policy.decide({ agent, operation, target: place, purposeFit: 1 });
    return [operation, d.kind === "deny" && d.ruleSource === "default" ? null : d.kind];
  }));
}
/** The same for all of Drive, or for one folder. */
const driveByOperation = (rules: RuleRow[], agent: string, folder?: string): DriveByOperation =>
  driveAt(rules, agent, { levels: folder ? [[folder.slice("gdrive:folder:".length)]] : [] });

/**
 * One word for all kinds of request. "allow": searching and reading pass without a question, and no change is closed (a
 * change can still ask). "ask": what is open passes only with an approval, and no rule blocks a part. "deny": a rule blocks
 * it and nothing is open. "mixed": anything else that is open, such as an allowed search with a blocked read.
 */
function driveSummary(by: DriveByOperation): DriveSummary {
  const found = [...by.values()];
  if (!found.some((d) => d === "allow" || d === "ask")) return found.includes("deny") ? "deny" : null;
  if (DRIVE_READS.every((op) => by.get(op) === "allow") && found.every((d) => d === "allow" || d === "ask")) return "allow";
  return found.includes("allow") || found.includes("deny") ? "mixed" : "ask";
}
export const driveDecision = (rules: RuleRow[], agent: string, folder?: string): DriveSummary => driveSummary(driveByOperation(rules, agent, folder));

/** The widest access to all of Drive that any agent has. */
export function fullDriveAccess(rules: RuleRow[], agents: string[]): DriveSummary {
  const found = [...new Set(["*", ...agents, ...rules.map((r) => r.agent)])].map((agent) => driveDecision(rules, agent));
  return (["allow", "mixed", "ask", "deny"] as const).find((kind) => found.includes(kind)) ?? null;
}

/**
 * What the other rules change for the kinds of request that this rule names. `now`: the color of the row.
 * A change to a file asks under a plain allow too (DrivePolicy), so only a question about searching or reading counts.
 */
function driveEffect(rules: RuleRow[], r: RuleRow, folder?: string): { now: Decision; note: string } {
  const by = driveByOperation(rules, r.agent, folder);
  const ops = DRIVE_OPS.filter((op) => r.operation === "*" || r.operation === op);
  if (r.decision === "deny" || !ops.length) return { now: r.decision, note: "" };
  const closed = ops.filter((op) => by.get(op) === "deny" || by.get(op) === null);
  if (closed.length === ops.length) return { now: "deny", note: " Another rule blocks this now." };
  const asks = r.decision === "allow" ? ops.filter((op) => DRIVE_READS.includes(op) && by.get(op) === "ask") : [];
  const opens = r.decision === "ask" ? ops.filter((op) => by.get(op) === "allow") : [];
  return {
    now: closed.length || asks.length ? "ask" : r.decision,
    note: `${closed.length ? ` Another rule blocks ${driveWords(closed)} now.` : ""}${asks.length ? ` Another rule makes Warden ask you about ${driveWords(asks)}.` : ""}${opens.length ? ` Another rule allows ${driveWords(opens)} without a question.` : ""}`,
  };
}

const DRIVE_RANK = { closed: 0, ask: 1, allow: 2 } as const;
const driveRank = (d: Decision | null | undefined): number => DRIVE_RANK[d === "allow" || d === "ask" ? d : "closed"];

/** The words for the access that a rule can cover: all of Drive, one folder or one file. */
const DRIVE_ACCESS = { all: ["full Drive access", "a part of Drive access"], folder: ["access to this folder", "a part of the access to this folder"], file: ["access to this file", "a part of the access to this file"] } as const;

/**
 * The access to Drive after the owner removes a rule, for each control that deletes a Drive rule. An agent's own rule hides
 * the rule for any agent, one kind of request hides "any kind", and a deny hides every other rule. So a removal can give
 * more access. `off`: nothing stays open for the agent of the rule. `text`: what stays, or what grows, or "".
 * The page does not know which folder is inside which, so it also tries the other folders with a rule as a neighbor.
 */
function driveAfterRemoval(rules: RuleRow[], r: RuleRow, agents: string[]): { off: boolean; text: string } {
  // DrivePolicy reads the owner rules only.
  if (r.source !== "owner" || !isDriveResource(r.resource)) return { off: false, text: "" };
  const drive = rules.filter((x) => x.source === "owner" && isDriveResource(x.resource));
  const rest = drive.filter((x) => x.id !== r.id);
  const folder = FOLDER_URI.exec(r.resource)?.[1];
  const file = FILE_URI.exec(r.resource)?.[1];
  const place: DrivePlace = { levels: folder ? [[folder]] : [], ...(file ? { file } : {}) };
  // The rule for any agent also counts for each agent with rules of its own.
  const affected = r.agent === "*" ? [...new Set(["*", ...agents, ...rest.map((x) => x.agent)])] : [r.agent];
  const nameOf = (agent: string) => (agent === "*" ? "Any agent" : agentName(agent));
  const gains = (agent: string, at: DrivePlace): boolean => {
    const before = driveAt(drive, agent, at);
    const after = driveAt(rest, agent, at);
    return DRIVE_OPS.some((op) => driveRank(after.get(op)) > driveRank(before.get(op)));
  };
  const accessOf = (agent: string): { closed: boolean; what: string; comma: string; detail: string } => {
    const after = driveAt(rest, agent, place);
    const whole = driveSummary(after);
    // Without every kind of request, an "ask" is not full access.
    const summary = whole === "ask" && [...after.values()].some((d) => d !== "ask") ? "mixed" : whole;
    const list = (d: Decision) => DRIVE_OPS.filter((op) => after.get(op) === d);
    // An exact folder rule can let a change pass without a question. Then the text names the kinds of request.
    const named = summary === "mixed" || (summary === "allow" && list("allow").some((op) => !DRIVE_READS.includes(op)));
    const [full, part] = DRIVE_ACCESS[file ? "file" : folder ? "folder" : "all"];
    return {
      closed: summary === null || summary === "deny",
      what: summary === "allow" ? `${full} without a question` : summary === "ask" ? `${full}, only with your approval each time` : part,
      comma: summary === "ask" ? "," : "",
      detail: !named ? "" : `${list("allow").length ? ` Without a question: ${driveWords(list("allow"))}.` : ""}${list("ask").length ? ` Only with your approval: ${driveWords(list("ask"))}.` : ""}`,
    };
  };
  const own = accessOf(r.agent);
  const text: string[] = [];
  const more = new Map(affected.filter((agent) => gains(agent, place)).map((agent) => [agent, accessOf(agent)]));
  for (const [agent, a] of more) {
    // An agent that gets the same as any agent needs no sentence of its own.
    const any = agent === "*" ? undefined : more.get("*");
    if (any?.what === a.what && any.detail === a.detail) continue;
    text.push(`This gives ${nameOf(agent)} more access: ${a.what}, from another rule.${a.detail}`);
  }
  if (!more.size && r.decision !== "deny") {
    if (!own.closed) text.push(`${nameOf(r.agent)} keeps ${own.what}${own.comma} from another rule.${own.detail}`);
    // The rule for any agent is gone. An agent with a rule of its own does not lose its access.
    else for (const agent of affected) if (agent !== "*" && !accessOf(agent).closed) text.push(`${nameOf(agent)} keeps its access from its own rule.`);
  }
  const neighbors = [...new Set(rest.map((x) => FOLDER_URI.exec(x.resource)?.[1]))].filter((id) => id !== undefined && id !== folder) as string[];
  const near = affected.filter((agent) => neighbors.some((id) => (file ? [{ file, levels: [[id]] }] : folder ? [{ levels: [[folder], [id]] }, { levels: [[id], [folder]] }] : [{ levels: [[id]] }])
    .some((at) => gains(agent, at))));
  // A sentence for any agent already covers each agent.
  const names = (near.includes("*") ? ["any agent"] : near.map(nameOf)).join(", ");
  if (near.length) text.push(file ? `If the file is inside a folder that another rule opens, this can give ${names} more access.`
    : folder ? `If this folder is above or below another folder with a rule, this can give ${names} more access.`
      : `This gives ${names} more access to a Google Drive folder that has a rule of its own.`);
  return { off: own.closed, text: text.join(" ") };
}
/** The effect of a removal, in the row. It shows without a script too. */
const removalNote = (after: string): Raw | "" => (after ? html`<span class="muted">If you remove this rule: ${after}</span>` : "");

const FULL_DRIVE: Record<Decision | "mixed" | "off", { tag: string; tone: string; noFolder: string }> = {
  allow: { tag: "On", tone: "deny", noFolder: "No folder has its own rule. Full Drive access is on, so an agent can use your Google Drive without a question." },
  mixed: { tag: "Partly on", tone: "ask", noFolder: "No folder has its own rule. Your rules open only some kinds of request, or treat them differently. See the rules for all of Google Drive below." },
  ask: { tag: "Ask me", tone: "ask", noFolder: "No folder has its own rule. An agent can use your Google Drive only when you approve the request." },
  deny: { tag: "Blocked", tone: "ok", noFolder: "No folder is allowed. Your rules block Google Drive." },
  off: { tag: "Off", tone: "ok", noFolder: "No folder is allowed. No agent can use your Google Drive." },
};

/**
 * the Google Drive access section. Without a rule an agent has no access to Drive.
 * "Allow a folder" makes an allow rule for the folder (any kind of request). It covers the folder and every subfolder.
 * "Full Drive access" makes an allow rule for all of Drive. It is off until the owner turns it on.
 */
export function driveAccess(rules: RuleRow[], agents: string[], csrf: string, names: ChatNames = new Map(), state: DriveForm = { agent: "*", folder: "" }): Raw {
  const owner = rules.filter((r) => r.source === "owner");
  const folders = owner.filter((r) => FOLDER_URI.test(r.resource));
  const full = owner.filter((r) => r.resource === ALL_DRIVE);
  const access = FULL_DRIVE[fullDriveAccess(rules, agents) ?? "off"];
  const known = [...names].filter(([resource, v]) => FOLDER_URI.test(resource) && v.kind === "folder").map(([, v]) => v.name);
  const driveAgent = (r: RuleRow) => (r.agent === "*" ? "Any agent" : agentName(r.agent));
  // A rule with one kind of request keeps its own sentence. Another deny rule can block what this rule opens.
  const sentence = (r: RuleRow, note: string, words: Record<Decision, string>) => html`${r.operation === "*" ? words[r.decision] : ruleSentence(r, names)}.${note}`;
  const ruleItemOf = (r: RuleRow, text: Raw, now: Decision, action: Raw) => html`<li class="rule">
<span class="dot ${now}" aria-hidden="true"></span>
<div class="rule-text"><p class="sentence-line">${text}</p></div>
<div class="actions">${action}</div></li>`;
  const withRemoval = (text: Raw, after: string) => (after ? html`${text}<br>${removalNote(after)}` : text);
  const folderItem = (r: RuleRow) => {
    const { now, note } = driveEffect(rules, r, r.resource);
    const what = targetPhrase(r.resource, names);
    const after = driveAfterRemoval(rules, r, agents).text;
    return ruleItemOf(r, withRemoval(sentence(r, note, {
      allow: `${driveAgent(r)} can use ${what}, and the folders inside it`,
      ask: `${driveAgent(r)} can use ${what}, and the folders inside it, only when you approve the request`,
      deny: `${driveAgent(r)} can never use ${what}, or the folders inside it`,
    }), after), now, deleteForm(r, csrf, names, after));
  };
  const fullItem = (r: RuleRow) => {
    const { now, note } = driveEffect(rules, r);
    const agent = driveAgent(r).toLowerCase();
    const switchable = r.decision !== "deny" && r.operation === "*";
    const after = driveAfterRemoval(rules, r, agents);
    const question = `${after.off ? `Turn off full Drive access for ${driveAgent(r)}?` : "Remove this rule?"}${after.text ? ` ${after.text}` : ""}`;
    const text = sentence(r, note, {
      allow: `Full Drive access is on for ${agent}`,
      ask: `Full Drive access needs your approval each time for ${agent}`,
      deny: `All of Google Drive is blocked for ${agent}`,
    });
    return ruleItemOf(r, withRemoval(text, after.text), now, switchable ? html`<form method="post" action="/rules/${r.id}/delete" class="inline" data-confirm="${question}">${csrfField(csrf)}<button>${after.off ? "Turn off" : "Remove rule"}</button></form>` : deleteForm(r, csrf, names, after.text));
  };
  return html`<h2 class="section">Google Drive access</h2>
<p class="lead">${folders.length || full.length ? "An agent can use only what your rules open." : "Agents have no access to your Google Drive until you allow a folder here."} An allowed folder includes every folder inside it.
A folder that you do not allow stays closed, and so do its subfolders, unless you allow a subfolder too. Changes to files still ask you, unless a custom rule allows that exact change in a folder.</p>
<form method="post" action="/drive/access/folder" class="card builder">${csrfField(csrf)}
<h3>Allow a folder</h3>
<div class="sentence">
${agentSelect(state.agent, agents)}
<label class="word grow"><span class="sr">Folder name or link</span><input name="folder" value="${state.folder}" placeholder="Folder name or link, such as Finance" list="drive-folders" autocomplete="off"></label>
<datalist id="drive-folders">${known.map((n) => html`<option value="${n}">`)}</datalist>
</div>
<div class="form-actions"><button>Allow this folder</button></div>
</form>
${folders.length ? html`<ul class="rules">${folders.map(folderItem)}</ul>` : html`<p class="muted empty">${access.noFolder}</p>`}
<section class="card" id="drive-full">
<h3>Full Drive access <span class="tag ${access.tone}">${access.tag}</span></h3>
<p class="hint">This is an option. It is off by default. When it is on, the agent can reach every file and folder in your Google Drive, including shared drives and files that others shared with you.
Folders that you block with a “never” rule stay blocked. Changes to files still ask you, unless a custom rule allows that exact change in a folder.</p>
${full.length ? html`<ul class="rules">${full.map(fullItem)}</ul>` : ""}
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

// Keep the exact selector for the existing resolver. A generic query is not a grant to an entire service.
function ruleDefaults(query?: URLSearchParams, connector?: ConnectorId) {
  const fromRequest = query?.get("open") === "add";
  const resource = fromRequest ? query.get("resource") : null;
  const agent = fromRequest ? query.get("agent") : null;
  let kind = resource ? kindOf(resource) : connector ? FIRST_KIND[connector] : "email-address";
  let target = resource ?? "";
  if (kind === "email-account") target = target.split(":")[1]!;
  if (kind === "email-address" || kind === "email-domain") target = target.split("/").at(-1)!;
  if (kind.endsWith("-all")) target = "";
  if (resource && (EVENT_URI.test(resource) || (kind === "whatsapp-chat" && resource.includes("/msg/")))) target = "";
  if (resource && kind === "vault" && /^(warden|notion|email):/.test(resource)) {
    kind = resource.startsWith("notion:") ? "notion-page" : resource.endsWith("/calendar") ? "gcal-calendar"
      : resource.endsWith("/drive") ? "gdrive-folder" : "email-address";
    target = "";
  }
  const operation = fromRequest ? query.get("operation") : null;
  return { kind, target, agent: agent || "*", decision: "allow",
    operation: OPERATIONS.find(([op]) => op === operation)?.[0] ?? "*", note: "" };
}

/* The default rules: one decision for each agent and integration. Each cell is one owner rule on all of the integration. */

const ALL_KIND: Record<ConnectorId, TargetKind> = { gmail: "email-all", "google-calendar": "gcal-all", "google-drive": "gdrive-all", notion: "notion-all", granola: "granola-all", whatsapp: "whatsapp-all" };
const DECISION_LABEL: Record<Decision, string> = { ask: "Ask me", allow: "Allow", deny: "Deny" };

/** The integration of a default rule: an owner rule on all of one integration, for any kind of request. */
function defaultOf(rule: RuleRow): ConnectorId | null {
  if (rule.source !== "owner" || rule.operation !== "*") return null;
  const kind = kindOf(rule.resource);
  return CONNECTOR_IDS.find((id) => ALL_KIND[id] === kind) ?? null;
}

/**
 * The decision that applies when no custom rule does. The agent's own default wins over the default for any agent.
 * In Calendar, Drive and Notion a deny for any agent also wins over the agent's own rule (see each policy).
 */
function effectiveDefault(own: RuleRow | undefined, any: RuleRow | undefined, id: ConnectorId): Decision | null {
  if (any?.decision === "deny" && (id === "google-calendar" || id === "google-drive" || id === "notion")) return "deny";
  return own?.decision ?? any?.decision ?? (id === "google-drive" ? null : "ask");
}

function defaultCell(id: ConnectorId, agent: string, defaults: Map<string, RuleRow>, csrf: string): Raw {
  const own = defaults.get(`${id} ${agent}`);
  const any = agent === "*" ? undefined : defaults.get(`${id} *`);
  const now = effectiveDefault(own, any, id);
  const inherited = any && (!own || now !== own.decision);
  const name = agent === "*" ? "Any agent" : agentName(agent);
  // Without a rule, Drive is closed except for the allowed folders. A saved Deny would close those folders too.
  const closed = now === null ? html`<option value="" selected disabled>Folders only</option>` : "";
  return html`<td><form method="post" action="${own ? `/rules/${own.id}` : "/rules"}" class="default-cell" data-confirm-allow="Let ${name.replace(/^Any/, "any")} use all of ${CONNECTOR_NAME[id]} without a question to you?">${csrfField(csrf)}
${own ? "" : html`<input type="hidden" name="kind" value="${ALL_KIND[id]}">`}<input type="hidden" name="agent" value="${agent}"><input type="hidden" name="operation" value="*"><input type="hidden" name="note" value="${own?.note ?? ""}">
<select name="decision" class="decision ${now ?? "deny"}" aria-label="${CONNECTOR_NAME[id]} for ${name}" required>${closed}${(["ask", "allow", "deny"] as const).map((d) => html`<option value="${d}"${selected(d === now)}>${DECISION_LABEL[d]}</option>`)}</select><button class="cell-save">Save</button></form>${inherited ? html`<p class="inherited">From any agent</p>` : ""}</td>`;
}

function defaultRules(rules: RuleRow[], agents: string[], csrf: string, ids: readonly ConnectorId[]): Raw {
  const columns = agents.length ? agents : ["*"];
  const defaults = new Map(rules.flatMap((r): Array<[string, RuleRow]> => { const id = defaultOf(r); return id ? [[`${id} ${r.agent}`, r]] : []; }));
  return html`<section class="panel" aria-labelledby="defaults-title"><div class="panel-head"><div><h2 id="defaults-title">Default rules</h2>
<p>Choose the default access for each agent and integration. A change to your data still asks you, unless a custom rule allows that exact change.</p></div></div>
<div class="scroll-x" tabindex="0" role="group" aria-label="Default rules table"><table class="matrix"><thead><tr><th>Integration</th>${columns.map((a) => html`<th>${who(a)}</th>`)}</tr></thead>
<tbody>${ids.map((id) => html`<tr><th scope="row">${serviceChip(id)}</th>${columns.map((a) => defaultCell(id, a, defaults, csrf))}</tr>`)}</tbody></table></div></section>`;
}

/* The custom rules */

const ruleService = (resource: string): ServiceId => connectorOf(resource) ?? (kindOf(resource) === "label" ? "label" : "vault");
const operationLabel = (operation: string) => OPERATIONS.find(([op]) => op === operation)?.[1] ?? operation.replaceAll("_", " ");

/** `after`: what the removal changes, for a Drive rule. */
function ruleItem(r: RuleRow, csrf: string, now: number, names: ChatNames | undefined, after: string): Raw {
  return html`<li class="rule-row"><div class="rule-main"><div class="rule-flow">${flow(r.agent, ruleService(r.resource))}${pill(r.decision, DECISION_LABEL[r.decision])}</div>
<p class="rule-scope">${operationLabel(r.operation)} · ${targetPhrase(r.resource, names, WRITE_OPS.has(r.operation as NotionOp))}</p>
<p>${r.note ? html`${r.note} · ` : ""}Added ${when(r.created_at, now)}</p>${after ? html`<p>${removalNote(after)}</p>` : ""}</div>
<div class="actions">${r.source === "owner" ? html`<a class="button quiet" href="/rules/${r.id}/edit">Edit</a>` : ""}${deleteForm(r, csrf, names, after)}</div></li>`;
}

/** The target types by integration, for the form. app.js shows only the group of the chosen integration. */
const SERVICE_OF_KIND = (kind: string): ServiceId => CONNECTOR_OF_KIND.find(([prefix]) => kind.startsWith(prefix))?.[1] ?? (kind === "label" ? "label" : "vault");

function addRuleForm(f: RuleFormValues & { kind: string; target: string }, agents: string[], csrf: string, ids: readonly ConnectorId[]): Raw {
  const service = SERVICE_OF_KIND(f.kind);
  const services: ServiceId[] = [...ids, "vault", "label"];
  const kinds = Object.entries(TARGET_FORM).filter(([k]) => services.includes(SERVICE_OF_KIND(k)));
  return html`<form method="post" action="/rules" class="builder">${csrfField(csrf)}
<div class="rule-preview" aria-live="polite">
<span class="who" id="agent-preview"></span><span class="flow-arrow">${glyph("arrow")}</span>
<span class="who" id="service-preview"></span><span class="pill allow" id="decision-preview"></span></div>
<template id="agent-icons">${["claude", "codex", "cursor", "grok", "muse", "vscode", "custom", "*"].map(agentIcon)}</template>
<div class="form-grid">
<label>Agent <select name="agent"><option value="*"${selected(f.agent === "*" || f.agent === "")}>any agent</option>${[...new Set([...agents, ...(f.agent && f.agent !== "*" ? [f.agent] : [])])].map((a) => html`<option value="${a}"${selected(f.agent === a)}>${agentName(a)}</option>`)}</select></label>
<label class="needs-script">Integration <select id="integration">${services.map((id) => html`<option value="${id}"${selected(id === service)}>${SERVICE_NAME[id]}</option>`)}</select></label>
<label>Decision <select name="decision">${(["allow", "deny", "ask"] as const).map((d) => html`<option value="${d}" data-label="${DECISION_LABEL[d]}"${selected(f.decision === d)}>${DECISION_PHRASE[d]}</option>`)}</select></label>
<label id="op-field">Action <select name="operation">${OPERATIONS.map(([o, label]) => html`<option value="${o}"${selected(f.operation === o)}>${label}</option>`)}</select></label>
<label>Applies to <select name="kind" id="kind">${services.map((id) => html`<optgroup label="${SERVICE_NAME[id]}" data-service="${id}">${kinds.filter(([k]) => SERVICE_OF_KIND(k) === id).map(([k, v]) => html`<option value="${k}" data-ask="${v.ask}" data-placeholder="${v.placeholder}"${selected(f.kind === k)}>${v.phrase}</option>`)}</optgroup>`)}</select></label>
<label id="target-field">Scope <input name="target" value="${f.target}" placeholder="${TARGET_FORM[f.kind as keyof typeof TARGET_FORM]?.placeholder ?? ""}" autocomplete="off"></label>
</div>
<label><span>Note <span class="optional">(optional)</span></span><input name="note" value="${f.note}" maxlength="200" placeholder="A reminder for yourself, such as Bank"></label>
<div class="actions"><button type="button" data-dismiss>Cancel</button><button class="gold">Save rule</button></div>
</form>`;
}

export function rulesPage(rules: RuleRow[], agents: string[], csrf: string, now: number,
  form?: { kind: string; target: string; agent: string; decision: string; operation: string; note: string }, names?: ChatNames, drive: DriveForm = { agent: "*", folder: "" },
  connector?: ConnectorId, query?: URLSearchParams, hosted = false): Raw {
  // /rules?connector=<id> shows only the rules of one connector. The Connections page links here.
  const shown = connector ? rules.filter((r) => connectorOf(r.resource) === connector) : rules;
  const owner = shown.filter((r) => r.source === "owner");
  const grants = shown.filter((r) => r.source === "grant");
  const f = form ?? ruleDefaults(query, connector);
  // The hosted service has no WhatsApp.
  const ids = CONNECTOR_IDS.filter((id) => !(hosted && id === "whatsapp"));
  // The effect of a removal depends on every rule, not only on the rules that show.
  const list = (rows: RuleRow[]) => html`<ul class="rule-list">${rows.map((r) => ruleItem(r, csrf, now, names, driveAfterRemoval(rules, r, agents).text))}</ul>`;
  return html`<div class="heading between"><h1>Rules</h1></div>
${connector ? html`<p class="filter-note" role="status">${status("ask", "")}Only the rules for <strong>${CONNECTOR_NAME[connector]}</strong>. <a href="/rules">Show all rules</a></p>` : ""}
${defaultRules(rules, agents, csrf, connector ? ids.filter((id) => id === connector) : ids)}
<section class="panel" aria-labelledby="custom-title"><div class="panel-head"><div><h2 id="custom-title">Custom rules</h2>
<p>These rules override the defaults for a specific action and scope. A saved default is in this list too.</p></div>${addButton("rule")}</div>
${owner.length ? list(owner) : html`<p class="empty">${connector ? `No rules for ${CONNECTOR_NAME[connector]} yet.` : "No rules yet."} Warden asks you every time.</p>`}</section>
${grants.length ? html`<section class="panel" aria-labelledby="grants-title"><div class="panel-head"><div><h2 id="grants-title">Older permissions</h2>
<p>Earlier versions of Warden saved these when you chose “Always allow”. You can remove them.</p></div></div>${list(grants)}</section>` : ""}
<dialog id="add-rule" aria-labelledby="modal-title"${form ? raw(" data-retry") : ""}>
${dialogHeading("rule")}
${query?.get("open") === "add" && query.has("resource") ? html`<p class="rule-hint">Check the agent, target and operation. This rule also applies to future requests.</p>` : ""}
${addRuleForm(f, agents, csrf, ids)}</dialog>
${!connector || connector === "google-drive" ? driveAccess(rules, agents, csrf, names, drive) : ""}`;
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
<div class="form-actions"><button class="gold">Save</button> <a class="button quiet" href="/rules">Cancel</a></div>
</form>`;
}
