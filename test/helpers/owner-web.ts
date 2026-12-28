import { createWebFetchHandler } from "../../src/handlers/web.js";
import { LOCAL_TENANT } from "../../src/ports/auth.js";
import { localAdmin } from "../../src/runtime/local-admin.js";
import { WebOriginPolicy } from "../../src/transports/origin.js";
import { DiskAssetManifest } from "../../src/web/assets.js";
import { expect } from "vitest";
import type { makeApp } from "../helpers.js";

const HOST = "owner.warden.example";
const settings = { load: async () => { throw new Error("no settings"); }, update: async () => { throw new Error("no settings"); } } as never;
/** The pages of the owner, for a signed-in owner. */
export async function ownerWeb(app: ReturnType<typeof makeApp>, hosted = false) {
  const { admin, close } = localAdmin(app, { settings, webTokenPath: "/nonexistent/web-token" });
  const handler = createWebFetchHandler(app, { tenant: LOCAL_TENANT, admin, assets: new DiskAssetManifest(), originPolicy: new WebOriginPolicy(new Set([HOST])), hosted: { enabled: hosted },
    ownerAuth: { authenticate: async () => ({ tenant: LOCAL_TENANT, user: "sam", csrf: "c".repeat(43) }) } });
  const get = async (path: string) => {
    const answer = await handler(new Request(`https://${HOST}${path}`, { headers: { host: HOST } }));
    expect(answer.status, path).toBe(200);
    return (await answer.text()).replaceAll("&quot;", '"').replaceAll("&#34;", '"').replaceAll("&#39;", "'");
  };
  return { admin, close, get };
}
