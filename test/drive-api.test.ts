import { describe, expect, it } from "vitest";
import { DriveForbiddenError, DriveScopeError, GoogleDriveApi } from "../src/drive/api.js";
import { SourceUnavailableError } from "../src/messages/types.js";

type Reply = { status: number; body?: unknown; headers?: Record<string, string>; raw?: BodyInit };
const BASE = "https://drive.test.invalid/drive/v3";
const UPLOAD = "https://drive.test.invalid/upload/drive/v3";

/** A fake fetch: it answers in order and records each request. No network. */
function fake(replies: Reply[]) {
  const seen: Array<{ url: URL; method: string; auth: string | null; type: string | null; body: Buffer | null; at: number }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({ url: new URL(String(input)), method: init?.method ?? "GET", auth: headers.get("authorization"), type: headers.get("content-type"),
      body: init?.body ? Buffer.from(init.body as Uint8Array) : null, at: Date.now() });
    const r = replies.shift();
    if (!r) throw new Error("no reply left");
    return new Response(r.raw ?? (r.body === undefined ? null : JSON.stringify(r.body)), { status: r.status, headers: { "content-type": "application/json", ...r.headers } });
  }) as typeof fetch;
  let refreshes = 0;
  let token = "at-1";
  const api = new GoogleDriveApi({ base: BASE, upload: UPLOAD, account: "work", fetchImpl,
    bearer: async () => token, refresh: async () => { refreshes++; token = "at-2"; } });
  return { api, seen, refreshes: () => refreshes };
}
const error403 = (reason: string) => ({ status: 403, body: { error: { code: 403, errors: [{ reason }] } } });

