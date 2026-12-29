import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { driveAccess } from "../src/drive/accounts.js";
import { authorizationUrl, CALENDAR_EVENTS, CALENDAR_READONLY, checkScopes, DRIVE, DRIVE_READONLY, driveAccessOf, GMAIL_READONLY, refreshAccess, ScopeError, type GoogleClient } from "../src/google/oauth.js";
import { TokenStore } from "../src/google/tokens.js";
import { EmailAccountStore } from "../src/messages/email/accounts.js";
import { tempDb } from "./helpers.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A token endpoint that answers a refresh without a scope field. No network. */
function client(reply: Record<string, unknown>): GoogleClient {
  return { clientId: "cid", clientSecret: "s", authUrl: "https://auth.test.invalid/auth", tokenUrl: "https://auth.test.invalid/token", revokeUrl: "https://auth.test.invalid/revoke",
    fetchImpl: (async () => new Response(JSON.stringify(reply), { status: 200 })) as typeof fetch };
}

describe("Drive scopes", () => {
  it("accepts Gmail alone and Gmail with the Drive scopes; refuses other Drive scopes", () => {
    expect(() => checkScopes(GMAIL_READONLY)).not.toThrow();
    expect(() => checkScopes(`${GMAIL_READONLY} ${DRIVE_READONLY} ${DRIVE} openid`)).not.toThrow();
    expect(() => checkScopes(`${GMAIL_READONLY} https://www.googleapis.com/auth/drive.file`)).toThrow(ScopeError);
    expect(() => checkScopes(`${DRIVE_READONLY} ${DRIVE}`)).toThrow(/gmail.readonly/);
  });

  it("finds missing Drive scopes; drive alone also reads", () => {
    expect(driveAccessOf(GMAIL_READONLY)).toEqual({ read: false, write: false, missing: [DRIVE_READONLY, DRIVE] });
    expect(driveAccessOf(`${GMAIL_READONLY} ${DRIVE_READONLY}`)).toEqual({ read: true, write: false, missing: [DRIVE] });
    expect(driveAccessOf(`${GMAIL_READONLY} ${DRIVE}`)).toEqual({ read: true, write: true, missing: [DRIVE_READONLY] });
  });

  it("re-consent asks for the union and keeps earlier grants", () => {
    const url = new URL(authorizationUrl(client({}), { redirectUri: "https://x.example.ts.net:8443/cb", state: "st", challenge: "c", loginHint: "alex@salvor.example", reconsent: true }));
    expect(url.searchParams.get("scope")).toBe(`${GMAIL_READONLY} https://www.googleapis.com/auth/gmail.modify ${CALENDAR_READONLY} ${CALENDAR_EVENTS} ${DRIVE_READONLY} ${DRIVE}`);
    expect(url.searchParams.get("include_granted_scopes")).toBe("true");
  });

  it("a refresh without a scope field keeps the stored scope, so Drive stays on", async () => {
    const r = await refreshAccess(client({ access_token: "at-new", expires_in: 3600 }), "rt", () => 0, `${GMAIL_READONLY} ${DRIVE}`);
    expect(r.scope).toBe(`${GMAIL_READONLY} ${DRIVE}`);
    const dir = mkdtempSync(join(tmpdir(), "warden-drive-tokens-"));
    dirs.push(dir);
    const store = new TokenStore(dir, () => client({ access_token: "at-new", expires_in: 3600 }), () => 1_000_000);
    store.save("work", { access_token: "at-old", refresh_token: "rt", expires_at: 0, scope: `${GMAIL_READONLY} ${DRIVE_READONLY} ${DRIVE}` });
    expect(await store.fresh("work")).toBe("at-new");
    expect(store.load("work")!.scope).toBe(`${GMAIL_READONLY} ${DRIVE_READONLY} ${DRIVE}`);
  });

  it("an old Gmail-only token stays valid for Gmail, and Drive reports the missing scopes", () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-drive-tokens-"));
    dirs.push(dir);
    const store = new TokenStore(dir, () => client({}));
    store.save("work", { access_token: "at", refresh_token: "rt", expires_at: Date.now() + 3_600_000, scope: GMAIL_READONLY });
    expect(store.load("work")!.scope).toBe(GMAIL_READONLY);
    const accounts = new EmailAccountStore(tempDb());
    accounts.add("work", "alex@salvor.example", "api");
    accounts.add("home", "alex@home.example", "api");
    expect(driveAccess(accounts, store).map((a) => [a.account.id, a.problem, a.read, a.write])).toEqual([
      ["home", "no_token", false, false], ["work", "missing_scopes", false, false]]);
  });
});
