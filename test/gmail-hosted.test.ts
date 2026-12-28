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

describe("a hosted context has no Gmail write path", () => {
  it("has no flow and no connector, and lists no Gmail write tool, also with gmail.modify", async () => {
    const { app } = hostedApp({ scope: `${ALL_SCOPES} ${GMAIL_MODIFY}` });
    expect(app.gmail).toBeNull();
    // The hosted profile wins over the port that only self-hosted Warden gives.
    expect(createTenantContext({ ...hostedPorts(), gmailWriteFetch: noGoogleFetch }, { googleFetch: noGoogleFetch, watch: false }).gmail).toBeNull();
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

  it("localAdmin reports no Gmail write access and refuses each Gmail change rule in the hosted profile only", async () => {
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
        for (const operation of ["create", "update", "move", "delete"]) {
          if (!hosted) { await admin.rules.create("email:work:*", input(operation)); continue; }
          await expect(admin.rules.create("email:work:*", input(operation))).rejects.toThrow(/rules can limit changes of this kind/);
          await expect(admin.rules.update(kept.id, input(operation))).rejects.toThrow(/rules can limit changes of this kind/);
        }
        expect(await admin.rules.list()).toHaveLength(hosted ? 1 : 5);
      } finally { close(); app.close(); }
    }
  });

  it("the rule forms have no Gmail write words, and self-hosted Warden has them", async () => {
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
        const words = ['data-source="gmail"', "|gmail", "save new drafts in", "saves new drafts in", "change drafts in", "change labels in", "delete drafts or trash messages in", "Gmail drafts", "Gmail labels", "read, change or send"];
        for (const word of words) {
          if (hosted) expect(all, word).not.toContain(word);
          else expect(all.replaceAll("&quot;", '"').replaceAll("&#34;", '"'), word).toContain(word);
        }
        // The email form of the hosted service offers no change. The form of another integration does.
        for (const operation of ["create", "update", "move", "delete"]) {
          expect(edit.includes(`<option value="${operation}"`), operation).toBe(!hosted);
          expect(pages[1]).toContain(`<option value="${operation}"`);
        }
        expect(edit).toContain('<option value="search"');
        expect(edit).toContain(hosted ? "Now: Never let Codex read email in your work account." : "Now: Never let Codex read, change or send email in your work account.");
      } finally { close(); app.close(); }
    }
  });

  it("the default rule changes still refuse each Gmail change rule", () => {
    const { app, db } = hostedApp();
    const changes = new RuleChanges(db, app.rules, app.audit);
    for (const operation of ["create", "update", "move", "delete"]) {
      expect(() => changes.create("email:work:*", { agent: "*", decision: "deny", operation, note: "" } as never)).toThrow(/rules can limit changes of this kind/);
    }
  });
});
