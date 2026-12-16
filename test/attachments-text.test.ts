import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDeflate } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { zipSync, strToU8 } from "fflate";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { AgentStore } from "../src/agents.js";
import { AttachmentService, AttachmentStore } from "../src/attachments.js";
import { SqliteAuditLog } from "../src/audit.js";
import { extractText, queueState, TEXT_DEFAULTS, textLimits, WORKER_PATH, type TextLimits } from "../src/extract/run.js";
import { SANDBOX_EXEC } from "../src/extract/sandbox.js";
import { startHttp } from "../src/http.js";
import { EmailAccountStore } from "../src/messages/email/accounts.js";
import { EmailFlow } from "../src/messages/email/flow.js";
import { GmailApiAdapter } from "../src/messages/email/gmail-api.js";
import { EmailPolicy } from "../src/messages/email/policy.js";
import { EmailSource } from "../src/messages/email/source.js";
import { LabelStore } from "../src/messages/labels.js";
import { MESSAGE_QUERY_ITEM, type MessageResponse } from "../src/messages/types.js";
import { PendingStore } from "../src/pending.js";
import { RuleStore } from "../src/rules.js";
import { MAILBOX, OWNER, type FixtureMessage } from "./fixtures/mailbox.js";
import { FakeApprover, makeApp, StubResolver, tempDb, testConfig, lifecycleFor } from "./helpers.js";
import { startFakeGmail } from "./helpers/fake-gmail.js";

/** All fixtures are fictional and built here. */
const T = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  txt: "text/plain",
  csv: "text/csv",
  rtf: "application/rtf",
};

/** A one-page PDF with a correct xref table. */
function pdf(lines: string[]): Buffer {
  const stream = `BT /F1 12 Tf 72 720 Td 14 TL ${lines.map((l) => `(${l}) Tj T*`).join(" ")} ET`;
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
const zip = (files: Record<string, string>): Buffer => Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)]))));

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const DOCX = zip({ "word/document.xml": `<?xml version="1.0"?><w:document ${W}><w:body>` +
  `<w:p><w:r><w:t>Lease for </w:t></w:r><w:r><w:t xml:space="preserve">Unit 4B</w:t></w:r></w:p>` +
  `<w:p><w:r><w:t>Rent &amp; deposit</w:t><w:tab/><w:t>900</w:t></w:r></w:p>` +
  `<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Tenant</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Rita Example</w:t></w:r></w:p></w:tc></w:tr></w:tbl>` +
  `</w:body></w:document>` });
