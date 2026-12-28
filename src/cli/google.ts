/** The google noun (connect, reconsent, setup, list, check, path, disconnect): one Google sign-in for Gmail, Google Calendar and Google Drive. */
import { renderGoogle, type GoogleRow } from "./list-views.js";
import { parseArgs } from "node:util";
import type { App } from "../app.js";
import { loadEnv, type Config } from "../config.js";
import { SESSION_MS, type EmailAccountRow } from "../messages/email/accounts.js";
import { checkAccount } from "../messages/email/check.js";
import { normalizeAddress } from "../messages/email/uri.js";
import { authorizationUrl, exchangeCode, fetchProfileAddress, calendarAccessOf, driveAccessOf, gmailAccessOf, googleClient, newState, pkcePair, revokeToken, TokenRefusalError,
  type GoogleClient, type TokenSet } from "../google/oauth.js";
import { TokenStore } from "../google/tokens.js";
import { gmailAccess } from "../gmail/accounts.js";
import { CALLBACK_PATH, TAILNET_CALLBACK_PORT, listenLoopback, loopbackCallbackUrl, redirectRegistered, staleCallbackUrl, tailnetCallbackUrl } from "../google/redirect.js";
import { disconnectGoogle, endedConnection, googleConnection, replaceCredentials } from "../runtime/disconnect.js";
import { askOf, deletedRules, removedRules, serveRoute, sleep, tailscaleDnsName, tailscaleServeStatus, UNKNOWN, validCallbackHost, writeConfigValue, type Command, type IO } from "./shared.js";
import { paths } from "../setup/paths.js";

/**
 * one Google sign-in through the callback route or a pasted address. Gmail, Google Calendar and Google Drive share it.
 * `reconsent` asks again for every Warden scope and keeps the scopes that the account granted before.
 */
async function googleSignIn(io: IO, config: Config, accounts: App["emailAccounts"],
  o: { accountId: string; address: string; path: "mcp" | "api"; paste: boolean; reconsent: boolean }): Promise<{ client: GoogleClient; set: TokenSet }> {
  const client = googleClient(config, loadEnv());
  const loopback = loopbackCallbackUrl(config.email.paste_port);
  // The tailnet route is the default when it is set up and Google lists it. Otherwise the loopback address with its own listener.
  let redirectUri = loopback;
  let tailnet = false;
  if (!o.paste && config.email.callback_url) {
    const problem = await tailnetCallbackProblem(config, client, io.fetch);
    if (problem) io.out(`${problem} Using the loopback address instead: ${loopback}`);
    else { redirectUri = config.email.callback_url; tailnet = true; }
  }
  const { verifier, challenge } = pkcePair();
  const state = newState();
  accounts.createSession({ state, account_id: o.accountId, address: o.address.toLowerCase(), path: o.path, redirect_uri: redirectUri, code_verifier: verifier });
  io.out(`Open this link and sign in as ${o.address}:`);
  const link = authorizationUrl(client, { redirectUri, state, challenge, loginHint: o.address, reconsent: o.reconsent });
  io.out(link);
  // The setup wizard opens the page. The command alone only prints it. Nothing waits for the browser: the callback can arrive before the opener returns.
  const openPage = () => { void (async () => io.openUrl?.(link))().catch((error: Error) => io.err(`The browser did not open (${error.message}). Open the link above.`)); };
  let code: string | null = null;
  if (!tailnet) {
    const pasted = await loopbackCallback(io, config.email.paste_port, state, o.paste, openPage);
    const selected = new URL(redirectUri);
    if (pasted.origin !== selected.origin || pasted.pathname !== selected.pathname || pasted.username || pasted.password || pasted.hash)
      throw new Error("The pasted address does not match the callback address.");
    if (pasted.searchParams.get("state") !== state) throw new Error("The pasted address belongs to another sign-in.");
    const error = pasted.searchParams.get("error") ?? undefined;
    code = pasted.searchParams.get("code");
    if ((!code && !error) || (code && error) || (code && code.length > 2048) || (error && error.length > 256)
      || ["state", "code", "error"].some((key) => pasted.searchParams.getAll(key).length > 1))
      throw new Error("Invalid sign-in callback.");
    const completed = accounts.completeSession(state, { code: code ?? undefined, error });
    if (completed !== "ok") throw new Error("This sign-in expired or was used.");
    if (error) { accounts.consumeSession(state); throw new Error("Google refused the sign-in."); }
  } else {
    // The Warden server already listens on the tailnet route.
    openPage();
    io.out(`Waiting for the sign-in (${waitMinutes(io)} minutes)...`);
    for (let waited = 0; waited < waitMinutes(io) * 60_000 && !code; waited += 1000) {
      const row = accounts.session(state);
      if (row?.error) { accounts.consumeSession(state); throw new Error("Google refused the sign-in."); }
      code = row?.code ?? null;
      if (!code) await sleep(1000);
    }
    if (!code) throw new Error("No sign-in arrived. Run warden doctor, or add --paste.");
  }
  if (!code) throw new Error("The address has no sign-in code.");
  const session = accounts.session(state)!;
  accounts.consumeSession(state);
  const set = await exchangeCode(client, { code, verifier: session.code_verifier, redirectUri });
  return { client, set };
}

