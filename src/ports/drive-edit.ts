/**
 * The port of the tools that trash, restore, copy and share a Drive file. Only types: the code is in src/runtime/drive-edit.ts.
 * The self-hosted root (src/app.ts) always gives it. A hosted root gives it only while the owner has writes on.
 */
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallContext } from "../application/context.js";
import type { Lifecycle } from "../application/lifecycle.js";
import type { Config } from "../config.js";
import type { DriveEditFlow } from "../drive/edit-flow.js";
import type { DriveFlow } from "../drive/flow.js";
import type { DrivePolicy } from "../drive/policy.js";
import type { EmailAccountStore } from "../messages/email/accounts.js";
import type { LabelStore } from "../messages/labels.js";
import type { RuleStore } from "../rules.js";
import type { GoogleTokenSource } from "./google-tokens.js";

/** What the context gives to the port. */
export interface DriveEditParts {
  accounts: EmailAccountStore; tokens: GoogleTokenSource; rules: RuleStore; labels: LabelStore; config: Config; lifecycle: Lifecycle; drive: DriveFlow; drivePolicy: DrivePolicy;
}
export interface DriveEdit {
  flow: DriveEditFlow;
  registerTools(server: McpServer, context: (extra: { signal: AbortSignal; requestId: string | number }) => CallContext | Promise<CallContext>): RegisteredTool[];
}
/** Makes the flow of one context, and registers its connector. */
export type DriveEditPort = (parts: DriveEditParts) => DriveEdit;