const XLSX = zip({
  "xl/workbook.xml": `<workbook xmlns:r="r"><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
  "xl/sharedStrings.xml": `<sst><si><t>Item</t></si><si><t>Amount</t></si><si><r><t>Roof </t></r><r><t>repair</t></r></si></sst>`,
  "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>` +
    `<row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2"><v>1250</v></c></row>` +
    `<row r="3"><c r="A3" t="inlineStr"><is><t>Paid</t></is></c><c r="B3" t="b"><v>1</v></c></row></sheetData></worksheet>`,
});
const slide = (text: string) => `<p:sld xmlns:a="a" xmlns:p="p"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
const PPTX = zip({ "ppt/slides/slide2.xml": slide("Second slide: timeline"), "ppt/slides/slide1.xml": slide("Harbor project kickoff"),
  "ppt/slides/slide10.xml": slide("Tenth slide: questions") });
const ODT = zip({ "content.xml": `<office:document-content xmlns:office="o" xmlns:text="t" xmlns:table="tb"><office:body><office:text>` +
  `<text:h>Meeting notes</text:h><text:p>Budget<text:s text:c="2"/>approved<text:line-break/>next step</text:p>` +
  `<table:table><table:table-row><table:table-cell><text:p>Owner</text:p></table:table-cell><table:table-cell><text:p>Sam</text:p></table:table-cell></table:table-row></table:table>` +
  `</office:text></office:body></office:document-content>` });

/** Warden runs on macOS. Elsewhere the tests run the worker without the sandbox, and the sandbox tests skip. */
const HAS_SANDBOX = existsSync(SANDBOX_EXEC);
const LIMITS: TextLimits = { ...TEXT_DEFAULTS, timeoutMs: 15_000, sandbox: HAS_SANDBOX };
const scratch = mkdtempSync(join(tmpdir(), "warden-extract-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
/** A stand-in worker script for tests of the parent side. */
function fakeWorker(name: string, source: string): string {
  const dir = mkdtempSync(join(scratch, "w-"));
  const path = join(dir, name);
  writeFileSync(path, source);
  return path;
}
/** Records each spawn and its child. */
function spySpawn() {
  const calls: Array<{ command: string; args: string[]; env: unknown; child: ChildProcess }> = [];
  const impl = ((command: string, args: string[], options: { env?: unknown }) => {
    const child = spawn(command, args, options as never);
    calls.push({ command, args, env: options.env, child });
    return child;
  }) as never;
  return { calls, impl };
}

describe("text extractor in a child process", () => {
  it("extracts pdf, docx, xlsx, pptx, odt, txt and csv", async () => {
    const pdfText = await extractText(T.pdf, pdf(["Lease for Unit 4B", "Rent is 900 per month"]), LIMITS);
    expect(pdfText).toMatchObject({ status: "ok", truncated: false });
    expect(pdfText.text).toBe("Lease for Unit 4B\nRent is 900 per month");
    expect(pdfText.chars).toBe(pdfText.text!.length);

    expect((await extractText(T.docx, DOCX, LIMITS)).text).toBe("Lease for Unit 4B\nRent & deposit\t900\nTenant\tRita Example");
    expect((await extractText(T.xlsx, XLSX, LIMITS)).text).toBe("# Budget\nItem\tAmount\nRoof repair\t\t1250\nPaid\tTRUE");
    expect((await extractText(T.pptx, PPTX, LIMITS)).text).toBe("Harbor project kickoff\n\nSecond slide: timeline\n\nTenth slide: questions");
    expect((await extractText(T.odt, ODT, LIMITS)).text).toBe("Meeting notes\nBudget  approved\nnext step\nOwner\tSam");
    expect(await extractText(T.txt, Buffer.from("﻿Packing list\r\n- boots\r\n"), LIMITS)).toEqual({ status: "ok", chars: 20, truncated: false, text: "Packing list\n- boots" });
    expect((await extractText(T.csv, Buffer.from("item,cost\nboots,80\n"), LIMITS)).text).toBe("item,cost\nboots,80");
  });

  it.skipIf(!HAS_SANDBOX)("starts the worker under sandbox-exec with process.execPath, the memory cap, the permission model and a clean environment", async () => {
    const spy = spySpawn();
    const previous = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = "--inspect";
    try {
      expect(await extractText(T.txt, Buffer.from("fictional"), { ...LIMITS, maxMemoryMb: 300, sandbox: true }, { spawn: spy.impl })).toMatchObject({ status: "ok" });
    } finally {
      if (previous === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = previous;
    }
    expect(spy.calls).toHaveLength(1);
    const { command, args: all, env } = spy.calls[0]!;
    expect(command).toBe(SANDBOX_EXEC);
    expect(all[0]).toBe("-p");
    expect(all[1]).toMatch(/^\(version 1\)\n\(deny default\)\n/);
    expect(all[1]).toContain("(deny network*)");
    expect(all[1]).not.toMatch(/allow network|allow file-write/);
    expect(all[2]).toBe(process.execPath);
    const args = all.slice(3);
    expect(args).toContain("--max-old-space-size=300");
    expect(args).toContain("--permission");
    expect(args).toContain("--disallow-code-generation-from-strings");
    expect(args.slice(-3)).toEqual([realpathSync(WORKER_PATH), "txt", String(LIMITS.maxChars)]);
    expect(args.filter((a) => a.startsWith("--allow-")).every((a) => a.startsWith("--allow-fs-read="))).toBe(true);
    expect(env).toEqual({});
  });

  it("without sandbox-exec, fails closed and starts no worker", async () => {
    const spy = spySpawn();
    const missing = join(scratch, "no-sandbox-exec");
    expect(await extractText(T.txt, Buffer.from("fictional"), { ...LIMITS, sandbox: true }, { spawn: spy.impl, sandboxExec: missing }))
      .toEqual({ status: "failed", chars: 0, truncated: false });
    expect(spy.calls).toHaveLength(0);
    // sandbox: false is the owner's explicit choice. Then the worker runs without sandbox-exec.
    expect(await extractText(T.txt, Buffer.from("fictional"), { ...LIMITS, sandbox: false }, { spawn: spy.impl, sandboxExec: missing }))
      .toMatchObject({ status: "ok", text: "fictional" });
    expect(spy.calls[0]!.command).toBe(process.execPath);
  });

  it.skipIf(!HAS_SANDBOX)("the sandboxed worker still extracts a PDF and a docx", async () => {
    const spy = spySpawn();
    const sandboxed = { ...LIMITS, sandbox: true };
    expect((await extractText(T.pdf, pdf(["Sandboxed lease"]), sandboxed, { spawn: spy.impl })).text).toBe("Sandboxed lease");
    expect((await extractText(T.docx, DOCX, sandboxed, { spawn: spy.impl })).text).toContain("Tenant\tRita Example");
    expect(spy.calls.map((c) => c.command)).toEqual([SANDBOX_EXEC, SANDBOX_EXEC]);
  });

  it("the worker gets no environment and cannot read other files", async () => {
    const repoFile = fileURLToPath(new URL("../package.json", import.meta.url));
    const probe = fakeWorker("probe.mjs", `import { readFileSync } from "node:fs";
