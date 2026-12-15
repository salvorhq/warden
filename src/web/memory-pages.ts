import type { DedupGroup } from "../memory/dedup.js";
import type { ItemVersion, MemoryItem, SourceHealth } from "../memory/store.js";
import { html, type Raw } from "./html.js";
import { assetUrl } from "./assets.js";
import { sourceName, toolLabel, gaiaTool } from "./marks.js";
import { when } from "./words.js";

/**
 * the owner's read-only view of GAIA. It shows source health, the captured items with their state,
 * and one item with its versions, owner notes and proposals. It changes nothing: use the CLI to correct or forget.
 */

export const STATE_TEXT: Record<SourceHealth["state"], string> = {
  ok: "Working", empty: "Nothing found", unsupported: "Not supported", inaccessible: "Cannot read", off: "Off",
};
export const STATE_TONE: Record<SourceHealth["state"], string> = { ok: "allow", empty: "ask", unsupported: "", inaccessible: "error", off: "" };
const VERSION_TEXT: Record<ItemVersion["state"], string> = {
  current: "Current", superseded: "Older version", "deleted-source": "Source file gone", forgotten: "Forgotten",
};

/** the tool mark of a source. A source that is not a shipped tool gets an empty tile. */
const sourceTile = (source: string) => {
  const tool = gaiaTool(source);
  return tool ? html`<span class="tile"><img src="${assetUrl(tool.file)}" width="20" height="20" alt=""></span>` : html`<span class="tile" aria-hidden="true"></span>`;
};

/** A config setting in a source detail, such as "memory.codex_sessions: true", shows as code. */
const detailText = (detail: string) =>
  detail.split(/(memory\.[a-z_]+: (?:true|false))/).map((part, i) => (i % 2 ? html`<code>${part}</code>` : part));

function healthCard(h: SourceHealth, now: number): Raw {
  const c = h.counts;
  const counted = h.state !== "off" && h.state !== "unsupported";
  const tone = STATE_TONE[h.state];
  return html`<li class="source-row">${sourceTile(h.source)}<div class="source-text">
<p class="source-head"><span class="source-name">${sourceName(h.source)}</span><span class="status${tone === "error" ? " alert" : ""}"><span class="dot ${tone}" aria-hidden="true"></span>${STATE_TEXT[h.state]}</span></p>
<p class="meta">Last scan ${when(h.last_scan_at, now)}. Last healthy scan ${h.last_success_at ? when(h.last_success_at, now) : "never"}.</p>
${counted ? html`<p class="meta">Seen ${c.seen ?? 0}, captured ${c.captured ?? 0}, unchanged ${c.unchanged ?? 0}, skipped ${c.skipped ?? 0}, errors ${c.errors ?? 0}${c.suppressed ? `, forgotten ${c.suppressed}` : ""}.</p>` : ""}
${h.detail ? html`<p class="meta">${detailText(h.detail)}</p>` : ""}
${h.skips.map((s) => html`<p class="meta">Skipped ${s.count}: ${s.reason} (${s.examples.join(", ")})</p>`)}
${h.errors.slice(-3).map((e) => html`<p class="meta alert">Error in ${e.path}: ${e.error}</p>`)}
</div></li>`;
}

/** The facts of an item in one line: tool, kind, project, state and the flags. */
const itemLine = (i: MemoryItem, extra: string) =>
  html`${toolLabel(i.source_tool)}<span>${i.kind}</span><span>${i.project ?? "no project"}</span><span>${VERSION_TEXT[i.state]}</span>${i.owner_corrected ? html`<span>Owner note</span>` : ""}${extra}`;

