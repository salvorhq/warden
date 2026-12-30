/**
 * Why a call to the purpose checker failed, as one word of a fixed list. The provider's message and metadata are read
 * here only to pick the word. No text of the provider leaves this file: no body, header, model name, error or cause.
 * This file imports no Node module, because the hosted graph reaches it through src/web/overview-page.ts.
 */

/** The words for the owner. Each one completes "The purpose check is failing: ...". */
export const PURPOSE_CHECK_WORDS = Object.freeze({
  key_expired: "the OpenRouter API key expired",
  key_invalid: "the OpenRouter API key is missing or not valid",
  out_of_credit: "the OpenRouter account or API key is out of credit or reached a budget limit",
  rate_limited: "OpenRouter limits the number of requests",
  model_unavailable: "the checker model is not available",
  timeout: "the checker did not answer in time",
  network_error: "Warden could not reach OpenRouter",
  request_refused: "OpenRouter refused the request",
  bad_response: "the checker gave an answer that Warden cannot use",
});
export type PurposeCheckReason = keyof typeof PURPOSE_CHECK_WORDS;

/** The result of one check, after the retry. It carries nothing else. */
export type PurposeCheckResult = { ok: true } | { ok: false; reason: PurposeCheckReason };

/** The latest result. `failing_since` is the first failure after the last success. */
export type PurposeCheckState =
  | { version: 1; status: "ok"; checked_at: string }
  | { version: 1; status: "failing"; reason: PurposeCheckReason; checked_at: string; failing_since: string };

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** The documented values of error.metadata.limit_source for a spent credit, key limit or budget. The rate limits are not here. */
const SPENT = /^openrouter_(credits|in_flight_budget|key_limit|guardrail_budget|workspace_budget)$/;
const SPENT_WORDS = /\b(budget|credit|key) limit\b|\b(insufficient|out of|not enough) credits?\b/i;
const MODEL_WORDS = /\b(not a valid|invalid|unknown) model\b|\bmodel\b.{0,120}\b(not found|does not exist|not available|unavailable|no longer available)\b/i;

/**
 * The reason for an HTTP status that is not a success. `error` is the provider's error object from a 200 body. For a real
 * HTTP error, Warden does not read the body, and `error.message` is the WWW-Authenticate header.
 */
export function classifyStatus(status: number, error?: unknown): PurposeCheckReason {
  const fields = record(error);
  const message = typeof fields?.message === "string" ? fields.message.slice(0, 2000) : "";
  const limit = record(fields?.metadata)?.limit_source;
  if (status === 401) return /\bexpired\b/i.test(message) ? "key_expired" : "key_invalid";
  if (status === 402) return "out_of_credit";
  if (status === 403 && ((typeof limit === "string" && SPENT.test(limit)) || SPENT_WORDS.test(message))) return "out_of_credit";
  if (status === 408 || status === 504) return "timeout";
  if (status === 429) return "rate_limited";
  if (status === 404 || status >= 500) return "model_unavailable";
  if ((status === 400 || status === 403) && MODEL_WORDS.test(message)) return "model_unavailable";
  return "request_refused";
}

/**
 * The result for a body that came with a success status. A provider error in the body goes first, also next to answers.
 * `complete` is true when each question has a valid answer.
 */
export function classifyBody(body: unknown, complete: boolean): PurposeCheckResult {
  const error = record(body)?.error;
  if (error !== undefined && error !== null) {
    const code = record(error)?.code;
    const known = typeof code === "number" && Number.isInteger(code) && code >= 400 && code <= 599;
    return { ok: false, reason: known ? classifyStatus(code, error) : "bad_response" };
  }
  return complete ? { ok: true } : { ok: false, reason: "bad_response" };
}

/** The reason for an error of fetch or of the body read. Only the name of the error counts. Its message can hold a header. */
export function classifyThrown(error: unknown): PurposeCheckReason {
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") return "timeout";
  return name === "SyntaxError" ? "bad_response" : "network_error";
}

const isTime = (value: unknown): value is string => {
  const t = typeof value === "string" ? Date.parse(value) : NaN;
  return !Number.isNaN(t) && new Date(t).toISOString() === value;
};

/** Reads a stored state. Anything that Warden does not write itself gives null: another field, reason, version or time. */
export function parsePurposeCheck(value: unknown): PurposeCheckState | null {
  const s = record(value);
  if (!s || s.version !== 1 || !isTime(s.checked_at)) return null;
  const fields = Object.keys(s).length;
  if (s.status === "ok") return fields === 3 ? { version: 1, status: "ok", checked_at: s.checked_at } : null;
  if (s.status !== "failing" || fields !== 5 || !isTime(s.failing_since)) return null;
  if (typeof s.reason !== "string" || !Object.hasOwn(PURPOSE_CHECK_WORDS, s.reason)) return null;
  return { version: 1, status: "failing", reason: s.reason as PurposeCheckReason, checked_at: s.checked_at, failing_since: s.failing_since };
}
