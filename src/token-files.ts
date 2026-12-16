import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { wardenHome } from "./config.js";

export function tokenPath(id: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) throw new Error("Invalid agent ID.");
  return join(wardenHome(), "tokens", id);
}

export function privateWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

export function savedToken(id: string): { path: string; token: string } {
  const canonical = tokenPath(id);
  const legacy = join(wardenHome(), `${id}-token`);
  const path = existsSync(canonical) ? canonical : !["funnel", "funnel-upstream"].includes(id) ? legacy : canonical;
  if (!existsSync(path)) throw new Error("No saved token exists for this agent. Use warden token rotate <agent-id> to save a new token.");
  if ((statSync(path).mode & 0o777) !== 0o600) throw new Error("The token file must use mode 0600.");
  return { path, token: readFileSync(path, "utf8").trim() };
}
