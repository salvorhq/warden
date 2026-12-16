import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { shared } from "./tools.js";
import { EmptyResultSchema, ElicitResultSchema, type ElicitRequestFormParams } from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

export interface ProbeTransportInfo {
  requested_protocol: string;
  negotiated_protocol: string;
  standalone_sse: boolean;
}

export const FORM_EXPERIMENTS = [
  { id: "no_ping", group: "delivery", change: "Minimal text form without a preliminary ping. Run first after reconnection." },
  { id: "text", group: "schema", change: "Baseline: one required string field, with no title or description." },
  { id: "legacy_mode", group: "delivery", change: "Baseline with the mode field omitted on the wire." },
  { id: "boolean", group: "schema", change: "One bare boolean field." },
  { id: "enum", group: "schema", change: "One list of sample colors, without approval terms." },
  { id: "enum_names", group: "schema", change: "The color list with legacy enumNames labels." },
  { id: "defaults", group: "schema", change: "The color list with blue as a default." },
  { id: "optional", group: "schema", change: "The text field with no required array." },
  { id: "titled", group: "schema", change: "The text field with a title and a description." },
  { id: "multiple", group: "schema", change: "Text, integer, and boolean fields in one form." },
  { id: "approval_words", group: "wording", change: "The baseline field with approval wording in the message." },
  { id: "delayed", group: "timing", change: "The baseline form after a one-second delay." },
  { id: "two_steps", group: "timing", change: "Two baseline forms in sequence. Stop if the first is not accepted." },
  { id: "get_stream", group: "delivery", change: "The baseline form through an open GET SSE stream instead of the tool POST stream." },
  { id: "progress", group: "delivery", change: "The baseline after a progress notification, if the call includes a progress token." },
  { id: "url", group: "capability", change: "A URL-mode prompt for https://example.com, if the client declares URL support." },
  { id: "unannotated", group: "tool", change: "Baseline via test_form_unannotated, which omits tool annotations." },
  { id: "native_question", group: "control", change: "Ask the bot to use its own question form. This is not MCP elicitation or trusted approval." },
] as const;
type CaseId = typeof FORM_EXPERIMENTS[number]["id"];
const caseIds = FORM_EXPERIMENTS.map(c => c.id) as [CaseId, ...CaseId[]];
type Scalar = string | number | boolean;
const description = "Fictional UI test only. No data or permission changes. Use sample answers. " +
  "Wait for the owner if a form appears. Never infer visible UI from a tool response.";

function form(id: CaseId): ElicitRequestFormParams {
  const color = { type: "string" as const, enum: ["blue", "green", "orange"] };
  const field = id === "boolean" ? { type: "boolean" as const } :
    id === "enum" ? color : id === "enum_names" ? { ...color, enumNames: ["Blue", "Green", "Orange"] } :
    id === "defaults" ? { ...color, default: "blue" } :
    id === "titled" ? { type: "string" as const, title: "Sample color", description: "Enter blue for this fictional test." } :
    { type: "string" as const };
  return {
    ...(id === "legacy_mode" ? {} : { mode: "form" as const }),
    message: id === "approval_words" ? "Approve this fictional test. No private data or permission will change." :
      "Complete this fictional test form. Use sample answers only. No data or permissions change.",
    requestedSchema: {
      type: "object",
      properties: id === "multiple" ? { answer: field, count: { type: "integer", minimum: 1, maximum: 3 }, confirmed: { type: "boolean" } } : { answer: field },
      ...(id === "optional" ? {} : { required: id === "multiple" ? ["answer", "count", "confirmed"] : ["answer"] }),
    },
  };
}

