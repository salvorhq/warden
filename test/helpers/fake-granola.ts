import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import type { GranolaSource } from "../../src/granola/source.js";
import type { FolderInfo, MeetingDetail, MeetingMeta } from "../../src/granola/types.js";

/** Fictional data only. */
export const MEETINGS: MeetingDetail[] = [
  { id: "m-team-1", title: "Q3 planning", at: "2026-10-03T09:00:00.000Z", attendees: [{ name: "Ana Example", email: "ana@team.example" }, { name: "Bo Sample", email: null }],
    folders: [{ id: "f-team", name: "Team" }], notes: "Roadmap agreed for Q3.", privateNotes: "Ask Bo about the budget." },
  { id: "m-none-2", title: "Dentist follow-up", at: "2026-10-05T14:00:00.000Z", attendees: [{ name: "Dr Example", email: null }],
    folders: [], notes: "Cleaning booked.", privateNotes: "Nervous about the drill." },
  { id: "m-board-3", title: "Board prep", at: "2026-10-07T08:30:00.000Z", attendees: [{ name: "Cy Fictional", email: null }],
    folders: [{ id: "f-board", name: "Board" }], notes: "Slides due Friday.", privateNotes: null },
];
export const TRANSCRIPTS: Record<string, string> = {
  "m-team-1": "Ana: Let us plan Q3.\nBo: Agreed.", "m-none-2": "Dr Example: Open wide.", "m-board-3": "Cy: Slides first.",
};
export const FOLDERS: FolderInfo[] = [{ id: "f-team", name: "Team", count: 1 }, { id: "f-board", name: "Board", count: 1 }];
const meta = ({ notes: _n, privateNotes: _p, ...rest }: MeetingDetail): MeetingMeta => rest;

/** An in-memory source. The flow tests use it, so no HTTP is needed. */
export class MemorySource implements GranolaSource {
  calls: string[] = [];
  meetings = MEETINGS;
  failWith: Error | null = null;
  private check(name: string) { this.calls.push(name); if (this.failWith) throw this.failWith; }
  async listMeetings() { this.check("list"); return this.meetings.map(meta); }
  async getMeetings(ids: string[]) { this.check(`get:${ids.join(",")}`); return this.meetings.filter((m) => ids.includes(m.id)); }
  async metadata(ids: string[]) { this.check(`meta:${ids.join(",")}`); return this.meetings.filter((m) => ids.includes(m.id)).map(meta); }
  async transcript(id: string) { this.check(`transcript:${id}`); return TRANSCRIPTS[id] ?? ""; }
  async folders() { this.check("folders"); return FOLDERS; }
  async ask(question: string) { this.check(`ask:${question}`); return "The team agreed on a Q3 roadmap [1]."; }
}

