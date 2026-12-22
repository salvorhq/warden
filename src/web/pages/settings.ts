import type { ChainStatus } from "../../application/audit-chain.js";
import type { TrustAdmin } from "../../ports/admin.js";
import type { TrustState } from "../../upstream/trust.js";
import { html, type Raw } from "../html-core.js";
import { csrfField, facts, status } from "./shared.js";

/* ---------- Settings ---------- */

export interface SettingsView {
  chain: Pick<ChainStatus, "ok" | "brokenAt" | "verifiedThrough" | "complete">;
  head: { seq: number; hash: string };
  /** The settings as written in the config. undefined: the config cannot be read. */
  modes: Awaited<ReturnType<TrustAdmin["modes"]>>;
  trust: TrustState;
}

/** The settings. The forms for the tool changes stay on the Connections page. */
export function settingsPage({ chain, head, modes, trust }: SettingsView, csrf: string): Raw {
  const chainStatus = !chain.ok ? status("error", chain.brokenAt === undefined ? "The log was changed." : `The log was changed near entry ${chain.brokenAt}.`)
    : chain.complete ? status("allow", "No change found") : status("ask", "The newest entries passed. The check of the full log runs now.");
  const mode = (on: boolean) => on ? "Changes accepted automatically" : "Strict";
  return html`<h1>Settings</h1>
<section class="card" id="audit-log">
<h2>Audit log</h2>
${facts([["State", chainStatus], ["Newest entry", head.seq], ["Hash of the newest entry", html`<code>${head.hash}</code>`], ["Checked through entry", chain.verifiedThrough]])}
<div class="form-actions"><form method="post" action="/settings/verify-audit" class="inline">${csrfField(csrf)}<button>Check the full log</button></form>
<a class="button quiet" href="/settings/audit-export">Download as JSON</a></div>
<p class="hint">The download has the newest 5000 entries.</p>
</section>
<section class="card" id="tool-changes">
<h2>Tool changes</h2>
${facts([["Default", modes ? mode(modes.auto) : "The settings cannot be read."], ["Granola", mode(trust.granola)], ["Notion", mode(trust.notion)], ["Gmail (MCP)", mode(trust.gmail)]])}
<p class="hint">Change these settings on the <a href="/connections">Connections</a> page.</p>
</section>`;
}
