/** warden email recent, label and unlabel: recent correspondents and sender labels. */
import { parseArgs } from "node:util";
import { loadEnv } from "../config.js";
import { checkAccount } from "../messages/email/check.js";
import { parseSelector } from "../messages/email/uri.js";
import { UNKNOWN, type Command } from "./shared.js";

export const email: Command = async (sub, rest, { io, openManaged }) => {
  if (!["label", "recent", "unlabel"].includes(sub ?? "")) return UNKNOWN;
  loadEnv();
  const { app } = openManaged();
  if (sub === "recent") {
    const { values } = parseArgs({ args: rest, options: { account: { type: "string" }, days: { type: "string" } } });
    const days = Number(values.days ?? 14);
    if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error("--days must be 1 to 365.");
    const seen = new Map<string, { name: string | null; accounts: Set<string>; count: number; last: string }>();
    let failed = false;
    for (const account of app.emailAccounts.list().filter((a) => !values.account || a.id === values.account)) {
      const r = await checkAccount({ ...app.emailCheckDependencies, account, accept: false });
      for (const line of r.lines) (r.status === "ok" ? io.out : io.err)(line);
      if (r.status !== "ok") failed = true;
    }
    if (values.account && !app.emailAccounts.get(values.account)) throw new Error("No such account.");
    for (const account of app.emailSource.accountsInScope(values.account ? [values.account] : null)) {
      const { messages } = await app.emailSource.collect(account, `in:anywhere newer_than:${days}d`, { withSpam: false });
      for (const m of messages) for (const address of app.emailSource.participants(m)) {
        const name = [m.from, ...m.to, ...m.cc].find((a) => a?.address === address)?.name ?? null;
        const row = seen.get(address) ?? { name, accounts: new Set<string>(), count: 0, last: m.at };
        row.count++; row.accounts.add(account.id); if (m.at > row.last) row.last = m.at;
        seen.set(address, row);
      }
    }
    for (const [address, r] of [...seen].sort((a, b) => b[1].count - a[1].count)) {
      io.out(`${address}\t${r.name ?? "-"}\t${[...r.accounts].join(",")}\t${r.count}\t${r.last}`);
    }
    return failed ? 1 : 0;
  }
  if ((sub === "label" || sub === "unlabel") && rest.length === 2) {
    const selector = parseSelector(rest[0]!);
    if (selector.kind === "name") throw new Error("Use an address or @domain.");
    if (sub === "label") app.labels.add(selector.uri, rest[1]!);
    else if (!app.labels.remove(selector.uri, rest[1]!)) throw new Error("That label does not hold this address or domain.");
    io.out(`${sub === "label" ? "Labeled" : "Unlabeled"} ${selector.uri} ${sub === "label" ? "with" : "from"} ${rest[1]}.`);
    return 0;
  }
  return UNKNOWN;
};
