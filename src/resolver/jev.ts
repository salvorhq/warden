import { ResolverUnavailableError, type PurposeFit, type ResourceMeta, type ResourceScore, type Resolver } from "../types.js";
import { classifyBody, classifyStatus, classifyThrown, type PurposeCheckReason, type PurposeCheckResult } from "./purpose-check.js";

export interface JevOptions {
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  subject: { name: string; aliases: string[] };
  fetchImpl?: typeof fetch;
  retryDelayMs?: number;
  /** Gets the result of each score() and checkPurpose() call, after the retry: ok, or one fixed reason. It cannot change a request. */
  onResult?: (result: PurposeCheckResult) => void;
}

/** How much of an error body Warden reads to find the reason, and how long it waits for that. */
const ERROR_BODY_BYTES = 16 * 1024;
const ERROR_BODY_MS = 1000;

type Noul = { type: "noul"; instructions: string };

/** Spec §6: two nouls per resource. Only descriptions go out, never values. */
export function buildJevRequest(
  opts: Pick<JevOptions, "model" | "subject">,
  input: { question: string; purpose: string },
  catalog: ResourceMeta[],
): { model: string; state: object; questions: Record<string, Noul> } {
  const questions: Record<string, Noul> = {};
  for (const m of catalog) {
    questions[`r_${m.key}`] = {
      type: "noul",
      instructions: `Does the request in state.question ask for, or clearly need, this information: "${m.description}"? state.subject lists the names of the person.`,
    };
    questions[`f_${m.key}`] = {
      type: "noul",
      instructions: `Is this information: "${m.description}" needed to do the task in state.purpose?`,
    };
  }
  return {
    model: opts.model,
    state: { question: input.question, purpose: input.purpose, subject: { name: opts.subject.name, aliases: opts.subject.aliases } },
    questions,
  };
}

const prob = (a: unknown): number | null => {
  if (!a || typeof a !== "object" || Array.isArray(a)) return null;
  const answer = a as { type?: unknown; noul?: unknown };
  const v = answer.noul;
  return answer.type === "noul" && typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1 ? v : null;
};

export function parseJevAnswers(body: unknown, catalog: ResourceMeta[]): ResourceScore[] {
  const b = body && typeof body === "object" && !Array.isArray(body)
    ? body as { answers?: unknown; model?: unknown } : null;
  const answers = b?.answers && typeof b.answers === "object" && !Array.isArray(b.answers)
    ? b.answers as Record<string, unknown> : {};
  const model = typeof b?.model === "string" ? b.model : undefined;
  return catalog.map((m) => ({
    resource: m.uri,
    relevance: prob(answers[`r_${m.key}`]),
    purposeFit: prob(answers[`f_${m.key}`]),
    ...(model ? { model } : {}),
  }));
}

/** Spec §7.3: one noul. Jev sees only the need (the query or the window) and the purpose. */
export function buildPurposeRequest(
  opts: Pick<JevOptions, "model">,
  input: { need: string; purpose: string },
): { model: string; state: object; questions: Record<string, Noul> } {
  return {
    model: opts.model,
    state: { need: input.need, purpose: input.purpose },
    questions: {
      f_messages: {
        type: "noul",
        instructions: "Does the task in state.purpose need the owner's private messages about state.need?",
      },
    },
  };
}

export function parsePurposeAnswer(body: unknown): PurposeFit {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body as { answers?: unknown; model?: unknown } : null;
  const answers = b?.answers && typeof b.answers === "object" && !Array.isArray(b.answers) ? b.answers as Record<string, unknown> : {};
  return { fit: prob(answers["f_messages"]), ...(typeof b?.model === "string" ? { model: b.model } : {}) };
}

/** The error object of a failed response, only to classify it. Undefined when the body is long, slow, broken or not JSON. */
async function readError(reader: ReadableStreamDefaultReader<Uint8Array>, ms: number): Promise<unknown> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  try {
    const decoder = new TextDecoder();
    let text = "";
    for (let size = 0; ;) {
      const part = await Promise.race([reader.read(), late]);
      if (!part) return undefined;
      if (part.done) break;
      size += part.value.byteLength;
      if (size > ERROR_BODY_BYTES) return undefined;
      text += decoder.decode(part.value, { stream: true });
    }
    return (JSON.parse(text) as { error?: unknown } | null)?.error;
  } catch { return undefined; } finally { clearTimeout(timer); }
}

/** Cancels the body after readError(). An error of the cancel goes to the caller. A body that broke during the read does not count. */
async function cancelRead(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try { await reader.cancel(); } catch (err) {
    const broke = await reader.closed.then(() => false, () => true);
    if (!broke) throw err;
  }
}

