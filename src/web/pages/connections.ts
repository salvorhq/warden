/**
 * The Connections page at its old import path, with its old calls. The page itself is in ./connections-core.ts and
 * takes the asset URLs as an argument, so the Web Standard handler can render it with no disk. Here the asset URLs
 * default to the package files, and connectors() keeps the rendered icon in `icon`, as before.
 */
import type { AssetUrls } from "../asset-urls.js";
import { packageAssetUrls } from "../assets.js";
import type { Raw } from "../html-core.js";
import { connectionsPage as connectionsPageWith, connectors as connectorRows, icon, type ConnectionsView, type ServiceRow } from "./connections-core.js";

export * from "./connections-core.js";

/** One connector row as before: `icon` is the rendered icon. `iconFile` is its file name. */
export type Service = ServiceRow & { icon: Raw };

export function connectors(view: ConnectionsView, now: number): Service[] {
  return connectorRows(view, now).map((row) => ({ ...row, icon: icon(row.iconFile, packageAssetUrls) }));
}

export function connectionsPage(view: ConnectionsView, now: number, csrf?: string, assets: AssetUrls = packageAssetUrls, hosted = false): Raw {
  return connectionsPageWith(view, now, csrf, assets, undefined, hosted);
}
