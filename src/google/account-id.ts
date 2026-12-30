/** The ID that Warden gives to a connected Google account. Gmail, Calendar and Drive use the same accounts. */
export const ACCOUNT_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** The command that connects an account. The address and the ID are required. */
export const GOOGLE_CONNECT = "warden google connect <address> --id <id>";
