/**
 * The two identity seams of the transports (refactor plan, section 3.5).
 * - Authenticator: who is the agent of an MCP request.
 * - OwnerAuth: who is the owner of a web request.
 * The local adapters are in src/adapters/auth/. A hosted adapter is not in this repository.
 */

/** The customer of a self-hosted Warden. One process serves one customer. */
export const LOCAL_TENANT = "local";

/**
 * The proven caller of an MCP request. The transport gets it from the Authenticator. A tool argument never selects it.
 */
export interface Principal {
  readonly tenant: string;
  readonly agentId: string;
  readonly method: "bearer" | "oauth";
  readonly scopes: readonly string[];
  /**
   * An opaque value that stays the same while the grant behind the credential is the same. An MCP session is bound
   * to it, not to the raw credential text. Local: the SHA-256 hash of the bearer token. It is never the token.
   */
  readonly binding: string;
}

/** What the transport read from the request. Only the Authenticator looks inside. */
export interface AgentCredential {
  /** The Authorization header, as received. */
  readonly authorization: string | undefined;
}

export class NotCurrentError extends Error {
  constructor() {
    super("The credential is no longer valid.");
    this.name = "NotCurrentError";
  }
}

export interface Authenticator {
  /** The value of the WWW-Authenticate header of a 401 answer. */
  readonly challenge: string;
  /** null: no valid credential. The answer is then 401. It must not say why. */
  authenticate(credential: AgentCredential): Promise<Principal | null>;
  /**
   * Throws NotCurrentError when the principal lost its authority after authenticate(): a rotated or removed token,
   * a revoked grant. It is synchronous, because the delivery transaction calls it.
   */
  assertCurrent(principal: Principal): void;
}

/** The proven owner of a web request. */
export interface OwnerSession {
  readonly tenant: string;
  /** Local: "owner". There is one owner token. */
  readonly user: string;
  /** The CSRF token of this session. Each form of a state change must carry it. */
  readonly csrf: string;
}

/** The facts of a web request that an OwnerAuth may read. */
export interface OwnerRequest {
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  /** true when the browser reached Warden through TLS (directly, or through the local TLS proxy). */
  readonly secure: boolean;
}

export interface OwnerAuth {
  /** null: no owner session. An owner route then gives 401 or sends the browser to the sign-in page. */
  authenticate(request: OwnerRequest): Promise<OwnerSession | null>;
}
