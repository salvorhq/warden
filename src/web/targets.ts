import type { AnyTenantContext as App } from "../tenant-context.js";
import { ALL_CALENDARS, CALENDAR_ID, CALENDAR_URI, calendarUri, EVENT_URI, isCalendarResource } from "../calendar/uri.js";
import { ALL_DRIVE, driveIdOf, FILE_URI, fileUri, FOLDER_URI, folderUri as driveFolderUri, isDriveResource } from "../drive/uri.js";
import type { OwnerCalendars } from "../calendar/flow.js";
import type { OwnerFolders } from "../drive/flow.js";
import { ALL_BEEPER, beeperAccountUri, isBeeperId, isBeeperResource, parseBeeperAccount, parseBeeperChat } from "../beeper/uri.js";
import { ACCOUNT_ID, accountScope, ALL_EMAIL, parseSelector } from "../messages/email/uri.js";
import { ALL_GRANOLA, folderUri, isGranolaId, isGranolaResource, meetingUri } from "../granola/types.js";
import { ALL_CHATS, CHAT_URI, LABEL_NAME, isMessageResource } from "../messages/types.js";
import { ALL_SUPERLIST, INBOX, isSuperlistRuleTarget, listUri, normalizeUuid } from "../superlist/types.js";
import { ALL_NOTION, databaseUri, isNotionResource, normalizeNotionId, pageUri } from "../notion/types.js";

/**
 * The agent of a rule form as the server saves it: without the spaces around it, and an empty value means any agent.
 * checkRuleInput and each page use this one function, so a question never names another agent than the saved rule.
 */
export const ruleAgent = (value: string): string => value.trim() || "*";

/** the target kinds that the rule form offers. Each kind maps to one resource URI form of the existing rule model. */
export const TARGET_KINDS = {
  "email-address": "Email address",
  "email-domain": "Email domain",
  "email-account": "Email account",
  "email-all": "All email",
  "whatsapp-chat": "WhatsApp chat or contact",
  "whatsapp-all": "All WhatsApp chats",
  "granola-all": "All Granola meetings",
  "granola-folder": "Granola folder",
  "granola-meeting": "One Granola meeting",
  "notion-all": "All of Notion",
  "notion-page": "Notion page",
  "notion-database": "Notion database",
  "superlist-list": "Superlist list",
  "superlist-inbox": "Superlist inbox",
  "superlist-all": "All of Superlist",
  "gcal-calendar": "Google calendar",
  "gcal-all": "All Google calendars",
  "gdrive-folder": "Google Drive folder",
  "gdrive-file": "Google Drive file",
  "gdrive-all": "All of Google Drive (full access)",
  "beeper-chat": "Beeper chat",
  "beeper-account": "Beeper account",
  "beeper-all": "All Beeper chats",
  label: "Label",
  vault: "Vault item",
} as const;
export type TargetKind = keyof typeof TARGET_KINDS;

