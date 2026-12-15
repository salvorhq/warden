import { afterEach, describe, expect, it, vi } from "vitest";
import { GMAIL_READONLY, NeedsReconnectError, RevocationError, ScopeError, TokenRefusalError } from "../src/google/oauth.js";
import { SqliteAuditLog } from "../src/audit.js";
import { EmailAccountStore } from "../src/messages/email/accounts.js";
import { checkAccount, createReadGate, type AccountCheckDependencies } from "../src/messages/email/check.js";
import { GMAIL_ALLOWLIST, GmailMcpAdapter } from "../src/messages/email/gmail-mcp.js";
import { fingerprintTools, UpstreamError, UpstreamMcp } from "../src/upstream/mcp.js";
import { tempDb } from "./helpers.js";
import { startFakeGmail } from "./helpers/fake-gmail.js";

const schema = (changed = "", extra = false) => fingerprintTools([
  ...GMAIL_ALLOWLIST.map((name) => ({ name, inputSchema: { type: "object", ...(name === changed ? { description: "schema change" } : {}) } })),
  ...(extra ? [{ name: "unrelated", inputSchema: {} }] : []),
]);
function fixture() {
  const db = tempDb();
  const accounts = new EmailAccountStore(db);
  accounts.add("salvor", "alex@salvor.example", "mcp");
  const audit = new SqliteAuditLog(db);
  let fp = schema();
  const fingerprint = vi.fn(async () => fp);
  const call = vi.fn(async () => ({ labels: [] }));
  const fresh = vi.fn(async () => "fictional-token");
  const load = vi.fn(() => ({ access_token: "fictional-token", refresh_token: "fictional-refresh", expires_at: Date.now() + 3_600_000, scope: GMAIL_READONLY }));
  const labelsCount = vi.fn(async () => 2);
  const dependencies: AccountCheckDependencies = { accounts, tokens: { fresh, load }, audit,
    upstreamFor: () => ({ url: "https://gmailmcp.googleapis.com/mcp/v1", fingerprint, call }) as unknown as UpstreamMcp, labelsCount };
  return { ...dependencies, dependencies, audit, fingerprint, call, fresh, load, account: () => accounts.get("salvor")!, setFingerprint: (next: typeof fp) => { fp = next; } };
}
function deferred() { let release!: () => void; const promise = new Promise<void>((r) => { release = r; }); return { promise, release }; }
afterEach(() => vi.restoreAllMocks());

describe("account check", () => {
  it("stores the first complete pin only after reachability succeeds", async () => {
    const f = fixture();
    f.call.mockRejectedValueOnce(new UpstreamError("offline"));
    expect((await checkAccount({ ...f.dependencies, account: f.account(), accept: false })).status).toBe("unavailable");
    expect(f.account().tool_fingerprint).toBeNull();
    expect((await checkAccount({ ...f.dependencies, account: f.account(), accept: false })).status).toBe("ok");
    expect(JSON.parse(f.account().tool_fingerprint!)).toEqual(schema());
  });

  it("never calls a mail tool when an allowlisted tool is missing, even with acceptance", async () => {
    const f = fixture();
    f.setFingerprint(fingerprintTools(GMAIL_ALLOWLIST.filter((n) => n !== "get_draft").map((name) => ({ name, inputSchema: {} }))));
    const result = await checkAccount({ ...f.dependencies, account: f.account(), accept: true });
    expect(result.status).toBe("unavailable");
    expect(result.lines.join(" ")).toContain("get_draft");
    expect(f.account().tool_fingerprint).toBeNull();
    expect(f.call).not.toHaveBeenCalled();
  });

  it("keeps a block after failures, a restart, an old schema, and path changes", async () => {
    const f = fixture();
    const check = (accept = false) => checkAccount({ ...f.dependencies, account: f.account(), accept });
    await check();
    const pin = f.account().tool_fingerprint;
    f.setFingerprint(schema("search_threads"));
    expect((await check()).status).toBe("unavailable");
    expect(f.account().tool_blocked).toBe(1);
    expect(f.account().tool_fingerprint).toBe(pin);
    f.fingerprint.mockRejectedValueOnce(new UpstreamError("offline"));
    await check();
    f.setFingerprint(schema());
    expect((await check()).status).toBe("unavailable");
    await expect(createReadGate(f.dependencies)(f.account())).rejects.toThrow();
    f.accounts.setPath("salvor", "api");
    expect((await check(true)).status).toBe("ok");
    expect(f.account()).toMatchObject({ tool_blocked: 1, tool_fingerprint: pin });
    f.accounts.setPath("salvor", "mcp");
    expect((await check()).status).toBe("unavailable");
    expect((await check(true)).status).toBe("ok");
    expect(f.account().tool_blocked).toBe(0);
    await expect(createReadGate(f.dependencies)(f.account())).resolves.toBeUndefined();
    // the manual accept of the blocked account is in the audit log. The api path check wrote nothing.
    expect(f.audit.tail(100).map((t) => t.entry.status)).toEqual(["tool_change_manual_accepted"]);
  });

  it("warns about other tools without blocking the account", async () => {
    const f = fixture();
    await checkAccount({ ...f.dependencies, account: f.account(), accept: false });
    f.setFingerprint(schema("", true));
    const result = await checkAccount({ ...f.dependencies, account: f.account(), accept: false });
    expect(result.status).toBe("ok");
    expect(result.lines.join(" ")).toContain("outside the allowlist");
    expect(f.account().tool_blocked).toBe(0);
  });

  it("marks nested token scope and refresh refusals for reconnect", async () => {
    const f = fixture();
    for (const error of [new NeedsReconnectError("revoked"), new TokenRefusalError(new ScopeError("scope refused"), new RevocationError("Revocation failed."))]) {
      f.fresh.mockRejectedValueOnce(new Error("wrapped", { cause: error }));
      const result = await checkAccount({ ...f.dependencies, account: f.account(), accept: false });
      expect(result.status).toBe("needs_reconnect");
    }
    expect(f.fingerprint).not.toHaveBeenCalled();
    expect(f.call).not.toHaveBeenCalled();
  });

  it("does not overwrite another path or a changed pin after an await", async () => {
    const f = fixture();
    const hold = deferred();
    f.fingerprint.mockImplementationOnce(async () => { await hold.promise; return schema(); });
    const check = checkAccount({ ...f.dependencies, account: f.account(), accept: true });
    await vi.waitFor(() => expect(f.fingerprint).toHaveBeenCalled());
    f.accounts.setPath("salvor", "api");
    hold.release();
    expect((await check).status).toBe("unavailable");
    expect(f.account()).toMatchObject({ path: "api", status: "unavailable", tool_fingerprint: null });
    expect(f.call).not.toHaveBeenCalled();
  });
});

