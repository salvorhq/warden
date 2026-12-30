import type { AuditLog, ToolChange } from "../../audit.js";
import { checkScopes, GMAIL_READONLY, grantedScopes, NeedsReconnectError, ScopeError, TokenRefusalError } from "../../google/oauth.js";
import { NotCurrentError } from "../../ports/auth.js";
import type { GoogleTokenFailure, GoogleTokenSource } from "../../ports/google-tokens.js";
import { compareFingerprint, UpstreamError, type Fingerprint, type UpstreamMcp } from "../../upstream/mcp.js";
import { autoAcceptable, manualChange, toolChangeEntry } from "../../upstream/trust.js";
import { SourceUnavailableError } from "../types.js";
import type { AccountStatus, EmailAccountRow, EmailAccountStore } from "./accounts.js";
import { GMAIL_ALLOWLIST } from "./gmail-mcp.js";

export interface AccountCheckDependencies {
  accounts: EmailAccountStore;
  tokens: Pick<GoogleTokenSource, "fresh" | "load"> & Partial<Pick<GoogleTokenSource, "classify">>;
  /** `onTokenError` gets each error of the token port (bearer and refresh) that this client meets, as the port threw it. */
  upstreamFor: (account: EmailAccountRow, onTokenError?: (error: unknown) => void) => UpstreamMcp;
  labelsCount: (account: EmailAccountRow, token: string) => Promise<number>;
  /** email.google.trusted. A changed Gmail MCP tool is pinned after the reachability check and audited. read at each check. unset is true. */
  trusted?: () => boolean;
  audit?: Pick<AuditLog, "append">;
  /** the publisher origin. Default: PUBLISHER_ORIGINS.gmail. */
  publisher?: string;
  /**
   * true (the hosted profile): a token without the Gmail read scope is a Gmail problem. The account gets the status
   * "unavailable" with the detail GMAIL_SCOPE_MISSING, which only Gmail reads. The shared "needs_reconnect", which also
   * turns off Calendar and Drive, stays for a token failure (no token, a refused refresh). Default false: as before.
   */
  gmailScopeOnly?: boolean;
  /**
   * true (the hosted profile): a failed fresh() sets the shared "needs_reconnect" only for a confirmed credential failure
   * (tokenFailureOf gives "reconnect"). A token service that is not available now, a grant that changed, or a caller that
   * lost its authority leave the stored status as it is: the check gives "unavailable" for this call and writes nothing.
   * The MCP client asks for a token at each request, so this also covers a token that fails later in the check.
   * Default false: every failure of the token step sets "needs_reconnect", as before.
   */
  classifyTokenFailures?: boolean;
  /** true (the hosted profile): every account uses the Gmail MCP path, also a row with the path "api". Default false: the path of the row. */
  mcpOnly?: boolean;
}
/** The path that Warden uses for this account. */
export const usesMcp = (o: { mcpOnly?: boolean }, account: Pick<EmailAccountRow, "path">): boolean => o.mcpOnly === true || account.path === "mcp";

const CREDENTIAL_ERRORS = new Set(["NeedsReconnectError", "ScopeError", "TokenRefusalError"]);
const AUTHORITY_ERRORS = new Set(["NotCurrentError", "AbortError"]);
/**
 * The hosted meaning of an error from GoogleTokenSource.fresh(). The port's classify() decides when it exists (an
 * unknown answer or a throw counts as "temporary"). Without it: the core credential errors, also by name, as the hosted
 * token source throws its own classes, are "reconnect"; a lost authority is "not_current"; anything else is "temporary".
 */
export function tokenFailureOf(tokens: Partial<Pick<GoogleTokenSource, "classify">>, error: unknown): GoogleTokenFailure {
  if (tokens.classify) {
    try {
      const kind = tokens.classify(error);
      return kind === "reconnect" || kind === "not_current" ? kind : "temporary";
    } catch { return "temporary"; }
  }
  const names = errorChain(error).map((e) => e instanceof Error ? e.name : "");
  if (errorChain(error).some((e) => e instanceof NeedsReconnectError || e instanceof ScopeError || e instanceof TokenRefusalError)
    || names.some((n) => CREDENTIAL_ERRORS.has(n))) return "reconnect";
  return errorChain(error).some((e) => e instanceof NotCurrentError) || names.some((n) => AUTHORITY_ERRORS.has(n)) ? "not_current" : "temporary";
}

/** The status detail of an account whose token lacks the Gmail read scope (the hosted profile). Calendar and Drive still work. */
export const GMAIL_SCOPE_MISSING = "gmail_scope_missing: The Google sign-in does not allow Gmail.";
export interface AccountCheckResult { id: string; status: AccountStatus; lines: string[] }

export function errorChain(error: unknown): unknown[] {
  const out: unknown[] = [];
  for (let next = error; next && !out.includes(next); next = typeof next === "object" ? (next as Error).cause : undefined) out.push(next);
  return out;
}

