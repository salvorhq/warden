import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/** The handler modules of hosted plan S4 and S5, and the Node files that must stay out of the hosted graph. */
const HANDLERS = ["src/handlers/mcp.ts", "src/handlers/web.ts", "src/handlers/body.ts", "src/transports/principal.ts", "src/web/same-secret.ts", "src/web/overview-page.ts"];
const NODE_ONLY = ["src/http.ts", "src/web/server.ts", "src/web/assets.ts", "src/web/auth.ts", "src/web/owner-auth.ts", "src/web/pages.ts", "src/web/overview.ts",
  "src/mcp/sessions.ts", "src/runtime/local-admin.ts", "src/app.ts"];

const repo = fileURLToPath(new URL("../..", import.meta.url));
const imports = async () => await import(new URL("../../scripts/check-hosted-imports.mjs", import.meta.url).href) as {
  checkGraph(entries: string[], o: { root: string }): { files: string[]; findings: Array<{ file: string; message: string }> };
  hostedSourceFiles(entries: string[], o: { root: string }): string[];
};
const state = async () => await import(new URL("../../scripts/check-module-state.mjs", import.meta.url).href) as {
  checkFiles(files: string[], o: { root: string }): Array<{ file: string; line: number; message: string }>;
};

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "warden-handler-guards-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

describe("the hosted guards cover the request handlers (hosted plan S4, S5 and S9)", () => {
  it("the hosted entry reaches every handler module and the Web Standard transport of the SDK, and no Node-only file", async () => {
    const { checkGraph } = await imports();
    const { files, findings } = checkGraph(["src/hosted-entry.ts"], { root: repo });
    expect(findings).toEqual([]);
    for (const file of HANDLERS) expect(files, file).toContain(file);
    expect(files.some((file) => file.endsWith("server/webStandardStreamableHttp.js"))).toBe(true);
    expect(files.some((file) => file.endsWith("server/streamableHttp.js"))).toBe(false);
    for (const file of NODE_ONLY) expect(files, file).not.toContain(file);
  });

  it("the module-state check reads every handler module and finds nothing", async () => {
    const { hostedSourceFiles } = await imports();
    const { checkFiles } = await state();
    const files = hostedSourceFiles(["src/hosted-entry.ts"], { root: repo }).filter((file) => /\.ts$/.test(file) && !file.endsWith(".d.ts"));
    for (const file of HANDLERS) expect(files, file).toContain(file);
    expect(checkFiles(files, { root: repo })).toEqual([]);
  });

  it("a handler module that imports node:http fails the import check", async () => {
    const { checkGraph } = await imports();
    const body = readFileSync(join(repo, "src/handlers/body.ts"), "utf8");
    const root = tree({
      "src/hosted-entry.ts": 'export { readBodyLimited } from "./handlers/body.js";\n',
      "src/handlers/body.ts": `import { createServer } from "node:http";\n${body}\nexport const listen = () => createServer();\n`,
    });
    const { findings } = checkGraph(["src/hosted-entry.ts"], { root });
    expect(findings.map((f) => [f.file, f.message])).toEqual([["src/handlers/body.ts", "imports node:http"]]);
  });

  it("a handler module with a top-level session table fails the module-state check", async () => {
    const { checkFiles } = await state();
    const body = readFileSync(join(repo, "src/handlers/body.ts"), "utf8");
    const root = tree({
      "src/handlers/body.ts": `${body}\nconst sessions = new Map<string, unknown>();\nexport const remember = (id: string) => sessions.set(id, {});\nlet requests = 0;\nexport const count = () => requests++;\n`,
    });
    const findings = checkFiles(["src/handlers/body.ts"], { root });
    expect(findings.map((f) => f.message)).toEqual([
      expect.stringContaining('"sessions"'),
      expect.stringContaining('"let requests"'),
    ]);
  });

  it("the allow list did not grow for the handlers", () => {
    const allow = JSON.parse(readFileSync(join(repo, "scripts/hosted-graph-allow.json"), "utf8")) as { entries: Array<{ file: string }> };
    expect(allow.entries.map((entry) => entry.file).filter((file) => file.startsWith("src/handlers/") || file.startsWith("src/web/") || file === "src/mcp/server.ts")).toEqual([]);
  });
});
