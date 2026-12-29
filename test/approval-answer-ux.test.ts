import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalConfigProvider } from "../src/ports/config.js";
import { createWebFetchHandler } from "../src/handlers/web.js";
import { LOCAL_TENANT } from "../src/ports/auth.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import { approvalsPage } from "../src/web/pages/approvals.js";
import { contextFor, DINNER, NOW, openWorld } from "./golden/worlds.js";
import { FakeApprover, makeApp } from "./helpers.js";

/** Task: where an owner answer goes back to, and the short message after it. */
const HOST = "box.example";
const CSRF = "c".repeat(43);
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); vi.restoreAllMocks(); });

async function open(count: number) {
  const world = await openWorld("granola");
  const ids: string[] = [];
  for (let n = 0; n < count; n++) {
    const ctx = contextFor(world, new FakeApprover("none"), "owner", `desk-bot-${n}`);
    ids.push((await world.read(ctx) as { pending: { request_id: string } }).pending.request_id);
  }
  return { ids, ...serve(world.app) };
}
function serve(app = makeApp()) {
  const dir = mkdtempSync(join(tmpdir(), "warden-answer-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const own = localAdmin(app, { settings: new LocalConfigProvider(join(dir, "config.yaml")), webTokenPath: join(dir, "web-token") });
  cleanups.push(() => own.close());
  const handler = createWebFetchHandler(app, { tenant: LOCAL_TENANT, admin: own.admin, assets: new DiskAssetManifest(), originPolicy: new WebOriginPolicy(new Set([HOST])),
    ownerAuth: { authenticate: async () => ({ tenant: LOCAL_TENANT, user: "sam", csrf: CSRF }) } });
  const get = async (path: string) => (await handler(new Request(`https://${HOST}${path}`, { headers: { host: HOST } }))).text();
  const post = async (path: string, body: string) => {
    const r = await handler(new Request(`https://${HOST}${path}`, { method: "POST", headers: { host: HOST, origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded" }, body: `csrf=${CSRF}&${body}` }));
    return [r.status, r.headers.get("location")];
  };
  return { app, get, post };
}

describe("the page after an answer", () => {
  it("the Dashboard card sends the owner back to the Dashboard, and the Approvals card does not", async () => {
    const { ids, get, post } = await open(2);
    expect(await get("/")).toContain('<input type="hidden" name="return_to" value="/">');
    expect(await get("/approvals")).not.toContain("return_to");
    expect(await post(`/approvals/${ids[0]}`, "decision=allow_once&return_to=%2F")).toEqual([303, "/?ok=approved"]);
    expect(await post(`/approvals/${ids[1]}`, "decision=deny&return_to=%2F")).toEqual([303, "/?ok=denied"]);
  });

  it("only / and /approvals are valid. Every other value goes to /approvals", async () => {
    const hostile = ["//evil", "https://evil", "/\\evil", "\\\\evil", "/%2Fevil", "%2F%2Fevil", "%2F", "/%5Cevil", " /", "/ ", "/\t/evil", "/\n", "/?next=//evil", "/#x", "/.", "/approvals/", "/approvals/../..//evil", "/rules", "javascript:alert(1)", ""];
    const { ids, post } = await open(hostile.length + 2);
    for (const [n, value] of hostile.entries()) {
      expect([value, ...await post(`/approvals/${ids[n]}`, `decision=deny&return_to=${encodeURIComponent(value)}`)]).toEqual([value, 303, "/approvals?ok=denied"]);
    }
    expect(await post(`/approvals/${ids.at(-2)}`, "decision=deny&return_to=%2Fapprovals&sort=oldest")).toEqual([303, "/approvals?ok=denied&sort=oldest"]);
    // Two values: the browser form sends one, so the first value alone decides and it must be valid.
    expect(await post(`/approvals/${ids.at(-1)}`, "decision=deny&return_to=%2F%2Fevil&return_to=%2F")).toEqual([303, "/approvals?ok=denied"]);
  });
});

describe("the message after an answer", () => {
  it.each([["approved", "Approved once"], ["denied", "Denied"], ["withdrawn", "Approval withdrawn"]])("%s is a short status, not a banner", async (ok, text) => {
    const { get } = serve();
    for (const path of ["/", "/approvals"]) {
      const body = await get(`${path}?ok=${ok}`);
      expect(body).toContain(`<p class="notice" role="status" data-toast data-toast-kind="success">${text}</p>`);
      expect(body).not.toContain('class="flash ok"');
    }
  });

  it("a partial answer keeps its full text, and an unknown word shows nothing", async () => {
    const { get } = serve();
    expect(await get("/?ok=mixed")).toMatch(/class="flash warn"[^>]*>Warden approved a part of the request/);
    for (const ok of ["constructor", "<b>", "toString"]) expect(await get(`/?ok=${encodeURIComponent(ok)}`)).not.toMatch(/data-toast|class="flash (ok|warn)"/);
  });

  it("app.js moves the status to the toast and clears it after 4.5 seconds", () => {
    const script = readFileSync(new URL("../web/assets/app.js", import.meta.url), "utf8");
    function show() {
      const notice = { textContent: "Approved once", dataset: { toastKind: "success" }, remove: vi.fn() };
      const text = { textContent: "", setAttribute: vi.fn() };
      const close = new EventTarget();
      const item = Object.assign(new EventTarget(), {
        dataset: {}, innerHTML: "", isConnected: true, matches: () => false, remove: vi.fn(),
        querySelector: (selector: string) => selector === "span" ? text : close,
      });
      const stack = { append: vi.fn(), childElementCount: 0 };
      const document = Object.assign(new EventTarget(), {
        createElement: () => item, getElementById: () => null,
        querySelector: (selector: string) => selector === ".salvor-toasts" ? stack : null,
        querySelectorAll: (selector: string) => selector === "[data-toast]" ? [notice] : [],
      });
      const location = new URL("https://box.example/approvals?ok=approved");
      runInNewContext(script, {
        document, location, window: { location, addEventListener() {} }, history: { replaceState: vi.fn() },
        URL, URLSearchParams, performance, setTimeout, clearTimeout, requestAnimationFrame: (frame: () => void) => frame(),
      });
      expect(notice.remove).toHaveBeenCalledOnce();
      expect(stack.append).toHaveBeenCalledExactlyOnceWith(item);
      expect(text.textContent).toBe("Approved once");
      expect(text.setAttribute).toHaveBeenCalledWith("role", "status");
      expect(item.innerHTML).toContain('aria-label="Dismiss notification"');
      return { item, close };
    }
    vi.useFakeTimers();
    try {
      const first = show();
      first.close.dispatchEvent(new Event("click"));
      expect(first.item.remove).toHaveBeenCalledOnce();
      const second = show();
      vi.advanceTimersByTime(4499);
      expect(second.item.remove).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(second.item.remove).toHaveBeenCalledOnce();
      expect(first.item.remove).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("an empty queue says No pending requests", async () => {
    const body = await serve().get("/approvals");
    expect(body).toContain("No pending requests");
    expect(body).not.toContain("An answer applies once.");
    expect(body).not.toContain("No request waits for you.");
  });
});

it("the row of an undelivered approval has the name of the agent and the title in sentence case", async () => {
  const { ids, app, get, post } = await open(1);
  app.db.prepare("UPDATE agents SET label = 'Desk helper' WHERE id = 'desk-bot-0'").run();
  await post(`/approvals/${ids[0]}`, "decision=allow_once");
  const row = (await get("/approvals")).split("Approved, not delivered yet")[1]!;
  expect(row).toMatch(/class="subject"[^>]*>[A-Z][a-z_]+ Granola meetings<\/a>/);
  expect(row).toContain("<p>Desk helper · ");
});

describe("writes in the approval queue", () => {
  function queueRow(app: ReturnType<typeof makeApp>, id: string) {
    const request = app.owner.show(id);
    const first = { ...request, id: "req_first", created_at: new Date(NOW.getTime() - 1000).toISOString() };
    const page = approvalsPage([first, request], NOW.getTime(), [], CSRF, 10, "oldest").html;
    const row = page.split("<tbody>")[1]!.split("</tbody>")[0]!;
    expect(row).toContain(`class="details-link" href="/approvals/${id}?sort=oldest">Details `);
    expect(row.indexOf('class="details-link"')).toBeLessThan(row.indexOf('<details class="overflow">'));
    expect(row).not.toContain("Allow once");
    expect(row).not.toContain(`More actions for ${id}`);
    return row;
  }

  it("shows the event title, time and guest before the owner opens Details", async () => {
    const world = await openWorld("calendar");
    const ctx = contextFor(world, new FakeApprover("none"), "owner", "codex");
    const result = await world.app.calendar.createEvent(ctx, DINNER);
    const row = queueRow(world.app, result.pending!.request_id);
    expect(row).toContain('<p class="lines">Title: “Dinner with Sam” When:');
    expect(row).toContain("19:00 to 21:00");
    expect(row).toContain("Guests: sam@partner.example");
    expect(row).toContain('aria-label="More actions for Add an event to your calendar “Family” from Codex"');
    const page = await serve(world.app).get(`/approvals/${result.pending!.request_id}`);
    expect(page).toContain("Google sends no invitation email.");
    expect(page).toContain("Allow once");
  });

  it("shows a Drive rename, content replacement and purpose", async () => {
    const world = await openWorld("drive");
    const ctx = contextFor(world, new FakeApprover("none"), "owner", "codex");
    const result = await world.app.drive.updateFile(ctx, { file: "docBudget", name: "Budget v2", content: "new", purpose: "Revise the budget" });
    const row = queueRow(world.app, result.pending!.request_id);
    expect(row).toContain('<p class="lines">New name: “Budget v2” New content:');
    expect(row).toContain("It replaces the current content.");
    expect(row).toContain("Revise the budget");
    expect(row).toMatch(/aria-label="More actions for Change the file [^"]+ from Codex"/);
  });
});
