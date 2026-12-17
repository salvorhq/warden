import { describe, expect, it } from "vitest";
import { READER_CHECK_TIMEOUT_MS, checkReader, formatHealth, waitsInOpen, whatsappHealth, type ReaderFacts } from "../src/doctor.js";
import type { CheckResult } from "../src/messages/types.js";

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
    expect(whatsappHealth({ ...base, check: down, pid: null })[1]).toMatchObject({ status: "fail", fix: "warden service restart" });
    expect(whatsappHealth({ ...base, check: down })[1]!.detail).toContain("does not answer");
  });

  it("prints aligned lines with the fix under the problem", () => {
    const lines = formatHealth([{ source: "granola", status: "ok", detail: "connected" },
      { source: "whatsapp", status: "fail", detail: "not running", fix: "warden service restart" }]);
    expect(lines).toEqual(["ok    granola   connected", "FAIL  whatsapp  not running", "                fix: warden service restart"]);
  });

  it("renders an info row in the same four-character column", () => {
    expect(formatHealth([{ source: "whatsapp", status: "info", detail: "macOS only, not available on Linux" },
      { source: "linger", status: "warn", detail: "off" }])).toEqual(["info  whatsapp  macOS only, not available on Linux", "warn  linger    off"]);
  });
});

const OPEN = "    + 861 __open  (in libsystem_kernel.dylib) + 8  [0x181775694]";
const IDLE = "    + 861 __accept  (in libsystem_kernel.dylib) + 8  [0x18177d6cc]";
const feed = (...outs: (string | null)[]) => { let i = 0; return () => outs[Math.min(i++, outs.length - 1)]!; };

describe("warden doctor: pending privacy dialog", () => {
  it("reports a dialog only when open() stays across all samples", () => {
    expect(waitsInOpen(1, 3, feed(OPEN, OPEN, OPEN))).toBe(true);
  });

  it("does not report a dialog when only one sample sees open()", () => {
    expect(waitsInOpen(1, 3, feed(OPEN, IDLE, IDLE))).toBe(false);
    expect(waitsInOpen(1, 3, feed(IDLE, OPEN, IDLE))).toBe(false);
    expect(waitsInOpen(1, 3, feed(OPEN, OPEN, IDLE))).toBe(false);
  });

  it("does not report a dialog when sample cannot read the process", () => {
    expect(waitsInOpen(1, 3, feed(OPEN, null, OPEN))).toBe(false);
  });
});

describe("warden doctor: reader check retry", () => {
  const ok = { ok: true, chats: 3 } as unknown as CheckResult;
  const down = { ok: false, cause: "reader_unavailable", detail: "no answer" } as unknown as CheckResult;
  const schema = { ok: false, cause: "schema", detail: "changed" } as unknown as CheckResult;

  it("uses a 30 s timeout", () => {
    expect(READER_CHECK_TIMEOUT_MS).toBe(30_000);
  });

  it("retries once when the reader does not answer", async () => {
    let calls = 0;
    const r = await checkReader(async () => (++calls === 1 ? down : ok));
    expect(r.ok).toBe(true);
    expect(calls).toBe(2);
  });

  it("stops after one retry", async () => {
    let calls = 0;
    const r = await checkReader(async () => { calls++; return down; });
    expect(r.ok).toBe(false);
    expect(calls).toBe(2);
  });

  it("does not retry other failures or a good answer", async () => {
    let calls = 0;
    await checkReader(async () => { calls++; return schema; });
    await checkReader(async () => { calls++; return ok; });
    expect(calls).toBe(2);
  });
});