let read = "read";
try { readFileSync(${JSON.stringify(repoFile)}); } catch (error) { read = error.code; }
process.stdout.write(JSON.stringify({ ok: true, text: JSON.stringify({ env: Object.keys(process.env), read }), truncated: false }));`);
    const result = await extractText(T.txt, Buffer.from(""), LIMITS, { workerPath: probe });
    expect(result.status).toBe("ok");
    const seen = JSON.parse(result.text!) as { env: string[]; read: string };
    expect(seen.env.filter((k) => /^(NODE_OPTIONS|HOME|WARDEN_HOME|PATH)$/.test(k))).toEqual([]);
    expect(seen.read).toBe("ERR_ACCESS_DENIED");
  });

  it("kills a worker that runs too long and reports timeout", async () => {
    const hang = fakeWorker("hang.mjs", "setInterval(() => {}, 1000);\n");
    const spy = spySpawn();
    const started = Date.now();
    const result = await extractText(T.pdf, pdf(["Hang"]), { ...LIMITS, timeoutMs: 500 }, { workerPath: hang, spawn: spy.impl });
    expect(result).toEqual({ status: "timeout", chars: 0, truncated: false });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(spy.calls[0]!.child.signalCode).toBe("SIGKILL");
  });

  it("caps the worker output", async () => {
    const loud = fakeWorker("loud.mjs", `process.stdout.write("x".repeat(10_000_000));\n`);
    const spy = spySpawn();
    expect(await extractText(T.txt, Buffer.from(""), { ...LIMITS, maxChars: 1000 }, { workerPath: loud, spawn: spy.impl }))
      .toEqual({ status: "failed", chars: 0, truncated: false });
  });

  it("a damaged PDF fails, and the next file still works", async () => {
    const broken = pdf(["Damaged"]).subarray(0, 120);
    expect(await extractText(T.pdf, broken, LIMITS)).toEqual({ status: "failed", chars: 0, truncated: false });
    expect(await extractText(T.pdf, Buffer.from("not a pdf at all"), LIMITS)).toEqual({ status: "failed", chars: 0, truncated: false });
    expect((await extractText(T.pdf, pdf(["Still fine"]), LIMITS)).text).toBe("Still fine");
  });

  it("refuses zip bombs: too much content or too many entries", async () => {
    // 60 MiB of one letter compresses to a few kilobytes.
    const big = Buffer.from(zipSync({ "word/document.xml": new Uint8Array(60 * 1024 * 1024).fill(0x61) }, { level: 9 }));
    expect(big.length).toBeLessThan(200_000);
    expect(await extractText(T.docx, big, LIMITS)).toMatchObject({ status: "failed" });
    const many: Record<string, Uint8Array> = { "word/document.xml": strToU8(`<w:document ${W}><w:body><w:p><w:r><w:t>Hi</w:t></w:r></w:p></w:body></w:document>`) };
    for (let i = 0; i < 10_001; i++) many[`f/${i}`] = new Uint8Array(0);
    expect(await extractText(T.docx, Buffer.from(zipSync(many, { level: 0 })), LIMITS)).toMatchObject({ status: "failed" });
  });

  it("cuts the text at max_chars", async () => {
    const result = await extractText(T.txt, Buffer.from("fictional words ".repeat(500)), { ...LIMITS, maxChars: 1000 });
    expect(result).toMatchObject({ status: "ok", chars: 1000, truncated: true });
    expect(result.text).toHaveLength(1000);
  });

  it("reports unsupported types and starts no worker", async () => {
    const spy = spySpawn();
    for (const type of [T.rtf, "application/msword", "application/vnd.ms-excel", "application/vnd.ms-powerpoint", "image/jpeg"]) {
      expect(await extractText(type, Buffer.from("{\\rtf1 fictional}"), LIMITS, { spawn: spy.impl })).toEqual({ status: "unsupported", chars: 0, truncated: false });
    }
    expect(spy.calls).toHaveLength(0);
  });
});

describe("extractor queue", () => {
  const hang = () => fakeWorker("hang.mjs", "setInterval(() => {}, 1000);\n");
  const slow = { ...LIMITS, timeoutMs: 10_000 };
  /** Fills both extractor slots with hanging workers. Abort the controller to free them. */
  function fill(workerPath: string, spawnImpl: never) {
    const holder = new AbortController();
    const jobs = [0, 1].map(() => extractText(T.txt, Buffer.from(""), slow, { workerPath, spawn: spawnImpl, signal: holder.signal }));
    return { jobs, free: async () => { holder.abort(); await Promise.all(jobs); } };
  }

  it("returns busy at once when the queue is full", async () => {
    const spy = spySpawn();
    const workerPath = hang();
    const held = fill(workerPath, spy.impl);
    const waiter = new AbortController();
    const queued = extractText(T.txt, Buffer.from(""), { ...slow, maxQueue: 1 }, { workerPath, spawn: spy.impl, signal: waiter.signal });
    expect(queueState()).toEqual({ running: 2, waiting: 1 });
    const started = Date.now();
    expect(await extractText(T.txt, Buffer.from(""), { ...slow, maxQueue: 1 }, { workerPath, spawn: spy.impl })).toEqual({ status: "busy", chars: 0, truncated: false });
    expect(Date.now() - started).toBeLessThan(500);
    // max_queue 0: no job waits.
    expect(await extractText(T.txt, Buffer.from(""), { ...slow, maxQueue: 0 }, { workerPath, spawn: spy.impl })).toMatchObject({ status: "busy" });
    waiter.abort();
    expect(await queued).toMatchObject({ status: "failed" });
    await held.free();
    expect(spy.calls).toHaveLength(2);
    expect(queueState()).toEqual({ running: 0, waiting: 0 });
  });

  it("a job cancelled while it waits leaves the queue and never starts a worker", async () => {
    const spy = spySpawn();
    const workerPath = hang();
    const held = fill(workerPath, spy.impl);
    const waiter = new AbortController();
    const queued = extractText(T.txt, Buffer.from(""), slow, { workerPath, spawn: spy.impl, signal: waiter.signal });
    expect(queueState().waiting).toBe(1);
    waiter.abort();
    expect(await queued).toEqual({ status: "failed", chars: 0, truncated: false });
    expect(queueState()).toEqual({ running: 2, waiting: 0 });
    await held.free();
    // The freed slots do not start the cancelled job.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(spy.calls).toHaveLength(2);
    expect(queueState()).toEqual({ running: 0, waiting: 0 });
  });

  it("a job cancelled before it starts never enters the queue", async () => {
    const spy = spySpawn();
    const cancelled = new AbortController();
    cancelled.abort();
    expect(await extractText(T.txt, Buffer.from("fictional"), LIMITS, { spawn: spy.impl, signal: cancelled.signal }))
      .toEqual({ status: "failed", chars: 0, truncated: false });
    expect(spy.calls).toHaveLength(0);
    expect(queueState()).toEqual({ running: 0, waiting: 0 });
  });
});

/** A fictional one-page PDF whose content stream is `total` bytes of `unit`, Flate-compressed. */
async function pdfBomb(unit: string, total: number): Promise<Buffer> {
  const deflate = createDeflate({ level: 9, memLevel: 9 });
  const out: Buffer[] = [];
  deflate.on("data", (chunk: Buffer) => out.push(chunk));
  const block = Buffer.alloc(1 << 20);
  for (let i = 0; i < block.length; i++) block[i] = unit.charCodeAt(i % unit.length);
  for (let n = 0; n < total; n += block.length) if (!deflate.write(block)) await new Promise((resolve) => deflate.once("drain", resolve));
  await new Promise((resolve) => deflate.end(resolve));
  const stream = Buffer.concat(out);
  const head = (o: string) => Buffer.from(o, "latin1");
  const objects = [head("<< /Type /Catalog /Pages 2 0 R >>"), head("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
    head("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>"),
    Buffer.concat([head(`<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`), stream, head("\nendstream")]),
    head("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")];
  const parts = [head("%PDF-1.4\n")];
  let size = parts[0]!.length;
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(size);
    const part = Buffer.concat([head(`${i + 1} 0 obj\n`), o, head("\nendobj\n")]);
    parts.push(part); size += part.length;
  });
  parts.push(head(`xref\n0 6\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}` +
    `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${size}\n%%EOF\n`));
  return Buffer.concat(parts);
}

/** A fictional PDF with `count` pages that share one content stream. */
function manyPages(count: number): Buffer {
  const stream = "BT /F1 12 Tf 72 720 Td (Pg) Tj ET";
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${Array.from({ length: count }, (_, i) => `${i + 5} 0 R`).join(" ")}] /Count ${count} >>`,
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...Array.from({ length: count }, () => "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 3 0 R /Resources << /Font << /F1 4 0 R >> >> >>")];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

