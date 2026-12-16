import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { SqliteAuditLog } from "./audit.js";
import { openDb } from "./db.js";
import { assertLiveDbAllowed } from "./live-db-guard.js";
import { parseDocument } from "yaml";
import { staleCallbackUrl } from "./google/redirect.js";
import { parseConfig } from "./config.js";
import { privateWrite } from "./token-files.js";
import { auditedTrust, TRUST_KEYS, TRUSTED_UPSTREAMS, type TrustedUpstream } from "./upstream/trust.js";

/** Runtime state that belongs to one running install. Migrate does not copy it. The database is copied on its own. */
const SKIP = new Set(["logs", "run", "tmp", ".DS_Store", "warden.db", "warden.db-wal", "warden.db-shm", "warden.db-journal"]);
/** Text files that can name the old folder in an absolute path. */
const PATH_FILES = ["config.yaml", "funnel.json", "whatsapp-reader.json"];

export interface MigrateResult {
  /** Where the files of a fresh install in the target moved, or null when the target was empty. */
  moved: string | null;
  /** The top-level names copied, besides the database. */
  copied: string[];
  agents: number;
  rules: number;
  auditEntries: number;
  chainOk: boolean;
  brokenAt?: number;
  /** Connectors that auto-accepted tool changes in the old install without a key in config.yaml. Migrate writes the key. */
  keptAutoAccept: TrustedUpstream[];
  /** The old default callback on port 8443, which migrate removed from config.yaml. Sign-in then uses the loopback address. */
  droppedCallback: string | null;
}

/** The real path, also for a folder that does not exist yet (its nearest existing parent is resolved). */
function real(path: string): string {
  const full = resolve(path);
  if (existsSync(full)) return realpathSync(full);
  const parent = dirname(full);
  return parent === full ? full : join(real(parent), basename(full));
}
const inside = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

/** Copy file and folder modes from the old folder, so private files stay 0600 and folders 0700. */
function copyModes(from: string, to: string): void {
  for (const name of readdirSync(from)) {
    const source = join(from, name);
    const target = join(to, name);
    const st = lstatSync(source);
    if (st.isSymbolicLink() || !existsSync(target)) continue;
    chmodSync(target, st.mode & 0o7777);
    if (st.isDirectory()) copyModes(source, target);
  }
}

/**
 * Copy the product data of an older install (connections and their credentials, agent tokens, rules, pending
 * approvals, the audit log, memory, the WhatsApp reader and its identity) into the current WARDEN_HOME.
 * Stop the old services first. The old folder is only read. Files that a fresh install already created in the
 * target move to <target>/pre-migrate-<time>/, so nothing is deleted. The database is copied with the SQLite
 * backup API, so the copy is consistent and the audit hash chain stays the same.
 */
export async function migrateHome(fromInput: string, toInput: string, now: Date = new Date()): Promise<MigrateResult> {
  const from = real(fromInput);
  const to = real(toInput);
  if (!existsSync(from) || !statSync(from).isDirectory()) throw new Error("The old folder does not exist.");
  if (inside(to, from) || inside(from, to)) throw new Error("The old and the new folder must be separate folders.");
  if (!existsSync(join(from, "config.yaml")) || !existsSync(join(from, "warden.db"))) {
    throw new Error("The old folder has no config.yaml and warden.db. Give the WARDEN_HOME of the old install.");
  }
  // the same guard as every database open: no test run and no scratch copy of the code may touch the live home.
  assertLiveDbAllowed(join(from, "warden.db"));
  assertLiveDbAllowed(join(to, "warden.db"));

  mkdirSync(to, { recursive: true, mode: 0o700 });
  chmodSync(to, 0o700);
  let moved: string | null = null;
  const existing = readdirSync(to).filter((name) => !name.startsWith("pre-migrate-") && name !== ".DS_Store");
  if (existing.length) {
    moved = join(to, "pre-migrate-" + now.toISOString().replace(/[:.]/g, "-"));
    mkdirSync(moved, { mode: 0o700 });
    for (const name of existing) renameSync(join(to, name), join(moved, name));
  }

  const copied: string[] = [];
  for (const name of readdirSync(from).sort()) {
    if (SKIP.has(name) || name.startsWith("pre-migrate-")) continue;
    cpSync(join(from, name), join(to, name), { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    copied.push(name);
  }
  copyModes(from, to);

  const source = openDb(join(from, "warden.db"), undefined, { foreign: true });
  try {
    await source.backup(join(to, "warden.db"));
  } finally {
    source.close();
  }
  chmodSync(join(to, "warden.db"), 0o600);

  // an absolute path into the old folder now points into the new one.
  for (const name of PATH_FILES) {
    const path = join(to, name);
    if (!existsSync(path)) continue;
    const text = readFileSync(path, "utf8");
    let next = text;
    for (const old of new Set([resolve(fromInput), from])) next = next.split(old + sep).join(resolve(toInput) + sep);
    if (next !== text) writeFileSync(path, next, { mode: 0o600 });
  }
  for (const dir of ["logs", "run"]) mkdirSync(join(to, dir), { recursive: true, mode: 0o700 });

  const db = openDb(join(to, "warden.db"));
  try {
    const count = (table: string) => {
      const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
      return exists ? (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n : 0;
    };
    const audit = new SqliteAuditLog(db);
    const verified = audit.verify();
    // an older install auto-accepted tool changes when a connector had no key. New installs are strict by default.
    // The audit log shows what the old install did, so a connector that auto-accepted keeps doing so, as an explicit key.
    const keptAutoAccept: TrustedUpstream[] = [];
    const configPath = join(to, "config.yaml");
    const doc = parseDocument(readFileSync(configPath, "utf8"));
    const audited = auditedTrust(audit);
    for (const upstream of TRUSTED_UPSTREAMS) {
      if (audited[upstream] === true && !doc.hasIn(TRUST_KEYS[upstream])) {
        doc.setIn(TRUST_KEYS[upstream], true);
        keptAutoAccept.push(upstream);
      }
    }
    // the old default callback (port 8443 on the ts.net host) is often taken by other software. Drop it; warden google setup sets the new one.
    const callback = doc.getIn(["email", "callback_url"]);
    const droppedCallback = typeof callback === "string" && staleCallbackUrl(callback) ? callback : null;
    if (droppedCallback) doc.deleteIn(["email", "callback_url"]);
    if (keptAutoAccept.length || droppedCallback) {
      parseConfig(doc.toString());
      privateWrite(configPath, doc.toString());
    }
    return {
      moved, copied, agents: count("agents"), rules: count("rules"), auditEntries: count("audit"), keptAutoAccept, droppedCallback,
      chainOk: verified.ok, ...(verified.brokenAt === undefined ? {} : { brokenAt: verified.brokenAt }),
    };
  } finally {
    db.close();
  }
}

/** For messages: a path relative to the user's home when it is inside it. */
export const shortPath = (path: string, home: string) => (inside(path, home) ? "~/" + relative(home, path) : path);
