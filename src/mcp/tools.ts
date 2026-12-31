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
import { z } from "zod";

// Shared by every context in one isolate (hosted plan v3, section 6.1). It is safe because each entry is built from code
// only: the key is a fixed tool name, and no build function reads a context, an agent, a rule or the config.
// test/handlers-mcp.test.ts proves that two tenants get their own tool answers through it.
// module-state-ok: tenant-independent schema objects, built from code only, never from tenant, agent or config values.
const schemas = new Map<string, unknown>();
// module-state-ok: a count of schema builds for tests and the benchmark. It holds no tenant value.
let built = 0;
// module-state-ok: a count of JSON Schema conversions for tests and the benchmark. It holds no tenant value.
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

/** The same, for a tool that refuses a field that it does not know. */
export function sharedStrict<S extends z.ZodRawShape>(key: string, build: () => S): z.ZodObject<S> {
  let schema = schemas.get(key);
  if (!schema) {
    built += 1;
    schemas.set(key, schema = z.strictObject(build()));
  }
  return schema as z.ZodObject<S>;
}

type JsonSchema = Tool["inputSchema"];
const EMPTY_OBJECT: JsonSchema = { type: "object", properties: {} };
// module-state-ok: the JSON Schema of each schema object above. Derived from code only, the same for every tenant.
const inputJson = new WeakMap<object, JsonSchema>();
// module-state-ok: the JSON Schema of each schema object above. Derived from code only, the same for every tenant.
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
 * `onCall` runs right before the handler of a tool, with the arguments that its schema checked and completed.
 */
export function trackTools(server: McpServer, onCall?: (name: string, args: Record<string, unknown>, extra: object) => void): { install(onList?: () => void): void; list(): Tool[]; warm(): Tool[] } {
  const tools: Array<[string, RegisteredTool]> = [];
  const register = server.registerTool.bind(server) as (...args: unknown[]) => RegisteredTool;
  (server as { registerTool: unknown }).registerTool = (name: string, config: unknown, handler: (...given: unknown[]) => unknown) => {
    // The SDK calls the handler with (args, extra), or with (extra) for a tool with no input schema.
    const tool = register(name, config, !onCall ? handler : (...given: unknown[]) => {
      onCall(name, given.length > 1 ? given[0] as Record<string, unknown> : {}, given.at(-1) as object);
      return handler(...given);
    });
    tools.push([name, tool]);
    return tool;
  };
  const list = () => tools.filter(([, tool]) => tool.enabled).map(([name, tool]) => listed(name, tool));
  // warm: also the tools that are disabled now, so no later session converts a schema.
  const warm = () => tools.map(([name, tool]) => listed(name, tool));
  // onList: the client gets the current list now.
  return { list, warm, install: (onList) => server.server.setRequestHandler(ListToolsRequestSchema, () => { onList?.(); return { tools: list() }; }) };
}

/** Counts for tests and the benchmark: schema objects built, and schema objects converted to JSON Schema. */
export function toolSchemaStats(): { built: number; converted: number } {
  return { built, converted };
}
