import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import type { TranscribeConfig } from "./extract/transcribe.js";
import { localPaths, type Paths } from "./ports/paths.js";
import { LocalSecretStore } from "./ports/secrets.js";

/** a program or model file. No search in PATH, so only an absolute path or a path in the home folder. */
const localPath = z.string().trim().min(1).max(1024).refine((path) => path.startsWith("/") || path.startsWith("~/"), { message: "Use an absolute path or a path that starts with ~/." });
const decision = z.enum(["allow", "ask", "deny"]);

function safeBind(address: string): boolean {
  if (address === "127.0.0.1") return true;
  const parts = address.split(".").map(Number);
  return parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127;
}

const ConfigSchema = z
  .object({
    bind: z
      .array(z.ipv4())
      .min(1)
      .refine((addresses) => addresses.every(safeBind), {
        message: "bind permits only 127.0.0.1 and Tailscale IPv4 addresses; never 0.0.0.0",
      })
      .refine((addresses) => addresses.includes("127.0.0.1"), { message: "bind must include 127.0.0.1" })
      .refine((addresses) => new Set(addresses).size === addresses.length, { message: "bind contains a duplicate address" }),
    port: z.number().int().min(1).max(65535).default(7410),
    subject: z.object({
      name: z.string().trim().min(1).max(200),
      aliases: z.array(z.string().trim().min(1).max(200)).max(50).default([]),
    }),
    thresholds: z
      .object({
        relevance_min: z.number().min(0).max(1),
        borderline_min: z.number().min(0).max(1),
        purpose_fit_min: z.number().min(0).max(1),
      })
      .default({ relevance_min: 0.6, borderline_min: 0.4, purpose_fit_min: 0.7 })
      .refine((t) => t.borderline_min <= t.relevance_min, {
        message: "borderline_min must be <= relevance_min",
      }),
    defaults: z
      .object({ low: decision, medium: decision, high: decision })
      .default({ low: "allow", medium: "ask", high: "ask" }),
    approval_ttl_hours: z.number().positive().default(24),
    prompt_wait_seconds: z.number().positive().default(45),
    form_probe_until: z.iso.datetime().optional(),
    jev: z
      .object({
        model: z.string().default("typesafe/jev-1.13"),
        base_url: z.url().refine((url) => ["https:", "http:"].includes(new URL(url).protocol), {
          message: "base_url must use HTTP or HTTPS",
        }).default("https://openrouter.ai/api/v1"),
        timeout_ms: z.number().int().positive().default(10000),
      })
      // zod 4: .prefault() parses the default, so the inner defaults apply. .default({}) would not.
      .prefault({}),
    db_path: z.string().optional(),
    email: z.object({
      owner_aliases: z.array(z.email()).default([]),
      callback_url: z.url().optional(),
      paste_port: z.number().int().min(1024).max(65535).default(7412),
      max_body_chars: z.number().int().min(1000).max(200000).default(20000),
      max_pages: z.number().int().min(1).max(10).default(3),
      max_threads: z.number().int().min(1).max(200).default(60),
      max_query_excludes: z.number().int().min(0).max(500).default(100),
      google: z.object({
        auth_url: z.url().default("https://accounts.google.com/o/oauth2/v2/auth"),
        token_url: z.url().default("https://oauth2.googleapis.com/token"),
        revoke_url: z.url().default("https://oauth2.googleapis.com/revoke"),
        gmail_api: z.url().default("https://gmail.googleapis.com/gmail/v1/users/me"),
        gmail_mcp: z.url().default("https://gmailmcp.googleapis.com/mcp/v1"),
        // the Google Calendar REST API v3.
        calendar_api: z.url().default("https://www.googleapis.com/calendar/v3"),
        // the Google Drive REST API v3 and its upload endpoint.
        drive_api: z.url().default("https://www.googleapis.com/drive/v3"),
        drive_upload: z.url().default("https://www.googleapis.com/upload/drive/v3"),
        /** true accepts a changed Gmail MCP tool on its own and writes it to the audit log. A missing tool still blocks. unset is true; false keeps strict pinning. */
        trusted: z.boolean().optional(),
      }).strict().prefault({}),
    }).strict().prefault({}),
    calendar: z.object({
      max_description_chars: z.number().int().min(500).max(100000).default(8000),
      max_range_days: z.number().int().min(1).max(366).default(92),
    }).strict().prefault({}),
    drive: z.object({
      /** The largest file or export that gdrive_read_file returns. */
      max_read_bytes: z.number().int().min(1024).max(25 * 1024 * 1024).default(5 * 1024 * 1024),
      /** Text content is cut to this length and flagged. */
      max_text_chars: z.number().int().min(1000).max(1_000_000).default(100_000),
      /** The largest new content for one write. Drive multipart uploads take up to 5 MiB. */
      max_upload_bytes: z.number().int().min(1024).max(5 * 1024 * 1024).default(5 * 1024 * 1024),
    }).strict().prefault({}),
    attachments: z.object({
      max_bytes: z.number().int().min(1024).max(25 * 1024 * 1024).default(10 * 1024 * 1024),
      handle_ttl_minutes: z.number().int().min(1).max(24 * 60).default(60),
      /** get_attachment with format "text". The extractor runs in a child process. */
      text: z.object({
        timeout_ms: z.number().int().min(1000).max(60_000).default(15_000),
        max_memory_mb: z.number().int().min(64).max(1024).default(256),
        max_chars: z.number().int().min(1000).max(2_000_000).default(200_000),
        /** Jobs that wait for one of the two extractor slots. A job over the cap gets text.status "busy". */
        max_queue: z.number().int().min(0).max(64).default(8),
        /** Run the extractor under /usr/bin/sandbox-exec: no network, no writes. Without sandbox-exec, extraction fails. */
        sandbox: z.boolean().default(true),
      }).strict().prefault({}),
      /** format "text" on a voice note runs ffmpeg and whisper.cpp on this Mac. null: not installed. */
      transcribe: z.object({
        whisper_cli: localPath.nullable().default(null),
        ffmpeg: localPath.default("/opt/homebrew/bin/ffmpeg"),
        model: localPath.nullable().default(null),
        language: z.string().regex(/^(auto|[a-z]{2,3})$/, { message: "Use auto or a language code such as en, nl or pt." }).default("auto"),
        threads: z.number().int().min(1).max(16).default(4),
        timeout_ms: z.number().int().min(1000).max(600_000).default(120_000),
        max_seconds: z.number().int().min(1).max(3600).default(900),
        /** Jobs that wait for the one transcription slot. A job over the cap gets text.status "busy". */
        max_queue: z.number().int().min(0).max(64).default(4),
        sandbox: z.boolean().default(true),
      }).strict().prefault({}),
    }).strict().prefault({}),
    granola: z.object({
      mcp_url: z.url().default("https://mcp.granola.ai/mcp"),
      cache_seconds: z.number().int().min(0).max(3600).default(180),
      calls_per_minute: z.number().int().min(1).max(600).default(60),
      /** true accepts a changed Granola tool on its own and writes it to the audit log. A missing tool still blocks. unset is true; false keeps strict pinning. */
      trusted: z.boolean().optional(),
    }).strict().prefault({}),
    notion: z.object({
      mcp_url: z.url().default("https://mcp.notion.com/mcp"),
      cache_seconds: z.number().int().min(0).max(3600).default(180),
      calls_per_minute: z.number().int().min(1).max(600).default(60),
      /** the most text that one write may carry. */
      max_write_chars: z.number().int().min(100).max(2_000_000).default(200_000),
      /** true accepts a changed Notion tool on its own and writes it to the audit log. A missing tool still blocks. unset is true; false keeps strict pinning. */
      trusted: z.boolean().optional(),
    }).strict().prefault({}),
    /**
     * Tool changes from Granola, Notion and the Gmail MCP path. auto_accept is the default for every connector:
     * false (strict pinning) blocks a changed tool until `check --accept`. A connector's own `trusted` key overrides it.
     */
    tool_changes: z.object({ auto_accept: z.boolean().default(false) }).strict().prefault({}),
    /** The MCP listener: session limits and the optional Unix socket. */
    mcp: z.object({
      /** The most sessions of all agents. A new session over the limit closes the session that was idle the longest. No client gets an error. */
      max_sessions: z.number().int().min(1).max(100_000).default(1024),
      /** The most sessions of one agent. A new session over the limit closes that agent's session that was idle the longest. */
      max_sessions_per_agent: z.number().int().min(1).max(100_000).default(256),
      /** A session with no request for this long is closed. */
      session_idle_minutes: z.number().int().min(1).max(24 * 60).default(60),
      /** Off unless set. Warden then listens on this Unix socket (mode 0600) and on no TCP address. `bind` and `port` are not used. */
      socket_path: z.string().trim().min(1).refine((path) => path.startsWith("/") || path.startsWith("~/"), { message: "Use an absolute path or a path that starts with ~/." })
        .refine((path) => Buffer.byteLength(path) <= 100, { message: "socket_path is too long" }).optional(),
      /** The Host header values that the socket listener accepts. The local proxy in front of the socket sends one of them. */
      socket_hosts: z.array(z.string().trim().min(1).max(253).regex(/^[A-Za-z0-9.-]+(:[0-9]{1,5})?$/, { message: "Use a host name, with an optional port." })).min(1).max(8).default(["localhost"]),
    }).strict().refine((mcp) => mcp.max_sessions_per_agent <= mcp.max_sessions, { message: "mcp.max_sessions_per_agent cannot be above mcp.max_sessions" }).prefault({}),
    /** The owner web app. `warden web serve` reads these defaults. Command line flags override them. */
    web: z.object({
      /** true: setup installs the web app as a launchd service (dev.warden.web), so it starts at login. */
      service: z.boolean().default(false),
      /** The listen addresses. Unset: 127.0.0.1 and the current Tailscale address. */
      hosts: z.array(z.string()).optional(),
      /** Extra Host header names, such as the Tailscale DNS name. Unset: the Tailscale DNS name when a non-loopback address is bound. */
      names: z.array(z.string()).optional(),
      /** HTTPS origins served by a local TLS proxy (tailscale serve), for example https://box.example.ts.net:7443. */
      public_origins: z.array(z.string().url()).default([]),
      port: z.number().int().min(1024).max(65535).default(7420),
      /**
       * The address of the web app as the owner's browser reaches it, such as https://box.example.ts.net:7443. Off unless set.
       * When set, a pending request that waits for the owner carries the optional field approval_url, a link to its approval page.
       * The link shows the request only to a signed-in owner. It does not approve by itself.
       */
      approval_origin: z.string().url().refine((value) => {
        try {
          const u = new URL(value);
          return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password && (u.pathname === "/" || u.pathname === "") && !u.search && !u.hash;
        } catch { return false; }
      }, { message: "Use http(s)://<host>[:port] with no path." }).optional(),
    }).strict().prefault({}),
    /** GAIA (the memory watcher, recall and duplicate proposals). */
    memory: z.object({
      /** GAIA memory is not part of the first public release. Off by default: no memory_recall tool, no capture service. */
      enabled: z.boolean().default(false),
      /** capture Codex session transcripts (user and assistant text only). Off by default: transcripts are sensitive. */
      codex_sessions: z.boolean().default(false),
      /** a session is captured only after it was quiet this many minutes. */
      session_settle_minutes: z.number().int().min(1).max(1440).default(10),
      /** memory_recall for registered agents. Every call is audited. */
      recall: z.object({
        /** allow: every registered agent may recall (the owner's start setting). deny: only the agents below. */
        default: z.enum(["allow", "deny"]).default("allow"),
        /** The hook for tighter permissions later: per agent, an allow flag and the projects and sources it may see. */
        agents: z.record(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/), z.object({
          allow: z.boolean().default(true),
          projects: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
          sources: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
        }).strict()).default({}),
        max_chars_per_item: z.number().int().min(500).max(200_000).default(20_000),
      }).strict().prefault({}),
      /** duplicate and conflict proposals with Jev through OpenRouter. OFF by default: it sends redacted memory text out. */
      dedup: z.object({
        enabled: z.boolean().default(false),
        /** The most pairs that one run sends to Jev. */
        max_pairs: z.number().int().min(1).max(500).default(40),
        /** The most characters of one claim that go out. */
        max_claim_chars: z.number().int().min(50).max(2000).default(400),
      }).strict().prefault({}),
    }).strict().prefault({}),
    whatsapp: z.object({
      db_path: z.string().trim().min(1).optional(),
      socket_path: z.string().trim().min(1).refine((path) => Buffer.byteLength(path) <= 100, { message: "socket_path is too long" }).optional(),
    }).strict().prefault({}),
  })
  .strict();

