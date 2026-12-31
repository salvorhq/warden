import { canonicalJson } from "../audit.js";

const normalized = (value: unknown): unknown => {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map(normalized);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null && v !== undefined).map(([key, v]) => [key, normalized(v)]));
};

/**
 * The tool and the arguments of one call as the agent gave them, for the reuse of a waiting read (Call.ask). The raw words count: "7d" is the
 * same as an earlier "7d", also when its time is another one now. The purpose counts apart (Call.ask), and the task ID does not count.
 * undefined: the call has no valid form. It goes into a hash only, never into a log.
 */
export function readIdentityOf(params: unknown): string | undefined {
  const { name, arguments: args = {} } = (params ?? {}) as { name?: unknown; arguments?: unknown };
  if (typeof name !== "string" || args === null || typeof args !== "object" || Array.isArray(args)) return undefined;
  const { purpose: _purpose, task_id: _task, ...rest } = args as Record<string, unknown>;
  return canonicalJson([name, normalized(rest)]);
}
