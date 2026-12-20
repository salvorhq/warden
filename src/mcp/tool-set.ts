import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// The local tool-set module. The portable ToolSet lives in src/mcp/tool-set-core.ts, which the hosted import graph
// reaches. This module keeps the old import path for local callers: the ToolSet exports, fileStamp and FileStamps.
export { ToolSet, type ToolSetOptions, type ToolSnapshot, type ToolSource } from "./tool-set-core.js";

/** Size, mtime and a content hash of each file. A missing file has its own mark. */
export function fileStamp(dir: string, files: string[]): string {
  return files.map((name) => {
    const path = join(dir, name);
    try {
      const stat = statSync(path);
      return `${name}:${stat.size}:${stat.mtimeMs}:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
    } catch { return `${name}:-`; }
  }).join("|");
}

// FileStamps moved to src/runtime/file-stamps.ts, so the Google token store does not depend on the MCP layer.
// The re-export keeps the old import path working.
export { FileStamps } from "../runtime/file-stamps.js";
