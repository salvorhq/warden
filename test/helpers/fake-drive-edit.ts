import { ChatApprover } from "../../src/approvals/chat.js";
import type { DriveEditResponse } from "../../src/drive/edit-flow.js";
import type { DriveEditTool } from "../../src/drive/edit-file.js";
import { DRIVE, DRIVE_READONLY, GMAIL_READONLY } from "../../src/google/oauth.js";
import type { RuleOperation } from "../../src/messages/types.js";
import { FakeApprover, makeApp } from "../helpers.js";

export const ME = "alex@salvor.example";
export const KIM = "kim@partner.example";
export const DOC = "application/vnd.google-apps.document";
export const FOLDER = "application/vnd.google-apps.folder";
export const json = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
export const status = (code: number, reason?: string) => () => json(code, reason ? { error: { errors: [{ reason }] } } : {});

type Fields = Record<string, unknown>;
export const own = { id: "p-me", type: "user", role: "owner", emailAddress: ME, displayName: "Alex Example" };
export const sam = { id: "p-sam", type: "user", role: "writer", emailAddress: "sam@friend.example", displayName: "Sam Example" };
export const link = { id: "anyoneWithLink", type: "anyone", role: "reader", allowFileDiscovery: false };
/** The access to the published version of a document. Google gives it only when the request asks for it. */
export const published = { id: "anyone-published", type: "anyone", role: "reader", allowFileDiscovery: false, view: "published" };
/** Sam can see the folder, but perhaps not its contents. */
export const limited = { ...sam, role: "reader", view: "metadata" };
const ALL = { canTrash: true, canUntrash: true, canCopy: true, canShare: true, canAddChildren: true };
/** As at Google, canListChildren is false for each item that is not a folder. */
const file = (id: string, name: string, parents: string[], more: Fields = {}): Fields => ({ id, name, mimeType: DOC, parents, owners: [{ displayName: "Alex Example", emailAddress: ME, me: true }],
  ownedByMe: true, shared: false, trashed: false, explicitlyTrashed: false, capabilities: { ...ALL, canListChildren: more.mimeType === FOLDER }, ...more });

/** A fictional Google Drive behind `fetch`: files, folders and access lists. */
export class FakeGoogleDrive {
  calls: Array<{ method: string; path: string; params: Record<string, string>; token: string; body: Fields | null; redirect: string | undefined }> = [];
  /** The answers to the next writes. A function runs in place of the request. */
  nextWrite: Array<() => Response | Promise<Response>> = [];
  /** An answer to a read in place of the usual one. */
  onRead: (path: string, n: number) => Response | undefined | void = () => undefined;
  private reads = 0;
  readonly files = new Map<string, Fields>();
  readonly access = new Map<string, Fields[]>();
  pageSize = 100;
  /** The page size of a list of the items in a folder. */
  listSize = 100;
  /** Google says that it did not search everywhere. */
  incomplete = false;
  constructor() {
    const root = file("root0", "My Drive", [], { mimeType: FOLDER }); delete root.parents;
    this.put(root);
    this.put(file("work", "Work", ["root0"], { mimeType: FOLDER }));
    this.put(file("finance", "Finance", ["work"], { mimeType: FOLDER }));
    this.put(file("private", "Private", ["root0"], { mimeType: FOLDER }));
    this.put(file("team", "Team", ["root0"], { mimeType: FOLDER, shared: true }), [own, sam]);
    this.put(file("budget", "Budget", ["finance"]));
    this.put(file("old", "Old plan", ["finance"], { trashed: true, explicitlyTrashed: true }));
    this.put(file("oldteam", "Old team notes", ["team"], { trashed: true, explicitlyTrashed: true, shared: true }), [own, sam]);
    this.put(file("oldfolder", "Old folder", ["finance"], { mimeType: FOLDER, trashed: true, explicitlyTrashed: true }));
  }
  put(fields: Fields, access: Fields[] = [own]): void { this.files.set(fields.id as string, fields); this.access.set(fields.id as string, access); }
  add(id: string, name: string, parents: string[], more: Fields = {}, access?: Fields[]): void { this.put(file(id, name, parents, more), access); }
  /** Somebody else changes the file. undefined removes a field. */
  change(id: string, fields: Fields): void { this.files.set(id, { ...this.files.get(id)!, ...fields }); }
  can(id: string, capability: string, value: boolean | undefined): void { this.change(id, { capabilities: { ...this.files.get(id)!.capabilities as Fields, [capability]: value } }); }
  get writes() { return this.calls.filter((c) => c.method !== "GET"); }

