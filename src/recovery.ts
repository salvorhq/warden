import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { SqliteAuditLog } from "./audit.js";

export interface RecoveryBaseline {
  boot: string;
  armedAt: string;
  tokens: Record<string, string>;
  audit: { seq: number; hash: string } | null;
}

export function recoveryBaseline(db: Database.Database, home: string, boot: string): RecoveryBaseline {
  if (!new SqliteAuditLog(db).verify().ok) throw new Error("The audit chain failed verification.");
  const paths = readdirSync(home, { withFileTypes: true }).filter(file => file.isFile() && file.name.endsWith("-token")).map(file => file.name);
  if (existsSync(join(home, "tokens"))) {
    paths.push(...readdirSync(join(home, "tokens"), { withFileTypes: true }).filter(file => file.isFile()).map(file => `tokens/${file.name}`));
  }
  const tokens = Object.fromEntries(paths.sort().map(path => [path, createHash("sha256").update(readFileSync(join(home, path))).digest("hex")]));
  const audit = db.prepare("SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1").get() as RecoveryBaseline["audit"] | undefined;
  return { boot, armedAt: new Date().toISOString(), tokens, audit: audit ?? null };
}

export function verifyRecovery(baseline: RecoveryBaseline, db: Database.Database, home: string, boot: string) {
  if (baseline.boot === boot) return { reboot: false, tokens: false, audit: false };
  const tokens = Object.entries(baseline.tokens).every(([path, hash]) => {
    const file = join(home, path);
    return existsSync(file) && createHash("sha256").update(readFileSync(file)).digest("hex") === hash;
  });
  const anchor = baseline.audit ? db.prepare("SELECT hash FROM audit WHERE seq = ?").get(baseline.audit.seq) as { hash: string } | undefined : null;
  const audit = (!baseline.audit || anchor?.hash === baseline.audit.hash) && new SqliteAuditLog(db).verify().ok;
  return { reboot: true, tokens, audit };
}

/**
 * The arguments for check-funnel.mjs in the reboot check. After the shared Funnel token is retired
 * (funnel.json "legacyToken": false), the check uses the saved token of the agent named in funnel.json "checkAgent".
 */
export function publicCheckArgs(funnel: { legacyToken?: unknown; checkAgent?: unknown }): string[] {
  if (funnel.legacyToken !== false) return [];
  const agent = funnel.checkAgent;
  if (typeof agent !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(agent)) {
    throw new Error('The shared Funnel token is retired. Set "checkAgent" in funnel.json to an agent with a saved token.');
  }
  return ["--agent", agent];
}