export type Config = z.infer<typeof ConfigSchema>;

/** A path with "~/" starts in the home folder. */
export function expandHome(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

/** the transcription settings with full paths. */
export function transcribeConfig(config: Config): TranscribeConfig {
  const t = config.attachments.transcribe;
  return { whisperCli: t.whisper_cli === null ? null : expandHome(t.whisper_cli), ffmpeg: expandHome(t.ffmpeg), model: t.model === null ? null : expandHome(t.model),
    language: t.language, threads: t.threads, timeoutMs: t.timeout_ms, maxSeconds: t.max_seconds, maxQueue: t.max_queue, sandbox: t.sandbox };
}

/**
 * The functions below that take no Paths value are for the process edge only (src/cli.ts and the installer code).
 * Each one resolves WARDEN_HOME through localPaths() at the call. Library code takes a Paths value from its context
 * and does not call them.
 */

/** Edge only. Library code uses `paths.home`. */
export function wardenHome(): string {
  return localPaths().home;
}

/** Edge only: the Paths of this process, with the database and socket paths that the config can move. */
export function pathsFor(config: Config, env?: { WARDEN_HOME?: string | undefined }): Paths {
  const socket = config.whatsapp.socket_path;
  return localPaths({ env, db: config.db_path, readerSocket: socket ? expandHome(socket) : undefined });
}

/**
 * The launchd label of a Warden service, such as dev.warden.server. Set WARDEN_SERVICE_PREFIX to run a second
 * install beside the first one, with its own WARDEN_HOME and port.
 */
export function serviceLabel(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const prefix = env.WARDEN_SERVICE_PREFIX?.trim() || "dev.warden";
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(prefix)) throw new Error("WARDEN_SERVICE_PREFIX may use only letters, digits, dots and hyphens.");
  return `${prefix}.${name}`;
}

