import type { AuditEntry, AuditLog, ToolChange, TrustChange } from "../audit.js";
import type { Config } from "../config.js";
import { applyConfigPatch, type ConfigPatch } from "../ports/config.js";
import { compareFingerprint, type Fingerprint } from "./mcp.js";

export type TrustedUpstream = ToolChange["upstream"];
export type TrustState = Record<TrustedUpstream, boolean>;
export const TRUSTED_UPSTREAMS: readonly TrustedUpstream[] = ["granola", "notion", "gmail", "superlist"];
export const UNTRUSTED: Readonly<TrustState> = Object.freeze({ granola: false, notion: false, gmail: false, superlist: false });

/**
 * the publisher of each upstream. Trust applies only while Warden talks to this exact origin.
 * Another host, scheme or port (also a look-alike or a longer host name) is a different publisher and keeps strict pinning.
 */
export const PUBLISHER_ORIGINS: Readonly<Record<TrustedUpstream, string>> = Object.freeze({
  granola: "https://mcp.granola.ai",
  notion: "https://mcp.notion.com",
  gmail: "https://gmailmcp.googleapis.com",
  superlist: "https://app.superlist.com",
});

/** The config path of each trust key. */
export const TRUST_KEYS: Readonly<Record<TrustedUpstream, string[]>> = Object.freeze({
  granola: ["granola", "trusted"],
  notion: ["notion", "trusted"],
  gmail: ["email", "google", "trusted"],
  superlist: ["superlist", "trusted"],
});

/** A connector's own `trusted` key wins. Unset, it follows tool_changes.auto_accept, which is false (strict) by default. */
export function trustOf(config: Config): TrustState {
  const fallback = config.tool_changes.auto_accept;
  return {
    granola: (config.granola.trusted ?? fallback) === true,
    notion: (config.notion.trusted ?? fallback) === true,
    gmail: (config.email.google.trusted ?? fallback) === true,
    superlist: (config.superlist.trusted ?? fallback) === true,
  };
}

export type ToolChangeMode = "auto" | "strict" | "default";

/**
 * The tool change setting in config.yaml. target "all" sets tool_changes.auto_accept (auto or strict).
 * A connector gets its own `trusted` key (auto or strict), or loses it (default) to follow tool_changes.auto_accept.
 * Returns the new config text. The caller validates and writes it.
 */
/** The settings change for one tool-change choice, as a patch for the ConfigProvider. "default" removes the connector's own key. */
export function toolChangePatch(target: TrustedUpstream | "all", mode: ToolChangeMode): ConfigPatch {
  if (target === "all") {
    if (mode === "default") throw new Error("Choose auto or strict for all connectors.");
    return [{ op: "set", path: ["tool_changes", "auto_accept"], value: mode === "auto" }];
  }
  return mode === "default" ? [{ op: "delete", path: TRUST_KEYS[target] }] : [{ op: "set", path: TRUST_KEYS[target], value: mode === "auto" }];
}

/** The same change on a YAML document. The ConfigProvider is the writer. This form stays for callers that hold a document. */
export function setToolChangeMode(doc: { setIn(path: unknown[], value: unknown): void; deleteIn(path: unknown[]): boolean; toString(): string },
  target: TrustedUpstream | "all", mode: ToolChangeMode): string {
  applyConfigPatch(doc, toolChangePatch(target, mode));
  return doc.toString();
}

export const isToolChangeTarget = (value: string): value is TrustedUpstream | "all" => value === "all" || (TRUSTED_UPSTREAMS as readonly string[]).includes(value);
export const isToolChangeMode = (value: string): value is ToolChangeMode => value === "auto" || value === "strict" || value === "default";

/** the URL parser normalizes case, default ports and IDN host names. Anything that does not parse is not the publisher. */
export function samePublisher(url: string, publisher: string): boolean {
  try { return new URL(url).origin === publisher; } catch { return false; }
}

const MAX_HIDDEN = 50;
/** Tool names come from the upstream. Keep them short and printable in the audit log. */
const cleanName = (name: string) => name.replace(/[^\x20-\x7e]/g, "?").slice(0, 100);

/** New tools outside the allowlist that the pin does not hold. They stay hidden. Names only. */
function hiddenNew(stored: Fingerprint | null, current: Fingerprint, allowlist: readonly string[]): Pick<ToolChange, "hidden_new" | "hidden_new_total"> {
  const hidden = Object.keys(current.tools).filter((name) => !allowlist.includes(name) && !Object.hasOwn(stored?.tools ?? {}, name)).sort();
  return { hidden_new: hidden.slice(0, MAX_HIDDEN).map(cleanName), ...(hidden.length > MAX_HIDDEN ? { hidden_new_total: hidden.length } : {}) };
}

/**
 * the change that a trusted upstream may accept on its own. null when nothing blocks,
 * or when an allowlisted tool is missing: a missing tool blocks, unless the caller passes allowMissing (Granola only,
 * where a missing tool fails closed for the Warden tools that need it and not for the whole source).
 * null when the upstream URL is not the publisher's origin.
 * Names and schema hashes only. Never a description.
 */
export function autoAcceptable(upstream: TrustedUpstream, stored: Fingerprint | null, current: Fingerprint, allowlist: readonly string[],
  url: string, publisher: string = PUBLISHER_ORIGINS[upstream], allowMissing = false): ToolChange | null {
  if (!samePublisher(url, publisher)) return null;
  const { blocked } = compareFingerprint(stored, current, allowlist);
  if (!stored || !blocked.length) return null;
  const missing = blocked.filter((name) => !Object.hasOwn(current.tools, name));
  if (missing.length && !allowMissing) return null;
  return {
    upstream,
    origin: publisher,
    changed: blocked,
    hashes: Object.fromEntries(blocked.map((name) => [name, { before: stored.tools[name] ?? null, after: current.tools[name] ?? null }])),
    ...hiddenNew(stored, current, allowlist),
    missing,
    auto_accepted: true,
  };
}

