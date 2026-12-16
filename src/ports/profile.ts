/**
 * The runtime profile: self-hosted (the default) or hosted. One flag selects it (refactor plan, sections 3.3 and 4.2).
 * This file holds no hosted logic. It names what the hosted profile turns off, and the error of a part that only a
 * hosted adapter can do. The hosted adapters themselves are not in this repository.
 */
export interface RuntimeProfile {
  /** false: self-hosted, the behaviour of every release until now. */
  readonly hosted: boolean;
}

export const SELF_HOSTED: RuntimeProfile = Object.freeze({ hosted: false });
export const HOSTED: RuntimeProfile = Object.freeze({ hosted: true });

/** What a profile offers. Self-hosted offers all of it. The hosted profile only removes parts. It never adds access. */
export interface Capabilities {
  /** approve_request and the chat approval path (weak approval). */
  chatApproval: boolean;
  /** The form probe and the form experiments (decisions D53 and D54). */
  formExperiments: boolean;
  /** The WhatsApp reader on the owner's Mac. */
  whatsapp: boolean;
  /** GAIA memory recall. */
  memory: boolean;
  /** submit_feedback. */
  feedback: boolean;
  /** Text may name a local command, such as "warden approval show". */
  localCommands: boolean;
}

export function capabilitiesOf(profile: RuntimeProfile): Capabilities {
  const on = !profile.hosted;
  return { chatApproval: on, formExperiments: on, whatsapp: on, memory: on, feedback: on, localCommands: on };
}

/** A part that only the hosted service has. A self-hosted Warden refuses it with this error. */
export class HostedOnlyError extends Error {
  readonly code = "hosted_only";
  constructor(readonly feature: string) {
    super(`${feature} is not available in self-hosted Warden.`);
    this.name = "HostedOnlyError";
  }
}

/** The value of WARDEN_HOSTED. Unset, empty, "0" and "false" mean self-hosted. Only "1" and "true" mean hosted. */
export function profileFromFlag(value: string | undefined): RuntimeProfile {
  const flag = (value ?? "").trim().toLowerCase();
  if (flag === "" || flag === "0" || flag === "false") return SELF_HOSTED;
  if (flag === "1" || flag === "true") return HOSTED;
  throw new Error("WARDEN_HOSTED must be 1, true, 0 or false.");
}
