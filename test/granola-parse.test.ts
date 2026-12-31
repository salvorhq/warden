import { describe, expect, it } from "vitest";
import { mergeDuplicates } from "../src/granola/duplicates.js";
import { GranolaFormatError, GranolaPageError, isoDate, parseAnswer, parseFolderPage, parseFolders, parseMeetingPage, parseMeetings, parseTranscript, parseTranscriptPage } from "../src/granola/parse.js";
import type { ReadMeeting } from "../src/granola/types.js";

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
    expect(parseTranscript({ transcript: "Ana: hi" }, "m1")).toBe("Ana: hi");
    expect(parseTranscript({ transcript: [{ speaker: "Ana", text: "hi" }, { text: "ok" }] }, "m1")).toBe("Ana: hi\nok");
    expect(parseTranscript({ text: "<transcript>Ana: hi</transcript>" }, "m1")).toBe("Ana: hi");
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

const xml = (meetings: string, before = "", attributes = "") => ({ text: `${before}<meetings_data${attributes}>${meetings}</meetings_data>` });
const M = '<meeting id="m1" title="One"></meeting>';

describe("strict meeting shapes", () => {
  it.each<[string, Record<string, unknown>]>([
    ["a bare list", { items: [{ id: "m1" }] }],
    ["an unknown field next to the meetings", { meetings: [], warning: "partial" }],
    ["an unknown field on a meeting", { meetings: [{ id: "m1", folder: "Board" }] }],
    ["a meeting without an ID", { meetings: [{ id: "m1" }, { title: "No ID" }] }],
    ["a meeting that is no object", { meetings: ["m1"] }],
    ["an invalid meeting ID", { meetings: [{ id: "../m1" }] }],
    ["a title that is no text", { meetings: [{ id: "m1", title: { a: 1 } }] }],
    ["notes that are no text", { meetings: [{ id: "m1", summary: ["a"] }] }],
    ["an unclear attendee", { meetings: [{ id: "m1", attendees: [{ role: "host" }] }] }],
    ["folders that are no list", { meetings: [{ id: "m1", folders: "Board" }] }],
    ["a folder without an ID", { meetings: [{ id: "m1", folders: [{ name: "Board" }] }] }],
    ["an unknown field on a folder", { meetings: [{ id: "m1", folders: [{ id: "f1", parent: "f2" }] }] }],
    ["two folder lists that disagree", { meetings: [{ id: "m1", folders: [{ id: "f1" }], folder_ids: ["f2"] }] }],
    ["one folder with two names", { meetings: [{ id: "m1", folders: [{ id: "f1", name: "A" }, { id: "f1", name: "B" }] }] }],
  ])("refuses %s", (_name, result) => { expect(() => parseMeetings(result)).toThrow(GranolaFormatError); });

  it.each<[string, { text: string }]>([
    ["an open meeting", { text: '<meetings_data><meeting id="m1" title="One"></meetings_data>' }],
    ["a cut response", { text: '<meetings_data><meeting id="m1" title="One"></meeting><meeting id="m2"' }],
    ["text between the meetings", xml(`${M} and more`)],
    ["an unknown element in a meeting", xml('<meeting id="m1"><space>Board</space></meeting>')],
    ["an unknown attribute", xml('<meeting id="m1" folder="Board"></meeting>')],
    ["an attribute that is there two times", xml('<meeting id="m1" id="m2"></meeting>')],
    ["an element that is there two times", xml('<meeting id="m1"><summary>a</summary><summary>b</summary></meeting>')],
    ["a title as an attribute and an element", xml('<meeting id="m1" title="a"><title>b</title></meeting>')],
    ["a meeting in a meeting", xml(`<meeting id="m0">${M}</meeting>`)],
    ["an unknown element next to the list", { text: `<archived>${M}</archived><meetings_data>${M}</meetings_data>` }],
    ["two lists", { text: `<meetings_data>${M}</meetings_data><meetings_data></meetings_data>` }],
    ["a meeting in a note that is no duplicate note", { text: `<meetings_data></meetings_data><note>${M}</note>` }],
    ["a private note inside a public text", xml('<meeting id="m1"><summary>ok <private_notes>secret</private_notes></summary></meeting>')],
    ["a comment", xml(`<!-- ${M} -->`)],
  ])("refuses XML with %s", (_name, result) => { expect(() => parseMeetings(result)).toThrow(GranolaFormatError); });

  it("keeps text from people that only looks like markup", () => {
    const [m] = parseMeetings(xml('<meeting id="m1" title="a > b"><summary>1 < 2, <b>bold</b>, &lt;private_notes&gt;</summary></meeting>'));
    expect(m).toMatchObject({ title: "a > b", notes: "1 < 2, <b>bold</b>, <private_notes>", privateNotes: null });
  });

  it("reads the known list shape of search_meetings", () => {
    const text = '<pagination has_more="false" total_count="1" /><upcoming_meetings count="1"><upcoming_meeting id="e1" /></upcoming_meetings>'
      + '<meetings_data count="1"><folders><folder id="f1" title="Team" /></folders><meeting id="m1" title="One" meeting_at="2026-10-03T09:00:00Z" created_at="2026-10-09T09:00:00Z" folder_ids="f1,f2"></meeting></meetings_data>'
      + '<note>Duplicates.<meeting id="m1" other_ids="m9" /></note>';
    expect(parseMeetings({ text })).toEqual([expect.objectContaining({ id: "m1", at: "2026-10-03T09:00:00.000Z", folders: [{ id: "f1", name: "Team" }, { id: "f2", name: "f2" }] })]);
  });
});

