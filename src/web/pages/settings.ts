import type { ChainStatus } from "../../application/audit-chain.js";
import type { TrustAdmin } from "../../ports/admin.js";
import type { TrustState } from "../../upstream/trust.js";
import { trustControls, trustHistory } from "./connections-core.js";
import { glyph, html, type Raw } from "../html-core.js";
import { HOSTED_EXPORT, HOSTED_PASSKEYS } from "../hosted.js";
import { fullTime, homeTimeZone } from "../words.js";
import { csrfField, facts, info, plural, status } from "./shared.js";

/* ---------- Settings ---------- */

export interface SettingsView {
  chain: Pick<ChainStatus, "ok" | "brokenAt" | "verifiedThrough" | "complete" | "lastCheck">;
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
  /** true: this Warden has the Devices page. */
  devices?: boolean;
  sessionTimeout?: string;
  signedCheckpoint?: string;
  auditExport?: string;
  accepted?: Awaited<ReturnType<TrustAdmin["recentAutoAccepts"]>>;
  now?: number;
}

/** The keys of app.js. Keep the two in step. */
const SHORTCUTS: ReadonlyArray<[keys: string[], action: string]> = [
  [["J", "K"], "Go to the next or the previous approval"],
  [["X"], "Select the approval"],
  [["Enter"], "Open the details of the approval"],
  [["A"], "Allow the approval once"],
  [["D"], "Deny the approval"],
  [["1", "7"], "Open a page: Dashboard, Approvals, Activity, Agents, Integrations, Rules or Settings"],
];

export function settingsPage({ chain, head, modes, trust, user, signOut, hosted = false, devices = false, sessionTimeout, signedCheckpoint, auditExport, accepted, now = Date.now() }: SettingsView, csrf: string): Raw {
  const chainStatus = !chain.ok ? status("error", chain.brokenAt === undefined ? "The log was changed." : `The log was changed near entry ${chain.brokenAt}.`)
    : chain.complete ? status("allow", "No change found") : status("ask", "The newest entries passed. The check of the full log runs now.");
  const row = (title: string, value: unknown) => html`<div class="preference"><span>${title}</span><div class="right">${value}</div></div>`;
  const exportUrl = hosted ? auditExport ?? HOSTED_EXPORT : "/settings/audit-export";
  return html`<div class="heading between"><h1>Settings</h1></div>
<div class="preferences">
<section class="panel account-box" id="account">
<div class="section-head"><h2>Account</h2>
${signOut ? html`<form method="post" action="${signOut}" class="inline">${csrfField(csrf)}<button type="submit" class="ghost">${glyph("logout")}Sign out</button></form>` : ""}</div>
${row("Signed in as", user === "owner" ? "You" : user)}
${row("Mode", hosted ? "Hosted Warden" : "Self-hosted")}
${row("Sign-in", hosted ? "Warden account" : signOut ? "Access token" : "External sign-in")}
${row("Time zone", homeTimeZone())}
${sessionTimeout ? row("Session timeout", sessionTimeout) : ""}
</section>
<div>${hosted ? html`<section class="panel"><div class="section-head"><h2>Passkeys</h2><a class="button ghost" href="${HOSTED_PASSKEYS}">Manage passkeys</a></div></section>` : ""}${devices ? html`<section class="panel"><div class="section-head"><h2>Devices</h2><a class="button ghost" href="/devices">Manage devices</a></div></section>` : ""}
<section class="panel" id="tool-changes">
${trustControls({ ...trust, modes }, csrf, hosted, true, "/settings")}
${accepted ? html`<details class="proof"><summary>Recent changes</summary>${trustHistory({ ...trust, accepted }, now)}</details>` : ""}
</section></div>
<section class="panel wide" id="audit-log">
<div class="section-head"><div class="info-title"><h2>Audit log</h2>
${info("export-info", "Audit log", html`<p>The log has ${plural(head.seq, "entry", "entries")}.${hosted ? auditExport ? "" : " The account export includes the full log." : " An export has the newest 5000 entries."}</p>`)}</div>
<a class="button secondary" href="${exportUrl}"${hosted ? "" : " download"}>Export log</a></div>
<div class="preference"><span class="queue-state">${chain.ok && chain.complete ? html`${glyph("shield")}${plural(chain.verifiedThrough, "entry", "entries")} verified` : chainStatus}</span>
<span>Last checked ${chain.lastCheck ? fullTime(new Date(chain.lastCheck.at).toISOString()) : "Unknown"}</span></div>
<details class="proof"><summary>Verification details</summary>
${facts([["State", chain.ok && chain.complete ? chainStatus : null], ["Newest entry", head.seq], ["Chain head", html`<code>${head.hash}</code>`], ["Signed checkpoint", signedCheckpoint || "Unavailable"], ["Checked through entry", chain.verifiedThrough]])}
<div class="actions"><form method="post" action="/settings/verify-audit" class="inline">${csrfField(csrf)}<button class="ghost">${glyph("chain")}Verify integrity</button></form>
${hosted ? "" : html`<a class="button ghost" href="/settings/audit-export?format=csv" download>Export CSV</a>`}</div></details>
</section>
<section class="panel wide"><div class="section-head"><h2>Account data</h2>
${hosted ? html`<a class="button ghost" href="${HOSTED_EXPORT}">Export account</a>` : "Stored on this server"}</div></section>
<details class="panel wide proof" id="shortcuts"><summary>Keyboard shortcuts</summary>
<ul class="shortcuts">${SHORTCUTS.map(([keys, action]) => html`<li><span>${action}</span><span class="keys">${keys.map((k, i) => html`${i && keys[0] === "1" ? html`<span class="muted">to</span>` : ""}<kbd>${k}</kbd>`)}</span></li>`)}</ul>
<p class="hint">Use J or K first to choose an approval. The keys do nothing while you type in a field.</p>
</details></div>`;
}
