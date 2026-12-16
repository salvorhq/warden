import { describe, expect, it } from "vitest";
import { formatHealth, whatsappHealth, type ReaderFacts } from "../src/doctor.js";

const path = "/Users/alex/.config/warden/bin/warden-whatsapp-reader";
const base: ReaderFacts = { path, exists: true, fda: { state: "allowed", matchesBinary: true },
  check: { ok: true, chats: 12, textMessages: 3, lastMessageAt: null } as never, pid: 42, blockedInOpen: false };
const down = { ok: false, cause: "reader_unavailable", detail: "The warden-whatsapp-reader service does not answer." } as never;

describe("warden doctor: WhatsApp", () => {
  it("is ok when the grant matches and the reader answers", () => {
    const rows = whatsappHealth(base);
    expect(rows.map((r) => r.status)).toEqual(["ok", "ok"]);
    expect(rows[1]!.detail).toContain("12 chats");
  });

  it("finds a grant for an older build and a pending App Data prompt", () => {
    const rows = whatsappHealth({ ...base, fda: { state: "allowed", matchesBinary: false }, check: down, blockedInOpen: true });
    expect(rows[0]).toMatchObject({ source: "whatsapp access", status: "fail" });
    expect(rows[0]!.detail).toContain("older build");
    expect(rows[0]!.fix).toContain(`click "-", then click "+"`);
    expect(rows[0]!.fix).toContain(path);
    expect(rows[1]!.detail).toContain("would like to access data from other apps");
    expect(rows[1]!.detail).toContain("asks again at every reader start");
    expect(rows[1]!.fix).toContain("click Allow");
  });

  it("does not warn about restarts when the grant is fine", () => {
    const rows = whatsappHealth({ ...base, check: down, blockedInOpen: true });
    expect(rows[1]!.detail).not.toContain("every reader start");
  });

  it("gives one fix for each other failure", () => {
    expect(whatsappHealth({ ...base, exists: false })[0]!.fix).toContain("npm run build:reader");
    expect(whatsappHealth({ ...base, fda: { state: "none" } })[0]!.fix).toContain("Full Disk Access");
    expect(whatsappHealth({ ...base, fda: { state: "denied" } })[0]!.status).toBe("fail");
    expect(whatsappHealth({ ...base, fda: { state: "unknown" } })[0]!.status).toBe("warn");
    expect(whatsappHealth({ ...base, check: down, pid: null })[1]).toMatchObject({ status: "fail", fix: "warden restart" });
    expect(whatsappHealth({ ...base, check: down })[1]!.detail).toContain("does not answer");
  });

  it("prints aligned lines with the fix under the problem", () => {
    const lines = formatHealth([{ source: "granola", status: "ok", detail: "connected" },
      { source: "whatsapp", status: "fail", detail: "not running", fix: "warden restart" }]);
    expect(lines).toEqual(["ok    granola   connected", "FAIL  whatsapp  not running", "                fix: warden restart"]);
  });
});
