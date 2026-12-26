// Keep form submission and all access decisions on the server.
const own = (from, key) => (from && Object.hasOwn(from, key) ? from[key] : undefined);
// A changed rule can stop hiding other Allow rules. The question names those of the old agent, and those of the new agent.
const ruleQuestion = (form, decision) => {
  const text = form.getAttribute("data-rule");
  if (!text) return "";
  const rule = JSON.parse(text);
  const agent = form.elements.namedItem("agent").value;
  const operation = form.elements.namedItem("operation").value;
  if (agent === rule.agent && operation === rule.operation && decision === rule.decision) return "";
  // A vault item has one decision for each agent, so only another agent can let another rule decide.
  if (rule.agentOnly && agent === rule.agent) return "";
  // A rule for any agent also decides for the old agent, so the default of the item does not apply.
  if (rule.defaultOnly && agent === "*") return "";
  // A Deny for any kind of request, for the same agent, closes its own target. But without an Ask rule, a query can lose its approval.
  if (decision === "deny" && operation === "*" && agent === rule.agent) return rule.denied ? `Change this rule? ${rule.denied}` : "";
  // A Deny for a new agent opens nothing on its own target. But it can replace the Ask rule of that agent, and then a query can lose its approval.
  const next = agent === rule.agent ? undefined : decision === "deny" ? own(own(rule.replaced, agent), operation) : own(rule.warnings, agent);
  const found = [...new Set([own(rule.warnings, rule.agent), next].filter(Boolean))];
  return found.length ? `Change this rule? ${found.join(" ")}` : "";
};
// The question about full Drive access names the chosen agent, as the confirmation page of the server does.
const agentQuestion = (form) => {
  const text = form.getAttribute("data-confirm-agents");
  return text ? own(JSON.parse(text), form.elements.namedItem("agent").value) : "";
};
// A new rule can let other Allow rules take effect. The server gives the text for each target type, agent and kind of request.
const addWarning = (form) => {
  const text = form.getAttribute("data-add-warnings");
  if (!text) return "";
  const value = (name) => form.elements.namedItem(name).value;
  const found = own(JSON.parse(text), value("kind")) || [];
  // The first warning applies. A warning with "also" comes after it.
  const first = (also) => found.filter((entry) => Boolean(entry.also) === also && entry.on.includes(value("decision")))
    .map((entry) => own(own(entry.agents, value("agent")), value("operation"))).find(Boolean);
  return [first(false), first(true)].filter(Boolean).join(" ");
};
// The question about full Drive access, when a rule form turns it on: Allow, for any kind of request, on all of Drive.
const fullDriveQuestion = (form, decision) => {
  const text = form.getAttribute("data-full-drive");
  if (!text || decision !== "allow") return "";
  const value = (name) => form.elements.namedItem(name)?.value;
  // Only the add form lets the owner choose the target type. All of Drive needs no target, so the scope field does not count.
  if ((value("kind") ?? "gdrive-all") !== "gdrive-all" || (value("operation") || "*") !== "*") return "";
  return own(JSON.parse(text), value("agent")) || "";
};
// Retain the form and submitter so the browser sends every original field after confirmation.
const confirmation = document.getElementById("confirmation");
let confirmedForm;
let pendingAction;
confirmation?.querySelector("[data-cancel]").addEventListener("click", () => confirmation.close());
confirmation?.querySelector("[data-accept]").addEventListener("click", () => {
  const { form, submitter, fullDrive } = pendingAction;
  confirmation.close();
  confirmedForm = form;
  // The server asks again for a destructive form without these fields. They stay only for this one submit.
  // confirmed_drive says that the question named full Drive access. Another question never sends it.
  const fields = ["confirmed", ...(fullDrive ? ["confirmed_drive"] : [])].map((name) => {
    const field = document.createElement("input");
    field.type = "hidden";
    field.name = name;
    field.value = "1";
    form.append(field);
    return field;
  });
  try { form.requestSubmit(submitter ?? undefined); }
  finally {
    confirmedForm = undefined;
    for (const field of fields) field.remove();
  }
});
confirmation?.addEventListener("close", () => { if (!confirmation.open) pendingAction = undefined; });
document.addEventListener("submit", (e) => {
  if (confirmedForm === e.target) return;
  const decision = e.target.elements.namedItem("decision")?.value;
  let msg = e.target.getAttribute("data-confirm") || (["allow", "ask", "deny"].includes(decision) && e.target.getAttribute("data-confirm-" + decision))
    || agentQuestion(e.target) || ruleQuestion(e.target, decision) || (addWarning(e.target) && `Save this rule? ${addWarning(e.target)}`);
  // Without a question here, the confirmation page of the server asks about full Drive access.
  if (!msg) return;
  const fullDrive = fullDriveQuestion(e.target, decision);
  // One question for one submit: full Drive access first, then the other warning. A default cell already has both.
  if (fullDrive && !msg.startsWith(fullDrive)) msg = `${fullDrive} ${msg.replace(/^(?:Save|Change) this rule\? /, "")}`;
  e.preventDefault();
  pendingAction = { form: e.target, submitter: e.submitter, fullDrive: Boolean(fullDrive) };
  confirmation.querySelector("#confirm-message").textContent = msg;
  const accept = confirmation.querySelector("[data-accept]");
  accept.className = e.target.getAttribute("data-confirm-style") === "danger" ? "danger" : "gold";
  accept.textContent = e.submitter?.textContent.trim() || "Confirm";
  confirmation.showModal();
});
// A native button handles Enter and Space. Keep links and text inside the panel usable.
let activeInfo;
function closeInfo(restoreFocus) {
  if (!activeInfo) return;
  const { button, panel } = activeInfo;
  activeInfo = undefined;
  button.setAttribute("aria-expanded", "false");
  panel.hidden = true;
  if (restoreFocus) button.focus();
}
document.addEventListener("click", (e) => {
  if (e.target.closest(".info-panel")) return;
  const button = e.target.closest(".info-button");
  const open = button && button !== activeInfo?.button;
  closeInfo(false);
  if (!open) return;
  const panel = document.getElementById(button.getAttribute("aria-controls"));
  button.setAttribute("aria-expanded", "true");
  panel.hidden = false;
  panel.classList.remove("above");
  const rect = panel.getBoundingClientRect();
  panel.classList.toggle("above", rect.bottom > innerHeight && rect.top > rect.height + 50);
  activeInfo = { button, panel };
});
document.addEventListener("focusin", (e) => {
  if (activeInfo && e.target !== activeInfo.button && !activeInfo.panel.contains(e.target)) closeInfo(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeInfo(true);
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
// Keep native disclosures usable without scripts. Close a row menu on exit.
const openMenu = () => document.querySelector("details.overflow[open]");
function closeOutside(event) {
  const menu = openMenu();
  // Cancel closes the dialog and restores focus before its click reaches the document.
  if (menu && !menu.contains(event.target) && !confirmation?.open && !confirmation?.contains(event.target)) menu.open = false;
}
document.addEventListener("click", closeOutside);
document.addEventListener("focusin", closeOutside);
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || confirmation?.open) return;
  const menu = openMenu();
  if (!menu) return;
  menu.open = false;
  menu.querySelector("summary").focus();
});
// Recheck available space when Manage expands inside an agent menu.
document.addEventListener("toggle", (event) => {
  const menu = event.target.closest("details.overflow[open]");
  if (!menu) return;
  const panel = menu.querySelector(".overflow-panel");
  panel.classList.remove("above");
  const rect = panel.getBoundingClientRect();
  panel.classList.toggle("above", rect.bottom > innerHeight && rect.top > rect.height + 50);
}, true);
const moreFilters = document.querySelector(".more-filters");
if (moreFilters) {
  const closeIfOutside = (e) => {
    if (moreFilters.open && !moreFilters.contains(e.target)) moreFilters.open = false;
  };
  document.addEventListener("click", closeIfOutside);
  document.addEventListener("focusin", closeIfOutside);
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !moreFilters.open) return;
    if (moreFilters.contains(document.activeElement)) moreFilters.querySelector("summary").focus();
    moreFilters.open = false;
  });
}
// a sort or filter select shows its result at once. Without a script, the form has a button.
for (const field of document.querySelectorAll("[data-autosubmit]")) {
  field.addEventListener("change", () => field.form.requestSubmit());
}
// a default rule is saved only with its Save button. The button shows when the choice is new.
for (const form of document.querySelectorAll(".default-cell")) {
  const field = form.elements.namedItem("decision");
  const first = field.className;
  const from = field.getAttribute("aria-describedby");
  const sync = () => {
    form.classList.toggle("changed", !field.selectedOptions[0]?.defaultSelected);
    // the color follows the choice at once. "Folders only", "No default" and "Inherited" are no decision and keep the first color.
    const explicit = ["ask", "allow", "deny"].includes(field.value);
    field.className = explicit ? "decision " + field.value : first;
    // "From any agent" describes only the inherited option.
    if (from && explicit) field.removeAttribute("aria-describedby");
    else if (from) field.setAttribute("aria-describedby", from);
  };
  form.addEventListener("change", sync);
  window.addEventListener("pageshow", sync);
}
// the Getting started card stays hidden in this browser after a dismiss.
const start = document.getElementById("getting-started");
if (start) {
  const key = "warden.getting-started.dismissed";
  try { start.hidden = localStorage.getItem(key) === "1"; } catch { /* No storage: show the card. */ }
  start.querySelector("[data-dismiss-onboarding]").addEventListener("click", () => {
    start.hidden = true;
    try { localStorage.setItem(key, "1"); } catch { /* No storage: hide it on this page only. */ }
    document.getElementById("main").focus();
  });
}
const kind = document.getElementById("kind");
// the integration chooses which target types the form offers. The server reads only the target type.
const integration = document.getElementById("integration");
if (kind && integration) {
  const groups = [...kind.querySelectorAll("optgroup")];
  const sync = () => {
    for (const group of groups) group.hidden = group.disabled = group.dataset.service !== integration.value;
  };
  integration.addEventListener("change", () => {
    sync();
    kind.value = groups.find((group) => !group.disabled).querySelector("option").value;
    kind.dispatchEvent(new Event("change", { bubbles: true }));
  });
  integration.value = kind.selectedOptions[0].parentElement.dataset.service;
  sync();
}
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
      op.hidden = k === "vault";
      if (k === "vault") op.querySelector("select").value = "*";
    }
  };
  kind.addEventListener("change", sync);
  sync();
  // the warning of the add form follows each field.
  const warning = document.getElementById("add-warning");
  if (warning) {
    const update = () => {
      warning.textContent = addWarning(kind.form);
      warning.hidden = !warning.textContent;
    };
    kind.form.addEventListener("change", update);
    update();
  }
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
  const day = date.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  const local = day + ", " + date.toLocaleTimeString("en-US", { hour12: true, hour: "numeric", minute: "2-digit" });
  t.title = local;
  if (t.hasAttribute("data-full")) t.textContent = local;
}