/** the words of the rule sentence. `phrase` reads after the verb ("to read"); `ask` is the label of the value field. */
export const TARGET_FORM: Record<TargetKind, { phrase: string; ask: string; placeholder: string }> = {
  "email-address": { phrase: "emails from", ask: "Email address", placeholder: "name@bank.example" },
  "email-domain": { phrase: "emails from anyone at", ask: "Website of the sender", placeholder: "bank.example" },
  "email-account": { phrase: "email in the account", ask: "Account name", placeholder: "work" },
  "email-all": { phrase: "all your email", ask: "", placeholder: "" },
  "whatsapp-chat": { phrase: "the WhatsApp chat with", ask: "Contact or group name", placeholder: "Marta" },
  "whatsapp-all": { phrase: "all your WhatsApp chats", ask: "", placeholder: "" },
  "granola-all": { phrase: "all your Granola meetings", ask: "", placeholder: "" },
  "granola-folder": { phrase: "the Granola folder", ask: "Folder name", placeholder: "Team" },
  "granola-meeting": { phrase: "one Granola meeting", ask: "Meeting link", placeholder: "granola:meeting:…" },
  "notion-all": { phrase: "all your Notion pages", ask: "", placeholder: "" },
  "notion-page": { phrase: "the Notion page", ask: "Page link", placeholder: "notion.so/Page-…" },
  "notion-database": { phrase: "the Notion database", ask: "Database link", placeholder: "notion.so/Page-…" },
  "superlist-list": { phrase: "the Superlist list", ask: "List name or ID", placeholder: "Client work" },
  "superlist-inbox": { phrase: "your Superlist inbox", ask: "", placeholder: "" },
  "superlist-all": { phrase: "all of Superlist", ask: "", placeholder: "" },
  "gcal-calendar": { phrase: "the Google calendar", ask: "Calendar name", placeholder: "Family" },
  "gcal-all": { phrase: "all your Google calendars", ask: "", placeholder: "" },
  "gdrive-folder": { phrase: "the Drive folder", ask: "Folder name or link", placeholder: "Finance" },
  "gdrive-file": { phrase: "the Drive file", ask: "File link", placeholder: "docs.google.com/document/d/…" },
  "gdrive-all": { phrase: "all your Google Drive", ask: "", placeholder: "" },
  "beeper-chat": { phrase: "the Beeper chat", ask: "Chat target from Activity", placeholder: "beeper:chat:…" },
  "beeper-account": { phrase: "the Beeper account", ask: "Account ID or network", placeholder: "Telegram" },
  "beeper-all": { phrase: "all your Beeper chats", ask: "", placeholder: "" },
  label: { phrase: "anything labelled", ask: "Label", placeholder: "legal" },
  vault: { phrase: "your private detail", ask: "Name of the detail", placeholder: "person_dob" },
};

/** The label of the value field where Warden can also change Gmail. A rule there covers recipients too, not only senders. */
export const GMAIL_TARGET_ASK: Partial<Record<TargetKind, string>> = { "email-domain": "Email domain" };

export class TargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TargetError";
  }
}

export function isTargetKind(value: string): value is TargetKind {
  return Object.hasOwn(TARGET_KINDS, value);
}

/** the calendar and folder listers of the rule form. They report failed accounts, so a name or 'primary' is never a guess. */
export type CalendarLister = () => Promise<OwnerCalendars>;
export type FolderLister = () => Promise<OwnerFolders>;
/** A fresh list waits at most this long. The owner saves a rule, so it can wait longer than a page. */
const LIST_WAIT_MS = 5_000;

async function within<T>(list: (() => Promise<T>) | undefined): Promise<T | null> {
  if (!list) return null;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([list(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), LIST_WAIT_MS); })]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * a calendar name, "primary", a calendar ID or a calendar URI. A name must match exactly one calendar.
 * "primary" becomes the real ID of the primary calendar of the Google account. Agent calls use the real ID,
 * so a rule on gcal:calendar:primary would never match. If Warden cannot find exactly one primary calendar, it saves nothing.
 * "primary" needs exactly one account with calendar access, and its list must not fail. A name needs every list.
 * Otherwise Warden saves nothing. A calendar ID needs no list.
 */
