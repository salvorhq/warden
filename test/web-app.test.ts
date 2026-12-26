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
    fire(type: string, event = {}) {
      for (const handler of handlers.get(type) ?? []) handler(event);
    },
  };
}

function load(ids: Record<string, object>, selectors: Record<string, object[]>, search = "", pathname = "/rules") {
  const document = {
    ...events(),
    getElementById: (id: string) => ids[id] ?? null,
    querySelectorAll: (selector: string) => selectors[selector] ?? [],
    querySelector: (selector: string) => selectors[selector]?.[0] ?? null,
  };
  const window = events();
  const location = new URL(pathname + search, "https://box.example");
  const history = { state: { page: 2 }, replaceState: vi.fn() };
  runInNewContext(script, { document, window, innerHeight: 600, location, history, URL, URLSearchParams });
  return { document, window, history };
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
  expect(q.hero.classList.toggle).toHaveBeenLastCalledWith("gold", false);
  q.clear.fire("click");
  expect([q.normal.checked, q.all.indeterminate, q.selection.hidden]).toEqual([false, false, true]);
  expect(q.all.focus).toHaveBeenCalledOnce();
  expect(q.hero.classList.toggle).toHaveBeenLastCalledWith("gold", true);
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
  const field = { value: "ask", className: "decision ask", selectedOptions: [{ defaultSelected: true }] };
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
  expect(accept.className).toBe("gold");
  expect(script).not.toMatch(/\b(?:confirm|alert)\s*\(/);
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
  const time = { getAttribute: () => date.toISOString(), hasAttribute: () => true, title: "", textContent: "" };
  const relative = { ...time, hasAttribute: () => false, textContent: "1h ago" };
  load({}, { "time[datetime]": [time, relative] });
  expect(time.textContent).toContain("3:20 PM");
  expect(relative.title).toBe(time.textContent);
  expect(relative.textContent).toBe("1h ago");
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
      document, location, window: { location }, history, URL, URLSearchParams, performance, setTimeout, clearTimeout,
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
