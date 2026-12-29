import type { ConnectorId } from "./services.js";

/**
 * The hosted profile of the owner pages. Absent or not enabled: the self-hosted pages, with no hosted link anywhere.
 * The hosted root owns every route below. This repository only links to them.
 */
export interface HostedWebOptions {
  enabled: boolean;
  /** Optional display values for the authenticated owner. No permission depends on them. */
  ownerEmail?: string;
  sessionTimeout?: string;
  signedCheckpoint?: string;
  /** An independent hosted audit export, if available. Otherwise the passkey export includes the log. */
  auditExportAction?: string;
  /** The hosted sign-out, a path on this origin. It gets a POST with the `csrf` field. Absent: the pages show no sign-out control. */
  signOutAction?: string;
  /** The hosted disconnect of the Google sign-in (Gmail, Calendar and Drive), a path on this origin. It gets a POST with the `csrf` field. Absent: no control. */
  googleDisconnectAction?: string;
  /**
   * true: this hosted service has the WhatsApp bridge, for a tenant with and without a Mac. The pages then offer WhatsApp.
   * The pair state comes from the context (whatsappSetUp). Absent: WhatsApp shows as "Self-hosted macOS only".
   */
  whatsappBridge?: boolean;
  /**
   * true: this hosted service has the Superlist routes below and gives the context a superlistFetch. The pages then offer
   * Superlist, read only. Absent: no page names it.
   */
  superlist?: boolean;
}

/**
 * A form address of the hosted options. The page puts the CSRF token of the owner in this form, so the address must stay on
 * this origin. It throws for each other value: no "/" at the start, "//" or a backslash (another host to a browser), a scheme,
 * a space or a control character. An absent option stays absent.
 */
export function hostedAction(name: "signOutAction" | "googleDisconnectAction" | "auditExportAction", value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")
    || /[\\\s\u0000-\u001f\u007f-\u009f]/.test(value) || /[a-z][a-z0-9+.-]*:/i.test(value)) {
    throw new Error(`hosted.${name} must be a path on this origin: it starts with one "/" and has no scheme, backslash, space or control character.`);
  }
  return value;
}

export const HOSTED_PASSKEYS = "/account/passkeys";
export const HOSTED_EXPORT = "/account/export";

const CONNECT: Partial<Record<ConnectorId, string>> = {
  gmail: "/connect/google/start?connector=gmail",
  "google-calendar": "/connect/google/start?connector=calendar",
  "google-drive": "/connect/google/start?connector=drive",
  notion: "/connect/notion/start",
  granola: "/connect/granola/start",
  superlist: "/connect/superlist/start",
  // The hosted root owns the pair dialog on this page. Each link goes there, so there is one setup flow.
  whatsapp: "/connections#whatsapp",
};
const DISCONNECT: Partial<Record<ConnectorId, string>> = {
  notion: "/connect/notion/disconnect",
  granola: "/connect/granola/disconnect",
  superlist: "/connect/superlist/disconnect",
};

/** The start of the hosted connection. A page links to WhatsApp only with HostedWebOptions.whatsappBridge. */
export const hostedConnect = (id: ConnectorId): string | undefined => CONNECT[id];
/** The POST address of the hosted disconnect. undefined: the hosted service has no such route. */
export const hostedDisconnect = (id: ConnectorId): string | undefined => DISCONNECT[id];
