import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChatRef } from "../src/messages/types.js";
import { chatNameCache, lookupChatNames } from "../src/web/chat-names.js";
import { exactTime, fullTime, homeTimeZone, ruleSentence, targetPhrase, verbPhrase, verbTable, when, type ChatNames } from "../src/web/words.js";

/** Every name, number and address here is fictional. */
const MUM = "whatsapp://chat/447700900001@s.whatsapp.net";
const FAMILY = "whatsapp://chat/120363000000000001@g.us";
const NAMES: ChatNames = new Map([
  [MUM, { name: "Mum", kind: "person" as const }],
  [FAMILY, { name: "Family", kind: "group" as const }],
]);
type Decision = "allow" | "ask" | "deny";
const s = (resource: string, decision: Decision, agent = "*", operation = "*", names: ChatNames = NAMES) =>
  ruleSentence({ agent, resource, operation, decision }, names);

describe("rule sentences", () => {
  it("reads naturally for the examples", () => {
    expect(s("email:personal:*", "ask", "grok-bot")).toBe("Always ask before Grok Bot reads email in your personal account");
    expect(s("email://addr/x@y.example", "allow")).toBe("Always allow any agent to read emails from x@y.example");
    expect(s(MUM, "deny", "claude")).toBe("Never let Claude read the WhatsApp chat with Mum");
  });

  // Each target kind with each decision, for any agent and for one agent.
  const TARGETS: Array<[string, string, string]> = [
    ["email:*", "all your email", "email-all"],
    ["email:work:*", "email in your work account", "email-account"],
    ["email://addr/x@y.example", "emails from x@y.example", "email-address"],
    ["email://domain/bank.example", "emails from anyone at bank.example", "email-domain"],
    ["whatsapp:*", "all your WhatsApp chats", "whatsapp-all"],
    [MUM, "the WhatsApp chat with Mum", "whatsapp-chat person"],
    [FAMILY, "the WhatsApp group “Family”", "whatsapp-chat group"],
    ["label:legal", "anything labelled legal", "label"],
  ];
  const LEAD: Record<Decision, (who: string) => string> = {
    allow: (who) => `Always allow ${who} to read`,
    deny: (who) => `Never let ${who} read`,
    ask: (who) => `Always ask before ${who} reads`,
  };
  for (const [resource, phrase, kind] of TARGETS) {
    for (const decision of ["allow", "deny", "ask"] as const) {
      it(`${kind}, ${decision}`, () => {
        // A Gmail or label Deny for all actions has its own words.
        if (decision !== "deny" || !kind.startsWith("email-") && kind !== "label") {
          expect(s(resource, decision)).toBe(`${LEAD[decision]("any agent")} ${phrase}`);
          expect(s(resource, decision, "claude-code")).toBe(`${LEAD[decision]("Claude Code")} ${phrase}`);
        }
        // In the hosted service, only the Deny of a label keeps the usual words.
        if (decision !== "deny" || !kind.startsWith("email-")) expect(ruleSentence({ agent: "*", resource, operation: "*", decision }, NAMES, undefined, true)).toBe(`${LEAD[decision]("any agent")} ${phrase}`);
      });
    }
  }

  it.each([
    ["email:*", "all your email"], ["email:work:*", "email in your work account"],
    ["email://addr/x@y.example", "email with x@y.example"], ["email://domain/bank.example", "email with anyone at bank.example"], ["label:legal", "anything labelled legal"],
  ])("a Gmail Deny for all actions on %s names reads, changes and sends", (resource, phrase) => {
    expect(s(resource, "deny")).toBe(`Never let any agent read, change or send ${phrase}`);
    expect(s(resource, "deny", "claude-code")).toBe(`Never let Claude Code read, change or send ${phrase}`);
    if (!resource.startsWith("label:")) expect(ruleSentence({ agent: "*", resource, operation: "*", decision: "deny" }, NAMES, undefined, true)).toBe(`Never let any agent read, change or send ${phrase}`);
  });

  it.each([
    ["email:*", "all your email"], ["email:work:*", "email in your work account"],
    ["email://addr/x@y.example", "email with x@y.example"], ["email://domain/bank.example", "email with anyone at bank.example"],
  ])("a Gmail Deny for reads on %s names changes and sends too, also in the hosted service", (resource, phrase) => {
    expect(s(resource, "deny", "*", "read")).toBe(`Never let any agent open, read, change or send ${phrase}`);
    expect(ruleSentence({ agent: "*", resource, operation: "read", decision: "deny" }, NAMES, undefined, true)).toBe(`Never let any agent open, read, change or send ${phrase}`);
    expect(verbTable()["deny|read|0|gmail"]).toBe("open, read, change or send");
    expect(verbTable(true)).toMatchObject({ "deny|read|0|mail": "open, read, change or send", "deny|*|0|mail": "read, change or send", "ask|read|0|mail": "opens and reads" });
    expect(verbTable(true)).not.toHaveProperty("deny|read|0|gmail");
  });

  it.each([
    ["allow", "Always allow Claude Code to get your private detail “person dob”"],
    ["deny", "Never let Claude Code get your private detail “person dob”"],
    ["ask", "Always ask before Claude Code gets your private detail “person dob”"],
  ] as const)("vault, %s", (decision, sentence) => {
    expect(s("vault://person/dob", decision, "claude-code")).toBe(sentence);
  });

  it.each([
    ["search", "allow", "Always allow any agent to search emails from x@y.example"],
    ["search", "deny", "Never let any agent search emails from x@y.example"],
    ["search", "ask", "Always ask before any agent searches emails from x@y.example"],
    ["read", "allow", "Always allow any agent to open and read emails from x@y.example"],
    ["read", "deny", "Never let any agent open, read, change or send email with x@y.example"],
    ["read", "ask", "Always ask before any agent opens and reads emails from x@y.example"],
    ["digest", "allow", "Always allow any agent to get a digest of emails from x@y.example"],
    ["digest", "deny", "Never let any agent get a digest of emails from x@y.example"],
    ["digest", "ask", "Always ask before any agent gets a digest of emails from x@y.example"],
  ] as const)("operation %s, %s", (operation, decision, sentence) => {
    expect(s("email://addr/x@y.example", decision, "*", operation)).toBe(sentence);
  });

  it("names operations on WhatsApp and label rules too", () => {
    expect(s(MUM, "allow", "claude-code", "read")).toBe("Always allow Claude Code to open and read the WhatsApp chat with Mum");
    expect(s("label:legal", "deny", "*", "digest")).toBe("Never let any agent get a digest of anything labelled legal");
    expect(s("whatsapp:*", "ask", "*", "search")).toBe("Always ask before any agent searches all your WhatsApp chats");
  });

  it("only an Ask for new drafts names them, and an Ask for any kind of request does not", () => {
    for (const hosted of [false, true]) {
      const say = (resource: string, operation: string) => ruleSentence({ agent: "*", resource, operation, decision: "ask" }, NAMES, undefined, hosted);
      expect(say("email:*", "create")).toBe("Always ask before any agent saves new drafts in all your email");
      expect(say("email:work:*", "create")).toBe("Always ask before any agent saves new drafts in your work email account");
      expect(say("email://addr/x@y.example", "create")).toBe("Always ask before any agent saves new drafts in email with x@y.example");
      expect(say("email://domain/y.example", "create")).toBe("Always ask before any agent saves new drafts in email with anyone at y.example");
      for (const resource of ["email:*", "email:work:*", "email://addr/x@y.example", "label:legal"]) expect(say(resource, "*")).not.toContain("draft");
    }
    expect(verbTable()["ask|create|0|gmail"]).toBe("saves new drafts in");
    expect(s("beeper:*", "ask", "*", "create")).toBe("Always ask before any agent writes drafts in all your Beeper chats");
    expect(s("beeper:*", "ask")).toBe("Always ask before any agent reads all your Beeper chats");
    expect(verbTable(true)).toMatchObject({ "ask|create|0|mail": "saves new drafts in", "deny|create|0|mail": "save new drafts in" });
  });

  it("gives the form script one verb for each decision and operation", () => {
    expect(verbPhrase("allow", "*", false)).toBe("to read");
    expect(verbPhrase("ask", "digest", false)).toBe("gets a digest of");
    expect(verbPhrase("deny", "search", true)).toBe("get");
  });
});

