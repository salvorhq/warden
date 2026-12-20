import type { AssetManifest } from "../ports/assets.js";

/**
 * What a page needs from the AssetManifest port: the URL of a static file with its content hash. The pages take it
 * as an argument, so they never read the disk. The Node web app passes the package files, a hosted root its manifest.
 */
export type AssetUrls = Pick<AssetManifest, "url">;
