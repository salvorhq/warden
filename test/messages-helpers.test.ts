import { describe, expect, it } from "vitest";
import { normalize, parseQuery } from "../src/messages/query.js";
import { fromAppleTime, parseTimeArg, parseWindow, toAppleTime } from "../src/messages/time.js";
import { chatOfMessage, isMessageResource, jidOf } from "../src/messages/types.js";

const now = new Date("2026-10-12T22:00:00Z");

describe("time", () => {
  it("converts the 2001 epoch to ISO 8601 UTC and preserves fractions", () => {
    expect(fromAppleTime(0)).toBe("2001-01-01T00:00:00Z");
    expect(fromAppleTime(813_530_463)).toBe("2026-10-12T20:41:03Z");
    expect(fromAppleTime(813_530_463.75)).toBe("2026-10-12T20:41:03.750Z");
    expect(toAppleTime("2026-10-12T20:41:03Z")).toBe(813_530_463);
  });

  it("parses durations and ISO times", () => {
    expect(parseTimeArg("24h", now)?.toISOString()).toBe("2026-10-11T22:00:00.000Z");
    expect(parseTimeArg("7d", now)?.toISOString()).toBe("2026-10-05T22:00:00.000Z");
    expect(parseTimeArg("90m", now)?.toISOString()).toBe("2026-10-12T20:30:00.000Z");
    expect(parseTimeArg("2026-10-12", now)?.toISOString()).toBe("2026-10-12T00:00:00.000Z");
    expect(parseTimeArg("2026-10-12T20:41:03+01:00", now)?.toISOString()).toBe("2026-10-12T19:41:03.000Z");
  });

  it("rejects bad times", () => {
    for (const bad of ["0h", "24", "yesterday", "2026-10-12T20:41:03", "1w", "", " 24h x", "2026-02-30", "2026-02-30T00:00:00Z", "2026-10-12T24:00:00Z", "2026-10-12T22:60:00Z"]) {
      expect(parseTimeArg(bad, now)).toBeNull();
    }
  });

  it("limits a window to the last 7 days", () => {
    expect(parseWindow("1h", now)?.toISOString()).toBe("2026-10-12T21:00:00.000Z");
    expect(parseWindow("7d", now)).not.toBeNull();
    expect(parseWindow("8d", now)).toBeNull();
    expect(parseWindow("2026-10-05T21:59:59Z", now)).toBeNull();
    expect(parseWindow("2026-10-13T00:00:00Z", now)).toBeNull();
  });
});

describe("query", () => {
  it("splits terms, keeps quoted phrases, and drops duplicates", () => {
    expect(parseQuery('house "SPA draft"  House')).toEqual(["house", "spa draft"]);
    expect(parseQuery('"unclosed phrase')).toEqual(["unclosed", "phrase"]);
    expect(parseQuery('""')).toEqual([]);
    expect(parseQuery("   ")).toEqual([]);
  });

  it("normalizes case and Unicode forms", () => {
    expect(normalize("ÉVORA")).toBe("évora");
    expect(normalize("Évora")).toBe("évora");
    expect(parseQuery("Évora")).toEqual(["évora"]);
    expect(() => parseQuery("x".repeat(501))).toThrow(/500 characters/);
  });

  it("accepts 20 distinct terms and rejects 21 without truncation", () => {
    const terms = Array.from({ length: 20 }, (_, i) => `t${i}`);
    expect(parseQuery(terms.join(" "))).toEqual(terms);
    const excess = [...terms, "last"].join(" ");
    expect(excess.length).toBeLessThan(500);
    expect(() => parseQuery(excess)).toThrow("Use at most 20 distinct search terms.");
    expect(parseQuery([...terms, "T0", "t0"].join(" "))).toEqual(terms);
    expect(parseQuery([...terms.slice(0, 19), '"two words"'].join(" "))).toHaveLength(20);
    expect(parseQuery('Évora ÉVORA "two words" "TWO  WORDS"')).toEqual(["évora", "two words"]);
  });
});

describe("URIs", () => {
  it("reads chat and message URIs", () => {
    expect(jidOf("whatsapp://chat/447700900001@s.whatsapp.net")).toBe("447700900001@s.whatsapp.net");
    expect(jidOf("whatsapp://chat/x")).toBeNull();
    expect(chatOfMessage("whatsapp://chat/120363000000000001@g.us/msg/3A0F")).toBe("whatsapp://chat/120363000000000001@g.us");
    expect(chatOfMessage("whatsapp://chat/120363000000000001@g.us")).toBeNull();
  });

  it("knows message rule resources", () => {
    expect(isMessageResource("whatsapp:*")).toBe(true);
    expect(isMessageResource("label:family")).toBe(true);
    expect(isMessageResource("label:Family")).toBe(false);
    expect(isMessageResource("whatsapp://chat/447700900001@s.whatsapp.net")).toBe(true);
    expect(isMessageResource("vault://person/dob")).toBe(false);
  });
});
