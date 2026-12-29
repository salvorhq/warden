import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { App } from "../src/app.js";
import { canonicalJson, type AuditEntry } from "../src/audit.js";
import { headline } from "../src/web/activity.js";
import { ensureWebToken } from "../src/web/auth.js";
import { startWeb } from "../src/web/server.js";
import { makeApp } from "./helpers.js";

// GAIA (the memory watcher and memory_recall) is removed. Old audit logs still hold its entries. They must still
// display, and the hash chain over them must still verify. Fictional data only.

const capture: AuditEntry = {
  ts: "2026-11-01T09:00:00.000Z", agent: "warden-memory", tool: "memory_capture", question: null, purpose: null, task_id: null, jev: null, items: [],
  approval_path: "none", weak: false, status: "ok", request_id: null, source: "memory",
  memory: { event: "edit", category: "memory", tool: "claude-code", kind: "notes", index: false, root: "~/.claude/projects", path: ".claude/projects/-tmp-demo/memory/notes.md",
    project: "-tmp-demo", machine: "m_0000000000000001", machine_label: "demo-mac", version: 2, capture_method: "file", content_hmac: "a".repeat(64),
    file_mtime: "2026-11-01T08:59:00.000Z", redactions: [] },
};
const recall: AuditEntry = {
  ts: "2026-11-01T09:05:00.000Z", agent: "codex", tool: "memory_recall", question: null, purpose: "Hand the demo project over", task_id: null, jev: null, items: [],
  approval_path: "none", weak: false, status: "ok", request_id: null,
  memory_recall: { project: "demo", source: null, query_chars: 0, include_history: false, include_deleted: false, limit: 10, returned: 2, item_ids: [1, 2], version_ids: [3, 4] },
};
const denied: AuditEntry = { ...recall, ts: "2026-11-01T09:06:00.000Z", status: "rejected",
  memory_recall: { ...recall.memory_recall!, returned: 0, item_ids: [], version_ids: [], denied: "agent_not_allowed" } };

/** writes the rows as the old code wrote them: the same SQL and the same hash formula, without SqliteAuditLog.append. */
function writeHistory(app: App, entries: AuditEntry[]): void {
  let prev = "0".repeat(64);
  entries.forEach((entry, i) => {
    const json = canonicalJson(entry);
    const hash = createHash("sha256").update(prev).update(json).digest("hex");
    app.db.prepare("INSERT INTO audit (seq, ts, entry, prev_hash, hash) VALUES (?, ?, ?, ?, ?)").run(i + 1, entry.ts, json, prev, hash);
    prev = hash;
  });
}

describe("historical GAIA audit entries", () => {
  it("keep the activity wording", () => {
    expect(headline(capture)).toBe("GAIA captured a change to a memory file");
    expect(headline(recall)).toBe("Codex recalled 2 captured memory items for project demo");
    expect(headline(denied)).toBe("Codex tried to recall captured memory and was blocked");
  });

  it("keep a hash chain that verifies, and a new entry chains after them", () => {
    const app = makeApp();
    writeHistory(app, [capture, recall, denied]);
    expect(app.audit.verify()).toEqual({ ok: true });
    expect(app.audit.get(1)!.entry).toEqual(capture);
    expect(app.audit.get(2)!.entry).toEqual(recall);
    app.audit.append({ ...recall, ts: "2026-11-02T09:00:00.000Z", tool: "ask", memory_recall: undefined });
    expect(app.audit.verify()).toEqual({ ok: true });
    // a changed historical entry still breaks the chain.
    app.db.prepare("UPDATE audit SET entry = ? WHERE seq = 2").run(canonicalJson({ ...recall, agent: "other" }));
    expect(app.audit.verify()).toEqual({ ok: false, brokenAt: 2 });
  });

  describe("on the Activity pages", () => {
    let dir: string;
    let tokenPath: string;
    let token: string;
    let web: Awaited<ReturnType<typeof startWeb>> | undefined;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "warden-gaia-history-"));
      tokenPath = join(dir, "web-token");
      token = ensureWebToken(tokenPath).token;
    });
    afterEach(async () => {
      await web?.close();
      web = undefined;
      rmSync(dir, { recursive: true, force: true });
    });

    type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string };
    const send = (method: string, path: string, opts: { cookie?: string; form?: Record<string, string> } = {}): Promise<Reply> => {
      const body = opts.form ? new URLSearchParams(opts.form).toString() : undefined;
      const port = web!.port;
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
    };
    const cookieOf = (r: Reply, name: string) => ((r.headers["set-cookie"] as string[] | undefined) ?? []).find((c) => c.startsWith(`${name}=`))?.split(";")[0];

    it("show the entries and a verified chain", async () => {
      const app = makeApp();
      writeHistory(app, [capture, recall]);
      web = await startWeb(app, { hosts: ["127.0.0.1"], port: 0, tokenPath });
      const form = await send("GET", "/login");
      const done = await send("POST", "/login", { cookie: cookieOf(form, "warden_login")!, form: { csrf: /name="csrf" value="([^"]+)"/.exec(form.body)![1]!, token } });
      const cookie = cookieOf(done, "warden_session")!;
      const list = await send("GET", "/audit?view=flat", { cookie });
      expect(list.status).toBe(200);
      expect(list.body).toContain("GAIA captured a change to a memory file");
      const recallRow = list.body.split("</li>").find(row => row.includes("Recalled 2 captured memory items for project demo"));
      expect(recallRow).toContain("Codex · ");
      expect(list.body).not.toContain("Warning: the log was changed");
      for (const seq of [1, 2]) expect((await send("GET", `/audit/${seq}`, { cookie })).status, String(seq)).toBe(200);
      expect((await send("GET", "/audit/2", { cookie })).body).toContain("Codex recalled 2 captured memory items for project demo");
    });
  });
});
