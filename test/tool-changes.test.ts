import { describe, expect, it } from "vitest";
import { parseDocument } from "yaml";
import { parseConfig } from "../src/config.js";
import { setToolChangeMode, trustOf } from "../src/upstream/trust.js";

const base = "bind: [\"127.0.0.1\"]\nport: 7410\nsubject: { name: Alex Example, aliases: [] }\n";

describe("tool change settings", () => {
  it("are strict by default", () => {
    expect(trustOf(parseConfig(base))).toEqual({ granola: false, notion: false, gmail: false, superlist: false });
  });

  it("follow the global default unless a connector has its own key", () => {
    let text = setToolChangeMode(parseDocument(base), "all", "auto");
    expect(trustOf(parseConfig(text))).toEqual({ granola: true, notion: true, gmail: true, superlist: true });
    text = setToolChangeMode(parseDocument(text), "notion", "strict");
    expect(trustOf(parseConfig(text))).toEqual({ granola: true, notion: false, gmail: true, superlist: true });
    text = setToolChangeMode(parseDocument(text), "all", "strict");
    text = setToolChangeMode(parseDocument(text), "gmail", "auto");
    expect(trustOf(parseConfig(text))).toEqual({ granola: false, notion: false, gmail: true, superlist: false });
    text = setToolChangeMode(parseDocument(text), "gmail", "default");
    text = setToolChangeMode(parseDocument(text), "notion", "default");
    expect(trustOf(parseConfig(text))).toEqual({ granola: false, notion: false, gmail: false, superlist: false });
    expect(parseConfig(text).email.google.trusted).toBeUndefined();
  });

  it("refuses default for all connectors", () => {
    expect(() => setToolChangeMode(parseDocument(base), "all", "default")).toThrow(/auto or strict/);
  });
});
