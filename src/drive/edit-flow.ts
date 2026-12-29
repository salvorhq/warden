import type { Call, CallOpening, Lifecycle } from "../application/lifecycle.js";
import { EDIT_CARD, type Connector } from "../application/connector.js";
import { approved, changePath, textWithin, type CallContext } from "../application/context.js";
import { assertWholeRequestItem, ownerBase, wholeRequestReview } from "../application/owner.js";
import { canonicalJson, type AuditEntry, type AuditItem } from "../audit.js";
import { cardText } from "../calendar/edit-card.js";
import { codePoint, prohibitedSign } from "../calendar/edit-event.js";
import { WRITE_DONE_MESSAGE, WRITE_UNKNOWN_NOTE, WRITE_UNRECORDED_MESSAGE, writeUnknownMessage, type WriteExecution } from "../executions.js";
import { NeedsReconnectError } from "../google/oauth.js";
import type { EmailAccountRow, EmailAccountStore } from "../messages/email/accounts.js";
import { ACCOUNT_ID, normalizeAddress } from "../messages/email/uri.js";
import { DRIVE_REQUEST_ITEM } from "../messages/types.js";
import type { PendingRequest } from "../pending.js";
import type { WriteChange } from "../write-keys.js";
import type { ApprovalItem, ItemAnswer, PendingInfo, ResourceDecision, Status } from "../types.js";
import { DriveScopeError } from "./api.js";
import { DriveHttpError, NotSentError, type DriveEditApi, type RawState, type ReadTarget, type Role } from "./edit-api.js";
import { driveEditCard } from "./edit-card.js";
import { argsOf, checkOf, clearDriveEdit, finishedOf, inspect, isExposed, isFinished, isStoredDriveEdit, isWhole, itemsOf, looksInside, RULE_OP, sameCheck, sameView, uriOf, writeOf,
  type DriveChange, type DriveEditOperation, type DriveEditTool, type EditView, type FinishedDriveEdit, type FolderCheck, type Place, type Places } from "./edit-file.js";
import type { DriveEditPolicy } from "./edit-policy.js";
import { Refusal, type DriveFlow } from "./flow.js";
import { driveIdOf, fileUri } from "./uri.js";

interface Common { file: string; account?: string; purpose: string; task_id?: string | null }
export type TrashFileInput = Common;
export type RestoreFileInput = Common;
export interface CopyFileInput extends Common { folder: string; name: string }
export interface ShareFileInput extends Common { email: string; role: Role; send_notification_email?: boolean }

/** The answer holds no name and no address. An agent reads a file with gdrive_get_file, under the read rules. */
export interface DriveEditResponse {
  status: Status; source: "gdrive"; account: string | null; file_uri: string | null;
  /** The copy that gdrive_copy_file made. */
  new_file_uri: string | null; changed: boolean; pending: PendingInfo | null; message: string | null;
}
declare module "../application/connector.js" {
  interface CheckFields { file_uri?: string | null; new_file_uri?: string | null; changed?: boolean }
}

interface Dependencies {
  accounts: EmailAccountStore; policy: DriveEditPolicy; lifecycle: Lifecycle;
  drive: Pick<DriveFlow, "available" | "editAccounts" | "assertWritable" | "refusalOf">;
  apiFor: (account: EmailAccountRow) => DriveEditApi;
}
interface Frame {
  call: Call; ctx: CallContext; entry: AuditEntry; op?: DriveEditOperation;
  /** In place of `op`, when the request ended before this call and its details are gone. */
  finished?: FinishedDriveEdit; answer?: ItemAnswer; answerChanged?: boolean;
  /** The ID of the copy, after Google confirmed it. */
  copy?: string;
  /** Set while check_request reads the file again before a repeated form. A final refusal then ends the request. */
  rechecks?: boolean;
}
/** What the gate judges. `before`: the state that the approval shows. Absent: no request exists yet. */
interface Target { tool: DriveEditTool; account: DriveEditOperation["account"]; change: DriveChange; before?: EditView; contents?: FolderCheck | null }
class Stopped extends Refusal {
  constructor(note: "denied" | "rules_changed", readonly decision: ResourceDecision, message: string | null = null) { super("not_available", note, message); }
}