export function parseConfig(yamlText: string): Config {
  const result = ConfigSchema.safeParse(parse(yamlText) ?? {});
  if (!result.success) {
    const lines = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new Error(`Invalid config:\n${lines.join("\n")}`);
  }
  return result.data;
}

/** The default path is for the edge only. */
export function loadConfig(path = localPaths().configFile): Config {
  if (!existsSync(path)) throw new Error(`Config not found: ${path}. Run "warden setup" first.`);
  return parseConfig(readFileSync(path, "utf8"));
}

/** Edge only. Library code uses `paths.db`. */
export function dbPath(config: Config): string {
  return pathsFor(config).db;
}

/** Spec §4.1: the WhatsApp desktop database. Never copied, never written. */
export const WHATSAPP_DB_RELATIVE = join("Library", "Group Containers", "group.net.whatsapp.WhatsApp.shared", "ChatStorage.sqlite");

export function whatsappDbPath(config: Config): string {
  const configured = config.whatsapp.db_path;
  if (!configured) return join(homedir(), WHATSAPP_DB_RELATIVE);
  return configured.startsWith("~/") ? join(homedir(), configured.slice(2)) : configured;
}

/** the reader program and its socket live under the Warden runtime home. */
/** Edge only. Library code uses `paths.readerSocket`. */
export function whatsappSocketPath(config: Config): string {
  return pathsFor(config).readerSocket;
}

/** Edge only. Library code uses `paths.readerBinary`. */
export function readerPath(): string {
  return localPaths().readerBinary;
}

/**
 * Edge only. The secrets of <home>/.env as a SecretStore. It does not write process.env: one home's secrets stay
 * out of the process globals. A value in the environment of the process still wins over the file, as before.
 * The file is read at the first use of the returned store, not here.
 */
export function loadEnv(home = localPaths().home): LocalSecretStore {
  return new LocalSecretStore({ envFile: join(home, ".env"), env: process.env });
}

/** Edge only. Library code uses `paths.googleDir`. */
export function googleHome(): string {
  return localPaths().googleDir;
}

/** Edge only. The encrypted Notion credentials live here. Library code uses `paths.upstreamDir("notion")`. */
export function notionHome(): string {
  return localPaths().upstreamDir("notion");
}

/** Edge only. The encrypted Granola credentials live here, next to the Google tokens. */
export function granolaHome(): string {
  return localPaths().upstreamDir("granola");
}