it("refuses a meeting whose own folder name is not the one of the page, also when it is the ID", () => {
  const page = (own: string) => xml(`<folders><folder id="f1" title="Team" /></folders><meeting id="m1"><folders><folder id="f1"${own} /></folders></meeting>`);
  for (const own of ["f1", "Board"]) expect(() => parseMeetings(page(` title="${own}"`))).toThrow(GranolaFormatError);
  for (const own of ["", ' title="Team"']) expect(parseMeetings(page(own))[0]!.folders).toEqual([{ id: "f1", name: "Team" }]);
});

describe("folders that are not confirmed", () => {
  it.each<[string, Record<string, unknown>]>([
    ["folders_complete on the meeting", { meetings: [{ id: "m1", folders: [{ id: "f1" }], folders_complete: false }] }],
    ["folder_count on the meeting", { meetings: [{ id: "m1", folder_ids: ["f1"], folder_count: 2 }] }],
    ["folders_complete on the page", { meetings: [{ id: "m1", folders: [{ id: "f1" }] }], folders_complete: false }],
    ["complete on the folder element", xml('<meeting id="m1"><folders complete="false"><folder id="f1" /></folders></meeting>')],
    ["the count of the folder element", xml('<meeting id="m1"><folders count="2"><folder id="f1" /></folders></meeting>')],
    ["the folder names of the page", xml('<folders complete="false"></folders><meeting id="m1" folder_ids="f1"></meeting>')],
  ])("are unknown, and the reported ID stays as evidence: %s", (_name, result) => {
    expect(parseMeetings(result)[0]).toMatchObject({ folders: null, partialFolders: ["f1"] });
  });

  it("are unknown when the field is absent, null or empty text", () => {
    for (const meeting of [{ id: "m1" }, { id: "m1", folders: null }, { id: "m1", folder_ids: "" }]) expect(parseMeetings({ meetings: [meeting] })[0]!.folders).toBeNull();
    expect(parseMeetings({ meetings: [{ id: "m1", folder_ids: [] }] })[0]!.folders).toEqual([]);
  });
});

