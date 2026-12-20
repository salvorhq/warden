/**
 * The AssetManifest port (hosted plan v3, section 4.3, item S6): the static files of the web app under /static/.
 * Self-hosted Warden reads and hashes web/assets/ from the package folder at first use (DiskAssetManifest in
 * src/web/assets.ts). A hosted build can pass a manifest that a build step made, with the same names, types and
 * content hashes. An implementation keeps its state on the instance, never in a module variable.
 */
export interface StaticAsset {
  /** The Content-Type header value. */
  readonly type: string;
  /** A content hash. A URL with ?v=<version> names exactly these bytes, so the browser may cache it. */
  readonly version: string;
  /** The bytes of the file. Each call returns a new copy, so a caller cannot change the bytes that others get. */
  bytes(): Uint8Array;
}

export interface AssetManifest {
  /** The URL of a file with its content hash, such as /static/app.css?v=<hash>. It throws for an unknown name. */
  url(name: string): string;
  /** The file for /static/<name>, or undefined for a name outside the manifest. No other path reaches storage. */
  get(name: string): StaticAsset | undefined;
  /** Every name in the manifest. */
  names(): string[];
}
