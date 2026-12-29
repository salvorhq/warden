/** The names of Beeper accounts for the owner. The pages import this file, so it imports only the text helper. */
import { oneLine } from "../text.js";

/** `named`: false when `user` is only an ID. */
export interface NamedAccount { id: string; network: string; user: string | null; named?: boolean }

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

/** The web pages show this for a person when Beeper gives only an ID. */
export const UNKNOWN_PERSON = "Unknown person";
export const withoutUserId = <A extends NamedAccount>(account: A): A => account.user !== null && account.named === false ? { ...account, user: UNKNOWN_PERSON } : account;

/** The same for the approval and the rules, without an account ID. `handles`: the user name, phone number and email address of an account, when Beeper gave them now. */
export function readableAccountNames(chosen: readonly NamedAccount[], handles: ReadonlyMap<string, readonly string[]> = new Map()): Map<string, string> {
  const accounts = chosen.map(withoutUserId);
  const nameOf = ({ network, user }: NamedAccount, more: readonly string[] = []) => {
    const who = [user, ...more].filter(Boolean).join(", ");
    return oneLine(who ? `${network} (${who})` : network, 600);
  };
  const alike = (name: string, more: (a: NamedAccount) => readonly string[] | undefined) => accounts.filter((a) => nameOf(a, more(a)) === name).length;
  return new Map(accounts.map((a) => {
    const plain = nameOf(a);
    const count = alike(plain, () => []);
    if (count === 1) return [a.id, plain];
    const full = nameOf(a, handles.get(a.id));
    return [a.id, alike(full, (b) => handles.get(b.id)) === 1 ? full : nameOf(a, [`one of ${count} accounts with this name`])];
  }));
}
