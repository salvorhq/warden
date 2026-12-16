import { statement } from "../store/sqlite/statements.js";
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, mkdirSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type Database from "better-sqlite3";
import { localPaths } from "../ports/paths.js";
import { assertLiveDbAllowed, type LiveDbGuard } from "../live-db-guard.js";

/**
 * a stable machine identity for GAIA. The id is random and lives in <WARDEN_HOME>/memory-machine-id.
 * The host name is only a readable label, so a rename keeps one history.
 */
export const MACHINE_ID_FILE = "memory-machine-id";
const ID = /^m_[0-9a-f]{16}$/;

/** The default home is for the process edge only (the CLI). Library code passes `paths.memory.machineId`. */
export const machineIdPath = (home = localPaths().home) => join(home, MACHINE_ID_FILE);

/** The machine name without a DNS suffix: os.hostname() can give a network name (such as a Tailscale name) that changes. */
export const machineName = (host: string) => host.split(".")[0] || host;

export interface Machine { id: string; label: string }

function readId(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 64) throw new Error(`The machine id file ${path} is not valid. Move it away and run the command again.`);
    const buffer = Buffer.alloc(st.size);
    readSync(fd, buffer, 0, st.size, 0);
    const id = buffer.toString("utf8").trim();
    if (!ID.test(id)) throw new Error(`The machine id file ${path} is not valid. Move it away and run the command again.`);
    return id;
  } finally {
    closeSync(fd);
  }
}

/** A temp file, then a hard link into place: a reader never sees a half-written id, and two processes never make two ids. */
function writeId(path: string, id: string): string {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = join(dirname(path), `.${MACHINE_ID_FILE}.${process.pid}.${randomBytes(6).toString("hex")}`);
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeSync(fd, `${id}\n`); } finally { closeSync(fd); }
  try {
    linkSync(temp, path);
    return id;
  } catch (error) {
    // Another process wrote the file first. Its id wins.
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return readId(path)!;
    throw error;
  } finally {
    unlinkSync(temp);
  }
}

/**
 * Resolve this machine. The first run makes the id and moves every older row (keyed by a host name) to it: this
 * database has rows from this machine only, because multi-machine sync does not exist. Each run records the label.
 */
export function resolveMachine(db: Database.Database, host: string, opts: { path?: string; guard?: LiveDbGuard; now?: () => Date } = {}): Machine {
  const path = opts.path ?? machineIdPath();
  assertLiveDbAllowed(path, opts.guard, "memory machine id");
  const label = machineName(host);
  const now = (opts.now ?? (() => new Date()))().toISOString();
  let id = readId(path);
  if (!id) {
    // A lost id file: reuse the one machine that the database knows, so the history stays in one piece.
    const known = statement(db, "SELECT id FROM memory_machines").all() as Array<{ id: string }>;
    id = writeId(path, known.length === 1 ? known[0]!.id : `m_${randomBytes(8).toString("hex")}`);
  }
  const machine = id;
  db.transaction(() => {
    const exists = statement(db, "SELECT 1 FROM memory_machines WHERE id = ?").get(machine);
    if (!exists) statement(db, "INSERT INTO memory_machines (id, label, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)").run(machine, label, now, now);
    else statement(db, "UPDATE memory_machines SET label = ?, last_seen_at = ? WHERE id = ?").run(label, now, machine);
    const addLabel = statement(db, "INSERT OR IGNORE INTO memory_machine_labels (machine_id, label, first_seen_at) VALUES (?, ?, ?)");
    addLabel.run(machine, label, now);
    // Rows from before this fix hold a host name. They move to the stable id, and the old name stays as a label.
    const legacy = statement(db, "SELECT DISTINCT machine FROM memory_files WHERE machine NOT IN (SELECT id FROM memory_machines)").all() as Array<{ machine: string }>;
    for (const { machine: old } of legacy) {
      const clash = statement(db, `SELECT COUNT(*) AS n FROM memory_files a JOIN memory_files b ON a.path = b.path
        WHERE a.machine = ? AND b.machine = ?`).get(old, machine) as { n: number };
      // The same path under the old name and the new id: keep both rows. The old row keeps its name, so nothing is lost.
      if (clash.n) {
        statement(db, "UPDATE memory_files SET machine = ? WHERE machine = ? AND path NOT IN (SELECT path FROM memory_files WHERE machine = ?)").run(machine, old, machine);
        // The rows that stay under the old name are an older copy of a path that the id holds now. No scan sees them
        // again, so they show as deleted-source, not as a second current item.
        statement(db, "UPDATE memory_files SET deleted = 1, stat_key = NULL WHERE machine = ?").run(old);
      } else {
        statement(db, "UPDATE memory_files SET machine = ? WHERE machine = ?").run(machine, old);
      }
      addLabel.run(machine, old, now);
    }
  }).immediate();
  return { id: machine, label };
}

/** The readable label of each machine id, for owner views and recall. */
export function machineLabels(db: Database.Database): Map<string, string> {
  return new Map((statement(db, "SELECT id, label FROM memory_machines").all() as Array<{ id: string; label: string }>).map((r) => [r.id, r.label]));
}
