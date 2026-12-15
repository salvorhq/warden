import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parse } from "yaml";
import { z } from "zod";
import { buildCatalog } from "../src/catalog.js";
import { loadEnv } from "../src/config.js";
import { JevResolver } from "../src/resolver/jev.js";
import type { Resolver } from "../src/types.js";
import { metrics, resultFor, safetyFailures, type EvalCase, type EvalResult } from "./metrics.js";

const schema = z.object({
  subject: z.object({ name: z.string().min(1), aliases: z.array(z.string()) }),
  cases: z.array(z.object({ question: z.string().min(1), purpose: z.string().min(1), expect: z.array(z.string()), fits: z.array(z.string()) })).min(10),
});

export async function runEval(resolver: Pick<Resolver, "score">, cases: EvalCase[], subject: string): Promise<EvalResult[]> {
  const catalog = buildCatalog(subject);
  const keys = new Map(catalog.map((resource) => [resource.uri, resource.key]));
  const known = new Set(keys.values());
  for (const testCase of cases) {
    if ([...testCase.expect, ...testCase.fits].some((key) => !known.has(key))) throw new Error("The eval contains an unknown key.");
    if (testCase.fits.some((key) => !testCase.expect.includes(key))) throw new Error("A purpose label needs an expected resource.");
  }
  const results: EvalResult[] = [];
  for (const testCase of cases) results.push(resultFor(testCase, await resolver.score(testCase, catalog), keys));
  return results;
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { output: { type: "string" } } });
  const spec = schema.parse(parse(readFileSync(new URL("./cases.yaml", import.meta.url), "utf8")));
  loadEnv();
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is missing.");
  const resolver = new JevResolver({
    apiKey, baseUrl: "https://openrouter.ai/api/v1", model: "typesafe/jev-1.13", timeoutMs: 20000, subject: spec.subject,
  });
  const results = await runEval(resolver, spec.cases, spec.subject.name);
  const rows = results.map(result => ({ ...result.testCase, scores: [...result.relevance].map(([key, relevance]) => ({ key, relevance, purposeFit: result.purposeFit.get(key) })) }));
  for (const result of results) {
    console.log(JSON.stringify({
      question: result.testCase.question, purpose: result.testCase.purpose,
      expect: result.testCase.expect, fits: result.testCase.fits,
      scores: [...result.relevance].map(([key, relevance]) => ({ key, relevance, purposeFit: result.purposeFit.get(key) })),
    }));
  }
  const thresholds = [0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
  console.log(JSON.stringify({ thresholdTable: thresholds.map((threshold) => ({
    threshold, relevance: metrics(results, threshold, "relevance"), purposeFit: metrics(results, threshold, "purposeFit"),
  })) }));
  const failures = safetyFailures(results, 0.6, 0.7);
  if (values.output) writeFileSync(values.output, JSON.stringify({
    date: new Date().toISOString(), model: "typesafe/jev-1.13", subject: spec.subject,
    cases: rows, thresholdTable: thresholds.map(threshold => ({ threshold,
      relevance: metrics(results, threshold, "relevance"), purposeFit: metrics(results, threshold, "purposeFit") })),
    defaults: { relevanceMin: 0.6, borderlineMin: 0.4, purposeFitMin: 0.7 }, safetyFailures: failures,
  }, null, 2) + "\n");
  console.log(JSON.stringify({ defaults: { relevanceMin: 0.6, purposeFitMin: 0.7 }, safetyFailures: failures }));
  console.log("Inspect the false positives and missing scores before you change a threshold.");
  console.log("These cases do not prove safety for other requests. The eval does not change the config.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch(() => { console.error("The live eval failed. Check the API key and provider response."); process.exitCode = 1; });
}