const EMPTY = (): DriveEditResponse => ({ status: "not_available", source: "gdrive", account: null, file_uri: null, new_file_uri: null, changed: false, pending: null, message: null });
const PROVIDER = "Google Drive";
/** One answer for a file or a folder that does not exist, and for one that the rules deny. */
export const FILE_UNAVAILABLE = "This file or folder is not available for this request. Use a uri from gdrive_search or gdrive_list_folder.";
export const FILE_CHANGED = "The file, its folder or the list of people with access changed after this request started, so Warden did not make the change. The approval does not count any more. Submit a new request.";
const CHAT_WRITE = "A change to Google Drive needs the owner's own answer. approve_request cannot approve it. " +
  "The request stays open: ask the owner to answer it in Warden, then call check_request.";
const REFUSED = "Google Drive refused this change, so nothing changed. Tell the owner. Submit a new request if the change is still necessary.";
/** A retry of the same request cannot work after these refusals, so each one uses up the approval. */
const FINAL: readonly string[] = Object.freeze(["file_changed", "denied", "change_refused"]);
/** These answers of Google to a write prove that it made no change. A time-out, a lost connection, a server error and an unreadable answer do not. */
const NO_CHANGE: readonly number[] = Object.freeze([400, 401, 403, 404, 409, 412, 413, 429]);
/** Google can share a file, fail to send the email, and then answer HTTP 400. So this status is no proof for a share with an email. */
const refusedByGoogle = (change: DriveChange) => (error: unknown): boolean => error instanceof NotSentError || error instanceof DriveScopeError || error instanceof NeedsReconnectError ||
  (error instanceof DriveHttpError && NO_CHANGE.includes(error.status!) && !(error.status === 400 && change.kind === "share" && change.notify));
const statusOf = (error: unknown): number | undefined =>
  error instanceof NotSentError ? 401 : error instanceof DriveScopeError ? 403 : error instanceof DriveHttpError ? error.status : undefined;
const requestItem = (): ApprovalItem => ({ uri: DRIVE_REQUEST_ITEM, description: "Google Drive change", reason: "Approval required." });
const bad = (message: string | null = null): Refusal => new Refusal("not_available", "invalid_input", message);
const NEED: Record<DriveEditTool, string> = Object.freeze({ gdrive_trash_file: "Move a file to the trash of the owner's Google Drive", gdrive_restore_file: "Restore a file from the trash of the owner's Google Drive",
  gdrive_copy_file: "Copy a file in the owner's Google Drive", gdrive_share_file: "Share a file of the owner's Google Drive with another person" });
const ROLES: readonly string[] = Object.freeze(["reader", "commenter", "writer"]);
const ENDED = "Warden removed the details of the file when this request ended.";
/** Which change this is, for Call.once. A copy adds a file. A share replaces only the access of the same person. */
const changeOf = ({ tool, account, places, before, change, publicArgs }: DriveEditOperation): WriteChange => ({ tool, account: { id: account.id, created_at: account.created_at },
  target: uriOf(places.file), change: { ...change, dest: before.dest?.id ?? null }, state: publicArgs.content_sha256,
  ...(change.kind === "copy" ? {} : { sets: change.kind === "share" ? { [`access:${change.email}`]: change.role } : { trash: change.kind === "trash" } }) });
/** A place that Warden did not read yet. Only the deny rules use it. */
const unread = (id: string): Place => ({ id, folder: true, levels: [], unresolved: false, orphan: false, foreign: false, exposed: true });

/**
 * gdrive_trash_file, gdrive_restore_file, gdrive_copy_file and gdrive_share_file. Self-hosted only.
 * The four tools have one path and one gate. The gate judges the account, the rules on the file, its folders, its owner and the
 * new person, the version 1 limits and the approved state of the file. It runs on a fresh read before the approval and before
 * each try of the write.
 */
