/**
 * Review M9 (CP-4): in the hosted profile each Google connector follows its own scope. A token without the Gmail read
 * scope is a Gmail problem: the account check records it for Gmail only, and Calendar and Drive keep working. Only a
 * token failure (no token, a refused refresh) sets the shared "needs_reconnect". The general tools cannot reach the
 * email source without the Gmail scope. Self-hosted Warden keeps its account statuses (a pin at the end).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GMAIL_SCOPE_MISSING } from "../src/hosted-entry.js";
import { CALENDAR_EVENTS, CALENDAR_READONLY, DRIVE_READONLY, GMAIL_READONLY, NeedsReconnectError } from "../src/google/oauth.js";
import { checkAccount } from "../src/messages/email/check.js";
import { makeApp } from "./helpers.js";
import { fakeGoogle } from "./helpers/fake-google-fetch.js";
import { hostedApp, namedError, NOW } from "./helpers/hosted-app.js";
import { NotCurrentError } from "../src/ports/auth.js";
import type { GoogleTokenFailure } from "../src/ports/google-tokens.js";

afterEach(() => vi.unstubAllGlobals());

const SCOPE = { gmail: GMAIL_READONLY, calendar: `${CALENDAR_READONLY} ${CALENDAR_EVENTS}`, drive: DRIVE_READONLY } as const;
type Connector = keyof typeof SCOPE;
const COMBINATIONS: Connector[][] = [["gmail"], ["calendar"], ["drive"], ["gmail", "calendar"], ["gmail", "drive"], ["calendar", "drive"], ["gmail", "calendar", "drive"]];

const check = (h: ReturnType<typeof hostedApp>) => checkAccount({ ...h.app.emailCheckDependencies, account: h.app.emailAccounts.get("work")!, accept: false });
const gmailCalls = (h: ReturnType<typeof hostedApp>) => h.google.calls.filter((u) => new URL(u).hostname.startsWith("gmail"));

describe("hosted: each connector follows its own scope (review M9)", () => {
  it.each(COMBINATIONS.map((c) => [c.join(" + "), c] as const))("%s", async (_name, on) => {
    const has = (c: Connector) => on.includes(c);
    const h = hostedApp({ scope: on.map((c) => SCOPE[c]).join(" ") });
    const states = () => ({ gmail: h.app.emailSource.available(), calendar: h.app.calendar.available(), drive: h.app.drive.available() });
    const expected = { gmail: has("gmail"), calendar: has("calendar"), drive: has("drive") };
    // Before any check: each connector reads only its own scope.
    expect(states()).toEqual(expected);
    expect(h.app.enabledSources().filter((s) => s === "email" || s === "calendar" || s === "drive").sort())
      .toEqual(on.map((c) => c === "gmail" ? "email" : c).sort());

    // The Gmail account check (the read gate of a Gmail read).
    const result = await check(h);
    const row = h.app.emailAccounts.get("work")!;
    if (has("gmail")) expect([result.status, row.status]).toEqual(["ok", "ok"]);
    else {
      expect([result.status, row.status, row.status_detail]).toEqual(["unavailable", "unavailable", GMAIL_SCOPE_MISSING]);
      // No Gmail request: the check stops at the stored scope.
      expect(gmailCalls(h)).toEqual([]);
    }
    expect(row.status).not.toBe("needs_reconnect");
    // After the check: a missing Gmail scope did not turn off Calendar or Drive.
    expect(states()).toEqual(expected);
    expect(h.app.emailSource.accountsInScope(null).map((a) => a.id)).toEqual(has("gmail") ? ["work"] : []);

    // The general tools: a message tool without a source picks email only with the Gmail scope (an email query then
    // waits for the owner, before any Gmail read). ask and request_data read the vault only, so they never reach Gmail.
    const search = await h.app.messages.search(h.ctx(), { query: "plan", purpose: "find the plan" } as never) as { status: string; pending: { items: string[] } | null };
    expect(search.pending?.items ?? null).toEqual(has("gmail") ? ["Email query"] : null);
    const pendingSources = (h.db.prepare("SELECT operation FROM pending_requests").all() as Array<{ operation: string }>).map((r) => JSON.parse(r.operation).connector);
    expect(pendingSources).toEqual(has("gmail") ? ["email"] : []);
    const before = gmailCalls(h).length;
    expect((await h.app.warden.ask(h.ctx(), { question: "the plan", purpose: "find the plan" })).status).not.toBe("pending");
    await h.app.warden.requestData(h.ctx(), { resource: "email://work/msg/m1", purpose: "find the plan" });
    expect(gmailCalls(h).length).toBe(before);
    if (!has("gmail")) expect(gmailCalls(h)).toEqual([]);
    expect(h.global).not.toHaveBeenCalled();
  });

  it("a token failure (no token) is shared: the check sets needs_reconnect, and Calendar and Drive stop too", async () => {
    const h = hostedApp({ scope: null });
    expect((await check(h)).status).toBe("needs_reconnect");
    expect(h.app.emailAccounts.get("work")!.status).toBe("needs_reconnect");
    expect([h.app.calendar.available(), h.app.drive.available(), h.app.emailSource.available()]).toEqual([false, false, false]);
  });

  it("a refused refresh is shared too, also when the token lacks the Gmail scope", async () => {
    const h = hostedApp({ scope: `${SCOPE.calendar} ${SCOPE.drive}` });
    h.tokens.fresh = async () => { throw new NeedsReconnectError("The refresh was refused."); };
    expect((await check(h)).status).toBe("needs_reconnect");
    expect([h.app.calendar.available(), h.app.drive.available()]).toEqual([false, false]);
  });

  it("the Gmail status recovers when the owner grants the scope and the hosted layer sets the account ok", async () => {
    const h = hostedApp({ scope: SCOPE.calendar });
    await check(h);
    expect(h.app.emailSource.available()).toBe(false);
    h.tokens.scopes.set("work", `${GMAIL_READONLY} ${SCOPE.calendar}`);
    h.app.emailAccounts.setStatus("work", "ok");
    expect((await check(h)).status).toBe("ok");
    expect(h.app.emailSource.available()).toBe(true);
  });
});

describe("hosted: only a confirmed credential failure sets the shared needs_reconnect (review round 1, M10)", () => {
  const unchanged = async (h: ReturnType<typeof hostedApp>, failure: Error) => {
    const before = h.app.emailAccounts.get("work")!;
    h.tokens.failure = failure;
    const result = await check(h);
    // This call is unavailable. The stored status stays, so Calendar and Drive keep working.
    expect(result.status).toBe("unavailable");
    expect(h.app.emailAccounts.get("work")).toEqual(before);
    expect([h.app.calendar.available(), h.app.drive.available()]).toEqual([true, true]);
  };

  it("a temporary broker failure leaves the status", async () => {
    await unchanged(hostedApp(), namedError("GoogleTokenUnavailableError", "The credential broker is not available."));
  });

  it("a changed grant (the broker answers for a grant that this tenant did not record yet) leaves the status", async () => {
    // The hosted source gives GoogleTokenUnavailableError for a grant generation mismatch, until the notice arrives.
    await unchanged(hostedApp({ generation: "g1" }), namedError("GoogleTokenUnavailableError", "grant generation mismatch"));
  });

  it("a cancelled request or a lost authority leaves the status", async () => {
    await unchanged(hostedApp(), new NotCurrentError());
    await unchanged(hostedApp(), namedError("AbortError", "The request was cancelled."));
  });

  it("a refused refresh (the hosted NeedsReconnectError, by name) and no token set needs_reconnect", async () => {
    const h = hostedApp();
    h.tokens.failure = namedError("NeedsReconnectError", "scope_refused");
    expect((await check(h)).status).toBe("needs_reconnect");
    expect(h.app.emailAccounts.get("work")!.status).toBe("needs_reconnect");
    const none = hostedApp({ scope: null });
    expect((await check(none)).status).toBe("needs_reconnect");
  });

  it("GoogleTokenSource.classify decides when the port has it", async () => {
    const h = hostedApp();
    const seen: unknown[] = [];
    const classify = (error: unknown): GoogleTokenFailure => { seen.push(error); return (error as Error).message === "confirmed" ? "reconnect" : "temporary"; };
    Object.assign(h.tokens, { classify });
    await unchanged(h, namedError("NeedsReconnectError", "not confirmed by the port"));
    h.tokens.failure = new Error("confirmed");
    expect((await check(h)).status).toBe("needs_reconnect");
    expect(seen).toHaveLength(2);
  });

  /** The first token works. The MCP client then gets `failure` for its request number `at`. */
  const failLater = (h: ReturnType<typeof hostedApp>, failure: Error, at = 2) => {
    let count = 0;
    h.tokens.fresh = async (id) => { if (++count >= at) throw failure; return `at-fictional-${id}`; };
    return () => count;
  };

  it("a temporary failure or a lost authority at a later token request of the check leaves the status", async () => {
    for (const failure of [namedError("GoogleTokenUnavailableError"), new NotCurrentError(), namedError("AbortError")]) {
      // 2: the MCP handshake. 6: the label read, after the tool list.
      for (const at of [2, 4, 6]) {
        const h = hostedApp();
        const before = h.app.emailAccounts.get("work")!;
        const count = failLater(h, failure, at);
        expect((await check(h)).status).toBe("unavailable");
        expect(count()).toBeGreaterThanOrEqual(at);
        expect(h.app.emailAccounts.get("work")).toEqual(before);
        expect(h.app.emailSource.available()).toBe(true);
      }
    }
  });

  it("a failed refresh after a 401 of the MCP server is classified too", async () => {
    const h = hostedApp();
    const before = h.app.emailAccounts.get("work")!;
    let count = 0;
    h.tokens.fresh = async () => ++count === 1 ? "at-fictional-work" : "expired";
    h.tokens.invalidate = async () => { throw namedError("GoogleTokenUnavailableError"); };
    expect((await check(h)).status).toBe("unavailable");
    expect(h.app.emailAccounts.get("work")).toEqual(before);
  });

  it("a confirmed credential failure at a later token request sets needs_reconnect; an upstream failure stays a Gmail problem", async () => {
    const h = hostedApp();
    failLater(h, namedError("NeedsReconnectError"));
    expect((await check(h)).status).toBe("needs_reconnect");
    expect(h.app.emailAccounts.get("work")!.status).toBe("needs_reconnect");
    const down = hostedApp();
    down.google.tool.answer = () => ({ isError: true, content: [] });
    expect((await check(down)).status).toBe("unavailable");
    expect(down.app.emailAccounts.get("work")!.status).toBe("unavailable");
  });

  it("a temporary failure during a Gmail read after the check leaves the status too", async () => {
    const h = hostedApp();
    h.app.rules.setOwnerRule("*", "email:*", "allow");
    expect((await check(h)).status).toBe("ok");
    const before = h.app.emailAccounts.get("work")!;
    // The token fails only once the Gmail adapter has started the search (search_threads), so the failure is in the
    // intended read, after the read gate (review round 2, section 3).
    const reads: string[] = [];
    h.google.during.hook = (url) => {
      reads.push(url.pathname);
      if (url.pathname === "/mcp/v1/search_threads") h.tokens.failure = namedError("GoogleTokenUnavailableError");
    };
    const r = await h.app.messages.search(h.ctx(), { query: "plan", purpose: "find the plan", source: "email" } as never) as { status: string };
    expect(r.status).toBe("not_available");
    // Guard: the adapter reached the thread search, and the failure stopped the draft list after it.
    expect(reads).toContain("/mcp/v1/search_threads");
    expect(reads).not.toContain("/mcp/v1/list_drafts");
    expect(h.app.audit.tail(1)[0]!.entry.note).toBe("source_unavailable");
    expect(h.app.emailAccounts.get("work")).toEqual(before);
  });
});

