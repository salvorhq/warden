import { describe, expect, it } from "vitest";
import { GranolaFormatError, isoDate, parseAnswer, parseFolders, parseMeetings, parseTranscript } from "../src/granola/parse.js";

describe("Granola response readers", () => {
  it("reads a JSON meeting list with folders and attendees", () => {
    const [m] = parseMeetings({ meetings: [{ id: "a1", title: "Q3 planning", date: "2026-10-03T09:00:00Z",
      attendees: [{ name: "Ana Example", email: "ana@team.example" }, "Bo Sample"], folders: [{ id: "f1", title: undefined, name: "Team" }] }] });
    expect(m).toMatchObject({ id: "a1", title: "Q3 planning", at: "2026-10-03T09:00:00.000Z", notes: null, privateNotes: null,
      attendees: [{ name: "Ana Example", email: "ana@team.example" }, { name: "Bo Sample", email: null }], folders: [{ id: "f1", name: "Team" }] });
  });

  it("marks folders as unknown when the upstream response does not say", () => {
    expect(parseMeetings({ meetings: [{ id: "a1", title: "x" }] })[0]!.folders).toBeNull();
    expect(parseMeetings({ meetings: [{ id: "a1", title: "x", folders: [] }] })[0]!.folders).toEqual([]);
  });

  it("reads the XML-like text format", () => {
    const text = `<meetings_data from="Oct 1, 2026" count="2">
<meeting id="m-1" title="Q3 &amp; planning" date="Oct 3, 2026 9:00 AM">
<known_participants>Ana Example (note creator) from Example Co &lt;ana@team.example&gt;, Bo Sample</known_participants>
<private_notes>Ask Bo about the budget.</private_notes>
<summary>Roadmap agreed.</summary>
</meeting>
<meeting id="m-2" title="Dentist" date="Oct 5, 2026 2:00 PM"></meeting>
</meetings_data>`;
    const meetings = parseMeetings({ text });
    expect(meetings).toHaveLength(2);
    expect(meetings[0]).toMatchObject({ id: "m-1", title: "Q3 & planning", at: "2026-10-03T09:00:00.000Z", notes: "Roadmap agreed.", privateNotes: "Ask Bo about the budget.",
      attendees: [{ name: "Ana Example", email: "ana@team.example" }, { name: "Bo Sample", email: null }] });
    expect(meetings[1]).toMatchObject({ id: "m-2", notes: null, privateNotes: null });
  });

  it("reads JSON that arrives as text", () => {
    expect(parseMeetings({ text: JSON.stringify({ meetings: [{ id: "z", title: "Z" }] }) })[0]!.id).toBe("z");
  });

  it("accepts an empty list but rejects an unknown shape", () => {
    expect(parseMeetings({ meetings: [] })).toEqual([]);
    expect(parseMeetings({ text: "<meetings_data count=\"0\"></meetings_data>" })).toEqual([]);
    expect(() => parseMeetings({ text: "Sorry, something broke." })).toThrow(GranolaFormatError);
    expect(() => parseMeetings({ unexpected: true })).toThrow(GranolaFormatError);
  });

  it("reads folders in both formats", () => {
    expect(parseFolders({ folders: [{ id: "f1", title: "Team", note_count: 4 }] })).toEqual([{ id: "f1", name: "Team", count: 4 }]);
    expect(parseFolders({ text: '<folders><folder id="f2" title="Board" note_count="2"/></folders>' })).toEqual([{ id: "f2", name: "Board", count: 2 }]);
    expect(() => parseFolders({ text: "nope" })).toThrow(GranolaFormatError);
  });

  it("reads transcripts and answers", () => {
    expect(parseTranscript({ transcript: "Ana: hi" })).toBe("Ana: hi");
    expect(parseTranscript({ transcript: [{ speaker: "Ana", text: "hi" }, { text: "ok" }] })).toBe("Ana: hi\nok");
    expect(parseTranscript({ text: "<transcript>Ana: hi</transcript>" })).toBe("Ana: hi");
    expect(parseAnswer({ answer: "Yes [1]" })).toBe("Yes [1]");
    expect(parseAnswer({ text: "Yes" })).toBe("Yes");
    expect(() => parseAnswer({})).toThrow(GranolaFormatError);
  });

  it("treats dates as UTC and rejects junk", () => {
    expect(isoDate("2026-10-03")).toBe("2026-10-03T00:00:00.000Z");
    expect(isoDate("Oct 3, 2026 9:00 AM")).toBe("2026-10-03T09:00:00.000Z");
    expect(isoDate("not a date")).toBeNull();
  });
});
