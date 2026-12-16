// One benchmark case per process. run.mjs starts this file with a temp HOME and a temp WARDEN_HOME.
// The last line on stdout is one JSON object. All data is fictional.
import { mkdtempSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const dist = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "dist");
const load = (file) => import(pathToFileURL(join(dist, file)).href);
const home = process.env.WARDEN_HOME;
const live = join(userInfo().homedir, ".config", "warden");
if (!home || !home.startsWith("/tmp/warden-refactor-home.") || resolve(home) === live || resolve(home).startsWith(live + sep)) {
  console.error("bench case: WARDEN_HOME must be a temp folder made by run.mjs.");
  process.exit(1);
}
if (process.env.WARDEN_ALLOW_LIVE_DB) { console.error("bench case: WARDEN_ALLOW_LIVE_DB must not be set."); process.exit(1); }

const [name, ...args] = process.argv.slice(2);
const mb = (bytes) => Math.round(bytes / 1048576 * 10) / 10;
const round = (value, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits;
const now = () => Number(process.hrtime.bigint()) / 1e6;
const gc = () => { globalThis.gc?.(); globalThis.gc?.(); };
const percentile = (list, p) => { const sorted = [...list].sort((a, b) => a - b); return round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]); };
const stats = (list) => ({ p50_ms: percentile(list, 0.5), p95_ms: percentile(list, 0.95), n: list.length });
const freshDbPath = () => join(mkdtempSync(join(home, "db-")), "warden.db");
const quiet = async (work) => { const keep = console.error; console.error = () => {}; try { return await work(); } finally { console.error = keep; } };

const entry = (n) => ({
  ts: new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString(), agent: "bench-agent", tool: "ask",
  question: `Fictional question ${n}`, purpose: "A fictional benchmark", task_id: null,
  jev: { model: "stub-model", scores: [{ resource: "vault://person/dob", relevance: 0.9, purposeFit: 0.9 }] },
  items: [{ resource: "vault://person/dob", decision: "allow", outcome: "returned" }],
  approval_path: "none", weak: false, status: "ok", request_id: null,
});

/** buildApp on a new temp database with fictional vault values, one agent and a resolver that makes no network call. */
async function makeApp() {
  const [{ buildApp }, { parseConfig }, { openDb }, { buildCatalog }] = await Promise.all([load("app.js"), load("config.js"), load("db.js"), load("catalog.js")]);
  const config = parseConfig(`bind: ["127.0.0.1"]\nsubject: { name: "Alex", aliases: ["Alexander Example"] }\n`);
  const db = openDb(freshDbPath());
  const counter = { prepares: 0 };
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => { counter.prepares++; return prepare(sql); };
  const catalog = buildCatalog("Alex");
  const target = catalog[0].uri;
  const resolver = {
    async score(_input, items) { return items.map((m) => ({ resource: m.uri, relevance: m.uri === target ? 0.9 : 0, purposeFit: m.uri === target ? 0.9 : 0, model: "stub-model" })); },
    async checkPurpose() { return { fit: 0.9, model: "stub-model" }; },
  };
  const app = buildApp(config, db, resolver, undefined, { toolSetPollMs: 3_600_000 });
  for (const item of catalog) app.vault.set(item.key, `Fictional value for ${item.key}`);
  const { agent, token } = app.agents.add("bench-agent");
  app.rules.setOwnerRule("bench-agent", target, "allow");
  return { app, config, db, counter, catalog, target, agent, token };
}