async function resolveCalendar(value: string, list: CalendarLister | undefined): Promise<string> {
  if (!value) throw new TargetError("Give the name of a calendar.");
  const id = CALENDAR_URI.exec(value)?.[1] ?? value;
  const report = await within(list);
  const options = report?.calendars ?? [];
  if (id.toLowerCase() === "primary") {
    if (report?.failed.length) {
      throw new TargetError(`Warden cannot find your primary Google calendar now, so it did not save the rule. It cannot read the calendars of ${report.failed.join(", ")}. Try again, or give the calendar name or ID.`);
    }
    if (report && report.accounts.length > 1) {
      throw new TargetError(`Several Google accounts have calendar access: ${report.accounts.join(", ")}. Warden cannot tell which primary calendar you mean, so it did not save the rule. Choose the calendar by its name or ID.`);
    }
    const primaries = options.filter((o) => o.primary);
    if (primaries.length === 1) return primaries[0]!.resource;
    if (primaries.length > 1) throw new TargetError(`Several calendars are marked primary: ${primaries.map((o) => `${o.name} (${o.detail ?? "?"})`).join(", ")}. Choose the calendar by its name or ID.`);
    throw new TargetError("Warden cannot find your primary Google calendar now, so it did not save the rule. Try again, or give the calendar name or ID.");
  }
  const byId = options.find((o) => o.resource === calendarUri(id));
  if (byId) return byId.resource;
  // A Google calendar ID always has an @. A plain word is a name.
  const isId = id.includes("@") && CALENDAR_ID.test(id);
  // a calendar of the failed account can have the same name, so a name match is a guess.
  if (report?.failed.length && !isId) {
    throw new TargetError(`Warden cannot read the calendars of ${report.failed.join(", ")} now, so it did not save the rule. Try again, or give the calendar ID.`);
  }
  const named = options.filter((o) => o.name.toLowerCase() === value.toLowerCase());
  if (named.length === 1) return named[0]!.resource;
  if (named.length > 1) throw new TargetError(`Several calendars have this name: ${named.map((o) => `${o.name} (${o.detail ?? "?"})`).join(", ")}. Give the calendar ID instead.`);
  if (isId) return calendarUri(id);
  throw new TargetError(options.length ? "No Google calendar has this name." : "Warden cannot list your calendars now. Give the calendar ID, such as name@example.com.");
}

/**
 * a Drive folder name, link, URI or ID. A name must match exactly one of the owner's folders. An exact ID wins over a name.
 * a name needs the full list of every account. A folder of a failed account, or past the page limit, can have the same name.
 */
async function resolveFolder(value: string, list: FolderLister | undefined): Promise<string> {
  if (!value) throw new TargetError("Give the name or the link of a Drive folder.");
  const report = await within(list);
  const options = report?.folders ?? [];
  const byId = options.find((o) => o.resource === driveFolderUri(value));
  if (byId) return byId.resource;
  const linkLike = value.includes("/") || value.startsWith("gdrive:");
  if (report && !linkLike) {
    if (report.failed.length) throw new TargetError(`Warden cannot read the Drive folders of ${report.failed.join(", ")} now, so it did not save the rule. Give the folder link from Google Drive.`);
    if (report.truncated.length) throw new TargetError(`Warden cannot list all your Drive folders (${report.truncated.join(", ")} has too many), so it did not save the rule. Give the folder link from Google Drive.`);
  }
  const named = options.filter((o) => o.name.toLowerCase() === value.toLowerCase());
  if (named.length === 1) return named[0]!.resource;
  if (named.length > 1) throw new TargetError(`Several Drive folders have this name: ${named.slice(0, 10).map((o) => `${o.name} (${o.detail ?? "?"})`).join(", ")}. Give the folder link instead.`);
  // A link or URI is exact. A bare ID must be one that Warden can list, so a mistyped name does not become a rule on nothing.
  const linked = linkLike ? driveIdOf(value, "folder") : null;
  // "root" is Google's alias for My Drive. Drive reports the real ID in every parent chain, so a rule on the alias would match nothing.
  if (linked === "root") throw new TargetError("Choose My Drive by its name, so Warden can use its real folder ID.");
  if (linked) return driveFolderUri(linked);
  throw new TargetError(options.length ? "No Drive folder has this name. Give the folder link from Google Drive." : "Warden cannot list your Drive folders now. Give the folder link from Google Drive.");
}

/**
 * A Superlist list ID, or a name that matches exactly one list. An ID needs no list of names. Superlist can cut a long
 * list of names, and then a second list can have the same name, so Warden saves nothing.
 */
async function resolveList(app: Partial<Pick<App, "superlistLists">>, value: string): Promise<string> {
  if (!value) throw new TargetError("Give the name of a Superlist list.");
  const id = normalizeUuid(value.replace(/^superlist:/, ""), "list");
  if (id) return listUri(id);
  const found = await within(app.superlistLists);
  if (!found) throw new TargetError("Superlist is not available now, so Warden cannot look up this list. Try again later.");
  const matches = found.lists.filter((l) => l.name.trim().toLowerCase() === value.toLowerCase());
  if (matches.length > 1) throw new TargetError(`Several Superlist lists have this name. Give the list ID instead: ${matches.slice(0, 10).map((l) => l.resource.slice("superlist:list:".length)).join(", ")}.`);
  if (found.truncated) throw new TargetError("Superlist did not return all your lists, so Warden did not save the rule. Give the list ID instead.");
  if (!matches.length) throw new TargetError("No Superlist list has this name.");
  return matches[0]!.resource;
}