const sha256url = (value: string) => createHash("sha256").update(value).digest("base64url");
const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};
async function bodyOf(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export interface FakeGranolaOptions {
  /** The workspace in the token response. Default: the response names none. A test can change it between sign-ins. */
  workspaceId?: string;
  expiresIn?: number;
  scopes?: string[];
}

/** One server plays the Granola MCP and its authorization server, on 127.0.0.1. */
export async function startFakeGranola(opts: FakeGranolaOptions = {}) {
  const registrations: Array<Record<string, unknown>> = [];
  const codes = new Map<string, { challenge: string; redirect: string }>();
  const accessTokens = new Set<string>();
  const refreshTokens = new Set<string>();
  const tokenRequests: URLSearchParams[] = [];
  const mcpCalls: Array<{ tool: string; args: unknown }> = [];
  const state = { schema: "v1" as "v1" | "v2", extraTool: false, rateLeft: 0, retryAfter: "1", mcpRequests: 0, issued: 0, pkceMethods: ["S256"] as string[] | null, drop: [] as string[], transcriptPage: null as number | null, pages: false, legacyAsk: false, editTools: false };
  let base = "";

  const mcp = async (req: IncomingMessage, res: ServerResponse) => {
    state.mcpRequests++;
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (!accessTokens.has(token)) { res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end(); return; }
    if (state.rateLeft > 0) { state.rateLeft--; res.writeHead(429, { "Retry-After": state.retryAfter }).end(); return; }
    const raw = await bodyOf(req);
    const server = new McpServer({ name: "fake-granola", version: "1" });
    const reply = (value: unknown) => ({ content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }] });
    const tool = <S extends z.ZodRawShape>(name: string, shape: S, run: (args: z.infer<z.ZodObject<S>>) => unknown) => state.drop.includes(name) ? undefined :
      server.registerTool(name, { inputSchema: shape }, (async (args: z.infer<z.ZodObject<S>>) => { mcpCalls.push({ tool: name, args }); return reply(run(args)); }) as never);
    const asMeeting = (m: MeetingDetail) => ({ id: m.id, title: m.title, date: m.at, attendees: m.attendees, folders: m.folders, enhanced_notes: m.notes, private_notes: m.privateNotes });
    // Granola's search_meetings answers in XML-like text. Folders are named once above the meetings, and each meeting has folder_ids.
    tool("search_meetings", { from_date: z.string().optional(), to_date: z.string().optional(), limit: z.number().optional(), cursor: z.string().optional(),
      ...(state.schema === "v2" ? { folder_id: z.string().optional() } : {}) }, ({ cursor }) => {
      const page = cursor === "page-2" ? MEETINGS.slice(2) : state.pages ? MEETINGS.slice(0, 2) : MEETINGS;
      const more = state.pages && cursor !== "page-2";
      const known = new Map(MEETINGS.flatMap((m) => m.folders ?? []).map((f) => [f.id, f.name]));
      return `<pagination has_more="${more ? "true" : "false"}" total_count="${MEETINGS.length}"${more ? ' next_cursor="page-2"' : ""} />\n`
        + `<upcoming_meetings count="1"><upcoming_meeting id="evt_fictional1" title="Future sync" meeting_at="2026-12-20T09:00:00Z" /></upcoming_meetings>\n`
        + `<meetings_data count="${page.length}">\n<folders>${[...known].map(([id, name]) => `<folder id="${id}" title="${name}" />`).join("")}</folders>\n`
        + page.map((m) => `<meeting id="${m.id}" title="${m.title}" meeting_at="${m.at}" created_at="${m.at}"${m.folders?.length ? ` folder_ids="${m.folders.map((f) => f.id).join(",")}"` : ""}>\n`
          + `<known_participants>${m.attendees.map((a) => a.email ? `${a.name} <${a.email}>` : a.name).join(", ")}</known_participants>\n</meeting>`).join("\n")
        + `\n</meetings_data>\n<note>Duplicate notes exist for these meetings.\n<meeting id="${MEETINGS[0]!.id}" other_ids="dup-1" />\n</note>`;
    });
    // Granola's new edit tools. Warden never calls them. A test checks that they stay hidden and are never called.
    if (state.editTools) {
      for (const edit of ["update_summary", "update_meeting_title", "update_private_notes", "create_folder", "add_note_to_folder", "generate_summary"]) tool(edit, {}, () => ({ ok: true }));
      tool("search_transcripts", { query: z.string().optional() }, () => ({ results: [] }));
      tool("get_agent_brief", {}, () => ({ brief: "fictional" }));
    }
    tool("get_meetings", { meeting_ids: z.array(z.string()) }, ({ meeting_ids }) => ({ meetings: MEETINGS.filter((m) => meeting_ids.includes(m.id)).map(asMeeting) }));
    tool("get_meeting_transcript", { meeting_id: z.string(), max_chars: z.number().optional(), offset: z.number().optional() }, ({ meeting_id, max_chars, offset }) => {
      // Like Granola: pages of max_chars (40,000 by default), with truncated and next_offset.
      const all = TRANSCRIPTS[meeting_id] ?? "", start = offset ?? 0, size = state.transcriptPage ?? max_chars ?? 40_000;
      const end = Math.min(all.length, start + size);
      return { transcript: all.slice(start, end), total_chars: all.length, truncated: end < all.length, ...(end < all.length ? { next_offset: end } : {}) };
    });
    tool("list_meeting_folders", {}, () => ({ folders: FOLDERS.map((f) => ({ id: f.id, title: f.name, note_count: f.count })) }));
    if (state.legacyAsk) tool("query_granola_meetings", { query: z.string() }, () => ({ answer: "The team agreed on a Q3 roadmap [1]." }));
    tool("switch_workspace", { workspace_id: z.string() }, () => ({ ok: true }));
    tool("sign_out", {}, () => ({ ok: true }));
    if (state.extraTool) tool("delete_everything", {}, () => ({ ok: true }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, raw ? JSON.parse(raw) : undefined);
  };

  const http = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", base);
    if (url.pathname === "/mcp") return mcp(req, res);
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) return json(res, 200, { resource: `${base}/mcp`, authorization_servers: [base] });
    if (url.pathname.startsWith("/.well-known/oauth-authorization-server")) {
      return json(res, 200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`,
        ...(state.pkceMethods ? { code_challenge_methods_supported: state.pkceMethods } : {}), scopes_supported: opts.scopes ?? ["offline_access"] });
    }
    if (url.pathname === "/register" && req.method === "POST") {
      const body = JSON.parse(await bodyOf(req)) as Record<string, unknown>;
      registrations.push(body);
      return json(res, 201, { client_id: `client-${registrations.length}`, redirect_uris: body.redirect_uris, token_endpoint_auth_method: "none" });
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const form = new URLSearchParams(await bodyOf(req));
      tokenRequests.push(form);
      const issue = (refresh: string) => {
        const access = `gat-${++state.issued}`;
        accessTokens.add(access);
        return json(res, 200, { access_token: access, refresh_token: refresh, expires_in: opts.expiresIn ?? 3600, token_type: "Bearer", ...(opts.workspaceId ? { workspace_id: opts.workspaceId } : {}) });
      };
      if (form.get("grant_type") === "authorization_code") {
        const grant = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        if (!grant || grant.redirect !== form.get("redirect_uri") || sha256url(form.get("code_verifier") ?? "") !== grant.challenge) return json(res, 400, { error: "invalid_grant" });
        const refresh = `grt-${randomBytes(4).toString("hex")}`;
        refreshTokens.add(refresh);
        return issue(refresh);
      }
      if (form.get("grant_type") === "refresh_token") {
        const old = form.get("refresh_token") ?? "";
        if (!refreshTokens.delete(old)) return json(res, 400, { error: "invalid_grant" });
        const rotated = `grt-${randomBytes(4).toString("hex")}`;
        refreshTokens.add(rotated);
        return issue(rotated);
      }
    }
    json(res, 404, { error: "not_found" });
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

  return {
    base, mcpUrl: `${base}/mcp`, registrations, tokenRequests, mcpCalls, state, accessTokens, refreshTokens,
    /** The user approves the request: the server remembers the PKCE challenge and returns a code. */
    issueCode(authUrl: string): string {
      const url = new URL(authUrl);
      const code = `code-${randomBytes(4).toString("hex")}`;
      codes.set(code, { challenge: url.searchParams.get("code_challenge")!, redirect: url.searchParams.get("redirect_uri")! });
      return code;
    },
    /** Play the browser: approve, then send the code to the loopback redirect. */
    async approve(authUrl: string, mutate: (redirect: URL) => void = () => undefined) {
      const url = new URL(authUrl);
      const code = this.issueCode(authUrl);
      const redirect = new URL(url.searchParams.get("redirect_uri")!);
      redirect.searchParams.set("code", code);
      redirect.searchParams.set("state", url.searchParams.get("state")!);
      mutate(redirect);
      return fetch(redirect);
    },
    /** Make every access token invalid at once, as an expiry on the server side would. */
    expireAccess() { accessTokens.clear(); },
    close: () => new Promise<void>((r) => { http.closeAllConnections(); http.close(() => r()); }),
  };
}