const menu = document.getElementById("menu");
if (menu) {
  const close = document.getElementById("close-rail");
  const shade = document.getElementById("shade");
  const drawer = (show) => {
    document.body.classList.toggle("drawer", show);
    menu.setAttribute("aria-expanded", String(show));
    shade.hidden = !show;
    document.querySelector("main").inert = show;
    document.getElementById("mobile").inert = show;
    (show ? close : menu).focus();
  };
  menu.addEventListener("click", () => drawer(true));
  for (const el of [close, shade]) el.addEventListener("click", () => drawer(false));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !shade.hidden) drawer(false);
  });
  matchMedia("(width < 900px)").addEventListener("change", () => {
    if (!shade.hidden) drawer(false);
  });
}

const setup = document.getElementById("setup");
if (setup) {
  const id = setup.form.elements.namedItem("id");
  const name = setup.form.elements.namedItem("name");
  // After a form error, the fields keep the text of the owner, also an empty one. The client of the form gave the first text.
  const first = setup.querySelector(":checked");
  const retry = "retry" in setup.closest("dialog").dataset;
  let suggested = retry ? first.dataset.suggestion : "";
  let suggestedName = retry ? first.dataset.name : "";
  const sync = () => {
    const radio = setup.querySelector(":checked");
    // The client gives the first name. A name that the owner typed stays.
    if (!name.value || name.value === suggestedName) {
      suggestedName = radio.dataset.name;
      name.value = suggestedName;
    }
    if (!id.value || id.value === suggested) {
      suggested = radio.dataset.suggestion;
      id.value = suggested;
    }
    for (const panel of document.querySelectorAll("[data-preview]")) {
      panel.hidden = panel.dataset.preview !== radio.value;
    }
  };
  setup.addEventListener("change", sync);
  if (!retry) sync();
}