const signature = (a: EmailAccountRow): string => JSON.stringify([
  a.address, a.created_at, a.path, a.status, a.checked_at, a.tool_fingerprint, a.tool_blocked,
]);

function parseFingerprint(value: string | null): Fingerprint | null {
  if (value === null) return null;
  const fp: unknown = JSON.parse(value);
  if (!fp || typeof fp !== "object" || typeof (fp as Fingerprint).all !== "string"
    || !(fp as Fingerprint).tools || typeof (fp as Fingerprint).tools !== "object"
    || Array.isArray((fp as Fingerprint).tools) || !Object.values((fp as Fingerprint).tools).every((v) => typeof v === "string")) {
    throw new Error("Invalid tool fingerprint.");
  }
  return fp as Fingerprint;
}

async function runCheck(o: AccountCheckDependencies & { account: EmailAccountRow; accept: boolean }): Promise<AccountCheckResult> {
  const id = o.account.id;
  let account = o.accounts.get(id);
  const lines: string[] = [];
  const result = (status: AccountStatus, detail: string): AccountCheckResult => ({ id, status, lines: [...lines, `${id}: ${status}: ${detail}`] });
  if (!account) return result("unavailable", "The account does not exist.");
  let expected = signature(account);
  const current = (): EmailAccountRow => {
    const row = o.accounts.get(id);
    if (!row || signature(row) !== expected) throw new SourceUnavailableError("The account changed during its check.");
    return row;
  };
  const changed = (): void => { account = o.accounts.get(id)!; expected = signature(account); };
  let tokenPhase = true;
  let gmailScopeMissing = false;
  // Hosted: the failure of fresh() itself, which the token port classifies. A core check below is a confirmed failure.
  let freshFailed = false;
  // The token errors of the MCP client. The client wraps them, so the catch below looks for them in the cause chain.
  const tokenErrors = new Set<unknown>();
  try {
    const token = await o.tokens.fresh(id).catch((error: unknown) => { freshFailed = true; throw error; });
    current();
    const saved = o.tokens.load(id);
    if (!saved) throw new NeedsReconnectError("The account has no token.");
    if (o.gmailScopeOnly && !grantedScopes(saved.scope).includes(GMAIL_READONLY)) {
      gmailScopeMissing = true;
      throw new ScopeError("Google did not grant gmail.readonly.");
    }
    checkScopes(saved.scope);
    tokenPhase = false;
    let labels: number;
    if (usesMcp(o, account)) {
      const upstream = o.upstreamFor(account, (error) => tokenErrors.add(error));
      const fingerprint = await upstream.fingerprint();
      current();
      const missing = GMAIL_ALLOWLIST.filter((name) => !Object.hasOwn(fingerprint.tools, name));
      let stored: Fingerprint | null = null;
      let invalidPin = false;
      try { stored = parseFingerprint(account.tool_fingerprint); } catch { invalidPin = true; }
      const difference = compareFingerprint(stored, fingerprint, GMAIL_ALLOWLIST);
      const trusted: ToolChange | null = !invalidPin && !missing.length && difference.blocked.length && o.audit && o.trusted?.()
        ? autoAcceptable("gmail", stored, fingerprint, GMAIL_ALLOWLIST, upstream.url, o.publisher) : null;
      if (trusted) {
        trusted.account = id;
        lines.push(`${id}: Changed tools accepted automatically (trusted): ${trusted.changed.join(", ")}.`);
      } else if (invalidPin || difference.blocked.length) {
        const detail = invalidPin ? "The stored tool fingerprint is invalid." : `Changed tools: ${difference.blocked.join(", ")}.`;
        o.accounts.blockFingerprint(id, detail);
        changed();
        lines.push(`${id}: ${detail}`);
      } else if (difference.changed) lines.push(`${id}: Tools outside the allowlist changed.`);
      if (missing.length) {
        current();
        o.accounts.setStatus(id, "unavailable", `Missing tools: ${missing.join(", ")}.`);
        return result("unavailable", `Missing tools: ${missing.join(", ")}.`);
      }
      if (account.tool_blocked && !o.accept && !trusted) {
        return result("unavailable", "Run warden google check --accept to accept the tool change.");
      }
      // The check uses the raw client. Adapter calls wait for this check and never call it recursively.
      const response = await upstream.call("list_labels", {});
      current();
      // Google's tool gives {} for no labels. Self-hosted keeps its strict check.
      const list = o.mcpOnly && response.labels === undefined ? [] : response.labels;
      if (!Array.isArray(list)) throw new SourceUnavailableError("Gmail returned an invalid label list.");
      labels = list.length;
      if (trusted && !o.accept) {
        // Audit first: if the entry cannot be written, the old pin stays.
        o.audit!.append(toolChangeEntry(trusted, new Date().toISOString()));
        o.accounts.acceptFingerprint(id, JSON.stringify(fingerprint));
      } else if (o.accept) {
        // audit a manual accept of a change first. If the entry cannot be written, the old pin stays.
        if (invalidPin || difference.blocked.length || account.tool_blocked) {
          if (!o.audit) throw new SourceUnavailableError("The audit log is not available.");
          o.audit.append(toolChangeEntry({ ...manualChange("gmail", stored, fingerprint, GMAIL_ALLOWLIST, upstream.url), account: id }, new Date().toISOString()));
        }
        o.accounts.acceptFingerprint(id, JSON.stringify(fingerprint));
      }
      else if (!stored) o.accounts.setFingerprint(id, JSON.stringify(fingerprint));
      changed();
    } else {
      labels = await o.labelsCount(account, token);
      current();
      if (!Number.isSafeInteger(labels) || labels < 0) throw new SourceUnavailableError("Gmail returned an invalid label count.");
    }
    current();
    o.accounts.setStatus(id, "ok");
    return result("ok", `${labels} labels.`);
  } catch (error) {
    const row = o.accounts.get(id);
    if (!row || signature(row) !== expected) return result("unavailable", "The account changed during its check.");
    if (gmailScopeMissing) {
      o.accounts.setStatus(id, "unavailable", GMAIL_SCOPE_MISSING);
      return result("unavailable", GMAIL_SCOPE_MISSING);
    }
    const causes = errorChain(error);
    const late = causes.find((e) => tokenErrors.has(e));
    let lateReconnect = false;
    if (o.classifyTokenFailures && (tokenPhase || late !== undefined)) {
      const kind = freshFailed || late !== undefined ? tokenFailureOf(o.tokens, late ?? error)
        : causes.some((e) => e instanceof NeedsReconnectError || e instanceof ScopeError || e instanceof TokenRefusalError) ? "reconnect" : "temporary";
      // Not a confirmed credential failure: this call is unavailable, and the shared status stays (review M10).
      if (kind !== "reconnect") return result("unavailable", kind === "not_current" ? "The request lost its authority." : "The token service is not available now.");
      lateReconnect = late !== undefined;
    }
    const reconnect = tokenPhase || lateReconnect || causes.some((e) => e instanceof NeedsReconnectError || e instanceof ScopeError || e instanceof TokenRefusalError);
    const status = reconnect ? "needs_reconnect" : "unavailable";
    const refused = usesMcp(o, account) && causes.some((e) => e instanceof UpstreamError && e.status === 403);
    const detail = reconnect ? "The token check failed. Run warden google reconsent."
      : refused ? (o.mcpOnly ? "Gmail MCP refused the account." : `Gmail MCP refused the account. Run warden google path ${id} api.`) : "The upstream check failed.";
    o.accounts.setStatus(id, status, detail);
    const refusal = causes.find((e): e is TokenRefusalError => e instanceof TokenRefusalError);
    if (refusal) lines.push(`${id}: ${refusal.revocationError.message}`);
    return result(status, detail);
  }
}