describe("read gate", () => {
  it("shares the delayed first check and checks again after restart or one hour", async () => {
    const f = fixture();
    const hold = deferred();
    f.fingerprint.mockImplementationOnce(async () => { await hold.promise; return schema(); });
    const gate = createReadGate(f.dependencies);
    let reads = 0;
    const one = gate(f.account()).then(() => { reads++; });
    const two = gate(f.account()).then(() => { reads++; });
    await vi.waitFor(() => expect(f.fingerprint).toHaveBeenCalledTimes(1));
    expect(reads).toBe(0);
    expect(f.call).not.toHaveBeenCalled();
    hold.release();
    await Promise.all([one, two]);
    await gate(f.account());
    expect(reads).toBe(2);
    expect(f.fingerprint).toHaveBeenCalledTimes(1);
    const future = Date.now() + 3_600_001;
    vi.spyOn(Date, "now").mockReturnValue(future);
    await gate(f.account());
    expect(f.fingerprint).toHaveBeenCalledTimes(2);
    await createReadGate(f.dependencies)(f.account());
    expect(f.fingerprint).toHaveBeenCalledTimes(3);
  });

  it("does not cache a failed check and detects a changed pin", async () => {
    const f = fixture();
    const gate = createReadGate(f.dependencies);
    f.fingerprint.mockRejectedValueOnce(new UpstreamError("offline"));
    await expect(gate(f.account())).rejects.toThrow();
    await expect(gate(f.account())).resolves.toBeUndefined();
    expect(f.fingerprint).toHaveBeenCalledTimes(2);
    f.accounts.setFingerprint("salvor", JSON.stringify(schema("get_message")));
    await expect(gate(f.account())).rejects.toThrow();
    expect(f.account().tool_blocked).toBe(1);
  });

  it("guards real MCP adapter calls until its tool check passes", async () => {
    const fake = await startFakeGmail();
    try {
      const f = fixture();
      const real = new UpstreamMcp({ url: fake.mcpUrl, allowlist: GMAIL_ALLOWLIST, bearer: async () => fake.tokenFor("salvor"), refresh: async () => {} });
      const hold = deferred();
      const fingerprint = real.fingerprint.bind(real);
      vi.spyOn(real, "fingerprint").mockImplementation(async () => { await hold.promise; return fingerprint(); });
      const gate = createReadGate({ ...f.dependencies, upstreamFor: () => real });
      const adapter = new GmailMcpAdapter(real, () => gate(f.account()));
      const read = adapter.search("in:anywhere", { pageSize: 20 });
      await Promise.resolve();
      expect(fake.queries).toEqual([]);
      expect(fake.bodyReads).toEqual([]);
      hold.release();
      expect((await read).threads.length).toBeGreaterThan(0);
      expect(f.account().tool_fingerprint).not.toBeNull();
      expect(fake.snippetReads).toEqual([]);
    } finally { await fake.close(); }
  });
});

it("reports one result for a shared check and includes automatic warning lines", async () => {
  const f = fixture();
  f.accounts.setFingerprint("salvor", JSON.stringify(schema()));
  f.setFingerprint(schema("", true));
  const hold = deferred();
  f.fingerprint.mockImplementationOnce(async () => { await hold.promise; return schema("", true); });
  const reported = vi.fn();
  const gate = createReadGate(f.dependencies, reported);
  const one = gate(f.account());
  const two = gate(f.account());
  await vi.waitFor(() => expect(f.fingerprint).toHaveBeenCalledTimes(1));
  expect(reported).not.toHaveBeenCalled();
  hold.release();
  await Promise.all([one, two]);
  expect(reported).toHaveBeenCalledTimes(1);
  expect(reported.mock.calls[0]![0]).toMatchObject({ id: "salvor", status: "ok" });
  expect(reported.mock.calls[0]![0].lines.join(" ")).toContain("outside the allowlist");
  await gate(f.account());
  expect(reported).toHaveBeenCalledTimes(1);
});
