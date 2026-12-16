/**
 * Tool schemas are built one time for the process, not one time for each MCP session (refactor plan, sections 2.8 and 5.4).
 *
 * Before this file, each session built every zod schema again, and each tools/list call converted every schema to
 * JSON Schema again. Now `shared()` keeps the first schema object of each tool, and the list handler keeps the JSON
 * Schema of each schema object. The objects are the ones that the SDK made before (its own `objectFromShape`), so the
 * validation of a call and the bytes of tools/list do not change. test/golden/tools-list.test.ts proves the bytes.
 */
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { normalizeObjectSchema, objectFromShape } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";

const schemas = new Map<string, unknown>();
let built = 0;
let converted = 0;

/**
 * The schema object of one tool. `key` is the tool name with ".in" or ".out". The first call builds the object.
 * Each later call returns the first object and does not run `build`.
 */
export function shared<S extends z.ZodRawShape>(key: string, build: () => S): z.ZodObject<S> {
  let schema = schemas.get(key);
  if (!schema) {
    built += 1;
    // The SDK calls this same function for a raw shape. The cast only keeps the field types for the tool handler.
    schemas.set(key, schema = objectFromShape(build() as never));
  }
  return schema as z.ZodObject<S>;
}

type JsonSchema = Tool["inputSchema"];
const EMPTY_OBJECT: JsonSchema = { type: "object", properties: {} };
const inputJson = new WeakMap<object, JsonSchema>();
const outputJson = new WeakMap<object, JsonSchema>();

function jsonOf(cache: WeakMap<object, JsonSchema>, schema: unknown, pipeStrategy: "input" | "output"): JsonSchema | undefined {
  if (!schema || typeof schema !== "object") return undefined;
  let json = cache.get(schema);
  if (!json) {
    const object = normalizeObjectSchema(schema as never);
    if (!object) return undefined;
    converted += 1;
    cache.set(schema, json = toJsonSchemaCompat(object, { strictUnions: true, pipeStrategy }) as JsonSchema);
  }
  return json;
}

/** One entry of tools/list. The fields and their order are those of the SDK handler (server/mcp.js, version 1.32.2). */
function listed(name: string, tool: RegisteredTool): Tool {
  const definition: Record<string, unknown> = {
    name,
    title: tool.title,
    description: tool.description,
    inputSchema: jsonOf(inputJson, tool.inputSchema, "input") ?? EMPTY_OBJECT,
    annotations: tool.annotations,
    execution: tool.execution,
    _meta: tool._meta,
  };
  const output = jsonOf(outputJson, tool.outputSchema, "output");
  if (output) definition.outputSchema = output;
  return definition as Tool;
}

/**
 * Call it before the first registerTool of a session server. It records each tool of the session in registration order.
 * The returned function replaces the tools/list handler of the SDK with one that reads the kept JSON Schemas.
 * A disabled tool is not in the list, as before.
 */
export function trackTools(server: McpServer): { install(): void; list(): Tool[]; warm(): Tool[] } {
  const tools: Array<[string, RegisteredTool]> = [];
  const register = server.registerTool.bind(server) as (...args: unknown[]) => RegisteredTool;
  (server as { registerTool: unknown }).registerTool = (name: string, ...rest: unknown[]) => {
    const tool = register(name, ...rest);
    tools.push([name, tool]);
    return tool;
  };
  const list = () => tools.filter(([, tool]) => tool.enabled).map(([name, tool]) => listed(name, tool));
  // warm: also the tools that are disabled now, so no later session converts a schema.
  const warm = () => tools.map(([name, tool]) => listed(name, tool));
  return { list, warm, install: () => server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: list() })) };
}

/** Counts for tests and the benchmark: schema objects built, and schema objects converted to JSON Schema. */
export function toolSchemaStats(): { built: number; converted: number } {
  return { built, converted };
}
