/**
 * A QR code encoder for the pairing link: byte mode, error correction level M, versions 1 to 40 (ISO/IEC 18004).
 * It has no dependency and makes no request, so the pairing code never leaves this process.
 */

/** Level M, by version: the error correction codewords of one block, and the number of blocks. */
const ECC = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28] as const;
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49] as const;

/** The modules that hold data and error correction bits. */
function rawModules(version: number): number {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2;
    result -= (25 * align - 10) * align - 55;
    if (version >= 7) result -= 36;
  }
  return result;
}
const dataCodewords = (version: number) => Math.floor(rawModules(version) / 8) - ECC[version]! * BLOCKS[version]!;

/** Multiplication in GF(2^8) with the polynomial 0x11d. */
function multiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}
function divisor(degree: number): number[] {
  const result: number[] = Array.from({ length: degree }, (_, i) => (i === degree - 1 ? 1 : 0));
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) result[j] = multiply(result[j]!, root) ^ (result[j + 1] ?? 0);
    root = multiply(root, 2);
  }
  return result;
}
function remainder(data: readonly number[], by: readonly number[]): number[] {
  const result = by.map(() => 0);
  for (const byte of data) {
    const factor = byte ^ result.shift()!;
    result.push(0);
    by.forEach((value, i) => { result[i] = result[i]! ^ multiply(value, factor); });
  }
  return result;
}

/** The data with its error correction, in the order of the symbol. */
function codewords(bytes: Uint8Array, version: number): number[] {
  const capacity = dataCodewords(version);
  const bits: number[] = [];
  const put = (value: number, length: number) => { for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
  put(4, 4);
  put(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) put(byte, 8);
  put(0, Math.min(4, capacity * 8 - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((sum, bit) => sum * 2 + bit, 0));
  for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) data.push(pad);

  const count = BLOCKS[version]!;
  const length = ECC[version]!;
  const raw = Math.floor(rawModules(version) / 8);
  const short = count - (raw % count);
  const shortData = Math.floor(raw / count) - length;
  const by = divisor(length);
  const blocks: number[][] = [];
  for (let i = 0, at = 0; i < count; i++) {
    const size = shortData + (i < short ? 0 : 1);
    blocks.push(data.slice(at, at + size));
    at += size;
  }
  const checks = blocks.map((block) => remainder(block, by));
  const out: number[] = [];
  for (let i = 0; i <= shortData; i++) for (const block of blocks) if (i < block.length) out.push(block[i]!);
  for (let i = 0; i < length; i++) for (const check of checks) out.push(check[i]!);
  return out;
}

const MASKS: ReadonlyArray<(x: number, y: number) => boolean> = Object.freeze([
  (x, y) => (x + y) % 2 === 0, (_x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
]);

/** The penalty of the standard. The mask with the lowest one is the easiest to scan. */
function penalty(grid: readonly boolean[][]): number {
  const size = grid.length;
  let total = 0;
  let dark = 0;
  for (const turned of [false, true]) {
    for (let a = 0; a < size; a++) {
      const line = Array.from({ length: size }, (_, b) => (turned ? grid[b]![a]! : grid[a]![b]!));
      let run = 0;
      line.forEach((cell, b) => {
        run = b > 0 && cell === line[b - 1] ? run + 1 : 1;
        if (run === 5) total += 3; else if (run > 5) total++;
        if (!turned && cell) dark++;
      });
      const text = line.map(Number).join("");
      for (let b = 0; b + 11 <= size; b++) if (["10111010000", "00001011101"].includes(text.slice(b, b + 11))) total += 40;
    }
  }
  for (let y = 1; y < size; y++) for (let x = 1; x < size; x++) {
    const cell = grid[y]![x];
    if (cell === grid[y]![x - 1] && cell === grid[y - 1]![x] && cell === grid[y - 1]![x - 1]) total += 3;
  }
  return total + Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5) * 10;
}

/** The modules of the code, row by row. true is dark. The quiet zone is not in it. */
export function qrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  let version = 1;
  while (version <= 40 && 4 + (version < 10 ? 8 : 16) + bytes.length * 8 > dataCodewords(version) * 8) version++;
  if (version > 40) throw new Error("The text is too long for a QR code.");
  const size = version * 4 + 17;
  const grid = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const fixed = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const set = (x: number, y: number, dark: boolean) => { grid[y]![x] = dark; fixed[y]![x] = true; };

  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]] as const) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx, y = cy + dy, ring = Math.max(Math.abs(dx), Math.abs(dy));
      if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, ring !== 2 && ring !== 4);
    }
  }
  if (version >= 2) {
    const count = Math.floor(version / 7) + 2;
    const step = Math.floor((version * 8 + count * 3 + 5) / (count * 4 - 4)) * 2;
    const at = [6, ...Array.from({ length: count - 1 }, (_, i) => size - 7 - (count - 2 - i) * step)];
    at.forEach((cy, i) => at.forEach((cx, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === count - 1) || (i === count - 1 && j === 0)) return;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }));
  }
  if (version >= 7) {
    let rest = version;
    for (let i = 0; i < 12; i++) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25);
    const bits = (version << 12) | rest;
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1, a = size - 11 + (i % 3), b = Math.floor(i / 3);
      set(a, b, dark);
      set(b, a, dark);
    }
  }
  const format = (mask: number) => {
    // Level M has the format bits 00.
    let rest = mask;
    for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >>> 9) * 0x537);
    const bits = ((mask << 10) | rest) ^ 0x5412;
    const dark = (i: number) => ((bits >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) set(8, i, dark(i));
    set(8, 7, dark(6)); set(8, 8, dark(7)); set(7, 8, dark(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, dark(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, dark(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, dark(i));
    set(8, size - 8, true);
  };
  format(0);

  const data = codewords(bytes, version);
  let index = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let row = 0; row < size; row++) for (let j = 0; j < 2; j++) {
      const x = right - j, y = ((right + 1) & 2) === 0 ? size - 1 - row : row;
      if (fixed[y]![x] || index >= data.length * 8) continue;
      grid[y]![x] = ((data[index >>> 3]! >>> (7 - (index & 7))) & 1) === 1;
      index++;
    }
  }
  const flip = (mask: number) => {
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fixed[y]![x] && MASKS[mask]!(x, y)) grid[y]![x] = !grid[y]![x];
  };
  let best = 0, lowest = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    flip(mask); format(mask);
    const found = penalty(grid);
    if (found < lowest) { lowest = found; best = mask; }
    flip(mask);
  }
  flip(best); format(best);
  return grid;
}

/** An inline SVG with the quiet zone of 4 modules. The caller gives a fixed label, never text of a user. */
export function qrSvg(text: string, label: string): string {
  const grid = qrMatrix(text);
  const size = grid.length + 8;
  const path = grid.flatMap((row, y) => row.flatMap((dark, x) => (dark ? [`M${x + 4} ${y + 4}h1v1h-1z`] : []))).join("");
  return `<svg class="qr" role="img" aria-label="${label}" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${size}v${size}H0z"/><path fill="#000" d="${path}"/></svg>`;
}
