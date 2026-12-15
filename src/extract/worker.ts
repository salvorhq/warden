/**
 * the text extractor. It runs in its own Node process, started by run.ts.
 * Input: argv[2] = kind, argv[3] = the most characters to return; stdin = the file bytes.
 * Output: one JSON line on stdout: { ok: true, text, truncated } or { ok: false, error }.
 * It opens no network connection and reads no file except its own modules.
 *
 * Keep this file self-contained (npm packages and node: modules only, no relative imports, no enums):
 * tests run it from source with Node's type stripping, and the build runs dist/extract/worker.js.
 */
import { Inflate } from "fflate";

/** Zip bomb guards. */
const MAX_ZIP_ENTRIES = 10_000;
const MAX_UNZIPPED_BYTES = 50 * 1024 * 1024;
const INFLATE_SLICE = 4096;
/** PDF guard: read at most this many pages. More pages give truncated: true. */
const MAX_PDF_PAGES = 2000;

type Kind = "pdf" | "docx" | "xlsx" | "pptx" | "odt" | "txt" | "csv";
const KINDS = new Set<string>(["pdf", "docx", "xlsx", "pptx", "odt", "txt", "csv"]);

class ExtractError extends Error {}

// Libraries may log. Only the result may reach stdout.
const toStderr = (...args: unknown[]): void => { process.stderr.write(`${args.map(String).join(" ")}\n`); };
console.log = toStderr; console.info = toStderr; console.warn = toStderr; console.debug = toStderr;

// --- zip ---------------------------------------------------------------------

interface ZipEntry { name: string; method: number; compressedSize: number; dataStart: number }

/** Reads the central directory. Refuses zip64, encryption and too many entries. */
function zipEntries(data: Uint8Array): Map<string, ZipEntry> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let eocd = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 65_535); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new ExtractError("not a zip file");
  const count = view.getUint16(eocd + 10, true);
  const dirOffset = view.getUint32(eocd + 16, true);
  if (count === 0xffff || dirOffset === 0xffffffff) throw new ExtractError("zip64 is not supported");
  if (count > MAX_ZIP_ENTRIES) throw new ExtractError("too many zip entries");
  const entries = new Map<string, ZipEntry>();
  let p = dirOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > data.length || view.getUint32(p, true) !== 0x02014b50) throw new ExtractError("bad central directory");
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const compressedSize = view.getUint32(p + 20, true);
    const nameLength = view.getUint16(p + 28, true);
    const extraLength = view.getUint16(p + 30, true);
    const commentLength = view.getUint16(p + 32, true);
    const local = view.getUint32(p + 42, true);
    const name = new TextDecoder().decode(data.subarray(p + 46, p + 46 + nameLength));
    p += 46 + nameLength + extraLength + commentLength;
    if (flags & 1) throw new ExtractError("encrypted zip");
    if (local + 30 > data.length || view.getUint32(local, true) !== 0x04034b50) throw new ExtractError("bad local header");
    const dataStart = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    if (dataStart + compressedSize > data.length) throw new ExtractError("truncated zip entry");
    entries.set(name, { name, method, compressedSize, dataStart });
  }
  return entries;
}

/** Inflates entries in small slices and stops when the total output passes the cap. */
class ZipReader {
  private total = 0;
  private readonly data: Uint8Array;
  readonly entries: Map<string, ZipEntry>;
  // No parameter properties: Node's type stripping does not support them.
  constructor(data: Uint8Array) { this.data = data; this.entries = zipEntries(data); }

  has(name: string): boolean { return this.entries.has(name); }

  text(name: string): string {
    const entry = this.entries.get(name);
    if (!entry) throw new ExtractError("missing zip entry");
    const raw = this.data.subarray(entry.dataStart, entry.dataStart + entry.compressedSize);
    const chunks: Uint8Array[] = [];
    const take = (chunk: Uint8Array): void => {
      this.total += chunk.length;
      if (this.total > MAX_UNZIPPED_BYTES) throw new ExtractError("zip content is too large");
      chunks.push(chunk);
    };
    if (entry.method === 0) take(raw);
    else if (entry.method === 8) {
      const inflate = new Inflate((chunk) => take(chunk));
      for (let i = 0; i < raw.length; i += INFLATE_SLICE) inflate.push(raw.subarray(i, i + INFLATE_SLICE), i + INFLATE_SLICE >= raw.length);
      if (raw.length === 0) inflate.push(new Uint8Array(0), true);
    } else throw new ExtractError("unsupported zip method");
    return Buffer.concat(chunks).toString("utf8");
  }
}