describe("pages of a meeting list", () => {
  const page = (fields: Record<string, unknown>) => () => parseMeetingPage({ meetings: [{ id: "m1" }], ...fields });

  it.each<[string, Record<string, unknown>]>([
    ["truncated", { truncated: true }],
    ["truncated with a next page", { truncated: true, next_cursor: "c" }],
    ["more pages without a cursor", { has_more: true }],
    ["a cursor after the last page", { has_more: false, next_cursor: "c" }],
    ["a cursor on a complete list", { complete: true, next_cursor: "c" }],
    ["not complete and no cursor", { complete: false }],
    ["a flag that is no boolean", { has_more: "maybe" }],
    ["a cursor that is no text", { next_cursor: 5 }],
    ["two cursors", { next_cursor: "a", nextCursor: "b" }],
    ["two places that disagree", { has_more: false, pagination: { has_more: true, next_cursor: "c" } }],
    ["an unknown pagination field", { pagination: { page_token: "x" } }],
    ["an unknown pagination field without a value", { pagination: { page_token: null } }],
    ["an unknown field of the page without a value", { partial: null }],
    ["an offset that a list cannot follow", { next_offset: 5 }],
    ["a count that does not agree", { count: 2 }],
    ["a total below the rows", { total_count: 0 }],
  ])("refuses %s", (_name, fields) => { expect(page(fields)).toThrow(GranolaPageError); });

  it("refuses the same in XML", () => {
    for (const tag of ['<pagination has_more="true" />', '<pagination truncated="true" />', '<pagination has_more="false" /><pagination has_more="true" next_cursor="c" />', '<pagination has_more="yes" />']) {
      expect(() => parseMeetingPage(xml(M, tag)), tag).toThrow(GranolaPageError);
    }
    expect(() => parseMeetingPage(xml(M, "", ' truncated="true"'))).toThrow(GranolaPageError);
  });

  it("gives the cursor and the total", () => {
    expect(page({ has_more: true, next_cursor: "c", total_count: 3 })()).toMatchObject({ cursor: "c", total: 3 });
    expect(page({ has_more: false, next_cursor: null })()).toMatchObject({ cursor: null, total: null });
    expect(page({ next_cursor: null, pagination: { has_more: null, total_count: null, nextCursor: null } })()).toMatchObject({ cursor: null, total: null });
    expect(parseMeetingPage(xml(M, '<pagination has_more="true" next_cursor="a&amp;b" />')).cursor).toBe("a&b");
  });
});

describe("copies of one meeting", () => {
  const copy = (change: Partial<ReadMeeting> = {}): ReadMeeting => ({ id: "m1", title: "One", at: null, attendees: [{ name: "Ana", email: null }, { name: "Bo", email: null }], folders: [{ id: "f1", name: "Team" }], notes: "n", privateNotes: null, ...change });

  it("become one row when they agree, in any order of the people and the folders", () => {
    const folders = [{ id: "f1", name: "Team" }, { id: "f2", name: "Board" }];
    const first = copy({ folders });
    expect(mergeDuplicates([first, copy({ folders: [...folders].reverse(), attendees: [...first.attendees].reverse() })])).toEqual([first]);
    expect(mergeDuplicates([copy(), copy({ id: "m2" })])).toHaveLength(2);
  });

  it.each<[string, Partial<ReadMeeting>]>([["the title", { title: "Two" }], ["the date", { at: "2026-10-03T00:00:00.000Z" }], ["the people", { attendees: [] }],
    ["the notes", { notes: "x" }], ["the private notes", { privateNotes: "x" }], ["the folders", { folders: [] }]])("are a conflict when they disagree about %s", (_name, change) => {
    for (const rows of [[copy(), copy(change)], [copy(change), copy()]]) expect(mergeDuplicates(rows)).toEqual([expect.objectContaining({ id: "m1", conflict: true, folders: null })]);
  });

  it("are a conflict when they give one folder two names, in any order", () => {
    const team = copy(), board = copy({ folders: [{ id: "f1", name: "Board" }] });
    for (const rows of [[team, board], [board, team], [team, copy({ folders: null }), board]]) {
      expect(mergeDuplicates(rows)).toEqual([expect.objectContaining({ id: "m1", conflict: true, folders: null })]);
    }
  });

  it("keep the folder name that one copy gives, in any order, when another copy gives the ID only", () => {
    const byId = { ...copy(), folders: [{ id: "f1", name: null }] };
    for (const rows of [[copy(), byId], [byId, copy()]]) expect(mergeDuplicates(rows)).toEqual([copy()]);
    expect(mergeDuplicates([byId, byId])).toEqual([copy({ folders: [{ id: "f1", name: "f1" }] })]);
  });

  it("are a conflict when one names the folder by its ID and the other one by another name, in any order", () => {
    const rows = (...folders: Array<Record<string, unknown>>) => mergeDuplicates(parseMeetingPage({ meetings: folders.map((f) => ({ id: "m1", title: "One", folders: [{ id: "f1", ...f }] })) }).meetings);
    for (const names of [["f1", "Team"], ["Team", "f1"]]) expect(rows(...names.map((name) => ({ name })))).toEqual([expect.objectContaining({ conflict: true, folders: null })]);
    for (const folders of [[{}, { name: "Team" }], [{ name: "Team" }, {}]]) expect(rows(...folders)).toEqual([expect.objectContaining({ folders: [{ id: "f1", name: "Team" }] })]);
    for (const folders of [[{}, { name: "f1" }], [{ name: "f1" }, {}], [{}, {}], [{}]]) expect(rows(...folders)).toEqual([expect.objectContaining({ folders: [{ id: "f1", name: "f1" }] })]);
  });

  it("keep a name that is the ID when one meeting lists the folder twice", () => {
    const twice = { id: "m1", title: "One", folders: [{ id: "f1" }, { id: "f1", name: "f1" }] }, team = { id: "m1", title: "One", folders: [{ id: "f1", name: "Team" }] };
    for (const meetings of [[twice, team], [team, twice]]) expect(mergeDuplicates(parseMeetingPage({ meetings }).meetings)).toEqual([expect.objectContaining({ conflict: true })]);
  });

  it("have unknown folders when only one copy names them, and keep the named ones as evidence", () => {
    for (const rows of [[copy(), copy({ folders: null })], [copy({ folders: null }), copy()]]) {
      const [m] = mergeDuplicates(rows);
      expect(m).toMatchObject({ folders: null, partialFolders: ["f1"] });
      expect(m).not.toHaveProperty("conflict");
    }
  });
});