if (kind) {
  const agent = kind.form.elements.namedItem("agent");
  const icons = document.getElementById("agent-icons").content;
  const clients = JSON.parse(document.getElementById("agent-icons").dataset?.clients || "{}");
  const services = {
    email: ["gmail", "Gmail"], gcal: ["google-calendar", "Google Calendar"],
    gdrive: ["google-drive", "Google Drive"], whatsapp: ["whatsapp", "WhatsApp"],
    notion: ["notion", "Notion"], granola: ["granola", "Granola"], label: ["vault", "Label"],
  };
  const preview = () => {
    const key = agent.value === "*" ? "*" : own(clients, agent.value);
    const tile = [...icons.children].find((item) => item.dataset.harness === key) || icons.querySelector('[data-harness="custom"]');
    document.getElementById("agent-preview").replaceChildren(tile.cloneNode(true), agent.selectedOptions[0].textContent);
    const [service, title] = services[kind.value.split("-")[0]] || ["vault", "Vault"];
    const icon = document.createElement("span");
    icon.className = "tile";
    icon.dataset.service = service;
    document.getElementById("service-preview").replaceChildren(icon, title);
    const decision = kind.form.elements.namedItem("decision");
    const pill = document.getElementById("decision-preview");
    pill.className = "pill " + decision.value;
    pill.textContent = decision.selectedOptions[0].dataset.label;
  };
  kind.form.addEventListener("change", preview);
  preview();
}

