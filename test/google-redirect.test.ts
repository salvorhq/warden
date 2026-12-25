import { describe, expect, it } from "vitest";
import { request } from "node:http";
import { listenLoopback, loopbackCallbackUrl, redirectRegistered, staleCallbackUrl, tailnetCallbackUrl, TAILNET_CALLBACK_PORT } from "../src/google/redirect.js";

const get = (url: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
  request(url, (res) => { let body = ""; res.setEncoding("utf8"); res.on("data", (c) => body += c); res.on("end", () => resolve({ status: res.statusCode!, body })); })
    .once("error", reject).end();
});
const fakeFetch = (status: number, body: string): typeof fetch => (async () => new Response(body, { status })) as unknown as typeof fetch;

describe("Google redirect addresses", () => {
  it("builds the tailnet and loopback callbacks", () => {
    expect(TAILNET_CALLBACK_PORT).not.toBe(8443);
    expect(tailnetCallbackUrl("mac.example.ts.net")).toBe(`https://mac.example.ts.net:${TAILNET_CALLBACK_PORT}/oauth/google/callback`);
    expect(loopbackCallbackUrl(7412)).toBe("http://127.0.0.1:7412/oauth/google/callback");
  });

  it("knows the old default on port 8443", () => {
    expect(staleCallbackUrl("https://mac.example.ts.net:8443/oauth/google/callback")).toBe(true);
    expect(staleCallbackUrl(tailnetCallbackUrl("mac.example.ts.net"))).toBe(false);
    expect(staleCallbackUrl("https://example.com:8443/cb")).toBe(false);
    expect(staleCallbackUrl(undefined)).toBe(false);
    expect(staleCallbackUrl("not a url")).toBe(false);
  });

  it("reads Google's answer about a redirect URI", async () => {
    const auth = "https://accounts.example/o/oauth2/v2/auth";
    expect(await redirectRegistered(auth, "cid", "https://x.ts.net:7444/cb", fakeFetch(400, "Error 400: redirect_uri_mismatch"))).toBe(false);
    expect(await redirectRegistered(auth, "cid", "http://127.0.0.1:7412/cb", fakeFetch(200, "<html>Sign in</html>"))).toBe(true);
    expect(await redirectRegistered(auth, "cid", "http://127.0.0.1:7412/cb", fakeFetch(503, "busy"))).toBe(null);
    expect(await redirectRegistered(auth, "cid", "http://127.0.0.1:7412/cb", (async () => { throw new Error("offline"); }) as unknown as typeof fetch)).toBe(null);
  });

  it("sends only the client ID and the redirect URI to the check", async () => {
    let seen = "";
    const f = (async (url: URL) => { seen = String(url); return new Response("ok"); }) as unknown as typeof fetch;
    await redirectRegistered("https://accounts.example/auth", "cid", "http://127.0.0.1:7412/cb", f);
    const params = new URL(seen).searchParams;
    expect([...params.keys()].sort()).toEqual(["client_id", "redirect_uri", "response_type", "scope", "state"]);
    expect(params.get("scope")).toBe("openid");
  });
});

describe("the loopback listener", () => {
  it("answers only its own sign-in, on 127.0.0.1, then closes", async () => {
    const stop = new AbortController();
    const port = 17000 + Math.floor(Math.random() * 2000);
    const done = listenLoopback(port, "st-1", stop.signal);
    await new Promise((r) => setTimeout(r, 50));
    expect((await get(`http://127.0.0.1:${port}/oauth/google/callback?state=other&code=x`)).status).toBe(404);
    expect((await get(`http://127.0.0.1:${port}/elsewhere?state=st-1`)).status).toBe(404);
    const ok = await get(`http://127.0.0.1:${port}/oauth/google/callback?state=st-1&code=good-code`);
    expect(ok.status).toBe(200);
    expect(ok.body).toContain("You can close this tab");
    expect(ok.body).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
    expect(ok.body).toMatch(/<style>[^]*max-width:[^]*<main>[^]*<h1>Warden received the sign-in/);
    expect(ok.body).not.toContain("good-code");
    const url = await done;
    expect(url.searchParams.get("code")).toBe("good-code");
    await expect(get(`http://127.0.0.1:${port}/oauth/google/callback?state=st-1`)).rejects.toThrow();
  });

  it("stops when the sign-in ends another way", async () => {
    const stop = new AbortController();
    const port = 19100 + Math.floor(Math.random() * 500);
    const done = listenLoopback(port, "st-2", stop.signal);
    stop.abort();
    await expect(done).rejects.toThrow("aborted");
  });
});
