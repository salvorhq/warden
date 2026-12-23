/** The MCP clients that Warden knows, and the display name of an agent. The store, the forms and the pages share them. */
export const CLIENT_NAME = Object.freeze({
  codex: "Codex", claude: "Claude Code", "claude-desktop": "Claude Desktop", chatgpt: "ChatGPT", cursor: "Cursor", grok: "Grok Bot", muse: "Muse Code",
  vscode: "VS Code", custom: "Custom",
});
export type AgentClient = keyof typeof CLIENT_NAME;
export const isAgentClient = (value: unknown): value is AgentClient => typeof value === "string" && Object.hasOwn(CLIENT_NAME, value);

/** What a page knows about an agent. A host can keep more, or only the ID. */
export interface AgentIdentity { id: string; label?: string; client?: string }

const slug = (text: string) => text.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-");
function clientIn(text: string): AgentClient | undefined {
  const found = /^(claude-desktop|claude|codex|chat-?gpt|cursor|grok|muse|vs-?code)(?:-|$)/.exec(slug(text))?.[1]!;
  return found === undefined ? undefined : found.replace(/^(chat|vs)-/, "$1") as AgentClient;
}
/** The client of an agent: the stored one, else the one that its name says, else the one that its ID says. */
export function clientOf(agent: AgentIdentity): AgentClient | undefined {
  if (agent.client !== undefined) return isAgentClient(agent.client) ? agent.client : undefined;
  return (agent.label ? clientIn(agent.label) : undefined) ?? clientIn(agent.id);
}

const LABEL = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._'()&+-]{0,63}$/u;
/** Names that the pages use for somebody else. An agent with such a name looks like the owner, or like every agent. */
const RESERVED = new Set(["you", "owner", "any agent", "unnamed agent"]);
export const isAgentLabel = (label: string): boolean => LABEL.test(label) && !RESERVED.has(label.toLowerCase().replace(/ +/g, " ").trim());
