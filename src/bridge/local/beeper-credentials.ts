/**
 * The Beeper address and token of the bridge. The token never leaves this Mac. As for the other connectors
 * (src/upstream/vault.ts): one AES-256-GCM file and its key in a separate file, both with mode 0600.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { BridgeFileError, readPrivate, writePrivate, type BridgeFiles } from "./device.js";

/**
 * `id`: random at each save, so nothing of an earlier connection fits a later one. The server gets it, and it is no secret. A
 * choice of accounts after none saves the connection again (src/cli/bridge-beeper.ts), so the server sees that Beeper was off.
 */
export interface BeeperConnection { id: string; url: string; token: string }

const AAD = Buffer.from("warden-bridge-beeper-v1");

/** null: not connected. The error of a file that is not valid holds no content. */
export function loadBeeperConnection(files: BridgeFiles): BeeperConnection | null {
  const text = readPrivate(files, files.beeper, "Beeper token");
  if (text === null) return null;
  const key = readPrivate(files, files.beeperKey, "Beeper key");
  try {
    const box = JSON.parse(text) as { v: number; iv: string; tag: string; data: string };
    const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key!.trim(), "hex"), Buffer.from(box.iv, "base64"), { authTagLength: 16 });
    decipher.setAAD(AAD);
    decipher.setAuthTag(Buffer.from(box.tag, "base64"));
    // The tag proves that Warden wrote this content.
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(box.data, "base64")), decipher.final()]).toString("utf8")) as BeeperConnection;
  } catch { throw new BridgeFileError("Warden cannot read its Beeper connection. Run warden bridge beeper disconnect, then connect again."); }
}

export function saveBeeperConnection(files: BridgeFiles, connection: Pick<BeeperConnection, "url" | "token">): void {
  const [key, iv] = [randomBytes(32), randomBytes(12)];
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(AAD);
  const data = Buffer.concat([cipher.update(JSON.stringify({ id: randomBytes(16).toString("hex"), url: connection.url, token: connection.token }), "utf8"), cipher.final()]);
  writePrivate(files, files.beeperKey, `${key.toString("hex")}\n`);
  writePrivate(files, files.beeper, JSON.stringify({ v: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") }));
}

export function removeBeeperConnection(files: BridgeFiles): void {
  rmSync(files.beeper, { force: true });
  rmSync(files.beeperKey, { force: true });
}
