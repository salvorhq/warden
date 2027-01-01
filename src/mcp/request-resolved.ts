/**
 * The notification that a request has an answer (HAR-144). It is a method of Warden, not a log message, because a client can turn log messages
 * off with its log level. MCP clients ignore a method that they do not know. The params are `{ request_id, status }` and nothing else.
 */
export const REQUEST_RESOLVED = "notifications/warden/request_resolved";
