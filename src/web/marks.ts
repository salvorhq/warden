import { assetUrl } from "./assets.js";
import { html, type Raw } from "./html.js";

/**
 * the quiet 16px marks of the Salvor dashboard, as on the public site. A mark is only a small indicator next
 * to the tool name, never the structure of a page.
 */

/** The AI coding tools that GAIA reads. Only shipped tools are here. */
export const GAIA_TOOLS = [
  { id: "claude-code", name: "Claude Code", file: "claude-official.svg" },
  { id: "codex", name: "Codex", file: "openai-official.svg" },
  { id: "grok-build", name: "Grok Build", file: "grok-official.svg" },
] as const;
export type GaiaTool = typeof GAIA_TOOLS[number];

/** The tool of a memory item (source_tool) or of a health row (source). codex-files, codex-memory-db and codex-sessions are Codex. */
export function gaiaTool(source: string): GaiaTool | null {
  const id = source.startsWith("codex") ? "codex" : source;
  return GAIA_TOOLS.find((t) => t.id === id) ?? null;
}

/** The name of a health source. Codex has three. An unknown source keeps its id. */
const SOURCE_NAME: Record<string, string> = {
  "claude-code": "Claude Code", "codex-files": "Codex files", "codex-memory-db": "Codex memory store", "codex-sessions": "Codex sessions", "grok-build": "Grok Build",
};
export const sourceName = (source: string) => SOURCE_NAME[source] ?? source;

/** A small mark with the tool name as text, for a row that is a link (a button cannot sit in a link). */
export function toolLabel(source: string): Raw {
  const tool = gaiaTool(source);
  return tool ? html`<span class="tool"><img src="${assetUrl(tool.file)}" width="16" height="16" alt="">${tool.name}</span>` : html`<span class="tool">${source}</span>`;
}
