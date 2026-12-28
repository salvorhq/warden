/** The stored sign-in is not the one that the operation belongs to: the owner connected another account, or disconnected. */
export class SuperlistConnectionError extends Error { constructor() { super("The Superlist connection changed."); this.name = "SuperlistConnectionError"; } }
