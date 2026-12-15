import Database from "better-sqlite3";
import { homedir, tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { buildWhatsAppFixture, CHATS, FIXTURE_TEXTS, INJECTION } from "./fixtures/whatsapp.js";

describe("test isolation", () => {
  it("points HOME at an empty temporary folder", () => {
    expect(homedir().startsWith(tmpdir())).toBe(true);
    expect(homedir()).not.toMatch(/^\/Users\//);
  });
});

describe("WhatsApp fixture", () => {
  it("has the tables and columns that Warden reads", () => {
    const fixture = buildWhatsAppFixture();
    expect(fixture.path.startsWith(tmpdir())).toBe(true);
    const db = new Database(fixture.path, { readonly: true });
    try {
      const columns = (table: string) => (db.pragma(`table_info(${table})`) as Array<{ name: string }>).map((c) => c.name);
      expect(columns("ZWAMESSAGE")).toEqual(expect.arrayContaining([
        "Z_PK", "ZCHATSESSION", "ZGROUPMEMBER", "ZISFROMME", "ZMESSAGETYPE", "ZMESSAGEDATE",
        "ZFROMJID", "ZPUSHNAME", "ZSTANZAID", "ZTEXT", "ZTOJID",
      ]));
      expect(columns("ZWACHATSESSION")).toEqual(expect.arrayContaining([
        "Z_PK", "ZCONTACTJID", "ZPARTNERNAME", "ZSESSIONTYPE", "ZARCHIVED", "ZHIDDEN", "ZREMOVED", "ZLASTMESSAGEDATE", "ZUNREADCOUNT",
      ]));
      expect(columns("ZWAGROUPMEMBER")).toEqual(expect.arrayContaining(["Z_PK", "ZCHATSESSION", "ZMEMBERJID", "ZCONTACTNAME", "ZFIRSTNAME"]));
      const chats = db.prepare("SELECT COUNT(*) AS n FROM ZWACHATSESSION").get() as { n: number };
      expect(chats.n).toBe(15);
      const media = db.prepare("SELECT COUNT(*) AS n FROM ZWAMESSAGE WHERE ZTEXT IS NULL").get() as { n: number };
      expect(media.n).toBe(1);
      const group = db.prepare("SELECT ZSESSIONTYPE AS t FROM ZWACHATSESSION WHERE ZCONTACTJID = ?").get(CHATS.family.slice(16)) as { t: number };
      expect(group.t).toBe(1);
    } finally { db.close(); }
    expect(FIXTURE_TEXTS).toContain(INJECTION);
  });

  it("omits a column on request", () => {
    const fixture = buildWhatsAppFixture({ omit: ["ZWAMESSAGE.ZSTANZAID"] });
    const db = new Database(fixture.path, { readonly: true });
    try {
      const names = (db.pragma("table_info(ZWAMESSAGE)") as Array<{ name: string }>).map((c) => c.name);
      expect(names).not.toContain("ZSTANZAID");
    } finally { db.close(); }
  });

  it("adds a message after the build", () => {
    const fixture = buildWhatsAppFixture();
    fixture.addMessage({ chat: "marta", id: "NEW1", minutesAgo: 1, text: "A new fictional message." });
    const db = new Database(fixture.path, { readonly: true });
    try {
      expect(db.prepare("SELECT ZTEXT AS t FROM ZWAMESSAGE WHERE ZSTANZAID = 'NEW1'").get()).toEqual({ t: "A new fictional message." });
    } finally { db.close(); }
  });
});
