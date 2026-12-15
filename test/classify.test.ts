import { describe, expect, it } from "vitest";
import { classify } from "../src/resolver/classify.js";

const t = { relevance_min: 0.6, borderline_min: 0.4 };

describe("classify", () => {
  it("splits by thresholds, inclusive at the minimum", () => {
    const r = classify(
      [
        { resource: "a", relevance: 0.6, purposeFit: 0.9 },
        { resource: "b", relevance: 0.59, purposeFit: 0.9 },
        { resource: "c", relevance: 0.4, purposeFit: 0.9 },
        { resource: "d", relevance: 0.39, purposeFit: 0.9 },
      ],
      t,
    );
    expect(r.relevant.map((s) => s.resource)).toEqual(["a"]);
    expect(r.borderline.map((s) => s.resource)).toEqual(["b", "c"]);
  });

  it("treats a missing relevance as not relevant", () => {
    const r = classify([{ resource: "a", relevance: null, purposeFit: 0.9 }], t);
    expect(r).toEqual({ relevant: [], borderline: [] });
  });

  it("rejects non-probability relevance values", () => {
    const scores = [NaN, Infinity, -0.1, 1.1].map((relevance, index) => ({ resource: `${index}`, relevance, purposeFit: 1 }));
    expect(classify(scores, t)).toEqual({ relevant: [], borderline: [] });
  });

  it("orders relevant items by relevance, highest first", () => {
    const r = classify(
      [
        { resource: "a", relevance: 0.7, purposeFit: null },
        { resource: "b", relevance: 0.95, purposeFit: null },
      ],
      t,
    );
    expect(r.relevant.map((s) => s.resource)).toEqual(["b", "a"]);
  });
});
