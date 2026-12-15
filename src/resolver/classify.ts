import type { ResourceScore } from "../types.js";

export function classify(
  scores: ResourceScore[],
  t: { relevance_min: number; borderline_min: number },
): { relevant: ResourceScore[]; borderline: ResourceScore[] } {
  const byRelevance = scores.filter((s) => s.relevance !== null && Number.isFinite(s.relevance) && s.relevance >= 0 && s.relevance <= 1)
    .sort((a, b) => b.relevance! - a.relevance!);
  return {
    relevant: byRelevance.filter((s) => s.relevance !== null && s.relevance >= t.relevance_min),
    borderline: byRelevance.filter(
      (s) => s.relevance !== null && s.relevance >= t.borderline_min && s.relevance < t.relevance_min,
    ),
  };
}
