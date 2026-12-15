import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { handleOAuthCallback } from "../src/google/callback.js";
import { EmailAccountStore, SESSION_MS } from "../src/messages/email/accounts.js";
import { tempDb } from "./helpers.js";

const state = "test-state-abcdefghijklmnop";
function call(store: EmailAccountStore, query: string, method = "GET", host = "localhost:7410") {
  let status = 0;
  let headers: Record<string, string> = {};
  let body = "";
  const req = { method, headers: { host }, url: `/oauth/google/callback?${query}` } as IncomingMessage;
  const res = {
    writeHead(code: number, value: Record<string, string>) { status = code; headers = value; },
    end(value: string) { body = value; },
  } as unknown as ServerResponse;
  handleOAuthCallback(store, req, res, new Set(["localhost"]));
  return { status, headers, body };
}
function session(store: EmailAccountStore) {
  store.createSession({ state, account_id: "salvor", address: "alex@salvor.example", path: "mcp",
    redirect_uri: "https://test.example/callback", code_verifier: "verifier" });
}

describe("Google callback", () => {
  it("accepts one code, prevents reuse, and does not reflect secrets", () => {
    const store = new EmailAccountStore(tempDb());
    session(store);
    const reply = call(store, `state=${state}&code=private-code`);
    expect(reply.status).toBe(200);
    expect(reply.headers).toMatchObject({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    expect(reply.body).not.toContain("private-code");
    expect(store.session(state)?.code).toBe("private-code");
    expect(call(store, `state=${state}&code=replacement`).status).toBe(400);
    expect(store.session(state)?.code).toBe("private-code");
  });

  it("rejects invalid hosts, methods, repeated fields, and mixed results", () => {
    const store = new EmailAccountStore(tempDb());
    session(store);
    const query = `state=${state}&code=private-code`;
    expect(call(store, query, "GET", "evil.example").status).toBe(403);
    expect(call(store, query, "POST").status).toBe(405);
    expect(call(store, `${query}&state=${state}`).status).toBe(400);
    expect(call(store, `${query}&error=access_denied`).status).toBe(400);
    expect(call(store, `state=${state}&error=${"x".repeat(257)}`).status).toBe(400);
    expect(store.session(state)?.code).toBeNull();
  });

  it("rejects unknown and expired states", () => {
    let now = 0;
    const store = new EmailAccountStore(tempDb(), () => now);
    expect(call(store, `state=${state}&code=secret`).status).toBe(400);
    session(store);
    now = SESSION_MS;
    expect(call(store, `state=${state}&code=secret`).status).toBe(400);
    expect(store.session(state)?.code).toBeNull();
  });
});