// The experiment module has no database, resolver, or authority to grant access.
export function registerFormExperiments(server: McpServer, options: {
  until?: string;
  waitMs: number;
  signalFor: (signal: AbortSignal) => AbortSignal;
  isAuthorized?: () => boolean;
  transportInfo?: () => ProbeTransportInfo;
}): void {
  const deadline = options.until ? Date.parse(options.until) : 0;
  if (!Number.isFinite(deadline) || deadline <= Date.now()) return;
  const active = () => Date.now() < deadline && (!options.isAuthorized || options.isAuthorized());
  const envelope = (result: Record<string, unknown>) => ({
    content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result,
  });
  const info = () => ({
    declared_form_support: Boolean(server.server.getClientCapabilities()?.elicitation?.form),
    declared_url_support: Boolean(server.server.getClientCapabilities()?.elicitation?.url),
    ...(options.transportInfo?.() ?? {}),
  });
  server.registerTool("list_form_experiments", {
    description: "List Warden's fictional form experiments. " + description,
    inputSchema: shared("list_form_experiments.in", () => ({})), annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async () => envelope(active() ? {
    status: "ready", expires_at: options.until, ...info(),
    instructions: "Run one case at a time. Start with no_ping after reconnection. " +
      "Call test_form_experiment with case_id. Use test_form_unannotated for unannotated. " +
      "Record each result and ask the owner which UI appeared. A skipped case is not a failed form. " +
      "For native_question, use your own question tool if available; report if it is unavailable.",
    cases: FORM_EXPERIMENTS,
  } : { status: "disabled" }));

  type Extra = { signal: AbortSignal; requestId: string | number; _meta?: { progressToken?: string | number } };
  let busy = false;
  const run = async (id: CaseId, extra: Extra) => {
    const started = Date.now();
    const probeId = randomUUID();
    const facts = info();
    let streamWaitMs = 0;
    const report = (status: string, fields: Record<string, Scalar> = {}) => {
      const result = { probe_id: probeId, case_id: id, status, elapsed_ms: Date.now() - started, ...facts,
        ...(id === "get_stream" ? { stream_wait_ms: streamWaitMs } : {}), ...fields };
      try { console.error("[warden] form_experiment: " + JSON.stringify(result)); } catch { /* Diagnostic only. */ }
      return envelope(result);
    };
    if (!active()) return report("disabled");
    if (busy) return report("busy");
    if (id === "native_question") return envelope({
      ...report("native_handoff").structuredContent,
      question: "Which sample color should this fictional test use?", choices: ["Blue", "Green", "Orange"],
      instruction: "Use your native question or form tool to ask the owner. Wait for the answer. " +
        "If no such tool exists, report unavailable. Then report whether you used a native tool or plain chat. " +
        "This tests UI only. It cannot authorize Warden data.",
      approval_evidence: false,
    });
    if (id === "url" ? !facts.declared_url_support : !facts.declared_form_support) return report("unsupported");
    if (id === "progress" && extra._meta?.progressToken === undefined) return report("skipped", { reason: "no_progress_token" });
    busy = true;
    const signal = options.signalFor(extra.signal);
    const end = Math.min(deadline, started + Math.min(options.waitMs, 45_000));
    const remaining = () => Math.max(1, end - Date.now());
    let stage = "ping";
    let completed = 0;
    try {
      if (id !== "no_ping") await server.server.request({ method: "ping" }, EmptyResultSchema, {
        timeout: Math.min(3000, remaining()), signal, relatedRequestId: extra.requestId,
      });
      if (id === "get_stream") {
        stage = "get_stream";
        const waitStarted = Date.now();
        const waitEnd = Math.min(end, waitStarted + 2000);
        facts.standalone_sse = options.transportInfo?.().standalone_sse ?? false;
        while (!facts.standalone_sse && Date.now() < waitEnd && active()) {
          await delay(Math.max(1, Math.min(50, waitEnd - Date.now())), undefined, { signal });
          facts.standalone_sse = options.transportInfo?.().standalone_sse ?? false;
        }
        streamWaitMs = Date.now() - waitStarted;
        if (!active()) return report("disabled");
        if (Date.now() >= end) return report("timeout", { stage, completed_steps: completed });
        if (!facts.standalone_sse) return report("skipped", { reason: "no_standalone_sse" });
      }
      if (id === "delayed") {
        stage = "delay";
        await delay(Math.min(1000, remaining()), undefined, { signal });
      }
      if (id === "progress") await server.server.notification({ method: "notifications/progress", params: {
        progressToken: extra._meta!.progressToken!, progress: 1, total: 2, message: "The fictional form is next.",
      } }, { relatedRequestId: extra.requestId });
      for (let step = 1; step <= (id === "two_steps" ? 2 : 1); step++) {
        if (!active()) return report("disabled");
        if (Date.now() >= end) return report("timeout", { stage, completed_steps: completed });
        stage = "form";
        const requestOptions = { timeout: remaining(), signal,
          ...(id === "get_stream" ? {} : { relatedRequestId: extra.requestId }) };
        // Raw request is intentional: elicitInput adds mode:'form', hiding this legacy wire test.
        const result = id === "legacy_mode" ? await server.server.request({ method: "elicitation/create", params: form(id) }, ElicitResultSchema, requestOptions) :
          id === "url" ? await server.server.elicitInput({ mode: "url", elicitationId: probeId,
            url: "https://example.com", message: "Fictional URL prompt test. Open the example page if you choose. No sign-in is needed." }, requestOptions) :
            await server.server.elicitInput(form(id), requestOptions);
        if (!active()) return report("disabled");
        completed++;
        // Log actions and counts only. Text input and extra response fields never leave this function.
        if (result.action !== "accept") return report("response", { action: result.action, completed_steps: completed });
        if (id !== "url") {
          const fields = form(id).requestedSchema.required ?? [];
          if (fields.some(key => result.content?.[key] === undefined) ||
              (id === "legacy_mode" && typeof result.content?.answer !== "string")) {
            return report("response", { action: "accept", valid_answer: false, completed_steps: completed });
          }
        }
      }
      return report("response", { action: "accept", valid_answer: true, completed_steps: completed });
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      return report(signal.aborted ? "cancelled" : code === -32001 ? "timeout" : "error", {
        stage, completed_steps: completed, ...(typeof code === "number" && Number.isSafeInteger(code) ? { code } : {}),
      });
    } finally { busy = false; }
  };
  server.registerTool("test_form_experiment", {
    description: "Run one case from list_form_experiments. " + description,
    inputSchema: shared("test_form_experiment.in", () => ({ case_id: z.enum(caseIds.filter(id => id !== "unannotated") as [CaseId, ...CaseId[]]) })),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ case_id }, extra) => run(case_id, extra));
  server.registerTool("test_form_unannotated", {
    description: "Run the baseline text form with no tool annotations. " + description, inputSchema: shared("test_form_unannotated.in", () => ({})),
  }, async (_args, extra) => run("unannotated", extra));
}