describe("folder names of a list that is not complete", () => {
  const read = (...meetings: Array<Record<string, unknown>>) => mergeDuplicates(parseMeetingPage({ meetings: meetings.map((m) => ({ id: "m1", title: "One", ...m })) }).meetings);
  const whole = (name?: string) => ({ folders: [{ id: "f1", ...(name ? { name } : {}) }] });
  const cut = (name?: string) => ({ ...whole(name), folders_complete: false });

  it.each([["f1", "Team"], ["Team", "f1"]])("are compared with the names of the page (%s, %s)", (own, page) => {
    const text = (name: string) => xml(`<folders><folder id="f1" title="${page}" /></folders><meeting id="m1"><folders complete="false"><folder id="f1" title="${name}" /></folders></meeting>`);
    expect(() => parseMeetingPage(text(own))).toThrow(GranolaFormatError);
    expect(parseMeetings(text(page))[0]).toMatchObject({ folders: null, partialFolders: ["f1"] });
  });

  it.each([["f1", "Team"], ["Team", "f1"]])("are compared with the names of the other copies (%s, %s)", (one, two) => {
    for (const rows of [[cut(one), whole(two)], [whole(one), cut(two)], [cut(one), cut(two)]]) expect(read(...rows)).toEqual([expect.objectContaining({ conflict: true, folders: null })]);
  });

  it("are compared also when the page says that its folders are not complete", () => {
    const page = (name: string, folders_complete: boolean) => parseMeetingPage({ meetings: [{ id: "m1", ...whole(name) }], folders_complete }).meetings;
    for (const [one, two] of [["f1", "Team"], ["Team", "f1"]] as const) {
      for (const isWhole of [true, false]) expect(mergeDuplicates([...page(one, isWhole), ...page(two, !isWhole)])).toEqual([expect.objectContaining({ conflict: true, folders: null })]);
    }
  });

  it("keep the folders unknown when they agree or are missing, and give only IDs", () => {
    for (const rows of [[cut("Team"), whole("Team")], [whole("Team"), cut("Team")], [cut(), whole("Team")], [whole("Team"), cut()], [cut("Team")]]) {
      const [m] = read(...rows);
      expect(m).toMatchObject({ folders: null, partialFolders: ["f1"] });
      expect(m).not.toHaveProperty("conflict");
    }
  });
});

it("accepts a folder entry without a name next to one with a name, in any order", () => {
  const team = { id: "f1", name: "Team" };
  for (const folders of [[{ id: "f1" }, team], [team, { id: "f1" }]]) {
    expect(parseFolders({ folders })).toEqual([{ ...team, count: null }]);
    expect(parseMeetings({ meetings: [{ id: "m1", folders }] })[0]!.folders).toEqual([team]);
  }
});

