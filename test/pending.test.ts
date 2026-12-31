import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { MESSAGE_QUERY_ITEM, type QueryOperation } from "../src/messages/types.js";
import type { ApprovalItem, ItemAnswer } from "../src/types.js";
import { PendingStore } from "../src/pending.js";
import { RuleStore } from "../src/rules.js";
import { SqliteAuditLog, type AuditEntry } from "../src/audit.js";
import { tempDb, oldShapeRequest } from "./helpers.js";
import { legacyGrant } from "./legacy-grant.js";

const items = [
  { uri: "vault://person/dob", description: "Alex's date of birth", reason: "rule: ask (default)" },
  { uri: "vault://home/address", description: "Alex's home street address", reason: "rule: ask (default)" },
];
const input = { agent: "codex", question: "q", purpose: "p", taskId: null, items };

describe("an approval with a deadline of its own", () => {
  it.each(["expireDue", "get"] as const)("wins over an expiry that another process started with the old deadline: %s", (read) => {
    const dir = mkdtempSync(join(tmpdir(), "warden-pending-race-"));
    const [a, b] = [openDb(join(dir, "w.db")), openDb(join(dir, "w.db"))];
    try {
      let now = new Date("2026-10-12T12:00:00Z");
      const owner = new PendingStore(a, () => now);
      const { id } = owner.create({ ...input, payload: { connector: "beeper", version: 1, payload: {}, approvedMinutes: 15 } }, 1);
      // The other process reads the row after the deadline. The approval of a moment earlier commits before its transaction starts.
      let raced = false;
      const late = new Proxy(b, { get(db, key) {
        const value = Reflect.get(db, key) as unknown;
        if (key === "transaction" && !raced) { raced = true; now = new Date("2026-10-12T12:59:59Z"); expect(owner.answer(id, { [items[0]!.uri]: "allow_once" })).toHaveLength(1); now = new Date("2026-10-12T13:00:01Z"); }
        return typeof value === "function" ? value.bind(db) as unknown : value;
      } });
      const sweeper = new PendingStore(late, () => now, new SqliteAuditLog(b));
      now = new Date("2026-10-12T13:00:01Z");
      if (read === "expireDue") expect(sweeper.expireDue("beeper")).toBe(0);
      else expect(sweeper.get(id)).toMatchObject({ expires_at: "2026-10-12T13:14:59.000Z", items: [{ state: "approved_once" }, {}] });
      expect(raced).toBe(true);
      expect(owner.get(id)!.items[0]!.state).toBe("approved_once");
      expect(new SqliteAuditLog(a).tail(5)).toEqual([]);
      now = new Date("2026-10-12T13:15:00Z");
      expect(sweeper.expireDue("beeper")).toBe(1);
    } finally { a.close(); b.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("the content of a request that ends at its claim", () => {
  it.each(["claim", "deny", "withdraw", "expiry"] as const)("goes, and the connection counter stays: %s", (end) => {
    let now = new Date("2026-10-12T12:00:00Z");
    const store = new PendingStore(tempDb(), () => now);
    store.cleanWith("beeper", () => ({ finished: true }));
    // Another connector clears its requests in its own way. Neither one touches the other.
    store.clearWith("gmail", 1, { clear: () => ({ cleared: true }), agentText: "clear" });
    const { id } = store.create({ ...input, items: items.slice(0, 1), connections: "7", payload: { connector: "beeper", version: 1, payload: { text: "secret" }, approvedMinutes: 15 } }, 1);
    const uris = [items[0]!.uri];
    if (end === "claim" || end === "withdraw") store.answer(id, { [uris[0]!]: "allow_once" });
    expect(store.peek(id)).toMatchObject({ connections: "7", payload: { payload: { text: "secret" }, approvedMinutes: 15 } });
    if (end === "claim") store.claimDelivery(id, uris);
    else if (end === "deny") store.deny(id, uris);
    else if (end === "withdraw") store.withdraw(id, uris);
    else { now = new Date("2026-10-12T13:00:00Z"); expect(store.expireDue("beeper")).toBe(1); }
    expect(store.sweepFinished()).toBe(0);
    expect(store.peek(id)).toMatchObject({ connections: "7", purpose: "p", payload: { connector: "beeper", version: 1, payload: { finished: true } } });
  });
});

describe("PendingStore", () => {
  it("creates a request with all items pending and a TTL", () => {
    const now = new Date("2026-10-12T20:00:00Z");
    const store = new PendingStore(tempDb(), () => now);
    const req = store.create(input, 24);
    expect(req.id).toMatch(/^req_/);
    expect(req.expires_at).toBe("2026-10-13T20:00:00.000Z");
    expect(req.items.map((i) => i.state)).toEqual(["pending", "pending"]);
  });

  it("first answer wins", () => {
    const store = new PendingStore(tempDb());
    const req = store.create(input, 24);
    expect(store.answer(req.id, { "vault://person/dob": "allow_once" })).toEqual(["vault://person/dob"]);
    expect(store.answer(req.id, { "vault://person/dob": "deny", "vault://home/address": "deny" })).toEqual(["vault://home/address"]);
    const states = Object.fromEntries(store.get(req.id)!.items.map((i) => [i.resource, i.state]));
    expect(states).toEqual({ "vault://person/dob": "approved_once", "vault://home/address": "denied" });
  });

  it("a connector that keeps the text of the agent keeps it next to Superlist, which never does", () => {
    let now = new Date("2026-10-12T20:00:00Z");
    const db = tempDb();
    const log = new SqliteAuditLog(db);
    const store = new PendingStore(db, () => now, log);
    store.clearWith("gcal", 1, { clear: () => ({ cleared: true }), question: () => "Finished.", agentText: "keep" });
    const ask = (connector: "gcal" | "superlist") => store.create({ ...input, purpose: `${connector} purpose`, taskId: "t1", items: [{ uri: `${connector}:request`, description: "d", reason: "r" }],
      payload: { connector, version: 1, payload: { text: "SECRET" }, ...(connector === "superlist" ? { finished: { text: null } } : {}) } }, 1).id;
    // A delivery without a write command: a Superlist read is finished then, and a claimed Calendar change waits for its expiry.
    const [gcal, superlist] = [ask("gcal"), ask("superlist")];
    for (const id of [gcal, superlist]) {
      const uris = store.peek(id)!.items.map((i) => i.resource);
      store.answer(id, Object.fromEntries(uris.map((uri) => [uri, "allow_once" as const])));
      store.claimDelivery(id, uris);
    }
    expect([store.clearFinished(gcal), store.clearFinished(superlist)]).toEqual([false, true]);
    const late = [ask("gcal"), ask("superlist")] as const;
    now = new Date("2026-10-12T22:00:00Z");
    expect(store.sweepFinished()).toBe(2);
    store.sweep();
    for (const id of [gcal, late[0]]) expect(store.peek(id)).toMatchObject({ question: "Finished.", purpose: "gcal purpose", task_id: "t1", payload: { payload: { cleared: true } } });
    for (const id of [superlist, late[1]]) expect(store.peek(id)).toMatchObject({ purpose: "", task_id: null, payload: { payload: { text: null } } });
    expect(JSON.stringify(db.prepare("SELECT * FROM pending_requests").all())).not.toContain("SECRET");
    const entry = (id: string) => log.tail(10).map((t) => t.entry).find((e) => e.request_id === id);
    expect(entry(late[0])).toMatchObject({ tool: "request_expired", purpose: "gcal purpose", task_id: "t1" });
    expect(entry(late[1])).toMatchObject({ tool: "request_expired", purpose: null, task_id: null });
  });

  it("clears a finished request in the way that its connector chose, and a reset of one integration leaves the other alone", () => {
    let now = new Date("2026-10-12T20:00:00Z");
    const db = tempDb();
    const log = new SqliteAuditLog(db);
    const store = new PendingStore(db, () => now, log);
    // Gmail registers a function for its payload. Superlist gives the metadata with each request.
    store.clearWith("gmail", 1, { clear: () => ({ cleared: true }), agentText: "clear" });
    const ask = (connector: "gmail" | "superlist") => store.create({ ...input, purpose: `${connector} purpose`, taskId: "t1", items: [{ uri: `${connector}:request`, description: "d", reason: "r" }],
      payload: { connector, version: 1, payload: { text: "SECRET" }, ...(connector === "superlist" ? { finished: { text: null } } : {}) } }, 1).id;
    const row = (id: string) => store.peek(id)!;
    const cleared = (gmail: string, superlist: string) => {
      expect(row(gmail)).toMatchObject({ purpose: "", task_id: null, payload: { payload: { cleared: true } } });
      expect(row(superlist)).toMatchObject({ purpose: "", task_id: null, payload: { payload: { text: null } } });
      expect(JSON.stringify([row(gmail), row(superlist)])).not.toContain("SECRET");
    };

    const denied = [ask("gmail"), ask("superlist")] as const;
    for (const id of denied) { store.deny(id, row(id).items.map((i) => i.resource)); expect(store.clearFinished(id)).toBe(false); }
    cleared(...denied);

    const open = [ask("gmail"), ask("superlist")] as const;
    expect(store.closeAll("superlist:", "superlist")).toBe(1);
    expect(JSON.stringify(row(open[1]))).not.toContain("SECRET");
    expect(row(open[0])).toMatchObject({ purpose: "gmail purpose", payload: { payload: { text: "SECRET" } }, items: [{ state: "pending" }] });

    // Each sweep serves its own connector, after the expiry.
    const late = ask("superlist");
    now = new Date("2026-10-12T22:00:00Z");
    expect(store.sweepFinished()).toBe(1);
    store.sweep();
    cleared(open[0], late);
    // The entries of the reset and of both expiries have no text of the agent, and the chain holds.
    const entries = log.tail(10).map((t) => t.entry);
    expect(entries.map((e) => e.tool).sort()).toEqual(["owner_decision", "request_expired", "request_expired"]);
    for (const entry of entries) expect(entry).toMatchObject({ purpose: null, task_id: null });
    expect(log.verify().ok).toBe(true);
  });

  it("expires pending items after the TTL", () => {
    let now = new Date("2026-10-12T20:00:00Z");
    const store = new PendingStore(tempDb(), () => now);
    const req = store.create(input, 24);
    now = new Date("2026-10-13T20:00:01Z");
    expect(store.get(req.id)!.items.every((i) => i.state === "expired")).toBe(true);
    expect(store.answer(req.id, { "vault://person/dob": "allow_once" })).toEqual([]);
  });

  it("claimDelivery returns only newly claimed items", () => {
    const store = new PendingStore(tempDb());
    const req = store.create(input, 24);
    store.answer(req.id, { "vault://person/dob": "allow_once" });
    expect(store.claimDelivery(req.id, ["vault://person/dob"])).toEqual(["vault://person/dob"]);
    expect(store.claimDelivery(req.id, ["vault://person/dob"])).toEqual([]);
    expect(store.get(req.id)!.items.find((i) => i.resource === "vault://person/dob")!.state).toBe("delivered");
  });

  it("pending request survives reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-"));
    try {
      const path = join(dir, "warden.db");
      const first = openDb(path);
      const req = new PendingStore(first).create(input, 24);
      first.close();
      const second = openDb(path);
      expect(new PendingStore(second).get(req.id)?.items).toHaveLength(2);
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns undefined for an unknown id", () => {
    expect(new PendingStore(tempDb()).get("req_nope")).toBeUndefined();
  });

  it.each(["allow_once"] as const)("expires %s at the exact deadline before a delivery claim", (answer) => {
    let now = new Date("2026-10-12T20:00:00.000Z");
    const store = new PendingStore(tempDb(), () => now);
    const req = store.create(input, 24);
    store.answer(req.id, { "vault://person/dob": answer });
    now = new Date(req.expires_at);
    expect(store.claimDelivery(req.id, ["vault://person/dob"])).toEqual([]);
    expect(store.get(req.id)?.items.map((item) => item.state)).toEqual(["expired", "expired"]);
  });

  it("a current deny defeats an approval and leaves delivered items unchanged", () => {
    const store = new PendingStore(tempDb());
    const req = store.create(input, 24);
    store.answer(req.id, { "vault://person/dob": "allow_once", "vault://home/address": "allow_once" });
    store.claimDelivery(req.id, ["vault://person/dob"]);
    expect(store.deny(req.id, items.map((item) => item.uri))).toEqual(["vault://home/address"]);
    expect(store.claimDelivery(req.id, ["vault://home/address"])).toEqual([]);
    expect(store.get(req.id)?.items.map((item) => item.state)).toEqual(["delivered", "denied"]);
  });

  it("claims one delivery across two database connections", () => {
    const dir = mkdtempSync(join(tmpdir(), "warden-claim-"));
    const first = openDb(join(dir, "warden.db"));
    const second = openDb(join(dir, "warden.db"));
    try {
      const a = new PendingStore(first);
      const b = new PendingStore(second);
      const req = a.create(input, 24);
      a.answer(req.id, { "vault://person/dob": "allow_once" });
      expect(a.claimDelivery(req.id, ["vault://person/dob", "vault://person/dob"])).toEqual(["vault://person/dob"]);
      expect(b.claimDelivery(req.id, ["vault://person/dob"])).toEqual([]);
    } finally {
      first.close();
      second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rolls back the answer, grant, and delivery when the audit write fails", () => {
    const db = tempDb();
    const store = new PendingStore(db);
    const rules = new RuleStore(db);
    const audit = new SqliteAuditLog(db);
    const req = store.create(input, 24);
    const entry: AuditEntry = { ts: new Date().toISOString(), agent: "codex", tool: "check_request",
      question: "q", purpose: "p", task_id: null, jev: null, items: [], approval_path: "elicitation",
      weak: false, status: "ok", request_id: req.id };
    db.exec("CREATE TRIGGER reject_audit BEFORE INSERT ON audit BEGIN SELECT RAISE(FAIL, 'audit failed'); END;");
    expect(() => db.transaction(() => {
      store.answer(req.id, { "vault://person/dob": "allow_once" });
      legacyGrant(rules, "codex", "vault://person/dob", req.id);
      expect(store.claimDelivery(req.id, ["vault://person/dob"])).toEqual(["vault://person/dob"]);
      audit.append(entry);
    }).immediate()).toThrow(/audit failed/);
    expect(store.get(req.id)?.items.every((item) => item.state === "pending")).toBe(true);
    expect(rules.list()).toEqual([]);
    expect(audit.tail(10)).toEqual([]);
    db.exec("DROP TRIGGER reject_audit");
    db.transaction(() => {
      store.answer(req.id, { "vault://person/dob": "allow_once" });
      legacyGrant(rules, "codex", "vault://person/dob", req.id);
      store.claimDelivery(req.id, ["vault://person/dob"]);
      audit.append(entry);
    }).immediate();
    expect(rules.list()).toHaveLength(1);
    expect(audit.verify()).toEqual({ ok: true });
    expect(store.get(req.id)?.items[0]?.state).toBe("delivered");
  });
});

describe("PendingStore for query approvals", () => {
  const chat = "whatsapp://chat/447700900001@s.whatsapp.net";
  const generic = { uri: MESSAGE_QUERY_ITEM, description: "WhatsApp query", reason: "Approval required." };
  const operation: QueryOperation = { version: 2, op: "search",
    query: { op: "search", query: "house", chat: null, from: null, since: null, until: null, limit: 20 },
    publicArgs: { query: "house", limit: 20 }, scope: [chat], output: "messages",
  };
  const payloadOf = (payload: unknown) => ({ connector: "whatsapp", version: 2, payload });
  const queryInput = { ...input, items: [generic], payload: payloadOf(operation) };

  it.each([
    { name: "empty scope", scope: [], output: "messages" as const },
    { name: "nonempty scope", scope: [chat], output: "messages" as const },
    { name: "clarification", scope: [chat], output: "clarify" as const },
  ])("stores one item for $name", ({ scope, output }) => {
    const store = new PendingStore(tempDb());
    const op = { ...operation, scope, output };
    const request = store.create({ ...queryInput, payload: payloadOf(op) }, 24);
    expect(request).toMatchObject({ approval_mode: "client", payload: payloadOf(op),
      items: [{ resource: MESSAGE_QUERY_ITEM, description: "WhatsApp query", count: null, state: "pending" }],
    });
    expect(request.items).toHaveLength(1);
    expect(store.answer(request.id, { [MESSAGE_QUERY_ITEM]: "allow_once" })).toEqual([MESSAGE_QUERY_ITEM]);
    expect(store.answer(request.id, { [MESSAGE_QUERY_ITEM]: "deny" })).toEqual([]);
    expect(store.claimDelivery(request.id, [MESSAGE_QUERY_ITEM])).toEqual([MESSAGE_QUERY_ITEM]);
    expect(store.claimDelivery(request.id, [MESSAGE_QUERY_ITEM])).toEqual([]);
  });

  const permanentAnswers = [
    { [MESSAGE_QUERY_ITEM]: "always_allow" },
    { [MESSAGE_QUERY_ITEM]: "allow_once", "whatsapp:*": "always_allow" },
  ] as unknown as Array<Record<string, ItemAnswer>>;
  it.each(permanentAnswers)("rejects permanent answers without a partial state change: %j", (answers) => {
    const store = new PendingStore(tempDb());
    const request = store.create(queryInput, 24);
    expect(() => store.answer(request.id, answers)).toThrow(/Invalid approval answer/);
    expect(store.get(request.id)!.items[0]!.state).toBe("pending");
    expect(store.claimDelivery(request.id, [MESSAGE_QUERY_ITEM])).toEqual([]);
  });

  it("rolls back a valid answer when another answer has an invalid value", () => {
    const store = new PendingStore(tempDb());
    const request = store.create(queryInput, 24);
    expect(() => store.answer(request.id, { [MESSAGE_QUERY_ITEM]: "allow_once", unknown: "invalid" as ItemAnswer })).toThrow(/Invalid approval answer/);
    expect(store.get(request.id)!.items[0]!.state).toBe("pending");
  });

  it("cannot claim an approved query at its exact expiry", () => {
    let now = new Date("2026-10-12T20:00:00.000Z");
    const store = new PendingStore(tempDb(), () => now);
    const request = store.create(queryInput, 1);
    store.answer(request.id, { [MESSAGE_QUERY_ITEM]: "allow_once" });
    now = new Date(request.expires_at);
    expect(store.claimDelivery(request.id, [MESSAGE_QUERY_ITEM])).toEqual([]);
    expect(store.get(request.id)!.items[0]!.state).toBe("expired");
  });

  it("preserves legacy chat counts and approval states", () => {
    const db = tempDb();
    const store = new PendingStore(db);
    const request = oldShapeRequest(db, store, { ...input, operation: operation.query,
      items: [{ uri: chat, description: "Fictional chat (9 messages)", reason: "ask", count: 9 }],
    }, 24);
    store.answer(request.id, { [chat]: "allow_once" });
    // Old databases hold approved_always rows. No code writes that state now.
    store["db"].prepare("UPDATE pending_items SET state = 'approved_always' WHERE request_id = ?").run(request.id);
    expect(store.get(request.id)).toMatchObject({ payload: { connector: null, version: null, payload: operation.query },
      items: [{ resource: chat, count: 9, state: "approved_always" }],
    });
    expect(store.claimDelivery(request.id, [chat])).toEqual([chat]);
    expect(store.claimDelivery(request.id, [chat])).toEqual([]);
  });
});