describe("GoogleDriveApi", () => {
  it("gets a file with the fields, the bearer and supportsAllDrives; 404 gives null", async () => {
    const f = fake([{ status: 200, body: { id: "abc", name: "Fictional", parents: ["p1"] } }, { status: 404, body: {} }]);
    expect(await f.api.get("abc")).toMatchObject({ id: "abc", name: "Fictional" });
    expect(f.seen[0]!.url.pathname).toBe("/drive/v3/files/abc");
    expect(f.seen[0]!.url.searchParams.get("supportsAllDrives")).toBe("true");
    expect(f.seen[0]!.url.searchParams.get("fields")).toContain("parents");
    expect(f.seen[0]!.auth).toBe("Bearer at-1");
    expect(await f.api.get("gone")).toBeNull();
  });

  it("parents: asks for ownedByMe and driveId, and marks a file that someone else shared outside a shared drive", async () => {
    const f = fake([
      { status: 200, body: { id: "own", parents: ["p1"], ownedByMe: true } },
      { status: 200, body: { id: "sam" } },
      { status: 200, body: { id: "team", parents: ["drv"], driveId: "drv" } },
      { status: 404, body: {} },
    ]);
    expect(await f.api.parents("own")).toEqual({ parents: ["p1"], shared: false });
    expect(f.seen[0]!.url.searchParams.get("fields")).toBe("id,parents,ownedByMe,driveId");
    expect(await f.api.parents("sam")).toEqual({ parents: [], shared: true });
    expect(await f.api.parents("team")).toEqual({ parents: ["drv"], shared: false });
    expect(await f.api.parents("gone")).toBeNull();
  });

  it("refuses another file ID than the one it asked for", async () => {
    const f = fake([{ status: 200, body: { id: "other" } }]);
    await expect(f.api.get("abc")).rejects.toBeInstanceOf(SourceUnavailableError);
  });

  it("lists across shared drives, with the query and paging", async () => {
    const f = fake([{ status: 200, body: { files: [{ id: "a" }, { id: "b" }], nextPageToken: "t2" } }]);
    const r = await f.api.list("trashed = false", { limit: 2, pageToken: "t1", orderBy: "name" });
    expect(r).toEqual({ files: [{ id: "a" }, { id: "b" }], nextPageToken: "t2" });
    const q = f.seen[0]!.url.searchParams;
    expect(Object.fromEntries(["q", "pageSize", "pageToken", "orderBy", "includeItemsFromAllDrives", "corpora", "supportsAllDrives"].map((k) => [k, q.get(k)]))).toEqual({
      q: "trashed = false", pageSize: "2", pageToken: "t1", orderBy: "name", includeItemsFromAllDrives: "true", corpora: "allDrives", supportsAllDrives: "true" });
  });

  it("refreshes once after a 401", async () => {
    const f = fake([{ status: 401, body: {} }, { status: 200, body: { id: "abc" } }]);
    await f.api.get("abc");
    expect(f.refreshes()).toBe(1);
    expect(f.seen.map((s) => s.auth)).toEqual(["Bearer at-1", "Bearer at-2"]);
  });

  it("honours Retry-After on a 429 and on a 403 rate limit, once", async () => {
    const f = fake([{ status: 429, headers: { "retry-after": "0.3" } }, { status: 200, body: { id: "abc" } }]);
    await f.api.get("abc");
    expect(f.seen[1]!.at - f.seen[0]!.at).toBeGreaterThanOrEqual(250);
    const g = fake([error403("userRateLimitExceeded"), { status: 200, body: { id: "abc" } }]);
    expect(await g.api.get("abc")).toMatchObject({ id: "abc" });
    const h = fake([{ status: 429, headers: { "retry-after": "0" } }, { status: 429, headers: { "retry-after": "0" } }]);
    await expect(h.api.get("abc")).rejects.toBeInstanceOf(SourceUnavailableError);
    expect(h.seen).toHaveLength(2);
  });

  it("tells a missing scope from a file permission", async () => {
    await expect(fake([error403("insufficientPermissions")]).api.get("abc")).rejects.toBeInstanceOf(DriveScopeError);
    await expect(fake([{ status: 403, body: { error: { status: "PERMISSION_DENIED", details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } } }]).api.get("abc"))
      .rejects.toThrow('Ask the owner to run: warden connect google work --reconsent');
    await expect(fake([error403("insufficientFilePermissions")]).api.update("abc", { name: "x" }, {})).rejects.toBeInstanceOf(DriveForbiddenError);
  });

  it("stops a download at the cap: from the declared length, or while it reads", async () => {
    const declared = fake([{ status: 200, raw: "x".repeat(20), headers: { "content-length": "20" } }]);
    expect(await declared.api.download("abc", 10)).toEqual({ tooLarge: 20 });
    const stream = new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < 5; i++) c.enqueue(new Uint8Array(4)); c.close(); } });
    expect(await fake([{ status: 200, raw: stream }]).api.download("abc", 10)).toEqual({ tooLarge: null });
    const small = fake([{ status: 200, raw: "fictional" }]);
    expect((await small.api.download("abc", 100) as Buffer).toString()).toBe("fictional");
    expect(small.seen[0]!.url.searchParams.get("alt")).toBe("media");
    const exported = fake([error403("exportSizeLimitExceeded")]);
    expect(await exported.api.export("abc", "text/plain", 100)).toEqual({ tooLarge: null });
  });

  it("creates with a multipart body and the given ID; 409 means an earlier try made it", async () => {
    const f = fake([{ status: 200, body: { id: "gen1", name: "Plan" } }, { status: 409, body: {} }]);
    const meta = { id: "gen1", name: "Plan", parents: ["p1"], mimeType: "application/vnd.google-apps.document", appProperties: { warden_key: "k" } };
    expect(await f.api.create(meta, { mimeType: "text/markdown", data: Buffer.from("# Plan") })).toMatchObject({ id: "gen1" });
    const sent = f.seen[0]!;
    expect(sent.url.href.startsWith(`${UPLOAD}/files?`)).toBe(true);
    expect(sent.url.searchParams.get("uploadType")).toBe("multipart");
    expect(sent.type).toMatch(/^multipart\/related; boundary=warden_[0-9a-f]+$/);
    const body = sent.body!.toString();
    expect(body).toContain(JSON.stringify(meta));
    expect(body).toContain("Content-Type: text/markdown\r\n\r\n# Plan\r\n");
    expect(await f.api.create(meta, null)).toBe("exists");
    expect(f.seen[1]!.url.href.startsWith(`${BASE}/files?`)).toBe(true);
  });

  it("moves with addParents and removeParents, and gets one new ID", async () => {
    const f = fake([{ status: 200, body: { id: "abc", parents: ["to"] } }, { status: 200, body: { ids: ["gen9"] } }]);
    await f.api.update("abc", {}, { addParents: ["to"], removeParents: ["from1", "from2"] });
    expect(f.seen[0]!.method).toBe("PATCH");
    expect(f.seen[0]!.url.searchParams.get("addParents")).toBe("to");
    expect(f.seen[0]!.url.searchParams.get("removeParents")).toBe("from1,from2");
    expect(await f.api.generateId()).toBe("gen9");
  });
});
