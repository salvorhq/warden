/** A problem of the Beeper setup that the owner can read. It never holds the token. The pages import this file, so it imports nothing. */
export class BeeperSetupError extends Error {}

/**
 * Warden cannot tell what the stored connection is, or it belongs to another database. This is never a reason to end or replace the
 * connection. `detail` and `fix` are the texts for doctor and the owner pages.
 */
export class BeeperStateError extends BeeperSetupError {
  constructor(readonly detail: string, readonly fix: string) { super(`${detail}. The connection did not change. ${fix}`); }
}