const cases = {
  async import(file) {
    gc();
    const before = process.memoryUsage();
    const start = now();
    await load(file);
    const ms = now() - start;
    const after = process.memoryUsage();
    return { file: `dist/${file}`, ms: round(ms, 1), rss_delta_mb: mb(after.rss - before.rss), heap_delta_mb: mb(after.heapUsed - before.heapUsed), rss_after_mb: mb(after.rss) };
  },

  async "open-db"() {
    const { openDb } = await load("db.js");
    const times = [];
    for (let n = 0; n < 20; n++) { const path = freshDbPath(); const start = now(); const db = openDb(path); times.push(now() - start); db.close(); }
    return { first_ms: round(times[0]), ...stats(times.slice(1)) };
  },

  async "audit-append"() {
    const [{ openDb }, { SqliteAuditLog }] = await Promise.all([load("db.js"), load("audit.js")]);
    const db = openDb(freshDbPath());
    const audit = new SqliteAuditLog(db);
    for (let n = 0; n < 1000; n++) audit.append(entry(n));
    const count = 20_000;
    const start = now();
    for (let n = 0; n < count; n++) audit.append(entry(1000 + n));
    const ms = now() - start;
    db.close();
    return { appends: count, microseconds_per_append: round(ms * 1000 / count, 1) };
  },

  async "audit-verify"(rowsText) {
    const rows = Number(rowsText);
    const [{ openDb }, { SqliteAuditLog }] = await Promise.all([load("db.js"), load("audit.js")]);
    const db = openDb(freshDbPath());
    const audit = new SqliteAuditLog(db);
    for (let n = 0; n < rows; n++) { audit.append(entry(n)); if (n % 2000 === 1999) await new Promise((r) => setImmediate(r)); }
    gc();
    const heapBefore = process.memoryUsage().heapUsed;
    const start = now();
    const verdict = audit.verify();
    const verifyMs = now() - start;
    const heapAfter = process.memoryUsage().heapUsed;
    gc();
    const tails = [];
    let tailRows = 0;
    for (let n = 0; n < 10; n++) { const t = now(); tailRows = audit.tail(5000).length; tails.push(now() - t); }
    db.close();
    return { rows, verify_ok: verdict.ok, verify_ms: round(verifyMs, 1), verify_heap_delta_mb: mb(heapAfter - heapBefore), tail_5000_rows: tailRows, tail_5000: stats(tails) };
  },

  async ask() {
    const { app, counter, catalog, target, agent } = await makeApp();
    const { NoApprover } = await load("approvals/chat.js");
    const ctx = { agent, approver: new NoApprover() };
    const input = { question: "When was Alex born?", purpose: "A fictional form" };
    const first = await app.warden.ask(ctx, input);
    for (let n = 0; n < 20; n++) await app.warden.ask(ctx, input);
    counter.prepares = 0;
    const times = [];
    const count = 200;
    for (let n = 0; n < count; n++) { const start = now(); await app.warden.ask(ctx, input); times.push(now() - start); }
    const prepares = counter.prepares / count;
    app.close();
    return { catalog_items: catalog.length, status: first.status, items_returned: first.items.length, target, ...stats(times), db_prepare_calls_per_ask: round(prepares, 1) };
  },

  async "mcp-http"() {
    const { app, config, token } = await makeApp();
    const { startHttp } = await load("http.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
    return quiet(async () => {
      const http = await startHttp(app, config, { port: 0 });
      const url = new URL(http.urls[0]);
      if (url.hostname !== "127.0.0.1") throw new Error("The bench server must listen on 127.0.0.1 only.");
      const clients = [];
      try {
        const connect = async () => {
          const client = new Client({ name: "bench-client", version: "1" }, { capabilities: {} });
          await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
          clients.push(client);
          return client;
        };
        const warm = await connect();
        await warm.listTools();
        const initialize = [];
        for (let n = 0; n < 50; n++) { const start = now(); await connect(); initialize.push(now() - start); }
        const client = clients[1];
        const list = [];
        let tools = 0, bytes = 0;
        for (let n = 0; n < 100; n++) { const start = now(); const r = await client.listTools(); list.push(now() - start); tools = r.tools.length; bytes = Buffer.byteLength(JSON.stringify(r)); }
        const args = { question: "When was Alex born?", purpose: "A fictional form" };
        const firstCall = await client.callTool({ name: "ask", arguments: args });
        const call = [];
        for (let n = 0; n < 200; n++) { const start = now(); await client.callTool({ name: "ask", arguments: args }); call.push(now() - start); }
        return {
          note: "The client and the server share one process. initialize is the SDK connect: initialize plus the initialized notice. tools_list includes the SDK client work on each tool schema. Only the tools of a new install show (no connector is connected).",
          initialize: stats(initialize), tools_list: { ...stats(list), tools, result_bytes: bytes },
          tools_call_ask: { ...stats(call), status: firstCall.structuredContent?.status ?? null, is_error: firstCall.isError === true },
        };
      } finally {
        for (const client of clients) await client.close().catch(() => {});
        await http.close();
        app.close();
      }
    });
  },

  async "mcp-sessions"(countText) {
    const count = Number(countText);
    const { app, config, token } = await makeApp();
    const { startHttp } = await load("http.js");
    const { LATEST_PROTOCOL_VERSION } = await import("@modelcontextprotocol/sdk/types.js");
    return quiet(async () => {
      const http = await startHttp(app, config, { port: 0 });
      const url = http.urls[0];
      try {
        // Plain fetch keeps the client side small, so the growth is mostly the server side of each session.
        const open = async () => {
          const res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "bench-session", version: "1" } } }),
          });
          await res.text();
          const id = res.headers.get("mcp-session-id");
          if (!res.ok || !id) throw new Error(`initialize failed: HTTP ${res.status}`);
          return id;
        };
        for (let n = 0; n < 5; n++) await open();
        gc();
        await new Promise((r) => setTimeout(r, 200));
        const before = process.memoryUsage();
        const ids = new Set();
        for (let n = 0; n < count; n++) ids.add(await open());
        gc();
        await new Promise((r) => setTimeout(r, 200));
        const after = process.memoryUsage();
        return {
          sessions: ids.size, rss_delta_mb: mb(after.rss - before.rss), heap_delta_mb: mb(after.heapUsed - before.heapUsed),
          rss_kb_per_session: Math.round((after.rss - before.rss) / 1024 / count), heap_kb_per_session: Math.round((after.heapUsed - before.heapUsed) / 1024 / count),
          note: "Sessions stay open (idle time is one hour, no cap). Measured after a forced GC. The fetch client is in the same process.",
        };
      } finally {
        await http.close();
        app.close();
      }
    });
  },

  async "append-rss"(rowsText, mode) {
    const rows = Number(rowsText);
    const [{ openDb }, { SqliteAuditLog }] = await Promise.all([load("db.js"), load("audit.js")]);
    const db = openDb(freshDbPath());
    const audit = new SqliteAuditLog(db);
    const before = process.memoryUsage().rss;
    let peak = before;
    const start = now();
    for (let n = 0; n < rows; n++) {
      audit.append(entry(n));
      if (n % 1000 === 999) {
        peak = Math.max(peak, process.memoryUsage().rss);
        if (mode === "yield") await new Promise((r) => setImmediate(r));
      }
    }
    const ms = now() - start;
    const end = process.memoryUsage().rss;
    db.close();
    return { rows, mode, total_ms: Math.round(ms), microseconds_per_append: round(ms * 1000 / rows, 1), rss_before_mb: mb(before), rss_peak_mb: mb(Math.max(peak, end)), rss_end_mb: mb(end) };
  },
};

const run = cases[name];
if (!run) { console.error(`Unknown bench case: ${name}`); process.exit(1); }
try {
  const result = await run(...args);
  process.stdout.write("\n" + JSON.stringify(result) + "\n");
  process.exit(0);
} catch (error) {
  console.error(error?.stack ?? String(error));
  process.exit(1);
}
