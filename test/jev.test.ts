import { describe, expect, it } from "vitest";
import { buildJevRequest, JevResolver, parseJevAnswers, type JevOptions } from "../src/resolver/jev.js";
import { ResolverUnavailableError } from "../src/types.js";
import { FICTIONAL, seededVault, tempDb } from "./helpers.js";

const catalog = seededVault(tempDb()).list();
const input = { question: "When was Alex born?", purpose: "Fill in a tax form" };

function opts(fetchImpl: typeof fetch): JevOptions {
  return {
    apiKey: "test-key",
    baseUrl: "https://openrouter.test/api/v1",
    model: "typesafe/jev-1.13",
    timeoutMs: 1000,
    subject: { name: "Alex", aliases: ["Alexander Example"] },
    fetchImpl,
    retryDelayMs: 1,
  };
}

const ok = (answers: Record<string, unknown>) =>
  new Response(JSON.stringify({ model: "typesafe/jev-1.13-20260917", answers }), { status: 200 });

describe("buildJevRequest", () => {
  it("asks two nouls per resource and sends no values", () => {
    const body = buildJevRequest(opts(fetch), input, catalog);
    expect(Object.keys(body.questions)).toHaveLength(catalog.length * 2);
    expect(body.questions["r_person_dob"]?.instructions).toContain("Alex's date of birth");
    expect(body.questions["f_person_dob"]?.instructions).toContain("purpose");
    expect(body.state).toEqual({ question: input.question, purpose: input.purpose, subject: { name: "Alex", aliases: ["Alexander Example"] } });
    const json = JSON.stringify(body);
    for (const value of Object.values(FICTIONAL)) expect(json).not.toContain(JSON.stringify(value).slice(1, -1));
  });
});

describe("parseJevAnswers", () => {
  it("maps answers to scores by resource", () => {
    const scores = parseJevAnswers({ answers: { r_person_dob: { type: "noul", noul: 0.96 }, f_person_dob: { type: "noul", noul: 0.8 } } }, catalog);
    expect(scores.find((s) => s.resource === "vault://person/dob")).toEqual({ resource: "vault://person/dob", relevance: 0.96, purposeFit: 0.8 });
  });

  it("missing answers become null", () => {
    const scores = parseJevAnswers({ answers: { r_person_dob: { type: "noul", noul: 0.9 }, f_pref_wines: { type: "noul", noul: "x" } } }, catalog);
    expect(scores.find((s) => s.resource === "vault://person/dob")?.purposeFit).toBeNull();
    expect(scores.find((s) => s.resource === "vault://preferences/wines")).toMatchObject({ relevance: null, purposeFit: null });
  });

  it("keeps the model version for the audit log", () => {
    const scores = parseJevAnswers({ model: "typesafe/jev-1.13-20260917", answers: {} }, catalog);
    expect(scores[0]?.model).toBe("typesafe/jev-1.13-20260917");
  });

  it("rejects values outside 0..1", () => {
    const scores = parseJevAnswers({ answers: { r_person_dob: { type: "noul", noul: 1.5 } } }, catalog);
    expect(scores.find((s) => s.resource === "vault://person/dob")?.relevance).toBeNull();
  });

  it("rejects a mismatched answer type and a non-finite answer", () => {
    const scores = parseJevAnswers({ answers: {
      r_person_dob: { type: "score", noul: 1 }, f_person_dob: { type: "noul", noul: Infinity },
    } }, catalog);
    expect(scores.find((s) => s.resource === "vault://person/dob")).toMatchObject({ relevance: null, purposeFit: null });
  });

  it.each([null, [], "text", { answers: [] }])("treats a malformed response as missing scores", (body) => {
    expect(parseJevAnswers(body, catalog).every((score) => score.relevance === null && score.purposeFit === null)).toBe(true);
  });
});

