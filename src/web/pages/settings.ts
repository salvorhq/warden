import type { ChainStatus } from "../../application/audit-chain.js";
import type { TrustAdmin } from "../../ports/admin.js";
import type { TrustState } from "../../upstream/trust.js";
import { trustControls } from "./connections-core.js";
import { glyph, html, type Raw } from "../html-core.js";
import { HOSTED_EXPORT, HOSTED_PASSKEYS } from "../hosted.js";
import { csrfField, facts, plural, status } from "./shared.js";

/* ---------- Settings ---------- */

export interface SettingsView {
  chain: Pick<ChainStatus, "ok" | "brokenAt" | "verifiedThrough" | "complete">;
  head: { seq: number; hash: string };
  /** The settings as written in the config. undefined: the config cannot be read. */
  modes: Awaited<ReturnType<TrustAdmin["modes"]>>;
  trust: TrustState;
  /** The user of the session, as the owner sign-in names it. */
  user: string;
  /** The address of the sign-out form. null: no sign-out route exists. */
  signOut: string | null;
  /** true: the hosted links. */
  hosted?: boolean;
}

/** The keys of app.js. Keep the two in step. */
const SHORTCUTS: ReadonlyArray<[keys: string[], action: string]> = [
  [["J", "K"], "Go to the next or the previous approval"],
  [["X"], "Select the approval"],
  [["Enter"], "Open the details of the approval"],
  [["A"], "Allow the approval once"],
  [["D"], "Deny the approval"],
  [["1", "7"], "Open a page: Dashboard, Approvals, Rules, Agents, Integrations, Activity or Settings"],
];

export function settingsPage({ chain, head, modes, trust, user, signOut, hosted = false }: SettingsView, csrf: string): Raw {
  const chainStatus = !chain.ok ? status("error", chain.brokenAt === undefined ? "The log was changed." : `The log was changed near entry ${chain.brokenAt}.`)
    : chain.complete ? status("allow", "No change found") : status("ask", "The newest entries passed. The check of the full log runs now.");
  return html`<div class="heading between"><h1>Settings</h1></div>
<section class="card" id="account">
<div class="between"><h2>Account &amp; Profile</h2>
<div class="actions">${hosted ? html`<a class="button" href="${HOSTED_PASSKEYS}">Passkeys</a><a class="button" href="/agents">Agents</a>` : ""}${signOut ? html`<form method="post" action="${signOut}" class="inline">${csrfField(csrf)}<button type="submit">${glyph("logout")}Sign out</button></form>` : ""}</div></div>
<dl class="profile"><div><dt>Owner</dt><dd>${user === "owner" ? "You" : user}</dd></div><div><dt>Mode</dt><dd>${hosted ? "Hosted Warden" : "Self-hosted"}</dd></div>
<div><dt>Sign-in</dt><dd>${hosted ? "Warden account" : signOut ? "Access token" : "External sign-in"}</dd></div></dl>
</section>
<section class="card" id="tool-changes">
<h2>Approval &amp; Notification Preferences</h2>
<h3>Tool changes</h3>
${modes ? "" : html`<p class="hint">The settings cannot be read.</p>`}
${trustControls({ ...trust, modes }, csrf, hosted, false, "/settings")}
<p class="hint">Each agent has its own approval mode on the <a href="/agents">Agents</a> page.</p>
</section>
<section class="card" id="audit-log">
<div class="between"><h2>Audit Log Export</h2>
<div class="actions"><form method="post" action="/settings/verify-audit" class="inline">${csrfField(csrf)}<button>${glyph("chain")}Verify integrity</button></form>
${hosted ? html`<a class="button" href="${HOSTED_EXPORT}">Export</a>` : html`<a class="button" href="/settings/audit-export" download>Export JSON</a><a class="button" href="/settings/audit-export?format=csv" download>Export CSV</a>`}</div></div>
<p class="hint">The log has ${plural(head.seq, "entry", "entries")}.${hosted ? "" : " An export has the newest 5000 entries."}</p>
${facts([["State", chainStatus], ["Newest entry", head.seq], ["Hash of the newest entry", html`<code>${head.hash}</code>`], ["Checked through entry", chain.verifiedThrough]])}
</section>
<section class="card" id="shortcuts">
<h2>Keyboard Shortcuts</h2>
<ul class="shortcuts">${SHORTCUTS.map(([keys, action]) => html`<li><span>${action}</span><span class="keys">${keys.map((k, i) => html`${i && keys[0] === "1" ? html`<span class="muted">to</span>` : ""}<kbd>${k}</kbd>`)}</span></li>`)}</ul>
<p class="hint">Use J or K first to choose an approval. The keys do nothing while you type in a field.</p>
</section>`;
}
