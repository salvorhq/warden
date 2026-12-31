import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OwnerSummary } from "../src/application/connector.js";
import { approvalsPage } from "../src/web/pages/approvals.js";

const script = readFileSync(new URL("../web/assets/app.js", import.meta.url), "utf8");

// Run the shipped script with only the DOM methods each control uses.
function events() {
  const handlers = new Map<string, Array<(event: object) => void>>();
  return {
    addEventListener(type: string, handler: (event: object) => void) {
      if (!handlers.has(type)) handlers.set(type, []);
      handlers.get(type)!.push(handler);
    },
    removeEventListener(type: string, handler: (event: object) => void) {
      handlers.set(type, (handlers.get(type) ?? []).filter(item => item !== handler));
    },
    fire(type: string, event = {}) {
      for (const handler of handlers.get(type) ?? []) handler(event);
    },
  };
}

function load(ids: Record<string, object>, selectors: Record<string, object[]>, search = "", pathname = "/rules", hash = "") {
  const document = {
    ...events(),
    getElementById: (id: string) => ids[id] ?? null,
    querySelectorAll: (selector: string) => selectors[selector] ?? [],
    querySelector: (selector: string) => selectors[selector]?.[0] ?? null,
  };
  const window = events();
  const location = new URL(pathname + search + hash, "https://box.example");
  const history = { state: { page: 2 }, replaceState: vi.fn() };
  runInNewContext(script, { document, window, innerHeight: 600, location, history, URL, URLSearchParams });
  return { document, window, location, history };
}

it("closes More filters on an outside click or focus change and returns focus on Escape inside the menu", () => {
  const field = { closest: () => null };
  const summary = { focus: vi.fn() };
  const menu = { open: true, contains: (target: object) => target === field, querySelector: (selector: string) => selector === "summary" ? summary : null };
  const { document } = load({}, { ".more-filters": [menu] });
  document.fire("click", { target: field });
  expect(menu.open).toBe(true);
  document.fire("click", { target: { closest: () => null } });
  expect(menu.open).toBe(false);
  menu.open = true;
  document.fire("focusin", { target: field });
  expect(menu.open).toBe(true);
  document.fire("focusin", { target: {} });
  expect(menu.open).toBe(false);
  expect(summary.focus).not.toHaveBeenCalled();
  menu.open = true;
  Object.assign(document, { activeElement: field });
  document.fire("keydown", { key: "Escape" });
  expect(menu.open).toBe(false);
  expect(summary.focus).toHaveBeenCalledOnce();
});

function queue(limit: number) {
  const all = { ...events(), checked: false, indeterminate: false, focus: vi.fn() };
  const clear = events();
  const total = { textContent: "" };
  const allow = { value: "allow_once", disabled: false };
  const deny = { value: "deny", disabled: false };
  const selection = { hidden: true, dataset: { limit: String(limit) },
    querySelectorAll: (selector: string) => selector === '[name="decision"]' ? [allow, deny] : [] };
  const box = (denyOnly: boolean) => ({ ...events(), checked: false, hasAttribute: (name: string) => denyOnly && name === "data-deny-only" });
  const normal = box(false);
  const unreadable = box(true);
  const hero = { classList: { toggle: vi.fn() } };
  const { window } = load({ all, clear, total, selection }, { 'input[form="selection"]': [normal, unreadable], '.feature [data-choice="once"]': [hero] });
  return { hero, all, clear, total, selection, allow, deny, normal, unreadable, window };
}

it("selects all, restricts a mixed selection to Deny and clears the bulk bar", () => {
  const q = queue(2);
  expect(q.selection.hidden).toBe(true);
  q.all.checked = true;
  q.all.fire("change");
  expect([q.normal.checked, q.unreadable.checked, q.selection.hidden]).toEqual([true, true, false]);
  expect(q.total.textContent).toBe("2 selected · Deny only");
  expect([q.allow.disabled, q.deny.disabled]).toEqual([true, false]);
  q.unreadable.checked = false;
  q.unreadable.fire("change");
  expect([q.all.checked, q.all.indeterminate, q.allow.disabled]).toEqual([false, true, false]);
  expect(q.total.textContent).toBe("1 selected");
  expect(q.hero.classList.toggle).not.toHaveBeenCalled();
  q.clear.fire("click");
  expect([q.normal.checked, q.all.indeterminate, q.selection.hidden]).toEqual([false, false, true]);
  expect(q.all.focus).toHaveBeenCalledOnce();
  expect(q.hero.classList.toggle).not.toHaveBeenCalled();
});

it.each(["create", "update", "move", "comment", "delete"])("disables bulk Allow once for a selected Notion %s", (op) => {
  const request: OwnerSummary = {
    id: "req_write", agent: "codex", approval_mode: "owner", question: "Change Notion", purpose: "Revise the plan", task_id: null,
    created_at: "2026-10-14T00:00:00Z", expires_at: "2026-10-15T00:00:00Z", operation: { op, args: {} },
    items: [{ resource: "notion:page:abc", description: "Plan", reason: "ask", state: "pending", count: null }],
  };
  const page = approvalsPage([request], Date.parse(request.created_at), [], "csrf", 2).html;
  const checkbox = /<input [^>]*form="selection"[^>]*>/.exec(page)![0];
  const q = queue(2);
  q.normal.hasAttribute = (name) => checkbox.includes(` ${name}`);
  q.normal.checked = true;
  q.normal.fire("change");
  expect([q.allow.disabled, q.deny.disabled]).toEqual([true, false]);
  expect(q.total.textContent).toBe("1 selected · Deny only");
});

it("checks the bulk limit again when the browser restores the page", () => {
  const q = queue(1);
  q.normal.checked = q.unreadable.checked = true;
  q.window.fire("pageshow");
  expect(q.total.textContent).toBe("2 selected · Select up to 1");
  expect([q.allow.disabled, q.deny.disabled]).toEqual([true, true]);
  q.all.checked = false;
  q.all.fire("change");
  expect([q.normal.checked, q.unreadable.checked, q.selection.hidden]).toEqual([false, false, true]);
});

it("opens the split menu above the button, closes on outside click and restores focus on Escape", () => {
  const expanded = '[data-options][aria-expanded="true"]';
  const selectors: Record<string, object[]> = {};
  const button = {
    focus: vi.fn(),
    closest: (selector: string) => selector === "[data-options]" ? button : null,
    getAttribute: (name: string) => name === "aria-controls" ? "choices" : String(!!selectors[expanded]?.length),
    setAttribute(name: string, value: string) {
      if (name === "aria-expanded") selectors[expanded] = value === "true" ? [button] : [];
    },
  };
  const choices = { hidden: true, classList: { remove: vi.fn(), toggle: vi.fn() },
    getBoundingClientRect: () => ({ top: 550, bottom: 650, height: 100 }) };
  const { document } = load({ choices }, selectors);
  document.fire("click", { target: button });
  expect(choices.hidden).toBe(false);
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(choices.classList.toggle).toHaveBeenCalledWith("above", true);
  document.fire("click", { target: { closest: () => null } });
  expect(choices.hidden).toBe(true);
  expect(button.focus).not.toHaveBeenCalled();
  document.fire("click", { target: button });
  document.fire("keydown", { key: "Escape" });
  expect(choices.hidden).toBe(true);
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(button.focus).toHaveBeenCalledOnce();
});

it("a default rule takes the color of the new choice at once", () => {
  const field = { value: "ask", className: "decision ask", selectedOptions: [{ defaultSelected: true }], getAttribute: () => null };
  const form = { ...events(), elements: { namedItem: () => field }, classList: { toggle: vi.fn() } };
  load({}, { ".default-cell": [form] });
  Object.assign(field, { value: "deny", selectedOptions: [{ defaultSelected: false }] });
  form.fire("change");
  expect(field.className).toBe("decision deny");
  expect(form.classList.toggle).toHaveBeenLastCalledWith("changed", true);
});

describe("the client picker (review m4)", () => {
  const CLIENTS = { codex: { suggestion: "codex", name: "Codex" }, cursor: { suggestion: "cursor", name: "Cursor" } };
  function picker(first: keyof typeof CLIENTS, name: string, id: string, retry: boolean) {
    const fields = { name: { value: name }, id: { value: id } };
    let radio: { value: string; dataset: object } = { value: first, dataset: CLIENTS[first] };
    const setup = { ...events(), form: { elements: { namedItem: (key: "name" | "id") => fields[key] } }, querySelector: () => radio, closest: () => ({ dataset: retry ? { retry: "" } : {} }) };
    load({ setup }, {});
    return { values: () => [fields.name.value, fields.id.value], choose: (key: keyof typeof CLIENTS) => { radio = { value: key, dataset: CLIENTS[key] }; setup.fire("change"); } };
  }

  it("fills a new form, and follows the client", () => {
    const p = picker("codex", "", "", false);
    expect(p.values()).toEqual(["Codex", "codex"]);
    p.choose("cursor");
    expect(p.values()).toEqual(["Cursor", "cursor"]);
  });

  it("after a form error, a suggested value follows the client and a value of the owner stays", () => {
    const suggested = picker("codex", "Codex", "codex", true);
    suggested.choose("cursor");
    expect(suggested.values()).toEqual(["Cursor", "cursor"]);
    const own = picker("codex", "My laptop", "laptop", true);
    own.choose("cursor");
    expect(own.values()).toEqual(["My laptop", "laptop"]);
    // An empty name after the error is the choice of the owner.
    expect(picker("codex", "", "codex", true).values()).toEqual(["", "codex"]);
  });
});

