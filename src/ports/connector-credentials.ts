/**
 * The ConnectorCredentialSource port (review B-MAJ-2): the credentials of one hosted MCP connector, Granola or Notion,
 * in the shape that the connector sources, the status functions and the tool set use.
 *
 * Self-hosted Warden passes the encrypted file vaults (src/runtime/connector-files.ts, made by src/app.ts). A hosted
 * context passes an adapter that asks the credential broker. createTenantContext never makes a file vault itself.
 *
 * Rules for every implementation:
 * - No token in a log line, an error message or an error cause. An error says what failed, not the value.
 * - fresh() refreshes at most once at a time (single-flight).
 * - load() and stamp() make no network call. A broker adapter answers them from the snapshot that it holds.
 */
import type { GranolaCredentials } from "../granola/credentials.js";
import type { NotionCredentials } from "../notion/credentials.js";
import type { UpstreamCredentials } from "../upstream/vault.js";

export interface ConnectorCredentialSource<C extends UpstreamCredentials = UpstreamCredentials> {
  /** The stored credentials, or null when the connector is not connected. It throws when they are unreadable. */
  load(): C | null;
  /** An access token with at least 60 seconds left. It throws when the connector is not connected. */
  fresh(): Promise<string>;
  /** Marks the stored access token as expired, after the provider answered 401. The next fresh() refreshes. */
  invalidate(): void | Promise<void>;
  /** Changes some stored fields (the tool pin, the tool review) and keeps the rest. */
  update(fields: Partial<C>): void | Promise<void>;
  /** An opaque value that changes when the stored credentials change. The tool set compares it for equality. No token. */
  stamp(): string;
  /** Local file adapters only: the folder that holds the credentials, which a self-hosted context may watch. */
  readonly dir?: string;
}

export type GranolaCredentialSource = ConnectorCredentialSource<GranolaCredentials>;
export type NotionCredentialSource = ConnectorCredentialSource<NotionCredentials>;

/** The connector credentials of one context. */
export interface ConnectorCredentials {
  granola: GranolaCredentialSource;
  notion: NotionCredentialSource;
}

/**
 * What a context uses when its caller passes no connector credentials: each connector is not connected, as
 * unavailableMessageSource is for WhatsApp. No file, no network call and no error at start; a call fails closed.
 */
export function notConnectedCredentials(): ConnectorCredentials {
  const none = <C extends UpstreamCredentials>(label: string): ConnectorCredentialSource<C> => ({
    load: () => null,
    fresh: async () => { throw new Error(`${label} is not connected.`); },
    invalidate: () => {},
    update: () => { throw new Error(`${label} is not connected.`); },
    stamp: () => "not_connected",
  });
  return { granola: none<GranolaCredentials>("Granola"), notion: none<NotionCredentials>("Notion") };
}
