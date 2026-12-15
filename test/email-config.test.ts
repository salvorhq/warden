import { describe, expect, it } from "vitest";
import { googleHome } from "../src/config.js";
import { testConfig } from "./helpers.js";

describe("email config", () => {
  it("has safe defaults", () => {
    const c = testConfig();
    expect(c.email).toMatchObject({ owner_aliases: [], paste_port: 7412, max_body_chars: 20000, max_pages: 3, max_threads: 60, max_query_excludes: 100 });
    expect(c.email.google.gmail_mcp).toBe("https://gmailmcp.googleapis.com/mcp/v1");
    expect(googleHome()).toMatch(/\.config\/warden\/google$/);
  });

  it("accepts overrides and rejects unknown keys", () => {
    const c = testConfig(`email:\n  owner_aliases: ["me@alias.example"]\n  callback_url: "https://host.example.ts.net:8443/oauth/google/callback"\n`);
    expect(c.email.owner_aliases).toEqual(["me@alias.example"]);
    expect(() => testConfig(`email:\n  shoe_size: 44\n`)).toThrow();
  });
});

describe("test isolation", () => {
  it("blocks Google hosts", async () => {
    await expect(fetch("https://oauth2.googleapis.com/token")).rejects.toThrow(/must not reach Google/);
  });
});
