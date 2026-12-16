import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { isQueryOperation, type QueryOperation } from "../src/messages/types.js";
import { buildWhatsAppFixture, CHATS } from "./fixtures/whatsapp.js";
import { FakeApprover, makeApp, oldShapeRequest } from "./helpers.js";
import { startTestReader } from "./helpers/reader.js";
import { legacyGrant } from "./legacy-grant.js";

const now = new Date("2026-10-13T12:00:00Z");
const purpose = "Test a fictional query permission";

function normalizeRequestIds(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value).replace(/req_[A-Za-z0-9_-]+/g, "request-id"));
}

describe("independent privacy boundary review", () => {
  it.each(["search", "digest"] as const)("keeps %s pending metadata equal for empty and populated inventories", async (operation) => {
    const responses: unknown[] = [];
    for (const empty of [true, false]) {
      const fixture = buildWhatsAppFixture({ now });
      if (empty) {
        const writer = new Database(fixture.path);
        try { writer.prepare("UPDATE ZWACHATSESSION SET ZHIDDEN = 1").run(); }
        finally { writer.close(); }
      }
      const reader = await startTestReader(fixture.path);
      const app = makeApp({}, () => now, { messageSource: reader.source });
      const agent = app.agents.add("empty-inventory", { approvalMode: "native" }).agent;
      const ctx = { agent, approver: new FakeApprover("none") };
      const check = vi.spyOn(reader.source, "check");
      const count = vi.spyOn(reader.source, "countMatches");
      const search = vi.spyOn(reader.source, "search");
      const digest = vi.spyOn(reader.source, "since");
      const reply = operation === "search"
        ? await app.messages.search(ctx, { query: "house", purpose })
        : await app.messages.digest(ctx, { window: "1h", purpose });
      expect(reply.pending).not.toBeNull();
      expect(reply.chats).toEqual([]);
      expect(check).not.toHaveBeenCalled();
      expect(count).not.toHaveBeenCalled();
      expect(search).not.toHaveBeenCalled();
      expect(digest).not.toHaveBeenCalled();
      responses.push(normalizeRequestIds(reply));
      const id = reply.pending!.request_id;
      const approved = await app.warden.approveRequest(ctx, id, "allow_once");
      expect(approved.pending).toBeNull();
      expect(app.pending.get(id)!.items[0]!.state).toBe("delivered");
      if (empty) expect(approved.chats).toEqual([]);
      else expect(approved.chats!.length).toBeGreaterThan(0);
      await reader.close();
    }
    expect(responses[0]).toEqual(responses[1]);
  });

  it.each(["search", "digest"] as const)("keeps %s approval independent of an ask exception's private inventory", async (operation) => {
    const responses: unknown[] = [];
    for (const state of ["absent", "empty", "matches"] as const) {
      const fixture = buildWhatsAppFixture({ now });
      const writer = new Database(fixture.path);
      try {
        if (state === "absent") writer.prepare("UPDATE ZWACHATSESSION SET ZHIDDEN = 1 WHERE ZCONTACTJID = ?").run(CHATS.family.slice(16));
        if (state === "empty") writer.prepare("DELETE FROM ZWAMESSAGE WHERE ZCHATSESSION = (SELECT Z_PK FROM ZWACHATSESSION WHERE ZCONTACTJID = ?)").run(CHATS.family.slice(16));
      } finally { writer.close(); }
      if (state === "matches") fixture.addMessage({ chat: "family", id: "PRIVATE_MATCH", minutesAgo: 1, text: "A fictional boundary-probe-token." });
      const reader = await startTestReader(fixture.path);
      const app = makeApp({}, () => now, { messageSource: reader.source });
      const agent = app.agents.add("privacy-review", { approvalMode: "native" }).agent;
      const ctx = { agent, approver: new FakeApprover("none") };
      app.rules.setOwnerRule(agent.id, "whatsapp:*", "allow", operation);
      app.rules.setOwnerRule(agent.id, "label:restricted", "ask", operation);
      app.labels.add(CHATS.family, "restricted");
      const check = vi.spyOn(reader.source, "check");
      const count = vi.spyOn(reader.source, "countMatches");
      const search = vi.spyOn(reader.source, "search");
      const digest = vi.spyOn(reader.source, "since");
      const reply = operation === "search"
        ? await app.messages.search(ctx, { query: "boundary-probe-token", purpose })
        : await app.messages.digest(ctx, { window: "1h", purpose });
      expect(reply.pending).not.toBeNull();
      expect(reply.pending!.items).toEqual(["WhatsApp query"]);
      expect(JSON.stringify(reply.pending)).not.toContain(CHATS.family);
      expect(JSON.stringify(reply.pending)).not.toContain("Family group");
      expect(reply.chats.map((chat) => chat.chat)).not.toContain(CHATS.family);
      expect(check).not.toHaveBeenCalled();
      expect(count).not.toHaveBeenCalled();
      for (const [filter] of search.mock.calls) {
        expect(filter.chats).toBeDefined();
        expect(filter.chats).not.toContain(CHATS.family);
      }
      for (const [, options] of digest.mock.calls) {
        expect(options.chats).toBeDefined();
        expect(options.chats).not.toContain(CHATS.family);
      }
      responses.push(normalizeRequestIds(reply));
      const stored = app.pending.get(reply.pending!.request_id)!;
      expect(stored.payload?.connector).toBe("whatsapp");
      expect(isQueryOperation(stored.payload!.payload as QueryOperation)).toBe(true);
      const result = await app.warden.approveRequest(ctx, stored.id, "allow_once");
      expect(result.pending).toBeNull();
      expect(app.pending.get(stored.id)!.items[0]!.state).toBe("delivered");
      expect(result.chats!.map((chat) => chat.chat)).toEqual(state === "matches" ? [CHATS.family] : []);
      await reader.close();
    }
    expect(responses[1]).toEqual(responses[0]);
    expect(responses[2]).toEqual(responses[0]);
  });

  it("queries only an exact grant before approval and performs no global count check", async () => {
    const fixture = buildWhatsAppFixture({ now });
    const reader = await startTestReader(fixture.path);
    const app = makeApp({}, () => now, { messageSource: reader.source });
    const agent = app.agents.add("partial-grant", { approvalMode: "native" }).agent;
    legacyGrant(app.rules, agent.id, CHATS.family, "fictional-prior-approval", "search");
    const check = vi.spyOn(reader.source, "check");
    const count = vi.spyOn(reader.source, "countMatches");
    const search = vi.spyOn(reader.source, "search");
    const reply = await app.messages.search({ agent, approver: new FakeApprover("none") }, { query: "house", purpose, limit: 50 });
    expect(reply.chats.map((chat) => chat.chat)).toEqual([CHATS.family]);
    expect(reply.pending).not.toBeNull();
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0]![0].chats).toEqual([CHATS.family]);
    expect(check).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
  });

  it("does not consume owner approval that arrives during a query for an existing grant", async () => {
    const fixture = buildWhatsAppFixture({ now });
    const reader = await startTestReader(fixture.path);
    const app = makeApp({}, () => now, { messageSource: reader.source });
    const agent = app.agents.add("late-owner", { approvalMode: "owner" }).agent;
    const ctx = { agent, approver: new FakeApprover("none") };
    legacyGrant(app.rules, agent.id, CHATS.family, "fictional-prior-approval", "search");
    const search = reader.source.search.bind(reader.source);
    let requestId = "";
    vi.spyOn(reader.source, "search").mockImplementationOnce(async (filter) => {
      expect(filter.chats).toEqual([CHATS.family]);
      requestId = app.pending.listOwner()[0]!.id;
      const rows = await search(filter);
      app.owner.decide(requestId, "allow_once");
      return rows;
    });
    const first = await app.messages.search(ctx, { query: "house", purpose, limit: 50 });
    expect(first.chats.map((chat) => chat.chat)).toEqual([CHATS.family]);
    expect(first.pending?.request_id).toBe(requestId);
    expect(app.pending.get(requestId)!.items[0]!.state).toBe("approved_once");
    const second = await app.warden.checkRequest(ctx, requestId);
    expect(second.chats!.length).toBeGreaterThan(0);
    expect(second.chats!.map((chat) => chat.chat)).not.toContain(CHATS.family);
    expect(second.pending).toBeNull();
    expect(app.pending.get(requestId)!.items[0]!.state).toBe("delivered");
    const repeated = await app.warden.checkRequest(ctx, requestId);
    expect(repeated.chats).toEqual([]);
  });
  it.each([false, true])("preserves a legacy approval's scope and applies a current deny: %s", async (lateDeny) => {
    const fixture = buildWhatsAppFixture({ now });
    const reader = await startTestReader(fixture.path);
    const app = makeApp({}, () => now, { messageSource: reader.source });
    const agent = app.agents.add("legacy-review", { chatApproval: true }).agent;
    const ctx = { agent, approver: new FakeApprover("none") };
    const request = oldShapeRequest(app.db, app.pending, {
      agent: agent.id, approvalMode: agent.approval_mode, question: "A private legacy chat description", purpose, taskId: null,
      operation: { op: "search", query: "house", chat: null, from: null, since: null, until: null, limit: 50 },
      items: [{ uri: CHATS.marta, description: "Marta Example (2 messages)", reason: "Legacy permission", count: 2 }],
    }, 24);
    app.pending.answer(request.id, { [CHATS.marta]: "allow_once" });
    // Old databases hold approved_always rows. No code writes that state now.
    app.db.prepare("UPDATE pending_items SET state = 'approved_always' WHERE request_id = ?").run(request.id);
    legacyGrant(app.rules, agent.id, CHATS.marta, request.id, "search");
    const originalSearch = reader.source.search.bind(reader.source);
    const search = vi.spyOn(reader.source, "search").mockImplementation(async (filter) => {
      expect(filter.chats).toEqual([CHATS.marta]);
      const rows = await originalSearch(filter);
      if (lateDeny) {
        app.labels.add(CHATS.marta, "late-deny");
        app.rules.setOwnerRule(agent.id, "label:late-deny", "deny", "search");
      }
      return rows;
    });
    const result = await app.warden.checkRequest(ctx, request.id);
    expect(search).toHaveBeenCalledTimes(1);
    expect(result.chats!.map((chat) => chat.chat)).toEqual(lateDeny ? [] : [CHATS.marta]);
    expect(result.pending).toBeNull();
    expect(app.pending.get(request.id)!.items[0]!.state).toBe(lateDeny ? "denied" : "delivered");
    expect(app.rules.list().filter((rule) => rule.source === "grant")).toHaveLength(1);
    expect(app.rules.find(agent.id, CHATS.marta, "grant", "search")).toBeDefined();
    if (lateDeny) expect(app.audit.tail(1)[0]!.entry.items.every((item) => item.delivered_count === 0)).toBe(true);
  });

  it.each(["deny", "expiry", "revocation"] as const)("blocks a text query when %s occurs during private metadata access", async (change) => {
    const fixture = buildWhatsAppFixture({ now });
    const reader = await startTestReader(fixture.path);
    let clock = new Date(now);
    let authorized = true;
    const app = makeApp({}, () => clock, { messageSource: reader.source });
    const agent = app.agents.add("metadata-race", { approvalMode: "native" }).agent;
    const ctx = { agent, approver: new FakeApprover("none"), isAuthorized: () => authorized };
    const first = await app.messages.read(ctx, { chat: CHATS.family, purpose });
    const originalList = reader.source.listChats.bind(reader.source);
    vi.spyOn(reader.source, "listChats").mockImplementationOnce(async (options) => {
      const chats = await originalList(options);
      if (change === "deny") app.rules.setOwnerRule(agent.id, CHATS.family, "deny", "read");
      if (change === "expiry") clock = new Date(clock.getTime() + 25 * 3_600_000);
      if (change === "revocation") authorized = false;
      return chats;
    });
    const read = vi.spyOn(reader.source, "read");
    const result = await app.warden.approveRequest(ctx, first.pending!.request_id, "allow_once");
    expect(result.chats).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });

  it.each([1, 2, 3])("rechecks raw-name authority after metadata read %s", async (changeAt) => {
    for (const name of ["Family group", "Marta"]) {
      const fixture = buildWhatsAppFixture({ now });
      const reader = await startTestReader(fixture.path);
      const app = makeApp({}, () => now, { messageSource: reader.source });
      const agent = app.agents.add("name-race", { approvalMode: "native" }).agent;
      const ctx = { agent, approver: new FakeApprover("none") };
      app.rules.setOwnerRule(agent.id, "whatsapp:*", "allow", "read");
      for (const uri of [CHATS.family, CHATS.marta, CHATS.martaSilva]) {
        legacyGrant(app.rules, agent.id, uri, "fictional-exact-grant", "read");
      }
      const originalList = reader.source.listChats.bind(reader.source);
      let calls = 0;
      vi.spyOn(reader.source, "listChats").mockImplementation(async (options) => {
        const chats = await originalList(options);
        if (++calls === changeAt) app.rules.setOwnerRule(agent.id, "whatsapp:*", "ask", "read");
        return chats;
      });
      const read = vi.spyOn(reader.source, "read");
      const reply = await app.messages.read(ctx, { chat: name, purpose });
      expect(reply.chats).toEqual([]);
      expect(reply.candidates).toBeUndefined();
      expect(read).toHaveBeenCalledTimes(changeAt === 3 && name === "Family group" ? 1 : 0);
      if (changeAt === 1) expect(reply.pending).not.toBeNull();
      else expect(reply.status).toBe("not_available");
      expect(app.audit.tail(1)[0]!.entry.items.every((item) => item.delivered_count === 0)).toBe(true);
      await reader.close();
    }
  });

});
