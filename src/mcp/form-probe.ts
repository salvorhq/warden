import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { shared } from "./tools.js";
import { EmptyResultSchema, type ElicitRequestFormParams } from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";

const variants = ["boolean", "enum", "oneof"] as const;
type Variant = typeof variants[number];
const choices = ["allow_once", "deny"] as const;

function form(variant: Variant): ElicitRequestFormParams {
  const common = { title: "Fictional approval test", description: "This answer grants no access to data." };
  const field = variant === "boolean" ? { ...common, type: "boolean" as const } : variant === "enum" ? {
    ...common, type: "string" as const, enum: [...choices],
  } : {
    ...common, type: "string" as const, oneOf: [
      { const: "allow_once", title: "Allow once" },
      { const: "deny", title: "Deny" },
    ],
  };
  return {
    mode: "form",
    message: "Warden form test. Please answer this fictional prompt. No private data or permission will change.",
    requestedSchema: { type: "object", properties: { decision: field }, required: ["decision"] },
  };
}

// No App, database, resolver, or owner queue is available to this diagnostic.
export function registerFormProbe(server: McpServer, options: {
  until?: string;
  waitMs: number;
  signalFor: (signal: AbortSignal) => AbortSignal;
  isAuthorized?: () => boolean;
}): void {
  const deadline = options.until ? Date.parse(options.until) : 0;
  if (!Number.isFinite(deadline) || deadline <= Date.now()) return;
  server.registerTool("test_approval_form", {
    description: "Test an MCP form with fictional choices. Call only when the owner requests this test. " +
      "Use boolean first, then enum, then oneof, one call at a time. Wait for the owner to answer each form. " +
      "This tool grants no access and changes no permissions. Report its result; do not infer that a form was visible.",
    inputSchema: shared("test_approval_form.in", () => ({ variant: z.enum(variants).default("boolean") })),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ variant }, extra) => {
    const started = Date.now();
    const probeId = randomUUID();
    const supported = Boolean(server.server.getClientCapabilities()?.elicitation?.form);
    const reply = (status: string, fields: Record<string, string | number | boolean> = {}) => {
      const result = { probe_id: probeId, variant, declared_form_support: supported,
        status, elapsed_ms: Date.now() - started, ...fields };
      // Never log raw form content, client strings, protocol IDs, or exception text.
      try { console.error("[warden] form_probe: " + JSON.stringify(result)); } catch { /* Diagnostic only. */ }
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
    };
    if (Date.now() >= deadline) return reply("disabled");
    if (options.isAuthorized && !options.isAuthorized()) return reply("unauthorized");
    if (!supported) return reply("unsupported");
    const signal = options.signalFor(extra.signal);
    const end = Math.min(deadline, started + options.waitMs);
    let stage = "ping";
    try {
      // Match the form cannot be request id 0, which the SDK cannot cancel.
      await server.server.request({ method: "ping" }, EmptyResultSchema, {
        timeout: Math.max(1, Math.min(3000, end - Date.now())), signal, relatedRequestId: extra.requestId,
      });
      if (Date.now() >= end) return reply("timeout", { stage });
      stage = "form";
      const result = await server.server.elicitInput(form(variant), {
        timeout: end - Date.now(), signal, relatedRequestId: extra.requestId,
      });
      if (options.isAuthorized && !options.isAuthorized()) return reply("unauthorized");
      if (Date.now() >= deadline) return reply("disabled");
      if (result.action !== "accept") return reply("response", { action: result.action });
      const answer = result.content?.decision;
      const valid = variant === "boolean" ? typeof answer === "boolean" :
        typeof answer === "string" && choices.includes(answer as typeof choices[number]);
      // Only the fixed choices or a boolean can reach the result and the log.
      return reply("response", { action: "accept", valid_answer: valid,
        ...(valid ? { answer: answer as string | boolean } : {}) });
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      return reply(signal.aborted ? "cancelled" : code === -32001 ? "timeout" : "error", {
        stage, ...(typeof code === "number" && Number.isSafeInteger(code) ? { code } : {}),
      });
    }
  });
}
