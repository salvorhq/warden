/**
 * The three failures that every port can report. A hosted adapter maps a network failure to one of them.
 * The local adapters throw only the conflict. The fault-injecting test doubles (src/ports/faults.ts) throw all three.
 */
export type PortName = "config" | "secrets" | "credentials";

export class PortError extends Error {
  constructor(readonly port: PortName, readonly code: "timeout" | "conflict" | "unavailable", message: string) {
    super(message);
    this.name = "PortError";
  }
}

/** The call did not finish in time. The outcome is not known. Do not treat it as a refusal or as a success. */
export class PortTimeoutError extends PortError {
  constructor(port: PortName, message = `The ${port} service did not answer in time.`) { super(port, "timeout", message); this.name = "PortTimeoutError"; }
}

/** The expected revision or version is stale. Nothing changed. Load again, then decide again. */
export class PortConflictError extends PortError {
  constructor(port: PortName, message = `The ${port} changed since it was read. Nothing was saved.`) { super(port, "conflict", message); this.name = "PortConflictError"; }
}

/** The service cannot be reached. Nothing changed. */
export class PortUnavailableError extends PortError {
  constructor(port: PortName, message = `The ${port} service is not available.`) { super(port, "unavailable", message); this.name = "PortUnavailableError"; }
}
