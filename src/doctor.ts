import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CheckResult } from "./messages/types.js";

/** One line of warden doctor: a source, its state, and the one command or step that fixes it.
 * "info" is a neutral fact, such as a source that this platform does not support. It never fails doctor. */
export interface Health { source: string; status: "ok" | "info" | "warn" | "fail"; detail: string; fix?: string;
  /** True for a source that the owner never connected. It is a choice, so the setup summary leaves it out. */
  unset?: true }

/** The status word of each row. All have one width, so the next column lines up. */
export const STATUS_TEXT: Record<Health["status"], string> = { ok: "ok  ", info: "info", warn: "warn", fail: "FAIL" };

/** The plain lines for a pipe: one line per check, and the fix below it. Scripts can read them, so the format stays. */
export function formatHealth(rows: Health[]): string[] {
  const width = Math.max(...rows.map((r) => r.source.length));
  const lines: string[] = [];
  for (const r of rows) {
    lines.push(`${STATUS_TEXT[r.status]}  ${r.source.padEnd(width)}  ${r.detail}`);
    if (r.fix) lines.push(`      ${" ".repeat(width)}  fix: ${r.fix}`);
  }
  return lines;
}

/** What macOS has on record for the reader's Full Disk Access. "unknown" when this process cannot read the privacy database. */
export type FdaGrant = { state: "unknown" } | { state: "none" } | { state: "denied" } | { state: "allowed"; matchesBinary: boolean | null };

export interface ReaderFacts {
  path: string;
  exists: boolean;
  fda: FdaGrant;
  /** the reader's answer to a schema check, with a short timeout. */
  check: CheckResult;
  /** the pid of the running reader service, or null when it does not run. */
  pid: number | null;
  /** true when a thread of the reader waits in open(): macOS holds the file open for a privacy prompt. */
  blockedInOpen: boolean;
}

export const FDA_STEPS = (path: string) =>
  `System Settings > Privacy & Security > Full Disk Access: select warden-whatsapp-reader and click "-", then click "+", press Cmd+Shift+G, enter ${path} and turn it on. Then run warden service restart.`;

/** The WhatsApp rows of warden doctor. */
export function whatsappHealth(r: ReaderFacts): Health[] {
  if (!r.exists) return [{ source: "whatsapp", status: "fail", detail: `the reader program is missing: ${r.path}`, fix: "npm run build:reader, then warden service restart" }];
  const rows: Health[] = [];
  const fdaOk = r.fda.state === "allowed" && r.fda.matchesBinary !== false;
  if (r.fda.state === "unknown") rows.push({ source: "whatsapp access", status: "warn", detail: "this terminal cannot read the macOS privacy database, so the Full Disk Access grant is not checked" });
  else if (r.fda.state === "none") rows.push({ source: "whatsapp access", status: "fail", detail: `no Full Disk Access for ${r.path}`, fix: FDA_STEPS(r.path) });
  else if (r.fda.state === "denied") rows.push({ source: "whatsapp access", status: "fail", detail: "Full Disk Access is off for the reader", fix: FDA_STEPS(r.path) });
  else if (r.fda.matchesBinary === false) rows.push({ source: "whatsapp access", status: "fail",
    detail: "the Full Disk Access grant belongs to an older build of the reader (another code signature), so macOS ignores it and asks at every reader start", fix: FDA_STEPS(r.path) });
  else rows.push({ source: "whatsapp access", status: "ok", detail: "Full Disk Access matches the reader's signature" });

  if (r.check.ok) {
    rows.push({ source: "whatsapp", status: "ok", detail: `the reader answers (${r.check.chats} chats)` });
  } else if (r.pid !== null && r.blockedInOpen) {
    rows.push({ source: "whatsapp", status: "fail",
      detail: `macOS shows "warden-whatsapp-reader would like to access data from other apps" and the reader waits for it${fdaOk ? "" : ". It asks again at every reader start until Full Disk Access is fixed"}`,
      fix: "click Allow in that dialog on this Mac's screen. Then run warden doctor" });
  } else if (r.pid === null) {
    rows.push({ source: "whatsapp", status: "fail", detail: "the reader service does not run", fix: "warden service restart" });
  } else if (r.check.cause === "reader_unavailable") {
    rows.push({ source: "whatsapp", status: "fail", detail: "the reader runs but does not answer", fix: fdaOk ? "warden service restart" : FDA_STEPS(r.path) });
  } else {
    rows.push({ source: "whatsapp", status: "fail", detail: `${r.check.cause}: ${r.check.detail}`, fix: fdaOk ? "warden service restart" : FDA_STEPS(r.path) });
  }
  return rows;
}

/** Reads the reader's Full Disk Access record and tests it against the reader's signature. */
export function readFdaGrant(readerPath: string, db = "/Library/Application Support/com.apple.TCC/TCC.db"): FdaGrant {
  if (!/^\/[A-Za-z0-9._/ -]+$/.test(readerPath)) return { state: "unknown" };
  let row: string;
  try {
    row = execFileSync("sqlite3", ["-readonly", db,
      `SELECT auth_value || '|' || hex(csreq) FROM access WHERE service = 'kTCCServiceSystemPolicyAllFiles' AND client = '${readerPath.replace(/'/g, "''")}'`],
      { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch { return { state: "unknown" }; }
  if (!row) return { state: "none" };
  const [auth, hex] = row.split("|");
  if (auth !== "2") return { state: "denied" };
  if (!hex) return { state: "allowed", matchesBinary: null };
  const dir = mkdtempSync(join(tmpdir(), "warden-csreq-"));
  try {
    const file = join(dir, "req");
    writeFileSync(file, Buffer.from(hex, "hex"));
    const r = spawnSync("codesign", ["--verify", "-R", file, readerPath], { encoding: "utf8", timeout: 10000 });
    return { state: "allowed", matchesBinary: r.status === 0 };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** The pid of a launchd service, or null. */
export function servicePid(label: string): number | null {
  const r = spawnSync("launchctl", ["print", `gui/${process.getuid!()}/${label}`], { encoding: "utf8" });
  const pid = r.status === 0 ? /\bpid = (\d+)/.exec(r.stdout)?.[1] : undefined;
  return pid ? Number(pid) : null;
}

const OPEN_RE = /\b__open(?:_nocancel)?\b|\bopen\s+\(in libsystem_kernel/;

/** One sample(1) of the process: its stacks, or null when sample cannot read it. */
function sampleOnce(pid: number): string | null {
  const r = spawnSync("sample", [String(pid), "1", "-mayDie"], { encoding: "utf8", timeout: 15000 });
  return r.status === 0 && r.stdout ? r.stdout : null;
}

/**
 * true when a thread of the process stays in open() across several samples in a row.
 * macOS holds open() while a privacy dialog waits for a click. A normal open() of the database is short,
 * so one sample that sees open() does not mean a dialog. sample(1) reads only the stacks of a process that this user owns.
 */
export function waitsInOpen(pid: number, samples = 3, take: (pid: number) => string | null = sampleOnce): boolean {
  for (let i = 0; i < samples; i++) {
    const out = take(pid);
    if (out === null || !OPEN_RE.test(out)) return false;
  }
  return true;
}

/** The reader's schema check, and one retry when the reader does not answer. */
export async function checkReader(check: () => Promise<CheckResult>, attempts = 2): Promise<CheckResult> {
  let result = await check();
  for (let i = 1; i < attempts && !result.ok && result.cause === "reader_unavailable"; i++) result = await check();
  return result;
}

export const READER_CHECK_TIMEOUT_MS = 30_000;
