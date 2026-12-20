import { SourceUnavailableError, type MessageSource } from "./types.js";

/**
 * A WhatsApp source for a context without the reader (the hosted profile, plan section 4.3 item S2). It is never
 * available and every read fails closed. It reads nothing and keeps no state.
 */
export function unavailableMessageSource(): MessageSource {
  const fail = async (): Promise<never> => { throw new SourceUnavailableError("WhatsApp is not available in this Warden."); };
  return {
    name: "whatsapp",
    available: async () => false,
    listChats: fail,
    resolveChat: fail,
    search: fail,
    countMatches: fail,
    read: fail,
    since: fail,
  };
}