/** The time for one sign-in. A setup that nobody watches must not wait as long as a person at the keyboard. */
const waitMinutes = (io: IO): number => io.noInput ? 5 : SESSION_MS / 60_000;

/** Why the tailnet callback cannot be used now, or null when it can. A check that cannot run does not block it. */
async function tailnetCallbackProblem(config: Config, client: GoogleClient, fetchImpl?: typeof fetch): Promise<string | null> {
  const callback = new URL(config.email.callback_url!);
  const status = tailscaleServeStatus();
  if (status !== null) {
    const route = serveRoute(status, callback.hostname, config.port, Number(callback.port || 443));
    if (route.funnel) return "The callback port has Funnel on, so Warden does not use it.";
    if (!route.found) return `The Tailscale route for ${callback.origin} is missing (see warden google setup).`;
  }
  if (await redirectRegistered(client.authUrl, client.clientId, callback.href, fetchImpl) === false) {
    return `The Google client does not list ${callback.href} as a redirect URI yet (see warden google setup).`;
  }
  return null;
}

/**
 * The loopback sign-in: a listener on 127.0.0.1 gets the browser's redirect when the sign-in runs on this Mac.
 * From another computer, the browser shows an error page, and the owner pastes its address. Both wait at once.
 * The listener starts first, then the browser opens.
 *
 * When nobody can answer (io.noInput), Warden never reads stdin. It waits only for the browser, for at most 5 minutes, and stops at
 * once when the listener cannot start.
 */
async function loopbackCallback(io: IO, port: number, state: string, pasteOnly: boolean, openPage: () => void): Promise<URL> {
  const prompt = askOf(io);
  const minutes = waitMinutes(io);
  const pasteQuestion = "Paste the address: ";
  if (pasteOnly) {
    io.out("After the sign-in, the browser shows an error page. Copy the full address from the address bar.");
    return pastedUrl(await prompt(pasteQuestion));
  }
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), minutes * 60_000);
  try {
    io.out("Signing in on this computer? The browser comes back to Warden by itself.");
    if (!io.noInput) io.out("Signing in on another computer? The browser shows an error page. Copy its full address and paste it here.");
    const never = new Promise<URL>(() => {});
    const timeout = new Promise<URL>((_, reject) => stop.signal.addEventListener("abort", () => reject(new Error(`No sign-in arrived in ${minutes} minutes.`))));
    let listener = never;
    const ready = new Promise<void>((resolve) => {
      listener = listenLoopback(port, state, stop.signal, resolve).catch((error: Error) => {
        if (stop.signal.aborted) return never;
        if (io.noInput) throw new Error(`The loopback listener could not start on port ${port} (${error.message}).`);
        resolve();
        io.err(`The loopback listener could not start on port ${port} (${error.message}). Paste the address instead.`);
        return never;
      });
    });
    await Promise.race([ready, listener, timeout]);
    openPage();
    // An empty line is no answer, so it does not end the sign-in. The browser can still come back.
    const pasted = io.noInput ? never : prompt(pasteQuestion, stop.signal).then((line) => line.trim() ? pastedUrl(line) : never);
    return await Promise.race([listener, pasted, timeout]);
  } finally { clearTimeout(timer); stop.abort(); }
}

/** The error never repeats the text: it can hold a sign-in code. */
function pastedUrl(text: string): URL {
  const line = text.trim();
  if (!line) throw new Error("Nothing was pasted.");
  try { return new URL(line); } catch { throw new Error("Paste the full address from the address bar, not only the code."); }
}

const ACTIONS = ["check", "connect", "disconnect", "list", "path", "reconsent", "setup"];

