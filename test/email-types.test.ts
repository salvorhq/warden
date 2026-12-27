import { describe, expect, it } from "vitest";
import { auditArgsOf, describeOperation } from "../src/messages/operation.js";
import { PendingStore } from "../src/pending.js";
import { chatPromptText, ElicitationApprover } from "../src/approvals/elicitation.js";
import { makeApp, tempDb, oldShapeRequest } from "./helpers.js";
import {
  isEmailOperation, isQueryOperation, isV2Operation, sourceOf, SOURCE_LABEL, MESSAGE_QUERY_ITEM,
  type EmailOperation, type QueryOperation,
} from "../src/messages/types.js";

const wa: QueryOperation = {
  version: 2, op: "search", output: "messages", scope: [], publicArgs: { query: "spa" },
  query: { op: "search", query: "spa", chat: null, from: null, since: null, until: null, limit: 20 },
};
const mail: EmailOperation = {
  version: 2, source: "email", op: "search", output: "messages", scope: ["salvor"], selector: null, publicArgs: { query: "spa" },
  query: { op: "search", query: "spa", chat: null, from: null, since: null, until: null, limit: 20, accounts: null, categories: null },
};

describe("operation types", () => {
  it("tells the two V2 kinds apart", () => {
    expect(isV2Operation(wa) && isV2Operation(mail)).toBe(true);
    expect(isQueryOperation(wa)).toBe(true);
    expect(isQueryOperation(mail)).toBe(false);
    expect(isEmailOperation(mail)).toBe(true);
    expect(sourceOf(wa)).toBe("whatsapp");
    expect(sourceOf(mail)).toBe("email");
    expect(SOURCE_LABEL.email).toBe("Email");
  });

  it("names the source in the public summary", () => {
    expect(describeOperation(wa)).toBe('search WhatsApp messages; query="spa"; Includes the attachments of returned messages');
    expect(describeOperation(mail)).toBe('search Email messages; query="spa"; Includes older permitted context from selected email threads; Includes the attachments of returned messages');
  });

  it("withholds a caller's anchor in the audit", () => {
    const around = "email://salvor/msg/opaque-id";
    const op: EmailOperation = { ...mail, op: "read", publicArgs: { around }, query: {
      op: "read", chat: null, around, since: null, until: null, limit: 20, accounts: null, categories: null,
    } };
    expect(auditArgsOf(op)).toEqual({ around: "withheld" });
    expect(describeOperation(op)).not.toContain("older permitted context");
  });

  it("requires one generic email approval item and rejects an always_allow answer", () => {
    const store = new PendingStore(tempDb());
    const input = { agent: "test", question: null, purpose: "Review mail", taskId: null, payload: { connector: "email", version: 2, payload: mail } };
    // The email connector checks the items before the lifecycle stores a request.
    const check = makeApp().emailMessages.connector.payload.check!;
    expect(() => check(mail, [{ uri: "email://addr/a@example.com", description: "A", reason: "ask" }])).toThrow(/generic item/);
    expect(() => check(mail, [{ uri: MESSAGE_QUERY_ITEM, description: "Email query", reason: "ask", count: 2 }])).toThrow(/generic item/);
    expect(() => check(mail, [{ uri: MESSAGE_QUERY_ITEM, description: "Email query", reason: "ask" }])).not.toThrow();
    const request = store.create({ ...input, items: [{ uri: MESSAGE_QUERY_ITEM, description: "Email query", reason: "ask" }] }, 1);
    expect(() => store.answer(request.id, { [MESSAGE_QUERY_ITEM]: "always_allow" as never })).toThrow(/Invalid approval answer/);
    store.answer(request.id, { [MESSAGE_QUERY_ITEM]: "allow_once" });
    expect(store.claimDelivery(request.id, [MESSAGE_QUERY_ITEM])).toEqual([MESSAGE_QUERY_ITEM]);
    expect(store.claimDelivery(request.id, [MESSAGE_QUERY_ITEM])).toEqual([]);
  });

  it("names email in the prompt and offers one-response choices", async () => {
    const prompt = { requestId: "request", agent: "test", question: describeOperation(mail, "client"), purpose: "Review mail",
      items: [{ uri: MESSAGE_QUERY_ITEM, description: "Email query", reason: "ask" }],
      messages: { operation: "search", fieldLimit: 1, query: true as const, label: "Email" } };
    expect(chatPromptText(prompt)).toContain('wants to search your emails for "spa"');
    const approver = new ElicitationApprover(async (args) => {
      expect(args.requestedSchema.properties.query).toMatchObject({ title: "Decision", oneOf: [
        { const: "allow_once" }, { const: "deny" },
      ] });
      return { action: "accept", content: { query: "always_allow" } };
    }, 100, (uri) => uri);
    expect(await approver.request(prompt)).toEqual({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "deny" } });
  });

  it("keeps email owner approval generic and records the correct source", () => {
    const app = makeApp();
    const agent = app.agents.add("email-owner", { approvalMode: "owner" }).agent;
    // The owner sees the caller's own arguments. The normalized selector and the scope that Warden derives stay private.
    // The caller's capital letters tell the two apart: a consistent operation always has the caller's text in publicArgs.
    const chat = "Private@Example.com";
    const operation: EmailOperation = { ...mail, scope: ["private-account"], selector: "email://addr/private@example.com",
      publicArgs: { query: "spa", chat }, query: { ...mail.query, chat } as EmailOperation["query"] };
    const request = oldShapeRequest(app.db, app.pending, { agent: agent.id, approvalMode: "owner", question: null, purpose: "Review mail",
      taskId: null, operation,
      items: [{ uri: MESSAGE_QUERY_ITEM, description: "Email query", reason: "ask" }],
    }, 1);
    const summary = app.owner.show(request.id);
    expect(summary.items).toMatchObject([{ description: "Email query", count: null }]);
    expect(summary).not.toHaveProperty("unreadable");
    expect(summary.operation).toEqual({ op: "search", args: { query: "spa", chat } });
    expect(JSON.stringify(summary)).not.toMatch(/private-account|private@example/);
    expect(() => app.owner.decide(request.id, "always_allow" as never)).toThrow(/Invalid owner decision/);
    expect(app.owner.decide(request.id, "allow_once")).toEqual({ changed: 1, denied: 0 });
    expect(app.rules.list().filter((row) => row.source === "grant")).toEqual([]);
    expect(app.audit.tail(1)[0]?.entry).toMatchObject({ source: "email", question: "search Email messages" });
  });

  it("exposes no private data of an inconsistent stored email request, and the owner can only deny it", () => {
    const app = makeApp();
    const agent = app.agents.add("email-owner", { approvalMode: "owner" }).agent;
    // The selector has no chat argument that explains it, so no connector can read the request.
    const request = oldShapeRequest(app.db, app.pending, { agent: agent.id, approvalMode: "owner", question: null, purpose: "Review mail",
      taskId: null, operation: { ...mail, scope: ["private-account"], selector: "email://addr/private@example.com" },
      items: [{ uri: MESSAGE_QUERY_ITEM, description: "Email query", reason: "ask" }],
    }, 1);
    const summary = app.owner.show(request.id);
    expect(summary).toMatchObject({ unreadable: true, operation: null });
    expect(JSON.stringify(summary)).not.toMatch(/private-account|private@example/);
    expect(() => app.owner.decide(request.id, "allow_once")).toThrow(/The owner can only deny it/);
    expect(app.owner.decide(request.id, "deny")).toEqual({ changed: 1, denied: 1 });
    expect(JSON.stringify(app.audit.tail(10))).not.toMatch(/private-account|private@example/);
  });
});