  /** What Google sends of a file. It leaves canListChildren and driveId out when the request does not ask for them. */
  private sent(file: Fields, url: URL): Fields {
    const { driveId, ...rest } = file;
    const found = driveId !== undefined && url.searchParams.get("fields")?.includes("driveId") ? file : rest;
    if (url.searchParams.get("fields")?.includes("canListChildren")) return found;
    const { canListChildren: _, ...capabilities } = found.capabilities as Fields;
    return { ...found, capabilities };
  }
  /** The items in one folder: files.list with the one form of `q` that Warden uses, so it gives the items in the trash too. The list is empty, without an error, when the account cannot list the folder. onRead gets the path "in/<folder>". */
  private list(url: URL): Response {
    const [, folder] = /^'([\w-]+)' in parents$/.exec(url.searchParams.get("q") ?? "") ?? [];
    if (!folder) return json(400);
    const given = this.onRead(`in/${folder}`, ++this.reads);
    if (given) return given;
    const from = Number(url.searchParams.get("pageToken") ?? 0);
    const hidden = (this.files.get(folder)?.capabilities as Fields | undefined)?.canListChildren === false;
    const all = [...this.files.values()].filter((f) => !hidden && (f.parents as string[] | undefined)?.includes(folder));
    return json(200, { incompleteSearch: this.incomplete, files: all.slice(from, from + this.listSize).map((f) => this.sent(f, url)), ...(from + this.listSize < all.length ? { nextPageToken: String(from + this.listSize) } : {}) });
  }

  fetch: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = init.method ?? "GET";
    const path = url.pathname.replace(/^.*?\/files\//, "");
    const body = typeof init.body === "string" ? JSON.parse(init.body) as Fields : null;
    this.calls.push({ method, path, params: Object.fromEntries(url.searchParams), token: (new Headers(init.headers).get("authorization") ?? "").replace("Bearer ", ""), body, redirect: init.redirect });
    const [id, part] = path.split("/") as [string, string | undefined];
    if (method === "GET" && /\/files$/.test(url.pathname)) return this.list(url);
    if (method === "GET") {
      const given = this.onRead(path, ++this.reads);
      if (given) return given;
      const found = this.files.get(id);
      if (!found) return json(404);
      if (part !== "permissions") return json(200, this.sent(found, url));
      const from = Number(url.searchParams.get("pageToken") ?? 0);
      const list = this.access.get(id)!.filter((p) => p.view !== "published" || url.searchParams.get("includePermissionsForView") === "published");
      return json(200, { permissions: list.slice(from, from + this.pageSize), ...(from + this.pageSize < list.length ? { nextPageToken: String(from + this.pageSize) } : {}) });
    }
    const given = this.nextWrite.shift();
    if (given) return given();
    const found = this.files.get(id);
    if (!found) return json(404);
    if (method === "PATCH" && !part) { this.change(id, { ...body, explicitlyTrashed: body!.trashed }); return json(200, { id, trashed: body!.trashed }); }
    if (method === "POST" && part === "copy") { this.put({ ...found, ...body, id: "copy1" }); return json(200, { id: "copy1", ...body }); }
    if (method === "POST" && part === "permissions") {
      const entry = { id: "p-new", ...body };
      this.access.set(id, [...this.access.get(id)!, entry]); this.change(id, { shared: true });
      return json(200, entry);
    }
    return json(405);
  };
}

export const P = { purpose: "Sort the fictional plans" };
export const file$ = (id: string) => `gdrive:file:${id}`;
export const folder$ = (id: string) => `gdrive:folder:${id}`;

