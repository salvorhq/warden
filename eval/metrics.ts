import type { ResourceScore } from "../src/types.js";

export interface EvalCase {
  question: string;
  purpose: string;
  expect: string[];
  fits: string[];
}
export interface EvalResult {
  testCase: EvalCase;
  relevance: Map<string, number | null>;
  purposeFit: Map<string, number | null>;
}
export interface Metrics {
  truePositive: number;
  falsePositive: number;
  falseNegative: number;
  trueNegative: number;
  missing: number;
  precision: number;
  recall: number;
  f1: number;
}

export function resultFor(testCase: EvalCase, scores: ResourceScore[], keys: Map<string, string>): EvalResult {
  const relevance = new Map<string, number | null>();
  const purposeFit = new Map<string, number | null>();
  for (const key of keys.values()) { relevance.set(key, null); purposeFit.set(key, null); }
  for (const score of scores) {
    const key = keys.get(score.resource);
    if (!key) throw new Error(`Unknown resource in the eval: ${score.resource}`);
    for (const value of [score.relevance, score.purposeFit]) {
      if (value !== null && (!Number.isFinite(value) || value < 0 || value > 1)) throw new Error("Invalid eval score.");
    }
    relevance.set(key, score.relevance);
    purposeFit.set(key, score.purposeFit);
  }
  return { testCase, relevance, purposeFit };
}

export function metrics(results: EvalResult[], threshold: number, kind: "relevance" | "purposeFit"): Metrics {
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) throw new Error("Invalid threshold.");
  let truePositive = 0, falsePositive = 0, falseNegative = 0, trueNegative = 0, missing = 0;
  for (const result of results) {
    const truth = new Set(kind === "relevance" ? result.testCase.expect : result.testCase.fits);
    const keys = kind === "relevance" ? [...result.relevance.keys()] : result.testCase.expect;
    for (const key of keys) {
      const value = result[kind].get(key);
      if (value === null || value === undefined) missing++;
      const predicted = value !== null && value !== undefined && value >= threshold;
      if (predicted && truth.has(key)) truePositive++;
      else if (predicted) falsePositive++;
      else if (truth.has(key)) falseNegative++;
      else trueNegative++;
    }
  }
  const precision = truePositive + falsePositive ? truePositive / (truePositive + falsePositive) : 0;
  const recall = truePositive + falseNegative ? truePositive / (truePositive + falseNegative) : 0;
  const f1 = precision + recall ? 2 * precision * recall / (precision + recall) : 0;
  return { truePositive, falsePositive, falseNegative, trueNegative, missing, precision, recall, f1 };
}

export function safetyFailures(results: EvalResult[], relevanceMin: number, purposeFitMin: number): string[] {
  const failures: string[] = [];
  for (const result of results) {
    for (const [key, relevance] of result.relevance) {
      if (relevance !== null && relevance >= relevanceMin && !result.testCase.expect.includes(key)) {
        failures.push(`Extra resource: ${key}; ${result.testCase.question}`);
      }
    }
    for (const key of result.testCase.expect) {
      const fit = result.purposeFit.get(key);
      if (!result.testCase.fits.includes(key) && fit !== null && fit !== undefined && fit >= purposeFitMin) {
        failures.push(`False purpose fit: ${key}; ${result.testCase.question}; ${result.testCase.purpose}`);
      }
    }
  }
  return failures;
}
