import { untilAborted, type ReadOptions } from "./wait.js";
import { SourceUnavailableError } from "../messages/types.js";
import { UpstreamElicitationError, UpstreamError, UpstreamMcp, UpstreamToolNotFoundError } from "../upstream/mcp.js";

/** The MCP client of this Google service only reads. The request was never sent, so Google changed nothing. */
export class UnsupportedWriteError extends SourceUnavailableError {
  constructor(service: string, readonly operation: string) {
    super(`${service}: "${operation}" is not supported through Google MCP. This client only reads.`);
    this.name = "UnsupportedWriteError";
  }
}
/** The answer of a tool is over the limit of the caller. Warden stopped the read. */
export class ResponseTooLargeError extends SourceUnavailableError {
  constructor(service: string) { super(`${service} MCP gave an answer over the limit.`); this.name = "ResponseTooLargeError"; }
}

export interface GoogleMcpOptions {
  url: string;
  account: string;
  /** The address of the account. The MCP answers name the owner by address and have no "me" field. */
  address: string;
  bearer: (o?: ReadOptions) => Promise<string>;
  refresh: () => Promise<void>;
  /** The one transport for Google requests of the hosted context. Required: this class has no default. */
  fetchImpl: typeof fetch;
}
interface Service<T extends string> { name: string; allowlist: readonly T[]; timeoutMs: number; scopeError: (account: string) => Error }

const SCOPE_REFUSED = /ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficientPermissions|insufficient_scope/;
function chain(error: unknown): unknown[] {
  const out: unknown[] = [];
  for (let next = error; next && !out.includes(next); next = (next as Error).cause) out.push(next);
  return out;
}

/**
 * Read calls to one Google Workspace MCP server. Each call has its own MCP session and one token. The errors have the
 * same meaning as in the REST classes: the error of the token port as it is, a missing scope, or SourceUnavailableError.
 */
export class GoogleMcpReader<T extends string> {
  constructor(private readonly o: GoogleMcpOptions, private readonly service: Service<T>) {}

  /** `target`: the ID that the call names. null: Google says with a typed error that this ID does not exist. */
  async call(tool: T, args: Record<string, unknown>, o: { target?: string; read?: ReadOptions; maxResponseBytes?: number } = {}): Promise<Record<string, unknown> | null> {
    const { name } = this.service;
    const stop = o.read?.signal;
    if (stop?.aborted) throw new SourceUnavailableError(`${name} MCP: the read was stopped.`);
    let token: Promise<string> | undefined;
    let tokenError: { error: unknown } | undefined;
    let scopeRefused = false;
    const over = new AbortController();
    const ended = stop ? AbortSignal.any([over.signal, stop]) : over.signal;
    const upstream = new UpstreamMcp({ url: this.o.url, allowlist: this.service.allowlist, timeoutMs: this.service.timeoutMs, signal: ended,
      bearer: () => token ??= untilAborted(this.o.bearer(o.read), stop).catch((error: unknown) => { tokenError = { error }; throw error; }),
      refresh: async () => {
        // A display read makes no token maintenance: no refresh after a 401.
        if (o.read?.readOnly) throw new SourceUnavailableError(`${name} HTTP 401`, { status: 401 });
        token = undefined;
        await this.o.refresh().catch((error: unknown) => { tokenError = { error }; throw error; });
      },
      fetchImpl: async (url, init) => {
        const response = await this.o.fetchImpl(url, { ...init, signal: init?.signal ? AbortSignal.any([ended, init.signal]) : ended });
        if (response.status === 403 && SCOPE_REFUSED.test(response.headers.get("www-authenticate") ?? "")) scopeRefused = true;
        return o.maxResponseBytes === undefined ? response : limited(response, o.maxResponseBytes, () => over.abort());
      } });
    try { return await untilAborted(upstream.call(tool, args), ended); }
    catch (error) {
      if (over.signal.aborted) throw new ResponseTooLargeError(name);
      if (tokenError) throw tokenError.error;
      if (error instanceof SourceUnavailableError) throw error;
      if (error instanceof UpstreamToolNotFoundError && o.target !== undefined && names(error, o.target)) return null;
      if (error instanceof UpstreamElicitationError) throw new SourceUnavailableError(`${name} MCP asks for an approval that Warden cannot give.`, { cause: error });
      const status = error instanceof UpstreamError ? error.status : undefined;
      if (status === 403 && (scopeRefused || chain(error).some((e) => e instanceof Error && SCOPE_REFUSED.test(e.message)))) throw this.service.scopeError(this.o.account);
      throw new SourceUnavailableError(status === undefined ? `${name} MCP failure` : `${name} MCP HTTP ${status}`, { cause: error, ...(status === undefined ? {} : { status }) });
    }
  }
}

/** The typed "not found" is about this ID: it names no resource, or it names this one. */
const names = (error: UpstreamToolNotFoundError, target: string): boolean =>
  !error.resourceInfo || error.resourceInfo.resourceName.split("/").at(-1) === target;

/** The response with a body that stops at `max` bytes. `over` runs once when the body is larger. */
function limited(response: Response, max: number, over: () => void): Response {
  if (!response.ok || !response.body) return response;
  let total = 0;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total <= max) { controller.enqueue(chunk); return; }
      over();
      controller.error(new Error("The answer is over the limit."));
    },
  }));
  const headers = new Headers(response.headers);
  // The body is decoded already.
  for (const name of ["content-encoding", "content-length"]) headers.delete(name);
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}
