/**
 * The overview page at its old import path. The page itself is in ./overview-page.ts and takes the asset URLs as an
 * argument, so the Web Standard handler can render it with no disk. This call keeps the package files as the default.
 */
import type { AssetUrls } from "./asset-urls.js";
import { packageAssetUrls } from "./assets.js";
import { overviewPage as overviewPageWith, type OverviewView } from "./overview-page.js";

export * from "./overview-page.js";

export function overviewPage(v: OverviewView, now: number, assets: AssetUrls = packageAssetUrls): ReturnType<typeof overviewPageWith> {
  return overviewPageWith(v, now, assets);
}
