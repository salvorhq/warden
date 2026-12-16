/**
 * Where a transport listens (refactor plan, section 3.3: "Bind policy becomes a port").
 * TCP: only 127.0.0.1 and Tailscale IPv4 addresses. Never a wildcard address.
 * Unix socket: off unless a path is configured. The socket file has mode 0600.
 */
import { chmodSync, lstatSync, mkdirSync, rmSync, statSync } from "node:fs";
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

/**
 * true when the socket file can belong to a running process. Only "connection refused" proves that no process serves
 * it. Every other answer (a connection, a timeout, a permission error) counts as in use, so the file is not removed.
 */
function socketInUse(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(path);
    const timer = setTimeout(() => { probe.destroy(); resolve(true); }, 2000);
    probe.once("connect", () => { clearTimeout(timer); probe.destroy(); resolve(true); });
    probe.once("error", (error: NodeJS.ErrnoException) => { clearTimeout(timer); resolve(error.code !== "ECONNREFUSED"); });
  });
}

/**
 * The folder of the socket must belong to this user, and no other user can write in it. In a folder that another user
 * can write, that user can put a socket of their own in place of this one, and then receive the tokens of the clients.
 */
function checkSocketFolder(folder: string): void {
  const stat = statSync(folder);
  if (!stat.isDirectory()) throw new Error(`The socket folder ${folder} is not a folder.`);
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) throw new Error(`The socket folder ${folder} belongs to another user.`);
  if ((stat.mode & 0o022) !== 0) throw new Error(`The socket folder ${folder} is open to other users. Use a folder with mode 0700.`);
}

/**
 * Listen on a Unix socket. A stale socket file of a stopped process is replaced. A file that is not a socket, or a
 * socket that another process serves, is refused. The folder is made with mode 0700 when it is absent. A folder that
 * exists must belong to this user and must not be open for writes of other users.
 * The returned function removes the socket file. Call it after the server closes.
 */
export async function listenUnix(server: Server, path: string): Promise<() => void> {
  validateSocketPath(path);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  checkSocketFolder(dirname(path));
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