export const google: Command = async (sub, rest, { io, openManaged }) => {
  if (!ACTIONS.includes(sub ?? "")) return UNKNOWN;
  loadEnv();
  const { config, app } = openManaged();
  const accounts = app.emailAccounts;
  const checkSelected = async (account: EmailAccountRow, accept = false) => {
    const r = await checkAccount({ ...app.emailCheckDependencies, account, accept });
    for (const line of r.lines) (r.status === "ok" ? io.out : io.err)(line);
    return r.status === "ok" ? 0 : 1;
  };
  const tokens = new TokenStore(paths.googleDir(), () => googleClient(config, loadEnv()));
  const scopeReport = (id: string, scope: string, path: EmailAccountRow["path"]) => {
    // One line of the scopes that the account has, then one line for each connector that is off or partly off.
    const calendar = calendarAccessOf(scope);
    const drive = driveAccessOf(scope);
    const gmail = gmailAccessOf(scope);
    const have = [gmail.write ? "Gmail read and write" : "Gmail read", ...(calendar.write ? ["Google Calendar read", "Google Calendar events"] : calendar.read ? ["Google Calendar read"] : []),
      ...(drive.write ? ["Google Drive read and write"] : drive.read ? ["Google Drive read"] : [])];
    io.out(`Scopes: ${have.join(", ")}.`);
    if (!gmail.write) io.err(`Changes to Gmail are off. To turn them on, run warden google reconsent ${id} and tick the Gmail boxes.`);
    else if (path !== "api") io.err(`Changes to Gmail need the Gmail API path. To turn them on, run warden google path ${id} api.`);
    // the same read-only rule as the MCP tools and the Connections page.
    if (calendar.read && !calendar.write) io.err(`New Google Calendar events are off, and so are changes of events. To turn them on, run warden google reconsent ${id} and tick the calendar boxes.`);
    else if (!calendar.read) io.err(`Google Calendar is off (missing ${calendar.missing.map((m) => m.replace(/^.*\//, "")).join(", ")}). To turn it on, run warden google reconsent ${id} and tick the calendar boxes.`);
    if (drive.read && !drive.write) io.err(`Changes to Drive files are off. To turn them on, run warden google reconsent ${id} and tick the Drive boxes.`);
    else if (!drive.read) io.err(`Google Drive is off. To turn it on, run warden google reconsent ${id} and tick the Drive boxes.`);
  };
  if (sub === "setup") {
    const { values } = parseArgs({ args: rest, options: { host: { type: "string" }, "write-config": { type: "boolean" } } });
    const host = values.host ?? tailscaleDnsName();
    if (host && !validCallbackHost(host)) throw new Error("Use a Tailscale DNS host, such as mac.example.ts.net.");
    if (!host) throw new Error("No Tailscale MagicDNS name. Start Tailscale, or pass --host <name>.ts.net.");
    const callback = tailnetCallbackUrl(host);
    const paste = loopbackCallbackUrl(config.email.paste_port);
    let credentials = true;
    try { googleClient(config, loadEnv()); io.out("Google client: found in .env."); } catch (e) { credentials = false; io.err((e as Error).message); }
    io.out(`Register these two redirect URIs on the Google "Web application" client:\n  ${callback}\n  ${paste}`);
    io.out("In Google Cloud Console: APIs & Services, then Credentials, then your OAuth client, then Authorized redirect URIs.");
    io.out("Until the first one is registered, sign-in uses the second one, with a listener on this Mac.");
    const route = serveRoute(tailscaleServeStatus(), host, config.port);
    if (route.found && !route.funnel) io.out(`Tailscale route: found on port ${TAILNET_CALLBACK_PORT}, tailnet only.`);
    else {
      io.err(route.funnel ? `Tailscale route: Funnel is ON for port ${TAILNET_CALLBACK_PORT}. Turn it off: the callback must stay inside the tailnet.`
        : "Tailscale route: missing. Run this command (tailnet only, never Funnel):");
      io.err(`  tailscale serve --bg --https=${TAILNET_CALLBACK_PORT} --set-path=${CALLBACK_PATH} http://127.0.0.1:${config.port}${CALLBACK_PATH}`);
    }
    if (staleCallbackUrl(config.email.callback_url) && !values["write-config"]) io.err(`email.callback_url uses the old port 8443. Run warden google setup --write-config to move it to ${callback}.`);
    if (values["write-config"]) { writeConfigValue(["email", "callback_url"], callback); io.out(`Saved email.callback_url = ${callback}`); }
    return credentials && route.found && !route.funnel ? 0 : 1;
  }
  if (sub === "connect") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true,
      options: { id: { type: "string" }, path: { type: "string" }, paste: { type: "boolean" } } });
    const address = normalizeAddress(positionals[0] ?? "");
    const path = (values.path ?? "api") as "mcp" | "api";
    if (!address || !values.id || positionals.length !== 1) throw new Error("Usage: warden google connect <address> --id <id> [--path api|mcp] [--paste]");
    if (!["mcp", "api"].includes(path)) throw new Error("--path must be mcp or api.");
    if (accounts.get(values.id)) throw new Error(`Account "${values.id}" exists. Run warden google disconnect ${values.id} first.`);
    // An unfinished disconnect, or files that Warden cannot access, stop the command here, before the owner signs in.
    endedConnection(app, { provider: "google", account: values.id });
    const { client, set } = await googleSignIn(io, config, accounts, { accountId: values.id, address, path, paste: values.paste ?? false, reconsent: false });
    let signedIn: string;
    let leftover = 0;
    try {
      signedIn = await fetchProfileAddress(config.email.google.gmail_api, set.access_token);
      if (signedIn !== address) throw new Error(`You signed in as ${signedIn}, not ${address}. Nothing was stored.`);
      leftover = replaceCredentials(app, { provider: "google", account: values.id }, set, () => {
        accounts.add(values.id!, signedIn, path);
        accounts.setStatus(values.id!, "unavailable", "check_required");
        tokens.save(values.id!, set);
      });
    } catch (refusal) {
      try { await revokeToken(client, set.refresh_token); }
      catch (revocation) { throw new TokenRefusalError(refusal, revocation as import("../google/oauth.js").RevocationError); }
      throw refusal;
    }
    io.out(`Connected ${signedIn} as "${values.id}" (path ${path}).`);
    if (leftover) io.out(`${deletedRules(leftover, "Google")} from an earlier connection.`);
    scopeReport(values.id, set.scope, path);
    return await checkSelected(accounts.get(values.id)!);
  }
  if (sub === "reconsent") {
    // sign in again for the union of scopes (Gmail read, Gmail changes, Calendar read, Calendar events, Drive read, Drive). Gmail keeps working meanwhile.
    // It also renews a sign-in that Google ended. The account is optional when there is only one.
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { paste: { type: "boolean" } } });
    if (positionals.length > 1) throw new Error("Usage: warden google reconsent [<id>] [--paste]");
    const list = accounts.list();
    const wanted = positionals[0];
    const matches = wanted ? list.filter((a) => a.id === wanted || a.address === wanted.toLowerCase()) : list;
    if (!list.length) throw new Error("No Google account yet. Run warden google connect <address> --id <id>.");
    if (!matches.length) throw new Error(`No Google account "${wanted}". Accounts: ${list.map((a) => a.id).join(", ")}.`);
    if (matches.length > 1) throw new Error(`Several Google accounts. Give one: ${list.map((a) => a.id).join(", ")}.`);
    const account = matches[0]!;
    // An unfinished disconnect, or files that Warden cannot access, stop the command here, before the owner signs in.
    endedConnection(app, { provider: "google", account: account.id });
    const from = googleConnection(app, account);
    const { client, set } = await googleSignIn(io, config, accounts, { accountId: account.id, address: account.address, path: account.path,
      paste: values.paste ?? false, reconsent: true });
    let signedIn: string;
    try { signedIn = await fetchProfileAddress(config.email.google.gmail_api, set.access_token); }
    catch (error) {
      // Revocation would also end the grant that Gmail uses now. Keep the old token and drop the new one.
      throw new Error(`Warden could not check the signed-in address. Nothing was changed. Try again. (${(error as Error).message})`);
    }
    if (signedIn !== account.address) {
      // Another Google user signed in. Its new grant is not this account's grant, so revoke it.
      try { await revokeToken(client, set.refresh_token); }
      catch (revocation) { throw new TokenRefusalError(new Error(`You signed in as ${signedIn}, not ${account.address}. Nothing was changed.`), revocation as import("../google/oauth.js").RevocationError); }
      throw new Error(`You signed in as ${signedIn}, not ${account.address}. Nothing was changed.`);
    }
    // An account without its token is a removal that did not finish, so its old allow rules go.
    let leftover: number;
    try {
      leftover = replaceCredentials(app, { provider: "google", account: account.id }, set, () => {
        tokens.save(account.id, set);
        accounts.setStatus(account.id, "unavailable", "check_required");
      }, from);
    } catch (refusal) {
      // The account is gone, so nothing uses the new grant. While an account has this address, a revocation would end its access too.
      if (!accounts.byAddress(signedIn)) {
        try { await revokeToken(client, set.refresh_token); }
        catch (revocation) { throw new TokenRefusalError(refusal, revocation as import("../google/oauth.js").RevocationError); }
      }
      throw refusal;
    }
    io.out(`Signed in again as ${signedIn} for "${account.id}".`);
    if (leftover) io.out(`${deletedRules(leftover, "Google")} from an earlier connection.`);
    scopeReport(account.id, set.scope, account.path);
    return await checkSelected(accounts.get(account.id)!);
  }
  if (sub === "list") {
    // The plain record keeps its 7 fields, because scripts read it. --extended adds the Gmail field at the end.
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { extended: { type: "boolean" } } });
    if (positionals.length) return UNKNOWN;
    const access = new Map(gmailAccess(accounts, tokens).map((g) => [g.account.id, g]));
    const rows: GoogleRow[] = [];
    for (const a of accounts.list()) {
      let calendar: GoogleRow["calendar"] = "off";
      let drive: GoogleRow["drive"] = "off";
      const mail = access.get(a.id);
      const gmail: GoogleRow["gmail"] = mail?.write ? "on" : mail?.read ? "read" : "off";
      try {
        const saved = tokens.load(a.id);
        const calendarScopes = saved ? calendarAccessOf(saved.scope) : null;
        if (calendarScopes?.read) calendar = calendarScopes.write ? "on" : "read";
        const access = saved ? driveAccessOf(saved.scope) : null;
        if (access?.read) drive = access.write ? "on" : "read";
      } catch { /* the status shows it */ }
      if (io.ui?.tty) rows.push({ ...a, calendar, drive, gmail });
      else io.out(`${a.id}\t${a.address}\t${a.path}\t${a.status}${a.status_detail ? ` (${a.status_detail})` : ""}\t${a.checked_at ?? "-"}\tcalendar:${calendar}\tdrive:${drive}${values.extended ? `\tgmail:${gmail}` : ""}`);
    }
    if (io.ui?.tty) for (const line of renderGoogle(io.ui, rows)) io.out(line);
    return 0;
  }
  if (sub === "path") {
    const [id, path] = rest;
    if (rest.length !== 2 || !id || !path || !["mcp", "api"].includes(path)) throw new Error("Usage: warden google path <id> <mcp|api>");
    accounts.setPath(id, path as "mcp" | "api");
    accounts.setStatus(id, "unavailable", "check_required");
    // Keep the pinned fingerprint and tool_blocked flag across both path changes.
    io.out(`Account "${id}" now uses the ${path} path.`);
    return await checkSelected(accounts.get(id)!);
  }
  if (sub === "disconnect") {
    const id = rest[0];
    if (rest.length !== 1 || !id || !accounts.get(id)) throw new Error("Usage: warden google disconnect <id>");
    const { deleted, damaged } = await disconnectGoogle(app, id, async (set) => { if (set) await revokeToken(googleClient(config, loadEnv()), set.refresh_token); });
    io.out(damaged ? `Disconnected "${id}".` : `Disconnected "${id}". Google access is revoked.`);
    if (damaged) io.err("The token file was damaged, so Warden could not revoke its access at Google. Remove Warden's access in your Google account: https://myaccount.google.com/connections");
    const last = !accounts.list().length;
    io.out(removedRules(deleted, last ? "Gmail, Google Calendar and Google Drive" : `the Google account "${id}"`));
    if (!last) io.out("Always allow rules that name no account stay, because another Google account is connected.");
    return 0;
  }
  if (sub === "check") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { accept: { type: "boolean" } } });
    if (positionals.length > 1) throw new Error("Give at most one account ID.");
    const targets = positionals[0] ? [accounts.get(positionals[0])].filter((a): a is EmailAccountRow => !!a) : accounts.list();
    if (!targets.length) throw new Error("No such account. Run warden google list.");
    let failed = 0;
    for (const account of targets) failed += await checkSelected(account, values.accept ?? false);
    return failed ? 1 : 0;
  }
  return UNKNOWN;
};
