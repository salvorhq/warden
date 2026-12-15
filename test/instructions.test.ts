import { describe, expect, it } from "vitest";
import { chatApprovalText, nativeApprovalText } from "../src/approvals/wording.js";
import { buildInstructions } from "../src/mcp/instructions.js";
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

  it("names GAIA and its tagline in the memory_recall guidance", () => {
    expect(buildInstructions(["granola"])).not.toContain("memory_recall");
    const text = buildInstructions(["granola"], { memoryRecall: true });
    expect(text).toContain("call memory_recall with the project name. It reads GAIA. Gaia, the world that is one shared mind. Collective memory.");
    expect(text).not.toMatch(/the vault/i);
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

  it("keeps the private approval words and no request ID or purpose display", () => {
    const text = buildInstructions(["vault"]);
    expect(text).toContain("Allow once and Deny");
    expect(text).toContain("Do not show the request ID or the purpose in chat.");
    expect(text).not.toMatch(/Show (the|this) request/);
  });
});

describe("pending approval words", () => {
  for (const [name, text] of [["native", nativeApprovalText("req-1")], ["chat", chatApprovalText()]] as const) {
    it(`${name}: two choices, items only, request ID only for approve_request`, () => {
      expect(text).toContain("Offer exactly two choices: Allow once and Deny.");
      expect(text).toContain("Name only the listed items, in plain words");
      expect(text).toContain("Do not show the request ID or the purpose in chat.");
      expect(text).toContain("approve_request");
      expect(text).not.toMatch(/Show (the|this) request|its purpose|request ID, purpose/);
    });
  }

  it("native: names the request for approve_request only", () => {
    expect(nativeApprovalText("req-1")).toContain("call approve_request with request_id=req-1 and decision=allow_once or decision=deny.");
    expect(nativeApprovalText("req-1")).toContain("native question tool");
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
