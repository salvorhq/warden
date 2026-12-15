import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";

/**
 * The node binary to write into launchd services and the warden command. A Homebrew Cellar path names one version
 * (for example /opt/homebrew/Cellar/node/26.1.0/bin/node) and breaks after brew upgrade. Use the stable opt link
 * (/opt/homebrew/opt/node/bin/node) when it points at the same binary. Any other path stays as it is.
 */
export function stableNodePath(node: string = process.execPath): string {
  const match = /^(.+)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(node);
  if (!match) return node;
  const opt = join(match[1]!, "opt", match[2]!, "bin", "node");
  try {
    return existsSync(opt) && realpathSync(opt) === realpathSync(node) ? opt : node;
  } catch {
    return node;
  }
}

/** True when both paths name the same binary, for example a Cellar path and its opt link. */
export function sameNode(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}
