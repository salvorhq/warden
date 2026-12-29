import type { SuperlistCredentialSource } from "../../ports/connector-credentials.js";
import { compareFingerprint, sameFingerprint, UpstreamError, type Fingerprint, type UpstreamMcp, type UpstreamOptions, type UpstreamSession } from "../../upstream/mcp.js";
import { SUPERLIST_ALLOWLIST, SUPERLIST_TOOLS, upstreamArgs } from "./mapping.js";
import { parseInbox, parseList, parseLists, parseSearch, parseTask, SuperlistFormatError, type ListDetail } from "../parse.js";
import { SuperlistConnectionError } from "../provider.js";
import type { SuperlistCall } from "./types.js";

export class SuperlistBlockedError extends Error { constructor(m: string) { super(m); this.name = "SuperlistBlockedError"; } }
/** Warden got no access token for a request, so it did not send that request. `cause` is the first error. */
class SuperlistTokenError extends Error {
  constructor(cause: unknown) { super("Warden has no Superlist access token for this operation.", { cause }); this.name = "SuperlistTokenError"; }
}
const tokenError = (error: unknown): SuperlistTokenError | null =>
  error instanceof SuperlistTokenError ? error : error instanceof UpstreamError && error.cause instanceof SuperlistTokenError ? error.cause : null;
/** The first error behind the token wrapper. */
export const reasonOf = (error: unknown): unknown => tokenError(error)?.cause ?? error;

/** The lists above a list are at most this deep. A deeper chain, or a loop, counts as unknown. */
const MAX_DEPTH = 20;

/** The reads of one operation. All its calls share one MCP session, and the tools of that session are checked first. */
export interface SuperlistReader {
  lists(): Promise<ReturnType<typeof parseLists>>;
  list(id: string): Promise<ListDetail>;
  inbox(): Promise<ReturnType<typeof parseInbox>>;
  task(id: string): Promise<ReturnType<typeof parseTask>>;
  search(query: string): Promise<ReturnType<typeof parseSearch>>;
  /** The lists above a list, nearest first. null: Warden cannot know them. */
  above(id: string): Promise<string[] | null>;
}

/** The hosted Superlist MCP server, read only. It keeps no content and no result of a tool check. */
export class SuperlistSource {
  constructor(private readonly o: {
    /** The configured address. */
    url: string;
    /** Makes the client of one operation, with the token of its connection. */
    upstream: (o: Pick<UpstreamOptions, "bearer" | "refresh">) => UpstreamMcp;
    vault: Pick<SuperlistCredentialSource, "load" | "fresh" | "invalidate">;
    /** A tool check found a changed tool and blocked the call. Warden never accepts such a change here. */
    onToolChange?: () => void;
  }) {}

  /** The ID of the connection now, or null when Superlist is not connected. */
  connection(): string | null { return this.o.vault.load()?.connection ?? null; }

  /** The accepted tools of the connection that the operation belongs to. */
  private pinned(connection: string): Fingerprint {
    const credentials = this.o.vault.load();
    if (credentials?.connection !== connection) throw new SuperlistConnectionError();
    // The pin and the consent belong to the address that the owner connected.
    if (credentials.resource !== this.o.url) throw new SuperlistBlockedError("Superlist was connected at another address.");
    if (!credentials.fingerprint) throw new SuperlistBlockedError("Superlist tools are not checked yet.");
    return credentials.fingerprint;
  }

  /** Reads the pin now, and compares the tools of a session with it later. It throws when a call must not be sent. */
  private startCheck(connection: string): (current: Fingerprint) => void {
    const expected = this.pinned(connection);
    return (current) => {
      const stored = this.pinned(connection);
      if (!sameFingerprint(stored, expected)) throw new SuperlistBlockedError("The accepted Superlist tools changed during the check. Try again.");
      if (!compareFingerprint(stored, current, SUPERLIST_ALLOWLIST).blocked.length) return;
      this.o.onToolChange?.();
      throw new SuperlistBlockedError("A Superlist tool changed.");
    };
  }

  private send(session: UpstreamSession, connection: string, call: SuperlistCall): Promise<Record<string, unknown>> {
    const name = SUPERLIST_TOOLS[call.tool].upstream;
    if (!Object.hasOwn(this.pinned(connection).tools, name)) throw new SuperlistBlockedError("Superlist does not offer this tool.");
    // A replacement session checks its tools first.
    return session.call(name, upstreamArgs(call), () => this.startCheck(connection));
  }

  /**
   * Runs the reads of one operation of one connection, with its tools checked. The vault compares the connection again when it
   * gives the token of each request, so an account that the owner connects during the operation never gets a request of it.
   */
  async read<T>(connection: string | null, work: (reader: SuperlistReader) => Promise<T>): Promise<T> {
    if (connection === null) throw new SuperlistBlockedError("Superlist is not connected.");
    const { vault } = this.o;
    const upstream = this.o.upstream({
      bearer: async () => { try { return await vault.fresh({ connection }); } catch (error) { throw new SuperlistTokenError(error); } },
      refresh: async () => { try { await vault.invalidate({ connection }); } catch (error) { throw new SuperlistTokenError(error); } },
    });
    return upstream.session(async (session) => {
      const verify = this.startCheck(connection);
      verify(await session.fingerprint());
      const send = (call: SuperlistCall) => this.send(session, connection, call);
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
}
