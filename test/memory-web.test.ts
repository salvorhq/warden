import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../src/memory/store.js";
import { ensureWebToken } from "../src/web/auth.js";
import { startWeb } from "../src/web/server.js";
import { makeApp } from "./helpers.js";

// the owner's read-only memory page sits behind the owner web login. Fictional data only.

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string };
let dir: string;
let tokenPath: string;
let token: string;
let web: Awaited<ReturnType<typeof startWeb>> | undefined;
let port: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "warden-memweb-"));
  tokenPath = join(dir, "web-token");
  token = ensureWebToken(tokenPath).token;
});
afterEach(async () => {
  await web?.close();
  web = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function send(method: string, path: string, opts: { cookie?: string; form?: Record<string, string> } = {}): Promise<Reply> {
  const body = opts.form ? new URLSearchParams(opts.form).toString() : undefined;
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: {
      Host: `127.0.0.1:${port}`, ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      ...(body !== undefined ? { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": String(Buffer.byteLength(body)), Origin: `http://127.0.0.1:${port}` } : {}),
    } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
const cookieOf = (r: Reply, name: string) => ((r.headers["set-cookie"] as string[] | undefined) ?? []).find((c) => c.startsWith(`${name}=`))?.split(";")[0];

async function login(): Promise<string> {
  const form = await send("GET", "/login");
  const done = await send("POST", "/login", { cookie: cookieOf(form, "warden_login")!, form: { csrf: /name="csrf" value="([^"]+)"/.exec(form.body)![1]!, token } });
  expect(done.status).toBe(303);
  return cookieOf(done, "warden_session")!;
}

describe("owner memory page", () => {
  it("needs the owner login, shows health and items, and escapes the captured text", async () => {
    const app = makeApp();
    const store = new MemoryStore(app.db, app.audit, "m_0000000000000002", Buffer.alloc(32, 4));
    store.capture({ root: "grok-rules", tool: "grok-build", kind: "rules", index: false, project: null, path: ".grok/rules/x.md" },
      "- <script>alert(1)</script> use tabs\n", { mtime: new Date("2026-11-01T00:00:00Z"), key: "k" });
    store.recordHealth({ source: "grok-build", state: "ok", last_scan_at: "2026-11-10T10:00:00.000Z", last_success_at: "2026-11-10T10:00:00.000Z",
      counts: { seen: 1, captured: 1 }, skips: [], errors: [], detail: null });
    web = await startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath });
    port = web.port;
    const anonymous = await send("GET", "/memory");
    expect(anonymous.status).toBe(303);
    expect(anonymous.headers.location).toBe("/login");
    const cookie = await login();
    const page = await send("GET", "/memory", { cookie });
    expect(page.status).toBe(200);
    expect(page.body).toContain("grok-build");
    expect(page.body).toContain(".grok/rules/x.md");
    expect(page.body).toContain('aria-current="page">Memory');
    const id = /href="\/memory\/(\d+)"/.exec(page.body)![1]!;
    const item = await send("GET", `/memory/${id}`, { cookie });
    expect(item.status).toBe(200);
    expect(item.body).not.toContain("<script>alert(1)</script>");
    expect(item.body).toContain("&#60;script&#62;alert(1)&#60;/script&#62;");
    expect((await send("GET", "/memory/99999", { cookie })).status).toBe(404);
    // Read-only: a POST changes nothing.
    expect((await send("POST", `/memory/${id}`, { cookie, form: { x: "1" } })).status).not.toBe(200);
  });
});