/** A WhatsApp chat URI or chat ID (JID), with no lookup of a name. */
export function exactChat(raw: string): string {
  const value = raw.trim();
  const uri = CHAT_URI.test(value) ? value : `whatsapp://chat/${value}`;
  if (!CHAT_URI.test(uri)) throw new TargetError("Give the WhatsApp chat ID, such as 15551234567@s.whatsapp.net.");
  return uri;
}

/** Turn form input into one resource URI. A WhatsApp name must match exactly one chat. */
export async function resolveTarget(app: Pick<App, "vault" | "messageSource"> & Partial<Pick<App, "granolaFolders" | "superlistLists" | "beeper">>, kind: TargetKind, raw: string,
  listers: { calendars?: CalendarLister; driveFolders?: FolderLister } = {}): Promise<string> {
  const value = raw.trim();
  switch (kind) {
    case "gcal-all": return ALL_CALENDARS;
    case "gcal-calendar": return resolveCalendar(value, listers.calendars);
    case "gdrive-all": return ALL_DRIVE;
    case "gdrive-folder": return resolveFolder(value, listers.driveFolders);
    case "gdrive-file": {
      const id = value.includes("/") || value.startsWith("gdrive:") ? driveIdOf(value, "file") : null;
      if (!id) throw new TargetError("Give the file link from Google Drive, such as https://docs.google.com/document/d/….");
      return fileUri(id);
    }
    case "beeper-all": return ALL_BEEPER;
    case "beeper-chat":
      if (!parseBeeperChat(value)) throw new TargetError("Give the whole chat target, such as beeper:chat:telegram:…. To find it, open a request for the chat in Activity, then open Details.");
      return value;
    case "beeper-account": {
      if (parseBeeperAccount(value) !== null) return value;
      const accounts = app.beeper?.status().accounts ?? [];
      const byId = accounts.find((a) => a.id === value && isBeeperId(value));
      if (byId) return beeperAccountUri(byId.id);
      const named = accounts.filter((a) => a.network.toLowerCase() === value.toLowerCase());
      if (named.length === 1) return beeperAccountUri(named[0]!.id);
      throw new TargetError(named.length ? "Several Beeper accounts use this network. Give the account ID." : "No chosen Beeper account has this ID or network. The Integrations page shows them.");
    }
    case "email-all": return ALL_EMAIL;
    case "whatsapp-all": return ALL_CHATS;
    case "granola-all": return ALL_GRANOLA;
    case "notion-all": return ALL_NOTION;
    case "superlist-all": return ALL_SUPERLIST;
    case "superlist-inbox": return INBOX;
    case "superlist-list": return resolveList(app, value);
    case "notion-page":
    case "notion-database": {
      // a page link, a database link, a UUID or 32 hex digits. One stored form, so a rule always matches.
      const id = normalizeNotionId(value.replace(/^notion:(?:page|database):/, ""));
      if (!id) throw new TargetError("Give the link of the Notion page. In Notion, use Share > Copy link.");
      return kind === "notion-page" ? pageUri(id) : databaseUri(id);
    }
    case "granola-meeting": {
      const id = value.startsWith("granola:meeting:") ? value.slice("granola:meeting:".length) : value;
      if (!isGranolaId(id)) throw new TargetError("Give the meeting link from the approval request.");
      return meetingUri(id);
    }
    case "granola-folder": {
      if (value.startsWith("granola:folder:") && isGranolaResource(value)) return value;
      if (!value) throw new TargetError("Give the name of a Granola folder.");
      let folders;
      try { folders = await app.granolaFolders!(); }
      catch { throw new TargetError("Granola is not available now, so Warden cannot look up this folder. Try again later."); }
      const matches = folders.filter((f) => f.name.toLowerCase() === value.toLowerCase());
      if (!matches.length) throw new TargetError("No Granola folder has this name.");
      if (matches.length > 1) throw new TargetError("Several Granola folders have this name. Rename one of them in Granola.");
      return folderUri(matches[0]!.id);
    }
    case "email-address": {
      const selector = parseSelector(value);
      if (selector.kind !== "addr") throw new TargetError("Give one email address, such as name@example.com.");
      return selector.uri;
    }
    case "email-domain": {
      const selector = parseSelector(value.includes("@") || value.startsWith("email://") ? value : `@${value}`);
      if (selector.kind !== "domain") throw new TargetError("Give one domain, such as bank.example.");
      return selector.uri;
    }
    case "email-account":
      if (!ACCOUNT_ID.test(value)) throw new TargetError("Give the account name, such as work.");
      return accountScope(value);
    case "label": {
      const name = value.startsWith("label:") ? value.slice(6) : value;
      if (!LABEL_NAME.test(name)) throw new TargetError("Use only a-z, 0-9 and - in a label.");
      return `label:${name}`;
    }
    case "vault": {
      const meta = value ? app.vault.getMeta(value) : undefined;
      if (!meta) throw new TargetError("Warden does not know this private detail. Check its name.");
      return meta.uri;
    }
    case "whatsapp-chat": {
      if (CHAT_URI.test(value)) return value;
      if (!value) throw new TargetError("Give the name of a contact.");
      let matches;
      try {
        if (!(await app.messageSource.available())) throw new Error("unavailable");
        matches = await app.messageSource.resolveChat(value);
      } catch {
        throw new TargetError("WhatsApp is not available now, so Warden cannot look up this name. Try again later.");
      }
      if (!matches.length) throw new TargetError("No WhatsApp chat has this name.");
      if (matches.length > 1) throw new TargetError(`Several chats have this name. Give one chat link instead: ${matches.slice(0, 10).map((c) => `${c.name} (${c.uri})`).join(", ")}`);
      return matches[0]!.uri;
    }
  }
}

