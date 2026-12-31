import { describe, expect, it } from "vitest";
import { chatApprovalText } from "../src/approvals/wording.js";
import { buildInstructions, SOURCES } from "../src/mcp/instructions.js";
import { makeApp } from "./helpers.js";
import { MemorySource } from "./helpers/fake-granola.js";

describe("server instructions", () => {
  it("names exactly the enabled sources", () => {
    const text = buildInstructions(["granola"]);
    expect(text).toContain("that it covers: Granola meetings, notes and transcripts.");
    expect(text).toContain("granola_* tools");
    expect(text).not.toContain("WhatsApp");
    expect(text).not.toContain("search_messages");
    for (const absent of ["Notion", "Google Calendar", "Google Drive", "personal facts"]) expect(text).not.toContain(absent);
  });

  it("has no GAIA or memory_recall guidance", () => {
    const text = buildInstructions([...SOURCES], { calendarWrite: true });
    expect(text).not.toContain("memory_recall");
    expect(text).not.toMatch(/gaia/i);
  });

  it("lists several sources in one sentence and adds their tool guidance", () => {
    const text = buildInstructions(["whatsapp", "granola", "vault"]);
    expect(text).toContain("that it covers: personal facts and preferences (identity, home, family, health, finance), WhatsApp messages and Granola meetings, notes and transcripts.");
    expect(text).toContain("For the owner's WhatsApp messages, use search_messages");
    expect(text).not.toContain("Use source to select one.");
    expect(text).toContain("Call ask before Notion");
    expect(text).not.toContain("gdrive_");
    expect(text).not.toContain("gcal_");
  });

  it("names gcal_create_event only when a Google account can write to Calendar", () => {
    const read = buildInstructions(["calendar"]);
    expect(read).toContain("that it covers: Google Calendar events.");
    expect(read).toContain("gcal_list_calendars, gcal_list_events and gcal_get_event");
    expect(read).toContain("cannot add events");
    expect(read).not.toContain("gcal_create_event");
    const write = buildInstructions(["calendar"], { calendarWrite: true });
    expect(write).toContain("gcal_get_event and gcal_create_event");
    expect(write).toContain("Every new event needs the owner's approval");
  });

  it("googleListed: names the Google tools for every account state, and says what a refused call returns", () => {
    const text = buildInstructions(["vault"], { googleListed: true, calendarWrite: true, calendarEdit: true, driveEdit: true, gmailWrite: true });
    // The covered data still follows the real state.
    expect(text).not.toMatch(/that it covers:[^.]*Google/);
    for (const tool of ["gcal_create_event", "gcal_update_event", "gdrive_create_file", "gdrive_trash_file", "gmail_send_message"]) expect(text).toContain(tool);
    expect(text).toContain("Warden always lists its Google Calendar, Google Drive and Gmail change tools.");
    expect(text).toContain("the call changes nothing and returns the reason and what the owner must do.");
    expect(buildInstructions(["vault"], { googleListed: true })).toContain("Warden always lists its Google Calendar and Google Drive tools.");
    expect(buildInstructions(["vault"])).not.toContain("always lists");
  });

  it("gives the Warden-first, fallback and no-duplicate order", () => {
    const text = buildInstructions(["vault"]);
    expect(text).toMatch(/^Warden is the first place to look for the owner's private data/);
    expect(text).toContain("It is not the only place.");
    expect(text).toContain("1) Try Warden first.");
    expect(text).toContain("2) If Warden does not offer a source, or Warden returns not_available because the source is not connected or set up, use a native connector that you already have for that service.");
    expect(text).toContain("3) Only then offer to install a new connector.");
    expect(text).toContain("Do not install a duplicate connector when Warden or an existing connector already covers that service.");
    expect(text).toContain("Never use another source to bypass an approval or access restriction.");
  });

  it("sends the agent to check_request after the owner answers, and names no approval of its own", () => {
    const text = buildInstructions(["vault"]);
    expect(text).toContain("The owner can answer in Warden, or in a form when your client supports forms. Then call check_request for that request. Never assume approval.");
    expect(text).not.toMatch(/approve_request|native approval|question tool|Show (the|this) request/);
  });
});

describe("pending approval words", () => {
  it("chat: two choices, items only, request ID only for approve_request", () => {
    const text = chatApprovalText();
    expect(text).toContain("Offer exactly two choices: Allow once and Deny.");
    expect(text).toContain("Name only the listed items, in plain words");
    expect(text).toContain("Do not show the request ID or the purpose in chat.");
    expect(text).toContain("approve_request");
    expect(text).not.toMatch(/Show (the|this) request|its purpose|request ID, purpose/);
  });
});

describe("App.enabledSources", () => {
  it("follows the same signals as the tools: Granola on, WhatsApp off", () => {
    const app = makeApp({}, undefined, { granolaSource: new MemorySource(), whatsappEnabled: () => false });
    expect(app.enabledSources()).toEqual(["vault", "granola"]);
    const text = buildInstructions(app.enabledSources());
    expect(text).toContain("Granola meetings, notes and transcripts");
    expect(text).not.toContain("WhatsApp");
    app.close();
  });

  it("adds WhatsApp when its reader is present", () => {
    const app = makeApp({}, undefined, { whatsappEnabled: () => true });
    expect(app.enabledSources()).toEqual(["vault", "whatsapp"]);
    app.close();
  });
});