export class DriveEditFlow {
  readonly connector: Connector<DriveEditOperation | FinishedDriveEdit>;
  constructor(private readonly deps: Dependencies) {
    this.connector = deps.lifecycle.register<Connector<DriveEditOperation | FinishedDriveEdit>>({
      id: "gdrive_edit", source: "gdrive", needsPurpose: true,
      tools: [
        { name: "gdrive_trash_file", handler: (ctx, input: TrashFileInput) => this.trashFile(ctx, input) },
        { name: "gdrive_restore_file", handler: (ctx, input: RestoreFileInput) => this.restoreFile(ctx, input) },
        { name: "gdrive_copy_file", handler: (ctx, input: CopyFileInput) => this.copyFile(ctx, input) },
        { name: "gdrive_share_file", handler: (ctx, input: ShareFileInput) => this.shareFile(ctx, input) },
      ],
      available: () => deps.drive.available(),
      change: (op) => isFinished(op) ? "unknown" : changeOf(op),
      payload: { version: 1, adopt: () => null,
        check: (op, items) => { assertWholeRequestItem(items, DRIVE_REQUEST_ITEM); if (!isStoredDriveEdit(op)) throw new Error("The Google Drive change is not consistent."); },
        read: (version, payload) => version === 1 && (isStoredDriveEdit(payload) || isFinished(payload)) ? payload : null,
        clear: clearDriveEdit },
      resume: async (ctx, requestId, answer) => ({ ...(await this.resume(ctx, requestId, answer)), items: [] }),
      owner: {
        // The request row holds the headline only. The owner reads the whole change from the payload.
        summary: (request, op) => {
          if (isFinished(op)) return { ...ownerBase(request), question: [request.question, ENDED].filter(Boolean).join(" "),
            operation: { op: RULE_OP[op.tool], args: { account: op.account, file: op.file } }, items: request.items };
          const card = driveEditCard(op);
          return { ...ownerBase(request), question: cardText(card), operation: { op: op.op, args: op.publicArgs },
            items: [{ resource: DRIVE_REQUEST_ITEM, description: requestItem().description, reason: "Allow this one Drive change.",
              state: request.items[0]?.state ?? "expired", count: null }], [EDIT_CARD]: card };
        },
        review: (request, op, answer, resource) => wholeRequestReview({ request, answer, resource, item: DRIVE_REQUEST_ITEM, what: "Google Drive change",
          // A finished request has no item that waits, so its review never records an answer.
          question: isFinished(op) ? op.tool : `${op.change.kind} Google Drive`, source: "gdrive", args: isFinished(op) ? {} : op.publicArgs,
          // A deny rule that is newer than the request defeats the approval.
          answers: (selected) => Object.fromEntries(selected.map((item) => [item.resource, answer === "allow_once" && (isFinished(op) || this.decide(op, request.agent).kind === "deny") ? "deny" : answer])) }),
      },
    });
  }

  /* ---------- The four tools ---------- */

  trashFile(ctx: CallContext, input: TrashFileInput): Promise<DriveEditResponse> { return this.edit(ctx, "gdrive_trash_file", input, () => ({ kind: "trash" })); }
  restoreFile(ctx: CallContext, input: RestoreFileInput): Promise<DriveEditResponse> { return this.edit(ctx, "gdrive_restore_file", input, () => ({ kind: "restore" })); }
  copyFile(ctx: CallContext, input: CopyFileInput): Promise<DriveEditResponse> {
    return this.edit(ctx, "gdrive_copy_file", input, () => ({ kind: "copy", name: this.name(input.name) }), () => this.id(input.folder, "folder"));
  }
  shareFile(ctx: CallContext, input: ShareFileInput): Promise<DriveEditResponse> {
    return this.edit(ctx, "gdrive_share_file", input, () => {
      const email = this.email(input.email);
      if (!ROLES.includes(input.role)) throw bad("Give role as reader, commenter or writer. Warden cannot make another person the owner.");
      if (input.send_notification_email !== undefined && typeof input.send_notification_email !== "boolean") throw bad("Give send_notification_email as true or false.");
      return { kind: "share", email, role: input.role, notify: input.send_notification_email ?? true };
    });
  }

  private edit(ctx: CallContext, tool: DriveEditTool, input: Common, changeOf: () => DriveChange, destOf: () => string | null = () => null): Promise<DriveEditResponse> {
    return this.run(ctx, { tool, purpose: input.purpose, taskId: input.task_id ?? null }, async (frame) => {
      if (!textWithin(input.purpose, 2000) || !(input.task_id === undefined || input.task_id === null || typeof input.task_id === "string" && input.task_id.length <= 200) ||
        !(input.account === undefined || typeof input.account === "string" && ACCOUNT_ID.test(input.account))) throw bad();
      // Every mistake in the input stops the call before a request to Google.
      const file = this.id(input.file, "file");
      const [change, dest] = [changeOf(), destOf()];
      if (dest === file) throw bad("Give a destination folder that is not the file itself.");
      const accounts = this.deps.drive.editAccounts(input.account);
      const guess: Places = { file: unread(file), dest: dest === null ? null : unread(dest) };
      for (const row of accounts) {
        const account = { id: row.id, address: row.address, created_at: row.created_at };
        frame.entry.args = { account: row.id, file: fileUri(file) };
        // A deny on an ID, the account or the new person ends the call before Warden reads the file.
        const known = this.deps.policy.denied({ agent: ctx.agent.id, tool, account: row.id, places: guess, people: this.added(change) });
        if (known) throw new Stopped("denied", known, FILE_UNAVAILABLE);
        const raw = await this.deps.apiFor(row).read({ file, dest, folderAccess: change.kind === "restore", contents: looksInside(change) }).catch((error: unknown) => { throw this.refusalOf(error); });
        // The first account that can see the file serves it. A copy needs the folder in the same account.
        if (!isWhole(raw, change)) continue;
        const { view, places, contents } = this.gate(ctx.agent.id, { tool, account, change }, raw);
        return this.start(frame, { version: 1, source: "gdrive", tool, op: RULE_OP[tool], account, before: view, places, change, contents, publicArgs: {}, purposeFit: null });
      }
      throw new Refusal("not_available", "unknown_file", FILE_UNAVAILABLE);
    });
  }

