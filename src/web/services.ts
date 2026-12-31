/** The services of the owner pages, and the service that a request, a rule or an audit entry is about. */
import type { OwnerSummary } from "../application/connector.js";
import type { AuditEntry } from "../audit.js";

/** the connectors that Warden supports, in a fixed order. Only self-hosted Warden has Beeper, so each page checks that before it names it. The ids are also the /rules?connector= values. */
export const CONNECTOR_IDS = ["gmail", "google-calendar", "google-drive", "notion", "granola", "superlist", "beeper", "whatsapp"] as const;
export type ConnectorId = typeof CONNECTOR_IDS[number];
/** The connectors that this Warden offers, in a fixed order. Without `superlist`: a hosted service that does not offer Superlist. */
export const connectorIds = (superlist = true): readonly ConnectorId[] => superlist ? CONNECTOR_IDS : CONNECTOR_IDS.filter((id) => id !== "superlist");
export const isConnectorId = (value: string, superlist = true): value is ConnectorId => (connectorIds(superlist) as readonly string[]).includes(value);
export const CONNECTOR_NAME: Record<ConnectorId, string> = {
  gmail: "Gmail", "google-calendar": "Google Calendar", "google-drive": "Google Drive", notion: "Notion", granola: "Granola", superlist: "Superlist", whatsapp: "WhatsApp", beeper: "Beeper",
};

/** A connector, or a part of Warden itself. */
export type ServiceId = ConnectorId | "vault" | "label" | "rules" | "warden";
export const SERVICE_NAME: Record<ServiceId, string> = { ...CONNECTOR_NAME, vault: "Personal Vault", label: "Label", rules: "Rules", warden: "Warden" };
/** The services that the Activity filter offers. */
/** `superlist`: this Warden offers Superlist. The hosted service offers it only with HostedWebOptions.superlist. */
export const activityServices = (superlist = true): readonly ServiceId[] => [...connectorIds(superlist), "vault", "rules", "warden"];
export const isServiceId = (value: string): value is ServiceId => Object.hasOwn(SERVICE_NAME, value);

const SCHEME: Record<string, ServiceId> = {
  email: "gmail", gmail: "gmail", gcal: "google-calendar", gdrive: "google-drive", notion: "notion", granola: "granola", superlist: "superlist", whatsapp: "whatsapp", label: "label", vault: "vault", beeper: "beeper",
};
const REQUEST_ITEM: Record<string, ServiceId> = { "warden://request/calendar": "google-calendar", "warden://request/drive": "google-drive", "warden://request/gmail": "gmail", "warden://request/beeper": "beeper" };

/** The service of a resource URI. null: the URI does not say, such as a message query. */
export function serviceOf(resource: string): ServiceId | null {
  const scheme = /^([a-z]+):/.exec(resource)?.[1];
  return REQUEST_ITEM[resource] ?? (scheme && Object.hasOwn(SCHEME, scheme) ? SCHEME[scheme]! : null);
}

type RequestFacts = Partial<Pick<OwnerSummary, "operation" | "items">>;

/** The source of a message query. Only the item text names it, such as "Email query". */
const messageService = (text: string): ServiceId | null => /^email\b/i.test(text) ? "gmail" : /^whatsapp\b/i.test(text) ? "whatsapp" : null;

/** The service of a request. A message query with an unknown source belongs to Warden, never to a guessed service. */
export function serviceOfRequest({ items = [] }: RequestFacts): ServiceId {
  for (const item of items) {
    const found = serviceOf(item.resource) ?? (item.resource === "warden://request/messages" ? messageService(item.description) : null);
    if (found) return found;
  }
  // A vault item can have a plain key as its resource.
  return items.some((item) => !item.resource.includes(":")) || !items.length ? "vault" : "warden";
}

/** The service of an audit entry: its source, then its tool, then the resources of its items. */
export function serviceOfEntry(entry: AuditEntry): ServiceId {
  if (entry.rule) return "rules";
  const upstream = entry.tool_change?.upstream ?? entry.trust?.upstream;
  if (upstream) return upstream;
  for (const key of [entry.source, entry.tool.split("_")[0]]) {
    if (key && Object.hasOwn(SCHEME, key)) return SCHEME[key]!;
  }
  for (const item of entry.items) {
    const found = serviceOf(item.resource);
    if (found) return found;
  }
  // A generic item of Warden itself, such as the message query of an expired request, does not name its source.
  if (entry.items.length) return entry.items.every((item) => item.resource.startsWith("warden://")) ? "warden" : "vault";
  return entry.tool === "ask" || entry.tool === "request_data" ? "vault" : "warden";
}
