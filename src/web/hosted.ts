import type { ConnectorId } from "./services.js";

/**
 * The hosted profile of the owner pages. Absent or not enabled: the self-hosted pages, with no hosted link anywhere.
 * The hosted root owns every route below. This repository only links to them.
 */
export interface HostedWebOptions {
  enabled: boolean;
}

export const HOSTED_TOKENS = "/account/tokens";
export const HOSTED_PASSKEYS = "/account/passkeys";
export const HOSTED_EXPORT = "/account/export";

const CONNECT: Partial<Record<ConnectorId, string>> = {
  gmail: "/connect/google/start?connector=gmail",
  "google-calendar": "/connect/google/start?connector=calendar",
  "google-drive": "/connect/google/start?connector=drive",
  notion: "/connect/notion/start",
  granola: "/connect/granola/start",
};
const DISCONNECT: Partial<Record<ConnectorId, string>> = {
  notion: "/connect/notion/disconnect",
  granola: "/connect/granola/disconnect",
};

/** The start of the hosted sign-in. undefined: the hosted service cannot connect it (WhatsApp). */
export const hostedConnect = (id: ConnectorId): string | undefined => CONNECT[id];
/** The POST address of the hosted disconnect. undefined: the hosted service has no such route. */
export const hostedDisconnect = (id: ConnectorId): string | undefined => DISCONNECT[id];