  /* ---------- The gate ---------- */

  private added(change: DriveChange): string[] { return change.kind === "share" ? [change.email] : []; }
  private judge(agent: string, tool: DriveEditTool, account: string, places: Places, owners: string[], change: DriveChange, contents: FolderCheck | null, purposeFit: number | null): ResourceDecision {
    return this.deps.policy.decide({ agent, tool, account, places, people: [...new Set([...owners, ...this.added(change)])], exposed: isExposed(places, change), blocked: !!contents?.blocked, purposeFit });
  }
  /** The rules on the stored change. It uses the folders and the access of the approved state. */
  private decide(op: DriveEditOperation, agent: string): ResourceDecision {
    return this.judge(agent, op.tool, op.account.id, op.places, [op.before.file.owner.email, ...(op.before.dest ? [op.before.dest.owner.email] : [])], op.change, op.contents, op.purposeFit);
  }
  /** The account is still the one of the request, and it can still write. Local facts only. */
  private bound(account: DriveEditOperation["account"]): EmailAccountRow {
    const row = this.deps.accounts.get(account.id);
    if (!row || row.created_at !== account.created_at || row.address !== account.address) throw new Refusal("not_available", "stale_drive_request", "The Google account changed. Submit a new request.");
    this.deps.drive.assertWritable(row);
    return row;
  }
  /**
   * The one gate of the four tools. `raw` is a read of this moment. The order is: the account, the rules on the file, the folders and
   * the people, the version 1 limits, the items inside a folder, and the approved state. It is synchronous: nothing can change between the gate and the
   * request that follows it. `decision` has the rules of now on the folders and the access of now.
   */
  private gate(agent: string, t: Target, raw: RawState, purposeFit: number | null = 1): { view: EditView; places: Places; contents: FolderCheck | null; decision: ResourceDecision } {
    this.bound(t.account);
    const changed = () => new Refusal("not_available", "file_changed", FILE_CHANGED);
    if (!isWhole(raw, t.change)) throw t.before ? changed() : new Refusal("not_available", "unknown_file", FILE_UNAVAILABLE);
    const { places, owners, problem: limit, view } = inspect(raw, t.change, t.account.address);
    const inside = places.file.folder && looksInside(t.change);
    const items = inside ? itemsOf(raw.file) : null;
    const contents = items && checkOf(this.deps.policy.blockedInside({ agent, tool: t.tool, account: t.account.id }, items));
    // The same words with and without a blocked item: the agent must not learn that there is one.
    const unchecked = looksInside(t.change) ? "it cannot check every item in this folder" : "a folder changed during the check";
    const problem = limit ?? (raw.changed || inside && !items ? unchecked : null);
    const decision = this.judge(agent, t.tool, t.account.id, places, owners, t.change, contents, purposeFit);
    if (decision.kind === "deny") throw new Stopped("denied", decision, FILE_UNAVAILABLE);
    if (t.before) {
      if (problem !== null || !sameView(view!, t.before) || !sameCheck(contents, t.contents ?? null)) throw changed();
    } else if (problem !== null) throw new Refusal("not_available", "file_not_supported", `Warden cannot make this change: ${problem}. Tell the owner to make it in Google Drive.`);
    return { view: view!, places, contents, decision };
  }

  /* ---------- Request and approval ---------- */