// --- xml ---------------------------------------------------------------------

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: "\"", apos: "'" };
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, ref: string) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
    return ENTITIES[ref] ?? whole;
  });
}

interface XmlHandlers {
  open?(name: string, attrs: string, selfClosing: boolean): void;
  close?(name: string): void;
  text?(text: string): void;
}

/** A small, non-validating XML tokenizer. It skips comments, CDATA markers, processing instructions and doctypes. */
function walkXml(xml: string, h: XmlHandlers): void {
  const token = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<![^>]*>|<(\/?)([A-Za-z_][\w.:-]*)([^>]*?)(\/?)>|([^<]+)/g;
  for (let m = token.exec(xml); m; m = token.exec(xml)) {
    if (m[1] !== undefined) h.text?.(m[1]);
    else if (m[3] !== undefined) {
      if (m[2] === "/") h.close?.(m[3]);
      else { h.open?.(m[3], m[4] ?? "", m[5] === "/"); if (m[5] === "/") h.close?.(m[3]); }
    } else if (m[6] !== undefined) h.text?.(decodeEntities(m[6]));
  }
}

function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp(`(?:^|\\s)${name.replace(/[.:]/g, "\\$&")}\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(attrs);
  return m ? decodeEntities(m[2] ?? m[3] ?? "") : undefined;
}

/**
 * Collects text inside the named text elements. A paragraph ends with a line break, or with a space inside a table cell.
 * A cell ends with a tab and a row with a line break.
 */
function xmlText(xml: string, o: { textIn: Set<string>; paragraph: Set<string>; cell?: string; row?: string; newlineAt?: Set<string>; tabAt?: Set<string> }): string {
  const out: string[] = [];
  let depth = 0;
  let cells = 0;
  walkXml(xml, {
    open(name, _attrs, selfClosing) {
      if (o.textIn.has(name) && !selfClosing) depth++;
      if (name === o.cell && !selfClosing) cells++;
      if (o.newlineAt?.has(name)) out.push("\n");
      if (o.tabAt?.has(name)) out.push("\t");
    },
    close(name) {
      if (o.textIn.has(name) && depth > 0) depth--;
      if (o.paragraph.has(name)) out.push(cells > 0 ? " " : "\n");
      else if (name === o.cell) { if (cells > 0) cells--; out.push("\t"); }
      else if (name === o.row) out.push("\n");
    },
    text(text) { if (depth > 0) out.push(text); },
  });
  return out.join("").replace(/ +\t/g, "\t");
}

function numbered(names: Iterable<string>, pattern: RegExp): string[] {
  return [...names].filter((n) => pattern.test(n)).sort((a, b) => Number(pattern.exec(a)![1]) - Number(pattern.exec(b)![1]));
}

// --- formats -----------------------------------------------------------------

function docx(zip: ZipReader): string {
  return xmlText(zip.text("word/document.xml"), {
    textIn: new Set(["w:t"]), paragraph: new Set(["w:p"]), cell: "w:tc", row: "w:tr", newlineAt: new Set(["w:br", "w:cr"]), tabAt: new Set(["w:tab"]),
  });
}

function pptx(zip: ZipReader): string {
  return numbered(zip.entries.keys(), /^ppt\/slides\/slide(\d+)\.xml$/)
    .map((name) => xmlText(zip.text(name), { textIn: new Set(["a:t"]), paragraph: new Set(["a:p"]), newlineAt: new Set(["a:br"]) }))
    .join("\n\n");
}

function odt(zip: ZipReader): string {
  // text:s and text:tab become plain spaces and tabs, so they count as text inside the paragraph.
  const xml = zip.text("content.xml")
    .replace(/<text:s(\s[^>]*)?\/>/g, (_m, attrs: string | undefined) => " ".repeat(Math.min(1000, Math.max(1, Number(attr(attrs ?? "", "text:c") ?? 1) || 1))))
    .replace(/<text:tab\s*\/>/g, "\t");
  return xmlText(xml, {
    textIn: new Set(["text:p", "text:h"]), paragraph: new Set(["text:p", "text:h"]), cell: "table:table-cell", row: "table:table-row",
    newlineAt: new Set(["text:line-break"]),
  });
}

function columnIndex(ref: string | undefined): number | null {
  const letters = ref ? /^([A-Z]+)/.exec(ref)?.[1] : undefined;
  if (!letters) return null;
  let n = 0;
  for (const c of letters) n = n * 26 + (c.charCodeAt(0) - 64);
  return n - 1;
}

function xlsx(zip: ZipReader): string {
  const shared: string[] = [];
  if (zip.has("xl/sharedStrings.xml")) {
    let current: string[] | null = null;
    let inText = 0;
    let inPhonetic = 0;
    walkXml(zip.text("xl/sharedStrings.xml"), {
      open(name, _a, selfClosing) {
        if (name === "si") current = [];
        else if (name === "rPh" && !selfClosing) inPhonetic++;
        else if (name === "t" && !selfClosing) inText++;
        if (name === "si" && selfClosing) { shared.push(""); current = null; }
      },
      close(name) {
        if (name === "si" && current) { shared.push(current.join("")); current = null; }
        else if (name === "rPh" && inPhonetic > 0) inPhonetic--;
        else if (name === "t" && inText > 0) inText--;
      },
      text(text) { if (current && inText > 0 && inPhonetic === 0) current.push(text); },
    });
  }

  // Sheet names and order come from the workbook and its relations. Fall back to the sheet file numbers.
  const sheets: Array<{ name: string; path: string }> = [];
  if (zip.has("xl/workbook.xml") && zip.has("xl/_rels/workbook.xml.rels")) {
    const targets = new Map<string, string>();
    walkXml(zip.text("xl/_rels/workbook.xml.rels"), {
      open(name, attrs) {
        if (name !== "Relationship") return;
        const id = attr(attrs, "Id"); const target = attr(attrs, "Target");
        if (id && target) targets.set(id, target.startsWith("/") ? target.slice(1) : `xl/${target}`);
      },
    });
    walkXml(zip.text("xl/workbook.xml"), {
      open(name, attrs) {
        if (name !== "sheet") return;
        const path = targets.get(attr(attrs, "r:id") ?? "");
        if (path && zip.has(path)) sheets.push({ name: attr(attrs, "name") ?? "", path });
      },
    });
  }
  if (!sheets.length) for (const path of numbered(zip.entries.keys(), /^xl\/worksheets\/sheet(\d+)\.xml$/)) sheets.push({ name: path.slice(14, -4), path });

  const out: string[] = [];
  for (const sheet of sheets) {
    out.push(`# ${sheet.name}\n`);
    let row: string[] = [];
    let cell: { type: string; column: number | null; value: string[]; inline: string[] } | null = null;
    let inValue = 0; let inInline = 0;
    walkXml(zip.text(sheet.path), {
      open(name, attrs, selfClosing) {
        if (name === "row") row = [];
        else if (name === "c") {
          cell = { type: attr(attrs, "t") ?? "n", column: columnIndex(attr(attrs, "r")), value: [], inline: [] };
          if (selfClosing) cell = null;
        } else if (name === "v" && !selfClosing) inValue++;
        else if (name === "t" && !selfClosing) inInline++;
      },
      close(name) {
        if (name === "v" && inValue > 0) inValue--;
        else if (name === "t" && inInline > 0) inInline--;
        else if (name === "c" && cell) {
          const raw = cell.value.join("");
          const value = cell.type === "s" ? shared[Number(raw)] ?? "" : cell.type === "inlineStr" ? cell.inline.join("")
            : cell.type === "b" ? (raw === "1" ? "TRUE" : "FALSE") : raw;
          // Keep the column position, with a limit, so empty cells do not shift the columns.
          const column = cell.column !== null && cell.column < 1000 ? cell.column : row.length;
          while (row.length < column) row.push("");
          row[column] = value.replace(/[\t\r\n]+/g, " ");
          cell = null;
        } else if (name === "row") { out.push(`${row.join("\t")}\n`); row = []; }
      },
      text(text) {
        if (!cell) return;
        if (inValue > 0) cell.value.push(text);
        else if (inInline > 0) cell.inline.push(text);
      },
    });
    out.push("\n");
  }
  return out.join("");
}