/** `access`: the agent can use all of Drive, as after "Turn on full Drive access". false: no rule. */
export function setup(o: { scope?: string; chat?: boolean; access?: boolean; accounts?: string[] } = {}) {
  const google = new FakeGoogleDrive();
  const clock = { now: new Date("2026-10-15T12:00:00Z") };
  const app = makeApp({}, () => clock.now, { googleFetch: google.fetch });
  for (const id of o.accounts ?? ["work"]) {
    app.emailAccounts.add(id, id === "work" ? ME : `${id}@salvor.example`, "api");
    app.emailAccounts.setStatus(id, "ok");
    app.googleTokens.save(id, { access_token: `at-${id}`, refresh_token: "rt-fictional", expires_at: Date.now() + 86_400_000 * 3650, scope: `${GMAIL_READONLY} ${o.scope ?? `${DRIVE_READONLY} ${DRIVE}`}` });
  }
  // The token store refreshes at Google. A test gives a new token without that request.
  let refreshed = 0;
  app.googleTokens.invalidate = (async (id: string) => {
    const saved = app.googleTokens.load(id)!;
    app.googleTokens.save(id, { ...saved, access_token: `at-${id}-${++refreshed}` });
  }) as typeof app.googleTokens.invalidate;
  const { agent } = app.agents.add("claude-code", { approvalMode: o.chat ? "client" : "owner", chatApproval: o.chat });
  const ctx = (approver: FakeApprover | ChatApprover = new FakeApprover("elicitation")) => ({ agent: app.agents.get(agent.id)!, approver });
  const edit = app.driveEdit!.flow;
  const rule = (resource: string, decision: "allow" | "ask" | "deny", op: RuleOperation = "*", who = "claude-code") => app.rules.setOwnerRule(who, resource, decision, op);
  if (o.access !== false) rule("gdrive:*", "allow");
  const audits = () => app.audit.tail(200).map((row) => row.entry);
  const check = (id: string, approver?: FakeApprover) => app.warden.checkRequest(ctx(approver), id) as unknown as Promise<DriveEditResponse>;
  const idOf = (r: DriveEditResponse) => r.pending!.request_id;
  /** The owner approves in Warden, then the agent calls check_request. */
  const approve = async (r: DriveEditResponse) => { app.owner.decide(idOf(r), "allow_once"); return check(idOf(r)); };
  const state = (id: string) => app.pending.get(id)!.items[0]!.state;
  const rows = (r: DriveEditResponse) => Object.fromEntries(app.owner.show(idOf(r)).question!.split("\n").slice(1).map((l) => [l.slice(0, l.indexOf(": ")), l.slice(l.indexOf(": ") + 2)]));
  const execution = () => app.db.prepare("SELECT state FROM write_executions ORDER BY rowid").all().map((r) => (r as { state: string }).state);
  return { app, google, clock, ctx, edit, rule, audits, check, approve, state, rows, execution, idOf };
}
export type Setup = ReturnType<typeof setup>;

/** One call of each tool, on a file that the tool can change. */
export const CALLS: Record<DriveEditTool, { file: string; run: (s: Setup, approver?: FakeApprover | ChatApprover, file?: string) => Promise<DriveEditResponse> }> = {
  gdrive_trash_file: { file: "budget", run: (s, a, f = "budget") => s.edit.trashFile(s.ctx(a), { file: file$(f), ...P }) },
  gdrive_restore_file: { file: "old", run: (s, a, f = "old") => s.edit.restoreFile(s.ctx(a), { file: file$(f), ...P }) },
  gdrive_copy_file: { file: "budget", run: (s, a, f = "budget") => s.edit.copyFile(s.ctx(a), { file: file$(f), folder: folder$("private"), name: "Budget copy", ...P }) },
  gdrive_share_file: { file: "budget", run: (s, a, f = "budget") => s.edit.shareFile(s.ctx(a), { file: file$(f), email: KIM, role: "reader", ...P }) },
};
export const TOOLS = Object.keys(CALLS) as DriveEditTool[];
export const allow = () => new FakeApprover("elicitation", (p) => ({ kind: "answered", answers: { [p.items[0]!.uri]: "allow_once" } }));
