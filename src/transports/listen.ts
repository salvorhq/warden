/**
 * Where a transport listens (refactor plan, section 3.3: "Bind policy becomes a port").
 * TCP: only 127.0.0.1 and Tailscale IPv4 addresses. Never a wildcard address.
 * Unix socket: off unless a path is configured. The socket file has mode 0600.
 */
import { chmodSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { connect, isIPv4 } from "node:net";
import { dirname, isAbsolute } from "node:path";

export function isTailnetIPv4(address: string): boolean {
  if (!isIPv4(address)) return false;
  const [first, second] = address.split(".").map(Number);
  return first === 100 && second !== undefined && second >= 64 && second <= 127;
}

/** The addresses of the MCP listener: 127.0.0.1, and at most one Tailscale IPv4 address. */
export function validateBind(addresses: string[]): void {
  if (!addresses.includes("127.0.0.1") || new Set(addresses).size !== addresses.length || addresses.length > 2 ||
      addresses.some((address) => address !== "127.0.0.1" && !isTailnetIPv4(address))) {
    throw new Error("Bind only 127.0.0.1 and one Tailscale IPv4 address.");
  }
}

/** sun_path holds 104 bytes on macOS and 108 on Linux. The reader socket uses the same limit. */
const MAX_SOCKET_PATH = 100;

export function validateSocketPath(path: string): void {
  if (!isAbsolute(path)) throw new Error("The socket path must be absolute.");
  if (Buffer.byteLength(path) > MAX_SOCKET_PATH) throw new Error(`The socket path is too long (more than ${MAX_SOCKET_PATH} bytes).`);
}

/** true when a process accepts connections on the socket file. */
function socketInUse(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(path);
    probe.once("connect", () => { probe.destroy(); resolve(true); });
    probe.once("error", () => resolve(false));
  });
}

/**
 * Listen on a Unix socket. A stale socket file of a stopped process is replaced. A file that is not a socket, or a
 * socket that another process serves, is refused. The folder is made with mode 0700 when it is absent.
 * The returned function removes the socket file. Call it after the server closes.
 */
export async function listenUnix(server: Server, path: string): Promise<() => void> {
  validateSocketPath(path);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let existing;
  try { existing = lstatSync(path); } catch { existing = undefined; }
  if (existing) {
    if (!existing.isSocket()) throw new Error(`Refusing to replace ${path}: it is not a socket.`);
    if (await socketInUse(path)) throw new Error(`Another process listens on ${path}.`);
    rmSync(path);
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    // The file is made with mode 0600 from the start. A worker thread cannot set the umask; chmod below still applies.
    let previous: number | undefined;
    try { previous = process.umask(0o177); } catch { previous = undefined; }
    try { server.listen(path, () => { server.off("error", reject); resolve(); }); }
    finally { if (previous !== undefined) process.umask(previous); }
  });
  chmodSync(path, 0o600);
  const stat = lstatSync(path);
  if (!stat.isSocket() || (stat.mode & 0o077) !== 0) {
    server.close();
    throw new Error(`The socket ${path} is not private.`);
  }
  return () => { try { if (lstatSync(path).ino === stat.ino) rmSync(path); } catch { /* It is gone already. */ } };
}