describe("strict folder lists", () => {
  it.each<[string, Record<string, unknown>]>([
    ["an unknown field", { folders: [], partial: true }], ["a folder without an ID", { folders: [{ title: "Team" }] }], ["a bad count", { folders: [{ id: "f1", note_count: "x" }] }],
    ["truncated", { folders: [], truncated: true }], ["more pages without an offset", { folders: [], has_more: true }], ["an offset after the last page", { folders: [], has_more: false, next_offset: 5 }],
    ["a cursor", { folders: [], next_cursor: "c" }], ["incomplete folders", { folders: [], folders_complete: false }], ["a count that does not agree", { folders: [], count: 1 }],
    ["copies that disagree", { folders: [{ id: "f1", title: "A" }, { id: "f1", title: "B" }] }], ["XML with text in it", { text: "<folders>Team</folders>" }],
  ])("refuses %s", (_name, result) => { expect(() => parseFolders(result)).toThrow(GranolaFormatError); });

  it("gives the offset of the next page and the total", () => {
    expect(parseFolderPage({ folders: [{ id: "f1" }], next_offset: 1, total_count: 2 })).toEqual({ folders: [{ id: "f1", name: null, count: null }], rows: 1, offset: 1, total: 2 });
    expect(parseFolderPage({ text: "No folders found." })).toEqual({ folders: [], rows: 0, offset: null, total: null });
    expect(parseFolderPage({ folders: [{ id: "f1" }, { id: "f1" }], next_offset: 2 })).toMatchObject({ folders: [{ id: "f1" }], rows: 2 });
  });
});

