/**
 * The ID of a new calendar event. It is apart from the Calendar connector, because a rename of an agent (AgentStore.rename)
 * must know if the ID of a stored event comes from the agent ID of its request.
 */
import { createHash } from "node:crypto";
import { canonicalJson } from "./audit.js";

/**
 * Google event IDs use base32hex: 0-9 and a-v. The ID comes from the agent, the calendar and the event content.
 * So a repeat of the same call, also after a time-out on the rule path, finds the first event (409) and never adds a second one.
 * An `id` in `event` does not count.
 */
export const eventIdOf = (agent: string, calendar: string, event: object): string =>
  [...createHash("sha256").update(canonicalJson({ agent, calendar, event: { ...event, id: undefined } })).digest()].map((b) => "0123456789abcdefghijklmnopqrstuv"[b & 31]).join("");
/** The form of each ID that eventIdOf makes. */
export const WARDEN_EVENT_ID = /^[0-9a-v]{32}$/;