  private async start(frame: Frame, op: DriveEditOperation): Promise<DriveEditResponse> {
    op.publicArgs = argsOf(op);
    frame.op = op; frame.entry.args = op.publicArgs;
    const ran = frame.call.once(changeOf(op));
    if (ran) return this.receipt(frame, ran);
    op.purposeFit = await frame.call.purpose(NEED[op.tool]);
    // A deny rule can come during the purpose check.
    const decision = this.decide(op, frame.ctx.agent.id);
    if (decision.kind === "deny") throw new Stopped("denied", decision);
    if (decision.kind === "allow") return frame.call.byRule(() => this.execute(frame, false), (first) => this.receipt(frame, first));
    // The file can change during the purpose check too. The owner gets no request for a state that is not the shown one.
    await this.reread(frame);
    const { request, earlier } = frame.call.askChange({ question: driveEditCard(op).headline, items: [requestItem()], payload: op });
    if (earlier) return this.receipt(frame, earlier);
    frame.op = frame.call.payloadOf<DriveEditOperation>(request) ?? op;
    frame.entry.args = frame.op.publicArgs;
    await this.prompt(frame, request);
    return this.complete(frame);
  }
  private request(frame: Frame): PendingRequest | undefined {
    frame.call.assertAuthorized();
    if (!frame.call.requestId) return undefined;
    const request = frame.call.request();
    const stored = frame.call.payloadOf<DriveEditOperation | FinishedDriveEdit>(request);
    // The request can end while this call waits, such as with a denial in Warden. Its details are then gone, and it can give nothing.
    const same = isFinished(stored) ? canonicalJson(stored) === canonicalJson(frame.finished ?? finishedOf(frame.op)) && !["pending", "approved_once", "approved_always"].includes(request!.items[0]?.state ?? "")
      : JSON.stringify(stored) === JSON.stringify(frame.op);
    if (!request || request.agent !== frame.ctx.agent.id || !stored || !same) throw new Error("The approval authority changed.");
    return request;
  }
  /**
   * Chat approval lets an agent answer for itself, so a change never uses it. The approval of a folder can name items that a deny
   * rule covers, and a form goes through the agent's app. So each change of a folder is for the web app and the CLI only, also
   * when it has no such item: a form for some folders only would tell the agent which ones have them.
   */
  private path(frame: Frame): "elicitation" | "owner" {
    return changePath(frame.ctx) === "elicitation" && !frame.op?.places.file.folder ? "elicitation" : "owner";
  }
  private async prompt(frame: Frame, request: PendingRequest): Promise<void> {
    const path = this.path(frame);
    frame.entry.approval_path = path; frame.entry.weak = false;
    if (request.items[0]?.state !== "pending") return;
    const result = await frame.call.prompt({ question: cardText(driveEditCard(frame.op!)), purpose: request.purpose, items: [requestItem()], drive: { write: true, edit: true } }, { ownerOnly: path === "owner" });
    const answer = result.kind === "answered" ? result.answers[DRIVE_REQUEST_ITEM] : undefined;
    if (answer !== undefined) this.answer(frame, answer === "allow_once" ? "allow_once" : "deny");
  }
  private answer(frame: Frame, answer: ItemAnswer): void {
    frame.answer = answer;
    frame.answerChanged = frame.call.answer({ [DRIVE_REQUEST_ITEM]: answer }).length > 0;
  }
  private complete(frame: Frame): Promise<DriveEditResponse> {
    return frame.call.exclusive(async () => {
      const state = this.request(frame)?.items[0]?.state ?? "expired";
      if (approved(state)) return await this.execute(frame, true);
      // A retry reads the first result. It does not claim again, and it does not call Google.
      const earlier = state === "delivered" ? frame.call.started(DRIVE_REQUEST_ITEM) : undefined;
      if (earlier) return this.receipt(frame, earlier);
      return this.finish(frame, state === "pending" ? "pending" : state === "delivered" ? "already_delivered" : state);
    });
  }
  /**
   * Before check_request asks again: the rules, and for a form also a fresh read, so the owner does not approve a state that
   * changed. When the owner answered during the read, `complete` decides.
   */
  private async recheck(frame: Frame): Promise<void> {
    const op = frame.op!;
    const waits = () => this.request(frame)?.items[0]?.state === "pending";
    if (!waits()) return;
    frame.rechecks = true;
    try {
      const decision = this.decide(op, frame.ctx.agent.id);
      if (decision.kind === "deny") throw new Stopped("denied", decision);
      if (this.path(frame) === "elicitation") await this.reread(frame);
    } catch (error) { if (waits()) throw error; }
    frame.rechecks = false;
  }
  /** A fresh read and the whole gate. It throws when the state is not the one of the request any more. */
  private async reread(frame: Frame): Promise<void> {
    const op = frame.op!;
    const raw = await this.deps.apiFor(this.bound(op.account)).read(this.readOf(op)).catch((error: unknown) => { throw this.refusalOf(error); });
    this.gate(frame.ctx.agent.id, op, raw);
  }
  private readOf(op: DriveEditOperation): ReadTarget { return { file: op.before.file.id, dest: op.before.dest?.id ?? null, folderAccess: op.change.kind === "restore", contents: looksInside(op.change) }; }