describe("strict transcript pages", () => {
  it.each<[string, Record<string, unknown>]>([
    ["cut without an offset", { transcript: "a", truncated: true }], ["an offset on the last page", { transcript: "a", truncated: false, next_offset: 5 }],
    ["more without an offset", { transcript: "a", has_more: true }], ["a cursor", { transcript: "a", next_cursor: "c" }], ["an unknown field", { transcript: "a", partial: true }],
    ["a line without text", { transcript: [{ speaker: "Ana" }] }], ["an unknown field on a line", { transcript: [{ text: "a", redacted: true }] }],
    ["an element that does not close", { text: "<transcript>Ana: hi" }], ["private notes next to it", { text: "<private_notes>x</private_notes><transcript>Ana: hi</transcript>" }],
    ["a cut in the XML", { text: '<transcript truncated="true">Ana: hi</transcript>' }], ["a cut next to plain text", { text: 'Ana: hi <pagination has_more="true" />' }],
  ])("refuses %s", (_name, result) => { expect(() => parseTranscriptPage(result, "m1")).toThrow(GranolaFormatError); });

  it("gives the text, the next offset and the total", () => {
    expect(parseTranscriptPage({ transcript: "Ana", truncated: true, next_offset: 3, total_chars: 5 }, "m1")).toEqual({ text: "Ana", lines: false, offset: 3, total: 5 });
    expect(parseTranscriptPage({ transcript: [{ speaker: "Ana", text: "hi" }] }, "m1")).toEqual({ text: "Ana: hi", lines: true, offset: null, total: null });
    expect(parseTranscriptPage({ text: "Ana: 1 < 2" }, "m1").text).toBe("Ana: 1 < 2");
  });

  it.each<[string, Record<string, unknown>]>([
    ["only the id differs", { id: "m2", meeting_id: "m1", transcript: "a" }], ["only the meeting_id differs", { id: "m1", meeting_id: "m2", transcript: "a" }],
    ["an ID that is not text", { id: 1, transcript: "a" }], ["an empty ID", { meeting_id: "", transcript: "a" }], ["an ID in another case", { id: "M1", transcript: "a" }],
    ["JSON in text next to a matching ID", { meeting_id: "m1", text: '{"meeting_id":"m2","transcript":"a"}' }],
    ["an ID on the transcript element", { text: '<transcript meeting_id="m2">a</transcript>' }], ["an ID in the page data", { transcript: "a", meta: { meeting_id: "m2" } }],
    ["a meeting around the transcript", { text: '<meeting id="m2"><transcript>a</transcript></meeting>' }],
    ["an ID in single quotes", { text: "<page meeting_id = 'm2'>a</page>" }], ["a number in cut JSON", { text: '{"meeting_id": 2, "transcript": "a' }],
  ])("refuses a page of another meeting: %s", (_name, result) => { expect(() => parseTranscriptPage(result, "m1")).toThrow(GranolaFormatError); });

  it.each<[string, Record<string, unknown>]>([
    ["leading elements", { text: "<title>Fictional</title>\n<meeting_id>m2</meeting_id>\nAna: hi" }], ["a tag without quotes", { text: "<page meeting_id=m2>a</page>" }],
    ["an element after its words", { text: "<words>a</words><meeting_id>m2</meeting_id>" }], ["the transcript after the page data", { text: '<pagination has_more="false" /><transcript id="m2">a</transcript>' }],
    ["only one attribute differs", { text: '<transcript id="m1" meeting_id="m2">a</transcript>' }], ["JSON in the transcript element", { text: '<transcript>{"meeting_id":"m2","text":"a"}</transcript>' }],
    ["cut JSON after its words", { text: '{"transcript":"a \\"b\\"","meeting_id":"m2","title":"Fic' }], ["a cut ID", { text: '{"transcript":"a","meeting_id":"m' }],
  ])("refuses page data of another meeting in text: %s", (_name, result) => { expect(() => parseTranscriptPage(result, "m1")).toThrow(GranolaFormatError); });

  const quoted = ['Ana: The order response was {"id":42}.', 'Ana: It sent {"meeting_id":"m2"} back.', "Ana: Write <meeting_id>m2</meeting_id> there.", 'Ana: Use <page meeting_id="m2"> or <id>7</id>.', '[00:01] Ana: It was {"id":42}.'];
  it.each(quoted)("keeps quoted JSON and XML in the words of a transcript: %s", (words) => {
    const pages: Array<Record<string, unknown>> = [
      { transcript: words }, { meeting_id: "m1", transcript: words }, { transcript: [words] }, { transcript: [{ text: words }] }, { text: words }, { id: "m1", text: words },
      { text: JSON.stringify({ transcript: words }) }, { text: JSON.stringify({ meeting_id: "m1", text: words }) },
      { text: `<transcript>${words}</transcript>` }, { text: `<transcript meeting_id="m1">${words}</transcript>` },
    ];
    for (const page of pages) expect(parseTranscriptPage(page, "m1").text).toBe(words);
    // Text that is not one JSON object comes back as it is. The words in its strings are still not page data.
    for (const text of [JSON.stringify([{ meeting_id: "m1", text: words }]), JSON.stringify({ meeting_id: "m1", transcript: words }).slice(0, -2)]) expect(parseTranscriptPage({ text }, "m1").text).toBe(text);
  });

  it("keeps a transcript field that starts with quoted JSON or XML", () => {
    for (const transcript of ['{"id":42} was the response.', "<transcript id='7'>x</transcript> was the response."]) expect(parseTranscriptPage({ transcript }, "m1").text).toBe(transcript);
  });

  it("reads a transcript element with the requested ID in its attributes", () => {
    for (const ids of ['id="m1"', 'meeting_id="m1"', "id='m1' meeting_id='m1'"]) {
      expect(parseTranscriptPage({ text: `<transcript ${ids} truncated="true" next_offset="7">Ana: hi</transcript>` }, "m1")).toEqual({ text: "Ana: hi", lines: false, offset: 7, total: null });
    }
    expect(() => parseTranscriptPage({ text: '<transcript id="m1" partial="true">Ana: hi</transcript>' }, "m1")).toThrow(GranolaPageError);
  });

  it("keeps an ID that does not name a meeting, and escaped text", () => {
    for (const text of ['<speaker id="7">Ana</speaker>: hi', "Ana: my meeting ID is m2", '{"id": null} hi']) expect(parseTranscriptPage({ text }, "m1").text).toBe(text);
    expect(parseTranscriptPage({ text: "<transcript>&lt;meeting_id&gt;m2&lt;/meeting_id&gt;</transcript>" }, "m1").text).toBe("<meeting_id>m2</meeting_id>");
  });
});