describe("PDF bombs", () => {
  // Each stream inflates to 400 MiB inside the worker. The parent only passes the compressed bytes.
  for (const [name, unit] of [["zeros", "0"], ["text-show operators", "(Fictional bomb text) Tj\n"]] as const) {
    it(`a small PDF whose stream inflates to 400 MiB of ${name} ends within the limit, and the child is killed`, async () => {
      const bomb = await pdfBomb(unit, 400 * 1024 * 1024);
      expect(bomb.length).toBeLessThan(1024 * 1024);
      const spy = spySpawn();
      const before = process.memoryUsage().rss;
      const started = Date.now();
      const result = await extractText(T.pdf, bomb, { ...LIMITS, timeoutMs: 10_000 }, { spawn: spy.impl });
      expect(Date.now() - started).toBeLessThan(11_000);
      expect(["failed", "timeout"]).toContain(result.status);
      expect(result).toMatchObject({ chars: 0, truncated: false });
      expect(result.text).toBeUndefined();
      // The memory watch or the heap cap stops the child, never a clean exit.
      const child = spy.calls[0]!.child;
      expect(child.exitCode === 0).toBe(false);
      expect(child.signalCode ?? child.exitCode).not.toBeNull();
      expect(process.memoryUsage().rss - before).toBeLessThan(64 * 1024 * 1024);
    }, 30_000);
  }

  it("reads at most 2000 pages and then sets truncated", async () => {
    const result = await extractText(T.pdf, manyPages(2500), LIMITS);
    expect(result).toMatchObject({ status: "ok", truncated: true });
    expect(result.text!.match(/Pg/g)).toHaveLength(2000);
    const fewer = await extractText(T.pdf, manyPages(30), LIMITS);
    expect(fewer).toMatchObject({ status: "ok", truncated: false });
    expect(fewer.text!.match(/Pg/g)).toHaveLength(30);
  }, 30_000);
});

