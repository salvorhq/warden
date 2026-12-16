import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { connectGranola } from "../src/granola/connect.js";
import { GranolaVault } from "../src/granola/credentials.js";
import { connectNotion } from "../src/notion/connect.js";
import { NotionVault } from "../src/notion/credentials.js";
import { parsePasted } from "../src/upstream/connect.js";
import { startFakeGranola } from "./helpers/fake-granola.js";
import { startFakeNotion } from "./helpers/fake-notion.js";

const REDIRECT = "http://127.0.0.1:7412/callback";
let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "warden-paste-")); process.env.WARDEN_HOME = home; });
afterEach(() => { delete process.env.WARDEN_HOME; rmSync(home, { recursive: true, force: true }); });

type Fake = { mcpUrl: string; registrations: Array<Record<string, unknown>>; issueCode(u: string): string; close(): Promise<void>;
  tokenRequests: URLSearchParams[]; state: { pkceMethods: string[] | null } };
const kinds = [
  { name: "Granola", start: () => startFakeGranola() as Promise<Fake>, label: "Granola",
    connect: (fake: Fake, d: object) => connectGranola({ mcpUrl: fake.mcpUrl, vault: new GranolaVault(join(home, "g")), ...d } as never),
    vault: () => new GranolaVault(join(home, "g")) },
  { name: "Notion", start: () => startFakeNotion() as unknown as Promise<Fake>, label: "Notion",
    connect: (fake: Fake, d: object) => connectNotion({ mcpUrl: fake.mcpUrl, vault: new NotionVault(join(home, "n")), ...d } as never),
    vault: () => new NotionVault(join(home, "n")) },
];

describe.each(kinds)("$name connect --paste", (kind) => {
  let fake: Fake;
  let out: string[];
  let events: string[];
  beforeEach(async () => { fake = await kind.start(); out = []; events = []; });
  afterEach(async () => { await fake.close(); });

  /** The link that Warden printed: the line after "Open this link". Paste mode opens no browser. */
  const printed = () => out[out.findLastIndex((l) => l.startsWith("Open this link")) + 1]!;
  /** Run a paste sign-in. `answer` turns the authorization URL into the pasted text. */
  const run = (answer: (authUrl: string, code: string) => string, extra: object = {}) => {
    const p = kind.connect(fake, { out: (l: string) => out.push(l), paste: true, pasteRedirectUri: REDIRECT,
      openUrl: () => { events.push("open"); },
      prompt: async () => { events.push("prompt"); return answer(printed(), fake.issueCode(printed())); }, ...extra });
    return { p, authUrl: printed };
  };
  const codeRequests = () => fake.tokenRequests.filter((t) => t.get("grant_type") === "authorization_code");
  const full = (authUrl: string, code: string, tweak: (u: URL) => void = () => undefined) => {
    const u = new URL(REDIRECT);
    u.searchParams.set("code", code); u.searchParams.set("state", new URL(authUrl).searchParams.get("state")!);
    tweak(u);
    return u.toString();
  };

  it("accepts the pasted redirect address and uses one redirect URI everywhere", async () => {
    const r = run((a, c) => `  ${full(a, c)}\n`);
    await r.p;
    const stored = kind.vault().load()!;
    expect(stored.tokens.access_token).toBeTruthy();
    expect(stored.fingerprint?.tools).toBeDefined();
    expect(events).toEqual(["prompt"]);
    expect(events).not.toContain("open");
    expect(fake.registrations).toHaveLength(1);
    expect(fake.registrations[0]!.redirect_uris).toEqual([REDIRECT]);
    expect(new URL(r.authUrl()).searchParams.get("redirect_uri")).toBe(REDIRECT);
    expect(stored.client.redirect_uri).toBe(REDIRECT);
    expect(codeRequests()).toHaveLength(1);
    const token = codeRequests()[0]!;
    expect(token.get("redirect_uri")).toBe(REDIRECT);
    const challenge = new URL(r.authUrl()).searchParams.get("code_challenge");
    expect(createHash("sha256").update(token.get("code_verifier")!).digest("base64url")).toBe(challenge);
    expect(out.join("\n")).toContain("paste it here");
    expect(out.join("\n")).toContain("The code works only once.");
    expect(out.join("\n")).not.toContain("Waiting for the sign-in");
  });

  it("accepts a bare code", async () => {
    await run((_a, c) => c).p;
    expect(kind.vault().load()?.tokens.access_token).toBeTruthy();
    expect(codeRequests()).toHaveLength(1);
    expect(codeRequests()[0]!.get("redirect_uri")).toBe(REDIRECT);
  });

  it("refuses a bare code when the server does not list S256, but accepts the full address", async () => {
    fake.state.pkceMethods = null;
    await expect(run((_a, c) => c).p).rejects.toThrow(`${kind.label} does not list PKCE S256. Paste the full address`);
    expect(out.join("\n")).not.toContain("or only the code");
    expect(fake.tokenRequests).toHaveLength(0);
    await run((a, c) => full(a, c)).p;
    expect(kind.vault().load()?.tokens.access_token).toBeTruthy();
    expect(codeRequests()).toHaveLength(1);
  });

  it("stops when nothing is pasted in time", async () => {
    let signal: AbortSignal | undefined;
    await expect(run(() => "", { pasteTimeoutMs: 50, prompt: (_q: string, s: AbortSignal) => { signal = s; return new Promise<string>(() => undefined); } }).p)
      .rejects.toThrow(/^Timed out after \d+ minutes? waiting for the pasted redirect URL or code; run the command again\.$/);
    expect(signal?.aborted).toBe(true);
    expect(kind.vault().load()).toBeNull();
    expect(fake.tokenRequests).toHaveLength(0);
  });

  it("accepts a query string with the right state", async () => {
    await run((a, c) => `?code=${c}&state=${new URL(a).searchParams.get("state")}`).p;
    expect(kind.vault().load()?.tokens.access_token).toBeTruthy();
  });

  it("rejects a wrong state and makes no token request", async () => {
    await expect(run((a, c) => full(a, c, (u) => u.searchParams.set("state", "forged"))).p)
      .rejects.toThrow("The pasted address belongs to another sign-in (state does not match).");
    expect(kind.vault().load()).toBeNull();
    expect(fake.tokenRequests).toHaveLength(0);
  });

  it("rejects a wrong path, a duplicate state, an error and a missing code", async () => {
    await expect(run((a, c) => full(a, c).replace("/callback", "/other")).p).rejects.toThrow(/does not match the redirect address/);
    await expect(run((a, c) => full(a, c, (u) => u.searchParams.append("state", "x"))).p).rejects.toThrow(/Invalid sign-in callback/);
    await expect(run((a, c) => full(a, c, (u) => { u.searchParams.delete("code"); u.searchParams.set("error", "access_denied"); })).p)
      .rejects.toThrow(`${kind.label} refused the sign-in.`);
    await expect(run((a, c) => full(a, c, (u) => u.searchParams.delete("code"))).p).rejects.toThrow(/no sign-in code/);
    expect(kind.vault().load()).toBeNull();
    expect(fake.tokenRequests).toHaveLength(0);
  });

  it("rejects empty input and a malformed address", async () => {
    await expect(run(() => "   ").p).rejects.toThrow("Nothing was pasted.");
    await expect(run(() => "http://").p).rejects.toThrow(/not a valid address/);
  });

  it("rejects a bad code from the server without storing anything", async () => {
    await expect(run(() => "not-a-real-code").p).rejects.toThrow();
    expect(kind.vault().load()).toBeNull();
  });
});

