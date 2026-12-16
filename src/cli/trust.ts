/** warden trust show, log, set and revoke: how each upstream handles a changed tool. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { loadConfig, parseConfig, type Config } from "../config.js";
import { privateWrite } from "../token-files.js";
import { isToolChangeMode, isToolChangeTarget, recentAutoAccepts, setToolChangeMode, TRUST_KEYS, TRUSTED_UPSTREAMS, trustOf, type TrustedUpstream } from "../upstream/trust.js";
import { UNKNOWN, writeConfigValue, type Command } from "./shared.js";
import { paths } from "../setup/paths.js";

/** The CLI calls the Google connector "google". config.yaml and the audit log keep the key "gmail". */
const upstreamOf = (word: string | undefined): string | undefined => word === "google" ? "gmail" : word === "gmail" ? undefined : word;
const shownName = (upstream: TrustedUpstream): string => upstream === "gmail" ? "google" : upstream;

/** one line for each upstream with a tool pin. */
export function trustLines(config: Config): string[] {
  const line = (name: string, trusted: boolean, check: string) => trusted
    ? `${name}: trusted: changes auto-accepted (a missing tool still blocks)`
    : `${name}: strict pinning: a changed tool blocks until ${check} --accept`;
  const t = trustOf(config);
  return [
    line("granola", t.granola, "warden granola check"),
    line("notion", t.notion, "warden notion check"),
    line("google (Gmail MCP path)", t.gmail, "warden google check"),
  ];
}

export const trust: Command = async (sub, rest, { io, openManaged }) => {
  // the owner sets trust in config.yaml, the web app or warden trust set. Strict by default. A revoke works at once; auto-accept needs a restart.
  if (sub === "show") {
    if (rest.length) return UNKNOWN;
    const config = loadConfig();
    for (const line of trustLines(config)) io.out(line);
    io.out("Tool changes are strict by default: a changed tool blocks until check --accept. Use warden trust set <granola|notion|google|all> <auto|strict|default>, the Connections page of the web app, or tool_changes.auto_accept and <connector>.trusted in config.yaml. Strict works at once. Auto-accept works after warden service restart.");
    return 0;
  }
  if (sub === "log") {
    const count = Number(rest[0] ?? 20);
    if (rest.length > 1 || !Number.isSafeInteger(count) || count < 1 || count > 1000) throw new Error("The count must be an integer from 1 to 1000.");
    const { app } = openManaged();
    const accepted = recentAutoAccepts(app.audit, count);
    if (!accepted.length) { io.out("Warden has not accepted a tool change automatically."); return 0; }
    // Tool names come from the upstream. Never print a control character to the terminal.
    const plain = (text: string) => text.replace(/[^\x20-\x7e]/g, "?");
    for (const { seq, ts, change } of accepted) {
      const where = plain(change.account ? `${change.upstream}:${change.account}` : change.upstream);
      const hidden = change.hidden_new.length ? `\thidden new: ${plain(change.hidden_new.join(", "))}` : "";
      io.out(`${plain(ts)}\t#${seq}\t${where}\tchanged: ${plain(change.changed.join(", "))}${hidden}`);
    }
    return 0;
  }
  if (sub === "set") {
    const [word, mode] = rest;
    const target = upstreamOf(word);
    if (rest.length !== 2 || !target || !mode || !isToolChangeTarget(target) || !isToolChangeMode(mode)) {
      throw new Error("Usage: warden trust set <granola|notion|google|all> <auto|strict|default>");
    }
    const { app } = openManaged();
    app.trust.state();
    const file = paths.config();
    const next = setToolChangeMode(parseDocument(readFileSync(file, "utf8")), target, mode);
    parseConfig(next);
    privateWrite(file, next);
    app.trust.state("cli");
    for (const line of trustLines(loadConfig())) io.out(line);
    io.out("Strict works at once. Auto-accept works after warden service restart.");
    return 0;
  }
  if (sub === "revoke") {
    // revoke only. A grant stays a deliberate edit of config.yaml.
    const upstream = upstreamOf(rest[0]) as TrustedUpstream | undefined;
    if (rest.length !== 1 || !upstream || !TRUSTED_UPSTREAMS.includes(upstream)) throw new Error("Usage: warden trust revoke <granola|notion|google>");
    const { app } = openManaged();
    // Audit the current state first, so the log shows the grant that this revoke ends.
    app.trust.state();
    writeConfigValue(TRUST_KEYS[upstream], false);
    if (app.trust.state("cli")[upstream]) throw new Error(`${shownName(upstream)} is still trusted. Check config.yaml.`);
    io.out(`${shownName(upstream)}: trust revoked. A changed tool now blocks until warden ${shownName(upstream)} check --accept. The running Warden reads this at its next check.`);
    return 0;
  }
  return UNKNOWN;
};
