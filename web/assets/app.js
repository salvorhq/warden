// Minimal script: a delete confirmation, the rule form follows the chosen target type, the Connections toggles, and times show in the browser time zone.
document.addEventListener("submit", (e) => {
  const msg = e.target.getAttribute("data-confirm");
  if (msg && !window.confirm(msg)) e.preventDefault();
});
// a button with aria-expanded opens and closes the panel that aria-controls names. A button gets Enter and Space from the browser.
document.addEventListener("click", (e) => {
  const button = e.target.closest("button.toggle[aria-controls]");
  if (!button) return;
  const panel = document.getElementById(button.getAttribute("aria-controls"));
  if (!panel) return;
  const open = button.getAttribute("aria-expanded") !== "true";
  button.setAttribute("aria-expanded", String(open));
  panel.hidden = !open;
});
const kind = document.getElementById("kind");
if (kind) {
  const sync = () => {
    const k = kind.value;
    const target = document.getElementById("target-field");
    const op = document.getElementById("op-field");
    if (target) {
      target.hidden = k === "email-all" || k === "whatsapp-all" || k === "granola-all" || k === "notion-all" || k === "gcal-all" || k === "gdrive-all";
      const option = kind.selectedOptions[0];
      const input = target.querySelector("input");
      if (input && option) input.placeholder = option.getAttribute("data-placeholder") || "";
    }
    if (op) {
      op.closest("details").hidden = k === "vault";
      if (k === "vault") op.querySelector("select").value = "*";
    }
  };
  kind.addEventListener("change", sync);
  sync();
}

// the rule sentence verb follows the decision, the operation and the target type.
const verb = document.getElementById("verb");
if (verb) {
  let verbs = {};
  try { verbs = JSON.parse(verb.getAttribute("data-verbs") || "{}"); } catch { /* keep the server text */ }
  const form = verb.closest("form");
  const update = () => {
    const kindField = form.elements.namedItem("kind");
    const vault = kindField ? kindField.value === "vault" : verb.hasAttribute("data-vault");
    const decision = form.elements.namedItem("decision").value;
    const operation = vault ? "*" : (form.elements.namedItem("operation")?.value || "*");
    // a calendar or Drive target uses its own verbs for the writes.
    const kind = kindField ? kindField.value : "";
    const source = kindField ? (kind.startsWith("gcal-") ? "gcal" : kind.startsWith("gdrive-") ? "gdrive" : "") : verb.getAttribute("data-source") || "";
    const text = (source && !vault && verbs[`${decision}|${operation}|0|${source}`]) || verbs[`${decision}|${operation}|${vault ? 1 : 0}`];
    if (text) verb.textContent = text;
  };
  form.addEventListener("change", update);
  update();
}

// show times in the browser's time zone. The server text stays as the fallback.
for (const t of document.querySelectorAll("time[datetime]")) {
  const date = new Date(t.getAttribute("datetime"));
  if (Number.isNaN(date.getTime())) continue;
  const local = date.toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  t.title = local;
  if (t.hasAttribute("data-full")) t.textContent = local;
}
