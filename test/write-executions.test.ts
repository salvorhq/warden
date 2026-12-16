import { describe, expect, it } from "vitest";
import { SqliteAuditLog } from "../src/audit.js";
import { commandIdFor, newCommandId, WriteExecutionStore } from "../src/executions.js";
import { tempDb } from "./helpers.js";

const NOW = new Date("2026-10-14T00:00:00Z");
const base = { requestId: "req_fictional0001", agent: "codex", source: "gdrive", tool: "gdrive_create_file", resource: "gdrive:file:fictional" };

function store() {
  const db = tempDb();
  const audit = new SqliteAuditLog(db);
  return { db, audit, executions: new WriteExecutionStore(db, () => NOW, audit) };
}

describe("command ids", () => {
  it("one request and one item always give the same command id", () => {
    expect(commandIdFor("req_a", "gdrive:request")).toBe(commandIdFor("req_a", "gdrive:request"));
    expect(commandIdFor("req_a", "gdrive:request")).toMatch(/^cmd_[A-Za-z0-9_-]{16}$/);
    expect(commandIdFor("req_a", "gdrive:request")).not.toBe(commandIdFor("req_b", "gdrive:request"));
    expect(commandIdFor("req_a", "gdrive:request")).not.toBe(commandIdFor("req_a", "gdrive:file:x"));
  });

  it("a call without a request gets a new command id each time", () => {
    expect(newCommandId()).toMatch(/^cmd_[A-Za-z0-9_-]{16}$/);
    expect(newCommandId()).not.toBe(newCommandId());
  });
});

describe("WriteExecutionStore", () => {
  it("begin records an intent, and finish records one result", () => {
    const { executions } = store();
    const id = commandIdFor(base.requestId, "gdrive:request");
    executions.begin({ commandId: id, ...base, intentSeq: 4 });
    expect(executions.get(id)).toMatchObject({ command_id: id, state: "intent", attempts: 1, intent_seq: 4, result_seq: null, request_id: base.requestId });
    expect(executions.finish(id, "succeeded", 5)).toBe(true);
    expect(executions.get(id)).toMatchObject({ state: "succeeded", result_seq: 5 });
    // A result is written one time.
    expect(executions.finish(id, "outcome_unknown", 6)).toBe(false);
    expect(executions.get(id)).toMatchObject({ state: "succeeded", result_seq: 5 });
  });

  it("begin refuses a command that is in progress, done, or unknown", () => {
    const { executions } = store();
    for (const [n, state] of (["intent", "succeeded", "outcome_unknown"] as const).entries()) {
      const id = `cmd_fictional${n}`;
      executions.begin({ commandId: id, ...base, intentSeq: 1 });
      if (state !== "intent") executions.finish(id, state, 2);
      expect(() => executions.begin({ commandId: id, ...base, intentSeq: 3 })).toThrow(/already/);
      expect(executions.get(id)).toMatchObject({ state, attempts: 1 });
    }
  });

  it("begin starts a new attempt only after failed_before_send", () => {
    const { executions } = store();
    const id = "cmd_fictional";
    executions.begin({ commandId: id, ...base, intentSeq: 1 });
    executions.finish(id, "failed_before_send", 2);
    executions.begin({ commandId: id, ...base, intentSeq: 7 });
    expect(executions.get(id)).toMatchObject({ state: "intent", attempts: 2, intent_seq: 7, result_seq: null });
  });

  it("lists the commands that the owner must reconcile: unknown outcomes and intents with no result", () => {
    const { executions } = store();
    executions.begin({ commandId: "cmd_done", ...base, intentSeq: 1 });
    executions.finish("cmd_done", "succeeded", 2);
    executions.begin({ commandId: "cmd_unknown", ...base, intentSeq: 3 });
    executions.finish("cmd_unknown", "outcome_unknown", 4);
    executions.begin({ commandId: "cmd_crashed", ...base, requestId: null, intentSeq: 5 });
    expect(executions.unreconciled().map((e) => e.command_id).sort()).toEqual(["cmd_crashed", "cmd_unknown"]);
    expect(executions.forRequest(base.requestId).map((e) => e.command_id).sort()).toEqual(["cmd_done", "cmd_unknown"]);
  });

  it("reconcile closes an unknown outcome one time and writes one audit entry", () => {
    const { executions, audit } = store();
    executions.begin({ commandId: "cmd_unknown", ...base, intentSeq: 3 });
    executions.finish("cmd_unknown", "outcome_unknown", 4);
    expect(executions.reconcile("cmd_unknown", "applied")).toBe(true);
    expect(executions.get("cmd_unknown")).toMatchObject({ state: "reconciled", resolution: "applied" });
    expect(executions.unreconciled()).toEqual([]);
    const entries = audit.tail(10).map((r) => r.entry);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ tool: "write_reconcile", agent: "codex", source: "gdrive", request_id: base.requestId, approval_path: "owner",
      write: { command_id: "cmd_unknown", phase: "reconcile", outcome: "applied" },
      items: [{ resource: base.resource, outcome: "applied" }] });
    // A second answer changes nothing and writes nothing.
    expect(executions.reconcile("cmd_unknown", "not_applied")).toBe(false);
    expect(executions.get("cmd_unknown")).toMatchObject({ resolution: "applied" });
    expect(audit.tail(10)).toHaveLength(1);
  });

  it("reconcile refuses a young intent row: that provider call can still be in progress", () => {
    const db = tempDb();
    const audit = new SqliteAuditLog(db);
    let now = NOW;
    const executions = new WriteExecutionStore(db, () => now, audit);
    executions.begin({ commandId: "cmd_running", ...base, intentSeq: 1 });
    expect(executions.reconcile("cmd_running", "not_applied")).toBe(false);
    expect(executions.get("cmd_running")).toMatchObject({ state: "intent" });
    expect(audit.tail(10)).toHaveLength(0);
    now = new Date(NOW.getTime() + 600_000);
    expect(executions.reconcile("cmd_running", "not_applied")).toBe(true);
    expect(executions.get("cmd_running")).toMatchObject({ state: "reconciled", resolution: "not_applied" });
  });

  it("reconcile does not touch a command with a known result, or an unknown command", () => {
    const { executions, audit } = store();
    executions.begin({ commandId: "cmd_done", ...base, intentSeq: 1 });
    executions.finish("cmd_done", "succeeded", 2);
    expect(executions.reconcile("cmd_done", "not_applied")).toBe(false);
    expect(executions.reconcile("cmd_missing", "applied")).toBe(false);
    expect(executions.get("cmd_done")).toMatchObject({ state: "succeeded", resolution: null });
    expect(audit.tail(10)).toHaveLength(0);
  });

  it("reconcile fails closed: when the audit append throws, the command stays open", () => {
    const { executions, audit } = store();
    executions.begin({ commandId: "cmd_unknown", ...base, intentSeq: 3 });
    executions.finish("cmd_unknown", "outcome_unknown", 4);
    audit.append = () => { throw new Error("fictional: disk full"); };
    expect(() => executions.reconcile("cmd_unknown", "applied")).toThrow(/disk full/);
    expect(executions.get("cmd_unknown")).toMatchObject({ state: "outcome_unknown", resolution: null });
  });
});
