/**
 * The local OwnerAuth: one owner token in a 0600 file, a signed session cookie and a CSRF token for each session
 * (refactor plan, section 4, "Web API"). The checks are the checks that src/web/server.ts made inline before.
 * A hosted root passes its own OwnerAuth to startWeb. The sign-in routes exist only with this adapter.
 */
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { LOCAL_TENANT, type OwnerAuth, type OwnerRequest, type OwnerSession } from "../ports/auth.js";
import { cookie, LOGIN_COOKIE, LoginLimiter, parseCookies, readWebToken, sameSecret, SESSION_COOKIE, SESSION_MS, SessionStore, webSessionPaths } from "./auth.js";

const LOGIN_CSRF = /^[A-Za-z0-9_-]{43}$/;
const header = (request: OwnerRequest, name: string): string | undefined => {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
};

export class LocalOwnerAuth implements OwnerAuth {
  private readonly sessions: SessionStore;
  private readonly limiter: LoginLimiter;

  /** It refuses to start when the token file is missing, loose or invalid. The sessions persist next to the token. */
  constructor(private readonly tokenPath: string, now: () => number = Date.now) {
    readWebToken(tokenPath);
    this.sessions = new SessionStore(now, webSessionPaths(dirname(tokenPath)));
    this.limiter = new LoginLimiter(now);
  }

  /** Browsers keep __Host- cookies only when Secure, Path=/ and no Domain: that pins them to this exact origin. */
  private named(request: OwnerRequest, name: string): string {
    return request.secure ? `__Host-${name}` : name;
  }

  private cookieOf(request: OwnerRequest, name: string): string | undefined {
    return parseCookies(header(request, "cookie"))[this.named(request, name)];
  }

  /** Only a valid signature, a live session and the current token give a session. The token file is read at each call. */
  async authenticate(request: OwnerRequest): Promise<OwnerSession | null> {
    const session = this.sessions.get(this.cookieOf(request, SESSION_COOKIE), readWebToken(this.tokenPath));
    return session ? { tenant: LOCAL_TENANT, user: "owner", csrf: session.csrf } : null;
  }

  /** Seconds that this client must wait after failed sign-ins, or 0. */
  blocked(client: string): number {
    return this.limiter.blocked(client);
  }

  /**
   * The CSRF token of the sign-in form, and the cookie that holds it. A well-formed cookie is used again: a second GET
   * (a reload, a second tab) must not make the shown form invalid. `fresh` always makes a new token.
   */
  loginForm(request: OwnerRequest, fresh = false): { csrf: string; setCookie: string } {
    const existing = this.cookieOf(request, LOGIN_COOKIE) ?? "";
    const csrf = !fresh && LOGIN_CSRF.test(existing) ? existing : randomBytes(32).toString("base64url");
    return { csrf, setCookie: cookie(this.named(request, LOGIN_COOKIE), csrf, { secure: request.secure, maxAgeS: 600 }) };
  }

  /** Does the form carry the CSRF token of the sign-in cookie? */
  loginCsrfOk(request: OwnerRequest, given: string): boolean {
    const expected = this.cookieOf(request, LOGIN_COOKIE) ?? "";
    return Boolean(given) && sameSecret(given, expected);
  }

  /** Compare the token. A match ends the old session of this browser and starts a new one. null: the token is wrong. */
  signIn(request: OwnerRequest, client: string, token: string): { setCookie: string[] } | null {
    if (!sameSecret(token, readWebToken(this.tokenPath))) {
      this.limiter.fail(client);
      return null;
    }
    this.limiter.succeed(client);
    this.sessions.destroy(this.cookieOf(request, SESSION_COOKIE));
    const created = this.sessions.create(readWebToken(this.tokenPath));
    return { setCookie: [
      cookie(this.named(request, SESSION_COOKIE), created.cookie, { secure: request.secure, maxAgeS: SESSION_MS / 1000, sameSite: "Lax" }),
      cookie(this.named(request, LOGIN_COOKIE), "", { secure: request.secure, maxAgeS: 0 }),
    ] };
  }

  /** End the session of this browser. Returns the header that removes the cookie. */
  signOut(request: OwnerRequest): string {
    this.sessions.destroy(this.cookieOf(request, SESSION_COOKIE));
    return cookie(this.named(request, SESSION_COOKIE), "", { secure: request.secure, maxAgeS: 0, sameSite: "Lax" });
  }
}
