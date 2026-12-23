/** The services of the owner pages, and the service that a request, a rule or an audit entry is about. */
import type { OwnerSummary } from "../application/connector.js";
import type { AuditEntry } from "../audit.js";

/** the connectors that Warden supports, in a fixed order. The ids are also the /rules?connector= values. */
export const CONNECTOR_IDS = ["gmail", "google-calendar", "google-drive", "notion", "granola", "whatsapp"] as const;
export type ConnectorId = typeof CONNECTOR_IDS[number];
export const isConnectorId = (value: string): value is ConnectorId => (CONNECTOR_IDS as readonly string[]).includes(value);
export const CONNECTOR_NAME: Record<ConnectorId, string> = {
  gmail: "Gmail", "google-calendar": "Google Calendar", "google-drive": "Google Drive", notion: "Notion", granola: "Granola", whatsapp: "WhatsApp",
};

/** A connector, or a part of Warden itself. */
export type ServiceId = ConnectorId | "vault" | "label" | "rules" | "warden";
export const SERVICE_NAME: Record<ServiceId, string> = { ...CONNECTOR_NAME, vault: "Personal Vault", label: "Label", rules: "Rules", warden: "Warden" };
/** The services that the Activity filter offers. */
export const ACTIVITY_SERVICES: readonly ServiceId[] = [...CONNECTOR_IDS, "vault", "rules", "warden"];
export const isServiceId = (value: string): value is ServiceId => Object.hasOwn(SERVICE_NAME, value);

const SCHEME: Record<string, ServiceId> = {
  email: "gmail", gcal: "google-calendar", gdrive: "google-drive", notion: "notion", granola: "granola", whatsapp: "whatsapp", label: "label", vault: "vault",
};
const REQUEST_ITEM: Record<string, ServiceId> = { "warden://request/calendar": "google-calendar", "warden://request/drive": "google-drive" };

/** The service of a resource URI. null: the URI does not say, such as a message query. */
export function serviceOf(resource: string): ServiceId | null {
  const scheme = /^([a-z]+):/.exec(resource)?.[1];
  return REQUEST_ITEM[resource] ?? (scheme && Object.hasOwn(SCHEME, scheme) ? SCHEME[scheme]! : null);
}

type RequestFacts = Partial<Pick<OwnerSummary, "operation" | "items">>;

/** The service of a request. A message query names its source only in the item text, such as "Email query". */
export function serviceOfRequest({ items = [] }: RequestFacts): ServiceId {
  for (const item of items) {
    const found = serviceOf(item.resource);
    if (found) return found;
    if (item.resource === "warden://request/messages") return /^email/i.test(item.description) ? "gmail" : "whatsapp";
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
  return entry.items.length || entry.tool === "ask" || entry.tool === "request_data" ? "vault" : "warden";
}
