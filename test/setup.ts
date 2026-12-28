import { mkdtempSync, rmSync } from "node:fs";
import { afterAll, vi } from "vitest";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { assertLiveDbAllowed, liveDbRefusal } from "../src/live-db-guard.js";

// No test may resolve the owner's real home folder.
// os.homedir() reads HOME, so the default WhatsApp path points into this empty folder.
const testHome = mkdtempSync(join(tmpdir(), "warden-home-"));
process.env.HOME = testHome;
process.env.WARDEN_HOME = join(testHome, ".config", "warden");
afterAll(() => rmSync(testHome, { recursive: true, force: true }));

// No test may open the live database. The guard refuses it under VITEST; check that here.
// This checks the path only. It does not open or read the file.
delete process.env.WARDEN_ALLOW_LIVE_DB;
// a second install beside this one must not change the service labels that the tests expect.
delete process.env.WARDEN_SERVICE_PREFIX;
if (!liveDbRefusal(join(userInfo().homedir, ".config", "warden", "warden.db"))) throw new Error("The live database guard is off in tests.");

// Tests also open SQLite files with "new Database(path)" (fixtures, old schemas). Every such open goes through
// the guard too, so a test can never open a file in the live home. test/live-db-guard.test.ts checks this.
vi.mock("better-sqlite3", async (importOriginal) => {
  const Original = ((await importOriginal()) as { default: typeof import("better-sqlite3") }).default;
  class Guarded extends Original {
    constructor(path?: string | Buffer, options?: import("better-sqlite3").Options) {
      if (typeof path === "string") assertLiveDbAllowed(path);
      super(path, options);
    }
  }
  return { default: Guarded };
});

// Email spec §13: no test may reach Google. Fakes run on 127.0.0.1.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (/(^|\.)(google\.com|googleapis\.com)$/.test(url.hostname)) throw new Error(`Tests must not reach Google: ${url.hostname}`);
  if (/(^|\.)granola\.ai$/.test(url.hostname)) throw new Error(`Tests must not reach Granola: ${url.hostname}`);
  if (/(^|\.)(notion\.com|notion\.so|notion\.site)$/.test(url.hostname)) throw new Error(`Tests must not reach Notion: ${url.hostname}`);
  if (/(^|\.)superlist\.com$/.test(url.hostname)) throw new Error(`Tests must not reach Superlist: ${url.hostname}`);
  // Fakes do not need redirects. This also blocks a local redirect to a Google host.
  return realFetch(input, { ...init, redirect: "error" });
}) as typeof fetch;