  resume(ctx: CallContext, requestId: string, answer?: "allow_once" | "deny"): Promise<DriveEditResponse> {
    return this.run(ctx, { tool: answer === undefined ? "check_request" : "approve_request", purpose: null, taskId: null }, async (frame) => {
      if (!textWithin(requestId, 100) || answer !== undefined && !["allow_once", "deny"].includes(answer)) throw bad();
      const request = frame.call.stored(requestId);
      const stored = frame.call.payloadOf<DriveEditOperation | FinishedDriveEdit>(request);
      if (!request || !stored || request.agent !== ctx.agent.id) throw new Refusal("not_available", "unknown_request", null);
      if (isFinished(stored)) frame.finished = stored; else frame.op = stored;
      frame.call.adopt(request);
      Object.assign(frame.entry, { purpose: request.purpose, task_id: request.task_id, args: isFinished(stored) ? { account: stored.account, file: stored.file } : stored.publicArgs });
      // The answer of approve_request is the agent's word. It never approves a change, in each approval mode.
      if (answer === "allow_once") throw new Refusal("not_available", "chat_approval_not_for_writes", CHAT_WRITE);
      if (answer !== undefined) {
        if (!ctx.agent.chat_approval || request.approval_mode === "owner") throw new Refusal("not_available", "unknown_request", null);
        frame.entry.approval_path = "chat"; frame.entry.weak = true;
        this.answer(frame, answer);
      } else {
        await this.recheck(frame);
        await this.prompt(frame, frame.call.request() ?? request);
      }
      return this.complete(frame);
    });
  }

  /* ---------- The write ---------- */

  private receipt(frame: Frame, execution: WriteExecution): DriveEditResponse {
    const receipt = frame.call.receipt(execution);
    if (receipt.unknown) return this.finish(frame, WRITE_UNKNOWN_NOTE, writeUnknownMessage(PROVIDER));
    return this.finish(frame, "already_delivered", receipt.done ? WRITE_DONE_MESSAGE : null);
  }
  /**
   * Step 1: ONE transaction reads the approval, the rules and the account again, claims the execution and appends the
   * write-intent entry. When any part fails, nothing is claimed and Google is not called.
   */
  private begin(frame: Frame, viaApproval: boolean): { decision: ResourceDecision; account: EmailAccountRow } | { response: DriveEditResponse } {
    const op = frame.op!;
    return frame.call.intent((ledger) => {
      const request = this.request(frame);
      const earlier = ledger.started(DRIVE_REQUEST_ITEM);
      if (earlier) return { response: this.receipt(frame, earlier) };
      const decision = this.decide(op, frame.ctx.agent.id);
      if (decision.kind === "deny") {
        ledger.deny([DRIVE_REQUEST_ITEM]);
        return { response: this.finish(frame, "denied", null, false, decision) };
      }
      if (!viaApproval && decision.kind !== "allow") return { response: this.finish(frame, "rules_changed") };
      let account: EmailAccountRow;
      try { account = this.bound(op.account); } catch (error) {
        if (error instanceof Refusal) return { response: this.finish(frame, error.note, error.agentMessage) };
        throw error;
      }
      if (viaApproval && !(request && ledger.claim([DRIVE_REQUEST_ITEM]).length)) {
        const state = ledger.request()?.items[0]?.state ?? "expired";
        return { response: this.finish(frame, state === "pending" ? "pending" : state === "delivered" ? "already_delivered" : state) };
      }
      const resource = uriOf(op.places.file);
      const items: AuditItem[] = [{ resource, rule: decision.reason, rule_source: decision.ruleSource, decision: decision.kind, account: op.account.id, outcome: "intent" }];
      if (viaApproval) items.push({ resource: DRIVE_REQUEST_ITEM, rule: "query approval", decision: "ask", outcome: "claimed" });
      ledger.begin({ item: request ? DRIVE_REQUEST_ITEM : null, claimed: viaApproval ? [DRIVE_REQUEST_ITEM] : [], items, resource, tool: op.tool });
      return { decision, account };
    });
  }

