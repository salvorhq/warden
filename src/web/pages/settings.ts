import type { ChainStatus } from "../../application/audit-chain.js";
import type { TrustAdmin } from "../../ports/admin.js";
import type { TrustState } from "../../upstream/trust.js";
import { trustControls } from "./connections-core.js";
import { glyph, html, type Raw } from "../html-core.js";
import { csrfField, facts, status } from "./shared.js";

/* ---------- Settings ---------- */

export interface SettingsView {
  chain: Pick<ChainStatus, "ok" | "brokenAt" | "verifiedThrough" | "complete">;
  head: { seq: number; hash: string };
  /** The settings as written in the config. undefined: the config cannot be read. */
  modes: Awaited<ReturnType<TrustAdmin["modes"]>>;
  trust: TrustState;
}

export function settingsPage({ chain, head, modes, trust }: SettingsView, csrf: string): Raw {
  const chainStatus = !chain.ok ? status("error", chain.brokenAt === undefined ? "The log was changed." : `The log was changed near entry ${chain.brokenAt}.`)
    : chain.complete ? status("allow", "No change found") : status("ask", "The newest entries passed. The check of the full log runs now.");
  return html`<h1>Settings</h1>
<section class="card" id="tool-changes">
<h2>${glyph("settings")}Tool changes</h2>
${modes ? "" : html`<p class="hint">The settings cannot be read.</p>`}
${trustControls({ ...trust, modes }, csrf)}
</section>
<section class="card" id="audit-log">
<div class="between"><h2>${glyph("activity")}Audit export</h2>
<a class="button" href="/settings/audit-export" download>Download as JSON</a></div>
<p class="hint">The download has the newest 5000 entries.</p>
${facts([["State", chainStatus], ["Newest entry", head.seq], ["Hash of the newest entry", html`<code>${head.hash}</code>`], ["Checked through entry", chain.verifiedThrough]])}
<form method="post" action="/settings/verify-audit" class="inline">${csrfField(csrf)}<button>${glyph("chain")}Verify integrity</button></form>
</section>`;
}
