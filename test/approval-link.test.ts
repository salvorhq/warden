import { afterEach, describe, expect, it, vi } from "vitest";
import { hostedWording, selfHostedWording } from "../src/approvals/wording.js";
import { approvalOrigin } from "../src/ports/approval-notify.js";
import { createWebFetchHandler } from "../src/handlers/web.js";
import { LOCAL_TENANT } from "../src/ports/auth.js";
import type { AdminApi } from "../src/ports/admin.js";
import { WebOriginPolicy } from "../src/transports/origin.js";
import { DiskAssetManifest } from "../src/web/assets.js";
import { buildApp } from "../src/app.js";
import { SourceUnavailableError } from "../src/messages/types.js";
import { GmailApiAdapter } from "../src/messages/email/gmail-api.js";
import { GmailMcpAdapter } from "../src/messages/email/gmail-mcp.js";
import { FakeCalendarApi } from "./helpers/fake-calendar.js";
import { FakeDriveApi } from "./helpers/fake-drive.js";
import { approvedRequest, CONNECTORS, contextFor, openWorld } from "./golden/worlds.js";
import { FakeApprover, FICTIONAL, StubResolver, tempDb, testConfig } from "./helpers.js";

/** Task: a pending answer gives the exact link of the request, so a client without cards does not guess it. */
const HOST = "box.example";
const CSRF = "c".repeat(43);
afterEach(() => vi.restoreAllMocks());

type Pending = { request_id: string; message: string; approval_url?: string };

function vaultApp(extra: string) {
  const app = buildApp(testConfig(extra), tempDb(), new StubResolver({ "vault://person/dob": { relevance: 0.9, purposeFit: 0.9 } }), undefined, { whatsappEnabled: () => false });
  for (const [key, value] of Object.entries(FICTIONAL)) app.vault.set(key, value);
  const ask = async (mode: "owner" | "client") => {
    const agent = app.agents.add(`agent-${mode}`, { approvalMode: mode }).agent;
    return await app.warden.ask({ agent, approver: new FakeApprover("none") }, { question: "date of birth?", purpose: "Fill in a form" }) as unknown as { pending: Pending };
  };
  return { app, ask };
}

