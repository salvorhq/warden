/**
 * a generic list of rule targets for one source. Google Drive folders use it (the Calendar branch adds calendars).
 * A later "always allowed" picker for Drive folders or Notion pages reuses the lister, the cache, the name lookup
 * and the same allow, ask and deny rule rows. See §8 of the Drive spec.
 */
export interface TargetOption {
  /** The rule resource, in the shape <source>:<kind>:<id>. */
  resource: string;
  /** The owner's name for it. Shown instead of the ID. */
  name: string;
  /** A short second line, such as the account. */
  detail: string | null;
  /** the primary calendar of a Google account. Only the calendar lister sets it. */
  primary?: boolean;
}
export type TargetLister = () => Promise<TargetOption[]>;

/** The page waits at most this long. After that it shows IDs. */
export const TARGET_WAIT_MS = 2_000;
export const TARGET_TTL_MS = 60_000;

/** Any failure or a slow source gives an empty list. */
export async function listWithin(list: TargetLister, waitMs = TARGET_WAIT_MS): Promise<TargetOption[]> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const found = await Promise.race([list(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), waitMs); })]);
    return Array.isArray(found) ? found : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/** One answer serves every page for TARGET_TTL_MS. Pages that load at the same time share one lookup. */
export function targetCache(list: TargetLister, now: () => number = Date.now, waitMs = TARGET_WAIT_MS): () => Promise<TargetOption[]> {
  let cached: { at: number; options: Promise<TargetOption[]> } | undefined;
  return () => {
    if (!cached || now() - cached.at >= TARGET_TTL_MS) {
      const entry = { at: now(), options: listWithin(list, waitMs) };
      cached = entry;
      // an empty answer (a time-out or a failure) is not kept, so the next page asks again.
      void entry.options.then((found) => { if (!found.length && cached === entry) cached = undefined; });
    }
    return cached.options;
  };
}