it("refuses an answer that is cut short or has an unknown shape", () => {
  expect(() => parseAnswer({ answer: "Yes", truncated: true })).toThrow(GranolaFormatError);
  expect(() => parseAnswer({ answer: { text: "Yes" } })).toThrow(GranolaFormatError);
});

describe("private notes inside a transcript", () => {
  const SECRET = "Fictional secret";
  /** The same result as a page that is not the last one. A JSON object in text holds its own page fields. */
  function paged(result: Record<string, unknown>): Record<string, unknown> {
    const page = { next_offset: 5, truncated: true };
    if (typeof result.text === "string" && result.text.startsWith("{")) return { text: JSON.stringify({ ...JSON.parse(result.text), ...page }) };
    return { ...result, ...page };
  }
  it.each<[string, Record<string, unknown>]>([
    ["an element in the XML body", { text: `<transcript>Ana: hi <private_notes>${SECRET}</private_notes></transcript>` }],
    ["an escaped element in the XML body", { text: `<transcript>Ana: hi &lt;private_notes&gt;${SECRET}&lt;/private_notes&gt;</transcript>` }],
    ["an element that is escaped two times", { text: `<transcript>&amp;lt;private_notes&amp;gt;${SECRET}</transcript>` }],
    ["an element with numeric escapes", { text: `<transcript>&#60;private_notes&#62;${SECRET} &#x3C;/private_notes&#x3E;</transcript>` }],
    ["an escaped element in plain text", { text: `Ana: hi &lt;private_notes&gt;${SECRET}` }],
    ["an element in JSON", { transcript: `Ana: hi\n<private_notes>${SECRET}</private_notes>` }],
    ["an escaped element in JSON", { transcript: `&lt;private_notes&gt;${SECRET}` }],
    ["an element with an attribute", { transcript: `<private_notes id="n1">${SECRET}</private_notes>` }],
    ["an element with a line break in the tag", { transcript: `<private_notes\n>${SECRET}</private_notes>` }],
    ["an element in upper case", { transcript: `<PRIVATE_NOTES>${SECRET}</PRIVATE_NOTES>` }],
    ["the alias my_notes", { transcript: `<my_notes>${SECRET}</my_notes>` }],
    ["the alias user_notes", { transcript: `<user_notes>${SECRET}</user_notes>` }],
    ["an element in JSON text", { text: JSON.stringify({ transcript: `<private_notes>${SECRET}</private_notes>` }) }],
    ["an element in a line of text", { transcript: ["Ana: hi", `<private_notes>${SECRET}</private_notes>`] }],
    ["an element over many lines", { transcript: ["<private_notes>", SECRET, "</private_notes>"] }],
    ["an element in the text of a line", { transcript: [{ speaker: "Ana", text: `<private_notes>${SECRET}</private_notes>` }] }],
    ["an element in the content of a line", { transcript: [{ source: "mic", content: `<my_notes>${SECRET}</my_notes>` }] }],
    ["an element as the speaker", { transcript: [{ speaker: "<private_notes>", text: SECRET }] }],
    ["an element in the lines of JSON text", { text: JSON.stringify({ transcript: [{ text: `<private_notes>${SECRET}</private_notes>` }] }) }],
    ["a field on a line", { transcript: [{ text: "hi", private_notes: SECRET }] }],
    ["a field next to the transcript", { transcript: "hi", private_notes: SECRET }],
    ["a JSON list as text", { text: JSON.stringify([{ text: "hi", private_notes: SECRET }]) }],
    ["JSON in the XML body", { text: `<transcript>${JSON.stringify({ text: "hi", my_notes: SECRET })}</transcript>` }],
    ["escaped JSON in the XML body", { text: `<transcript>{&quot;private_notes&quot;: &quot;${SECRET}&quot;}</transcript>` }],
    ["JSON in a JSON string", { transcript: JSON.stringify({ text: "hi", user_notes: SECRET }) }],
    ["JSON that is encoded two times", { transcript: JSON.stringify(JSON.stringify({ private_notes: SECRET })) }],
    ["a tag with JSON escapes", { transcript: `["\\u003cprivate_notes\\u003e${SECRET}"]` }],
    ["a field next to the transcript in JSON text", { text: JSON.stringify({ transcript: "hi", private_notes: SECRET }) }],
    ["a JSON field after a word", { transcript: `Ana: hi "private_notes": "${SECRET}"` }],
    ["a JSON field with a list after a word", { transcript: `Ana: hi "private_notes": ["${SECRET}"]` }],
    ["a JSON field with an object after a word", { transcript: `Ana: hi "private_notes": {"text": "${SECRET}"}` }],
    ["a JSON field with no quotes on its value", { transcript: `{"private_notes": ${SECRET}}` }],
    ["a later JSON field with no quotes on its value", { transcript: `{"text": "hi", "my_notes": ${SECRET}}` }],
    ["a field at the start of a line", { transcript: `Ana: hi\n"private_notes": ${SECRET}` }],
    ["a field with its value on the next line", { transcript: `Ana: hi "private_notes":\n${SECRET}` }],
    ["a JSON field after ordinary text about the field", { transcript: `Ana: Rename "private_notes": use this. {"private_notes": "${SECRET}"}` }],
    ["a tag directly after a word", { transcript: `Ana: hi<private_notes>${SECRET}` }],
    ["a tag that is not closed", { transcript: `Ana: hi<private_notes ${SECRET}` }],
    ["a malformed tag that looks like a comparison", { transcript: `Ana: hi<private_notes && x>${SECRET}` }],
    ["an end tag after a comparison", { transcript: `Ana: hi<private_notes && ${SECRET}</private_notes>` }],
  ])("refuses %s", (_name, result) => {
    expect(() => parseTranscriptPage(result, "m1")).toThrow(GranolaFormatError);
    expect(() => parseTranscriptPage(paged(result), "m1")).toThrow(GranolaFormatError);
  });

  it("reads the text and the next offset of a page of JSON text", () => {
    const page = paged({ text: JSON.stringify({ transcript: "Ana: \"hi\"" }) });
    expect(Object.keys(page)).toEqual(["text"]);
    expect(parseTranscriptPage(page, "m1")).toMatchObject({ text: "Ana: \"hi\"", lines: false, offset: 5 });
  });

  // Not as raw XML-like text: there readXml() refuses a bare `<my_notes`, because it cannot tell it from a part of the structure.
  it.each(["Bo: if count<my_notes && active, show the count.", "Bo: if count<my_notes || active, show the count."])("keeps a comparison: %s", (words) => {
    const escaped = words.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
    expect(parseTranscriptPage({ transcript: words }, "m1").text).toBe(words);
    expect(parseTranscriptPage({ transcript: [words] }, "m1").text).toBe(words);
    expect(parseTranscriptPage(paged({ text: JSON.stringify({ transcript: words }) }), "m1")).toMatchObject({ text: words, offset: 5 });
    expect(parseTranscriptPage({ text: `<transcript>${escaped}</transcript>` }, "m1").text).toBe(words);
  });

  it.each([
    "Ana: 1 < 2, and 3 > 2; a <b and c> d.", "Ana: my_notes < 5 && user_notes > 3", "Ana: private notes, my notes & user_notes?", "Bo: the private_notes field, or \"private_notes\".",
    "Bo: use <b>bold</b> and <private_notes_v2> or <my_notebook>.", "Bo: \"notes\": none, 'fine' (really)!", "Ana: x <- private_notes", "",
    "Ana: Rename \"private_notes\": use \"notes\" instead.", "Ana: For the label \"my_notes\": use blue.",
  ])("keeps ordinary text: %s", (words) => {
    const escaped = words.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
    expect(parseTranscriptPage({ transcript: words }, "m1").text).toBe(words);
    expect(parseTranscriptPage({ transcript: [words] }, "m1").text).toBe(words);
    expect(parseTranscriptPage({ transcript: [{ speaker: "Ana", text: `${words}.` }] }, "m1").text).toBe(`Ana: ${words}.`);
    expect(parseTranscriptPage({ text: JSON.stringify({ transcript: words }) }, "m1").text).toBe(words);
    expect(parseTranscriptPage({ text: words }, "m1").text).toBe(words);
    expect(parseTranscriptPage({ text: `<transcript>${words}</transcript>` }, "m1").text).toBe(words);
    expect(parseTranscriptPage({ text: `<transcript>${escaped}</transcript>` }, "m1").text).toBe(words);
  });
});