const modals = new Set();
for (const opener of document.querySelectorAll("[data-open]")) {
  const modal = document.getElementById(opener.dataset.open);
  if (!modal?.showModal) continue;
  opener.addEventListener("click", (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || (e.button != null && e.button !== 0)) return;
    e.preventDefault();
    modal.showModal();
  });
  modals.add(modal);
}
for (const modal of modals) {
  for (const close of modal.querySelectorAll("[data-dismiss]")) {
    close.addEventListener("click", () => modal.close());
  }
  modal.addEventListener("click", (e) => {
    if (e.target !== modal) return;
    const rect = modal.getBoundingClientRect();
    if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) modal.close();
  });
  if (modal.hasAttribute("data-retry")) {
    const error = document.querySelector("main .flash.error");
    if (error) modal.querySelector("form").before(error.cloneNode(true));
    modal.showModal();
  } else if (modal.id === "add-rule" && location.pathname.replace(/^\/app\//, "/") === "/rules" && new URLSearchParams(location.search).get("open") === "add") {
    modal.showModal();
  }
}

const bulk = document.getElementById("selection");
if (bulk) {
  const all = document.getElementById("all");
  const boxes = [...document.querySelectorAll('input[form="selection"]')];
  const limit = Number(bulk.dataset.limit);
  const sync = () => {
    const selected = boxes.filter((box) => box.checked);
    const count = selected.length;
    // Unreadable requests and writes allow only Deny in a bulk selection.
    const denyOnly = selected.some((box) => box.hasAttribute("data-deny-only"));
    if (all) {
      all.checked = count === boxes.length;
      all.indeterminate = count > 0 && !all.checked;
    }
    bulk.hidden = !count;
    document.querySelector('.feature [data-choice="once"]')?.classList.toggle("gold", !count);
    document.getElementById("total").textContent = count + " selected" +
      (count > limit ? " · Select up to " + limit : denyOnly ? " · Deny only" : "");
    for (const button of bulk.querySelectorAll('[name="decision"]')) {
      button.disabled = count > limit || (denyOnly && button.value === "allow_once");
    }
  };
  function selectAll(checked) {
    for (const box of boxes) box.checked = checked;
    sync();
  }
  all?.addEventListener("change", () => selectAll(all.checked));
  document.getElementById("clear").addEventListener("click", () => {
    selectAll(false);
    (all || boxes[0]).focus();
  });
  for (const box of boxes) box.addEventListener("change", sync);
  window.addEventListener("pageshow", sync);
  sync();
}

