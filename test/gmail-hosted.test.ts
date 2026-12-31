import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { GMAIL_MODIFY } from "../src/google/oauth.js";
import { createWebFetchHandler } from "../src/handlers/web.js";
import { buildMcpServer } from "../src/mcp/server.js";
import { createTenantContext } from "../src/tenant-context.js";
import { RuleChanges } from "../src/web/rule-changes.js";
import { LOCAL_TENANT } from "../src/ports/auth.js";
import { HOSTED } from "../src/ports/profile.js";
import { localAdmin } from "../src/runtime/local-admin.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import { makeApp, noGoogleFetch, testConfig } from "./helpers.js";
import { ALL_SCOPES, hostedApp, hostedPorts } from "./helpers/hosted-app.js";

describe("a hosted context without the port has no Gmail write path", () => {
  it("has no flow and no connector, and lists no Gmail write tool, also with gmail.modify", async () => {
    const { app } = hostedApp({ scope: `${ALL_SCOPES} ${GMAIL_MODIFY}` });
    expect(app.gmail).toBeNull();
    // The hosted service opts in with the port.
    expect(createTenantContext({ ...hostedPorts(), gmailWriteFetch: noGoogleFetch }, { googleFetch: noGoogleFetch, watch: false }).gmail !== null).toBe(true);
    expect(app.lifecycle.connectors().map((c) => c.id)).not.toContain("gmail");
    app.toolSet.available = () => true;
    const server = buildMcpServer(app, testConfig(), app.agents.add("hosted-bot").agent);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "1" });
    await Promise.all([server.connect(b), client.connect(a)]);
    const { tools } = await client.listTools();
    expect(tools.filter((t) => t.name.startsWith("gmail_"))).toEqual([]);
    expect(JSON.stringify(tools.find((t) => t.name === "check_request")!.outputSchema)).not.toContain("draft_id");
    await client.close(); await server.close();
  });

  it("the texts for agents name the purpose check in self-hosted Warden only", async () => {
    for (const hosted of [true, false]) {
      const app = hosted ? createTenantContext({ ...hostedPorts(), gmailWriteFetch: noGoogleFetch }, { googleFetch: noGoogleFetch, watch: false }) : makeApp({}, undefined, { googleFetch: noGoogleFetch });
      app.toolSet.available = () => true;
      const server = buildMcpServer(app, testConfig(), app.agents.add("text-bot").agent);
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "t", version: "1" });
      await Promise.all([server.connect(b), client.connect(a)]);
      const { tools } = await client.listTools();
      const texts = [client.getInstructions()!, tools.find((t) => t.name === "gmail_create_draft")!.description!];
      expect(texts[0]).toContain(`unless the owner has an Ask rule for new drafts${hosted ? "" : " or the purpose does not fit"}. Other changes`);
      expect(texts[1]).toContain(`only when an Ask rule for new drafts covers it${hosted ? "" : ", or when the purpose does not fit"}. A Deny rule blocks it.`);
      for (const text of texts) expect(text.includes("purpose does not fit")).toBe(!hosted);
      await client.close(); await server.close();
    }
  });

  it("localAdmin reports no Gmail write access and refuses each Gmail change rule in the hosted profile only, except an ask and a deny for new drafts", async () => {
    for (const hosted of [true, false]) {
      const app = makeApp({}, undefined, { googleFetch: noGoogleFetch, ...(hosted ? { ports: { profile: HOSTED } } : {}) });
      app.emailAccounts.add("work", "alex@salvor.example", "api");
      app.emailAccounts.setStatus("work", "ok");
      app.googleTokens.save("work", { access_token: "at-fictional", refresh_token: "rt-fictional", expires_at: Date.now() + 86_400_000, scope: `${ALL_SCOPES} ${GMAIL_MODIFY}` });
      const settings = { load: async () => { throw new Error("no settings"); }, update: async () => { throw new Error("no settings"); } } as never;
      const { admin, close } = localAdmin(app, { settings, webTokenPath: "/nonexistent/web-token" });
      try {
        for (const status of [await admin.connections.localStatus!(), await admin.connections.status()]) {
          expect("gmail" in status).toBe(!hosted);
          if (!hosted) expect(status.gmail).toMatchObject([{ write: true }]);
        }
        const input = (operation: string) => ({ agent: "*", decision: "deny", operation, note: "" }) as never;
        const kept = await admin.rules.create("email:work:*", input("*"));
        const drafts = await admin.rules.create("email:work:*", input("create"));
        if (hosted) {
          await expect(admin.rules.update(drafts.id, { ...input("create") as object, decision: "allow" } as never)).rejects.toThrow("A new Gmail draft needs no Allow rule.");
          expect(await admin.rules.update(drafts.id, { ...input("create") as object, decision: "ask" } as never)).toMatchObject({ decision: "ask", operation: "create" });
        }
        for (const operation of ["update", "move", "delete"]) {
          if (!hosted) { await admin.rules.create("email:work:*", input(operation)); continue; }
          await expect(admin.rules.create("email:work:*", input(operation))).rejects.toThrow(/rules can limit changes of this kind/);
          await expect(admin.rules.update(kept.id, input(operation))).rejects.toThrow(/rules can limit changes of this kind/);
        }
        expect(await admin.rules.list()).toHaveLength(hosted ? 2 : 5);
      } finally { close(); app.close(); }
    }
  });

  it("the rule forms name new drafts and no other Gmail change, and self-hosted Warden names each one", async () => {
    const HOST = "owner.warden.example";
    for (const hosted of [true, false]) {
      const app = makeApp({}, undefined, { googleFetch: noGoogleFetch, ...(hosted ? { ports: { profile: HOSTED } } : {}) });
      app.agents.add("codex");
      const settings = { load: async () => { throw new Error("no settings"); }, update: async () => { throw new Error("no settings"); } } as never;
      const { admin, close } = localAdmin(app, { settings, webTokenPath: "/nonexistent/web-token" });
      try {
        const handler = createWebFetchHandler(app, { tenant: LOCAL_TENANT, admin, assets: new DiskAssetManifest(), originPolicy: new WebOriginPolicy(new Set([HOST])), hosted: { enabled: hosted },
          ownerAuth: { authenticate: async () => ({ tenant: LOCAL_TENANT, user: "sam", csrf: "c".repeat(43) }) } });
        const get = async (path: string) => {
          const answer = await handler(new Request(`https://${HOST}${path}`, { headers: { host: HOST } }));
          expect(answer.status, path).toBe(200);
          return answer.text();
        };
        const { id } = await admin.rules.create("email:work:*", { agent: "codex", decision: "deny", operation: "*", note: "" } as never);
        const notion = await admin.rules.create("notion:*", { agent: "codex", decision: "deny", operation: "*", note: "" } as never);
        const edit = await get(`/rules/${id}/edit`);
        const pages = [edit, await get(`/rules/${notion.id}/edit`), await get("/rules"), await get("/audit")];
        const all = pages.join("\n");
        const words = ['data-source="gmail"', "|gmail", "change drafts in", "change labels in", "delete drafts or trash messages in", "Gmail labels"];
        // The owner can set an ask or a deny for new drafts in both products (HAR-130).
        // A Deny on email stops each change and each send in both too.
        for (const word of ["save new drafts in", "saves new drafts in", "Gmail drafts", "read, change or send"]) expect(all, word).toContain(word);
        for (const word of words) {
          if (hosted) expect(all, word).not.toContain(word);
          else expect(all.replaceAll("&quot;", '"').replaceAll("&#34;", '"'), word).toContain(word);
        }
        // The email form of the hosted service offers a new draft and no other change. The form of another integration offers each one.
        for (const operation of ["create", "update", "move", "delete"]) {
          expect(edit.includes(`<option value="${operation}"`), operation).toBe(!hosted || operation === "create");
          expect(pages[1]).toContain(`<option value="${operation}"`);
        }
        expect(edit).toContain('<option value="search"');
        expect(edit).toContain("Now: Never let Codex read, change or send email in your work account.");
      } finally { close(); app.close(); }
    }
  });

  it("the default rule changes still refuse each Gmail change rule, except an ask and a deny for new drafts", () => {
    const { app, db } = hostedApp();
    const changes = new RuleChanges(db, app.rules, app.audit);
    const draft = (decision: string) => changes.create("email:work:*", { agent: "*", decision, operation: "create", note: "" } as never);
    expect(() => draft("allow")).toThrow("A new Gmail draft needs no Allow rule. Choose Deny or Ask.");
    expect(draft("ask")).toMatchObject({ decision: "ask", operation: "create" });
    for (const operation of ["update", "move", "delete"]) {
      expect(() => changes.create("email:work:*", { agent: "*", decision: "deny", operation, note: "" } as never)).toThrow(/rules can limit changes of this kind/);
    }
  });
});
