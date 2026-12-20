/**
 * The two principal checks that the MCP transports share: the Node listener (src/http.ts) and the Web Standard
 * handler (src/handlers/mcp.ts). Pure functions, no state.
 */
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { AgentRow, AgentStore } from "../agents.js";
import type { Authenticator, Principal } from "../ports/auth.js";

/** The object that the SDK passes to each tool handler. It holds the binding, not the credential text. */
export function authInfoOf(principal: Principal): AuthInfo {
  return { token: principal.binding, clientId: principal.agentId, scopes: [...principal.scopes] };
}

/**
 * "Is this principal still valid": the credential still belongs to the agent, and the agent kept the approval
 * settings that the tools of this server were built for. The delivery calls it again before data leaves.
 */
export function stillAuthorized(authenticator: Authenticator, agents: Pick<AgentStore, "get">, principal: Principal, agent: AgentRow): () => boolean {
  return () => {
    try { authenticator.assertCurrent(principal); } catch { return false; }
    const current = agents.get(principal.agentId);
    return current !== undefined && current.approval_mode === agent.approval_mode && current.chat_approval === agent.chat_approval;
  };
}
