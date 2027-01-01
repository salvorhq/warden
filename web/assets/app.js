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
  // Reuse the versioned removal form and its current warning, including any resolved folder names.
  if (decision === "remove") {
    const row = document.getElementById(e.target.getAttribute("data-remove-row"));
    const removal = row?.querySelector("form[data-confirm]");
    if (removal) {
      e.preventDefault();
      removal.requestSubmit(removal.querySelector("button"));
    }
    return; // If the row is absent, the server shows the confirmation page.
  }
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
  accept.className = e.target.getAttribute("data-confirm-style") === "danger" ? "danger" : "quiet";
  accept.textContent = e.submitter?.textContent.trim() || "Confirm";
  confirmation.showModal();
});
// A scroll container clips an absolute panel. Place it next to its trigger in the viewport.
function placePanel(button, panel) {
  if (!panel.closest?.(".scroll, .preferences, .breakdown")) return;
  panel.classList.add("floating-panel");
  const rect = button.getBoundingClientRect();
  const width = panel.offsetWidth;
  const height = panel.offsetHeight;
  const below = rect.bottom + 6;
  const top = below + height > innerHeight - 8 ? rect.top - height - 6 : below;
  panel.style.left = Math.max(8, Math.min(rect.right - width, innerWidth - width - 8)) + "px";
  panel.style.top = Math.max(8, top) + "px";
  panel.style.bottom = "auto";
}
function repositionPanels() {
  if (activeInfo) placePanel(activeInfo.button, activeInfo.panel);
  for (const menu of document.querySelectorAll(".scroll details:is(.svc-menu,.overflow)[open]")) {
    placePanel(menu.querySelector("summary"), menu.querySelector(".svc-options,.overflow-panel"));
  }
}
window.addEventListener("resize", repositionPanels);
document.addEventListener("scroll", repositionPanels, true);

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
  placePanel(button, panel);
  activeInfo = { button, panel };
});
document.addEventListener("focusin", (e) => {
  if (activeInfo && e.target !== activeInfo.button && !activeInfo.panel.contains(e.target)) closeInfo(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  // In a dialog, the first Escape closes only the panel. The typed values stay.
  if (activeInfo?.button.closest?.("dialog[open]")) e.preventDefault();
  closeInfo(true);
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
  if (event.target.matches?.(".svc-menu[open]")) repositionPanels();
  const menu = event.target.closest("details.overflow[open]");
  if (!menu) return;
  const panel = menu.querySelector(".overflow-panel");
  panel.classList.remove("above");
  const rect = panel.getBoundingClientRect();
  panel.classList.toggle("above", rect.bottom > innerHeight && rect.top > rect.height + 50);
  placePanel(menu.querySelector("summary"), panel);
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
  const sync = () => {
    form.classList.toggle("changed", !field.selectedOptions[0]?.defaultSelected);
    // the color follows the choice at once. "Folders only", "No default" and "Inherited" are no decision and keep the first color.
    const explicit = ["ask", "allow", "deny"].includes(field.value);
    field.className = explicit ? "decision " + field.value : first;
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
      target.hidden = k === "email-all" || k === "whatsapp-all" || k === "granola-all" || k === "notion-all" || k === "gcal-all" || k === "gdrive-all" || k === "superlist-all" || k === "superlist-inbox" || k === "beeper-all";
      const option = kind.selectedOptions[0];
      const input = target.querySelector("input");
      if (input && option) input.placeholder = option.getAttribute("data-placeholder") || "";
    }
    if (op) {
      op.hidden = k === "vault";
      const select = op.querySelector("select");
      // Superlist has only some kinds of request. The server refuses the others.
      const superlist = k.startsWith("superlist-");
      for (const option of op.querySelectorAll?.("[data-not-superlist]") ?? []) {
        option.hidden = option.disabled = superlist;
        if (superlist && option.selected) select.value = "*";
      }
      if (k === "vault") select.value = "*";
    }
  };
  kind.addEventListener("change", sync);
  sync();
  // An email target has another phrase when the new rule also covers changes, as in the form that changes a rule.
  const phrased = [...document.querySelectorAll("#kind option[data-phrases]")].map((option) => [option, JSON.parse(option.getAttribute("data-phrases"))]);
  const name = () => {
    const key = `${kind.form.elements.namedItem("decision").value}|${kind.form.elements.namedItem("operation").value}`;
    for (const [option, phrases] of phrased) if (phrases[key]) option.textContent = phrases[key];
  };
  if (phrased.length) {
    kind.form.addEventListener("change", name);
    // The browser can bring back an earlier choice of the form.
    window.addEventListener("pageshow", name);
    name();
  }
  // The form holds an exact target, and shows its name. Another type needs a new value.
  const chosen = document.querySelector("#target-field [data-chosen]");
  if (chosen) kind.addEventListener("change", () => {
    chosen.type = "text";
    chosen.defaultValue = chosen.value = "";
    chosen.nextElementSibling.remove();
  }, { once: true });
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
  // An email rule has another target phrase when it also covers changes. A rule for a page or a list has another one when it
  // also covers the things inside.
  const update = () => {
    const kindField = form.elements.namedItem("kind");
    const vault = kindField ? kindField.value === "vault" : verb.hasAttribute("data-vault");
    const decision = form.elements.namedItem("decision").value;
    const operation = vault ? "*" : (form.elements.namedItem("operation")?.value || "*");
    // a calendar or Drive target uses its own verbs for the writes.
    const kind = kindField ? kindField.value : "";
    const source = kindField ? (kind.startsWith("gcal-") ? "gcal" : kind.startsWith("gdrive-") ? "gdrive" : kind.startsWith("superlist-") ? "superlist" : kind.startsWith("email-") ? "gmail" : kind === "label" ? "label" : kind.startsWith("beeper-") ? "beeper" : "") : verb.getAttribute("data-source") || "";
    const text = (source && !vault && verbs[`${decision}|${operation}|0|${source}`]) || verbs[`${decision}|${operation}|${vault ? 1 : 0}`];
    if (text) verb.textContent = text;
    // Read the phrases each time: loadRuleNames can replace them with the names from the service.
    const phrase = document.querySelector(".sentence .phrase[data-targets]");
    const target = phrase && JSON.parse(phrase.getAttribute("data-targets"))[`${decision}|${operation}`];
    if (target) phrase.textContent = target;
  };
  form.addEventListener("change", update);
  update();
}

// Capture the original server markup before localization and bulk selection change it.
const consolePath = location.pathname.replace(/^\/app\//, "/");
if (consolePath === "/" || consolePath === "/approvals") watchApprovals();

// show times in the browser's time zone. The server text stays as the fallback.
function localizeTimes(root) {
  for (const t of root.querySelectorAll("time[datetime]")) {
    const date = new Date(t.getAttribute("datetime"));
    if (Number.isNaN(date.getTime())) continue;
    const day = date.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
    // A search limit keeps its seconds and the UTC offset, because the owner approves the exact time.
    const exact = t.hasAttribute("data-exact");
    const local = day + ", " + date.toLocaleTimeString("en-US", { hour12: true, hour: "numeric", minute: "2-digit",
      ...(exact ? { second: "2-digit", timeZoneName: "longOffset", ...(date.getMilliseconds() ? { fractionalSecondDigits: 3 } : {}) } : {}) }).replace("GMT", "UTC");
    t.title = local;
    if (exact || t.hasAttribute("data-full")) t.textContent = local;
    else if (t.hasAttribute("data-clock")) {
      const prefix = date.toDateString() === new Date().toDateString() ? "" : date.toLocaleDateString(undefined, { day: "numeric", month: "short" }) + " ";
      t.textContent = prefix + date.toLocaleTimeString("en-US", { hour12: true, hour: "numeric", minute: "2-digit" });
    }
  }
}
localizeTimes(document);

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
    notion: ["notion", "Notion"], granola: ["granola", "Granola"], superlist: ["superlist", "Superlist"], label: ["vault", "Label"], beeper: ["beeper", "Beeper"],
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
    // A closed menu cannot take the focus back. Close it first and leave the focus on its button.
    const menu = opener.closest?.("details.overflow");
    if (menu) {
      menu.open = false;
      menu.querySelector("summary").focus();
    }
    modal.showModal();
  });
  modals.add(modal);
}
for (const row of document.querySelectorAll("tr.svc")) {
  const trigger = row.querySelector("button.svc-open[data-row-open]");
  if (!trigger) continue;
  const modal = document.getElementById(trigger.dataset.rowOpen);
  if (typeof modal?.showModal !== "function") continue;
  modals.add(modal);
  const open = () => {
    if (!modal.open) modal.showModal();
  };
  trigger.addEventListener("click", (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || (e.button != null && e.button !== 0)) return;
    open();
  });
  row.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || (e.button != null && e.button !== 0)) return;
    if (e.target?.closest?.("a, button, details, summary, input, select, textarea, label, .info-panel, .info-wrap, .svc-menu")) return;
    const selection = window.getSelection?.();
    if (selection && !selection.isCollapsed && selection.toString().trim()) return;
    open();
  });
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
    // The settings of an agent have their message in the dialog. Other forms have it on the page.
    const own = modal.querySelector?.(".flash.error");
    const error = own ? null : document.querySelector("main .flash.error");
    if (error) modal.querySelector("form").before(error.cloneNode(true));
    // The browser gives the focus back to this button when the dialog closes.
    if (own) document.querySelector(`[data-open="${modal.id}"]`)?.closest("details.overflow")?.querySelector("summary").focus();
    modal.showModal();
  } else if (modal.id === "add-rule" && location.pathname.replace(/^\/app\//, "/") === "/rules" && new URLSearchParams(location.search).get("open") === "add") {
    modal.showModal();
  }
}