describe("WhatsApp chat names", () => {
  it("falls back to the number, then to a plain phrase, when no name is known", () => {
    expect(s(MUM, "deny", "claude", "*", new Map())).toBe("Never let Claude read the WhatsApp chat with +447700900001");
    expect(targetPhrase(FAMILY)).toBe("a WhatsApp group");
    expect(targetPhrase("whatsapp://chat/abc123@lid")).toBe("a WhatsApp chat");
  });

  it("names the chat of a message and the account of an email in audit items", () => {
    expect(targetPhrase(`${MUM}/msg/ABC123`, NAMES)).toBe("a message in the WhatsApp chat with Mum");
    expect(targetPhrase(`${MUM}/msg/ABC123`)).toBe("a message in the WhatsApp chat with +447700900001");
    expect(targetPhrase("email://work/msg/18c0ffee")).toBe("an email in your work account");
    expect(targetPhrase("email://work/thread/18c0ffee")).toBe("an email thread in your work account");
  });

  const chat = (uri: string, name: string, kind: ChatRef["kind"] = "person"): ChatRef => ({ uri, name, kind, archived: false, lastMessageAt: null });

  it("reads names from the reader's chat list, archived chats included", async () => {
    const calls: unknown[] = [];
    const names = await lookupChatNames({
      listChats: async (opts) => {
        calls.push(opts);
        return [chat(MUM, " Mum "), chat(FAMILY, "Family", "group"),
          chat("whatsapp://chat/447700900006@s.whatsapp.net", "447700900006@s.whatsapp.net"),
          chat("whatsapp://chat/447700900007@s.whatsapp.net", "+44 7700 900007"),
          chat("not a chat", "Bad"), { uri: MUM.replace("01@", "09@") } as unknown as ChatRef];
      },
    });
    expect(calls).toEqual([{ includeArchived: true }]);
    expect([...names]).toEqual([[MUM, { name: "Mum", kind: "person" }], [FAMILY, { name: "Family", kind: "group" }]]);
  });

  it("gives no names when the reader fails, sends nonsense or is slow", async () => {
    expect((await lookupChatNames({ listChats: async () => { throw new Error("The WhatsApp reader is not running."); } })).size).toBe(0);
    expect((await lookupChatNames({ listChats: async () => "nonsense" as unknown as ChatRef[] })).size).toBe(0);
    const slow = lookupChatNames({ listChats: () => new Promise(() => {}) }, 20);
    expect((await slow).size).toBe(0);
  });

  it("asks the reader at most once a minute", async () => {
    let t = 0;
    let calls = 0;
    const cached = chatNameCache({ listChats: async () => { calls++; return [chat(MUM, "Mum")]; } }, () => t);
    await Promise.all([cached(), cached()]);
    t = 59_000;
    expect((await cached()).get(MUM)?.name).toBe("Mum");
    expect(calls).toBe(1);
    t = 60_000;
    await cached();
    expect(calls).toBe(2);
  });
});

