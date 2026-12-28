/** The names of Beeper accounts for the owner. The pages import this file, so it imports only the text helper. */
import { oneLine } from "../text.js";

export interface NamedAccount { id: string; network: string; user: string | null }

/** The name in parts. Two accounts can have the same network and user name. Then the account ID comes with the user name. */
export function accountParts<A extends NamedAccount>(accounts: readonly A[]): Array<{ account: A; network: string; user: string | null }> {
  const key = (a: NamedAccount) => JSON.stringify([oneLine(a.network, 120), a.user === null ? null : oneLine(a.user, 120)]);
  const seen = new Map<string, number>();
  for (const a of accounts) seen.set(key(a), (seen.get(key(a)) ?? 0) + 1);
  return accounts.map((account) => ({ account, network: account.network,
    user: seen.get(key(account))! > 1 ? [account.user, account.id].filter(Boolean).join(", ") : account.user }));
}

/** The name of each account on one line, by its ID. */
export const accountNames = (accounts: readonly NamedAccount[]): Map<string, string> =>
  new Map(accountParts(accounts).map(({ account, network, user }) => [account.id, oneLine(user ? `${network} (${user})` : network, 600)]));
