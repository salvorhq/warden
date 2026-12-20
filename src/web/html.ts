/**
 * The HTML helpers at their old import path. layout(page) keeps its old call: the asset URLs default to the package
 * files. The Web Standard handler imports ./html-core.ts, which never reads the disk, and passes its own AssetManifest.
 */
import type { AssetUrls } from "./asset-urls.js";
import { packageAssetUrls } from "./assets.js";
import { layout as layoutWith, type Page } from "./html-core.js";

export * from "./html-core.js";

export function layout(page: Page, assets: AssetUrls = packageAssetUrls): string {
  return layoutWith(page, assets);
}
