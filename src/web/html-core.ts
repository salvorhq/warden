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
  flash?: { kind: "ok" | "error"; text: string } | null;
  /** false: no sign-out control, because no sign-out route exists (a hosted root without the local sign-in). Default: shown. */
  logout?: boolean;
}

/** the Salvor mark. Salvor is the company and the dashboard. Warden is its product. */
export const salvorMark = (large = false) =>
  html`<span class="salvor-mark${large ? " large" : ""}"><span class="salvor-name">Salvor</span><span class="salvor-sub">Security</span></span>`;

/** the product of a page. Warden pages use the gold hue. */
const PRODUCT: Record<NonNullable<Page["nav"]>, "warden" | null> = {
  overview: null, connections: "warden", audit: "warden", approvals: "warden", rules: "warden", agents: "warden", settings: "warden",
};

/**
 * the sidebar navigation. Overview, then a Warden group, then a quiet Log out.
 * The page writes it twice: once in the desktop sidebar and once in the phone menu, a native <details>. CSS shows one
 * of the two, so the other is display: none and out of the accessibility tree. `id` keeps the label ids unique.
 */
function sideNav(page: Page, id: string): Raw {
  const link = (key: NonNullable<Page["nav"]>, href: string, label: string) =>
    html`<li><a href="${href}"${page.nav === key ? raw(' aria-current="page"') : ""}>${label}</a></li>`;
  return html`<nav class="side-nav" aria-label="Main">
<ul class="nav-list">${link("overview", "/", "Overview")}</ul>
<div class="nav-group warden" role="group" aria-labelledby="${id}-warden"><p class="nav-label" id="${id}-warden">Warden</p><ul class="nav-list">${link("audit", "/audit", "Activity")}${link("approvals", "/approvals", "Approvals")}${link("connections", "/connections", "Connections")}${link("rules", "/rules", "Rules")}</ul></div>
</nav>
${page.logout === false ? "" : html`<form method="post" action="/logout" class="logout"><input type="hidden" name="csrf" value="${page.csrf}"><button class="page-control"><span>Log out</span><svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true" focusable="false"><path d="M7 2.5H3.5v11H7M6.5 8h7M11 5.5 13.5 8 11 10.5"/></svg></button></form>`}`;
}

const brand = () => html`<a class="brand" href="/" aria-label="Salvor Security: overview">${salvorMark()}</a>`;

/** `assets` gives the URL of each static file: the AssetManifest of the web app. */
export function layout(page: Page, assets: AssetUrls): string {
  const product = page.nav ? PRODUCT[page.nav] : null;
  const classes = [page.csrf ? "signed-in" : "", product ?? ""].filter(Boolean).join(" ");
  const content = html`<main>
${page.flash ? html`<p class="flash ${page.flash.kind}" role="status">${page.flash.text}</p>` : ""}
${page.body}
</main>
<footer><span class="lockup" role="img" aria-label="Salvor Security"><span class="salvor" aria-hidden="true">SALVOR</span><span class="security" aria-hidden="true">SECURITY</span></span></footer>`;
  return "<!doctype html>" + html`<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<meta name="theme-color" content="#080b0f">
<title>${page.title} · Salvor</title>
<link rel="icon" href="${assets.url("favicon.svg")}" type="image/svg+xml">
<link rel="preload" href="${assets.url("chakra-petch-latin.woff2")}" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="${assets.url("unica-one-latin.woff2")}" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="${assets.url("asimovian-latin.woff2")}" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${assets.url("app.css")}">
<script src="${assets.url("app.js")}" defer></script>
</head><body${classes ? html` class="${classes}"` : ""}>
${page.csrf ? html`<aside class="side">
${brand()}
${sideNav(page, "side")}
</aside>
<header class="bar">
${brand()}
<details class="menu"><summary>Menu</summary><div class="menu-panel">${sideNav(page, "menu")}</div></details>
</header>
<div class="content">
${content}
</div>` : content}
</body></html>`.html;
}
