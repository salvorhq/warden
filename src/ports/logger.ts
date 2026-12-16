/**
 * The Logger port (refactor plan, sections 3.5 and 3.8). A log line is an event name and typed fields.
 * It never takes content: no message body, no question, no purpose text, no token, no vault value.
 * A field is a short fact about the event, such as a count, a file kind, a mode or a status word.
 */
export type LogValue = string | number | boolean | null;
export type LogFields = Readonly<Record<string, LogValue>>;

export interface Logger {
  /** `name` uses lower-case words with "_" or ".", such as "secret_file_mode". A logger never throws. */
  event(name: string, fields?: LogFields): void;
}

const NAME = /^[a-z][a-z0-9_.]{0,63}$/;
const MAX_TEXT = 200;

/** One printable line. A text value is cut to 200 characters and loses its control characters. */
export function formatEvent(name: string, fields: LogFields = {}): string {
  const safeName = NAME.test(name) ? name : "invalid_event_name";
  const parts = Object.entries(fields).map(([key, value]) => {
    const text = typeof value === "string" ? JSON.stringify(value.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, MAX_TEXT)) : String(value);
    return `${key.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 40)}=${text}`;
  });
  return [safeName, ...parts].join(" ");
}

/** The local logger: one line per event on stderr, with the prefix that Warden lines have today. */
export function stderrLogger(prefix = "warden", write: (line: string) => void = (line) => console.error(line)): Logger {
  return {
    event(name, fields) {
      try { write(`[${prefix}] ${formatEvent(name, fields)}`); } catch { /* A log line must not change a request. */ }
    },
  };
}

export const silentLogger: Logger = { event() {} };

/** Tests read the events back. */
export function memoryLogger(): Logger & { events: Array<{ name: string; fields: LogFields }> } {
  const events: Array<{ name: string; fields: LogFields }> = [];
  return { events, event: (name, fields = {}) => { events.push({ name, fields }); } };
}
