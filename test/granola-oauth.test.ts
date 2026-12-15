import { afterEach, describe, expect, it } from "vitest";
import { authorizationUrl, discover, exchangeCode, GranolaNeedsReconnectError, newState, pkcePair, refreshAccess, registerClient } from "../src/granola/oauth.js";
import { startFakeGranola } from "./helpers/fake-granola.js";

let fake: Awaited<ReturnType<typeof startFakeGranola>> | undefined;
afterEach(async () => { await fake?.close(); fake = undefined; });

describe("Granola OAuth", () => {
  it("discovers the authorization server from the resource metadata", async () => {
    fake = await startFakeGranola();
    const server = await discover(fake.mcpUrl);
    expect(server).toMatchObject({ authorization_endpoint: `${fake.base}/authorize`, token_endpoint: `${fake.base}/token`, registration_endpoint: `${fake.base}/register` });
  });

  it("refuses an insecure endpoint", async () => {
    const fetchImpl = (async (url: string) => {
      if (String(url).includes("protected-resource")) return Response.json({ authorization_servers: ["http://evil.example"] });
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;
    await expect(discover("https://mcp.example/mcp", fetchImpl)).rejects.toThrow(/insecure/);
  });

  it("registers a public client with dynamic client registration", async () => {
    fake = await startFakeGranola();
    const server = await discover(fake.mcpUrl);
    const client = await registerClient(server, "http://127.0.0.1:5555/callback");
    expect(client).toMatchObject({ client_id: "client-1", client_secret: null, redirect_uri: "http://127.0.0.1:5555/callback" });
    expect(fake.registrations[0]).toMatchObject({
      client_name: "Warden", redirect_uris: ["http://127.0.0.1:5555/callback"], token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
    });
  });

  it("builds a PKCE S256 authorization URL that names the resource", async () => {
    fake = await startFakeGranola();
    const server = await discover(fake.mcpUrl);
    const client = await registerClient(server, "http://127.0.0.1:5555/callback");
    const { challenge } = pkcePair();
    const url = new URL(authorizationUrl(server, client, { state: newState(), challenge, resource: fake.mcpUrl }));
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe(challenge);
    expect(url.searchParams.get("resource")).toBe(fake.mcpUrl);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toBe("offline_access");
  });

  it("exchanges a code only with the right verifier", async () => {
    fake = await startFakeGranola({ expiresIn: 120 });
    const server = await discover(fake.mcpUrl);
    const client = await registerClient(server, "http://127.0.0.1:5555/callback");
    const { verifier, challenge } = pkcePair();
    const authUrl = authorizationUrl(server, client, { state: "s", challenge, resource: fake.mcpUrl });
    await expect(exchangeCode(server, client, { code: fake.issueCode(authUrl), verifier: pkcePair().verifier, resource: fake.mcpUrl })).rejects.toThrow(/refused the sign-in code/);
    const tokens = await exchangeCode(server, client, { code: fake.issueCode(authUrl), verifier, resource: fake.mcpUrl }, fetch, () => 1_000_000);
    expect(tokens).toMatchObject({ access_token: expect.stringMatching(/^gat-/), refresh_token: expect.stringMatching(/^grt-/), expires_at: 1_000_000 + 120_000 });
    const sent = fake.tokenRequests.at(-1)!;
    expect(sent.get("code_verifier")).toBe(verifier);
    expect(sent.get("client_id")).toBe("client-1");
    expect(sent.get("resource")).toBe(fake.mcpUrl);
  });

  it("refreshes, keeps the rotated refresh token, and reports a revoked grant", async () => {
    fake = await startFakeGranola();
    const server = await discover(fake.mcpUrl);
    const client = await registerClient(server, "http://127.0.0.1:5555/callback");
    const { verifier, challenge } = pkcePair();
    const authUrl = authorizationUrl(server, client, { state: "s", challenge, resource: fake.mcpUrl });
    const first = await exchangeCode(server, client, { code: fake.issueCode(authUrl), verifier, resource: fake.mcpUrl });
    const second = await refreshAccess(server, client, first.refresh_token, fake.mcpUrl);
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect(second.access_token).not.toBe(first.access_token);
    // The old refresh token is spent, as with a rotating server.
    await expect(refreshAccess(server, client, first.refresh_token, fake.mcpUrl)).rejects.toBeInstanceOf(GranolaNeedsReconnectError);
  });
});
