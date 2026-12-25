import { html, type Raw } from "../html-core.js";

/** `request`: the request of an approval link, which opens after the sign-in. The caller checks its form. */
export function loginPage(loginCsrf: string, error: string | null, request: string | null = null): { title: string; body: Raw; flash: { kind: "error"; text: string } | null } {
  return {
    title: "Sign in",
    flash: error ? { kind: "error", text: error } : null,
    body: html`<div class="login-wrap">
<form method="post" action="/login" class="card login">
<div class="login-brand" role="img" aria-label="Warden"></div>
<h1>Sign in to Warden</h1>
<p class="hint">Run <code>warden token show web</code> on the server to show the access token. Paste it here.</p>
<input type="hidden" name="csrf" value="${loginCsrf}">${request ? html`<input type="hidden" name="request" value="${request}">` : ""}
<label>Access token <input type="password" name="token" autocomplete="current-password" required autofocus></label>
<button class="gold">Sign in</button>
</form>
</div>`,
  };
}