interface Extracted { text: string; cut?: boolean }

async function pdf(bytes: Uint8Array, maxChars: number): Promise<Extracted> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  // Run the pdf.js worker code in this process. No worker thread, no extra file lookup.
  // The package ships no types for the worker module, so the specifier is a variable.
  const workerModule = "pdfjs-dist/legacy/build/pdf.worker.mjs";
  (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = await import(workerModule);
  // pdf.js 6 has no isEvalSupported option. Node's --disallow-code-generation-from-strings blocks eval for the whole process.
  const task = pdfjs.getDocument({
    data: bytes, disableFontFace: true, useSystemFonts: false, useWorkerFetch: false, useWasm: false, enableXfa: false,
    isOffscreenCanvasSupported: false, isImageDecoderSupported: false, verbosity: 0, stopAtErrors: false,
  });
  const doc = await task.promise;
  const pages: string[] = [];
  let length = 0;
  let cut = doc.numPages > MAX_PDF_PAGES;
  const last = Math.min(doc.numPages, MAX_PDF_PAGES);
  for (let n = 1; n <= last; n++) {
    if (length > maxChars) { cut = true; break; }
    const page = await doc.getPage(n);
    // Read the text in small batches and stop at maxChars. pdf.js joins the runs of one line into one item,
    // so one huge item can still grow; the memory watch in run.ts stops that.
    const reader = (page.streamTextContent() as ReadableStream<{ items: Array<{ str?: string; hasEOL?: boolean }> }>).getReader();
    const parts: string[] = [];
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      for (const item of chunk.value.items) {
        if (typeof item.str !== "string") continue;
        parts.push(item.str);
        length += item.str.length;
        if (item.hasEOL) { parts.push("\n"); length++; }
      }
      if (length > maxChars) { await reader.cancel(); cut = true; break; }
    }
    pages.push(parts.join(""));
    length += 2;
    page.cleanup();
  }
  await task.destroy();
  return { text: pages.join("\n\n"), cut };
}

