import { describe, expect, it } from "vitest";
import { LabelStore } from "../src/messages/labels.js";
import { PendingStore } from "../src/pending.js";
import { RuleStore } from "../src/rules.js";
import { tempDb, oldShapeRequest } from "./helpers.js";
import { legacyGrant } from "./legacy-grant.js";

const MARTA = "whatsapp://chat/447700900001@s.whatsapp.net";
const FAMILY = "whatsapp://chat/120363000000000001@g.us";

describe("LabelStore", () => {
  it("adds, lists and removes chat labels", () => {
    const labels = new LabelStore(tempDb());
    labels.add(MARTA, "family");
    labels.add(FAMILY, "family");
    labels.add(FAMILY, "legal");
    labels.add(FAMILY, "legal");
    expect(labels.labelsOf(FAMILY)).toEqual(["family", "legal"]);
    expect(labels.chatsOf("family")).toEqual([FAMILY, MARTA].sort());
    expect(labels.list()).toEqual([{ name: "family", chats: 2 }, { name: "legal", chats: 1 }]);
    expect(labels.remove(FAMILY, "legal")).toBe(true);
    expect(labels.remove(FAMILY, "legal")).toBe(false);
    expect(labels.list()).toEqual([{ name: "family", chats: 2 }, { name: "legal", chats: 0 }]);
  });

  it("rejects bad label names and bad chat URIs", () => {
    const labels = new LabelStore(tempDb());
    expect(() => labels.add(MARTA, "Family")).toThrow(/label name/);
    expect(() => labels.add(MARTA, "-x")).toThrow(/label name/);
    expect(() => labels.add("Marta Example", "family")).toThrow(/chat URI/);
  });
});

describe("rules with operations", () => {
  it("keeps one owner rule per operation and prefers the exact operation", () => {
    const rules = new RuleStore(tempDb());
    rules.setOwnerRule("codex", MARTA, "deny");
    rules.setOwnerRule("codex", MARTA, "allow", "digest");
    expect(rules.findFor("codex", MARTA, "owner", "digest")).toMatchObject({ decision: "allow", operation: "digest" });
    expect(rules.findFor("codex", MARTA, "owner", "search")).toMatchObject({ decision: "deny", operation: "*" });
    rules.setOwnerRule("codex", MARTA, "ask", "digest");
    expect(rules.list().filter((r) => r.resource === MARTA)).toHaveLength(2);
  });

  it("stores a grant for one operation only", () => {
    const rules = new RuleStore(tempDb());
    legacyGrant(rules, "codex", MARTA, "req_1", "digest");
    expect(rules.find("codex", MARTA, "grant", "digest")).toMatchObject({ decision: "allow", created_by_request: "req_1" });
    expect(rules.find("codex", MARTA, "grant", "search")).toBeUndefined();
    expect(rules.find("codex", MARTA, "grant")).toBeUndefined();
  });

  it("keeps vault rules on '*'", () => {
    const rules = new RuleStore(tempDb());
    rules.setOwnerRule("*", "vault://person/dob", "deny");
    expect(rules.find("*", "vault://person/dob", "owner")).toMatchObject({ operation: "*", decision: "deny" });
    expect(() => rules.setOwnerRule("*", MARTA, "deny", "write" as never)).toThrow(/operation/);
  });
});

describe("pending message operation", () => {
  it("stores and returns the operation arguments", () => {
    const db = tempDb();
    const pending = new PendingStore(db);
    const operation = { op: "digest" as const, since: "2026-10-12T21:00:00Z", include_archived: true, per_chat: 50 };
    const request = oldShapeRequest(db, pending, {
      agent: "codex", question: "digest since 2026-10-12T21:00:00Z", purpose: "Fictional digest", taskId: null,
      items: [{ uri: FAMILY, description: "Family group (5 messages)", reason: "rule: ask (default)", count: 5 }], operation,
    }, 24);
    expect(pending.get(request.id)!.payload).toEqual({ connector: null, version: null, payload: operation });
    expect(pending.get(request.id)!.items[0]!.count).toBe(5);
    const vault = pending.create({ agent: "codex", question: "DOB?", purpose: "Fictional", taskId: null,
      items: [{ uri: "vault://person/dob", description: "DOB", reason: "ask" }] }, 24);
    expect(pending.get(vault.id)!.payload).toBeNull();
    expect(pending.get(vault.id)!.items[0]!.count).toBeNull();
  });
});
