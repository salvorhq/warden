import { describe, expect, it } from "vitest";
import { homedir } from "node:os";
import { parseConfig, readerPath, whatsappDbPath, whatsappSocketPath } from "../src/config.js";

const minimal = `
bind: ["127.0.0.1", "100.64.0.1"]
subject: { name: "Alex", aliases: ["Al"] }
`;

describe("parseConfig", () => {
  it("fills defaults", () => {
    const c = parseConfig(minimal);
    expect(c.port).toBe(7410);
    expect(c.thresholds).toEqual({ relevance_min: 0.6, borderline_min: 0.4, purpose_fit_min: 0.7 });
    expect(c.defaults).toEqual({ low: "allow", medium: "ask", high: "ask" });
    expect(c.approval_ttl_hours).toBe(24);
    expect(c.prompt_wait_seconds).toBe(45);
    expect(c.jev.model).toBe("typesafe/jev-1.13");
  });

  it("rejects 0.0.0.0", () => {
    expect(() => parseConfig(`bind: ["0.0.0.0"]\nsubject: { name: "Alex" }`)).toThrow(/0\.0\.0\.0/);
  });

  it("rejects borderline_min above relevance_min", () => {
    const bad = minimal + `thresholds: { relevance_min: 0.5, borderline_min: 0.6, purpose_fit_min: 0.7 }\n`;
    expect(() => parseConfig(bad)).toThrow(/borderline_min/);
  });

  it("requires a subject name", () => {
    expect(() => parseConfig(`bind: ["127.0.0.1"]`)).toThrow();
  });

  it.each(["192.168.1.5", "8.8.8.8", "100.63.255.255", "100.128.0.1", "::1"])("rejects unsafe bind %s", (ip) => {
    expect(() => parseConfig(`bind: ["127.0.0.1", "${ip}"]\nsubject: { name: Alex }`)).toThrow();
  });

  it("rejects blank names and duplicate addresses", () => {
    expect(() => parseConfig('bind: ["127.0.0.1"]\nsubject: { name: " " }')).toThrow();
    expect(() => parseConfig('bind: ["127.0.0.1", "127.0.0.1"]\nsubject: { name: Alex }')).toThrow();
  });
});

describe("whatsapp config", () => {
  it("defaults to the WhatsApp desktop database under HOME", () => {
    const c = parseConfig(minimal);
    expect(c.whatsapp).toEqual({});
    expect(whatsappDbPath(c)).toBe(`${homedir()}/Library/Group Containers/group.net.whatsapp.WhatsApp.shared/ChatStorage.sqlite`);
  });

  it("accepts a configured path and expands ~/", () => {
    expect(whatsappDbPath(parseConfig(`${minimal}whatsapp: { db_path: /tmp/fictional/ChatStorage.sqlite }\n`))).toBe("/tmp/fictional/ChatStorage.sqlite");
    expect(whatsappDbPath(parseConfig(`${minimal}whatsapp: { db_path: "~/x/ChatStorage.sqlite" }\n`))).toBe(`${homedir()}/x/ChatStorage.sqlite`);
  });

  it("rejects unknown whatsapp keys and an empty path", () => {
    expect(() => parseConfig(`${minimal}whatsapp: { path: /tmp/x }\n`)).toThrow(/whatsapp/);
    expect(() => parseConfig(`${minimal}whatsapp: { db_path: "" }\n`)).toThrow(/whatsapp.db_path/);
  });
});

describe("whatsapp reader paths", () => {
  it("puts the socket and the reader under the Warden runtime home", () => {
    const home = process.env.WARDEN_HOME;
    process.env.WARDEN_HOME = "/tmp/warden-home-test";
    try {
      expect(whatsappSocketPath(parseConfig(minimal))).toBe("/tmp/warden-home-test/run/whatsapp.sock");
      expect(readerPath()).toBe("/tmp/warden-home-test/bin/warden-whatsapp-reader");
      expect(whatsappSocketPath(parseConfig(`${minimal}whatsapp: { socket_path: /tmp/w.sock }\n`))).toBe("/tmp/w.sock");
      expect(() => parseConfig(`${minimal}whatsapp: { socket_path: "/tmp/${"x".repeat(120)}" }\n`)).toThrow(/socket_path/);
    } finally {
      if (home === undefined) delete process.env.WARDEN_HOME; else process.env.WARDEN_HOME = home;
    }
  });
});

describe("attachments.text config", () => {
  const defaults = { timeout_ms: 15000, max_memory_mb: 256, max_chars: 200000, max_queue: 8, sandbox: true };
  it("fills the defaults", () => {
    expect(parseConfig(minimal).attachments.text).toEqual(defaults);
    expect(parseConfig(`${minimal}attachments: { text: { max_chars: 5000 } }`).attachments.text).toEqual({ ...defaults, max_chars: 5000 });
  });

  it("accepts the bounds and rejects values outside them", () => {
    const text = (body: string) => parseConfig(`${minimal}attachments: { text: { ${body} } }`).attachments.text;
    expect(text("timeout_ms: 60000, max_memory_mb: 1024, max_chars: 2000000, max_queue: 64, sandbox: false"))
      .toEqual({ timeout_ms: 60000, max_memory_mb: 1024, max_chars: 2000000, max_queue: 64, sandbox: false });
    expect(text("timeout_ms: 1000, max_memory_mb: 64, max_chars: 1000, max_queue: 0"))
      .toEqual({ timeout_ms: 1000, max_memory_mb: 64, max_chars: 1000, max_queue: 0, sandbox: true });
    for (const body of ["timeout_ms: 60001", "timeout_ms: 999", "max_memory_mb: 1025", "max_memory_mb: 63", "max_chars: 2000001", "max_chars: 999",
      "timeout_ms: 1500.5", "max_memory_mb: '256'", "max_queue: 65", "max_queue: -1", "max_queue: 1.5", "sandbox: 'no'", "sandbox: 0", "unknown: 1"]) {
      expect(() => text(body), body).toThrow(/attachments\.text/);
    }
  });
});
