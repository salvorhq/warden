/** The Devices page of self-hosted Warden: the paired iPhones, the phones that wait for a confirmation, and the pairing code. */
import type { PairedDevice, PairingSession } from "../../device-pairing.js";
import { glyph, html, raw, type Raw } from "../html-core.js";
import { qrSvg } from "../qr.js";
import { clockTime, when } from "../words.js";
import { csrfField, facts, info, overflow, table } from "./shared.js";

export const revokeDeviceQuestion = (name: string) => `Revoke ${name}? It cannot see or answer requests after this. To use it again, pair it again.`;

const post = (action: string, csrf: string, button: Raw) => html`<form method="post" action="${action}" class="inline">${csrfField(csrf)}${button}</form>`;

/** One phone that waits. The owner compares the code with the one on the phone, so both stand together. `gold`: this is the main action of the view. */
export const waitingPhone = (session: PairingSession, csrf: string, now: number, gold = true): Raw => html`<section class="card pair-confirm">
<h2>Confirm ${session.device_name}</h2>
<p>Does the iPhone show this code?</p>
<p class="pair-code">${session.confirm_code}</p>
${facts([["Expires", clockTime(session.expires_at, now)]])}
<div class="actions">${post(`/devices/pair/${session.session_id}/reject`, csrf, html`<button class="danger">Reject</button>`)}
${post(`/devices/pair/${session.session_id}/confirm`, csrf, html`<button class="${gold ? "gold" : "ghost"}">Confirm</button>`)}</div></section>`;

export function devicesPage(devices: readonly PairedDevice[], waiting: readonly PairingSession[], csrf: string, now: number): Raw {
  const row = (d: PairedDevice) => html`<tr>
<td><div class="agent-id"><strong>${d.device_name}</strong><small>Paired ${when(d.paired_at, now)}</small></div></td>
<td>${d.last_seen_at ? clockTime(d.last_seen_at, now) : "Never"}</td>
<td>${overflow(d.device_name, html`<form method="post" action="/devices/${d.device_id}/revoke" class="inline" data-confirm-style="danger" data-confirm="${revokeDeviceQuestion(d.device_name)}">${csrfField(csrf)}<button class="danger" aria-label="Revoke ${d.device_name}">Revoke</button></form>`)}</td></tr>`;
  return html`<div class="heading between"><div class="info-title"><h1>Devices</h1>${info("devices-info", "Devices", html`<p>A paired iPhone can approve and deny requests over Tailscale. A new web access token ends every pair.</p>`)}</div>
${post("/devices/pair/start", csrf, html`<button class="${waiting.length ? "ghost" : "gold"}">${glyph("plus")}Pair iPhone</button>`)}</div>
${waiting.map((session, i) => waitingPhone(session, csrf, now, i === 0))}
<section class="panel" aria-labelledby="devices-title"><h2 class="sr" id="devices-title">Paired iPhones</h2>
${devices.length ? table("Paired iPhones", "devices", ["iPhone", "Last seen", html`<span class="sr">Actions</span>`], devices.map(row)) : html`<div class="empty">${glyph("verified")}<p>No paired iPhones</p></div>`}</section>`;
}

/** The page with the QR code. Only this answer has the pairing link. app.js asks for the state of the session and shows the phone. */
export function pairPage(session: { session_id: string; expires_at: string }, uri: string, csrf: string, now: number, loopback: boolean): Raw {
  return html`<div class="heading between"><div class="info-title"><h1>Pair iPhone</h1>${info("pair-info", "the pairing code", html`<p>The code works one time. The iPhone must be on your Tailscale network.</p>`)}</div></div>
${loopback ? html`<p class="flash warn" role="status">An iPhone cannot reach this address. Set web.public_origins in config.yaml, or open Warden at its Tailscale address.</p>` : ""}
<div data-pairing="/devices/pair/${session.session_id}"><section class="card pair">
<h2>Scan with the Warden app</h2>
${raw(qrSvg(uri, "Pairing QR code"))}
<div class="field"><strong>Pairing link</strong><div class="copy-box"><pre tabindex="0" role="group" aria-label="Pairing link"><code>${uri}</code></pre><button type="button" class="ghost" data-copy aria-label="Copy: Pairing link">${glyph("copy")}Copy</button></div></div>
${facts([["Expires", clockTime(session.expires_at, now)]])}
<div class="actions"><a class="button ghost" href="/devices">Check for the iPhone</a>${post(`/devices/pair/${session.session_id}/reject`, csrf, html`<button class="ghost">Cancel</button>`)}</div></section></div>`;
}

/** The state of one session for app.js. The phone shows here when it waits for the owner. */
export const pairingState = (session: PairingSession | undefined, csrf: string, now: number): Raw =>
  html`<main data-pairing-state="${session?.status ?? "expired"}">${session?.status === "awaiting_confirm" ? waitingPhone(session, csrf, now) : ""}</main>`;
