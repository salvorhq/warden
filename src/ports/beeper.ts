/**
 * The place for the Beeper connector in a Warden context. Only self-hosted Warden has it: src/app.ts passes the local part
 * (src/runtime/beeper.ts), and the hosted profile ignores it. This file holds types only, so the hosted import graph
 * reaches no Beeper code.
 */
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ZodRawShape } from "zod";
import type { CallContext } from "../application/context.js";
import type { Lifecycle } from "../application/lifecycle.js";
import type { SqliteAuditLog } from "../audit.js";
import type { BeeperFlow } from "../beeper/flow.js";
import type { BeeperStatus } from "../beeper/manage.js";
import type { WriteExecutionStore } from "../executions.js";
import type { ToolSource } from "../mcp/tool-set-core.js";
import type { PendingStore } from "../pending.js";
import type { RuleStore } from "../rules.js";

export interface BeeperParts {
  lifecycle: Lifecycle; rules: RuleStore; executions: WriteExecutionStore; audit: SqliteAuditLog; pending: PendingStore;
  purposeFitMin: number;
  /** false: no timer. */
  watch: boolean;
}
/** One account in the owner's picker. `connection`: the connection and the list that gave the account. Another one can use the same account ID. */
export interface BeeperAccountChoice { id: string; network: string; user: string | null; named: boolean; selected: boolean; connection: string }
/** The owner's commands on the connection. No answer holds the token. */
export interface BeeperAdmin {
  status(): Promise<BeeperStatus>;
  connect(input: { url: string; token: string }): Promise<BeeperAccountChoice[]>;
  accounts(): Promise<BeeperAccountChoice[]>;
  /** The names of these rule targets, for the owner's pages. No ID in them. A target without a name is not in the answer. `lastActivity`: set when the name of the chat is not enough. */
  names(resources: readonly string[]): Promise<Array<{ resource: string; name: string; lastActivity: string | null }>>;
  /** Replaces the selection. `connection`: the one of the list that the owner saw (BeeperAccountChoice). When it is not the current one, nothing changes. */
  select(ids: readonly string[], connection?: string): Promise<number>;
  /** Removes the connection and each Allow rule for Beeper, and ends each open request. Deny and Ask rules stay. */
  disconnect(): Promise<{ rules: number }>;
}
export interface BeeperPart {
  flow: BeeperFlow;
  tools: ToolSource;
  registerTools(server: McpServer, context: (extra: { signal: AbortSignal; requestId: string | number }) => CallContext | Promise<CallContext>): RegisteredTool[];
  /** The extra field of check_request and approve_request. */
  resumeFields: ZodRawShape;
  status(): BeeperStatus;
  admin: BeeperAdmin;
  close(): void;
}
export interface BeeperPort { open(parts: BeeperParts): BeeperPart }
