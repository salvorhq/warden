import type { AuditLog } from "../audit.js";
import type { SuperlistCredentialSource } from "../ports/connector-credentials.js";
import { compareFingerprint, NotSentError, sameFingerprint, UpstreamError, type Fingerprint, type UpstreamMcp, type UpstreamOptions, type UpstreamSession } from "../upstream/mcp.js";
import { autoAcceptable, toolChangeEntry } from "../upstream/trust.js";
import { SUPERLIST_ALLOWLIST, SUPERLIST_TOOLS, upstreamArgs } from "./mapping.js";
import { parseCreated, parseInbox, parseList, parseLists, parseSearch, parseTask, SuperlistFormatError, SuperlistRefusedError, type ListDetail } from "./parse.js";
import { SuperlistConnectionError } from "./provider.js";
import type { CreateCall, SuperlistCall } from "./types.js";

export class SuperlistBlockedError extends Error { constructor(m: string) { super(m); this.name = "SuperlistBlockedError"; } }
/** The tool check failed before the task was sent. Superlist made no change. `cause` is the first error. */
export class SuperlistToolCheckError extends Error {
  constructor(cause: unknown) { super("The Superlist tool check failed before the task was sent.", { cause }); this.name = "SuperlistToolCheckError"; }
}
/** Warden got no access token for a request, so it did not send that request. `cause` is the first error. */
class SuperlistTokenError extends Error {
  constructor(cause: unknown) { super("Warden has no Superlist access token for this operation.", { cause }); this.name = "SuperlistTokenError"; }
}
const tokenError = (error: unknown): SuperlistTokenError | null =>
  error instanceof SuperlistTokenError ? error : error instanceof UpstreamError && error.cause instanceof SuperlistTokenError ? error.cause : null;
/** The first error behind the two wrappers of this file. */
export const reasonOf = (error: unknown): unknown =>
  error instanceof SuperlistToolCheckError ? reasonOf(error.cause) : tokenError(error)?.cause ?? error;
/**
 * Proof that Superlist made no task: a 429, a failed tool check before the send, no access token for the send, a transport that
 * did not send it, or a clear refusal.
 * A send happens again only after a 401 or a 429, so a missing token for the second send is proof too.
 */
export const refusedCreate = (error: unknown): boolean =>
  (error instanceof UpstreamError && error.status === 429) || error instanceof SuperlistToolCheckError || error instanceof SuperlistRefusedError || error instanceof NotSentError || tokenError(error) !== null;

/** The lists above a list are at most this deep. A deeper chain, or a loop, counts as unknown. */
const MAX_DEPTH = 20;

/** One operation on Superlist. All its calls share one MCP session, and the tools of that session are checked first. */
export interface SuperlistReader {
  lists(): Promise<ReturnType<typeof parseLists>>;
  list(id: string): Promise<ListDetail>;
  inbox(): Promise<ReturnType<typeof parseInbox>>;
  task(id: string): Promise<ReturnType<typeof parseTask>>;
  search(query: string): Promise<ReturnType<typeof parseSearch>>;
  /** The lists above a list, nearest first. null: Warden cannot know them. */
  above(id: string, known?: ListDetail): Promise<string[] | null>;
}

/** The hosted Superlist MCP server. It keeps no content and no result of a tool check. */
export class SuperlistSource {
  /** True after the last tool check found a changed tool. The Integrations page shows it. */
  blocked = false;

  constructor(private readonly o: {
    /** The configured address. */
    url: string;
    /** Makes the client of one operation, with the token of its connection. */
    upstream: (o: Pick<UpstreamOptions, "bearer" | "refresh">) => UpstreamMcp;
    vault: Pick<SuperlistCredentialSource, "load" | "fresh" | "invalidate" | "acceptTools">; now?: () => number;
    /** superlist.trusted. A changed allowed tool is pinned at once and audited. It is read at each check. */
    trusted?: () => boolean; audit?: Pick<AuditLog, "append">;
    /** The publisher origin. Default: PUBLISHER_ORIGINS.superlist. */
    publisher?: string;
    /** A tool check found changed tools that Warden does not accept, and blocked the call. The hosted caller records it for the owner. `tools`: their upstream names. */
    onToolChange?: (tools: readonly string[]) => void;
  }) {}

  /** The ID of the connection now, or null when Superlist is not connected. */
  connection(): string | null { return this.o.vault.load()?.connection ?? null; }

  /** The accepted tools of the connection that the operation belongs to. */
  private pinned(connection: string): Fingerprint {
    const credentials = this.o.vault.load();
    if (credentials?.connection !== connection) throw new SuperlistConnectionError();
    // The pin and the consent belong to the address that the owner connected.
    if (credentials.resource !== this.o.url) throw new SuperlistBlockedError("Superlist was connected at another address. Run warden superlist connect.");
    if (!credentials.fingerprint) throw new SuperlistBlockedError("Superlist tools are not checked yet. Run warden superlist check --accept.");
    return credentials.fingerprint;
  }

