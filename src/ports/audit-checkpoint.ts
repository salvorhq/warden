/**
 * The AuditCheckpoint port (hosted plan v3, sections 4.3 item S8 and 6.5). A checkpoint is the head of the audit
 * chain (sequence and hash) at one time, kept outside the database: hosted Warden sends it to the control plane,
 * which signs it and writes it to a locked bucket.
 *
 * At start, a context checks the chain from the newest checkpoint (verifyFromCheckpoint in
 * src/application/audit-chain.ts), not from entry 1. The full check stays available and runs on a schedule.
 * A checkpoint holds no entry content. It does not change the audit hash format or any stored row.
 */
export interface AuditCheckpoint {
  /** The audit sequence of the checkpoint. 0 is the empty chain. */
  readonly seq: number;
  /** The stored hash of the row at `seq`, 64 lowercase hex characters. The empty chain has the genesis hash. */
  readonly hash: string;
}

export interface AuditCheckpointStore {
  /** The newest checkpoint, or null when none was written. The adapter checks the signature before it returns one. */
  latest(): Promise<AuditCheckpoint | null>;
  /** Stores a new checkpoint. A checkpoint with a lower sequence than the newest one must be refused. */
  write(checkpoint: AuditCheckpoint): Promise<void>;
}
