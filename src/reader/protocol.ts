/** wire types only. The Rust reader owns all validation and database access. */
export const READER_OPS = ["check", "listChats", "resolveChat", "search", "countMatches", "read", "since", "attachment"] as const;
export type ReaderOp = (typeof READER_OPS)[number];
export interface ReaderRequest { id: number; op: ReaderOp; args: Record<string, unknown> }
export type ReaderResponse = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };
export const MAX_REQUEST_BYTES = 256 * 1024;
