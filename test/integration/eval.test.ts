import { describe, expect, it } from "vitest";
import { metrics, resultFor, safetyFailures } from "../../eval/metrics.js";
import { runEval } from "../../eval/run.js";

const keys = new Map([["vault://person/dob", "person_dob"], ["vault://preferences/wines", "pref_wines"]]);
const testCase = { question: "DOB?", purpose: "Book dinner", expect: ["person_dob"], fits: [] };

describe("eval metrics", () => {
  it("counts missing expected scores as false negatives", () => {
    const result = resultFor(testCase, [], keys);
    expect(metrics([result], 0.6, "relevance")).toMatchObject({ falseNegative: 1, missing: 2, f1: 0 });
  });
  it("counts extra matches and false purpose fits", () => {
    const result = resultFor(testCase, [...keys.keys()].map((resource) => ({ resource, relevance: 0.9, purposeFit: 0.9 })), keys);
    expect(metrics([result], 0.6, "relevance")).toMatchObject({ truePositive: 1, falsePositive: 1, precision: 0.5, recall: 1 });
    expect(metrics([result], 0.7, "purposeFit").falsePositive).toBe(1);
    expect(safetyFailures([result], 0.6, 0.7)).toHaveLength(2);
  });
  it("rejects an invalid score or label", async () => {
    expect(() => resultFor(testCase, [{ resource: "vault://person/dob", relevance: NaN, purposeFit: 0.9 }], keys)).toThrow();
    await expect(runEval({ score: async () => [] }, [{ ...testCase, expect: ["unknown"] }], "Alex")).rejects.toThrow(/unknown key/);
  });
  it("passes only resource metadata to the resolver", async () => {
    let sawCatalog = false;
    await runEval({ score: async (_input, catalog) => {
      expect(catalog).toHaveLength(22);
      for (const resource of catalog) expect(Object.keys(resource).sort()).toEqual(["description", "key", "sensitivity", "uri"]);
      sawCatalog = true;
      return [];
    } }, [testCase], "Alex");
    expect(sawCatalog).toBe(true);
  });
});
