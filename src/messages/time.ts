/** WhatsApp stores times as seconds since 2001-01-01 UTC (spec §4.1). */
export const APPLE_EPOCH_OFFSET = 978_307_200;
export const MAX_WINDOW_MS = 7 * 24 * 3_600_000;

const DURATION = /^([1-9][0-9]{0,4})([mhd])$/;
const ISO = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;
const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

export function isoSeconds(date: Date): string {
  return date.toISOString().replace(/\.000Z$/, "Z");
}

export function fromAppleTime(seconds: number): string {
  return isoSeconds(new Date(Math.round((seconds + APPLE_EPOCH_OFFSET) * 1000)));
}

export function toAppleTime(iso: string): number {
  return Date.parse(iso) / 1000 - APPLE_EPOCH_OFFSET;
}

/** A duration ("24h", "7d", "90m") counts back from now. An ISO time needs a time zone when it has a time. */
export function parseTimeArg(value: string, now: Date): Date | null {
  const text = value.trim();
  if (text !== value) return null;
  const duration = DURATION.exec(text);
  if (duration) return new Date(now.getTime() - Number(duration[1]) * UNIT_MS[duration[2] as keyof typeof UNIT_MS]);
  if (!ISO.test(text)) return null;
  const [year, month, day] = text.slice(0, 10).split("-").map(Number) as [number, number, number];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1]!) return null;
  if (text.length > 10) {
    const hour = Number(text.slice(11, 13));
    const minute = Number(text.slice(14, 16));
    const second = text[16] === ":" ? Number(text.slice(17, 19)) : 0;
    if (hour > 23 || minute > 59 || second > 59) return null;
  }
  const ms = Date.parse(text.length === 10 ? `${text}T00:00:00Z` : text);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

/** Sorts ISO times by their value, the newest first and null last. The text does not sort: "10:00:00Z" comes after "10:00:00.900Z". */
export function newestFirst(a: string | null, b: string | null): number {
  const [x, y] = [a, b].map((value) => value === null ? -Infinity : Date.parse(value)) as [number, number];
  return x === y ? 0 : y - x;
}

/** The window ends now. Its start is not in the future and not more than 7 days ago (spec §5.3). */
export function parseWindow(value: string, now: Date): Date | null {
  const start = parseTimeArg(value, now);
  if (!start || start.getTime() > now.getTime() || now.getTime() - start.getTime() > MAX_WINDOW_MS) return null;
  return start;
}
