/**
 * The ConnectorCredentialSource port (review B-MAJ-2, R-MAJ-3): the credentials of one hosted MCP connector, Granola,
 * Notion or Superlist, in the shape that the connector sources, the status functions and the tool set use.
 *
 * The context never holds a refresh token or an OAuth client secret through this port. It gets:
 * - load(): a read-only view (the connected resource, the tool pin, the tool review, the workspace). No token.
 * - fresh(): a short-lived access token for the bearer header, and nothing else.
 * - invalidate(): marks that access token as expired after a 401.
 * - acceptTools(): the one write, the accepted tool pin (and the Notion tool review).
 * The refresh token, the client registration and the authorization server stay inside the adapter.
 *
 * Self-hosted Warden passes the encrypted file vaults (src/runtime/connector-files.ts, made by src/app.ts). A hosted
 * context passes an adapter that asks the credential broker. createTenantContext never makes a file vault itself.
 *
 * Rules for every implementation:
 * - No token in a log line, an error message or an error cause. An error says what failed, not the value. A broker
 *   adapter sanitizes the errors of the broker before they leave the adapter, causes included.
 * - fresh() refreshes at most once at a time (single-flight).
 * - load() and stamp() make no network call. A broker adapter answers them from the snapshot that it holds.
 *
 * The contract of a broker adapter (review R-MAJ-4):
 * - One adapter is bound for its whole life to one tenant and one connector. It never serves another tenant or
 *   another connector, also not after a reconnect.
 * - Before an access token leaves fresh(), the adapter checks that the stored resource is the MCP URL that this
 *   context is configured for. A different resource fails closed: the owner must connect again.
 * - Stale writes: invalidate() and acceptTools() take an optional `expected` argument. acceptTools() gets the pin that
 *   the caller compared against (`expected.fingerprint`). invalidate() can get the stamp() value that the caller read
 *   (`expected.version`). When the stored credential no longer matches, a broker adapter rejects the call with a
 *   conflict error and changes nothing. The local file adapter ignores `expected`: one owner and one file, last
 *   writer wins, as before this port.
 * - Errors are sanitized (see above).
 * Follow-up, not in this port yet: a full credential version protocol between CredentialStore and this port.
 */
import type { ToolReview } from "../notion/credentials.js";
import type { Fingerprint } from "../upstream/mcp.js";
import type { WorkspaceInfo } from "../upstream/oauth.js";

/** What the context may read about one connected connector. No access token, refresh token or client secret. */
export interface ConnectorView {
  /** The MCP URL that the owner connected. */
  resource: string;
  /** The pinned tool fingerprint. null until the first check. */
  fingerprint: Fingerprint | null;
}

export type GranolaConnectorView = ConnectorView;

export interface SuperlistConnectorView extends ConnectorView {
  /** The ID of the connection. It changes when the owner connects another account. An approval is valid only for one connection. */
  connection: string;
}

export interface NotionConnectorView extends ConnectorView {
  /** The workspace from the token response. The prompts and the Connections page show its name. */
  workspace: WorkspaceInfo | null;
  /** The last tool review. Names only. */
  review: ToolReview | null;
  /** Self-hosted: an opaque ID of the sign-in. A token refresh keeps it, and a new sign-in gets another one. No token. */
  connection?: string;
}

/** The accepted tool pin. */
export interface ToolAcceptance { fingerprint: Fingerprint }
/** Notion also stores the tool review of the accepted pin. null clears it (a restore of an earlier state). */
export interface NotionToolAcceptance extends ToolAcceptance { review: ToolReview | null }

/** The stored state that a write expects. A broker adapter rejects a stale write; see the contract above. */
export interface ExpectedCredential {
  /** The pin that the caller compared against. */
  fingerprint?: Fingerprint | null;
  /** The stamp() value that the caller read. */
  version?: string;
  /** Superlist: the connection (SuperlistConnectorView.connection) that the operation belongs to. */
  connection?: string;
}

export interface ConnectorCredentialSource<V extends ConnectorView = ConnectorView, A extends ToolAcceptance = ToolAcceptance> {
  /** The read-only view, or null when the connector is not connected. It throws when the credentials are unreadable. */
  load(): V | null;
  /** An access token with at least 60 seconds left. It throws when the connector is not connected. */
  fresh(): Promise<string>;
  /** Marks the stored access token as expired, after the provider answered 401. The next fresh() refreshes. */
  invalidate(expected?: ExpectedCredential): void | Promise<void>;
  /** Stores an accepted tool pin. It changes no other field. */
  acceptTools(accepted: A, expected?: ExpectedCredential): void | Promise<void>;
  /** An opaque value that changes when the stored credentials change. The tool set compares it for equality. No token. */
  stamp(): string;
  /** Local file adapters only: the folder that holds the credentials, which a self-hosted context may watch. */
  readonly dir?: string;
}

export type GranolaCredentialSource = ConnectorCredentialSource<GranolaConnectorView, ToolAcceptance>;
export interface NotionCredentialSource extends ConnectorCredentialSource<NotionConnectorView, NotionToolAcceptance> {
  /**
   * Self-hosted: an access token as fresh() gives it, with the view of the same stored sign-in. So a write knows the workspace of the
   * token that it sends, also when the owner signs in to another workspace at that moment.
   */
  authorization?(): Promise<{ token: string; view: NotionConnectorView }>;
}
/**
 * The Superlist credentials. Every implementation must honor `expected.connection`, also the local file adapter: fresh()
 * compares it with the credentials that hold the token, also after a refresh, and throws SuperlistConnectionError when it
 * differs. invalidate() and acceptTools() do the same and change nothing. So no operation can use the account that replaced its own.
 */
export interface SuperlistCredentialSource extends ConnectorCredentialSource<SuperlistConnectorView, ToolAcceptance> {
  fresh(expected?: ExpectedCredential): Promise<string>;
}

/** The connector credentials of one context. */
export interface ConnectorCredentials {
  granola: GranolaCredentialSource;
  notion: NotionCredentialSource;
  /** Self-hosted only. Absent: Superlist is not connected. The hosted profile ignores it. */
  superlist?: SuperlistCredentialSource;
}

/**
 * What a hosted context uses when its caller passes no connector credentials: each connector is not connected, as
 * unavailableMessageSource is for WhatsApp. No file, no network call and no error at start; a call fails closed.
 */
export function notConnectedCredentials(): Required<ConnectorCredentials> {
  const none = <V extends ConnectorView, A extends ToolAcceptance>(label: string): ConnectorCredentialSource<V, A> => ({
    load: () => null,
    fresh: async () => { throw new Error(`${label} is not connected.`); },
    invalidate: () => {},
    acceptTools: () => { throw new Error(`${label} is not connected.`); },
    stamp: () => "not_connected",
  });
  return { granola: none<GranolaConnectorView, ToolAcceptance>("Granola"), notion: none<NotionConnectorView, NotionToolAcceptance>("Notion"),
    superlist: none<SuperlistConnectorView, ToolAcceptance>("Superlist") };
}