it.each(["add-agent", "add-rule", "connect-gmail"])("opens %s and closes it on dismiss or a backdrop click", (id) => {
  const opener = { ...events(), dataset: { open: id } };
  const dismiss = events();
  const modal = {
    ...events(), id, showModal: vi.fn(), close: vi.fn(), hasAttribute: () => false,
    querySelectorAll: (selector: string) => selector === "[data-dismiss]" ? [dismiss] : [],
    getBoundingClientRect: () => ({ left: 20, right: 200, top: 20, bottom: 300 }),
  };
  load({ [id]: modal }, { "[data-open]": [opener] }, "?open=add");
  expect(modal.showModal).toHaveBeenCalledTimes(id === "add-rule" ? 1 : 0);
  if (id === "add-rule") dismiss.fire("click");
  opener.fire("click", { preventDefault: vi.fn() });
  expect(modal.showModal).toHaveBeenCalledTimes(id === "add-rule" ? 2 : 1);
  modal.close.mockClear();
  modal.fire("click", { target: modal, clientX: 100, clientY: 100 });
  expect(modal.close).not.toHaveBeenCalled();
  dismiss.fire("click");
  expect(modal.close).toHaveBeenCalledOnce();
  opener.fire("click", { preventDefault: vi.fn() });
  modal.fire("click", { target: modal, clientX: 10, clientY: 100 });
  expect(modal.close).toHaveBeenCalledTimes(2);
});

describe("Integrations links", () => {
  const row = (link: object | null) => ({
    matches: (selector: string) => selector === "tr.svc",
    querySelector: (selector: string) => selector === ".svc-actions > a[data-open]" ? link : null,
  });

  it("focuses Connect before it opens the dialog on load or a hash change", () => {
    const link = { dataset: { open: "connect-google-drive" }, focus: vi.fn() };
    const modal = { open: false, showModal: vi.fn(() => { modal.open = true; }) };
    const ids = { "google-drive": row(link), "connect-google-drive": modal };
    const { window, location } = load(ids, {}, "", "/connections", "#google-drive");
    expect(link.focus).toHaveBeenCalledBefore(modal.showModal);
    window.fire("hashchange");
    expect(modal.showModal).toHaveBeenCalledOnce();
    expect(link.focus).toHaveBeenCalledOnce();

    modal.open = false;
    location.hash = "";
    window.fire("hashchange");
    expect(modal.showModal).toHaveBeenCalledOnce();
    location.hash = "#google-drive";
    window.fire("hashchange");
    expect(modal.showModal).toHaveBeenCalledTimes(2);
    expect(link.focus).toHaveBeenCalledTimes(2);
  });

  it("leaves rows without a direct Connect link or a usable dialog alone", () => {
    const focus = vi.fn();
    const ids = {
      gmail: row(null), whatsapp: row(null),
      granola: row({ dataset: { open: "connect-granola" }, focus }),
      notion: row({ dataset: { open: "connect-notion" }, focus }),
      "connect-notion": { matches: () => false },
    };
    const { window, location } = load(ids, {}, "", "/connections", "#gmail");
    for (const hash of ["#whatsapp", "#granola", "#notion", "#connect-notion", "#unknown"]) {
      location.hash = hash;
      window.fire("hashchange");
    }
    expect(focus).not.toHaveBeenCalled();
  });

  it("keeps the Google problem link on the account details dialog", () => {
    const details = { showModal: vi.fn() };
    load({ "google-details": details, "google-problems": { matches: () => false } }, {}, "", "/connections", "#google-problems");
    expect(details.showModal).toHaveBeenCalledOnce();
  });
});

it.each(["metaKey", "ctrlKey"])("leaves a [data-open] click with %s to the browser", (key) => {
  const opener = { ...events(), dataset: { open: "add-rule" } };
  const modal = { ...events(), id: "add-rule", showModal: vi.fn(), hasAttribute: () => false, querySelectorAll: () => [] };
  load({ "add-rule": modal }, { "[data-open]": [opener] });
  const preventDefault = vi.fn();
  opener.fire("click", { [key]: true, preventDefault });
  expect(preventDefault).not.toHaveBeenCalled();
  expect(modal.showModal).not.toHaveBeenCalled();
});

it("opens info on a button click, closes outside and restores focus on Escape", () => {
  const panel = { hidden: true, classList: { remove: vi.fn(), toggle: vi.fn() },
    getBoundingClientRect: () => ({ top: 100, bottom: 200, height: 100 }) };
  const button = {
    closest: (name: string) => name === ".info-button" ? button : null,
    getAttribute: () => "help", setAttribute: vi.fn(), focus: vi.fn(),
  };
  const { document } = load({ help: panel }, {});
  const click = () => document.fire("click", { target: button });
  click();
  expect(panel.hidden).toBe(false);
  expect(button.setAttribute).toHaveBeenLastCalledWith("aria-expanded", "true");
  document.fire("click", { target: { closest: () => null } });
  expect(panel.hidden).toBe(true);
  click();
  document.fire("keydown", { key: "Escape" });
  expect(button.setAttribute).toHaveBeenLastCalledWith("aria-expanded", "false");
  expect(button.focus).toHaveBeenCalledOnce();
  expect(panel.hidden).toBe(true);
});

