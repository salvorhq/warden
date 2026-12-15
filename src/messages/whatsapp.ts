import { connect } from "node:net";
import type { ReaderOp } from "../reader/protocol.js";
import {
  SourceUnavailableError,
  type ChatRef, type CheckResult, type DigestEntry, type Message, type MessageSource, type ReadRange, type SearchFilter,
} from "./types.js";

/** Sends one request to warden-whatsapp-reader and returns its result. */
export type ReaderTransport = (op: ReaderOp, args: Record<string, unknown>) => Promise<unknown>;

const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
/** After a failed check, Warden checks again at most this often. */
export const RECHECK_MS = 30_000;

/** One connection per request. Every failure is SourceUnavailableError, so the flow denies (spec §12). */
export function socketTransport(socketPath: string, timeoutMs = 10_000): ReaderTransport {
  let next = 1;
  return (op, args) => new Promise((resolve, reject) => {
    const id = next++;
    const socket = connect(socketPath);
    let buffer = "";
    let done = false;
    const fail = (message: string, cause?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      reject(new SourceUnavailableError(message, { cause }));
    };
    const timer = setTimeout(() => fail("The WhatsApp reader did not answer in time."), timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(JSON.stringify({ id, op, args }) + "\n"));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_RESPONSE_BYTES) return fail("The WhatsApp reader answer is too large.");
      const end = buffer.indexOf("\n");
      if (end < 0 || done) return;
      done = true;
      clearTimeout(timer);
      socket.end();
      try {
        const response = JSON.parse(buffer.slice(0, end)) as { id: number; ok: boolean; result?: unknown; error?: string };
        if (typeof response !== "object" || response === null || typeof response.ok !== "boolean") reject(new SourceUnavailableError("The WhatsApp reader sent an invalid answer."));
        else if (response.id !== id) reject(new SourceUnavailableError("The WhatsApp reader answered another request."));
        else if (!response.ok) reject(new SourceUnavailableError(`The WhatsApp reader failed: ${response.error ?? "unknown"}`));
        else resolve(response.result);
      } catch (error) {
        reject(new SourceUnavailableError("The WhatsApp reader sent an invalid answer.", { cause: error }));
      }
    });
    socket.on("error", (error) => fail("The WhatsApp reader is not running.", error));
    socket.on("close", () => fail("The WhatsApp reader closed the connection."));
  });
}

/**
 * The Warden server side of the WhatsApp source. It never opens ChatStorage.sqlite itself:
 * the warden-whatsapp-reader program does, and only that program has Full Disk Access.
 */
export class WhatsAppSource implements MessageSource {
  readonly name = "whatsapp";
  private last: { ok: boolean; at: number } | undefined;

  constructor(private readonly transport: ReaderTransport, private readonly now: () => number = Date.now) {}

  /** The reader's schema check. A reader that does not answer gives cause "reader_unavailable". */
  async check(): Promise<CheckResult> {
    let result: CheckResult;
    try {
      result = await this.transport("check", {}) as CheckResult;
    } catch {
      result = { ok: false, cause: "reader_unavailable", detail: "The warden-whatsapp-reader service does not answer. Run warden whatsapp check." };
    }
    this.last = { ok: result.ok, at: this.now() };
    return result;
  }

  /** A good result stays. A bad result is checked again after RECHECK_MS. */
  async available(): Promise<boolean> {
    if (this.last?.ok) return true;
    if (this.last && this.now() - this.last.at < RECHECK_MS) return false;
    return (await this.check()).ok;
  }

  async listChats(opts: { includeArchived?: boolean } = {}): Promise<ChatRef[]> {
    return await this.transport("listChats", { includeArchived: opts.includeArchived ?? false }) as ChatRef[];
  }

  async resolveChat(nameOrUri: string): Promise<ChatRef[]> {
    return await this.transport("resolveChat", { nameOrUri }) as ChatRef[];
  }

  async search(f: SearchFilter): Promise<Message[]> {
    return await this.transport("search", { ...f }) as Message[];
  }

  async countMatches(f: Omit<SearchFilter, "limit">): Promise<Array<{ chat: string; count: number }>> {
    return await this.transport("countMatches", { ...f }) as Array<{ chat: string; count: number }>;
  }

  async read(chat: string, range: ReadRange): Promise<Message[]> {
    return await this.transport("read", { chat, ...range }) as Message[];
  }

  /** The reader opens the file. It checks the chat, the message and the size cap before it reads any byte. */
  async attachment(message: string, item: number, maxBytes: number): Promise<{ name: string; type: string; size: number; data: Buffer } | { tooLarge: number } | null> {
    const result = await this.transport("attachment", { message, item, maxBytes }) as
      { found: false } | { found: true; tooLarge: number } | { found: true; name: string; type: string; size: number; data: string } | null;
    if (!result || !result.found) return null;
    if ("tooLarge" in result) return { tooLarge: result.tooLarge };
    const data = Buffer.from(result.data, "base64");
    return { name: result.name, type: result.type, size: data.length, data };
  }

  async since(time: string, opts: { includeArchived: boolean; perChat: number; chats?: string[] }): Promise<DigestEntry[]> {
    return await this.transport("since", { time, ...opts }) as DigestEntry[];
  }
}