export class JevResolver implements Resolver {
  constructor(private readonly opts: JevOptions) {}

  async score(input: { question: string; purpose: string }, catalog: ResourceMeta[]): Promise<ResourceScore[]> {
    if (catalog.length === 0) return [];
    const body = await this.post(JSON.stringify(buildJevRequest(this.opts, input, catalog)), true);
    const scores = parseJevAnswers(body, catalog);
    // Each resource gets two questions. One missing or invalid answer hides a resource or turns an allow into an ask.
    this.report(() => classifyBody(body, scores.every((s) => s.relevance !== null && s.purposeFit !== null)));
    return scores;
  }

  async checkPurpose(input: { need: string; purpose: string }): Promise<PurposeFit> {
    const body = await this.post(JSON.stringify(buildPurposeRequest(this.opts, input)), true);
    const answer = parsePurposeAnswer(body);
    this.report(() => classifyBody(body, answer.fit !== null));
    return answer;
  }

  private report(result: () => PurposeCheckResult): void {
    if (!this.opts.onResult) return;
    try { this.opts.onResult(result()); } catch { /* The record of a check never changes the request. */ }
  }

  /** ask Jev a set of nouls about a state. Returns the probability of each question (null when invalid) and the model. */
  async nouls(state: object, questions: Record<string, string>): Promise<{ answers: Record<string, number | null>; model: string | null }> {
    const body = await this.post(JSON.stringify({
      model: this.opts.model, state,
      questions: Object.fromEntries(Object.entries(questions).map(([k, instructions]) => [k, { type: "noul", instructions }])),
    }));
    const b = body && typeof body === "object" && !Array.isArray(body) ? body as { answers?: unknown; model?: unknown } : null;
    const answers = b?.answers && typeof b.answers === "object" && !Array.isArray(b.answers) ? b.answers as Record<string, unknown> : {};
    return {
      answers: Object.fromEntries(Object.keys(questions).map((k) => [k, prob(answers[k])])),
      model: typeof b?.model === "string" ? b.model : null,
    };
  }

  /** One retry on network errors, 408, 429 and 5xx. Every other failure is ResolverUnavailableError. `reported`: the failure goes to onResult. */
  private async post(body: string, reported = false): Promise<unknown> {
    const failed = (reason: () => PurposeCheckReason) => { if (reported) this.report(() => ({ ok: false, reason: reason() })); };
    const doFetch = this.opts.fetchImpl ?? fetch;
    let lastError = "unknown";
    for (let attempt = 1; attempt <= 2; attempt++) {
      let res: Response;
      try {
        res = await doFetch(`${this.opts.baseUrl.replace(/\/$/, "")}/systemone`, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.opts.apiKey}`, "Content-Type": "application/json" },
          body,
          signal: AbortSignal.timeout(this.opts.timeoutMs),
        });
      } catch (err) {
        lastError = err instanceof Error ? err.name : "network error";
        if (attempt === 1) {
          await this.wait(null);
          continue;
        }
        failed(() => classifyThrown(err));
        throw new ResolverUnavailableError(`Jev request failed: ${lastError}`, { cause: err });
      }
      if (res.ok) {
        try {
          return await res.json();
        } catch (err) {
          failed(() => classifyThrown(err));
          throw new ResolverUnavailableError("Jev returned invalid JSON", { cause: err });
        }
      }
      lastError = `HTTP ${res.status}`;
      if (attempt === 1 && (res.status === 408 || res.status === 429 || res.status >= 500)) {
        try { await res.body?.cancel(); } catch (err) {
          failed(() => classifyStatus(res.status));
          throw err;
        }
        await this.wait(res.headers.get("retry-after"));
        continue;
      }
      if (reported && this.opts.onResult) {
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        let error: unknown;
        try {
          reader = res.body?.getReader();
          if (reader) {
            // A body that has already failed gives its own error here, as cancel() does. The caller must get that error.
            await Promise.race([reader.closed, Promise.resolve()]);
            error = await readError(reader, Math.min(this.opts.timeoutMs, ERROR_BODY_MS));
          }
        } finally { failed(() => classifyStatus(res.status, error)); }
        if (reader) await cancelRead(reader);
      } else await res.body?.cancel();
      break;
    }
    throw new ResolverUnavailableError(`Jev unavailable: ${lastError}`);
  }

  private wait(retryAfter: string | null): Promise<void> {
    const fromHeader = retryAfter ? Number(retryAfter) * 1000 : NaN;
    const ms = Number.isFinite(fromHeader) ? Math.max(0, Math.min(fromHeader, 2000)) : (this.opts.retryDelayMs ?? 500);
    return new Promise((r) => setTimeout(r, ms));
  }
}