if (location.pathname.replace(/^\/app\//, "/") === "/agents") {
  const url = new URL(location.href);
  if (url.searchParams.getAll("add").includes("1")) {
    const modal = document.getElementById("add-agent");
    if (!modal?.open && typeof modal?.showModal === "function") modal.showModal();
    url.searchParams.delete("add", "1");
    history.replaceState(history.state, "", url);
  }
}

function bindBulk(previous) {
  if (previous) window.removeEventListener("pageshow", previous);
  const bulk = document.getElementById("selection");
  if (!bulk) return;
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
  return sync;
}
let syncBulk = bindBulk();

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

function toastIcon(kind) {
  const shapes = {
    success: 'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0m5 0 3 3 5-6',
    info: 'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0M12 11v5m0-9v.25',
    warning: 'M10.3 4a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3ZM12 10v4m0 3v.25',
    error: 'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0M9 9l6 6m0-6-6 6',
    close: 'm6 6 12 12M6 18 18 6',
  };
  return `<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24"
    fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"
    stroke-linejoin="round"><path d="${shapes[kind]}"/></svg>`;
}

function toastContent(kind) {
  return `${toastIcon(kind)}<span></span>
    <button type="button" aria-label="Dismiss notification">${toastIcon('close')}</button>`;
}

function showToast(message, kind = 'success') {
  const stack = document.querySelector('.salvor-toasts');
  const origin = document.activeElement;
  const item = document.createElement('div');
  item.className = 'salvor-toast';
  item.dataset.kind = kind;
  item.innerHTML = toastContent(kind);
  const text = item.querySelector('span');
  const close = item.querySelector('button');
  text.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  text.setAttribute('aria-live', kind === 'error' ? 'assertive' : 'polite');

  let remaining = 4500;
  let started;
  let timer;
  function dismiss(event) {
    const returnFocus = event?.detail === 0 && document.activeElement === close;
    document.removeEventListener('visibilitychange', updateTimer);
    item.remove();
    clearTimeout(timer);
    if (returnFocus) (stack.querySelector('button') || origin)?.focus({ preventScroll: true });
  }
  function updateTimer() {
    if (!text.textContent || document.hidden || item.matches('[data-hover], :focus-within')) {
      if (timer !== undefined) {
        clearTimeout(timer);
        remaining -= performance.now() - started;
        timer = undefined;
      }
    } else if (timer === undefined) {
      started = performance.now();
      timer = setTimeout(dismiss, remaining);
    }
  }
  close.addEventListener('click', dismiss);
  function hover(event) {
    if (event.pointerType === 'touch') return;
    item.toggleAttribute('data-hover', event.type === 'pointerenter');
    updateTimer();
  }
  item.addEventListener('pointerenter', hover);
  item.addEventListener('pointerleave', hover);
  item.addEventListener('focusin', updateTimer);
  item.addEventListener('focusout', updateTimer);
  document.addEventListener('visibilitychange', updateTimer);

  // Keep the toast under the pointer or keyboard focus available.
  if (stack.childElementCount >= 3) {
    stack.querySelector(':scope > :not([data-hover], :focus-within) button').click();
  }
  stack.append(item);
  // Register the empty live region before changing its text.
  requestAnimationFrame(() => {
    if (!item.isConnected) return;
    text.textContent = message;
    updateTimer();
  });
}

// These results in APPROVAL_FLASH must survive a reload.
const persistentResults = new Set(['mixed', 'deny-rule', 'bulk-denied', 'bulk-partial', 'bulk-decided']);

function showFlash(messages) {
  const notices = document.querySelectorAll('[data-toast]');
  for (const el of notices) {
    showToast(el.textContent, el.dataset.toastKind || 'success');
    el.remove();
  }

  const url = new URL(window.location.href);
  let changed = false;
  for (const [key, values] of Object.entries(messages)) {
    const value = url.searchParams.get(key);
    if (value === null || (key === 'ok' && persistentResults.has(value))) continue;
    url.searchParams.delete(key);
    changed = true;
    if (!notices.length && Object.hasOwn(values, value)) showToast(...values[value]);
  }
  if (changed) history.replaceState(history.state, '', url);
}

const flashMessages = {
  ok: {
    created: ['The rule is saved.'],
    updated: ['The rule is changed.'],
    deleted: ['The rule is deleted.'],
    'drive-folder': ['The folder is allowed. Agents can use it and the folders inside it.'],
    'drive-full': ['Full Drive access is on.'],
    'beeper-accounts': ['The Beeper accounts are saved.'],
    'beeper-disconnected': ['Beeper is disconnected. Its Allow rules are deleted.'],
    'tool-changes': ['Saved. Strict works at once. Auto-accept works after warden service restart.'],
    approved: ['Approved once'],
    denied: ['Denied'],
    withdrawn: ['Approval withdrawn'],
    'agent-removed': ['The agent is removed. Its token does not work now.'],
  },
  notice: {
    revoked: ['Agent token revoked.', 'info'],
    'app-revoked': ['MCP app revoked.', 'info'],
  },
  added: { '1': ['Your new passkey is ready.'] },
  disconnected: {
    google: ['Google is disconnected.'],
    granola: ['Granola is disconnected.'],
    notion: ['Notion is disconnected.'],
    superlist: ['Superlist is disconnected.'],
  },
};

if (document.querySelector('.salvor-toasts')) showFlash(flashMessages);

// each Copy button copies the text next to it.
for (const button of document.querySelectorAll("[data-copy]")) {
  button.addEventListener("click", async () => {
    const content = (button.closest(".copy-box") || button.closest("tr, li").querySelector(".copy-box")).querySelector("code");
    try {
      await navigator.clipboard.writeText(button.dataset.copy || content.textContent);
      showToast("Copied", "success");
    } catch {
      // The text can be inside a closed Manage panel. The owner must see what is selected.
      for (let panel = content.closest("details"); panel; panel = panel.parentElement.closest("details")) panel.open = true;
      const range = document.createRange();
      range.selectNodeContents(content);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      showToast("Use Copy to copy the selected text.", "info");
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

if (consolePath === "/connections") {
  const openConnectFromHash = () => {
    if (!location.hash) return;
    const row = document.getElementById(location.hash.slice(1));
    if (!row?.matches("tr.svc")) return;
    // Only Connect is a direct child. Repair and Disconnect are inside the menu.
    const link = row.querySelector(".svc-actions > a[data-open]");
    if (!link) return;
    const modal = document.getElementById(link.dataset.open);
    if (typeof modal?.showModal !== "function" || modal.open) return;
    link.focus();
    modal.showModal();
  };
  openConnectFromHash();
  window.addEventListener("hashchange", openConnectFromHash);
}

// A reply updates text only. Keep the form values, focus and original version, including after a refused POST.
async function loadRuleNames() {
  const prefix = location.pathname.startsWith("/app/") ? "/app" : "";
  const response = await fetch(prefix + "/api/rules/names");
  if (!response.ok) return;
  const { names, folders } = await response.json();
  const list = document.getElementById("drive-folders");
  if (list) list.replaceChildren(...folders.map((name) => new Option(name, name)));

  // An open question must keep the words that the owner saw before opening it.
  if (confirmation?.open) await new Promise((resolve) => confirmation.addEventListener("close", resolve, { once: true }));
  for (const row of document.querySelectorAll("[data-name-key]")) {
    const label = own(names, row.dataset.nameKey);
    if (!label) continue;
    const form = row.querySelector("form[data-confirm]");
    if (form && form.elements.namedItem("version")?.value !== label.version) continue;
    if (form) form.dataset.confirm = label.question;
    if (row.matches(".lead")) {
      row.textContent = `Now: ${label.sentence}.`;
      const phrase = document.querySelector(".sentence .phrase");
      if (phrase) phrase.textContent = label.target;
      if (phrase && label.targets) {
        phrase.dataset.targets = JSON.stringify(label.targets);
        // The owner can have changed the form since the page opened.
        phrase.closest("form").dispatchEvent(new Event("change"));
      }
    } else if (row.matches(".rule-row")) {
      const scope = row.querySelector(".rule-scope");
      if (scope) scope.textContent = label.scope;
    } else {
      const folder = row.querySelector("[data-folder-name]");
      // Full Drive rows only need the question. Keep their access text and action labels.
      if (!folder || label.folder === undefined) continue;
      folder.textContent = label.folder;
    }
    if (form) {
      form.querySelector("button")?.setAttribute("aria-label", "Delete rule: " + label.sentence);
      row.querySelector("summary")?.setAttribute("aria-label", "More actions for " + label.sentence);
    }
  }
}

if (document.getElementById("custom-title") || document.querySelector(".lead[data-name-key]")) {
  // A slow or unavailable source leaves the server's fallback in place.
  loadRuleNames().catch(() => {});
}

// Keep the heading (including the sort control) and all other Dashboard panels in place.
function watchApprovals() {
  const dashboard = consolePath === "/";
  const anchor = dashboard ? "main > .overview" : "main > .heading:has(> #approval-order)";
  const cards = "main > .panel.feature, main > .health";
  const regions = dashboard ? cards : cards + ", main > .queue, main > #selection, main > section.card, main > .decisions";
  const nav = 'body.signed-in nav.side-nav a[href="/approvals"]';

  function snapshot(page) {
    const fragment = dashboard && page !== document;
    const link = fragment ? page.querySelector("main[data-pending]") :
      page.querySelector(nav) ?? page.querySelector('body.signed-in nav.side-nav a[href="/app/approvals"]');
    const edge = page.querySelector(fragment ? "main > .health" : anchor);
    if (!link || !edge) return;
    if (fragment) {
      // Only a full Dashboard load checks integration health.
      const integrations = document.querySelector("main > .health > a + a");
      if (integrations) edge.append(integrations.cloneNode(true));
    }
    const nodes = [...page.querySelectorAll(regions)];
    if (!dashboard && !page.querySelector(cards)) return;
    const badge = link.querySelector(".badge");
    const signature = nodes.map(node => {
      const copy = node.cloneNode(true);
      for (const time of copy.querySelectorAll("time[datetime]:not([data-full])")) time.textContent = "";
      return copy.outerHTML;
    }).join("");
    const order = page.getElementById("approval-order");
    return { link, edge, nodes, badge, signature, order };
  }

  const live = snapshot(document);
  if (!live) return;
  let pending;
  let submitting;
  document.addEventListener("submit", event => {
    // The confirmation handler cancels the first submit. Only the real submit navigates.
    if (!event.defaultPrevented) submitting = {};
  });
  window.addEventListener("pageshow", () => { submitting = undefined; });
  window.navigation?.addEventListener("navigate", ({ signal }) => {
    if (!submitting) return;
    submitting.signal = signal;
    signal.addEventListener("abort", () => {
      if (submitting?.signal === signal) submitting = undefined;
    }, { once: true });
  });
  // Without a navigation signal, resume on a new gesture, never on a timer during a slow POST.
  function newGesture(event) {
    if (!event.repeat && !submitting?.signal) submitting = undefined;
  }

  const inside = target => live.nodes.some(node => node.contains(target));
  const hovering = new Set();
  const pressed = new Set();
  const hoverIdle = 3000;
  const guardDuration = 850;
  let lastMove;
  let hoverTimer;
  let lastPointerType;
  let pointerX, pointerY;
  let still = false;
  let keyboardReleased = false;
  let guardUntil = 0;

  function rememberPointer(event) {
    lastPointerType = event.pointerType;
    pointerX = event.clientX;
    pointerY = event.clientY;
  }
  function cssHover() {
    return lastPointerType !== "touch" && window.matchMedia("(hover: hover)").matches &&
      live.nodes.some(node => node.matches(":hover"));
  }
  function pointerOverLive(wasOverCard = false) {
    if (lastPointerType === "touch") return false;
    if (pointerX != null) return inside(document.elementFromPoint(pointerX, pointerY));
    // After a reload, a stationary mouse can be over the card before :hover matches.
    if (!lastPointerType && window.matchMedia("(hover: hover)").matches) return true;
    return wasOverCard || cssHover();
  }
  function endStill() {
    if (!still) return;
    still = false;
    guardUntil = performance.now() + guardDuration;
  }
  function releaseKeyboard() {
    // A key or assistive click does not move the mouse.
    if (!still || keyboardReleased) return;
    keyboardReleased = true;
    guardUntil = performance.now() + guardDuration;
  }
  document.addEventListener("keydown", event => {
    newGesture(event);
    if (!event.repeat) releaseKeyboard();
    else if (still && !keyboardReleased && event.key === "Enter" && event.target.type === "submit" && inside(event.target)) {
      // Repeated Enter would otherwise produce the same click as assistive activation.
      event.preventDefault();
    }
  }, true);
  function leavePage() {
    hovering.clear();
    lastMove = undefined;
    // Blur and tab changes do not move the mouse or reveal its position after a reload.
    if (still && pointerX == null && !pointerOverLive()) endStill();
  }
  window.addEventListener("blur", leavePage);
  window.addEventListener("pagehide", leavePage);

  function leaveRegion(event) {
    hovering.delete(event.pointerId);
    if (!hovering.size) lastMove = undefined;
    if (pending && !pressed.size) setTimeout(apply, 0);
  }
  document.addEventListener("pointerover", event => {
    rememberPointer(event);
    if (lastPointerType === "touch" || !inside(event.target)) return;
    hovering.add(event.pointerId);
    // A replacement can cause pointerover without any movement.
    lastMove ??= performance.now();
  }, true);
  document.addEventListener("pointerout", event => {
    if (event.relatedTarget && inside(event.relatedTarget)) return;
    // A layout change can move a region away from a still pointer. Only window exit releases it.
    if (!event.relatedTarget) {
      pointerX = pointerY = undefined;
      endStill();
    }
    if (!event.relatedTarget || hovering.has(event.pointerId) || inside(event.target)) leaveRegion(event);
  }, true);
  document.addEventListener("pointerdown", event => {
    newGesture(event);
    rememberPointer(event);
    if (lastPointerType === "touch") endStill();
    pressed.add(event.pointerId);
  }, true);
  function release(event) {
    // Let the browser dispatch the click on the original control before a deferred swap.
    if (pressed.delete(event.pointerId) && pending) setTimeout(apply, 0);
  }
  document.addEventListener("pointerup", release, true);
  document.addEventListener("pointercancel", event => {
    pointerX = pointerY = undefined;
    endStill();
    leaveRegion(event);
    release(event);
  }, true);
  document.addEventListener("pointermove", event => {
    const overCard = inside(event.target);
    // WebKit can fire pointermove on scroll. The first position alone cannot prove movement.
    if (!overCard) still = false;
    else if (pointerX != null && (event.clientX !== pointerX || event.clientY !== pointerY)) endStill();
    rememberPointer(event);
    if (lastPointerType !== "touch") {
      if (overCard) {
        hovering.add(event.pointerId);
        lastMove = performance.now();
      } else if (hovering.has(event.pointerId)) leaveRegion(event);
    }
    // A mouse released outside the window can return without a pointerup here.
    if (!event.buttons && pressed.size) release(event);
  }, true);

  function guard(event) {
    const mouseClick = event.type === "click" && (event.pointerType === "mouse" || event.detail > 0);
    if (performance.now() >= guardUntil && (!still || (keyboardReleased && !mouseClick))) return;
    if (!inside(event.target)) return;
    if (event.type === "click") {
      if (event.target.closest("button, input")?.type !== "submit") return;
      // A click without a pointer can arrive without a keydown. Never release on a mouse click.
      if (event.detail === 0 && !event.pointerType) releaseKeyboard();
    }
    if (event.type === "submit" && event.target === confirmedForm) return;
    event.preventDefault();
    event.stopPropagation();
  }
  document.addEventListener("click", guard, true);
  document.addEventListener("submit", guard, true);

  function apply() {
    clearTimeout(hoverTimer);
    if (!pending || document.hidden || submitting || pressed.size) return;
    const selection = window.getSelection();
    const selected = node => selection && !selection.isCollapsed && selection.containsNode(node, true);
    const badgeChanged = pending.badge?.outerHTML !== live.badge?.outerHTML;
    const keepBadge = badgeChanged && live.badge && selected(live.badge);
    if (badgeChanged && !keepBadge) {
      live.badge?.remove();
      live.badge = pending.badge;
      if (live.badge) live.link.append(live.badge);
    }
    if (pending.signature !== live.signature) {
      const overCard = hovering.size > 0 || cssHover();
      if (overCard) {
        // With no pointer event, start the idle period when we first observe :hover.
        lastMove ??= performance.now();
        const remaining = lastMove + hoverIdle - performance.now();
        if (remaining > 0) {
          hoverTimer = setTimeout(apply, Math.ceil(remaining));
          return;
        }
      }
      if (inside(document.activeElement) || live.order?.contains(document.activeElement) || live.nodes.some(selected) ||
          document.querySelector('dialog[open], details[open], [data-options][aria-expanded="true"], input[form="selection"]:checked')) return;
      for (const node of live.nodes) node.remove();
      live.nodes = pending.nodes;
      live.signature = pending.signature;
      if (dashboard) live.edge.before(...live.nodes);
      else live.edge.after(...live.nodes);
      for (const node of live.nodes) localizeTimes(node);
      if (!dashboard) syncBulk = bindBulk(syncBulk);
      if (live.order && pending.order) {
        live.order.replaceChildren(...pending.order.childNodes);
        const field = live.order.querySelector("[data-autosubmit]");
        field?.addEventListener("change", () => field.form.requestSubmit());
      }
      // Check the new layout. A card can appear under a mouse even after an empty queue.
      still = pointerOverLive(overCard);
      keyboardReleased = false;
      guardUntil = performance.now() + guardDuration;
    }
    if (!keepBadge) pending = undefined;
  }

  const interval = 2500;
  let delay = interval;
  let timer;
  let fetching = false;
  let resume = false;
  let stopped = false;
  function schedule() {
    if (!stopped && !document.hidden) timer = setTimeout(refresh, delay);
  }
  async function refresh() {
    if (stopped || fetching || document.hidden) return;
    apply(); // A deferred update can proceed even if the next request fails.
    fetching = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      // Resolve against either / or /app/. Approvals keeps its sort and recent decisions.
      const target = new URL(dashboard ? "approvals/pending" : location.href, location.href);
      const response = await fetch(target.href, {
        method: "GET", cache: "no-store", redirect: "manual", mode: "same-origin", signal: controller.signal,
      });
      const url = new URL(response.url || target.href, location.href);
      // Only a 200 from the requested path can supply content. Manual redirects include status 0.
      if (response.type === "opaqueredirect" || response.redirected || url.origin !== location.origin || url.pathname !== target.pathname) {
        stopped = true;
        return;
      }
      if (response.status === 408 || response.status === 429 || response.status >= 500) throw new Error("Server unavailable");
      if (response.status !== 200) {
        stopped = true;
        return;
      }
      const page = new DOMParser().parseFromString(await response.text(), "text/html");
      const result = snapshot(page);
      if (!result) {
        stopped = true;
        return;
      }
      if (document.hidden || resume) return;
      pending = result;
      delay = interval;
      apply();
    } catch {
      delay = Math.min(delay * 2, 20000);
    } finally {
      clearTimeout(timeout);
      fetching = false;
      if (stopped) {
        clearTimeout(hoverTimer);
        pending = undefined;
        document.removeEventListener("visibilitychange", visibility);
      } else if (resume) {
        resume = false;
        refresh();
      } else schedule();
    }
  }
  function visibility() {
    clearTimeout(timer);
    if (document.hidden) {
      clearTimeout(hoverTimer);
      pending = undefined;
      leavePage();
      return;
    }
    // A request from before the tab was hidden may still be in flight.
    if (fetching) resume = true;
    else refresh();
  }
  document.addEventListener("visibilitychange", visibility);
  schedule();
}

// The page with a pairing code asks for the state of its session. It shows the iPhone when it waits for the owner.
const pairing = document.querySelector("[data-pairing]");
if (pairing) {
  let shown = "open";
  const check = async () => {
    try {
      const response = await fetch(pairing.dataset.pairing, { cache: "no-store" });
      // The owner signed out. The page then stops.
      if (response.redirected) return;
      if (!response.ok) throw new Error("no state");
      const state = new DOMParser().parseFromString(await response.text(), "text/html").querySelector("main[data-pairing-state]");
      const status = state.dataset.pairingState;
      if (status !== "open" && status !== "awaiting_confirm") return void location.assign("/devices");
      if (status !== shown) {
        shown = status;
        pairing.replaceChildren(...state.childNodes);
        pairing.querySelector("h2")?.scrollIntoView({ block: "nearest" });
      }
    } catch { /* The next check, or the link on the page, gets the state. */ }
    setTimeout(check, 2000);
  };
  setTimeout(check, 2000);
}
