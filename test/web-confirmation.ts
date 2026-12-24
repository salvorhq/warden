/** Capture the actual dialog message in the small DOM used by the rule tests. */
export function confirmationDialog(record: (text: string) => void) {
  const message = { textContent: "" };
  const events = { addEventListener() {} };
  return {
    ...events,
    querySelector: (selector: string) => selector === "#confirm-message" ? message : events,
    showModal: () => record(message.textContent),
  };
}
