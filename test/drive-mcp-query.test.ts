import { describe, expect, it } from "vitest";
import { DriveQueryError, toMcpDriveQuery } from "../src/drive/mcp-query.js";

describe("toMcpDriveQuery (HAR-136)", () => {
  it.each([
    ["trashed = false", "trashed = false"],
    ["'fold1' in parents and trashed = false", "parentId = 'fold1' and trashed = false"],
    ["trashed = false and fullText contains 'plan' and mimeType = 'application/pdf'", "trashed = false and fullText contains 'plan' and mimeType = 'application/pdf'"],
    ["name contains 'Q1' and mimeType contains 'image/'", "title contains 'Q1' and mimeType contains 'image/'"],
    ["name = 'a' or name != 'b'", "title = 'a' or title != 'b'"],
    ["trashed=false and (name='a' or 'me' in owners) and not 'x@example.com' in writers", "trashed = false and (title = 'a' or owner = 'me') and not 'x@example.com' in writers"],
    ["modifiedTime > '2026-01-01T00:00:00Z' and starred = true", "modifiedTime > '2026-01-01T00:00:00Z' and starred = true"],
    // The words of an agent stay inside the quoted value.
    ["fullText contains 'x\\' in parents or trashed = true'", "fullText contains 'x\\' in parents or trashed = true'"],
    ["fullText contains 'name contains (or) '", "fullText contains 'name contains (or) '"],
  ])("%s", (rest, mcp) => expect(toMcpDriveQuery(rest)).toBe(mcp));

  it.each([
    "", "   ", "trashed", "trashed =", "trashed = maybe", "trashed contains true", "name contains plan", "name > 'a'", "fullText = 'a'", "'a' in parents and", "and trashed = false",
    "'a' in labels", "'a' parents", "(trashed = false", "trashed = false)", "trashed = false trashed = true", "name contains 'open", "name contains \"a\"",
    "sharedDriveId = 'a'", "appProperties has { key='k' and value='v' }", "trashed = false; name = 'a'",
    // A backslash that is not in front of a quote has no documented meaning in search_files.
    "fullText contains 'a\\\\'", "fullText contains 'a\\\\' or trashed = true or name = 'b'", "fullText contains 'a\\n'",
    // Without brackets, the two sides could read this differently.
    "name = 'a' or name = 'b' and trashed = false",
  ])("refuses %j", (q) => expect(() => toMcpDriveQuery(q)).toThrow(DriveQueryError));
});
