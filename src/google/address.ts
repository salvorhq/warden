const ADDRESS = /^[a-z0-9._%+'-]{1,64}@([a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})*\.[a-z]{2,63})$/;

/** The one form of an email address, or null when the text is not one. Gmail and Calendar compare addresses in this form. */
export function normalizeAddress(raw: string): string | null {
  const value = raw.trim().replace(/^<|>$/g, "").toLowerCase();
  return ADDRESS.test(value) ? value : null;
}
