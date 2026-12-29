/**
 * The self-hosted connector credentials (review B-MAJ-2, R-MAJ-3): the encrypted file vaults of Granola, Notion and
 * Superlist (<home>/granola, <home>/notion and <home>/superlist) and their file stamps. src/app.ts makes them. The hosted entry does not import
 * this file, so the hosted import graph reaches no file vault (npm run check:hosted-imports).
 *
 * The vaults keep the full credentials (tokens, client, authorization server). The ports give the context only the
 * read-only view, the access token and the tool acceptance (src/ports/connector-credentials.ts).
 */
import { createHash } from "node:crypto";
import { GranolaVault } from "../granola/credentials.js";
import { NotionVault, type NotionCredentials } from "../notion/credentials.js";
import { boundTo, SuperlistVault } from "../superlist/credentials.js";
import type { ConnectorCredentials, GranolaCredentialSource, NotionConnectorView, NotionCredentialSource, SuperlistCredentialSource } from "../ports/connector-credentials.js";
import type { Logger } from "../ports/logger.js";
import { FileStamps } from "./file-stamps.js";

export interface LocalConnectorFiles {
  /** The ports of the context. */
  credentials: ConnectorCredentials;
  /** The file vaults themselves, for the local credential store and the self-hosted App (src/app.ts). */
  vaults: { granola: GranolaVault; notion: NotionVault; superlist: SuperlistVault };
}

/**
 * The connector credentials of a self-hosted context. A direct caller of createTenantContext with the self-hosted
 * profile passes `credentials` as ports.connectors.
 */
export function localConnectorFiles(o: {
  granolaDir: string; notionDir: string; superlistDir: string; now: () => number; logger: Logger;
  granolaFetch?: typeof fetch; notionFetch?: typeof fetch; superlistFetch?: typeof fetch;
}): LocalConnectorFiles {
  const granola = new GranolaVault(o.granolaDir, o.now, o.granolaFetch).useLogger(o.logger);
  const notion = new NotionVault(o.notionDir, o.now, o.notionFetch).useLogger(o.logger);
  const superlist = new SuperlistVault(o.superlistDir, o.now, o.superlistFetch).useLogger(o.logger);
  // A file is read and hashed again only when its stat changed. One instance serves all folders of this context.
  const stamps = new FileStamps();
  const stamp = (dir: string) => () => stamps.of(dir, ["credentials.enc", "key"]);
  // The view copies only the fields of the port, so no token or client secret leaves the vault through load().
  const granolaPort: GranolaCredentialSource = {
    dir: granola.folder,
    load: () => { const c = granola.load(); return c && { resource: c.resource, fingerprint: c.fingerprint }; },
    fresh: () => granola.fresh(),
    invalidate: () => granola.invalidate(),
    acceptTools: ({ fingerprint }) => granola.acceptTools({ fingerprint }),
    stamp: stamp(granola.folder),
  };
  const notionView = (c: NotionCredentials): NotionConnectorView => ({ resource: c.resource, fingerprint: c.fingerprint, workspace: c.workspace ?? null, review: c.review ?? null,
    // A file from before connection_id: each sign-in registers its own client, so the client names the sign-in. Its hash is enough.
    connection: c.connection_id ?? createHash("sha256").update(c.client.client_id).digest("hex") });
  const notionPort: NotionCredentialSource = {
    dir: notion.folder,
    load: () => { const c = notion.load(); return c && notionView(c); },
    authorization: async () => {
      // A refresh or a sign-in can replace the file after fresh() read it. The token and the view must come from one file.
      for (let attempt = 0; attempt < 3; attempt++) {
        const token = await notion.fresh();
        const c = notion.load();
        if (c?.tokens.access_token === token) return { token, view: notionView(c) };
      }
      throw new Error("The Notion credentials changed during the request.");
    },
    fresh: () => notion.fresh(),
    invalidate: () => notion.invalidate(),
    acceptTools: ({ fingerprint, review }) => notion.acceptTools({ fingerprint, review }),
    stamp: stamp(notion.folder),
  };
  const superlistPort: SuperlistCredentialSource = {
    dir: superlist.folder,
    load: () => { const c = superlist.load(); return c && { resource: c.resource, fingerprint: c.fingerprint, connection: c.connection }; },
    fresh: (expected) => superlist.fresh(boundTo(expected?.connection)),
    invalidate: (expected) => superlist.invalidate(boundTo(expected?.connection)),
    acceptTools: ({ fingerprint }, expected) => superlist.update({ fingerprint }, boundTo(expected?.connection)),
    stamp: stamp(superlist.folder),
  };
  return { credentials: { granola: granolaPort, notion: notionPort, superlist: superlistPort }, vaults: { granola, notion, superlist } };
}
