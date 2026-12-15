import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { recoveryBaseline, verifyRecovery } from "../src/recovery.js";
import { FakeApprover, makeApp } from "./helpers.js";

it("requires a different boot and detects changed tokens or audit history", async () => {
  const home = mkdtempSync(join(tmpdir(), "warden-reboot-test-"));
  try {
    const app = makeApp();
    const agent = app.agents.add("fixture").agent;
    const ctx = { agent, approver: new FakeApprover("none") };
    await app.warden.requestData(ctx, { resource: "vault://absent", purpose: "A fictional recovery test" });
    writeFileSync(join(home, "funnel-token"), "fictional token");
    const baseline = recoveryBaseline(app.db, home, "old-boot");
    expect(verifyRecovery(baseline, app.db, home, "old-boot").reboot).toBe(false);
    await app.warden.requestData(ctx, { resource: "vault://absent", purpose: "Another fictional recovery test" });
    expect(verifyRecovery(baseline, app.db, home, "new-boot")).toEqual({ reboot: true, tokens: true, audit: true });
    writeFileSync(join(home, "funnel-token"), "changed token");
    expect(verifyRecovery(baseline, app.db, home, "new-boot").tokens).toBe(false);
    app.db.exec("DELETE FROM audit");
    expect(verifyRecovery(baseline, app.db, home, "new-boot").audit).toBe(false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
