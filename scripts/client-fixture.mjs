#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { stringify } from "yaml";
import { buildApp } from "../dist/app.js";
import { parseConfig } from "../dist/config.js";
import { openDb } from "../dist/db.js";
import { isTailnetIPv4, startHttp } from "../dist/http.js";
import { privateWrite, tokenPath } from "../dist/token-files.js";

// A separate process and database. Never open the owner's runtime home.
try {
  const { values } = parseArgs({ options: { port: { type: "string", default: "7420" }, "slow-ms": { type: "string", default: "0" } } });
  const delay = Number(values["slow-ms"]);
  if (!Number.isInteger(delay) || delay < 0 || delay > 30000) throw new Error("Use --slow-ms from 0 to 30000.");
  const home = mkdtempSync(join(tmpdir(), "warden-client-fixture-"));
  process.env.WARDEN_HOME = home;
  let address;
  try { address = execFileSync("tailscale", ["ip", "-4"], { encoding: "utf8", timeout: 3000 }).trim().split("\n")[0]; }
  catch { /* Loopback is available when Tailscale is down. */ }
  if (!address || !isTailnetIPv4(address)) address = undefined;
  const config = parseConfig(stringify({ bind: address ? ["127.0.0.1", address] : ["127.0.0.1"],
    port: Number(values.port), subject: { name: "Alex Example", aliases: ["Alex"] }, prompt_wait_seconds: 5,
    approval_ttl_hours: 0.05,
    whatsapp: { db_path: join(home, "missing-whatsapp.sqlite"), socket_path: join(home, "run", "whatsapp.sock") },
  }));
  privateWrite(join(home, "config.yaml"), stringify(config));
  const app = buildApp(config, openDb(join(home, "warden.db")), {
    async checkPurpose() { return { fit: 1, model: "fictional-fixture" }; },
    async score(input, catalog) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      return catalog.map(meta => ({ resource: meta.uri, model: "fictional-fixture",
        relevance: /born|birth|dob/i.test(input.question) ? (meta.key === "person_dob" ? 1 : 0) :
          /wine/i.test(input.question) ? (meta.key === "pref_wines" ? 1 : 0) : 0,
        purposeFit: 1,
      }));
    },
  });
  app.vault.set("person_dob", "1980-02-29");
  app.vault.set("pref_wines", ["Example Red"]);
  for (const id of ["fixture-form", "fixture-chat", "fixture-owner"]) {
    const { token } = app.agents.add(id, { chatApproval: id === "fixture-chat", approvalMode: id === "fixture-owner" ? "owner" : "client" });
    privateWrite(tokenPath(id), token + "\n");
    privateWrite(join(home, `${id}.mcp.json`), JSON.stringify({ mcpServers: { warden_test: {
      type: "http", url: `http://127.0.0.1:${config.port}/mcp`, headers: { Authorization: `Bearer ${token}` },
    } } }, null, 2) + "\n");
  }
  const server = await startHttp(app, config);
  console.log(`Fictional fixture home: ${home}`);
  console.log(`MCP URL: http://${address ?? "127.0.0.1"}:${config.port}/mcp`);
  if (!address) console.log("Tailscale is down. The fixture binds loopback only.");
  console.log("Forms expire after 5 seconds. Requests expire after 3 minutes.");
  console.log("Private token files: tokens/fixture-form, tokens/fixture-chat, tokens/fixture-owner.");
  console.log("Ask for Alex's date of birth with purpose: Test a fictional approval. Stop with Ctrl-C.");
  const stop = () => { void server.close().then(() => { app.close(); process.exit(0); }); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
} catch {
  console.error("The fictional fixture could not start. Check the port and build.");
  process.exitCode = 1;
}
