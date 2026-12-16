import { hashToken, isAgentToken, type AgentStore } from "../../agents.js";
import { LOCAL_TENANT, NotCurrentError, type AgentCredential, type Authenticator, type Principal } from "../../ports/auth.js";

/**
 * The local agent sign-in: a static "wdn_" bearer token. The database keeps only its SHA-256 hash.
 * This is the check that src/http.ts made before the seam, with the same answers.
 */
export class LocalBearerAuthenticator implements Authenticator {
  readonly challenge = "Bearer";

  constructor(private readonly agents: Pick<AgentStore, "byTokenHash">) {}

  async authenticate(credential: AgentCredential): Promise<Principal | null> {
    const header = credential.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!token || !isAgentToken(token)) return null;
    const binding = hashToken(token);
    const agent = this.agents.byTokenHash(binding);
    if (!agent) return null;
    return { tenant: LOCAL_TENANT, agentId: agent.id, method: "bearer", scopes: [], binding };
  }

  /** The token hash must still belong to the same agent. A rotation or a removal ends the principal. */
  assertCurrent(principal: Principal): void {
    if (principal.tenant !== LOCAL_TENANT || this.agents.byTokenHash(principal.binding)?.id !== principal.agentId) throw new NotCurrentError();
  }
}