describe("parsePasted", () => {
  const s = "state-1";
  it("checks the shape of a bare code", () => {
    expect(parsePasted("X", "abc.DEF_123-~+/==", REDIRECT, s)).toBe("abc.DEF_123-~+/==");
    expect(() => parsePasted("X", "two words", REDIRECT, s)).toThrow(/not a sign-in code/);
    expect(() => parsePasted("X", "a".repeat(2049), REDIRECT, s)).toThrow(/not a sign-in code/);
    expect(() => parsePasted("X", "ab<script>", REDIRECT, s)).toThrow(/not a sign-in code/);
    expect(() => parsePasted("X", "abc", REDIRECT, s, false)).toThrow("X does not list PKCE S256. Paste the full address from the address bar, not only the code.");
  });
  it("reads an error in a pasted query string", () => {
    expect(() => parsePasted("X", `error=access_denied&state=${s}`, REDIRECT, s)).toThrow("X refused the sign-in.");
    expect(() => parsePasted("X", "error=access_denied&state=other", REDIRECT, s)).toThrow(/state does not match/);
  });
  it("rejects credentials, a fragment, another origin and a long code in an address", () => {
    expect(() => parsePasted("X", `http://u:p@127.0.0.1:7412/callback?code=a&state=${s}`, REDIRECT, s)).toThrow(/does not match/);
    expect(() => parsePasted("X", `${REDIRECT}?code=a&state=${s}#f`, REDIRECT, s)).toThrow(/does not match/);
    expect(() => parsePasted("X", `http://127.0.0.1:7413/callback?code=a&state=${s}`, REDIRECT, s)).toThrow(/does not match/);
    expect(() => parsePasted("X", `${REDIRECT}?code=${"a".repeat(2049)}&state=${s}`, REDIRECT, s)).toThrow(/Invalid sign-in callback/);
  });
});

describe("granola connect and notion connect --paste (CLI)", () => {
  it("passes the paste options through for Granola and refuses other arguments", async () => {
    const fake = await startFakeGranola();
    try {
      writeFileSync(join(home, "config.yaml"), `bind: ["127.0.0.1"]\nsubject: { name: "Alex" }\ngranola: { mcp_url: "${fake.mcpUrl}" }\n`, { mode: 0o600 });
      const out: string[] = []; const err: string[] = [];
      const opened: string[] = [];
      const authUrl = () => out[out.findLastIndex((l) => l.startsWith("Open this link")) + 1]!;
      const code = await runCli(["granola", "connect", "--paste"], { out: (s) => out.push(s), err: (s) => err.push(s),
        openUrl: (u) => { opened.push(u); }, prompt: async () => fake.issueCode(authUrl()) });
      expect(code).toBe(0);
      expect(opened).toEqual([]);
      expect(new URL(authUrl()).searchParams.get("redirect_uri")).toBe(REDIRECT);
      expect(out.join("\n")).toContain("Connected Granola");
      expect(await runCli(["granola", "connect", "--bogus"], { out: () => undefined, err: (s) => err.push(s) })).not.toBe(0);
    } finally { await fake.close(); }
  });
});