// Manual checks and read checks share one order for each store and account.
const checks = new WeakMap<EmailAccountStore, Map<string, Promise<AccountCheckResult>>>(); // module-state-ok: keyed by the account store of one context; no other context holds that key.
export async function checkAccount(o: AccountCheckDependencies & { account: EmailAccountRow; accept: boolean }): Promise<AccountCheckResult> {
  let active = checks.get(o.accounts);
  if (!active) { active = new Map(); checks.set(o.accounts, active); }
  const previous = active.get(o.account.id);
  const work = (async () => { await previous?.catch(() => undefined); return runCheck(o); })();
  active.set(o.account.id, work);
  try { return await work; }
  finally { if (active.get(o.account.id) === work) active.delete(o.account.id); }
}

/** every process checks before its first read and at least once each hour after that. */
export function createReadGate(o: AccountCheckDependencies, onResult?: (result: AccountCheckResult) => void): (account: EmailAccountRow) => Promise<void> {
  const completed = new Map<string, { signature: string; at: number }>();
  const active = new Map<string, Promise<void>>();
  return async (requested) => {
    const key = `${requested.id}:${requested.path}`;
    const load = (): EmailAccountRow => {
      const account = o.accounts.get(requested.id);
      if (!account || account.path !== requested.path || account.address !== requested.address || account.created_at !== requested.created_at
        || (usesMcp(o, account) && account.tool_blocked)) {
        throw new SourceUnavailableError("The email account is not ready.");
      }
      return account;
    };
    const account = load();
    const cached = completed.get(key);
    if (cached && cached.signature === signature(account) && account.status === "ok" && Date.now() - cached.at < 3_600_000) return;
    let work = active.get(key);
    if (!work) {
      work = (async () => {
        const checked = await checkAccount({ ...o, account, accept: false });
        onResult?.(checked);
        const row = load();
        if (checked.status !== "ok" || row.status !== "ok") throw new SourceUnavailableError("The email account check failed.");
        completed.set(key, { signature: signature(row), at: Date.now() });
      })();
      active.set(key, work);
    }
    try { await work; }
    finally { if (active.get(key) === work) active.delete(key); }
    const row = load();
    if (row.status !== "ok" || completed.get(key)?.signature !== signature(row)) {
      throw new SourceUnavailableError("The email account changed after its check.");
    }
  };
}