it("cancels or confirms the original form with its submitter exactly once", () => {
  const accept = { ...events(), className: "gold" }, cancel = { ...events(), closest: () => null }, message = { textContent: "" };
  const confirmation = {
    ...events(), showModal: vi.fn(), close: () => confirmation.fire("close"), contains: (target: object) => target === cancel,
    querySelector: (key: string) => key === "[data-accept]" ? accept : key === "[data-cancel]" ? cancel : message,
  };
  const menu = { open: true, contains: (target: object) => target === submitter };
  const { document } = load({ confirmation }, { "details.overflow[open]": [menu] });
  const submitter = { textContent: "Revoke" };
  const preventDefault = vi.fn();
  const form = {
    elements: { namedItem: () => null },
    getAttribute: (name: string) => ({ "data-confirm": "Revoke <agent>?", "data-confirm-style": "danger" })[name] ?? null,
    fields: [] as Array<{ type?: string; name?: string; value?: string }>,
    append(field: { type?: string; name?: string; value?: string; remove?: () => void }) { form.fields.push(field); field.remove = () => { form.fields.splice(form.fields.indexOf(field), 1); }; },
    requestSubmit: vi.fn(() => { sent.push(form.fields.map(({ type, name, value }) => [type, name, value])); submit(); }),
  };
  const sent: unknown[] = [];
  Object.assign(document, { createElement: () => ({}) });
  function submit() { document.fire("submit", { target: form, submitter, preventDefault }); }
  submit();
  expect(message.textContent).toBe("Revoke <agent>?");
  expect(accept.className).toBe("danger");
  cancel.fire("click");
  document.fire("focusin", { target: submitter });
  document.fire("click", { target: cancel });
  expect(menu.open).toBe(true);
  expect(form.requestSubmit).not.toHaveBeenCalled();
  submit();
  accept.fire("click");
  expect(confirmation.showModal).toHaveBeenCalledTimes(2);
  expect(preventDefault).toHaveBeenCalledTimes(2);
  expect(form.requestSubmit).toHaveBeenCalledExactlyOnceWith(submitter);
  // The field goes with the confirmed submit only. A page from the back button asks again.
  expect(sent).toEqual([[["hidden", "confirmed", "1"]]]);
  expect(form.fields).toEqual([]);
  const rotate = { ...form, getAttribute: (name: string) => name === "data-confirm" ? "Make a new token?" : null };
  document.fire("submit", { target: rotate, submitter: { textContent: "New token" }, preventDefault });
  expect(accept.className).toBe("quiet");
  expect(script).not.toMatch(/\b(?:confirm|alert)\s*\(/);
});

it("uses the saved rule's removal form when the owner chooses No default", () => {
  const button = {};
  const removal = { requestSubmit: vi.fn(), querySelector: () => button };
  const row = { querySelector: (key: string) => key === "form[data-confirm]" ? removal : null };
  const { document } = load({ "saved-default-5": row }, {});
  const preventDefault = vi.fn();
  const target = { elements: { namedItem: () => ({ value: "remove" }) },
    getAttribute: (key: string) => key === "data-remove-row" ? "saved-default-5" : null };
  document.fire("submit", { target, preventDefault });
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(removal.requestSubmit).toHaveBeenCalledExactlyOnceWith(button);
});

it("opens the rule form on the app alias only for open=add", () => {
  const opener = { ...events(), dataset: { open: "add-rule" } };
  const modal = { ...events(), id: "add-rule", showModal: vi.fn(), hasAttribute: () => false, querySelectorAll: () => [] };
  const visit = (path: string, search: string) => load({ "add-rule": modal }, { "[data-open]": [opener] }, search, path);
  visit("/app/rules", "?open=edit");
  visit("/other/rules", "?open=add");
  expect(modal.showModal).not.toHaveBeenCalled();
  visit("/app/rules", "?open=add");
  expect(modal.showModal).toHaveBeenCalledOnce();
});

describe("the Dashboard link to Add agent", () => {
  it("opens once without an opener and replaces the current history entry", () => {
    const modal = { showModal: vi.fn() };
    const { history } = load({ "add-agent": modal }, {}, "?add=1", "/agents");
    expect(modal.showModal).toHaveBeenCalledOnce();
    expect(history.replaceState).toHaveBeenCalledExactlyOnceWith(history.state, "", new URL("https://box.example/agents"));
    const url = history.replaceState.mock.calls[0]![2];
    load({ "add-agent": modal }, {}, url.search, url.pathname);
    expect(modal.showModal).toHaveBeenCalledOnce();
  });

  it("keeps the app prefix, other values and the hash", () => {
    const modal = { showModal: vi.fn() };
    const { history } = load({ "add-agent": modal }, {}, "?sort=name&add=1&add=2&limit=5#list", "/app/agents");
    expect(modal.showModal).toHaveBeenCalledOnce();
    expect(history.replaceState).toHaveBeenCalledExactlyOnceWith(history.state, "", new URL("https://box.example/app/agents?sort=name&add=2&limit=5#list"));
  });

  it("does not open the dialog twice after a form error", () => {
    const opener = { ...events(), dataset: { open: "add-agent" } };
    const modal = {
      ...events(), id: "add-agent", open: false, querySelectorAll: () => [],
      hasAttribute: (name: string) => name === "data-retry",
      showModal: vi.fn(() => { modal.open = true; }),
    };
    const { history } = load({ "add-agent": modal }, { "[data-open]": [opener] }, "?add=1", "/agents");
    expect(modal.showModal).toHaveBeenCalledOnce();
    expect(history.replaceState).toHaveBeenCalledExactlyOnceWith(history.state, "", new URL("https://box.example/agents"));
  });

  it("clears add=1 even if the dialog or showModal is absent", () => {
    const cases: Record<string, object>[] = [{}, { "add-agent": {} }];
    for (const ids of cases) {
      const { history } = load(ids, {}, "?add=1", "/agents");
      expect(history.replaceState).toHaveBeenCalledExactlyOnceWith(history.state, "", new URL("https://box.example/agents"));
    }
  });

  it.each([["/agents", "?add=0"], ["/agents", "?add=01"], ["/app/agents", "?add=true"], ["/other/agents", "?add=1"]])(
    "ignores %s%s", (path, search) => {
      const modal = { showModal: vi.fn() };
      const { history } = load({ "add-agent": modal }, {}, search, path);
      expect(modal.showModal).not.toHaveBeenCalled();
      expect(history.replaceState).not.toHaveBeenCalled();
    },
  );
});

it("closes row actions on Escape or exit and restores focus on Escape", () => {
  const summary = { focus: vi.fn() };
  const menu = { open: true, contains: (target: object) => target === summary, querySelector: () => summary };
  const { document } = load({}, { "details.overflow[open]": [menu] });
  document.fire("focusin", { target: summary });
  expect(menu.open).toBe(true);
  document.fire("keydown", { key: "Escape" });
  expect(menu.open).toBe(false);
  expect(summary.focus).toHaveBeenCalledOnce();
  menu.open = true;
  document.fire("focusin", { target: {} });
  expect(menu.open).toBe(false);
});

it("uses the browser time zone and AM or PM for full dates and tooltips", () => {
  const date = new Date(2026, 6, 1, 15, 20);
  const time = { getAttribute: () => date.toISOString(), hasAttribute: (name: string) => name === "data-full", title: "", textContent: "" };
  const relative = { ...time, hasAttribute: () => false, textContent: "1h ago" };
  load({}, { "time[datetime]": [time, relative] });
  expect(time.textContent).toContain("3:20 PM");
  expect(relative.title).toBe(time.textContent);
  expect(relative.textContent).toBe("1h ago");
});

it.each([[59, 0, /3:20:59\sPM UTC/], [59, 250, /3:20:59\.250\sPM UTC/], [0, 0, /3:20:00\sPM UTC/]])("keeps the exact time of a search limit: %s s, %s ms", (seconds, ms, shown) => {
  const date = new Date(2026, 6, 1, 15, 20, seconds, ms);
  const time = { getAttribute: () => date.toISOString(), hasAttribute: (name: string) => name === "data-exact", title: "", textContent: "" };
  load({}, { "time[datetime]": [time] });
  expect(time.textContent).toMatch(shown);
  expect(time.title).toBe(time.textContent);
});

describe("Salvor Toast", () => {
  afterEach(() => { vi.useRealTimers(); });

  function visit(path: string, notice?: { textContent: string; dataset: { toastKind?: string }; remove(): void }) {
    vi.useFakeTimers();
    const location = new URL(path, "https://box.example");
    const history = { state: { page: 2 }, replaceState: vi.fn() };
    const frames: Array<() => void> = [];
    const items: ReturnType<typeof createElement>[] = [];
    function createElement() {
      const text = { textContent: "", setAttribute: vi.fn() };
      const close = { ...events(), focus: vi.fn(), click: () => close.fire("click", { detail: 0 }) };
      const item = {
        ...events(), text, close, dataset: { kind: "" }, innerHTML: "", hover: false,
        get isConnected(): boolean { return items.includes(item); },
        querySelector: (selector: string) => selector === "span" ? text : close,
        matches: () => item.hover || document.activeElement === close,
        toggleAttribute: (_: string, on: boolean) => { item.hover = on; },
        remove: () => { items.splice(items.indexOf(item), 1); },
      };
      return item;
    }
    const stack = {
      get childElementCount() { return items.length; },
      append: (item: ReturnType<typeof createElement>) => items.push(item),
      querySelector: (selector: string) => selector === "button" ? items[0]?.close : items.find(item => !item.matches())?.close,
    };
    const document = Object.assign(new EventTarget(), {
      hidden: false, activeElement: null as object | null, createElement,
      getElementById: () => null,
      querySelector: (selector: string) => selector === ".salvor-toasts" ? stack : null,
      querySelectorAll: (selector: string) => selector === "[data-toast]" && notice ? [notice] : [],
    });
    const removed = vi.spyOn(document, "removeEventListener");
    const frame = () => frames.splice(0).forEach(callback => callback());
    runInNewContext(script, {
      document, location, window: { ...events(), location }, history, URL, URLSearchParams, performance, setTimeout, clearTimeout,
      requestAnimationFrame: (callback: () => void) => frames.push(callback),
    });
    return { items, history, document, frame, removed };
  }

  it("uses the server text once, preserves state, filters and hash, then starts the timer after the first frame", () => {
    const notice = { textContent: "Saved.", dataset: { toastKind: "info" }, remove: vi.fn() };
    const { items, history, frame, removed } = visit("/settings?connector=notion&ok=tool-changes&sort=oldest&limit=5#tool-changes", notice);
    expect(notice.remove).toHaveBeenCalledOnce();
    expect(items).toHaveLength(1);
    expect(history.replaceState).toHaveBeenCalledExactlyOnceWith(history.state, "", new URL("https://box.example/settings?connector=notion&sort=oldest&limit=5#tool-changes"));
    const item = items[0]!;
    expect(item.dataset.kind).toBe("info");
    expect(item.innerHTML).toContain('aria-label="Dismiss notification"');
    expect(item.innerHTML).not.toMatch(/<script|\sstyle=/);
    expect(item.text.setAttribute).toHaveBeenCalledWith("role", "status");
    expect(item.text.setAttribute).toHaveBeenCalledWith("aria-live", "polite");
    vi.advanceTimersByTime(5000);
    expect(item.text.textContent).toBe("");
    frame();
    expect(item.text.textContent).toBe("Saved.");
    vi.advanceTimersByTime(4499);
    expect(items).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(items).toHaveLength(0);
    expect(removed).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
  });

  it.each([
    ["ok=created", "The rule is saved.", "success"],
    ["ok=denied", "Denied", "success"],
    ["notice=revoked", "Agent token revoked.", "info"],
    ["notice=app-revoked", "MCP app revoked.", "info"],
    ["added=1", "Your new passkey is ready.", "success"],
    ["disconnected=google", "Google is disconnected.", "success"],
    ["disconnected=granola", "Granola is disconnected.", "success"],
    ["disconnected=notion", "Notion is disconnected.", "success"],
  ])("recognizes %s without a server notice", (query, text, kind) => {
    const { items, frame, history } = visit("/rules?" + query);
    frame();
    expect(items.map(item => [item.text.textContent, item.dataset.kind])).toEqual([[text, kind]]);
    expect(history.replaceState.mock.calls[0]![2].href).toBe("https://box.example/rules");
  });

  it("cleans unknown values without a toast, including inherited names and values for other keys", () => {
    const { items, history } = visit("/rules?ok=bogus&notice=constructor&added=created&disconnected=__proto__&limit=10");
    expect(items).toHaveLength(0);
    expect(history.replaceState.mock.calls[0]![2].search).toBe("?limit=10");
  });

  it.each(["mixed", "deny-rule", "bulk-denied", "bulk-partial", "bulk-decided"])("leaves ok=%s intact on reload", ok => {
    const { items, history } = visit("/approvals?ok=" + ok);
    expect(items).toHaveLength(0);
    expect(history.replaceState).not.toHaveBeenCalled();
  });

  it.each([0, 1])("only a keyboard dismissal moves focus (click detail %i)", detail => {
    const { items, document, frame } = visit("/?ok=approved&notice=revoked");
    frame();
    const first = items[0]!;
    document.activeElement = first.close;
    first.close.fire("click", { detail });
    expect(items).toHaveLength(1);
    expect(items[0]!.close.focus).toHaveBeenCalledTimes(detail === 0 ? 1 : 0);
    vi.advanceTimersByTime(4500);
    expect(items).toHaveLength(0);
  });

  it("ignores touch hover and counts only visible time", () => {
    const { document, items, frame } = visit("/rules?ok=updated");
    frame();
    items[0]!.fire("pointerenter", { type: "pointerenter", pointerType: "touch" });
    vi.advanceTimersByTime(1000);
    document.hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(6000);
    document.hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(3499);
    expect(items).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(items).toHaveLength(0);
  });

  it("evicts the oldest toast before its frame when four confirmations arrive together", () => {
    const { items, frame } = visit("/?ok=approved&notice=revoked&added=1&disconnected=google");
    frame();
    expect(items.map(item => item.text.textContent)).toEqual(["Agent token revoked.", "Your new passkey is ready.", "Google is disconnected."]);
    expect(vi.getTimerCount()).toBe(3);
  });
});

describe("live approvals", () => {
  afterEach(() => { vi.useRealTimers(); });
  const tick = (ms = 2500) => vi.advanceTimersByTimeAsync(ms);
  const cards = "main > .panel.feature, main > .health";
  const regions = cards + ", main > .queue, main > #selection, main > section.card, main > .decisions";

  // Capture handlers run before the confirmation and other document handlers.
  function documentEvents() {
    const capture = events(), bubble = events();
    return {
      ...bubble,
      addEventListener(type: string, handler: (event: object) => void, useCapture = false) {
        (useCapture ? capture : bubble).addEventListener(type, handler);
      },
      fire(type: string, fields = {}) {
        const event = {
          type, defaultPrevented: false, stopPropagation: vi.fn(),
          preventDefault() { this.defaultPrevented = true; }, ...fields,
        };
        capture.fire(type, event);
        if (!event.stopPropagation.mock.calls.length) bubble.fire(type, event);
        return event;
      },
    };
  }

  // The parser supplies the direct children of main and the sidebar link for each reply.
  function page(path: string, count = 0, undelivered = false, setup = true) {
    const dashboard = path === "/" || path === "/app/";
    const box = () => ({ ...events(), checked: false, indeterminate: false, focus: vi.fn(), hasAttribute: () => false });
    const boxes = Array.from({ length: dashboard ? 0 : count }, box);
    const all = box(), clear = events(), total = { textContent: "" };
    const selection = { dataset: { limit: "10" }, hidden: true, querySelectorAll: () => [] };
    const sort = { ...events(), value: "oldest", form: { requestSubmit: vi.fn() } };
    const order = {
      childNodes: count ? [sort] : [],
      replaceChildren(...fields: typeof sort[]) { this.childNodes = fields; },
      contains(target: unknown) { return this.childNodes.some(field => field === target); },
      querySelector: (key: string) => key === "[data-autosubmit]" ? order.childNodes[0] : null,
    };
    const controls = { all, clear, total, selection };
    function panel(name: string) {
      const time = {
        datetime: "2026-07-01T12:15:00Z", title: "", textContent: "1m ago",
        getAttribute() { return this.datetime; }, hasAttribute: () => false,
      };
      return {
        name, time, controls, boxes, hovered: false, children: new Set<object>(),
        matches(selector: string) { return selector === ":hover" && this.hovered; },
        markup: name,
        get outerHTML() { return this.markup + time.datetime + time.textContent + time.title; },
        querySelectorAll: (s: string) => s.startsWith("time[datetime]") && name === "hero" ? [time] : [],
        cloneNode() {
          const copy = panel(name);
          copy.markup = this.markup;
          Object.assign(copy.time, time);
          return copy;
        },
        contains(target: object) { return target === this || target === this.time || this.children.has(target); },
        remove() { nodes.splice(nodes.indexOf(this), 1); },
      };
    }
    const nodes = [
      ...(count ? [panel("hero")] : setup ? [panel("empty")] : []),
      ...(!dashboard && count > 1 ? [panel("queue")] : []),
      ...(!dashboard && count ? [panel("bulk")] : []),
      ...(undelivered ? [panel("undelivered")] : []),
    ];
    function insert(...parts: typeof nodes) {
      for (const part of parts) {
        part.remove = () => { nodes.splice(nodes.indexOf(part), 1); };
        nodes.push(part);
      }
    }
    const edge = { before: vi.fn(insert), after: vi.fn(insert) };
    const health = { append: vi.fn() };
    const integrations = { cloneNode: vi.fn(() => "integration count") };
    const link = {
      badge: count ? { outerHTML: String(count), remove() { link.badge = null; } } : null,
      querySelector: (s: string) => s === ".badge" ? link.badge : null,
      append(badge: { outerHTML: string; remove(): void }) {
        badge.remove = () => { link.badge = null; };
        link.badge = badge;
      },
    };
    const open = new Set<string>();
    const accept = events(), cancel = events();
    const confirmation = {
      ...events(), showModal: vi.fn(), close: () => confirmation.fire("close"),
      querySelector: (key: string) => key === "[data-accept]" ? accept : key === "[data-cancel]" ? cancel : {},
    };
    const document = {
      ...documentEvents(), hidden: false, activeElement: null as object | null, signedIn: true,
      body: { classList: { contains: () => false } },
      elementFromPoint: vi.fn((_x: number, _y: number): object | null => null),
      createElement: () => ({ remove: vi.fn() }),
      getElementById(id: keyof typeof controls | "confirmation" | "approval-order") {
        if (id === "approval-order") return dashboard ? null : order;
        if (id === "confirmation") return confirmation;
        return nodes.find(n => n.name === "bulk")?.controls[id] ?? null;
      },
      querySelectorAll(s: string) {
        if (s === regions) return nodes;
        if (s === cards) return nodes.filter(n => n.name === "hero" || n.name === "empty");
        if (s === "time[datetime]") return nodes.flatMap(n => n.querySelectorAll(s));
        if (s === "[data-autosubmit]") return dashboard ? [] : order.childNodes;
        if (s === 'input[form="selection"]') return nodes.find(n => n.name === "bulk")?.boxes ?? [];
        return [];
      },
      querySelector(s: string) {
        if (s === "main[data-pending]") return this.signedIn ? link : null;
        if (s === "main > .health") return health;
        if (s === "main > .health > a + a") return integrations;
        if (s === 'body.signed-in nav.side-nav a[href="/approvals"]') return this.signedIn ? link : null;
        if (s === (dashboard ? "main > .overview" : "main > .heading:has(> #approval-order)")) return edge;
        if (s.split(", ").some(part => open.has(part))) return {};
        if (s.includes('input[form="selection"]:checked') && this.querySelectorAll('input[form="selection"]').some(b => "checked" in b && b.checked)) return {};
        return this.querySelectorAll(s)[0] ?? null;
      },
    };
    return { document, nodes, edge, health, link, sort, order, controls, boxes, open, confirmation, accept, cancel, names: () => nodes.map(n => n.name) };
  }

  function visit(path = "/approvals", count = 0, setup = true) {
    vi.useFakeTimers();
    const location = new URL(path, "https://box.example");
    const live = page(location.pathname, count, false, setup);
    const selection = { isCollapsed: true, containsNode: (node: object) => live.nodes.includes(node as typeof live.nodes[number]) };
    const window = {
      ...events(), navigation: events(), getSelection: () => selection,
      matchMedia: (query: string) => ({ matches: query === "(hover: hover)" }),
    };
    let next = page(location.pathname, count, false, setup);
    const response = { status: 200, redirected: false, url: location.href, text: async () => "reply" };
    if (location.pathname === "/" || location.pathname === "/app/") response.url = location.origin + location.pathname + "approvals/pending";
    const fetch = vi.fn(async (_url: string, _options: RequestInit) => response);
    class DOMParser {
      parseFromString(text: string, type: string) {
        if (text !== "reply" || type !== "text/html") throw new Error("Unexpected parser input");
        return next.document;
      }
    }
    runInNewContext(script, { document: live.document, window, location, fetch, DOMParser, URL, setTimeout, clearTimeout, performance, AbortController });
    function reply(count: number, undelivered = false, setupDone = true) {
      next = page(location.pathname, count, undelivered, setupDone);
      return next;
    }
    function hide(hidden: boolean) {
      live.document.hidden = hidden;
      live.document.fire("visibilitychange");
    }
    return { ...live, window, selection, fetch, response, reply, hide };
  }

  function mouseInSidebar(p: ReturnType<typeof visit>) {
    p.document.fire("pointermove", { target: p.link, pointerId: 1, pointerType: "mouse", clientX: 20, clientY: 40 });
    p.document.elementFromPoint.mockReturnValue(p.link);
  }

  it("adds the queue, keeps the sort and rebinds the bulk controls, then removes the delivered approval", async () => {
    const p = visit("/approvals?sort=oldest");
    const next = p.reply(2);
    await tick();
    expect(p.fetch).toHaveBeenCalledWith("https://box.example/approvals?sort=oldest", expect.objectContaining({
      method: "GET", cache: "no-store", redirect: "manual", mode: "same-origin",
    }));
    expect(p.names()).toEqual(["hero", "queue", "bulk"]);
    expect(p.link.badge?.outerHTML).toBe("2");
    expect(p.nodes[0]!.time.title).toMatch(/AM|PM/);
    expect(p.order.childNodes).toEqual([next.sort]);
    expect(next.sort.value).toBe("oldest");
    next.sort.fire("change");
    expect(next.sort.form.requestSubmit).toHaveBeenCalledOnce();
    const { all, clear, total } = next.controls;
    all.checked = true;
    all.fire("change");
    expect(next.boxes.every(b => b.checked)).toBe(true);
    next.boxes[0]!.checked = false;
    next.boxes[0]!.fire("change");
    expect(total.textContent).toBe("1 selected");
    clear.fire("click");
    expect(next.controls.selection.hidden).toBe(true);
    expect(all.focus).toHaveBeenCalledOnce();
    p.reply(0, true);
    await tick();
    expect(p.names()).toEqual(["empty", "undelivered"]);
    expect(p.link.badge).toBeNull();
    p.reply(0);
    await tick();
    expect(p.names()).toEqual(["empty"]);
    expect(p.order.childNodes).toHaveLength(0);
  });

  it.each(["/", "/app/"])("polls only pending approvals under %s and keeps the integration count", async path => {
    const p = visit(path);
    const next = p.reply(1);
    await tick();
    expect(p.fetch).toHaveBeenCalledWith(`https://box.example${path}approvals/pending`, expect.objectContaining({ cache: "no-store", redirect: "manual" }));
    expect(next.health.append).toHaveBeenCalledWith("integration count");
    expect(p.names()).toEqual(["hero"]);
  });

  it("rejects a full Dashboard response to a pending request", async () => {
    const p = visit("/");
    p.response.url = "https://box.example/";
    p.reply(1);
    await tick(5000);
    expect(p.fetch).toHaveBeenCalledOnce();
    expect(p.link.badge).toBeNull();
    expect(p.edge.before).not.toHaveBeenCalled();
  });

  it.each([true, false])("updates only the Dashboard card and badge with setup complete = %s", async setup => {
    const p = visit("/", 0, setup);
    expect(p.names()).toEqual(setup ? ["empty"] : []);
    p.reply(1);
    await tick();
    expect(p.names()).toEqual(["hero"]);
    expect(p.link.badge?.outerHTML).toBe("1");
    p.reply(0);
    await tick();
    expect(p.names()).toEqual(["empty"]);
    expect(p.link.badge).toBeNull();
    expect(p.edge.before).toHaveBeenCalledTimes(2);
  });

  it("ignores relative time text and local changes but retains datetime in the signature", async () => {
    const p = visit("/approvals", 1);
    const first = p.nodes[0];
    await tick();
    p.reply(1).nodes[0]!.time.textContent = "2m ago";
    await tick();
    expect(p.nodes[0]).toBe(first);
    expect(p.edge.after).not.toHaveBeenCalled();
    p.reply(1).nodes[0]!.time.datetime = "2026-07-02T12:15:00Z";
    await tick();
    expect(p.edge.after).toHaveBeenCalledOnce();
  });

  it.each(["/", "/approvals"])("keeps the original request under the pointer on %s until window exit", async path => {
    const p = visit(path, 1);
    const target = p.nodes[0]!.time;
    p.document.fire("pointerover", { target, pointerId: 1, pointerType: "mouse" });
    const next = p.reply(2);
    next.nodes[0]!.time.datetime = "2026-07-02T12:15:00Z";
    await tick();
    expect(p.link.badge?.outerHTML).toBe("2");
    p.document.fire("pointerout", { target, pointerId: 1, relatedTarget: p.nodes.at(-1) });
    await tick(0);
    expect(p.nodes[0]!.time).toBe(target);
    p.document.fire("pointerout", { target: p.nodes.at(-1), pointerId: 1, relatedTarget: null });
    await tick(0);
    expect(p.nodes[0]).toBe(next.nodes[0]);
    expect(p.fetch).toHaveBeenCalledOnce();
  });

  it.each([false, true])("protects Allow once when only the rendered request ID changes (hosted = %s)", async hosted => {
    const p = visit();
    mouseInSidebar(p);
    function render(id: string) {
      const request: OwnerSummary = {
        id, agent: "codex", approval_mode: "owner", question: "Read a page", purpose: "Review", task_id: null,
        created_at: "2026-07-01T12:15:00Z", expires_at: "2026-07-02T12:15:00Z", operation: { op: "read", args: {} },
        items: [{ resource: "notion:page:abc", description: "Plan", reason: "ask", state: "pending", count: null }],
      };
      const html = approvalsPage([request], Date.parse(request.created_at), [], "csrf", 10, "newest", [], hosted).html;
      const card = p.reply(1).nodes[0]!;
      card.markup = /<section class="panel feature"[^>]*>.*?<\/section>/s.exec(html)![0];
      expect(card.markup).toContain(`<form method="post" action="/approvals/${id}"`);
      expect(card.markup).toMatch(/<button [^>]*data-choice="once"[^>]*value="allow_once"/);
    }
    render("req_A");
    await tick();
    await tick(850);
    const target = p.nodes[0]!;
    p.document.fire("pointerover", { target, pointerId: 1, pointerType: "mouse" });
    render("req_Z");
    await tick();
    expect(p.nodes[0]!.markup).toContain('action="/approvals/req_A"');
    expect(decision(p).click().defaultPrevented).toBe(false);
    p.document.fire("pointerout", { target, pointerId: 1, relatedTarget: p.link });
    await tick(0);
    expect(p.nodes[0]!.markup).toContain('action="/approvals/req_Z"');
    expect(decision(p).click().defaultPrevented).toBe(true);
  });

  it("checks :hover even without a pointerover event and applies on exit to the sidebar", async () => {
    const p = visit("/approvals", 2);
    const queue = p.nodes[1]!;
    queue.hovered = true;
    p.reply(0);
    await tick();
    expect(p.nodes[1]).toBe(queue);
    queue.hovered = false;
    p.document.fire("pointerout", { target: queue, relatedTarget: p.link, pointerId: 1 });
    await tick(0);
    expect(p.names()).toEqual(["empty"]);
  });

  it.each(["/", "/approvals"])("removes the old card after 3 seconds under a still mouse on %s", async path => {
    const p = visit(path, 1);
    const card = p.nodes[0]!;
    card.hovered = true;
    p.document.fire("pointermove", { target: card.time, pointerId: 1, pointerType: "mouse" });
    p.reply(0);
    await tick(2999);
    expect(p.link.badge).toBeNull();
    expect(p.nodes[0]).toBe(card);
    await tick(1);
    expect(p.names()).toEqual(["empty"]);
    expect(p.fetch).toHaveBeenCalledOnce();
  });

  it("resets the idle time on movement but not on a poll", async () => {
    const p = visit("/approvals", 1);
    const mouse = { target: p.nodes[0], pointerId: 1, pointerType: "mouse" };
    p.document.fire("pointerover", mouse);
    p.reply(0);
    await tick(2800);
    p.document.fire("pointermove", mouse);
    await tick(2999);
    expect(p.nodes[0]).toBe(mouse.target);
    await tick(1);
    expect(p.names()).toEqual(["empty"]);
    expect(p.fetch).toHaveBeenCalledTimes(2);
  });

  it("waits for a press to end even after the mouse is idle", async () => {
    const p = visit("/approvals", 1);
    const mouse = { target: p.nodes[0], pointerId: 1, pointerType: "mouse" };
    p.document.fire("pointerover", mouse);
    p.reply(0);
    await tick(2800);
    p.document.fire("pointerdown", mouse);
    await tick(500);
    expect(p.nodes[0]).toBe(mouse.target);
    p.document.fire("pointerup", mouse);
    await tick(0);
    expect(p.names()).toEqual(["empty"]);
  });

  it.each(["/", "/approvals"])("blocks a still mouse after a reload without pointer events or :hover on %s", async path => {
    const p = visit(path, 1);
    await tick(6000);
    const next = p.reply(2);
    next.nodes[0]!.markup = "req_B";
    await tick(1500);
    // The next poll gets fresh markup without the localized time title.
    p.reply(2).nodes[0]!.markup = "req_B";
    await tick(3000);
    expect(p.nodes[0]).toBe(next.nodes[0]);
    const action = decision(p);
    const mouse = { pointerId: 1, pointerType: "mouse", target: action.target, clientX: 500, clientY: 300 };
    p.document.fire("pointerdown", mouse);
    p.document.fire("pointerup", mouse);
    expect(action.click(1, "mouse").defaultPrevented).toBe(true);
    expect(action.submit().defaultPrevented).toBe(true);
    p.document.fire("pointermove", { ...mouse, clientX: 502 });
    await tick(849);
    expect(action.click(1, "mouse").defaultPrevented).toBe(true);
    await tick(1);
    expect(action.click(1, "mouse").defaultPrevented).toBe(false);
    expect(action.submit().defaultPrevented).toBe(false);
  });

  it.each(["blur", "hidden"])("keeps an unknown mouse position blocked through %s after a swap", async mode => {
    const p = visit("/approvals", 1);
    const next = p.reply(2);
    await tick(3500);
    expect(p.nodes[0]).toBe(next.nodes[0]);
    if (mode === "hidden") {
      p.hide(true);
      p.reply(2);
      p.hide(false);
    } else p.window.fire("blur");
    await tick(1000);
    expect(decision(p).click(1, "mouse").defaultPrevented).toBe(true);
  });

  it("allows a fast click when the first move after a swap starts outside the card", async () => {
    const p = visit();
    p.reply(1);
    await tick(4000);
    const action = decision(p);
    const mouse = { pointerId: 1, pointerType: "mouse" };
    p.document.fire("pointermove", { ...mouse, target: p.link, clientX: 20, clientY: 40 });
    await tick(200);
    p.document.fire("pointermove", { ...mouse, target: action.target, clientX: 500, clientY: 300 });
    expect(action.click(1, "mouse").defaultPrevented).toBe(false);
  });

  it.each(["/", "/approvals"])("allows a fast first click from outside the new card on %s", async path => {
    const p = visit(path);
    const mouse = { pointerId: 1, pointerType: "mouse" };
    p.document.fire("pointermove", { ...mouse, target: p.link, clientX: 20, clientY: 40 });
    p.document.elementFromPoint.mockReturnValue(p.link);
    const next = p.reply(1);
    await tick(4000);
    expect(p.nodes[0]).toBe(next.nodes[0]);
    const action = decision(p);
    const button = { ...mouse, target: action.target, clientX: 500, clientY: 300 };
    p.document.fire("pointerover", button);
    p.document.fire("pointermove", button);
    await tick(400);
    p.document.fire("pointerdown", button);
    p.document.fire("pointerup", button);
    expect(action.click(1, "mouse").defaultPrevented).toBe(false);
    expect(action.submit().defaultPrevented).toBe(false);
  });

  it.each([true, false])("uses only live :hover without coordinates (over new card = %s)", async overCard => {
    const p = visit();
    p.document.fire("pointerover", { target: p.link, pointerId: 1, pointerType: "mouse" });
    p.open.add(":hover");
    p.reply(1).nodes[0]!.hovered = overCard;
    await tick(4000);
    expect(decision(p).click().defaultPrevented).toBe(overCard);
  });

  it("discards the last mouse position when the mouse leaves the window before a swap", async () => {
    const p = visit();
    const mouse = { pointerId: 1, pointerType: "mouse", clientX: 500, clientY: 300, target: p.edge };
    p.document.fire("pointermove", mouse);
    p.document.fire("pointerout", { ...mouse, relatedTarget: null });
    p.document.elementFromPoint.mockImplementation(() => p.nodes[0]!.time);
    p.reply(1);
    await tick(4000);
    const action = decision(p);
    p.document.fire("pointermove", { ...mouse, target: action.target });
    expect(action.click(1, "mouse").defaultPrevented).toBe(false);
  });

  it.each(["blur", "hidden"])("keeps a known mouse position blocked through %s after a swap", async mode => {
    const p = visit("/approvals", 1);
    const mouse = { pointerId: 1, pointerType: "mouse", clientX: 500, clientY: 300 };
    p.document.fire("pointermove", { ...mouse, target: p.nodes[0] });
    p.document.elementFromPoint.mockImplementation(() => p.nodes[0]!.time);
    const next = p.reply(2);
    await tick(4000);
    expect(p.nodes[0]).toBe(next.nodes[0]);
    if (mode === "hidden") {
      p.hide(true);
      p.reply(2);
      p.hide(false);
    } else p.window.fire("blur");
    await tick(1000);
    const action = decision(p);
    p.document.fire("pointerdown", { ...mouse, target: action.target });
    p.document.fire("pointerup", { ...mouse, target: action.target });
    expect(action.click(1, "mouse").defaultPrevented).toBe(true);
  });

  it.each(["move", "exit", "blur", "pagehide", "hidden"])("guards a swap without coordinates until 850 ms after %s", async end => {
    const p = visit("/approvals", 1);
    const mouse = { pointerId: 1, pointerType: "mouse" };
    p.document.fire("pointerover", { ...mouse, target: p.nodes[0] });
    const next = p.reply(2);
    await tick(4000);
    const target = next.nodes[0]!;
    expect(p.nodes[0]).toBe(target);
    // The browser can report a new target after a swap without mouse movement.
    p.document.fire("pointerover", { ...mouse, target });
    const action = decision(p);
    p.document.fire("pointerdown", { ...mouse, target });
    p.document.fire("pointerup", { ...mouse, target });
    expect(action.click().defaultPrevented).toBe(true);
    expect(action.submit().defaultPrevented).toBe(true);
    if (end === "move") {
      p.document.fire("pointermove", { ...mouse, target, clientX: 500, clientY: 300 });
      await tick(850);
      expect(action.click(1, "mouse").defaultPrevented).toBe(true);
      p.document.fire("pointermove", { ...mouse, target, clientX: 501, clientY: 300 });
    } else if (end === "exit") p.document.fire("pointerout", { ...mouse, target, relatedTarget: null });
    else if (end === "hidden") {
      p.hide(true);
      // Return fresh server markup, not the live nodes with localized time titles.
      p.reply(2);
      p.hide(false);
    } else p.window.fire(end);
    await tick(849);
    expect(p.nodes[0]).toBe(target);
    expect(action.click().defaultPrevented).toBe(true);
    await tick(1);
    expect(action.click().defaultPrevented).toBe(false);
    expect(action.submit().defaultPrevented).toBe(false);
  });

  it("limits :hover without a pointer event and guards the replacement until movement", async () => {
    const p = visit("/approvals", 1);
    p.nodes[0]!.hovered = true;
    const next = p.reply(2);
    await tick(6500);
    expect(p.nodes[0]).toBe(next.nodes[0]);
    const action = decision(p);
    expect(action.click().defaultPrevented).toBe(true);
    p.document.fire("pointermove", { target: p.link, pointerType: "mouse", pointerId: 1 });
    await tick(850);
    expect(action.click().defaultPrevented).toBe(false);
  });

  describe.each(["/", "/approvals"])("after a swap under a still mouse on %s", path => {
    it.each([0, 1])("checks the mouse guard after a vertical change of %i px", async dy => {
      const p = visit(path, 1);
      const mouse = { pointerId: 1, pointerType: "mouse", clientX: 500, clientY: 300 };
      p.document.fire("pointermove", { ...mouse, target: p.nodes[0] });
      p.document.elementFromPoint.mockImplementation(() => p.nodes[0]!.time);
      const next = p.reply(1);
      next.nodes[0]!.markup = "new request";
      await tick(4000);
      expect(p.nodes[0]).toBe(next.nodes[0]);
      const action = decision(p);
      // WebKit can fire pointermove on scroll with the same client coordinates.
      const button = { ...mouse, target: action.target, clientY: mouse.clientY + dy };
      p.document.fire("pointermove", button);
      await tick(849);
      expect(action.click(1, "mouse").defaultPrevented).toBe(true);
      await tick(1);
      p.document.fire("pointerdown", button);
      p.document.fire("pointerup", button);
      expect(action.click(1, "mouse").defaultPrevented).toBe(dy === 0);
      expect(action.submit().defaultPrevented).toBe(dy === 0);
    });

    it.each(["Shift", "Tab", "a", "Escape"])("blocks mouse clicks after %s but permits keyboard activation", async key => {
      const p = visit(path, 1);
      const mouse = { pointerId: 1, pointerType: "mouse", clientX: 500, clientY: 300 };
      p.document.fire("pointermove", { ...mouse, target: p.nodes[0] });
      p.document.elementFromPoint.mockImplementation(() => p.nodes[0]!.time);
      const next = p.reply(1);
      next.nodes[0]!.markup = "new request";
      await tick(4000);
      expect(p.nodes[0]).toBe(next.nodes[0]);
      const action = decision(p);
      p.document.fire("keydown", { key, target: p.document.body, repeat: false });
      await tick(900);
      p.document.fire("pointerdown", { ...mouse, target: action.target });
      p.document.fire("pointerup", { ...mouse, target: action.target });
      expect(action.click(1, "mouse").defaultPrevented).toBe(true);
      expect(action.click(0, "mouse").defaultPrevented).toBe(true);
      expect(action.click(1).defaultPrevented).toBe(true);
      p.document.fire("keydown", { key: "Enter", target: action.target, repeat: false });
      expect(action.click(0).defaultPrevented).toBe(false);
      expect(action.submit().defaultPrevented).toBe(false);
    });

    it.each(["Enter", "Space", "touch", "assistive click"])("allows %s after the full guard interval", async input => {
      const p = visit(path, 1);
      p.document.fire("pointerover", { target: p.nodes[0], pointerId: 1, pointerType: "mouse" });
      const next = p.reply(2);
      next.nodes[0]!.markup = "new request";
      await tick(3200);
      expect(p.nodes[0]).toBe(next.nodes[0]);
      const action = decision(p);
      function activate() {
        if (input === "Enter" || input === "Space") {
          p.document.activeElement = action.target;
          p.document.fire("keydown", { target: action.target, key: input === "Enter" ? "Enter" : " ", repeat: false });
        } else if (input === "touch") {
          const touch = { target: action.target, pointerId: 2, pointerType: "touch" };
          p.document.fire("pointerdown", touch);
          p.document.fire("pointerup", touch);
          return action.click(1, "touch");
        }
        return action.click(0);
      }
      expect(activate().defaultPrevented).toBe(true);
      await tick(849);
      expect(activate().defaultPrevented).toBe(true);
      await tick(1);
      expect(activate().defaultPrevented).toBe(false);
      expect(action.submit().defaultPrevented).toBe(false);
    });
  });

  it("starts the guard on Tab even when Enter is the first click", async () => {
    const p = visit("/approvals", 1);
    p.document.fire("pointerover", { target: p.nodes[0], pointerId: 1, pointerType: "mouse" });
    const next = p.reply(2);
    await tick(4000);
    expect(p.nodes[0]).toBe(next.nodes[0]);
    const action = decision(p);
    p.document.fire("keydown", { key: "Tab", repeat: false });
    p.document.activeElement = action.target;
    await tick(850);
    p.document.fire("keydown", { key: "Enter", repeat: false, target: action.target });
    expect(action.click(0).defaultPrevented).toBe(false);
  });

  it("keeps the block through key repeats and mouse clicks without movement", async () => {
    const p = visit("/approvals", 1);
    const mouse = { pointerId: 1, pointerType: "mouse" };
    p.document.fire("pointerover", { ...mouse, target: p.nodes[0] });
    const next = p.reply(2);
    await tick(4000);
    expect(p.nodes[0]).toBe(next.nodes[0]);
    p.reply(2);
    const action = decision(p);
    // A layout change can cause pointerout and pointerover without pointermove.
    p.document.fire("pointerout", { ...mouse, target: action.target, relatedTarget: p.link });
    p.document.fire("pointerover", { ...mouse, target: action.target });
    const repeat = p.document.fire("keydown", { key: "Enter", repeat: true, target: action.target });
    expect(repeat.defaultPrevented).toBe(true);
    expect(action.click(0, "mouse").defaultPrevented).toBe(true);
    for (const detail of [1, 2]) {
      await tick(1000);
      p.document.fire("pointerdown", { ...mouse, target: action.target });
      p.document.fire("pointerup", { ...mouse, target: action.target });
      expect(action.click(detail, "mouse").defaultPrevented).toBe(true);
    }
  });

  it.each(["blur", "hidden", "outside", "empty"])("protects a new card after %s without mouse movement", async mode => {
    const p = visit("/", 1);
    const mouse = { pointerId: 1, pointerType: "mouse", clientX: 500, clientY: 300 };
    p.document.elementFromPoint.mockImplementation((x, y) =>
      x === 500 && y === 300 && p.nodes[0]?.name === "hero" ? p.nodes[0].time : p.link);
    const target = mode === "outside" ? p.link : p.nodes[0];
    p.document.fire("pointermove", { ...mouse, target });
    if (mode === "blur") p.window.fire("blur");
    if (mode === "hidden") p.hide(true);
    if (mode === "empty") {
      p.reply(0);
      await tick(3000);
      expect(p.names()).toEqual(["empty"]);
      p.document.fire("pointerout", { ...mouse, target, relatedTarget: p.link });
    }
    const next = p.reply(1);
    next.nodes[0]!.markup = "new request";
    if (mode === "hidden") {
      p.hide(false);
      await tick(1000);
    } else await tick(3500);
    expect(p.nodes[0]).toBe(next.nodes[0]);
    const action = decision(p);
    p.document.fire("pointerover", { ...mouse, target: action.target });
    expect(action.click().defaultPrevented).toBe(true);
    p.document.fire("pointermove", { ...mouse, target: action.target, clientX: 501 });
    await tick(850);
    expect(action.click().defaultPrevented).toBe(false);
  });

  it.each(["tap", "no hover support"])("ignores sticky :hover after %s", async mode => {
    const p = visit("/approvals", 1);
    const card = p.nodes[0]!;
    card.hovered = true;
    if (mode === "tap") {
      const touch = { target: card.time, pointerId: 2, pointerType: "touch" };
      for (const type of ["pointerover", "pointerdown", "pointermove", "pointerup", "pointerout"]) p.document.fire(type, touch);
    } else p.window.matchMedia = () => ({ matches: false });
    const next = p.reply(2);
    await tick();
    expect(p.nodes[0]).toBe(next.nodes[0]);
    await tick(850);
    expect(decision(p).click().defaultPrevented).toBe(false);
  });

  it("keeps the card and badge until all presses end, even with focus outside the card", async () => {
    const p = visit("/", 1);
    p.document.activeElement = p.edge;
    p.document.fire("pointerdown", { pointerId: 1, pointerType: "mouse", target: p.link });
    p.document.fire("pointerdown", { pointerId: 2, pointerType: "touch", target: p.nodes[0] });
    p.reply(0);
    await tick();
    p.document.fire("pointerup", { pointerId: 1 });
    await tick(0);
    expect(p.link.badge?.outerHTML).toBe("1");
    expect(p.names()).toEqual(["hero"]);
    p.document.fire("pointercancel", { pointerId: 2 });
    await tick(0);
    expect(p.names()).toEqual(["empty"]);
    expect(p.link.badge).toBeNull();
  });

  function decision(p: ReturnType<typeof visit>, region = 0, question = "") {
    const button = { type: "submit", textContent: question ? "Withdraw approval" : "Allow once" };
    const target = { ...button, closest: (s: string) => s === "button, input" ? button : null };
    const form = {
      elements: { namedItem: () => null }, append: vi.fn(),
      getAttribute: (name: string) => name === "data-confirm" ? question : null,
      requestSubmit: vi.fn(() => p.document.fire("submit", { target: form, submitter: button })),
    };
    p.nodes[region]!.children.add(target);
    p.nodes[region]!.children.add(form);
    return {
      target,
      click: (detail = 1, pointerType = "") => p.document.fire("click", { target, detail, pointerType }),
      submit: () => p.document.fire("submit", { target: form, submitter: button }),
      form,
    };
  }

  it.each(["/", "/approvals"])("guards decision clicks, Enter and submits for 850 ms on %s", async path => {
    const p = visit(path);
    mouseInSidebar(p);
    p.reply(1);
    await tick();
    const action = decision(p);
    const listener = vi.fn();
    p.document.addEventListener("click", listener);
    expect(action.click().defaultPrevented).toBe(true);
    await tick(849);
    expect(action.click(0).defaultPrevented).toBe(true);
    const submit = action.submit();
    expect(submit.defaultPrevented).toBe(true);
    expect(submit.stopPropagation).toHaveBeenCalledOnce();
    expect(listener).not.toHaveBeenCalled();
    await tick(1);
    expect(action.click().defaultPrevented).toBe(false);
    expect(listener).toHaveBeenCalledOnce();
    expect(action.submit().defaultPrevented).toBe(false);
  });

  it("allows normal clicks on load and after a badge-only update", async () => {
    const p = visit("/", 1);
    const action = decision(p);
    expect(action.click().defaultPrevented).toBe(false);
    p.reply(2);
    await tick();
    expect(p.link.badge?.outerHTML).toBe("2");
    expect(action.click().defaultPrevented).toBe(false);
  });

  it("allows links, non-submit controls and actions outside the card during the guard", async () => {
    const p = visit();
    p.reply(1);
    await tick();
    for (const type of [null, "button", "checkbox", "submit"]) {
      const target = { closest: (s: string) => s === "button, input" && type ? { type } : null };
      if (type !== "submit") p.nodes[0]!.children.add(target);
      expect(p.document.fire("click", { target }).defaultPrevented).toBe(false);
    }
    const sort = { elements: { namedItem: () => null }, getAttribute: () => null };
    expect(p.document.fire("submit", { target: sort }).defaultPrevented).toBe(false);
  });

  it("guards withdrawal before confirmation, then permits cancel and a confirmed resubmit", async () => {
    const p = visit();
    mouseInSidebar(p);
    p.reply(0, true);
    await tick();
    const action = decision(p, 1, "Withdraw?");
    expect(action.submit().defaultPrevented).toBe(true);
    expect(p.confirmation.showModal).not.toHaveBeenCalled();
    await tick(850);
    expect(action.submit().defaultPrevented).toBe(true);
    p.cancel.fire("click");
    expect(action.form.requestSubmit).not.toHaveBeenCalled();
    action.submit();
    p.accept.fire("click");
    expect(p.confirmation.showModal).toHaveBeenCalledTimes(2);
    expect(action.form.requestSubmit).toHaveBeenCalledOnce();
    expect(action.form.requestSubmit.mock.results[0]!.value.defaultPrevented).toBe(false);
  });

  it("preserves selected badge text until selection ends", async () => {
    const p = visit("/", 1);
    p.selection.isCollapsed = false;
    p.selection.containsNode = node => node === p.link.badge;
    p.reply(0);
    await tick();
    expect(p.link.badge?.outerHTML).toBe("1");
    p.selection.isCollapsed = true;
    await tick();
    expect(p.link.badge).toBeNull();
  });

  it("waits through a slow form navigation and resumes after the browser stops it", async () => {
    const p = visit("/", 1);
    decision(p).submit();
    const navigation = new AbortController();
    p.window.navigation.fire("navigate", { signal: navigation.signal });
    p.reply(0);
    p.document.fire("keydown", { key: "Tab" });
    await tick(30000);
    expect(p.names()).toEqual(["hero"]);
    navigation.abort();
    await tick();
    expect(p.names()).toEqual(["empty"]);
  });

  it("resumes on the next gesture if a stopped submit has no navigation signal", async () => {
    const p = visit("/", 1);
    decision(p).submit();
    p.reply(0);
    await tick();
    expect(p.names()).toEqual(["hero"]);
    p.document.fire("pointerdown", { pointerId: 1 });
    await tick();
    expect(p.names()).toEqual(["hero"]);
    p.document.fire("pointerup", { pointerId: 1 });
    await tick(0);
    expect(p.names()).toEqual(["empty"]);
  });

  it.each(["/approvals/req_1", "/rules", "/login"])("does not poll %s", async path => {
    const p = visit(path);
    await tick(10000);
    expect(p.fetch).not.toHaveBeenCalled();
  });

  it("pauses while hidden and fetches once on return without overlap", async () => {
    const p = visit();
    p.hide(true);
    await tick(10000);
    expect(p.fetch).not.toHaveBeenCalled();
    const slow = Promise.withResolvers<typeof p.response>();
    p.fetch.mockReturnValueOnce(slow.promise);
    p.hide(false);
    expect(p.fetch).toHaveBeenCalledOnce();
    await tick(7500);
    expect(p.fetch).toHaveBeenCalledOnce();
    slow.resolve(p.response);
    await tick();
    expect(p.fetch).toHaveBeenCalledTimes(2);
  });

  it("waits for a slow request before the refresh on return", async () => {
    const p = visit();
    const slow = Promise.withResolvers<typeof p.response>();
    p.fetch.mockReturnValueOnce(slow.promise);
    await tick();
    p.hide(true);
    p.hide(false);
    expect(p.fetch).toHaveBeenCalledOnce();
    slow.resolve(p.response);
    await tick(0);
    expect(p.fetch).toHaveBeenCalledTimes(2);
  });

  it.each(["deferred", "in flight"])("drops a %s result from before the tab was hidden", async state => {
    const p = visit();
    const slow = Promise.withResolvers<typeof p.response>();
    if (state === "in flight") p.fetch.mockReturnValueOnce(slow.promise);
    p.open.add("details[open]");
    p.reply(1);
    await tick();
    p.hide(true);
    p.open.clear();
    p.fetch.mockRejectedValueOnce(new Error("offline"));
    p.hide(false);
    slow.resolve(p.response);
    await tick(0);
    expect(p.fetch).toHaveBeenCalledTimes(2);
    expect(p.names()).toEqual(["empty"]);
    expect(p.edge.after).not.toHaveBeenCalled();
  });

  it("applies only the latest deferred result and leaves an unchanged card in place", async () => {
    const p = visit("/", 1);
    p.open.add("dialog[open]");
    p.reply(0);
    await tick();
    p.reply(2);
    await tick();
    expect(p.link.badge?.outerHTML).toBe("2");
    p.open.clear();
    await tick();
    expect(p.link.badge?.outerHTML).toBe("2");
    expect(p.edge.before).not.toHaveBeenCalled();
  });

  it.each([
    { status: 401 }, { status: 403 }, { status: 404 }, { status: 302 }, { status: 0 }, { redirected: true },
    { type: "opaqueredirect" }, { status: 429, redirected: true },
    { url: "https://box.example/login" }, { url: "https://box.example/signin?return=/" },
    { url: "https://other.example/approvals" }, { signedIn: false },
  ])("stops permanently on %j", async change => {
    const p = visit();
    const next = p.reply(1);
    if ("signedIn" in change) next.document.signedIn = false;
    else Object.assign(p.response, change);
    await tick(10000);
    p.hide(true);
    p.hide(false);
    await tick(10000);
    expect(p.fetch).toHaveBeenCalledOnce();
    expect(p.names()).toEqual(["empty"]);
    expect(p.link.badge).toBeNull();
  });

  it("backs off on network and server errors and resumes the normal interval after success", async () => {
    const p = visit();
    p.fetch.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ ...p.response, status: 503 });
    p.reply(1);
    await tick(7499);
    expect(p.fetch).toHaveBeenCalledOnce();
    await tick(10000);
    expect(p.fetch).toHaveBeenCalledTimes(2);
    await tick(1);
    expect(p.names()).toEqual(["hero", "bulk"]);
    await tick();
    expect(p.fetch).toHaveBeenCalledTimes(4);
  });

  it.each([408, 429])("retries after backoff on HTTP %i", async status => {
    const p = visit();
    p.fetch.mockResolvedValueOnce({ ...p.response, status });
    p.reply(1);
    await tick(7499);
    expect(p.fetch).toHaveBeenCalledOnce();
    await tick(1);
    expect(p.names()).toEqual(["hero", "bulk"]);
  });

  it("aborts a hung fetch after 15 seconds and retries after backoff", async () => {
    const p = visit();
    p.fetch.mockImplementationOnce((_url, { signal }) => new Promise((_resolve, reject) => {
      signal!.addEventListener("abort", () => reject(signal!.reason));
    }));
    p.reply(1);
    await tick(17499);
    const signal = p.fetch.mock.calls[0]![1].signal!;
    expect(signal.aborted).toBe(false);
    await tick(1);
    expect(signal.aborted).toBe(true);
    await tick(4999);
    expect(p.fetch).toHaveBeenCalledOnce();
    await tick(1);
    expect(p.names()).toEqual(["hero", "bulk"]);
  });

  it.each(["focus", "text", "details[open]", '[data-options][aria-expanded="true"]', "dialog[open]", "checked", "submit"])(
    "keeps the fetched update until the end of %s even if the next fetch fails", async interaction => {
      const p = visit("/approvals", 2);
      if (interaction === "focus") p.document.activeElement = p.nodes[0]!.time;
      else if (interaction === "text") p.selection.isCollapsed = false;
      else if (interaction === "checked") p.boxes[0]!.checked = true;
      else if (interaction === "submit") p.document.fire("submit", { target: { elements: { namedItem: () => null }, getAttribute: () => null } });
      else p.open.add(interaction);
      p.reply(0);
      await tick();
      expect(p.names()).toEqual(["hero", "queue", "bulk"]);
      expect(p.link.badge?.outerHTML).toBe(interaction === "submit" ? "2" : undefined);
      p.document.activeElement = null;
      p.selection.isCollapsed = true;
      p.boxes[0]!.checked = false;
      p.open.clear();
      if (interaction === "submit") p.window.fire("pageshow");
      p.fetch.mockRejectedValueOnce(new Error("offline"));
      await tick();
      expect(p.names()).toEqual(["empty"]);
      expect(p.link.badge).toBeNull();
    });
});

it("the target of an email rule follows the decision in the editor", () => {
  const fields: Record<string, { value: string }> = { decision: { value: "deny" }, operation: { value: "*" } };
  const form = { ...events(), elements: { namedItem: (name: string) => fields[name] ?? null } };
  const verbs = { "deny|*|0|gmail": "read, change or send", "allow|*|0|gmail": "to read" };
  const verb = { textContent: "", closest: () => form, hasAttribute: () => false, getAttribute: (name: string) => name === "data-verbs" ? JSON.stringify(verbs) : "gmail" };
  const targets = { "deny|*": "email with x@y.example", "allow|*": "emails from x@y.example" };
  const phrase = { textContent: "", getAttribute: () => JSON.stringify(targets) };
  load({ verb }, { ".sentence .phrase[data-targets]": [phrase] });
  expect(`${verb.textContent} ${phrase.textContent}`).toBe("read, change or send email with x@y.example");
  fields.decision!.value = "allow";
  form.fire("change");
  expect(`${verb.textContent} ${phrase.textContent}`).toBe("to read emails from x@y.example");
});