/** Fictional mail with files. */
const FILES = [
  { name: "Lease terms.docx", type: T.docx, bytes: DOCX },
  { name: "Harbor notes.pdf", type: T.pdf, bytes: pdf(["Harbor survey result", "Hull is sound"]) },
  { name: "Broken scan.pdf", type: T.pdf, bytes: Buffer.from("%PDF-1.4\nbroken fictional bytes") },
  { name: "Old letter.rtf", type: T.rtf, bytes: Buffer.from("{\\rtf1 Old fictional letter}") },
  { name: "Big plan.pdf", type: T.pdf, bytes: Buffer.alloc(6000, 0x41) },
];
const MAIL: FixtureMessage[] = [...MAILBOX, { account: "personal", id: "t1", threadId: "tt1", from: '"Rita Example" <rita@agency.example>',
  to: [OWNER.personal], cc: [], date: "2026-10-13T14:00:00Z", subject: "Lease papers", text: "Here are the papers.", labels: ["INBOX"],
  attachments: FILES.map((f) => ({ name: f.name, type: f.type, size: f.bytes.length, bytes: f.bytes })) }];

let fake: Awaited<ReturnType<typeof startFakeGmail>> | undefined;
const closers: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  await fake?.close(); fake = undefined;
});

async function setup() {
  fake = await startFakeGmail({ mailbox: MAIL });
  const gmail = fake;
  const db = tempDb();
  const config = testConfig("attachments: { max_bytes: 4096 }");
  const rules = new RuleStore(db);
  const accounts = new EmailAccountStore(db);
  accounts.add("personal", "alex@gmail.example", "api");
  const api = (a: { id: string }) => new GmailApiAdapter({ base: gmail.restBase, bearer: async () => gmail.tokenFor(a.id as "personal"), refresh: async () => {} });
  const source = new EmailSource({ accounts, ensureReady: async () => {}, ownerAliases: () => [], config: config.email, adapterFor: api, attachmentAdapterFor: api });
  let clock = new Date("2026-10-14T00:00:00Z");
  const now = () => clock;
  const transaction = <T>(w: () => T): T => db.transaction(w).immediate();
  const audit = new SqliteAuditLog(db);
  const store = new AttachmentStore(db, now, config.attachments.handle_ttl_minutes);
  const lifecycle = lifecycleFor(db, { pending: new PendingStore(db, now), audit, resolver: new StubResolver({}), now, transaction, approvalTtlHours: config.approval_ttl_hours });
  const flow = new EmailFlow({ source, policy: new EmailPolicy(rules, new LabelStore(db), 0.7), config, now, lifecycle, attachments: store });
  const extracted: string[] = [];
  const service = new AttachmentService({ store, audit, maxBytes: config.attachments.max_bytes, now, transaction,
    text: { ...textLimits(config.attachments.text), sandbox: HAS_SANDBOX },
    extract: (type, bytes, limits, options) => { extracted.push(type); return extractText(type, bytes, limits, options); },
    backends: { email: flow.attachmentBackend, whatsapp: undefined } });
  const agents = new AgentStore(db);
  agents.add("claude-code"); agents.add("other-agent");
  const ctx = (agent = "claude-code", approver = new FakeApprover("elicitation")) => ({ agent: agents.get(agent)!, approver });
  const allow = () => new FakeApprover("elicitation", () => ({ kind: "answered", answers: { [MESSAGE_QUERY_ITEM]: "allow_once" } }));
  const read = () => flow.read(ctx("claude-code", allow()), { chat: "rita@agency.example", purpose: "Review the lease" });
  return { rules, service, ctx, read, audit, extracted, advance: (minutes: number) => { clock = new Date(clock.getTime() + minutes * 60_000); } };
}
const handle = (r: MessageResponse, name: string) => r.chats.flatMap((c) => c.messages.flatMap((m) => m.attachments ?? [])).find((a) => a.name === name)!.id!;

