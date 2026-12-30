/**
 * The HTML helpers and the page layout, with the asset URLs as an argument. No disk read: the Web Standard handler
 * renders through this file. ./html.ts keeps the old import path and the old layout(page) call.
 */
import type { AssetUrls } from "./asset-urls.js";

/** Escape text for HTML element content and quoted attribute values. */
export function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** A tagged template that escapes every value except raw fragments. */
export class Raw {
  constructor(readonly html: string) {}
}
export const raw = (html: string) => new Raw(html);

export function html(strings: TemplateStringsArray, ...values: unknown[]): Raw {
  let out = strings[0]!;
  values.forEach((value, i) => {
    out += render(value) + strings[i + 1]!;
  });
  return new Raw(out);
}

function render(value: unknown): string {
  if (value instanceof Raw) return value.html;
  if (Array.isArray(value)) return value.map(render).join("");
  if (value === null || value === undefined || value === false) return "";
  return esc(value);
}

export interface Page {
  title: string;
  nav?: "overview" | "connections" | "audit" | "approvals" | "rules" | "agents" | "settings";
  csrf?: string;
  body: Raw;
  /** `brief`: a short result. app.js shows it for a moment. Without a script it stays as a small text. */
  flash?: { kind: "ok" | "warn" | "error" | "info"; text: string; brief?: boolean } | null;
  /** How many requests wait for the owner. The menu shows the number when it is above 0. */
  pending?: number;
  owner?: string;
  hosted?: boolean;
}

// Salvor design system paths. The stroke follows the tile's foreground color.
const paths = Object.freeze({
  dashboard: 'M3 4Q3 3 4 3H9Q10 3 10 4V9Q10 10 9 10H4Q3 10 3 9ZM14 4Q14 3 15 3H20Q21 3 21 4V9Q21 10 20 10H15Q14 10 14 9ZM3 15Q3 14 4 14H9Q10 14 10 15V20Q10 21 9 21H4Q3 21 3 20ZM14 15Q14 14 15 14H20Q21 14 21 15V20Q21 21 20 21H15Q14 21 14 20Z',
  approvals: 'M2 14l3-10h14l3 10v5q0 1-1 1H3q-1 0-1-1zM2 14h6l2 3h4l2-3h6M9 9l2 2 4-4',
  rules: 'M3 7h3m6 0h9M3 17h9m6 0h3M6 7a3 3 0 1 0 6 0 3 3 0 1 0-6 0m6 10a3 3 0 1 0 6 0 3 3 0 1 0-6 0',
  integrations: 'M9 3H4a1 1 0 0 0-1 1v5a3 3 0 1 1 0 6v5a1 1 0 0 0 1 1h5a3 3 0 1 1 6 0h4a1 1 0 0 0 1-1v-5a3 3 0 1 0 0-6V4a1 1 0 0 0-1-1h-4a3 3 0 1 1-6 0Z',
  activity: 'M2 12h5l3-9 4.5 18L18 12h4',
  settings: 'M10 2h4l.8 2.5 2 .9 2.5-1.1 2.2 3.6-2 2.1v4l2 2.1-2.2 3.6-2.5-1.1-2 .9L14 22h-4l-.8-2.5-2-.9-2.5 1.1-2.2-3.6 2-2.1v-4l-2-2.1 2.2-3.6 2.5 1.1 2-.9ZM8.5 12a3.5 3.5 0 1 0 7 0 3.5 3.5 0 1 0-7 0',
  agents:'M10 21v-4m-6 4v-3q0-4 6-4t6 4v3M6.5 7a3.5 3.5 0 1 0 7 0 3.5 3.5 0 1 0-7 0M17 4q6 3.5 0 7m1 3q4 1 4 5v2',
  arrow:'M3 12h18m-7-7 7 7-7 7',
  check:'m4 12 5 5L20 6',
  verified:'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0m5 0 3 3 5-6',
  close:'m6 6 12 12M6 18 18 6',
  menu:'M3 5h18M3 12h18M3 19h18',
  ellipsis:'M3.75 12a.75.75 0 1 0 1.5 0 .75.75 0 1 0-1.5 0ZM11.25 12a.75.75 0 1 0 1.5 0 .75.75 0 1 0-1.5 0ZM18.75 12a.75.75 0 1 0 1.5 0 .75.75 0 1 0-1.5 0Z',
  plus:'M4 12h16M12 4v16',
  down:'m6 9 6 6 6-6',
  cursor:'M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5M12 12v10m0-10 9 5',
  custom:'M8 16 4 12l4-4m8 0 4 4-4 4M14 4l-4 16',
  clock:'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0M12 7v5l3 2',
  chain:'m10 13.5 4-4M7 11l-2 2a5 5 0 0 0 7 7l3-3a5 5 0 0 0 0-7M17 13l2-2a5 5 0 0 0-7-7L9 7a5 5 0 0 0 0 7',
  copy:'M9 9h12v12H9zM15 5V3H3v12h2',
  trash:'M3 6h18M9 6V3h6v3m-10 0 1 15h12l1-15m-9 4v7m4-7v7',
  editor: 'M3 8l3-2 11 11V7L6 18l-3-2L17 2l4 2v16l-4 2z',
  user: 'M8 8a4 4 0 1 0 8 0 4 4 0 1 0-8 0M5 21q0-6 7-6t7 6',
  muse: 'M4 18V6l8 8 8-8v12',
  shield: 'M12 3q4 2.5 8 2.8V11q0 6.5-8 10-8-3.5-8-10V5.8Q8 5.5 12 3Z',
  right: 'm9 6 6 6-6 6',
  alert: 'M12 4 2.5 20h19zM12 10v4m0 3v.01',
  key: 'M3 15a4 4 0 1 0 8 0 4 4 0 1 0-8 0m7-3 9-9m-4 4 3 3',
  logout: "M10 4H4v16h6M9 12h12m-5-5 5 5-5 5",
});
export const glyph = (name: keyof typeof paths) => html`<svg aria-hidden="true" class="icon ${name}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;

const brand = (assets: AssetUrls) => html`<a class="brand" href="/" aria-label="Warden dashboard">
<img src="${assets.url("mascot.svg")}" width="34" height="34" alt="Warden">
<svg viewBox="42 4 123 30" aria-hidden="true">
        <g fill="currentColor" fill-rule="evenodd">
          <path d="M43 8h4.6l5 16 5.2-16h3.8l5.2 16 5-16h4.5l-7.5 22h-4.1l-5-15.5L54.5 30h-4.1z"/>
          <path d="M88.7 13.8h4V30h-4v-2a7.3 7.3 0 0 1-5.7 2.4c-10.6 0-10.6-17 0-17 2.4 0 4.4.9 5.7 2.5zm-4.8 3.2c-6.2 0-6.2 9.8 0 9.8 6.4 0 6.4-9.8 0-9.8"/>
          <path d="M96.5 13.8h4v2.8q1.6-3.3 6.2-3.1v4.1q-6.2-.5-6.2 5.8V30h-4z"/>
          <path d="M121 8.8 125 7v23h-4v-2a7.3 7.3 0 0 1-5.7 2.4c-10.6 0-10.6-17 0-17 2.4 0 4.4.9 5.7 2.5zm-4.8 8.2c-6.2 0-6.2 9.8 0 9.8 6.4 0 6.4-9.8 0-9.8"/>
          <path d="M144.7 23.2h-12.6c.8 4.6 6.6 5.1 9 2l3 1.8c-3.7 5.8-16.2 4.5-16.2-5.1 0-11.4 17.9-11.7 16.8 1.3zm-12.6-2.9h8.7c-.8-4.8-7.7-4.8-8.7 0"/>
          <path d="M147.6 13.8h4v2.1c3.4-4.5 11.6-2.9 11.6 4.3V30h-4.1v-9.1c0-5.3-7.5-5.1-7.5.6V30h-4z"/>
        </g>
      </svg></a>`;

export const pendingBadge = (count: number) => count > 0 ? html`<span class="badge">${count}<span class="sr"> pending</span></span>` : "";

function sideNav(page: Page): Raw {
  const link = (key: NonNullable<Page["nav"]>, href: string, label: string, icon: keyof typeof paths, count = 0) =>
    html`<a href="${href}"${page.nav === key ? raw(' aria-current="page"') : ""}>${glyph(icon)}${label}${pendingBadge(count)}</a>`;
  return html`<nav class="side-nav" aria-label="Main">