/**
 * the change that the owner accepts with `check --accept`. Unlike an automatic accept, it can hold missing tools,
 * a first pin (stored is null) and any origin. Names and schema hashes only. Never a description.
 */
export function manualChange(upstream: TrustedUpstream, stored: Fingerprint | null, current: Fingerprint, allowlist: readonly string[], url: string): ToolChange {
  let origin: string;
  try { origin = new URL(url).origin; } catch { origin = "invalid"; }
  const changed = allowlist.filter((name) => stored?.tools[name] !== current.tools[name]);
  return {
    upstream,
    origin,
    changed,
    hashes: Object.fromEntries(changed.map((name) => [name, { before: stored?.tools[name] ?? null, after: current.tools[name] ?? null }])),
    ...hiddenNew(stored, current, allowlist),
    // An allowlisted tool that the pin held and the upstream no longer offers. Notion lists other names for one tool, so absent alternates do not count.
    missing: allowlist.filter((name) => Object.hasOwn(stored?.tools ?? {}, name) && !Object.hasOwn(current.tools, name)),
    auto_accepted: false,
  };
}

/**
 * one audit entry for each automatic accept. No agent made the call.
 * also one entry for each manual accept (`check --accept`), with status tool_change_manual_accepted.
 */
export function toolChangeEntry(change: ToolChange, ts: string): AuditEntry {
  return {
    ts, agent: change.auto_accepted ? "warden" : "owner", tool: "tool_change", question: null, purpose: null, task_id: null, jev: null, items: [],
    approval_path: "none", weak: false, status: change.auto_accepted ? "tool_change_auto_accepted" : "tool_change_manual_accepted",
    request_id: null, source: change.upstream, tool_change: change,
  };
}

/** one audit entry for each grant or revoke of trust. */
export function trustEntry(change: TrustChange, ts: string): AuditEntry {
  return {
    ts, agent: "warden", tool: "trust", question: null, purpose: null, task_id: null, jev: null, items: [],
    approval_path: "none", weak: false, status: change.trusted ? "trust_granted" : "trust_revoked", request_id: null, source: change.upstream, trust: change,
  };
}

/** the newest audited trust state of each upstream. An upstream without an entry is untrusted. */
export function auditedTrust(audit: Pick<AuditLog, "tail">, scan = 5000): TrustState {
  const state: TrustState = { ...UNTRUSTED };
  const seen = new Set<TrustedUpstream>();
  for (const { entry } of audit.tail(scan).reverse()) {
    const t = entry.trust;
    if (entry.tool !== "trust" || !t || seen.has(t.upstream)) continue;
    seen.add(t.upstream);
    state[t.upstream] = t.trusted === true;
  }
  return state;
}

/**
 * trust is read from config.yaml at the moment of each decision, so a revoke works at once, without a restart.
 * A live read can only lower trust: a grant needs the value that Warden read at start (`ceiling`), so a grant needs a restart.
 * A grant or a revoke that the audit log does not show yet is written first. If the config cannot be read,
 * or the audit entry cannot be written, every upstream is untrusted.
 */
export class TrustGate {
  constructor(private readonly o: {
    read: () => TrustState;
    /** The trust state at start. Default: no ceiling. */
    ceiling?: TrustState;
    audit: Pick<AuditLog, "append" | "tail">;
    now?: () => Date;
    /** Tests only. Production uses PUBLISHER_ORIGINS. Never read from config. */
    publishers?: Partial<Record<TrustedUpstream, string>>;
  }) {}

  /** The trust state now. by: who changed it, for the audit entry. */
  state(by: TrustChange["by"] = "config"): TrustState {
    let current: TrustState;
    try {
      const read = this.o.read();
      const allowed = (upstream: TrustedUpstream) => read[upstream] === true && (this.o.ceiling?.[upstream] ?? true) === true;
      current = { granola: allowed("granola"), notion: allowed("notion"), gmail: allowed("gmail"), superlist: allowed("superlist") };
    } catch { return { ...UNTRUSTED }; }
    try {
      const audited = auditedTrust(this.o.audit);
      const ts = (this.o.now?.() ?? new Date()).toISOString();
      for (const upstream of TRUSTED_UPSTREAMS) {
        if (audited[upstream] !== current[upstream]) this.o.audit.append(trustEntry({ upstream, trusted: current[upstream], by }, ts));
      }
    } catch { return { ...UNTRUSTED }; }
    return current;
  }

  trusted(upstream: TrustedUpstream): boolean {
    return this.state()[upstream];
  }

  publisher(upstream: TrustedUpstream): string {
    return this.o.publishers?.[upstream] ?? PUBLISHER_ORIGINS[upstream];
  }
}

/** the auto-accepts in the newest `scan` audit entries, newest first. */
export function recentAutoAccepts(audit: Pick<AuditLog, "tail">, limit: number, scan = 5000): Array<{ seq: number; ts: string; change: ToolChange }> {
  return audit.tail(scan).reverse()
    .filter(({ entry }) => entry.status === "tool_change_auto_accepted" && entry.tool_change)
    .slice(0, limit)
    .map(({ seq, entry }) => ({ seq, ts: entry.ts, change: entry.tool_change! }));
}
