import { describe, expect, it } from "vitest";
import { AgentStore, hashToken } from "../src/agents.js";
import { tempDb } from "./helpers.js";
import { RuleStore } from "../src/rules.js";
import { PendingStore } from "../src/pending.js";

describe("AgentStore", () => {
  it("creates an agent and verifies its token", () => {
    const db = tempDb();
    const store = new AgentStore(db);
    const { agent, token } = store.add("claude-code");
    expect(token).toMatch(/^wdn_[A-Za-z0-9_-]{43}$/);
    expect(store.verify(token)?.id).toBe(agent.id);
    expect(store.verify(token + "x")).toBeUndefined();
  });

  it("stores only the hash", () => {
    const db = tempDb();
    const { token } = new AgentStore(db).add("codex");
    const row = db.prepare("SELECT token_hash FROM agents WHERE id = 'codex'").get() as { token_hash: string };
    expect(row.token_hash).toBe(hashToken(token));
    expect(JSON.stringify(db.prepare("SELECT * FROM agents").all())).not.toContain(token);
  });

  it("keeps chat approval and prompt wait", () => {
    const store = new AgentStore(tempDb());
    const { agent } = store.add("grok-bot", { chatApproval: true, promptWaitS: 30 });
    expect(agent).toMatchObject({ chat_approval: true, prompt_wait_s: 30 });
  });

  it("setApprovalMode keeps the token, and owner mode turns chat approval off", () => {
    const store = new AgentStore(tempDb());
    const { token } = store.add("codex", { chatApproval: true });
    expect(store.setApprovalMode("codex", "client")).toMatchObject({ approval_mode: "client", chat_approval: true });
    expect(store.setApprovalMode("codex", "owner")).toMatchObject({ approval_mode: "owner", chat_approval: false });
    expect(store.setApprovalMode("codex", "client")).toMatchObject({ approval_mode: "client", chat_approval: false });
    expect(store.verify(token)?.id).toBe("codex");
  });

  it("refuses the removed native mode", () => {
    const store = new AgentStore(tempDb());
    expect(() => store.add("codex", { approvalMode: "native" as never })).toThrow(/approval mode/i);
    store.add("codex");
    expect(() => store.setApprovalMode("codex", "native" as never)).toThrow(/approval mode/i);
    expect(store.get("codex")).toMatchObject({ approval_mode: "client", chat_approval: false });
  });

  it("rejects bad ids, '*' and duplicates", () => {
    const store = new AgentStore(tempDb());
    expect(() => store.add("*")).toThrow();
    expect(() => store.add("Bad Id")).toThrow();
    store.add("codex");
    expect(() => store.add("codex")).toThrow(/exists/);
  });

  it("removes an agent", () => {
    const store = new AgentStore(tempDb());
    const { token } = store.add("codex");
    expect(store.remove("codex")).toBe(true);
    expect(store.verify(token)).toBeUndefined();
  });

  it("renames an agent without changing its token, rules, or request ownership", () => {
    const db = tempDb();
    const store = new AgentStore(db);
    const { token, agent } = store.add("old-client", { chatApproval: true, promptWaitS: 12 });
    const rules = new RuleStore(db);
    rules.setOwnerRule("old-client", "vault://person/dob", "deny");
    const pending = new PendingStore(db);
    const request = pending.create({ agent: "old-client", question: "DOB?", purpose: "Test ownership", taskId: null, items: [{ uri: "vault://person/dob", description: "A fictional date", reason: "ask" }] }, 24);
    expect(store.rename("old-client", "new-client")).toEqual({ ...agent, id: "new-client" });
    expect(store.verify(token)?.id).toBe("new-client");
    expect(store.get("old-client")).toBeUndefined();
    expect(rules.list()[0]?.agent).toBe("new-client");
    expect(pending.get(request.id)?.agent).toBe("new-client");
  });

  it("rejects a rename into another identity without changing either token", () => {
    const db = tempDb();
    const store = new AgentStore(db);
    const old = store.add("old-client");
    const occupied = store.add("occupied");
    expect(() => store.rename("old-client", "occupied")).toThrow(/state/);
    new RuleStore(db).setOwnerRule("orphan", "vault://person/dob", "allow");
    expect(() => store.rename("old-client", "orphan")).toThrow(/state/);
    expect(store.verify(old.token)?.id).toBe("old-client");
    expect(store.verify(occupied.token)?.id).toBe("occupied");
    expect(() => store.rename("old-client", "../bad")).toThrow();
  });

  it.each([0, -1, NaN, Infinity])("rejects an invalid prompt wait %s", (promptWaitS) => {
    const store = new AgentStore(tempDb());
    expect(() => store.add("agent", { promptWaitS })).toThrow(/positive/);
  });
});
