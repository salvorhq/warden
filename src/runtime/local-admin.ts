/**
 * The local AdminApi: the owner's commands, in the process that owns the customer file (refactor plan, section 3.2).
 * Each command calls the stores of one context. A write command is one synchronous transaction inside the store.
 */
import type { App } from "../app.js";
import { AuditChainMonitor, type ChainOptions, type ChainStatus } from "../application/audit-chain.js";
import { revokeAllDevices } from "../device-pairing.js";
import { calendarAccess } from "../calendar/accounts.js";
import { driveAccess } from "../drive/accounts.js";
import type { CheckResult } from "../messages/types.js";
import { WhatsAppSource } from "../messages/whatsapp.js";
import { SettingRefusedError, type AdminApi, type AgentsAdmin, type ConnectionsStatus } from "../ports/admin.js";
import type { ConfigProvider } from "../ports/config.js";
import { recentAutoAccepts, toolChangePatch } from "../upstream/trust.js";
import { ensureWebToken, rotateWebToken } from "../web/auth.js";
import { gmailAccess } from "../gmail/accounts.js";
import { vaultDefaultOf } from "../web/pages/rules.js";
import { RuleChanges, SELF_HOSTED_WRITES, SOURCE_WRITES } from "../web/rule-changes.js";
import { allowRefusal, connectionMark } from "./disconnect.js";
import type { WebhookStore } from "./webhooks.js";

const WHATSAPP_PAGE_WAIT_MS = 750;

export interface LocalAdminOptions {
  /** The settings reader and writer of this context. */
  settings: ConfigProvider;
  /** Default: the web token of the context. */
  webTokenPath?: string;
  now?: () => number;
  chain?: ChainOptions;
  /** Only the web server starts a reader check before the first status request. */
  warmWhatsApp?: boolean;
}

export interface LocalAdmin {
  admin: AdminApi;
  /** One full check of the audit chain, now. The web app calls it one time at startup, before it serves. */
  checkChain(): ChainStatus;
  /** Stops the admin timers. It does not close the context. */
  close(): void;
}

const localAgentSettings = (webhooks: WebhookStore): Required<Pick<AgentsAdmin, "settings" | "saveSettings" | "removeWebhook">> => ({
  settings: async (id) => webhooks.settings(id),
  saveSettings: (id, input, authorized) => webhooks.save(id, input, authorized),
  removeWebhook: async (id, revision) => webhooks.remove(id, revision),
});