/** The kind of an existing resource, for display. */
export function kindOf(resource: string): TargetKind {
  if (resource === ALL_CALENDARS) return "gcal-all";
  if (CALENDAR_URI.test(resource) || EVENT_URI.test(resource)) return "gcal-calendar";
  if (resource === ALL_DRIVE) return "gdrive-all";
  if (FOLDER_URI.test(resource)) return "gdrive-folder";
  if (FILE_URI.test(resource)) return "gdrive-file";
  if (resource === ALL_EMAIL) return "email-all";
  if (resource === ALL_CHATS) return "whatsapp-all";
  if (resource.startsWith("email://addr/")) return "email-address";
  if (resource.startsWith("email://domain/")) return "email-domain";
  if (/^email:[^:]+:\*$/.test(resource)) return "email-account";
  if (resource === ALL_GRANOLA) return "granola-all";
  if (resource.startsWith("granola:folder:")) return "granola-folder";
  if (resource.startsWith("granola:meeting:")) return "granola-meeting";
  if (resource === ALL_NOTION) return "notion-all";
  if (resource.startsWith("notion:page:")) return "notion-page";
  if (resource.startsWith("notion:database:")) return "notion-database";
  if (resource === ALL_SUPERLIST) return "superlist-all";
  if (resource === INBOX) return "superlist-inbox";
  if (isSuperlistRuleTarget(resource)) return "superlist-list";
  if (resource === ALL_BEEPER) return "beeper-all";
  if (resource.startsWith("beeper:account:")) return "beeper-account";
  if (resource.startsWith("beeper:chat:")) return "beeper-chat";
  if (resource.startsWith("label:")) return "label";
  if (resource.startsWith("whatsapp://")) return "whatsapp-chat";
  return "vault";
}

/** Only message, Granola, Notion, Superlist, calendar, Drive and Beeper targets take an operation. Vault rules use '*'. */
export function takesOperation(resource: string): boolean {
  return isMessageResource(resource) || isGranolaResource(resource) || isNotionResource(resource) || isSuperlistRuleTarget(resource) || isCalendarResource(resource) || isDriveResource(resource) || isBeeperResource(resource);
}