describe("times", () => {
  // 23:30 UTC on 30 June is 00:30 on 1 July in Lisbon (summer time, UTC+1).
  const ISO = "2026-06-30T23:30:00.000Z";
  let saved: string | undefined;
  beforeEach(() => { saved = process.env.WARDEN_TIME_ZONE; process.env.WARDEN_TIME_ZONE = "Europe/Lisbon"; });
  afterEach(() => { if (saved === undefined) delete process.env.WARDEN_TIME_ZONE; else process.env.WARDEN_TIME_ZONE = saved; });

  it("puts the ISO time in datetime and a Lisbon time in the fallback title", () => {
    const html = (when(ISO, Date.parse("2026-07-01T00:00:00.000Z")) as { html: string }).html;
    expect(html).toBe('<time datetime="2026-06-30T23:30:00.000Z" title="Wed, 1 Jul 2026, 12:30 AM">30 min ago</time>');
  });

  it("shows the full time in Lisbon time, marked for the script", () => {
    expect((fullTime(ISO) as { html: string }).html).toBe('<time datetime="2026-06-30T23:30:00.000Z" data-full>Wed, 1 Jul 2026, 12:30 AM</time>');
    expect(fullTime("not a time")).toBe("unknown");
  });

  it("shows the seconds, a fraction and the UTC offset of an exact time", () => {
    const text = (iso: string) => (exactTime(iso) as { html: string }).html.replace(/<[^>]*>/g, "");
    expect(text("2026-06-30T23:30:59.000Z")).toBe("Wed, 1 Jul 2026, 12:30:59 AM UTC+01:00");
    expect(text("2026-06-30T23:30:59.007Z")).toBe("Wed, 1 Jul 2026, 12:30:59.007 AM UTC+01:00");
    process.env.WARDEN_TIME_ZONE = "UTC";
    expect(text("2026-10-01T09:00:00.000Z")).toBe("Thu, 1 Oct 2026, 9:00:00 AM UTC+00:00");
    expect(exactTime("not a time")).toBe("unknown");
  });

  it("follows WARDEN_TIME_ZONE when it changes", () => {
    process.env.WARDEN_TIME_ZONE = "Asia/Tokyo";
    expect((fullTime(ISO) as { html: string }).html).toBe('<time datetime="2026-06-30T23:30:00.000Z" data-full>Wed, 1 Jul 2026, 8:30 AM</time>');
  });
});

describe("home time zone", () => {
  const system = new Intl.DateTimeFormat().resolvedOptions().timeZone;

  it("uses WARDEN_TIME_ZONE when it names a known IANA time zone", () => {
    expect(homeTimeZone({ WARDEN_TIME_ZONE: "America/New_York" })).toBe("America/New_York");
    expect(homeTimeZone({ WARDEN_TIME_ZONE: " Asia/Tokyo " })).toBe("Asia/Tokyo");
  });

  it("falls back to the system time zone when WARDEN_TIME_ZONE is missing, empty or unknown", () => {
    expect(homeTimeZone({})).toBe(system);
    expect(homeTimeZone({ WARDEN_TIME_ZONE: "" })).toBe(system);
    expect(homeTimeZone({ WARDEN_TIME_ZONE: "Mars/Olympus_Mons" })).toBe(system);
  });
});
