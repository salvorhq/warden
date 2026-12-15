import { existsSync, readFileSync } from "node:fs";
import { privateWrite } from "./token-files.js";

/** A funnel.json object. Setup owns four keys; every other key belongs to the owner. */
export type FunnelFile = Record<string, unknown>;

export const FUNNEL_PORTS = [443, 8443, 10000];

/** Parses funnel.json. Anything but a plain JSON object fails closed. */
export function parseFunnelFile(text: string): FunnelFile {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("funnel.json must be a JSON object.");
  return value as FunnelFile;
}

export function readFunnelFile(path: string): FunnelFile | undefined {
  return existsSync(path) ? parseFunnelFile(readFileSync(path, "utf8")) : undefined;
}

/** The public Funnel port: --funnel-port first, else the port of the saved publicOrigin. */
export function funnelPublicPort(old: FunnelFile | undefined, flag: string | undefined): number {
  const port = Number(flag ?? (new URL(String(old?.publicOrigin)).port || 443));
  if (!FUNNEL_PORTS.includes(port)) throw new Error("Funnel supports ports 443, 8443, and 10000.");
  return port;
}

/**
 * setup updates only the keys it owns and keeps every other key, so a re-run never drops
 * `legacyToken: false` or keys that setup does not know.
 */
export function mergeFunnelFile(old: FunnelFile | undefined, owned: { port: number; dns: string; upstreamPort: number }): FunnelFile {
  const next: FunnelFile = {
    ...old,
    port: old?.port ?? 7411,
    upstreamPort: owned.upstreamPort,
    upstreamAgent: old?.upstreamAgent ?? "funnel",
    publicOrigin: `https://${owned.dns}${owned.port === 443 ? "" : `:${owned.port}`}`,
  };
  assertLegacyKept(old, next);
  return next;
}

/** once the shared token is retired, no rewrite may turn it back on. */
export function assertLegacyKept(old: FunnelFile | undefined, next: FunnelFile): void {
  if (old?.legacyToken === false && next.legacyToken !== false) {
    throw new Error("funnel.json has legacyToken: false. Setup refuses to turn the shared Funnel token back on.");
  }
}

/** Writes funnel.json (mode 0600). It checks the file on disk again, so a retired shared token stays retired. */
export function saveFunnelFile(path: string, next: FunnelFile): void {
  assertLegacyKept(readFunnelFile(path), next);
  privateWrite(path, JSON.stringify(next, null, 2) + "\n");
}
