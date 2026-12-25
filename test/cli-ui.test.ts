import { describe, expect, it } from "vitest";
import { stripVTControlCharacters } from "node:util";
import { healthColumn, healthRow, renderFixGuide, renderHealth } from "../src/cli/health-view.js";
import { richView } from "../src/setup/wizard-view.js";
import { FDA_STEPS, type Health } from "../src/doctor.js";
import { card, cells, clean, clip, colorLevel, createUi, rail, spinner, wrap, type Ui } from "../src/cli/ui.js";

const make = (env: Record<string, string>, o: { isTTY?: boolean; columns?: number } = {}): { ui: Ui; text: () => string } => {
  let text = "";
  return { ui: createUi({ stream: { write: (s) => { text += s; }, isTTY: o.isTTY ?? false }, env, columns: o.columns }), text: () => text };
};

describe("color level", () => {
  it.each([
    ["a pipe", {}, false, 0],
    ["a pipe with COLORTERM", { COLORTERM: "truecolor" }, false, 0],
    ["truecolor", { COLORTERM: "truecolor", TERM: "xterm-256color" }, true, 3],
    ["24bit", { COLORTERM: "24bit" }, true, 3],
    ["256 colors", { TERM: "xterm-256color" }, true, 2],
    ["16 colors", { TERM: "xterm" }, true, 1],
    ["a dumb terminal", { TERM: "dumb", COLORTERM: "truecolor" }, true, 0],
    ["NO_COLOR", { NO_COLOR: "1", COLORTERM: "truecolor" }, true, 0],
    ["NO_COLOR over FORCE_COLOR", { NO_COLOR: "1", FORCE_COLOR: "3" }, true, 0],
    ["an empty NO_COLOR", { NO_COLOR: "", TERM: "xterm-256color" }, true, 2],
    ["FORCE_COLOR on a pipe", { FORCE_COLOR: "1" }, false, 1],
    ["FORCE_COLOR with COLORTERM", { FORCE_COLOR: "1", COLORTERM: "truecolor" }, false, 3],
    ["FORCE_COLOR=2", { FORCE_COLOR: "2", COLORTERM: "truecolor" }, false, 2],
    ["FORCE_COLOR=0", { FORCE_COLOR: "0", COLORTERM: "truecolor" }, true, 0],
  ] as const)("%s", (_name, env, isTTY, level) => expect(colorLevel(env, isTTY)).toBe(level));

  it("writes the Salvor gold in each depth", () => {
    expect(make({ FORCE_COLOR: "3" }).ui.tone("gold", "x")).toBe("\x1b[38;2;212;162;89mx\x1b[39m");
    expect(make({ FORCE_COLOR: "2" }).ui.tone("gold", "x")).toBe("\x1b[38;5;179mx\x1b[39m");
    expect(make({ FORCE_COLOR: "1" }).ui.tone("gold", "x")).toBe("\x1b[33mx\x1b[39m");
    expect(make({}).ui.tone("gold", "x")).toBe("x");
  });

  it("moves no cursor when colors are off, and uses ASCII on a dumb terminal", () => {
    const { ui, text } = make({ NO_COLOR: "1" }, { isTTY: true });
    expect(ui).toMatchObject({ rich: true, animate: false });
    const busy = spinner(ui, "Working");
    busy.update("Still working");
    busy.stop();
    expect(text()).toBe("");
    expect(make({ TERM: "dumb" }, { isTTY: true }).ui.glyphs.rail).toBe("|");
  });
});

describe("word wrap", () => {
  it("never breaks a word or a URL", () => {
    const url = "https://github.com/salvorhq/warden/issues";
    const text = `Building a package. This takes a minute or two. Please report problems at ${url}.`;
    for (let width = 5; width < 100; width++) expect(wrap(text, width).join(" ")).toBe(text);
    expect(wrap(`See ${url} now`, 12)).toEqual(["See", url, "now"]);
  });
  it("counts wide characters and skips escape codes", () => {
    expect(cells("\x1b[31m山田\x1b[39m é")).toBe(6);
    expect(clip("abcdef", 4)).toBe("abc…");
  });
  it("caps the width at 96 and takes 80 without a terminal", () => {
    expect(make({}, { columns: 200 }).ui.width).toBe(96);
    expect(make({}).ui.width).toBe(80);
  });
  it("removes escape codes and control characters from foreign text", () => {
    expect(clean("bad\x1b]0;title\x07\x1b[2Jname\r\nnext")).not.toMatch(/[\x00-\x09\x0b-\x1f]/);
  });
});

