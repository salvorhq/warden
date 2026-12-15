#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { wardenHome } from "../dist/config.js";
import { savedToken } from "../dist/token-files.js";
import { FORM_EXPERIMENTS } from "../dist/mcp/form-experiments.js";

// An automatic protocol control. This cannot verify a client's visible UI.
let client;
try {
  const { values } = parseArgs({ options: { agent: { type: "string" } } });
  const home = wardenHome();
  const { publicOrigin } = JSON.parse(readFileSync(join(home, "funnel.json"), "utf8"));
  const url = new URL("/mcp", publicOrigin);
  if (url.protocol !== "https:") throw new Error("HTTPS is required.");
  const token = values.agent ? savedToken(values.agent).token : readFileSync(join(home, "funnel-token"), "utf8").trim();
  client = new Client({ name: "warden-experiment-control", version: "1" }, { capabilities: { elicitation: { form: {}, url: {} } } });
  client.setRequestHandler(ElicitRequestSchema, async req => {
    if (req.params.mode === "url") return { action: "accept" }; // No navigation or real authorization.
    return { action: "accept", content: Object.fromEntries(Object.entries(req.params.requestedSchema.properties).map(([key, field]) => [key,
      field.type === "boolean" ? true : ["integer", "number"].includes(field.type) ? 1 : "enum" in field ? field.enum[0] : "blue",
    ])) };
  });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  let catalog;
  for (let tries = 0; tries < 10; tries++) {
    catalog = (await client.callTool({ name: "list_form_experiments", arguments: {} })).structuredContent;
    if (catalog?.status !== "ready") throw new Error("Experiments are disabled.");
    if (catalog.standalone_sse) break;
    await delay(100);
  }
  console.log(JSON.stringify({ control: "SDK; no visible UI", credential: values.agent ?? "shared",
    negotiated_protocol: catalog.negotiated_protocol, standalone_sse: catalog.standalone_sse }));
  for (const { id } of FORM_EXPERIMENTS) {
    const result = (await client.callTool({
      name: id === "unannotated" ? "test_form_unannotated" : "test_form_experiment",
      arguments: id === "unannotated" ? {} : { case_id: id },
      ...(id === "progress" ? { _meta: { progressToken: "fictional-control" } } : {}),
    })).structuredContent;
    const expected = id === "native_question" ? result?.status === "native_handoff" && result.approval_evidence === false :
      result?.status === "response" && result.action === "accept" && result.valid_answer === true;
    if (!expected) throw new Error("An experiment failed.");
    console.log(JSON.stringify(result));
  }
} catch {
  console.error("The form control failed. Check the experiment deadline, service, and public connection.");
  process.exitCode = 1;
} finally { await client?.close().catch(() => {}); }