export function localAdmin(app: App, options: LocalAdminOptions): LocalAdmin {
  const now = options.now ?? Date.now;
  // The hosted profile only reads Gmail and cannot change an event: no rule for these writes, and no Gmail write access in the status.
  const { hosted } = app.profile;
  const changes = new RuleChanges(app.db, app.rules, app.audit, () => new Date(now()), vaultDefaultOf(app), hosted ? SOURCE_WRITES : SELF_HOSTED_WRITES,
    (resource, opened) => allowRefusal(app, resource, opened));
  const chain = new AuditChainMonitor(app.audit, { now, ...options.chain });
  const tokenPath = options.webTokenPath ?? app.paths.web.token;

  let latest: CheckResult | undefined;
  let pageResult: Promise<CheckResult> | undefined;
  let deadline: NodeJS.Timeout | undefined;

  function readerStatus(source: WhatsAppSource): Promise<CheckResult> {
    // Keep sharing the page result even after the deadline, until the reader actually finishes.
    if (pageResult) return pageResult;
    const previous = latest;
    const check = source.check().then((result) => {
      latest = result;
      return result;
    }).finally(() => {
      clearTimeout(deadline);
      pageResult = undefined;
    });
    pageResult = check;
    if (previous) {
      const fallback = new Promise<CheckResult>((resolve) => {
        deadline = setTimeout(() => resolve(previous), WHATSAPP_PAGE_WAIT_MS);
        deadline.unref();
      });
      pageResult = Promise.race([check, fallback]);
    }
    return pageResult;
  }

  async function whatsapp(): Promise<ConnectionsStatus["whatsapp"]> {
    const source = app.messageSource;
    // A reader that was never set up is "not set up", not broken.
    if (!app.whatsappSetUp()) return { ok: false, cause: "not_configured", detail: "The WhatsApp reader is not set up." };
    if (source instanceof WhatsAppSource) return hosted ? source.check() : readerStatus(source);
    if (await source.available()) return { ok: true, chats: (await source.listChats({ includeArchived: true })).length, textMessages: 0, lastMessageAt: null };
    return { ok: false, cause: "not_configured", detail: "No WhatsApp source." };
  }

  if (options.warmWhatsApp && !hosted && app.messageSource instanceof WhatsAppSource) {
    // A page can retry if the startup check throws before it returns a status.
    void whatsapp().catch(() => {});
  }

  const localStatus = async () => ({
    accounts: app.emailAccounts.list(), notion: app.notionStatus(), granola: app.granolaStatus(), superlist: app.superlistStatus(),
    calendar: calendarAccess(app.emailAccounts, app.googleTokens), drive: driveAccess(app.emailAccounts, app.googleTokens),
    ...(hosted ? {} : { gmail: gmailAccess(app.emailAccounts, app.googleTokens) }),
    ...(app.beeper ? { beeper: app.beeper.status() } : {}),
  });

  const admin: AdminApi = {
    agents: {
      list: async () => app.agents.list(),
      get: async (id) => app.agents.get(id),
      add: async (id, opts) => app.agents.add(id, opts),
      setApprovalMode: async (id, mode) => app.agents.setApprovalMode(id, mode),
      rename: async (id, nextId) => app.agents.rename(id, nextId),
      rotate: async (id) => app.agents.rotate(id),
      remove: async (id) => app.agents.remove(id),
      ...(app.webhooks ? localAgentSettings(app.webhooks) : {}),
    },
    rules: {
      list: async () => app.rules.list(),
      get: async (id) => app.rules.get(id),
      create: async (resource, input) => changes.create(resource, input),
      update: async (id, input) => changes.update(id, input),
      remove: async (id, opts) => changes.remove(id, opts?.version),
    },
    approvals: {
      list: async (options) => app.owner.list(options),
      show: async (id) => app.owner.show(id),
      decide: async (id, answer, opts) => app.owner.decide(id, answer, opts?.resource, opts?.by),
      approved: async () => app.owner.approved(),
      withdraw: async (id, opts) => app.owner.withdraw(id, opts?.resource, opts?.by, opts?.version),
      waitState: async (id, at) => app.pending.waitState(id, at),
    },
    connections: {
      enabled: async () => app.enabledSources(),
      localStatus,
      mark: async () => connectionMark(app.db),
      status: async () => ({ whatsapp: await whatsapp(), ...await localStatus() }),
    },
    audit: {
      head: async () => app.audit.head(),
      get: async (seq) => app.audit.get(seq),
      page: async (opts) => app.audit.page(opts),
      tail: async (count) => app.audit.tail(count),
      agents: async (window) => app.audit.agents(window),
      // Through the monitor: it keeps the result of a full check, so chain() never says the opposite after it.
      verify: async (opts) => chain.verify(opts),
      chain: async () => chain.status(),
    },
    trust: {
      state: async () => app.trust.state(),
      modes: async () => {
        try {
          const c = (await options.settings.load()).config;
          return { auto: c.tool_changes.auto_accept, granola: c.granola.trusted, notion: c.notion.trusted, gmail: c.email.google.trusted, superlist: c.superlist.trusted };
        } catch { return undefined; }
      },
      setMode: async (target, mode, by) => {
        // Audit the current state first, so the log shows the state that this change ends.
        app.trust.state();
        // The one settings writer. It validates the result before it replaces the file.
        try {
          await options.settings.update(null, toolChangePatch(target, mode), by);
        } catch (error) {
          throw new SettingRefusedError((error as Error).message);
        }
        return app.trust.state(by);
      },
      recentAutoAccepts: async (limit) => recentAutoAccepts(app.audit, limit),
    },
    vault: {
      list: async () => app.vault.all(),
      set: async (key, value) => app.vault.set(key, value),
      clear: async (key) => app.vault.clear(key),
      importYaml: async (text) => app.vault.importYaml(text),
    },
    webToken: {
      path: tokenPath,
      ensure: async () => ensureWebToken(tokenPath),
      rotate: async () => { const token = rotateWebToken(tokenPath); revokeAllDevices(app.db, now); return token; },
    },
    ...(app.beeper ? { beeper: app.beeper.admin } : {}),
  };
  return {
    admin,
    checkChain: () => chain.checkNow(),
    close: () => { clearTimeout(deadline); chain.close(); },
  };
}