describe("JevResolver", () => {
  it("posts to /systemone with the bearer key", async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const r = new JevResolver(
      opts(async (url, init) => {
        seen = { url: String(url), init: init! };
        return ok({ r_person_dob: { type: "noul", noul: 0.9 } });
      }),
    );
    const scores = await r.score(input, catalog);
    expect(seen!.url).toBe("https://openrouter.test/api/v1/systemone");
    expect((seen!.init.headers as Record<string, string>).Authorization).toBe("Bearer test-key");
    expect(scores.find((s) => s.resource === "vault://person/dob")?.relevance).toBe(0.9);
  });

  it("retries once on 429, then succeeds", async () => {
    let n = 0;
    const r = new JevResolver(opts(async () => (++n === 1 ? new Response("{}", { status: 429 }) : ok({}))));
    await r.score(input, catalog);
    expect(n).toBe(2);
  });

  it("throws ResolverUnavailableError after the retry fails", async () => {
    const r = new JevResolver(opts(async () => new Response("{}", { status: 503 })));
    await expect(r.score(input, catalog)).rejects.toBeInstanceOf(ResolverUnavailableError);
  });

  it("does not retry a 400", async () => {
    let n = 0;
    const r = new JevResolver(opts(async () => (n++, new Response("{}", { status: 400 }))));
    await expect(r.score(input, catalog)).rejects.toBeInstanceOf(ResolverUnavailableError);
    expect(n).toBe(1);
  });

  it("times out each request and retries once", async () => {
    let calls = 0;
    const options = opts(async (_url, init) => {
      calls++;
      return new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
      });
    });
    options.timeoutMs = 5;
    await expect(new JevResolver(options).score(input, catalog)).rejects.toBeInstanceOf(ResolverUnavailableError);
    expect(calls).toBe(2);
  });

  it("rejects invalid JSON without revealing the body", async () => {
    const resolver = new JevResolver(opts(async () => new Response("private response", { status: 200 })));
    await expect(resolver.score(input, catalog)).rejects.toThrow("Jev returned invalid JSON");
  });

  it("maps a network error to ResolverUnavailableError", async () => {
    const r = new JevResolver(opts(async () => { throw new TypeError("fetch failed"); }));
    await expect(r.score(input, catalog)).rejects.toBeInstanceOf(ResolverUnavailableError);
  });

  it("returns [] for an empty catalog without a call", async () => {
    let n = 0;
    const r = new JevResolver(opts(async () => (n++, ok({}))));
    expect(await r.score(input, [])).toEqual([]);
    expect(n).toBe(0);
  });
});

describe("purpose check for messages", () => {
  it("sends one noul with only the need and the purpose", async () => {
    let sent: { state: unknown; questions: Record<string, unknown> } | null = null;
    const r = new JevResolver(opts(async (_url, init) => {
      sent = JSON.parse(String(init!.body));
      return ok({ f_messages: { type: "noul", noul: 0.82 } });
    }));
    expect(await r.checkPurpose({ need: "house", purpose: "Plan the house visit" })).toEqual({ fit: 0.82, model: "typesafe/jev-1.13-20260917" });
    expect(sent!.state).toEqual({ need: "house", purpose: "Plan the house visit" });
    expect(Object.keys(sent!.questions)).toEqual(["f_messages"]);
    expect(JSON.stringify(sent)).not.toContain("Alex");
  });

  it("returns null for a missing or invalid answer", async () => {
    const r = new JevResolver(opts(async () => ok({ f_messages: { type: "noul", noul: 7 } })));
    expect((await r.checkPurpose({ need: "x", purpose: "y" })).fit).toBeNull();
  });

  it("throws ResolverUnavailableError when Jev is down", async () => {
    const r = new JevResolver(opts(async () => new Response("no", { status: 503 })));
    await expect(r.checkPurpose({ need: "x", purpose: "y" })).rejects.toBeInstanceOf(ResolverUnavailableError);
  });
});