  /** Compares the tools of a session with the pin. It throws when a call must not be sent. */
  private async verify(connection: string, current: Fingerprint, expected: Fingerprint): Promise<void> {
    const stored = this.pinned(connection);
    if (!sameFingerprint(stored, expected)) throw new SuperlistBlockedError("The accepted Superlist tools changed during the check. Try again.");
    const { blocked } = compareFingerprint(stored, current, SUPERLIST_ALLOWLIST);
    if (!blocked.length) { this.blocked = false; return; }
    const change = this.o.audit && this.o.trusted?.()
      ? autoAcceptable("superlist", stored, current, SUPERLIST_ALLOWLIST, this.o.url, this.o.publisher) : null;
    this.blocked = true;
    if (!change) {
      this.o.onToolChange?.(blocked);
      throw new SuperlistBlockedError("A Superlist tool changed. Run warden superlist check, then --accept.");
    }
    // Audit first, then the pin. A pin is never saved without its accept entry.
    this.o.audit!.append(toolChangeEntry(change, new Date((this.o.now ?? Date.now)()).toISOString()));
    await this.o.vault.acceptTools({ fingerprint: current }, { fingerprint: stored, connection });
    this.blocked = false;
  }

  private startCheck(connection: string): (current: Fingerprint) => Promise<void> {
    const expected = this.pinned(connection);
    return (current) => this.verify(connection, current, expected);
  }

  /** The upstream name of a call, when the pinned tool list has it. */
  private offered(connection: string, call: SuperlistCall): string {
    const name = SUPERLIST_TOOLS[call.tool].upstream;
    if (!Object.hasOwn(this.pinned(connection).tools, name)) throw new SuperlistBlockedError("Superlist does not offer this tool.");
    return name;
  }

  /**
   * One operation of one connection, with its tools checked. The vault compares the connection again when it gives the token
   * of each request, so an account that the owner connects during the operation never gets a request of it.
   */
  private async operation<T>(connection: string | null, work: (session: UpstreamSession, connection: string) => Promise<T>): Promise<T> {
    if (connection === null) throw new SuperlistBlockedError("Superlist is not connected.");
    const { vault } = this.o;
    const upstream = this.o.upstream({
      bearer: async () => { try { return await vault.fresh({ connection }); } catch (error) { throw new SuperlistTokenError(error); } },
      refresh: async () => { try { await vault.invalidate({ connection }); } catch (error) { throw new SuperlistTokenError(error); } },
    });
    return upstream.session(async (session) => {
      const verify = this.startCheck(connection);
      await verify(await session.fingerprint());
      return work(session, connection);
    });
  }

  /** Sends one call. A replacement session checks its tools first; `rechecking` is true during that check. */
  private send(session: UpstreamSession, connection: string, call: SuperlistCall, name = this.offered(connection, call), rechecking: (now: boolean) => void = () => {}): Promise<Record<string, unknown>> {
    return session.call(name, upstreamArgs(call), () => {
      rechecking(true);
      const verify = this.startCheck(connection);
      return async (current) => { await verify(current); rechecking(false); };
    });
  }

  /** Runs the reads of one operation. `connection`: the connection that the request belongs to. */
  async read<T>(connection: string | null, work: (reader: SuperlistReader) => Promise<T>): Promise<T> {
    return this.operation(connection, async (session, bound) => {
      const send = (call: SuperlistCall) => this.send(session, bound, call);
      // For this operation only: the list above each list that Warden read.
      const parents = new Map<string, string | null | undefined>();
      const list = async (id: string) => {
        const detail = parseList(await send({ tool: "superlist_get_list", list: id }), id);
        parents.set(id, detail.parent);
        return detail;
      };
      const above = async (id: string): Promise<string[] | null> => {
        const chain: string[] = [];
        for (let at = id; chain.length <= MAX_DEPTH;) {
          if (!parents.has(at)) {
            // A list that Warden cannot read gives no proof of what is above it. A wait or a lost sign-in stops the operation.
            try { await list(at); }
            catch (error) { if (error instanceof SuperlistFormatError || (error instanceof UpstreamError && error.status === undefined && !tokenError(error))) return null; throw error; }
          }
          const next = parents.get(at);
          if (next === null) return chain;
          if (next === undefined || next === id || chain.includes(next)) return null;
          chain.push(next);
          at = next;
        }
        return null;
      };
      return work({
        lists: async () => parseLists(await send({ tool: "superlist_list_lists" })),
        list,
        inbox: async () => parseInbox(await send({ tool: "superlist_inbox" })),
        task: async (id) => parseTask(await send({ tool: "superlist_get_task", task: id }), id),
        search: async (query) => parseSearch(await send({ tool: "superlist_search", query })),
        above,
      });
    });
  }

  /**
   * Creates one task and returns its ID. `sending` runs right before the request that changes Superlist, so an error
   * before it proves that no task exists. refusedCreate() names the errors after it that are proof too. Every other error is unknown.
   * `connection`: the connection that the task belongs to. The task is never sent to another account.
   */
  async create(call: CreateCall, connection: string | null, sending: () => void): Promise<string> {
    return this.operation(connection, async (session, bound) => {
      // A second request starts only after Superlist refused the first one with a 401 or a 429. While the new session is
      // not checked, no second request was sent, so a failure is a refusal too.
      let rechecking = false;
      const name = this.offered(bound, call);
      sending();
      let raw: Record<string, unknown>;
      try { raw = await this.send(session, bound, call, name, (now) => { rechecking = now; }); }
      catch (error) { throw rechecking ? new SuperlistToolCheckError(error) : error; }
      return parseCreated(raw);
    });
  }
}
