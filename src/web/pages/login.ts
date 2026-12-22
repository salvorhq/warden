import { html, type Raw } from "../html-core.js";

export function loginPage(loginCsrf: string, error: string | null): { title: string; body: Raw; flash: { kind: "error"; text: string } | null } {
  return {
    title: "Log in",
    flash: error ? { kind: "error", text: error } : null,
    body: html`<div class="login-wrap">
<form method="post" action="/login" class="card login">
<div class="login-brand" role="img" aria-label="Warden"></div>
<h1>Log in to Warden</h1>
<p class="hint">Run <code>warden token show web</code> on the server to show the access token. Paste it here.</p>
<input type="hidden" name="csrf" value="${loginCsrf}">
<label>Access token <input type="password" name="token" autocomplete="current-password" required autofocus></label>
<button class="gold">Log in</button>
</form>
</div>`,
  };
}
