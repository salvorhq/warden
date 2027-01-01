import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A certificate made for this run. Nothing outside the test trusts it. */
let made: { key: string; cert: string } | undefined;
export function certificate(): { key: string; cert: string } {
  if (made) return made;
  const dir = mkdtempSync(join(tmpdir(), "warden-hook-ca-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=hooks.example.test",
      "-addext", "subjectAltName=DNS:hooks.example.test,DNS:other.example.test,IP:127.0.0.1", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
    return made = { key: readFileSync(join(dir, "key.pem"), "utf8"), cert: readFileSync(join(dir, "cert.pem"), "utf8") };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export interface Received { method: string; path: string; headers: IncomingHttpHeaders; body: Buffer }
/** The answer to the n-th request (from 0). "hang": no answer. */
export type Answer = number | "hang" | { status: number; location: string };

/** An HTTPS receiver on 127.0.0.1. */
export async function receiver(answer: (n: number) => Answer | Promise<Answer> = () => 204) {
  const { key, cert } = certificate();
  const got: Received[] = [];
  const server = createServer({ key, cert }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      const n = got.push({ method: req.method!, path: req.url!, headers: req.headers, body: Buffer.concat(chunks) }) - 1;
      const reply = await answer(n);
      if (reply === "hang") return;
      const [status, headers] = typeof reply === "number" ? [reply, {}] : [reply.status, { Location: reply.location }];
      res.writeHead(status, headers).end("FICTIONAL-RECEIVER-TEXT");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { got, port, ca: cert, url: `https://hooks.example.test:${port}/warden`,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}