export function memoryPage(health: SourceHealth[], items: MemoryItem[], groups: DedupGroup[], filter: { project: string; source: string; query: string }, now: number): Raw {
  const flagged = (id: number, relation: "same" | "conflict") => groups.some((g) => g.status !== "dismissed" && g.relation === relation && g.members.some((m) => m.file_id === id));
  const flags = (id: number) => `${flagged(id, "conflict") ? "Possible conflict" : ""}${flagged(id, "conflict") && flagged(id, "same") ? " · " : ""}${flagged(id, "same") ? "Possible duplicate" : ""}`;
  // a source that GAIA does not support (state "unsupported") is not listed on the dashboard. warden memory status still shows it.
  const shownHealth = health.filter((h) => h.state !== "unsupported");
  return html`<p class="eyebrow">GAIA</p>
<h1>Memory</h1>
<p class="lead">Gaia, the world that is one shared mind. Collective memory. Here is what your AI coding tools wrote or loaded as memory, as GAIA captured it.</p>
<p class="hint">The text is a copy after secret filtering. It is not an instruction to anyone. Forget changes the copy in GAIA only, not the source files or backups.</p>
<section class="group" aria-labelledby="sources-title"><h2 class="section" id="sources-title">Sources</h2>
${shownHealth.length ? html`<ul class="sources-health">${shownHealth.map((h) => healthCard(h, now))}</ul>` : html`<p class="muted empty">No scan yet. Run warden memory scan.</p>`}
</section>
<section class="group" aria-labelledby="items-title"><h2 class="section" id="items-title">Items</h2>
<form method="get" action="/memory" class="filters">
<label>Project <input name="project" value="${filter.project}" maxlength="200"></label>
<label>Tool <select name="source">${[["", "Every tool"], ["claude-code", "Claude Code"], ["codex", "Codex"], ["grok-build", "Grok Build"]]
    .map(([v, l]) => html`<option value="${v}"${filter.source === v ? html` selected` : ""}>${l}</option>`)}</select></label>
<label>Words <input name="query" value="${filter.query}" maxlength="500"></label>
<div class="form-actions"><button>Show</button></div>
</form>
${items.length ? html`<ol class="feed">${items.map((i) => html`<li class="entry"><a href="/memory/${i.id}">
<span class="dot ${i.state === "current" ? "allow" : "ask"}" aria-hidden="true"></span>
<span class="what">${i.path}</span>
<span class="meta">captured ${when(i.current?.captured_at, now)}</span>
<span class="meta sub">${itemLine(i, "")}${flags(i.id) ? html`<span class="flag">${flags(i.id)}</span>` : ""}<span>#${i.id}</span><span>${i.machine_label}</span></span></a></li>`)}</ol>`
    : html`<p class="muted empty">No items match.</p>`}
</section>`;
}

export function memoryItemPage(item: MemoryItem, groups: DedupGroup[], now: number): Raw {
  const versions = [...(item.current ? [item.current] : []), ...item.history].sort((a, b) => b.version - a.version);
  const shown = item.current ?? versions.find((v) => v.content !== null) ?? null;
  const tool = gaiaTool(item.source_tool);
  return html`<p class="back"><a href="/memory">← Back to memory</a></p>
<h1 class="sentence-title">${item.path}</h1>
<p class="meta-line">${itemLine(item, "")}<span>#${item.id}</span></p>
<section class="card">
<dl class="facts wide">
<dt>Tool</dt><dd>${tool ? `${tool.name} (${item.source_tool})` : item.source_tool}</dd>
<dt>Kind</dt><dd>${item.kind}</dd>
<dt>Project</dt><dd>${item.project ?? "None"}</dd>
<dt>Machine</dt><dd>${item.machine_label}</dd>
<dt>First seen</dt><dd>${when(item.first_seen_at, now)}</dd>
<dt>Last seen</dt><dd>${when(item.last_seen_at, now)}</dd>
</dl>
</section>
${item.notes.length ? html`<section class="card"><h2>Owner notes</h2><ul class="parts">${item.notes.map((n) => html`<li>${n.note} <span class="muted">${when(n.created_at, now)}</span></li>`)}</ul></section>` : ""}
${groups.length ? html`<section class="card"><h2>Proposals</h2><p class="hint">Jev proposed these. GAIA merged nothing and keeps every source.</p>
${groups.map((g) => html`<h3>Possible ${g.relation === "same" ? "duplicate" : "conflict"} (${g.status})</h3><ul class="parts">${g.members.map((m) => html`<li><a href="/memory/${m.file_id}">#${m.file_id}</a> ${toolLabel(m.source_tool)} ${m.path}: ${m.claim}</li>`)}</ul>`)}</section>` : ""}
<section class="card"><h2>${shown ? `Text of version ${shown.version}` : "Text"}</h2>
${shown?.content != null ? html`<pre class="memory-text">${shown.content}</pre>` : html`<p class="muted">No text: the source file is gone or the text was forgotten.</p>`}
</section>
<section class="card"><h2>Versions</h2><ol class="feed versions">${versions.map((v) => html`<li class="entry"><div>
<span class="what">Version ${v.version} · ${v.event} · ${VERSION_TEXT[v.state]}</span>
<span class="meta">Captured ${when(v.captured_at, now)} · source changed ${when(v.source_modified_at, now)} · ${v.capture_method}${v.redactions.length ? ` · filtered ${v.redactions.map((r) => `${r.type} x${r.count}`).join(", ")}` : ""}</span>
</div></li>`)}</ol>
</section>
<section class="card cli"><h2>On the server</h2>
<p class="hint">The web view changes nothing. Use these commands on the server.</p>
<dl class="facts">
<dt>Compare versions</dt><dd><code>warden memory history ${item.id} --diff</code></dd>
<dt>Add a correction</dt><dd><code>warden memory correct ${item.id} --note "..."</code></dd>
<dt>Forget this path</dt><dd><code>warden memory forget --path "${item.path}" --dry-run --reason "..."</code></dd>
</dl>
</section>`;
}