function utf8(bytes: Uint8Array): string {
  const text = new TextDecoder("utf-8").decode(bytes);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Normalizes line ends, drops control characters, and cuts at maxChars without a split surrogate pair. */
function finish(text: string, maxChars: number): { text: string; truncated: boolean } {
  const clean = text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (clean.length <= maxChars) return { text: clean, truncated: false };
  let end = maxChars;
  const last = clean.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return { text: clean.slice(0, end), truncated: true };
}

async function extract(kind: Kind, bytes: Uint8Array, maxChars: number): Promise<Extracted> {
  switch (kind) {
    case "pdf": return pdf(bytes, maxChars);
    case "docx": return { text: docx(new ZipReader(bytes)) };
    case "xlsx": return { text: xlsx(new ZipReader(bytes)) };
    case "pptx": return { text: pptx(new ZipReader(bytes)) };
    case "odt": return { text: odt(new ZipReader(bytes)) };
    case "txt": case "csv": return { text: utf8(bytes) };
  }
}

async function readStdin(): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return new Uint8Array(Buffer.concat(chunks));
}

async function main(): Promise<void> {
  const kind = process.argv[2] ?? "";
  const maxChars = Number(process.argv[3]);
  let result: { ok: true; text: string; truncated: boolean } | { ok: false; error: string };
  if (!KINDS.has(kind) || !Number.isInteger(maxChars) || maxChars < 1) result = { ok: false, error: "bad_arguments" };
  else {
    try {
      const bytes = await readStdin();
      const extracted = await extract(kind as Kind, bytes, maxChars);
      const done = finish(extracted.text, maxChars);
      result = { ok: true, text: done.text, truncated: done.truncated || extracted.cut === true };
    } catch (error) {
      toStderr(error instanceof ExtractError ? error.message : "extraction failed");
      result = { ok: false, error: "failed" };
    }
  }
  process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(0));
}

await main();