describe("get_attachment with format text, service checks", () => {
  it("returns the text after the same checks, and the default result has no text", async () => {
    const s = await setup();
    const r = await s.read();
    const got = await s.service.get(s.ctx(), handle(r, "Lease terms.docx"), { format: "text" });
    expect(got).toMatchObject({ status: "ok", attachment: { name: "Lease terms.docx", type: T.docx }, text: { status: "ok", truncated: false } });
    if (got.status !== "ok") throw new Error("Expected a file.");
    expect(got.text!.text).toContain("Rita Example");
    const plain = await s.service.get(s.ctx(), handle(r, "Lease terms.docx"));
    expect(plain.status === "ok" && plain.text).toBe(undefined);
    expect(s.extracted).toEqual([T.docx]);
  });

  it("an oversized file returns too_large and runs no extractor", async () => {
    const s = await setup();
    const r = await s.read();
    expect(await s.service.get(s.ctx(), handle(r, "Big plan.pdf"), { format: "text" })).toEqual({ status: "too_large", size: 6000 });
    expect(s.extracted).toEqual([]);
    expect(fake!.attachmentReads).toEqual([]);
  });

  it("a damaged PDF keeps status ok with text.status failed", async () => {
    const s = await setup();
    const r = await s.read();
    expect(await s.service.get(s.ctx(), handle(r, "Broken scan.pdf"), { format: "text" }))
      .toMatchObject({ status: "ok", text: { status: "failed", chars: 0, truncated: false } });
    expect(await s.service.get(s.ctx(), handle(r, "Harbor notes.pdf"), { format: "text" }))
      .toMatchObject({ status: "ok", text: { status: "ok", text: "Harbor survey result\nHull is sound" } });
  });

  it("rtf gives unsupported", async () => {
    const s = await setup();
    const r = await s.read();
    expect(await s.service.get(s.ctx(), handle(r, "Old letter.rtf"), { format: "text" }))
      .toMatchObject({ status: "ok", text: { status: "unsupported", chars: 0, truncated: false } });
  });

  it("another agent, a denied handle and an expired handle get not_available and start no extractor", async () => {
    const s = await setup();
    const old = handle(await s.read(), "Lease terms.docx");
    expect(await s.service.get(s.ctx("other-agent"), old, { format: "text" })).toEqual({ status: "not_available" });
    s.advance(61);
    expect(await s.service.get(s.ctx(), old, { format: "text" })).toEqual({ status: "not_available" });
    const fresh = handle(await s.read(), "Lease terms.docx");
    s.rules.setOwnerRule("*", "email://addr/rita@agency.example", "deny");
    expect(await s.service.get(s.ctx(), fresh, { format: "text" })).toEqual({ status: "not_available" });
    expect(s.extracted).toEqual([]);
    expect(fake!.attachmentReads).toEqual([]);
  });

  it("the audit entry has format, text_status and text_chars, and no name, text or message URI", async () => {
    const s = await setup();
    const r = await s.read();
    await s.service.get(s.ctx(), handle(r, "Lease terms.docx"), { format: "text" });
    await s.service.get(s.ctx(), handle(r, "Broken scan.pdf"), { format: "text" });
    await s.service.get(s.ctx("other-agent"), handle(r, "Lease terms.docx"), { format: "text" });
    await s.service.get(s.ctx(), handle(r, "Lease terms.docx"));
    const rows = s.audit.tail(4).map((t) => t.entry);
    expect(rows.map((e) => e.tool)).toEqual(Array(4).fill("get_attachment"));
    expect(rows[0]!.args).toEqual({ type: T.docx, size: DOCX.length, format: "text", text_status: "ok", text_chars: expect.any(Number) });
    expect((rows[0]!.args as { text_chars: number }).text_chars).toBeGreaterThan(0);
    expect(rows[1]!.args).toMatchObject({ format: "text", text_status: "failed", text_chars: 0 });
    expect(rows[2]!.args).toEqual({ type: null, size: null, format: "text", text_status: null, text_chars: null });
    // Without format the entry does not change.
    expect(rows[3]!.args).toEqual({ type: T.docx, size: DOCX.length });
    const text = JSON.stringify(rows);
    for (const word of ["Lease terms", "Broken scan", "Rita Example", "Unit 4B", "deposit", "t1", "email://"]) expect(text).not.toContain(word);
  });
});