  private async execute(frame: Frame, viaApproval: boolean): Promise<DriveEditResponse> {
    const op = frame.op!;
    const begun = this.begin(frame, viaApproval);
    if ("response" in begun) return begun.response;
    const { decision, account } = begun;
    /** Before each try: the gate on the state of this moment, and the rule that allowed a change with no approval. */
    const check = (raw: RawState) => {
      frame.call.assertAuthorized();
      const { view, decision: now } = this.gate(frame.ctx.agent.id, op, raw, op.purposeFit);
      if (!viaApproval && now.kind !== "allow") throw new Stopped("rules_changed", now);
      return writeOf(view, op.change);
    };
    const sent = await frame.call.send((sending) => this.deps.apiFor(account).write(this.readOf(op), check, sending), refusedByGoogle(op.change), statusOf);
    const record = (work: () => DriveEditResponse) => frame.call.result(work, () => ({ ...EMPTY(), message: WRITE_UNRECORDED_MESSAGE }));
    if ("error" in sent) {
      // Only proof that Google made no change gives the approval back.
      if (frame.call.write!.outcome !== "failed_before_send") return record(() => this.finish(frame, WRITE_UNKNOWN_NOTE, writeUnknownMessage(PROVIDER), false, decision));
      let refusal: Refusal;
      try { refusal = this.writeRefusal(sent.error); } catch { refusal = new Refusal("not_available", "operation_failed", null); }
      return record(() => this.finish(frame, refusal.note, refusal.agentMessage, false, refusal instanceof Stopped ? refusal.decision : decision));
    }
    if (op.change.kind === "copy") frame.copy = sent.value;
    if (!frame.call.authorized) {
      // The change is made, and the audit says so. The caller is gone or lost its authority, so it gets nothing.
      record(() => this.finish(frame, "returned", null, true, decision, "caller_gone"));
      throw new Error("The call is no longer authorized");
    }
    return record(() => this.finish(frame, "returned", null, true, decision));
  }
  private refusalOf(error: unknown): Refusal {
    if (error instanceof DriveHttpError && error.status === 403 && !error.limited) return new Refusal("not_available", "unknown_file", FILE_UNAVAILABLE);
    return this.deps.drive.refusalOf(error);
  }
  private writeRefusal(error: unknown): Refusal {
    if (error instanceof NotSentError) return this.writeRefusal(error.cause);
    if (error instanceof DriveHttpError && error.status === 404) return new Refusal("not_available", "file_changed", FILE_CHANGED);
    if (error instanceof DriveHttpError && ([400, 409, 412, 413].includes(error.status!) || error.status === 403 && !error.limited)) return new Refusal("not_available", "change_refused", REFUSED);
    return this.deps.drive.refusalOf(error);
  }

  /* ---------- Delivery and audit ---------- */

