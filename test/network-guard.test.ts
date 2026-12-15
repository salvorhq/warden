import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";

describe("test network guard", () => {
  it.each(["https://accounts.google.com/oauth", "https://oauth2.googleapis.com/token"])("blocks %s before fetch", async (url) => {
    await expect(fetch(url)).rejects.toThrow(/must not reach Google/);
  });

  it("rejects redirects before it sends a second request", async () => {
    let followed = 0;
    const server = createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: "/reached" });
        res.end();
      } else {
        followed++;
        res.end("Should not reach this route.");
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/redirect`;
    try {
      await expect(fetch(url)).rejects.toThrow();
      await expect(fetch(url, { redirect: "follow" })).rejects.toThrow();
      await expect(fetch(new Request(url, { redirect: "follow" }))).rejects.toThrow();
      expect(followed).toBe(0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