describe("cards and rail", () => {
  it.each([60, 80, 100])("keeps the borders aligned at %i columns", (columns) => {
    for (const env of [{}, { FORCE_COLOR: "3" }] as Record<string, string>[]) {
      const lines = card(make(env, { columns }).ui, "Setup complete", [{ label: "Dashboard", value: "http://127.0.0.1:7420/" }, null,
        { label: "Sources", value: "Google, Granola, Notion and a long list of words that has to wrap inside the card at every width" }]);
      const widths = new Set(lines.map(cells));
      expect(widths.size).toBe(1);
      expect([...widths][0]).toBe(Math.min(columns, 96));
    }
  });
  it.each([60, 80, 100])("ends a short card and every section line in one column at %i columns", (columns) => {
    const { ui } = make({}, { columns });
    const lines = [...card(ui, "Your setup", [{ label: "Owner", value: "Ann" }]), rail(ui).section("Google"), rail(ui).section("")];
    expect(new Set(lines.map(cells))).toEqual(new Set([Math.min(columns, 96)]));
  });
  it.each([24, 30, 31])("puts a title that does not fit in the border on its own line at %i columns", (columns) => {
    const lines = card(make({}, { columns }).ui, "Setup finished with problems", [{ label: "Owner", value: "Ann" }]);
    expect(lines[0]).toMatch(/^╭─+╮$/);
    expect(lines.slice(1, 3).join(" ").replace(/[│\s]+/g, " ")).toContain("Setup finished with problems");
    expect(new Set(lines.map(cells))).toEqual(new Set([columns]));
  });
  it("keeps a long URL whole in a card", () => {
    const url = `https://example.com/${"x".repeat(120)}`;
    expect(card(make({}).ui, "Link", [{ label: "Open", value: url }]).some((l) => l.includes(url))).toBe(true);
  });
  it("prints the same text with and without colors", () => {
    const steps = (ui: Ui) => { const r = rail(ui); return [...r.intro("warden setup", "v1"), ...r.step("done", "Data folder", "~/x"), ...r.text("a note"), r.section("Google"), ...r.outro("Ready.")].join("\n"); };
    expect(stripVTControlCharacters(steps(make({ FORCE_COLOR: "3" }).ui))).toBe(steps(make({}).ui));
  });
});

