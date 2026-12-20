import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * The same facts as fileStamp() (src/mcp/tool-set.ts), with one difference in cost: a file is read and hashed again only when its stat
 * (inode, size, modification time, change time) changed. One instance belongs to one context.
 */
export class FileStamps {
  private readonly hashes = new Map<string, { stat: string; hash: string }>();

  of(dir: string, files: string[]): string {
    return files.map((name) => {
      const path = join(dir, name);
      try {
        const stat = statSync(path);
        const key = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
        let known = this.hashes.get(path);
        if (known?.stat !== key) this.hashes.set(path, known = { stat: key, hash: createHash("sha256").update(readFileSync(path)).digest("hex") });
        return `${name}:${stat.size}:${stat.mtimeMs}:${known.hash}`;
      } catch { this.hashes.delete(path); return `${name}:-`; }
    }).join("|");
  }
}
