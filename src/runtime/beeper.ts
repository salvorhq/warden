/** The Beeper part of a self-hosted context. src/app.ts makes it. The hosted entry does not reach this file. */
import { beeperAccounts, beeperStatus, clientOf, connectBeeper, disconnectBeeper, selectBeeperAccounts } from "../beeper/manage.js";
import { BeeperFlow } from "../beeper/flow.js";
import { BeeperPolicy } from "../beeper/policy.js";
import { beeperRecords } from "../beeper/records.js";
import { BeeperVault } from "../beeper/credentials.js";
import { beeperResumeFields, registerBeeperTools } from "../mcp/beeper.js";
import type { BeeperPort } from "../ports/beeper.js";
import type { Logger } from "../ports/logger.js";
import type { SqlDatabase } from "../ports/sql.js";

/** A request that ends clears its text. This timer ends the requests that nobody opens again. It starts with the first open request. */
const SWEEP_MS = 60_000;

export function localBeeper(o: { dir: string; db: SqlDatabase; now: () => Date; logger: Logger; fetchImpl?: typeof fetch }): BeeperPort {
  const vault = new BeeperVault(o.dir, o.logger);
  const fetchImpl = o.fetchImpl ?? fetch;
  return {
    open({ lifecycle, rules, executions, audit, pending, purposeFitMin, watch }) {
      let timer: ReturnType<typeof setInterval> | undefined;
      const sweep = () => { try { if (o.db.open) pending.expireDue("beeper"); } catch { /* The next sweep tries again. */ } };
      const arm = () => { if (watch && !timer) { timer = setInterval(sweep, SWEEP_MS); timer.unref(); } };
      const flow = new BeeperFlow({ connection: () => vault.load(), apiFor: (c) => clientOf(c, fetchImpl), policy: new BeeperPolicy(rules, purposeFitMin),
        records: beeperRecords({ db: o.db, executions, audit, pending, now: o.now }), lifecycle, onAsk: arm });
      // A request of an earlier run can still be open.
      if (watch && pending.hasOpen("beeper")) arm();
      const status = () => beeperStatus(vault);
      return {
        flow, resumeFields: beeperResumeFields, status,
        tools: { id: "beeper", dir: o.dir, stamp: () => vault.version(), available: () => flow.available() },
        registerTools: (server, context) => registerBeeperTools(server, flow, context, sweep),
        admin: {
          status: async () => status(),
          connect: (input) => connectBeeper(vault, input, fetchImpl, o.now()),
          accounts: () => beeperAccounts(vault, fetchImpl),
          names: (resources) => flow.targetNames(resources),
          select: (ids, connection) => selectBeeperAccounts(vault, ids, fetchImpl, connection),
          disconnect: async () => disconnectBeeper({ vault, db: o.db, rules, audit, pending, now: o.now }),
        },
        close: () => clearInterval(timer),
      };
    },
  };
}
