/**
 * The self-hosted connector credentials (review B-MAJ-2): the encrypted file vaults of Granola and Notion
 * (<home>/granola and <home>/notion) and their file stamps. src/app.ts makes them. The hosted entry does not import
 * this file, so the hosted import graph reaches no file vault (npm run check:hosted-imports).
 */
import { GranolaVault } from "../granola/credentials.js";
import { NotionVault } from "../notion/credentials.js";
import type { ConnectorCredentialSource, ConnectorCredentials } from "../ports/connector-credentials.js";
import type { Logger } from "../ports/logger.js";
import type { UpstreamCredentials, UpstreamVault } from "../upstream/vault.js";
import { FileStamps } from "./file-stamps.js";

export interface LocalConnectorFiles {
  /** The ports of the context. */
  credentials: ConnectorCredentials;
  /** The file vaults themselves, for the local credential store. */
  vaults: { granola: GranolaVault; notion: NotionVault };
}

export function localConnectorFiles(o: {
  granolaDir: string; notionDir: string; now: () => number; logger: Logger;
  granolaFetch?: typeof fetch; notionFetch?: typeof fetch;
}): LocalConnectorFiles {
  const granola = new GranolaVault(o.granolaDir, o.now, o.granolaFetch).useLogger(o.logger);
  const notion = new NotionVault(o.notionDir, o.now, o.notionFetch).useLogger(o.logger);
  // A file is read and hashed again only when its stat changed. One instance serves both folders of this context.
  const stamps = new FileStamps();
  const port = <C extends UpstreamCredentials>(vault: UpstreamVault<C>): ConnectorCredentialSource<C> => ({
    dir: vault.folder,
    load: () => vault.load(),
    fresh: () => vault.fresh(),
    invalidate: () => vault.invalidate(),
    update: (fields) => vault.update(fields),
    stamp: () => stamps.of(vault.folder, ["credentials.enc", "key"]),
  });
  return { credentials: { granola: port(granola), notion: port(notion) }, vaults: { granola, notion } };
}