describe("the approval link of a pending answer", () => {
  it("every connector gives the field and the same link in the message", async () => {
    for (const id of CONNECTORS) {
      const world = await openWorld(id);
      const { pending } = await world.read(contextFor(world, new FakeApprover("none"), "owner")) as { pending: Pending };
      const link = `/approvals/${pending.request_id}`;
      expect([id, pending.approval_url]).toEqual([id, link]);
      expect([id, pending.message.includes(` ${link} `)]).toEqual([id, true]);
    }
  });

  it("with web.approval_origin the link is absolute, and a space ends it in the message", async () => {
    const { pending } = await vaultApp('web: { approval_origin: "https://box.ts.net:7443" }').ask("owner");
    expect(pending.approval_url).toBe(`https://box.ts.net:7443/approvals/${pending.request_id}`);
    expect(pending.message).toContain(` ${pending.approval_url} `);
  });

  it("the origin comes from approval_origin, else from the first web address of public_origins", () => {
    const web = (extra: string) => testConfig(`web: { ${extra} }`).web;
    expect(approvalOrigin(web('approval_origin: "https://a.example", public_origins: ["https://b.example"]'))).toBe("https://a.example");
    expect(approvalOrigin(web('public_origins: ["ftp://c.example", "https://b.example:7443/x"]'))).toBe("https://b.example:7443");
    expect(approvalOrigin(web("port: 7420"))).toBeUndefined();
  });

  it("a client request gets the same link, because the owner can answer every request in the web app", async () => {
    const { ask } = vaultApp('web: { approval_origin: "https://box.ts.net:7443" }');
    const { pending } = await ask("client");
    expect(pending.approval_url).toBe(`https://box.ts.net:7443/approvals/${pending.request_id}`);
    expect(pending.message).toContain(` ${pending.approval_url} `);
  });

  it("an approved request that failed at the source asks for a retry, never for a second approval (review m3)", async () => {
    const outage = async () => { throw new SourceUnavailableError("fictional outage"); };
    /** The methods of a fake provider that fail. */
    const fail = (target: object, names: string[]) => { for (const name of names) vi.spyOn(target as Record<string, () => Promise<never>>, name).mockImplementation(outage); };
    for (const id of ["gmail", "calendar", "drive"] as const) {
      const world = await openWorld(id);
      const { ctx, requestId, first } = await approvedRequest(world);
      expect(first.pending).toHaveProperty("approval_url", `/approvals/${requestId}`);
      if (id === "gmail") for (const adapter of [GmailApiAdapter.prototype, GmailMcpAdapter.prototype]) fail(adapter, ["search", "thread", "body"]);
      if (id === "calendar") fail(FakeCalendarApi.prototype, ["calendars", "events"]);
      if (id === "drive") fail(FakeDriveApi.prototype, ["get", "download", "export"]);
      const { pending } = await world.app.warden.checkRequest(ctx, requestId) as { pending: Pending };
      expect([id, pending?.request_id]).toEqual([id, requestId]);
      expect([id, pending]).toEqual([id, expect.not.objectContaining({ approval_url: expect.anything() })]);
      expect([id, pending.message]).toEqual([id, expect.stringMatching(/Call check_request to retry this approved (?:query|request)\./)]);
      expect([id, /needs the owner's approval|\/approvals\/|warden approval/.test(pending.message)]).toEqual([id, false]);
      vi.restoreAllMocks();
    }
  });

  it("no link when no item of the request waits", () => {
    const { app } = vaultApp("");
    const fields = (states?: string[]) => app.lifecycle.pendingFields({ id: "req_1", ...(states ? { items: states.map((state) => ({ state })) } : {}) });
    expect([fields(), fields(["approved_once", "pending"]), fields(["approved_once"]), fields(["denied", "delivered"])]).toEqual([{ approval_url: "/approvals/req_1" }, { approval_url: "/approvals/req_1" }, {}, {}]);
  });

  it("the hosted words name the link, and no local command", () => {
    const url = "https://app.salvorsecurity.com/approvals/req_1";
    for (const text of [hostedWording.ownerReview("req_1", url), hostedWording.ownerRun("req_1", url)]) {
      expect(text).toContain(` ${url} `);
      expect(text).toContain("check_request");
      expect(text).not.toMatch(/warden approval|Warden Mac/);
    }
    expect(selfHostedWording.ownerRun("req_1", url)).toContain("warden approval show req_1");
  });

  it("a GET of the link as the owner opens exactly that request", async () => {
    const world = await openWorld("vault");
    const ctx = contextFor(world, new FakeApprover("none"), "owner");
    const ids: Pending[] = [];
    for (let n = 0; n < 2; n++) ids.push((await world.read(ctx) as { pending: Pending }).pending);
    const admin = {
      agents: { list: async () => world.app.agents.list() },
      approvals: { show: async (id: string) => world.app.owner.show(id), list: async () => world.app.owner.list() },
    } as unknown as AdminApi;
    const handler = createWebFetchHandler(world.app, { tenant: LOCAL_TENANT, admin, assets: new DiskAssetManifest(), originPolicy: new WebOriginPolicy(new Set([HOST])),
      ownerAuth: { authenticate: async () => ({ tenant: LOCAL_TENANT, user: "sam", csrf: CSRF }) } });
    const page = await handler(new Request(`https://${HOST}${ids[0]!.approval_url}`, { headers: { host: HOST } }));
    const body = await page.text();
    expect(page.status).toBe(200);
    expect(body).toContain("<h1>Approval request</h1>");
    expect(body).toContain(`action="/approvals/${ids[0]!.request_id}"`);
    expect(body).not.toContain(ids[1]!.request_id);
  });
});
