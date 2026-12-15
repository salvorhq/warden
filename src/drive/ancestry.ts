import type { ParentInfo } from "./api.js";
import { DRIVE_ID } from "./uri.js";

/** The parent chain could not be read in full. The caller must fail closed. */
export class AncestryError extends Error {
  constructor(message: string) { super(message); this.name = "AncestryError"; }
}

export const MAX_DEPTH = 50;
export const MAX_LOOKUPS = 400;

/**
 * the folders above a file or a folder, nearest first.
 * Level 0 holds the start folders. Level 1 holds their parents, and so on.
 * A folder that Warden already saw is not read again, so a cycle ends and a folder with two paths counts once.
 * A lookup that fails, a chain deeper than MAX_DEPTH or more than MAX_LOOKUPS reads throw AncestryError or the source error.
 * A parent ID that is not a valid Drive ID throws too: a dropped parent could hide a deny rule above it.
 * The memo lives as long as this object. Make one for each call: nothing is kept between calls, so a moved file is never stale.
 */
export class Ancestry {
  private readonly memo = new Map<string, ParentInfo>();
  private lookups = 0;

  /** `parents` returns the parent IDs of one folder and whether someone else shared it, or null when Drive does not show it. */
  constructor(private readonly parents: (id: string) => Promise<ParentInfo | null>,
    private readonly limits: { maxDepth?: number; maxLookups?: number } = {}) {}

  /** Use what Warden has just read with the file itself. Invalid parent IDs throw. */
  seed(id: string, info: ParentInfo): void { this.memo.set(id, { parents: checked(info.parents), shared: info.shared }); }

  /** True when a folder that Warden read for these levels is shared with the owner by someone else. */
  sharedIn(levels: string[][]): boolean {
    return levels.some((level) => level.some((id) => this.memo.get(id)?.shared === true));
  }

  private async parentsOf(id: string): Promise<string[]> {
    const known = this.memo.get(id);
    if (known) return known.parents;
    if (++this.lookups > (this.limits.maxLookups ?? MAX_LOOKUPS)) throw new AncestryError("Too many folder lookups.");
    // A folder that Drive does not show could hide a deny rule above it. Fail closed.
    const found = await this.parents(id);
    if (found === null) throw new AncestryError("A folder in the chain is not visible.");
    const info = { parents: checked(found.parents), shared: found.shared };
    this.memo.set(id, info);
    return info.parents;
  }

  async levels(start: string[]): Promise<string[][]> {
    const seen = new Set<string>();
    const levels: string[][] = [];
    let frontier = [...new Set(checked(start))];
    while (frontier.length) {
      if (levels.length >= (this.limits.maxDepth ?? MAX_DEPTH)) throw new AncestryError("The folder chain is too deep.");
      const level = frontier.filter((id) => !seen.has(id));
      for (const id of level) seen.add(id);
      if (!level.length) break;
      levels.push(level);
      const next: string[] = [];
      for (const id of level) next.push(...await this.parentsOf(id));
      frontier = [...new Set(next)].filter((id) => !seen.has(id));
    }
    return levels;
  }
}

/** Every ID must be a valid Drive ID. One bad ID fails the whole chain closed; Warden never drops it and goes on. */
function checked(ids: string[]): string[] {
  const bad = ids.find((id) => !DRIVE_ID.test(id));
  if (bad !== undefined) throw new AncestryError("Google Drive returned a folder ID that is not valid.");
  return ids;
}
