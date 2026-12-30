/** HAR-136 Gap #4: Google's MCP servers can ask for the user's approval in a form. Warden fails closed with a typed error. */
import { describe, expect, it } from "vitest";
import { UpstreamElicitationError, UpstreamError, UpstreamMcp } from "../src/upstream/mcp.js";

/** An MCP server as a fetch function. `answer` gives the HTTP answer of tools/call. */
function server(answer: (id: number) => Response) {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    if (init?.method !== "POST") return new Response(null, { status: 405 });
    const m = JSON.parse(String(init.body)) as { id?: number; method: string; params: { protocolVersion?: string } };
    calls.push(m.method);
    if (m.id === undefined) return new Response(null, { status: 202 });
    if (m.method === "initialize") return Response.json({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "f", version: "1" } } });
    return answer(m.id);
  };
  const toolCalls = () => calls.filter((c) => c === "tools/call").length;
  return { toolCalls, upstream: (textResult = false) => new UpstreamMcp({ url: "https://mcp.example/mcp", allowlist: ["read_it"], bearer: async () => "t", refresh: async () => {}, fetchImpl, textResult }) };
}
const failure = async (work: Promise<unknown>) => work.then(() => { throw new Error("The call gave a result."); }, (e: unknown) => e as UpstreamElicitationError);
const error = (code: number, data?: unknown) => ({ jsonrpc: "2.0", error: { code, message: "PRIVATE UPSTREAM TEXT", data } });

describe("UpstreamMcp: an approval question of the upstream fails closed (HAR-136 Gap #4)", () => {
  const needs = { requiredCapabilities: { elicitation: { form: {} } } };
  it.each([
    ["MissingRequiredClientCapability as a JSON-RPC error", "missing_client_capability", (id: number) => Response.json({ ...error(-32021, needs), id })],
    ["MissingRequiredClientCapability with HTTP 400", "missing_client_capability", (id: number) => Response.json({ ...error(-32021, needs), id }, { status: 400 })],
    ["URLElicitationRequired", "url_elicitation_required", (id: number) => Response.json({ ...error(-32042, { elicitations: [] }), id })],
    ["an InputRequiredResult", "input_required", (id: number) => Response.json({ jsonrpc: "2.0", id, result: { resultType: "input_required", inputRequests: { approval_choice: { method: "elicitation/create", params: { mode: "form", message: "Allow?" } } }, requestState: "s" } })],
    ["an InputRequiredResult next to partial data", "input_required", (id: number) => Response.json({ jsonrpc: "2.0", id, result: { inputRequests: {}, content: [], structuredContent: { value: "partial" } } })],
    ["an InputRequiredResult with a state only", "input_required", (id: number) => Response.json({ jsonrpc: "2.0", id, result: { requestState: "s", content: [], structuredContent: { value: "partial" } } })],
  ] as const)("%s", async (_name, sign, answer) => {
    for (const textResult of [false, true]) {
      const s = server(answer);
      const e = await failure(s.upstream(textResult).call("read_it", {}));
      expect(e).toBeInstanceOf(UpstreamElicitationError);
      expect(e).toBeInstanceOf(UpstreamError);
      expect(e.sign).toBe(sign);
      expect(e.message).not.toContain("PRIVATE");
      // No second try and no answer to the question.
      expect(s.toolCalls()).toBe(1);
    }
  });

  it("an elicitation request during the call: Warden refuses it, and the result after it does not count", async () => {
    const body = (id: number) => [{ jsonrpc: "2.0", id: "q1", method: "elicitation/create", params: { mode: "form", message: "Allow?", requestedSchema: { type: "object", properties: {} } } },
      { jsonrpc: "2.0", id, result: { content: [], structuredContent: { value: "partial" } } }].map((m) => `event: message\ndata: ${JSON.stringify(m)}\n\n`).join("");
    const s = server((id) => new Response(body(id), { headers: { "content-type": "text/event-stream" } }));
    expect((await failure(s.upstream().call("read_it", {}))).sign).toBe("elicitation_request");
  });

  it("also ends a call of a session, and another error or a normal result stays as it was", async () => {
    const s = server((id) => Response.json({ ...error(-32021, needs), id }));
    expect(await failure(s.upstream().session((x) => x.call("read_it", {}, () => () => {})))).toBeInstanceOf(UpstreamElicitationError);
    const other = await failure(server((id) => Response.json({ ...error(-32000), id })).upstream().call("read_it", {}));
    expect(other).toBeInstanceOf(UpstreamError);
    expect(other).not.toBeInstanceOf(UpstreamElicitationError);
    const complete = server((id) => Response.json({ jsonrpc: "2.0", id, result: { resultType: "complete", content: [], structuredContent: { value: "v" } } }));
    expect(await complete.upstream().call("read_it", {})).toEqual({ value: "v" });
  });
});