describe("doctor rows", () => {
  const rows: Health[] = [
    { source: "warden", status: "ok", detail: "the server runs" },
    { source: "drive work", status: "warn", detail: "read only", fix: "warden google reconsent" },
    { source: "notion", status: "fail", detail: "a Notion tool changed and this text is long enough to need a second line at this width" },
    { source: "whatsapp", status: "info", detail: "not checked" },
  ];
  const render = (ui: Ui) => rows.flatMap((r) => healthRow(ui, r, healthColumn(rows)));

  it.each(["1", "2", "3"])("shows only colored icons at color level %s", FORCE_COLOR => {
    const { ui } = make({ FORCE_COLOR }, { isTTY: true, columns: 70 });
    const output = render(ui);
    for (const [tone, icon] of [["ok", "✓"], ["warn", "!"], ["fail", "✗"], ["dim", "·"]] as const) {
      expect(output.join("\n")).toContain("  " + ui.tone(tone, icon) + " ");
    }
    expect(output.map(stripVTControlCharacters)).toMatchInlineSnapshot(`
      [
        "  ✓ warden      the server runs",
        "  ! drive work  read only",
        "                → warden google reconsent",
        "  ✗ notion      a Notion tool changed and this text is long enough to",
        "                need a second line at this width",
        "  · whatsapp    not checked",
      ]
    `);
    expect(renderFixGuide(ui, rows).map(stripVTControlCharacters)).toContain("  ! drive work");
    expect(stripVTControlCharacters(renderHealth(ui, rows.slice(0, 2)).join("\n"))).toContain("rows marked !");
  });

  it.each([
    [true, { NO_COLOR: "1" }, "✓", "✗", "·"],
    [true, { TERM: "dumb" }, "+", "x", "-"],
    [true, { TERM: "linux" }, "+", "x", "-"],
    [true, { LC_ALL: "C" }, "+", "x", "-"],
    [false, {}, "✓", "✗", "·"],
    [false, { FORCE_COLOR: "3" }, "✓", "✗", "·"],
  ] as const)("retains labels in doctor, the fix guide and setup with tty=%s and %o", (isTTY, env, ok, fail, info) => {
    const { ui, text } = make(env, { isTTY });
    const output = render(ui).map(stripVTControlCharacters);
    expect(output[0]).toBe(`  ${ok} ok   warden      the server runs`);
    expect(output[1]).toBe("  ! warn drive work  read only");
    expect(output[3]).toContain(`  ${fail} FAIL notion      a Notion tool`);
    expect(output.at(-1)).toBe(`  ${info} info whatsapp    not checked`);
    expect(renderFixGuide(ui, rows).map(stripVTControlCharacters)).toContain("  ! warn drive work");
    richView(ui).health(rows);
    expect(stripVTControlCharacters(text())).toContain(ui.glyphs.rail + "  ! warn drive work  read only");
  });

  it.each([40, 60, 80, 96])("aligns doctor and setup details and fixes at %i columns", columns => {
    const { ui, text } = make({}, { isTTY: true, columns });
    const path = "/tmp/" + "a".repeat(90);
    const checks: Health[] = [
      { source: "whatsapp access", status: "fail", detail: "No access ".repeat(12), fix: FDA_STEPS(path) },
      { source: "drive", status: "warn", detail: "Read only", fix: "warden google reconsent" },
    ];
    const doctor = checks.flatMap(r => healthRow(ui, r, healthColumn(checks)));
    richView(ui).health(checks);
    const setup = stripVTControlCharacters(text()).trimEnd().split("\n");
    const guide = renderFixGuide(ui, checks).map(stripVTControlCharacters);
    expect(guide).toContain("    " + path);
    for (const line of [...doctor, ...setup, ...guide, ...renderHealth(ui, rows)]) {
      if (line === "    " + path) continue;
      expect(cells(line)).toBeLessThanOrEqual(columns);
    }
    for (const [view, width] of [[doctor.map(stripVTControlCharacters), columns], [setup.map(s => s.slice(1)), columns - 1]] as const) {
      expect(view.some(line => line.endsWith("→ warden doctor --fix"))).toBe(true);
      for (const line of view) {
        if (columns === 40 && line.trim() === "Steps → warden doctor --fix") expect(cells(line)).toBe(width);
        else if (/^  [!✗]/.test(line)) expect(line.slice(21)).toMatch(/^(No access|Read only)/);
        else expect(line.search(/\S/)).toBe(line.trim() === "reconsent" ? 23 : 21);
      }
    }
  });

  it.each([60, 80])("keeps long sources, URLs and command arguments intact at %i columns", columns => {
    const { ui } = make({}, { isTTY: true, columns });
    const source = "a".repeat(columns);
    const url = "https://example.com/" + source;
    const path = "/tmp/" + source;
    const row: Health = { source, status: "warn", detail: url, fix: "warden google check " + path };
    for (const lines of [healthRow(ui, row, healthColumn([row])), renderFixGuide(ui, [row])]) {
      const output = lines.map(stripVTControlCharacters).join("\n");
      expect(output).toContain("  ! " + source);
      expect(output).toContain(url);
      expect(output).toContain(path);
    }
  });

  it("keeps the original pipe layout", () => {
    expect(render(make({}, { columns: 70 }).ui)).toMatchInlineSnapshot(`
      [
        "  ✓ ok   warden      the server runs",
        "  ! warn drive work  read only",
        "                     -> warden google reconsent",
        "  ✗ FAIL notion      a Notion tool changed and this text is long",
        "                     enough to need a second line at this width",
        "  · info whatsapp    not checked",
      ]
    `);
  });
  it.each([
    [{ LC_ALL: "en_US.UTF-8", NO_COLOR: "1" }, true, "→"],
    [{ LC_ALL: "C" }, true, "->"],
    [{ LANG: "en_US.ISO8859-1" }, true, "->"],
    [{ TERM: "linux" }, true, "->"],
    [{ TERM: "dumb" }, true, "->"],
    [{ FORCE_COLOR: "3" }, false, "->"],
  ] as const)("selects the command arrow for %o and tty=%s", (env, isTTY, arrow) => {
    const { ui } = make(env, { isTTY });
    expect(stripVTControlCharacters(render(ui).join("\n"))).toContain(arrow + " warden google reconsent");
    expect(cells(ui.glyphs.arrow)).toBe(arrow.length);
  });

  it.each([60, 80])("retains short commands and the arrow at %i columns", width => {
    const fix = "warden google connect <address> --id <id>";
    const row: Health = { source: "google", status: "warn", detail: "no Google account", fix };
    for (const locale of ["C", "en_US.UTF-8"]) {
      const { ui } = make({ NO_COLOR: "1", LC_ALL: locale }, { columns: width, isTTY: true });
      const lines = healthRow(ui, row, 8).slice(1);
      expect(lines).toHaveLength(width === 60 ? 2 : 1);
      expect(lines.map(line => line.trim()).join(" ")).toBe(ui.glyphs.arrow + " " + fix);
      expect(lines.every(line => cells(line) <= width)).toBe(true);
      if (width === 60) expect(lines[1]!.search(/\S/)).toBe(lines[0]!.indexOf("warden"));
      for (const verbose of ["warden first\nwarden second", "warden " + "word ".repeat(30), "Allow Full Disk Access."]) {
        expect(healthRow(ui, { ...row, fix: verbose }, 8).at(-1)).toContain("steps " + ui.glyphs.arrow + " warden doctor --fix");
      }
    }
  });

  it("collapses long fixes in both layouts and keeps every step in the guide", () => {
    const fix = FDA_STEPS("/tmp/warden-whatsapp-reader");
    const row: Health = { source: "whatsapp access", status: "fail", detail: "No access", fix };
    const { ui } = make({ NO_COLOR: "1" }, { columns: 80, isTTY: true });
    for (const width of [80, 79, 60, 40]) {
      const lines = healthRow(ui, row, healthColumn([row]), width);
      expect(lines).toHaveLength(2);
      expect(lines[1]).toContain("→ warden doctor --fix");
      expect(cells(lines[1]!)).toBeLessThanOrEqual(width);
      if (width >= 60) expect(lines[1]).toContain("Full Disk Access steps");
    }
    const lines = renderFixGuide(ui, [row, { ...row, source: "healthy", status: "ok" }, ...rows]);
    expect(lines.join(" ")).not.toMatch(/healthy|not checked|tool changed/);
    expect(lines.join(" ").replace(/ +/g, " ")).toContain(fix);
    expect(lines.every(line => cells(line) <= ui.width)).toBe(true);
    expect(healthRow(ui, { ...row, fix: "Step one\nStep two" }, 15).at(-1)).toContain("Fix steps → warden doctor --fix");
  });

  it("gives the word the color of its glyph", () => {
    const { ui } = make({ FORCE_COLOR: "3" });
    const text = render(ui).join("\n");
    for (const [tone, label] of [["ok", "✓ ok  "], ["warn", "! warn"], ["fail", "✗ FAIL"], ["dim", "· info"]] as const) expect(text).toContain(ui.tone(tone, label));
    expect(stripVTControlCharacters(text)).toBe(render(make({}).ui).join("\n"));
  });
});
