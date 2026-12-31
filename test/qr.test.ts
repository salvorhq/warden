import { describe, expect, it } from "vitest";
import { qrMatrix, qrSvg } from "../src/web/qr.js";

/** A small reader for codes with no damage. It shares no code and no table lookup with the encoder, except the block layout of level M. */
const LAYOUT: Record<number, [ecc: number, blocks: number, raw: number]> = { 1: [10, 1, 26], 2: [16, 1, 44], 7: [18, 4, 196], 10: [26, 5, 346], 11: [30, 5, 404], 12: [22, 8, 466], 13: [22, 9, 532], 14: [24, 9, 581] };
const ALIGN: Record<number, number[]> = { 1: [], 2: [6, 18], 7: [6, 22, 38], 10: [6, 28, 50], 11: [6, 30, 54], 12: [6, 32, 58], 13: [6, 34, 62], 14: [6, 26, 46, 66] };
const EXP: number[] = [];
for (let i = 0, x = 1; i < 255; i++) { EXP.push(x); x <<= 1; if (x > 255) x ^= 0x11d; }
const times = (a: number, b: number) => (a && b ? EXP[(EXP.indexOf(a) + EXP.indexOf(b)) % 255]! : 0);

function read(grid: boolean[][]): { text: string; version: number } {
  const size = grid.length;
  const version = (size - 17) / 4;
  const bit = (x: number, y: number) => Number(grid[y]![x]);
  let format = 0;
  for (const [x, y] of [[0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8], [7, 8], [8, 8], [8, 7], [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0]] as const) format = format * 2 + bit(x, y);
  format ^= 0x5412;
  expect(format >> 13).toBe(0); // level M
  const mask = (format >> 10) & 7;
  const align = ALIGN[version]!;
  const last = size - 7;
  const reserved = (x: number, y: number) => x === 6 || y === 6 || (x < 9 && y < 9) || (x >= size - 8 && y < 9) || (x < 9 && y >= size - 8)
    || (version >= 7 && ((x >= size - 11 && y < 6) || (y >= size - 11 && x < 6)))
    || align.some((cx) => align.some((cy) => !((cx === 6 && cy === 6) || (cx === 6 && cy === last) || (cx === last && cy === 6)) && Math.abs(x - cx) <= 2 && Math.abs(y - cy) <= 2));
  const masked = (x: number, y: number) => [(x + y) % 2, y % 2, x % 3, (x + y) % 3, ((x / 3 | 0) + (y / 2 | 0)) % 2, x * y % 2 + x * y % 3, (x * y % 2 + x * y % 3) % 2, ((x + y) % 2 + x * y % 3) % 2][mask] === 0;
  const bits: number[] = [];
  let up = true;
  for (let right = size - 1; right > 0; right -= 2, up = !up) {
    if (right === 6) right--;
    for (let i = 0; i < size; i++) for (const x of [right, right - 1]) {
      const y = up ? size - 1 - i : i;
      if (!reserved(x, y)) bits.push(bit(x, y) ^ Number(masked(x, y)));
    }
  }
  const [ecc, count, raw] = LAYOUT[version]!;
  const words = Array.from({ length: raw }, (_, i) => parseInt(bits.slice(i * 8, i * 8 + 8).join(""), 2));
  const short = Math.floor(raw / count) - ecc;
  const long = raw % count;
  const blocks = Array.from({ length: count }, (): number[] => []);
  let at = 0;
  for (let i = 0; i <= short; i++) blocks.forEach((block, b) => { if (i < short || b >= count - long) block.push(words[at++]!); });
  const data = blocks.flatMap((block) => [...block]);
  for (let i = 0; i < ecc; i++) for (const block of blocks) block.push(words[at++]!);
  // Every block is a correct Reed-Solomon codeword: each syndrome is 0.
  for (const block of blocks) for (let i = 0; i < ecc; i++) expect(block.reduce((sum, word) => times(sum, EXP[i]!) ^ word, 0)).toBe(0);
  const stream = data.map((word) => word.toString(2).padStart(8, "0")).join("");
  expect(stream.slice(0, 4)).toBe("0100");
  const head = version < 10 ? 12 : 20;
  const length = parseInt(stream.slice(4, head), 2);
  const bytes = Array.from({ length }, (_, i) => parseInt(stream.slice(head + i * 8, head + i * 8 + 8), 2));
  return { text: new TextDecoder().decode(new Uint8Array(bytes)), version };
}

describe("the QR encoder", () => {
  it.each([[5, 1], [26, 2], [120, 7], [200, 10], [240, 11], [287, 12], [330, 13], [360, 14]])("a reader gets the text of %i bytes back from version %i", (length, version) => {
    const text = Array.from({ length }, (_, i) => String.fromCharCode(33 + (i * 37) % 90)).join("");
    expect(read(qrMatrix(text))).toEqual({ text, version });
  });

  it("the SVG has the modules and the quiet zone, and nothing from outside", () => {
    const grid = qrMatrix("warden");
    const svg = qrSvg("warden", "Pairing QR code");
    expect(svg).toContain(`viewBox="0 0 ${grid.length + 8} ${grid.length + 8}"`);
    expect(svg.match(/h1v1h-1z/g)).toHaveLength(grid.flat().filter(Boolean).length);
    expect(svg).not.toMatch(/href|url\(|style=|<script/);
    expect(() => qrMatrix("x".repeat(2332))).toThrow(/too long/);
  });
});
