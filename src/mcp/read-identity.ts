import { canonicalJson } from "../audit.js";

const normalized = (value: unknown): unknown => {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map(normalized);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null && v !== undefined).map(([key, v]) => [key, normalized(v)]));
};

/**
 * The tool and the arguments of one call, for the reuse of a waiting read (Call.ask). `args` is what the schema of the tool gave, so an absent
 * limit is the same as its default. The words of a time still count: "7d" is the same as an earlier "7d", also when its time is another one now.
 * The purpose counts apart (Call.ask), and the task ID does not count. It goes into a hash only, never into a log.
 */
export function readIdentityOf(name: string, args: Record<string, unknown>): string {
  const { purpose: _purpose, task_id: _task, ...rest } = args;
  return canonicalJson([name, normalized(rest)]);
}