describe("get_attachment with format text over MCP", () => {
  async function serve() {
    fake = await startFakeGmail({ mailbox: MAIL });
    const gmail = fake;
    const app = makeApp({}, undefined, {
      emailCheckDependencies: {
        tokens: { load: () => ({ access_token: "fixture", refresh_token: "r", expires_at: Date.now() + 3_600_000, scope: "https://www.googleapis.com/auth/gmail.readonly" }),
          fresh: async (id) => gmail.tokenFor(id as "personal") },
        upstreamFor: () => { throw new Error("The api path needs no Gmail MCP."); },
        labelsCount: async () => 0,
      },
      emailAdapterFor: (a) => new GmailApiAdapter({ base: gmail.restBase, bearer: async () => gmail.tokenFor(a.id as "personal"), refresh: async () => {} }),
    });
    closers.push(() => app.close());
    app.emailAccounts.add("personal", OWNER.personal, "api");
    const agent = app.agents.add("claude-code");
    const http = await startHttp(app, testConfig(), { port: 0 });
    closers.push(() => http.close());
    const client = new Client({ name: "text-test", version: "1" }, { capabilities: { elicitation: { form: {} } } });
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      const key = Object.keys((req.params as { requestedSchema: { properties: Record<string, unknown> } }).requestedSchema.properties)[0]!;
      return { action: "accept", content: { [key]: "allow_once" } } as never;
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(http.urls[0]!), { requestInit: { headers: { Authorization: `Bearer ${agent.token}` } } }));
    closers.push(() => client.close().catch(() => {}));
    const read = await client.callTool({ name: "get_messages", arguments: { source: "email", chat: "rita@agency.example", purpose: "Review the lease" } });
    const ids = new Map((read.structuredContent as MessageResponse).chats.flatMap((c) => c.messages.flatMap((m) => m.attachments ?? [])).map((a) => [a.name, a.id!]));
    return { app, client, ids };
  }
  type Item = { type: string; text?: string };

  it("returns a JSON header with text metadata and the text as a second item, never bytes", async () => {
    const s = await serve();
    const tool = (await s.client.listTools()).tools.find((t) => t.name === "get_attachment")!;
    expect(tool.description).toContain("format to text");
    expect(tool.description).toContain("untrusted");
    expect(tool.inputSchema.properties).toHaveProperty("format");
    expect(tool.description).toContain("busy");
    expect((tool.outputSchema!.properties!.text as { properties: { status: { enum: string[] } } }).properties.status.enum)
      .toEqual(["ok", "unsupported", "failed", "timeout", "busy", "unavailable"]);

    const got = await s.client.callTool({ name: "get_attachment", arguments: { id: s.ids.get("Harbor notes.pdf"), format: "text" } });
    expect(got.isError).toBeFalsy();
    const content = got.content as Item[];
    expect(content.map((c) => c.type)).toEqual(["text", "text"]);
    expect(got.structuredContent).toEqual({ status: "ok", untrusted: true, attachment: { name: "Harbor notes.pdf", type: T.pdf, size: FILES[1]!.bytes.length },
      size: FILES[1]!.bytes.length, max_bytes: expect.any(Number), text: { status: "ok", chars: 34, truncated: false } });
    expect(JSON.parse(content[0]!.text!)).toEqual(got.structuredContent);
    expect(content[1]!.text).toBe("Harbor survey result\nHull is sound");
    expect(JSON.stringify(got.structuredContent)).not.toContain("Hull");
    expect(JSON.stringify(got)).not.toContain(FILES[1]!.bytes.toString("base64").slice(0, 40));

    const broken = await s.client.callTool({ name: "get_attachment", arguments: { id: s.ids.get("Broken scan.pdf"), format: "text" } });
    expect((broken.content as Item[]).map((c) => c.type)).toEqual(["text"]);
    expect(broken.structuredContent).toMatchObject({ status: "ok", text: { status: "failed", chars: 0, truncated: false } });

    // The server keeps working, and the default response is unchanged.
    const plain = await s.client.callTool({ name: "get_attachment", arguments: { id: s.ids.get("Lease terms.docx") } });
    expect((plain.content as Item[]).map((c) => c.type)).toEqual(["text", "resource"]);
    expect(plain.structuredContent).not.toHaveProperty("text");
  });

  it("refuses format and encoding together, before any fetch", async () => {
    const s = await serve();
    const before = s.app.audit.tail(100).length;
    const got = await s.client.callTool({ name: "get_attachment", arguments: { id: s.ids.get("Lease terms.docx"), format: "text", encoding: "base64_text" } })
      .catch((error: Error) => ({ isError: true, content: [{ type: "text", text: error.message }] }));
    expect(got.isError).toBe(true);
    expect((got.content as Item[])[0]!.text).toMatch(/format or encoding, not both/);
    expect(s.app.audit.tail(100).length).toBe(before);
    const bad = await s.client.callTool({ name: "get_attachment", arguments: { id: s.ids.get("Lease terms.docx"), format: "html" } })
      .catch((error: Error) => ({ isError: true, content: [{ type: "text", text: error.message }] }));
    expect(bad.isError).toBe(true);
  });
});
