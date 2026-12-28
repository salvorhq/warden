import type { AuditLog } from "../audit.js";
import type { SuperlistCredentialSource } from "../ports/connector-credentials.js";
import { compareFingerprint, sameFingerprint, UpstreamError, type Fingerprint, type UpstreamMcp, type UpstreamSession } from "../upstream/mcp.js";
import { autoAcceptable, toolChangeEntry } from "../upstream/trust.js";
import { SUPERLIST_ALLOWLIST, SUPERLIST_TOOLS, upstreamArgs } from "./mapping.js";
import { parseCreated, parseInbox, parseList, parseLists, parseSearch, parseTask, SuperlistFormatError, SuperlistRefusedError, type ListDetail } from "./parse.js";
import type { CreateCall, SuperlistCall } from "./types.js";

export class SuperlistBlockedError extends Error { constructor(m: string) { super(m); this.name = "SuperlistBlockedError"; } }
/** The tool check failed before the task was sent. Superlist made no change. `cause` is the first error. */
export class SuperlistToolCheckError extends Error {
  constructor(cause: unknown) { super("The Superlist tool check failed before the task was sent.", { cause }); this.name = "SuperlistToolCheckError"; }
}
/** Proof that Superlist made no task: a 429, a failed tool check before the send, or a clear refusal. */
export const refusedCreate = (error: unknown): boolean =>
  (error instanceof UpstreamError && error.status === 429) || error instanceof SuperlistToolCheckError || error instanceof SuperlistRefusedError;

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
    upstream: UpstreamMcp; vault: Pick<SuperlistCredentialSource, "load" | "acceptTools">; now?: () => number;
    /** superlist.trusted. A changed allowed tool is pinned at once and audited. It is read at each check. */
    trusted?: () => boolean; audit?: Pick<AuditLog, "append">;
    /** The publisher origin. Default: PUBLISHER_ORIGINS.superlist. */
    publisher?: string;
  }) {}

  /** The ID of the connection now, or null when Superlist is not connected. */
  connection(): string | null { return this.o.vault.load()?.connection ?? null; }

  private pinned(): Fingerprint {
    const credentials = this.o.vault.load();
    if (!credentials) throw new SuperlistBlockedError("Superlist is not connected.");
    // The pin and the consent belong to the address that the owner connected.
    if (credentials.resource !== this.o.upstream.url) throw new SuperlistBlockedError("Superlist was connected at another address. Run warden superlist connect.");
    if (!credentials.fingerprint) throw new SuperlistBlockedError("Superlist tools are not checked yet. Run warden superlist check --accept.");
    return credentials.fingerprint;
  }

  /** Compares the tools of a session with the pin. It throws when a call must not be sent. */
  private async verify(current: Fingerprint, expected: Fingerprint): Promise<void> {
    const stored = this.pinned();
    if (!sameFingerprint(stored, expected)) throw new SuperlistBlockedError("The accepted Superlist tools changed during the check. Try again.");
    const { blocked } = compareFingerprint(stored, current, SUPERLIST_ALLOWLIST);
    if (!blocked.length) { this.blocked = false; return; }
    const change = this.o.audit && this.o.trusted?.()
      ? autoAcceptable("superlist", stored, current, SUPERLIST_ALLOWLIST, this.o.upstream.url, this.o.publisher) : null;
    this.blocked = true;
    if (!change) throw new SuperlistBlockedError("A Superlist tool changed. Run warden superlist check, then --accept.");
    // Audit first, then the pin. A pin is never saved without its accept entry.
    this.o.audit!.append(toolChangeEntry(change, new Date((this.o.now ?? Date.now)()).toISOString()));
    await this.o.vault.acceptTools({ fingerprint: current }, { fingerprint: stored });
    this.blocked = false;
  }

  private startCheck(): (current: Fingerprint) => Promise<void> {
    const expected = this.pinned();
    return (current) => this.verify(current, expected);
  }

  private async ready(session: UpstreamSession): Promise<void> {
    const verify = this.startCheck();
    await verify(await session.fingerprint());
  }

  /** The upstream name of a call, when the pinned tool list has it. */
  private offered(call: SuperlistCall): string {
    const name = SUPERLIST_TOOLS[call.tool].upstream;
    if (!Object.hasOwn(this.pinned().tools, name)) throw new SuperlistBlockedError("Superlist does not offer this tool.");
    return name;
  }

  /** Sends one call. A replacement session checks its tools first; `rechecking` is true during that check. */
  private send(session: UpstreamSession, call: SuperlistCall, rechecking: (now: boolean) => void = () => {}): Promise<Record<string, unknown>> {
    return session.call(this.offered(call), upstreamArgs(call), () => {
      rechecking(true);
      const verify = this.startCheck();
      return async (current) => { await verify(current); rechecking(false); };
    });
  }

  /** Runs the reads of one operation. */
  async read<T>(work: (reader: SuperlistReader) => Promise<T>): Promise<T> {
    return this.o.upstream.session(async (session) => {
      await this.ready(session);
      // For this operation only: the list above each list that Warden read.
      const parents = new Map<string, string | null | undefined>();
      const list = async (id: string) => {
        const detail = parseList(await this.send(session, { tool: "superlist_get_list", list: id }), id);
        parents.set(id, detail.parent);
        return detail;
      };
      const above = async (id: string): Promise<string[] | null> => {
        const chain: string[] = [];
        for (let at = id; chain.length <= MAX_DEPTH;) {
          if (!parents.has(at)) {
            // A list that Warden cannot read gives no proof of what is above it. A wait or a lost sign-in stops the operation.
            try { await list(at); }
            catch (error) { if (error instanceof SuperlistFormatError || (error instanceof UpstreamError && error.status === undefined)) return null; throw error; }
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
        lists: async () => parseLists(await this.send(session, { tool: "superlist_list_lists" })),
        list,
        inbox: async () => parseInbox(await this.send(session, { tool: "superlist_inbox" })),
        task: async (id) => parseTask(await this.send(session, { tool: "superlist_get_task", task: id }), id),
        search: async (query) => parseSearch(await this.send(session, { tool: "superlist_search", query })),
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
    const same = () => { if (this.connection() !== connection) throw new SuperlistBlockedError("The Superlist account changed."); };
    return this.o.upstream.session(async (session) => {
      await this.ready(session);
      this.offered(call);
      // A second request starts only after Superlist refused the first one with a 401 or a 429. While the new session is
      // not checked, no second request was sent, so a failure is a refusal too.
      let rechecking = false;
      same();
      sending();
      let raw: Record<string, unknown>;
      try { raw = await this.send(session, call, (now) => { if (!now) same(); rechecking = now; }); }
      catch (error) { throw rechecking ? new SuperlistToolCheckError(error) : error; }
      return parseCreated(raw);
    });
  }
}
