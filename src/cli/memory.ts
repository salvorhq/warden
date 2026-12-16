/** The memory noun: GAIA, the memory capture of AI tools. Off unless memory.enabled. */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { SqliteAuditLog } from "../audit.js";
import { loadConfig, loadEnv, wardenHome } from "../config.js";
import { openDb } from "../db.js";
import { JevDuplicateJudge, MemoryDedup } from "../memory/dedup.js";
import { lineDiff } from "../memory/diff.js";
import { loadMemoryHmacKey, memoryHmacKeyPath, protectMemoryKey } from "../memory/hmac-key.js";
import { resolveMachine } from "../memory/machine.js";
import {
  installMemoryService, logPath, MEMORY_LABEL, memoryPlist, memoryServiceState, nodeDrift, rotateLog, uninstallMemoryService, type ServicePaths,
} from "../memory/service.js";
import { MemoryStore, type ItemVersion, type MemoryItem } from "../memory/store.js";
import { MemoryWatcher } from "../memory/watcher.js";
import { stableNodePath } from "../node-path.js";
import { JevResolver } from "../resolver/jev.js";
import { paths } from "../setup/paths.js";
import { UNKNOWN, type Command } from "./shared.js";

export const memory: Command = async (sub, rest, { io, openManaged }) => {
  if (["install", "watch", "scan"].includes(sub ?? "") && !loadConfig().memory.enabled) {
    throw new Error("GAIA memory is not part of this release. To try it anyway, set memory.enabled: true in config.yaml.");
  }
  // the watcher opens only the database. It starts no MCP server and no connector.
  const repo = paths.packageRoot();
  const service: ServicePaths = {
    node: stableNodePath(), repo, wardenHome: paths.home(), home: homedir(),
    pathEnv: process.env.PATH ?? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
  };
  const runner = (command: string, args: string[]) => spawnSync(command, args, { stdio: "ignore" });
  if (sub === "install") {
    const { values } = parseArgs({ args: rest, options: { print: { type: "boolean" } } });
    if (values.print) { io.out(memoryPlist(service).trimEnd()); return 0; }
    const drift = nodeDrift(service.home, service.node);
    if (drift) io.out(`${drift.replace(/ Run warden memory install to update it\.$/, "")} Installing again.`);
    // a key from before this change gets the Time Machine exclusion here. A new key gets it on creation.
    const keyPath = memoryHmacKeyPath(service.wardenHome);
    if (protectMemoryKey(keyPath, { warn: io.err })) io.out(`Excluded ${keyPath} from Time Machine.`);
    const path = await installMemoryService(service, runner, process.getuid!());
    io.out(`Installed and loaded ${MEMORY_LABEL}: ${path}`);
    return 0;
  }
  if (sub === "uninstall") {
    if (rest.length) return UNKNOWN;
    io.out(uninstallMemoryService(homedir(), runner, process.getuid!()) ? `Removed ${MEMORY_LABEL}. The captured memory stays in warden.db.` : `${MEMORY_LABEL} is not installed.`);
    return 0;
  }
  const MEMORY_SUBS = ["watch", "scan", "status", "forget", "resume", "list", "show", "history", "export", "correct", "dedup"];
  if (!sub || !MEMORY_SUBS.includes(sub)) return UNKNOWN;
  const config = loadConfig();
  const db = openDb(paths.db(config));
  try {
    // Only a capture (and forget --match) needs the HMAC key. Status and the owner views do not create it.
    // forget --path and forget --id read only the plain path rules, so they run without it (B1).
    const flag = (name: string) => rest.some((a) => a === name || a.startsWith(`${name}=`));
    const needsKey = sub === "watch" || sub === "scan" || (sub === "forget" && (flag("--match") || flag("--regex")) && !flag("--dry-run"));
    // B2: a new owner note goes through the match rules. An existing key is read, never created: no key, no match rule.
    const keyPath = memoryHmacKeyPath();
    const key = needsKey ? loadMemoryHmacKey(keyPath, undefined, { warn: io.err })
      : sub === "correct" && existsSync(keyPath) ? loadMemoryHmacKey(keyPath, undefined, { warn: io.err }) : null;
    // the stable machine id. The host name is only the label.
    const machine = resolveMachine(db, hostname());
    const audit = new SqliteAuditLog(db);
    const store = new MemoryStore(db, audit, machine, key);
    const dedup = new MemoryDedup(db, audit);
    const itemId = (value: string | undefined) => {
      if (!value || !/^#?\d+$/.test(value)) throw new Error(`warden memory ${sub} needs an item id, such as 12. warden memory list shows the ids.`);
      return Number(value.replace(/^#/, ""));
    };
    const fromStdin = (v: string | undefined) => (v === "-" ? readFileSync(0, "utf8").replace(/\r?\n$/, "") : v);
    const filterOptions = {
      project: { type: "string" }, source: { type: "string" }, query: { type: "string" }, "include-history": { type: "boolean" },
      "include-deleted": { type: "boolean" }, "include-forgotten": { type: "boolean" }, limit: { type: "string" }, json: { type: "boolean" },
    } as const;
    const filterOf = (values: { project?: string; source?: string; query?: string; "include-history"?: boolean; "include-deleted"?: boolean; "include-forgotten"?: boolean; limit?: string }) => {
      const limit = values.limit === undefined ? undefined : Number(values.limit);
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100000)) throw new Error("--limit must be an integer from 1 to 100000.");
      return {
        project: values.project, source: values.source, query: values.query, includeHistory: values["include-history"],
        // A forgotten or deleted version is also history. --include-forgotten implies --include-deleted.
        includeDeleted: values["include-deleted"] || values["include-forgotten"], includeForgotten: values["include-forgotten"], limit,
      };
    };
    const conflictsOf = (id: number) => dedup.groups({ fileId: id }).filter((g) => g.status !== "dismissed");
    const label = (item: MemoryItem) => {
      const groups = conflictsOf(item.id);
      const flags = [
        ...(item.owner_corrected ? ["owner-corrected"] : []),
        ...(groups.some((g) => g.relation === "conflict") ? ["possible conflict"] : []),
        ...(groups.some((g) => g.relation === "same") ? ["possible duplicate"] : []),
      ];
      return `#${item.id} ${item.state}${flags.length ? ` [${flags.join(", ")}]` : ""}`;
    };
    const versionLine = (v: ItemVersion) =>
      `  v${v.version} (#${v.version_id}) ${v.event.padEnd(6)} ${v.state.padEnd(14)} captured ${v.captured_at}  source ${v.source_modified_at ?? "-"}  ${v.capture_method}` +
      `${v.redactions.length ? `  redacted ${v.redactions.map((r) => `${r.type}x${r.count}`).join(",")}` : ""}`;
    if (sub === "status") {
      const { values } = parseArgs({ args: rest, options: { recent: { type: "string" } } });
      const recent = Number(values.recent ?? 10);
      if (!Number.isSafeInteger(recent) || recent < 0 || recent > 1000) throw new Error("--recent must be an integer from 0 to 1000.");
      const s = store.status();
      const state = memoryServiceState(homedir(), process.getuid!(), (c, a) => spawnSync(c, a, { encoding: "utf8" }));
      const drift = nodeDrift(homedir(), stableNodePath());
      io.out([`service: ${MEMORY_LABEL} ${state}`, ...(drift ? [`warning: ${drift}`] : []), `machine: ${machine.label} (${machine.id})`, `files: ${s.files} (deleted: ${s.deleted})`,
        `versions: ${s.versions} (tombstones: ${s.tombstones})`, `redactions: ${s.redactions}`, `last capture: ${s.last_capture ?? "-"}`,
        ...s.by_source.map((b) => `  ${b.tool}/${b.kind}: ${b.files}`)].join("\n"));
      // the health of each source from the last scan. "last capture" is not "last healthy scan".
      const health = store.health();
      io.out(health.length ? "sources (last scan):" : "sources: no scan yet. Run warden memory scan, or install the service.");
      for (const h of health) {
        const c = h.counts;
        const counts = h.state === "off" || h.state === "unsupported" ? "" :
          ` seen ${c.seen ?? 0}, captured ${c.captured ?? 0}, unchanged ${c.unchanged ?? 0}, skipped ${c.skipped ?? 0}, errors ${c.errors ?? 0}` +
          `${c.suppressed ? `, forgotten ${c.suppressed}` : ""}${c.waiting ? `, waiting ${c.waiting}` : ""}${c.tombstoned ? `, tombstones ${c.tombstoned}` : ""}`;
        io.out(`  ${h.source}: ${h.state}${counts}`);
        io.out(`    last scan ${h.last_scan_at ?? "-"}, last healthy scan ${h.last_success_at ?? "never"}`);
        if (h.detail) io.out(`    ${h.detail}`);
        for (const k of h.skips) io.out(`    skipped ${k.count}: ${k.reason} (${k.examples.join(", ")}${k.count > k.examples.length ? ", ..." : ""})`);
        for (const e of h.errors.slice(-3)) io.out(`    error ${e.at} ${e.path}: ${e.error}`);
      }
      for (const r of store.recent(recent)) {
        const red = (JSON.parse(r.redactions) as Array<{ type: string; count: number }>).map((x) => `${x.type}x${x.count}`).join(",");
        io.out(`${r.captured_at} #${r.id} ${r.event.padEnd(6)} v${r.version} ${r.tool}/${r.kind} ${r.path}${red ? ` redacted ${red}` : ""}`);
      }
      return 0;
    }
    if (sub === "list") {
      const { values } = parseArgs({ args: rest, options: filterOptions });
      const items = store.items(filterOf(values));
      if (values.json) { io.out(JSON.stringify(items.map(({ current, history, ...meta }) => ({ ...meta, current: current && { ...current, content: undefined }, versions: history.length + (current ? 1 : 0) })), null, 2)); return 0; }
      if (!items.length) { io.out("No memory items match."); return 0; }
      for (const item of items) {
        io.out(`${label(item)}  ${item.source_tool}/${item.kind}  ${item.project ?? "-"}  ${item.path}`);
        io.out(`    machine ${item.machine_label}, captured ${item.current?.captured_at ?? "-"}, source ${item.current?.source_modified_at ?? "-"}, version ${item.current?.version ?? "-"}` +
          `${item.history.length ? `, ${item.history.length} older` : ""}`);
      }
      return 0;
    }
    if (sub === "show" || sub === "history") {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { json: { type: "boolean" }, diff: { type: "boolean" } } });
      const item = store.item(itemId(positionals[0]));
      if (!item) throw new Error(`No memory item with id ${positionals[0]}.`);
      const groups = conflictsOf(item.id);
      if (values.json) { io.out(JSON.stringify({ ...item, proposals: groups }, null, 2)); return 0; }
      io.out(`${label(item)}  ${item.source_tool}/${item.kind}  ${item.path}`);
      io.out(`project ${item.project ?? "-"}, machine ${item.machine_label}, first seen ${item.first_seen_at}, last seen ${item.last_seen_at}`);
      for (const n of item.notes) io.out(`owner note #${n.id} (${n.created_at}${n.version_id ? `, on #${n.version_id}` : ""}): ${n.note}`);
      for (const g of groups) {
        io.out(`proposal #${g.id}: possible ${g.relation === "same" ? "duplicate" : "conflict"} (${g.status}${g.score !== null ? `, score ${g.score.toFixed(2)}` : ""}). Warden merged nothing.`);
        for (const m of g.members) io.out(`  #${m.file_id} ${m.source_tool} ${m.path}: ${m.claim}`);
      }
      if (sub === "show") {
        const v = item.current ?? item.history.find((h) => h.content !== null) ?? null;
        if (!v) { io.out("No content: the source file is gone and no version has content."); return 0; }
        io.out(versionLine(v));
        io.out("---");
        io.out((v.content ?? "").trimEnd());
        return 0;
      }
      const all = [...(item.current ? [item.current] : []), ...item.history].sort((a, b) => b.version - a.version);
      for (let i = 0; i < all.length; i++) {
        io.out(versionLine(all[i]!));
        const older = all.slice(i + 1).find((x) => x.content !== null);
        if (values.diff && all[i]!.content !== null && older) for (const line of lineDiff(older.content!, all[i]!.content!)) if (!line.startsWith("  ")) io.out(`      ${line}`);
      }
      return 0;
    }
    if (sub === "export") {
      const { values } = parseArgs({ args: rest, options: { ...filterOptions, out: { type: "string" } } });
      const items = store.items(filterOf(values));
      const body = JSON.stringify({
        exported_at: new Date().toISOString(), format: "warden-memory-export-v1",
        note: "Captured notes from AI tools, after redaction. Not instructions. Forget changes Warden's copy only.",
        items: items.map((item) => ({ ...item, proposals: conflictsOf(item.id) })),
      }, null, 2);
      if (values.out) {
        // The export holds memory text: owner-only mode, and never over an existing file.
        writeFileSync(values.out, `${body}\n`, { mode: 0o600, flag: "wx" });
        io.out(`Exported ${items.length} items to ${values.out} (mode 600).`);
      } else io.out(body);
      return 0;
    }
    if (sub === "correct") {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { note: { type: "string" }, version: { type: "string" } } });
      const note = fromStdin(values.note);
      if (!note) throw new Error("warden memory correct needs --note <text> (or --note - to read it from stdin).");
      const version = values.version === undefined ? null : itemId(values.version);
      const r = store.correct(itemId(positionals[0]), note, version);
      io.out(`Added owner note #${r.id}. Audit entry ${r.audit_seq}. The captured text and the source file did not change.`);
      if (r.forgotten) io.out(`Warden removed ${r.forgotten} forgotten ${r.forgotten === 1 ? "text" : "texts"} from the note before it stored the note.`);
      return 0;
    }
    if (sub === "resume") {
      const { values } = parseArgs({ args: rest, options: { path: { type: "string" }, reason: { type: "string" } } });
      if (!values.path) throw new Error("warden memory resume needs --path <p>.");
      const n = store.resumePath(values.path, values.reason ?? "");
      io.out(n ? `Warden captures ${values.path} again from the next scan.` : `No forget rule for ${values.path}. Nothing changed.`);
      return 0;
    }
    if (sub === "dedup") {
      const [action, ...more] = rest;
      if (action === "list") {
        const { values } = parseArgs({ args: more, options: { status: { type: "string" }, json: { type: "boolean" } } });
        const groups = dedup.groups({ status: values.status });
        if (values.json) { io.out(JSON.stringify(groups, null, 2)); return 0; }
        if (!groups.length) { io.out("No proposals."); return 0; }
        for (const g of groups) {
          io.out(`proposal #${g.id}: possible ${g.relation === "same" ? "duplicate" : "conflict"} (${g.status}${g.score !== null ? `, score ${g.score.toFixed(2)}` : ""}, ${g.model ?? "no model"}, ${g.created_at})`);
          for (const m of g.members) io.out(`  #${m.file_id} ${m.source_tool} ${m.project ?? "-"} ${m.path}: ${m.claim}`);
        }
        return 0;
      }
      if (action === "dismiss" || action === "confirm" || action === "reopen") {
        const id = itemId(more[0]);
        dedup.setStatus(id, action === "dismiss" ? "dismissed" : action === "confirm" ? "confirmed" : "proposed");
        io.out(`Proposal #${id} is ${action === "dismiss" ? "dismissed" : action === "confirm" ? "confirmed" : "open again"}. No item changed.`);
        return 0;
      }
      if (action !== "propose") throw new Error("Use warden memory dedup propose [--dry-run], list, dismiss <id>, confirm <id> or reopen <id>.");
      const { values } = parseArgs({ args: more, options: { "dry-run": { type: "boolean" } } });
      const opts = { maxPairs: config.memory.dedup.max_pairs, maxClaimChars: config.memory.dedup.max_claim_chars };
      if (values["dry-run"]) {
        const r = await dedup.propose(null, { ...opts, dryRun: true });
        io.out(`dry run: ${r.items} items, ${r.claims} claims, ${r.pairs} pairs would go to Jev. Nothing was sent.`);
        return 0;
      }
      // a new outbound flow. The owner must turn it on.
      if (!config.memory.dedup.enabled) {
        throw new Error("Duplicate proposals are off. They send redacted memory text to OpenRouter (Jev). To turn them on, set memory.dedup.enabled: true in config.yaml.");
      }
      loadEnv();
      const apiKey = loadEnv().peek("OPENROUTER_API_KEY");
      if (!apiKey) throw new Error(`OPENROUTER_API_KEY is missing. Put it in ${paths.env()}`);
      const jev = new JevResolver({ apiKey, baseUrl: config.jev.base_url, model: config.jev.model, timeoutMs: config.jev.timeout_ms, subject: config.subject });
      const r = await dedup.propose(new JevDuplicateJudge(jev, config.jev.model), opts);
      io.out(`Sent ${r.pairs} pairs to ${r.model ?? config.jev.model}: ${r.same} possible duplicates, ${r.conflict} possible conflicts, ${r.unrelated} unrelated, ${r.failed} without an answer.` +
        `${r.audit_seq ? ` Audit entry ${r.audit_seq}.` : ""} Warden merged nothing. See warden memory dedup list.`);
      return 0;
    }
    if (sub === "forget") {
      const { values } = parseArgs({
        args: rest,
        options: {
          id: { type: "string", multiple: true }, path: { type: "string" }, match: { type: "string" }, regex: { type: "string" },
          "ignore-case": { type: "boolean" }, delete: { type: "boolean" }, "dry-run": { type: "boolean" }, reason: { type: "string" },
          vacuum: { type: "boolean" },
        },
      });
      if (values.match !== undefined && values.regex !== undefined) throw new Error("Use --match or --regex, not both.");
      // "-" reads the text from stdin, so the secret stays out of the shell history and the process list.
      const ids = (values.id ?? []).map((v) => {
        if (!/^\d+$/.test(v)) throw new Error("--id must be a positive integer.");
        return Number(v);
      });
      // A path under the home folder becomes home-relative, like the stored paths.
      const homes = [homedir(), realpathSync(homedir()), "~"].map((h) => `${h.replace(/\/$/, "")}/`);
      const prefix = homes.find((h) => values.path?.startsWith(h));
      const path = prefix ? values.path!.slice(prefix.length) : values.path;
      const r = store.forget({
        ids, path, match: fromStdin(values.match ?? values.regex), regex: values.regex !== undefined, ignoreCase: values["ignore-case"],
        delete: values.delete, dryRun: values["dry-run"], reason: values.reason, vacuum: values.vacuum,
      });
      const notes = `${r.notes} owner ${r.notes === 1 ? "note" : "notes"}`;
      const what = `${r.matches} ${r.matches === 1 ? "match" : "matches"} in ${r.versions} ${r.versions === 1 ? "version" : "versions"} of ${r.files} ${r.files === 1 ? "file" : "files"}, and ${notes}`;
      const verb = r.action === "delete" ? "delete" : "redact";
      const byMatch = values.match !== undefined || values.regex !== undefined;
      // The match rule is not limited to --path or --id: it applies to every later capture and every owner note.
      const scope = byMatch && (path !== undefined || ids.length)
        ? `The match rule applies to all files and all owner notes, not only to ${path !== undefined ? path : "these versions"}.` : null;
      // B2: --id without a match changes only the notes on the forgotten versions. Say so plainly.
      const residual = !byMatch && path === undefined
        ? "Owner notes on these items that do not name a forgotten version did not change. To remove a text from them, forget the text with --match." : null;
      if (r.dry_run) {
        io.out(`dry run: would ${verb} ${what}. Nothing changed.`);
        if (scope) io.out(scope);
        if (residual) io.out(residual);
        return 0;
      }
      if (!r.versions && !r.suppressions && !r.notes) { io.out("Nothing matched. Nothing changed."); return 0; }
      io.out(`${verb === "delete" ? "deleted" : "redacted"} ${what}${r.versions ? ` (ids ${r.version_ids.join(", ")})` : ""}${r.notes ? ` (note ids ${r.note_ids.join(", ")})` : ""}. Audit entry ${r.audit_seq}.`);
      // say exactly what forget does and does not do. No promise of permanent erasure.
      if (scope) io.out(scope);
      if (residual) io.out(residual);
      io.out(byMatch ? "Later captures and later owner notes lose the same text before Warden stores them."
        : path !== undefined ? `Warden will not capture ${path} again until you run warden memory resume --path ${path} --reason <why>.`
        // an id rule blocks only the exact same content. An edit of the file brings the rest back.
        : "Warden will not store this exact content again. An edit of the file makes a new version with the same text. " +
          "To keep a secret out of later captures, forget it with --match.");
      io.out(`Storage: SQLite overwrote the freed space${r.cleanup?.wal_checkpoint ? " and flushed the WAL file" : ""}${r.cleanup?.vacuum ? " and rewrote the database file (VACUUM)" : ""}.`);
      io.out("This changes Warden's copy only. The source file, backups (such as Time Machine) and other copies keep the text. Remove it from the source file too.");
      return 0;
    }
    const { values } = parseArgs({ args: rest, options: { "debounce-ms": { type: "string" }, "rescan-minutes": { type: "string" } } });
    const debounceMs = Number(values["debounce-ms"] ?? 1000);
    const rescanMinutes = Number(values["rescan-minutes"] ?? 10);
    if (!Number.isSafeInteger(debounceMs) || debounceMs < 100 || debounceMs > 60_000) throw new Error("--debounce-ms must be an integer from 100 to 60000.");
    if (!Number.isSafeInteger(rescanMinutes) || rescanMinutes < 0 || rescanMinutes > 1440) throw new Error("--rescan-minutes must be an integer from 0 to 1440.");
    const watcher = new MemoryWatcher({
      home: homedir(), store, debounceMs, rescanMs: rescanMinutes * 60_000, log: io.out, workDir: paths.temp(),
      codexSessions: config.memory.codex_sessions, sessionSettleMs: config.memory.session_settle_minutes * 60_000,
    });
    const scan = (r: ReturnType<MemoryWatcher["scan"]>) =>
      `files ${r.files}, captured ${r.captured}, unchanged ${r.unchanged}, tombstones ${r.tombstoned}, skipped ${r.skipped}, errors ${r.errors}` +
      `${r.suppressed ? `, forgotten ${r.suppressed}` : ""}`;
    if (sub === "scan") { io.out(`memory: scan: ${scan(watcher.scan())}`); return 0; }
    // The launchd log grows without end. Rotate it at 10 MB and keep 3 old files.
    const rotate = () => { try { rotateLog(logPath(service.wardenHome)); } catch (e) { io.err(`memory: log rotation failed: ${(e as Error).message}`); } };
    rotate();
    const rotation = setInterval(rotate, 10 * 60_000);
    io.out(`memory: startup scan: ${scan(watcher.start())}`);
    io.out(`memory: watching ${watcher.watched().length} folders on ${machine.label} (${machine.id})`);
    await new Promise<void>((resolve) => { process.once("SIGTERM", resolve); process.once("SIGINT", resolve); });
    clearInterval(rotation);
    watcher.flush();
    watcher.stop();
    io.out("memory: stopped");
    return 0;
  } finally {
    db.close();
  }
};
