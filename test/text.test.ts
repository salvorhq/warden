import { describe, expect, it } from "vitest";
import { fullLine, oneLine } from "../src/text.js";

describe("a cut between whole characters", () => {
  it("keeps plain text as before", () => {
    expect(oneLine("abcdef", 6)).toBe("abcdef");
    expect(oneLine("abcdefg", 6)).toBe("abcde…");
    expect(fullLine("abcdefg", 5)).toBe("abcde [2 more characters not shown]");
  });

  it.each(["\u{1f680}", "\u{1f44d}\u{1f3fd}", "\u{1f1e7}\u{1f1ea}", "e\u0301", "\u2764\ufe0f"])("drops or keeps all of %s", (character) => {
    const text = `ab${character}cdefgh`;
    for (let max = 3; max < text.length; max++) {
      const whole = max - 1 >= 2 + character.length;
      expect(oneLine(text, max)).toBe(whole ? `${text.slice(0, max - 1)}…` : "ab…");
    }
    expect(fullLine(text, 3)).toBe(`ab [${text.length - 2} more characters not shown]`);
  });

  it("still shows the start of one very long character, with whole code points", () => {
    expect(oneLine(`e${"\u0301".repeat(50)}`, 10)).toBe(`e${"\u0301".repeat(8)}…`);
    expect(oneLine(`\u{1f680}${"\u{e0100}".repeat(50)}`, 10).isWellFormed()).toBe(true);
  });
});