<h2>Monitor</h2>
${link("overview", "/", "Dashboard", "dashboard")}
${link("approvals", "/approvals", "Approvals", "approvals", page.pending)}
${link("audit", "/audit", "Activity", "activity")}
<h2>Access</h2>
${link("agents", "/agents", "Agents", "agents")}
${link("connections", "/connections", "Integrations", "integrations")}
${link("rules", "/rules", "Rules", "rules")}
<div class="nav-foot">${link("settings", "/settings", "Settings", "settings")}</div>
</nav>`;
}

const toastKinds = { ok: "success", warn: "warning", error: "error", info: "info" };

export function layout(page: Page, assets: AssetUrls): string {
  const message = page.flash;
  const flash = !message ? "" : message.brief ? html`<p class="notice" role="status" data-toast data-toast-kind="${toastKinds[message.kind]}">${message.text}</p>`
    : html`<p class="flash ${message.kind}" role="status">${message.text}</p>`;
  // Every page owns its title and controls. Insert the escaped message after the title, even without CSS.
  const end = page.body.html.indexOf("</h1>");
  const at = end < 0 ? 0 : end + "</h1>".length;
  const body = flash ? html`${raw(page.body.html.slice(0, at))}${flash}${raw(page.body.html.slice(at))}` : page.body;
  return "<!doctype html>" + html`<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<meta name="theme-color" content="#07080a">
<title>${page.title} · Warden</title>
<link rel="icon" href="${assets.url("favicon.svg")}" type="image/svg+xml">
<link rel="preload" href="${assets.url("manrope-latin.woff2")}" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${assets.url("app.css")}">
<script src="${assets.url("app.js")}" defer></script>
</head><body${page.csrf ? raw(' class="signed-in"') : ""}>
${page.csrf ? html`<a class="skip" href="#main">Skip to main content</a>
<header id="mobile">${brand(assets)}<button id="menu" aria-label="Show navigation" aria-controls="rail" aria-expanded="false">${glyph("menu")}</button></header>
<div id="shade" hidden></div>
<aside id="rail"><div class="between" id="brand-row">${brand(assets)}<button id="close-rail" aria-label="Hide navigation">${glyph("close")}</button></div>
${sideNav(page)}
<div class="owner"><span>${glyph("user")}</span><div><strong>${page.owner && page.owner !== "owner" ? page.owner : "Owner"}</strong>
<small>${page.hosted ? "Hosted Warden" : "Self-hosted"}</small></div></div></aside>` : ""}
<main id="main" tabindex="-1">
${body}
</main>
${page.csrf ? html`<dialog id="confirmation" aria-labelledby="confirm-title" aria-describedby="confirm-message">
<h2 id="confirm-title">Confirm action</h2>
<p id="confirm-message"></p>
<div class="actions"><button type="button" class="ghost" autofocus data-cancel>Cancel</button><button type="button" data-accept>Confirm</button></div>
</dialog>
` : ""}<div class="salvor-toasts"></div>
</body></html>`.html;
}