  private run(ctx: CallContext, opening: CallOpening, work: (frame: Frame) => Promise<DriveEditResponse>): Promise<DriveEditResponse> {
    let frame: Frame | undefined;
    const of = (call: Call): Frame => frame ??= { call, ctx: call.ctx, entry: call.entry };
    return this.deps.lifecycle.run(ctx, this.connector, opening, { work: (call) => work(of(call)), failure: (call, error) => this.failed(of(call), error), unavailable: EMPTY });
  }
  /** One transaction: the result of the write, or the end without one, with its audit entry. */
  private finish(frame: Frame, outcome: string, message: string | null = null, changed = false, decision?: ResourceDecision, note?: string): DriveEditResponse {
    const op = frame.op;
    const step = frame.call.write?.outcome ? frame.call.write : undefined;
    return frame.call.commit(() => op ? decision ?? this.decide(op, frame.ctx.agent.id) : decision, (ledger, current): DriveEditResponse => {
      // The give-back of a write that Google did not make came first. These refusals end the request.
      if ((step?.outcome === "failed_before_send" || frame.rechecks) && FINAL.includes(outcome)) ledger.deny([DRIVE_REQUEST_ITEM]);
      const request = ledger.request();
      const about = op ? { account: op.account.id, file: uriOf(op.places.file) } : frame.finished;
      const file = about ? about.file : typeof frame.entry.args?.file === "string" ? frame.entry.args.file : null;
      if (file && current) {
        frame.entry.items.push({ resource: file, rule: current.reason, rule_source: current.ruleSource, decision: current.kind,
          ...(op ? { account: op.account.id } : {}), outcome: changed ? "written" : outcome === "already_delivered" || outcome === "denied" ? outcome : "not_returned", delivered_count: changed ? 1 : 0 });
      }
      if (request && about) {
        const state = request.items[0]!.state;
        const claimed = !!step?.claimed.length;
        const item: AuditItem = { resource: DRIVE_REQUEST_ITEM, rule: "query approval", decision: "ask", delivered_count: changed ? 1 : 0,
          outcome: claimed && changed ? "written" : claimed && step!.outcome === "outcome_unknown" ? "outcome_unknown" : state === "delivered" ? "already_delivered" : state };
        if (frame.answer) { if (frame.answerChanged) item.approval = frame.answer; else item.ignored_answer = frame.answer; }
        frame.entry.items.push(item);
      }
      const pending = request && about ? this.pendingInfo(request) : null;
      const status: Status = changed || request?.items[0]?.state === "pending" ? "ok" : "not_available";
      const copy = changed && frame.copy !== undefined ? fileUri(frame.copy) : null;
      if (!changed && outcome !== "pending") frame.entry.note = outcome;
      if (op && changed) frame.entry.args = { ...op.publicArgs, ...(copy ? { new_file: copy } : {}), written: true };
      if (note) frame.entry.note = note;
      frame.entry.status = status;
      // A denial names no account and no file, like a refusal for an unknown file.
      const known = outcome !== "denied" ? about : undefined;
      return { status, source: "gdrive", account: known ? known.account : null, file_uri: known ? file : null, new_file_uri: copy, changed, pending,
        message: message ?? (outcome === "already_delivered" ? "This request was already used. Submit a new request." : null) };
    });
  }
  /** The agent did not get approval to read the file, so this text holds nothing from it. */
  private pendingInfo(request: PendingRequest): PendingInfo | null {
    const state = request.items[0]?.state;
    if (state !== "pending" && !(state && approved(state))) return null;
    const ready = approved(state);
    return { request_id: request.id, expires_at: request.expires_at, items: [requestItem().description],
      message: [ready ? "This Google Drive request has approval, but Warden did not finish it." : "Warden needs the owner's approval for this Google Drive request.", `Request: ${request.id}`,
        ready ? "Call check_request to retry this approved request." : this.deps.lifecycle.ownerText("ownerRun", request)].join("\n"), ...this.deps.lifecycle.pendingFields(request) };
  }
  private failed(frame: Frame, error: unknown): DriveEditResponse {
    if (error instanceof Refusal && frame.call.authorized) {
      try {
        const response = this.finish(frame, error.note, error.agentMessage, false, error instanceof Stopped ? error.decision : undefined);
        return error.status === "clarify" ? { ...response, status: "clarify" } : response;
      } catch { /* fall through to the failure entry */ }
    }
    if (frame.call.audited) return EMPTY();
    frame.entry.status = "not_available"; frame.entry.note = "operation_failed"; frame.entry.items = [];
    return frame.call.fail(EMPTY());
  }

  /* ---------- Input ---------- */

  /** "root" is not an ID: the approval must name one folder that stays the same. */
  private id(value: unknown, what: "file" | "folder"): string {
    const id = typeof value === "string" && value.length <= 2000 && value.trim() !== "root" ? driveIdOf(value, what === "folder" ? "folder" : "any") : null;
    if (!id || id === "root") throw bad(what === "folder" ? "Give the uri of the destination folder, such as gdrive:folder:<id>, or a Drive folder link. root is not accepted."
      : "Give a uri from an earlier result, such as gdrive:file:<id> or gdrive:folder:<id>, or a Drive link. root is not accepted.");
    return id;
  }
  /** Warden refuses a sign that can hide or turn the text. It never removes one without a word. */
  private clean(value: unknown, max: number, what: string): string {
    if (typeof value !== "string" || value.length > max || !value.isWellFormed()) throw bad(`Give ${what} as text of at most ${max} characters.`);
    const line = /[\n\t]/.exec(value);
    const prohibited = prohibitedSign(value) ?? (line ? `U+${codePoint(line[0])}` : null);
    if (prohibited) throw bad(`Remove the character ${prohibited} from ${what}.`);
    return value;
  }
  private name(value: unknown): string {
    const name = this.clean(value, 255, "name");
    if (!name.trim()) throw bad("Give a name for the copy that is not empty.");
    // Warden does not change the name without a word, and Google can remove these spaces.
    if (name !== name.trim()) throw bad("Remove the spaces at the start and at the end of the name.");
    return name;
  }
  private email(value: unknown): string {
    const text = this.clean(value, 254, "email").trim();
    // normalizeAddress also takes "<a@b.example>". Only a plain address is one person.
    const email = /[<>]/.test(text) ? null : normalizeAddress(text);
    if (!email) throw bad("Give email as one email address of one person, such as kim@partner.example.");
    return email;
  }
}
