import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach } from "vitest";
import { socketTransport, WhatsAppSource } from "../../src/messages/whatsapp.js";

export const TEST_READER_BINARY = fileURLToPath(new URL("../../reader/target/debug/warden-whatsapp-reader", import.meta.url));
const closers = new Set<() => Promise<void>>();
afterEach(async () => {
  await Promise.all([...closers].map((close) => close()));
});

/** Every caller passes an explicit fictional fixture path. No default can reach WhatsApp data. */
export async function startTestReader(dbPath: string) {
  const dir = mkdtempSync(join(tmpdir(), "wr-"));
  const socketPath = join(dir, "r.sock");
  const child = spawn(TEST_READER_BINARY, ["--db", dbPath, "--socket", socketPath], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  let closed: Promise<void> | undefined;
  const exited = new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.once("error", () => resolve()); });
  const close = () => closed ??= (async () => {
    closers.delete(close);
    child.kill("SIGTERM");
    await exited;
    rmSync(dir, { recursive: true, force: true });
  })();
  closers.add(close);
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("The test reader did not start.")), 10_000);
      const fail = () => { clearTimeout(timer); reject(new Error(`The test reader did not start: ${stderr}`)); };
      child.once("error", fail);
      child.once("exit", fail);
      child.stderr.on("data", (data) => {
        stderr += String(data);
        if (stderr.includes("listening")) {
          clearTimeout(timer);
          child.removeListener("error", fail);
          child.removeListener("exit", fail);
          resolve();
        }
      });
    });
  } catch (error) {
    await close();
    throw error;
  }
  const transport = socketTransport(socketPath);
  return { transport, source: new WhatsAppSource(transport), socketPath, close, get stderr() { return stderr; } };
}