describe("self-hosted: the account statuses stay as they were (compatibility pin)", () => {
  it("a token without the Gmail scope still sets needs_reconnect, and the status alone decides Gmail availability", async () => {
    const google = fakeGoogle();
    vi.stubGlobal("fetch", google.fetch);
    const app = makeApp({}, () => NOW);
    app.emailAccounts.add("work", google.c.owner, "api");
    app.emailAccounts.setStatus("work", "ok");
    // The local sign-in and the token file both refuse a token without gmail.readonly. Such a file can only come from
    // outside Warden. Its account stays in the shared reconnect state, as before.
    mkdirSync(app.googleTokens.dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(app.googleTokens.dir, "work.json"), JSON.stringify({ access_token: "at-fictional", refresh_token: "rt-fictional",
      expires_at: Date.now() + 3_600_000 * 24 * 365, scope: SCOPE.calendar }), { mode: 0o600 });
    // Before a check, the status alone decides (no scope read), as before.
    expect(app.emailSource.available()).toBe(true);
    const result = await checkAccount({ ...app.emailCheckDependencies, account: app.emailAccounts.get("work")!, accept: false });
    expect(result.status).toBe("needs_reconnect");
    expect(app.emailAccounts.get("work")).toMatchObject({ status: "needs_reconnect", status_detail: "The token check failed. Run warden google reconsent." });
    expect(app.calendar.available()).toBe(false);
  });
});