function closeOptions(restore) {
  const button = document.querySelector('[data-options][aria-expanded="true"]');
  if (!button) return;
  document.getElementById(button.getAttribute("aria-controls")).hidden = true;
  button.setAttribute("aria-expanded", "false");
  if (restore) button.focus();
}
document.addEventListener("click", (e) => {
  const button = e.target.closest("[data-options]");
  const open = button?.getAttribute("aria-expanded") === "false";
  closeOptions(false);
  if (!open) return;
  const choices = document.getElementById(button.getAttribute("aria-controls"));
  button.setAttribute("aria-expanded", "true");
  choices.hidden = false;
  choices.classList.remove("above");
  const rect = choices.getBoundingClientRect();
  choices.classList.toggle("above", rect.bottom > innerHeight && rect.top > rect.height + 50);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeOptions(true);
});

// the short message after an answer: the toast shows it and then goes away.
let toastTimer;
function showToast(message, duration = 3000) {
  const toast = document.getElementById("toast");
  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.className = "plain";
  dismiss.setAttribute("aria-label", "Dismiss notification");
  dismiss.textContent = "×";
  const hide = () => toast.replaceChildren();
  clearTimeout(toastTimer);
  dismiss.addEventListener("click", hide);
  toast.replaceChildren(message, dismiss);
  toastTimer = setTimeout(hide, duration);
}
const answered = document.querySelector("[data-toast]");
if (answered) {
  showToast(answered.textContent, 2500);
  answered.remove();
}
// each Copy button copies the text next to it.
for (const button of document.querySelectorAll("[data-copy]")) {
  button.addEventListener("click", async () => {
    const content = (button.closest(".copy-box") || button.closest("li").querySelector(".copy-box")).querySelector("code");
    try {
      await navigator.clipboard.writeText(button.dataset.copy || content.textContent);
      showToast("Copied");
    } catch {
      // The text can be inside a closed Manage panel. The owner must see what is selected.
      for (let panel = content.closest("details"); panel; panel = panel.parentElement.closest("details")) panel.open = true;
      const range = document.createRange();
      range.selectNodeContents(content);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      showToast("Use Copy to copy the selected text.");
    }
  });
}

// J and K focus the subject in a row or the Details link on the card. Enter opens the request.
// A, D and X act only on the approval that has the focus.
document.addEventListener("keydown", (e) => {
  if (!/^[1-7adjkx]$/i.test(e.key)) return;
  if (e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey || document.querySelector("dialog[open]") || document.body.classList.contains("drawer")) return;
  if (e.target.closest?.("input:not([type=checkbox]),select,textarea,[contenteditable]")) return;
  const key = e.key.toLowerCase();
  if (/^[1-7]$/.test(key)) {
    document.querySelectorAll(".side-nav a")[Number(key) - 1]?.click();
    return;
  }
  const current = document.activeElement?.closest("[data-request]");
  if (key === "j" || key === "k") {
    const requests = [...document.querySelectorAll("[data-request]")].filter((item) => item.querySelector(".details-link"));
    const at = requests.indexOf(current);
    const next = requests[at < 0 ? 0 : Math.min(requests.length - 1, Math.max(0, at + (key === "j" ? 1 : -1)))];
    if (!next) return;
    next.querySelector(".subject, .details-link").focus();
    next.scrollIntoView({ block: "nearest" });
  } else if (current && key === "x") {
    current.querySelector('input[name="request"]')?.click();
  } else if (current && (key === "a" || key === "d")) {
    current.querySelector(`[data-choice="${key === "a" ? "once" : "deny"}"]`)?.click();
  } else return;
  e.preventDefault();
});
// A disclosure keeps links in the normal tab order, including without JavaScript.
for (const menu of document.querySelectorAll(".svc-menu, .heading .connect")) {
  const trigger = menu.querySelector("summary");
  menu.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && menu.open) {
      menu.open = false;
      trigger.focus();
    }
  });
  const closeOutside = (event) => {
    if (menu.open && !menu.contains(event.target)) menu.open = false;
  };
  document.addEventListener("click", closeOutside);
  document.addEventListener("focusin", closeOutside);
  menu.addEventListener("click", (event) => {
    const link = event.target.closest("a[data-open]");
    const modal = link && document.getElementById(link.dataset.open);
    if (modal?.open) {
      menu.open = false;
      modal.addEventListener("close", () => trigger.focus(), { once: true });
    }
  });
}
if (location.hash === "#google-problems") document.getElementById("google-details")?.showModal?.();
