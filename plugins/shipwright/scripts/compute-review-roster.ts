#!/usr/bin/env bun
// Builds the multi-reviewer `Reviewers:` roster block for /review (Step 10).
//
// Input: the configured reviewers in order (each with its resolved model) and
// the merged `sources` side map of the posted findings (finding key -> the
// reviewer types that reported it). Output: the finished roster text, one
// `- type (model, N findings|no findings)` line per reviewer
// (references/review/multi-reviewer.md "Roster block"). Fewer than two
// reviewers -> empty text (single-reviewer reviews carry no roster).
//
// CLI (JSON arg or stdin):
//   bun run plugins/shipwright/scripts/compute-review-roster.ts '{"reviewers":[{"type":"a:b","model":"sonnet"}],"sources":{"f1":["a:b"]}}'
// -> {"roster":"Reviewers:\n- a:b (sonnet, 1 finding)"}

export type RosterReviewer = { type: string; model: string };

export type RosterInput = {
  reviewers: RosterReviewer[];
  sources: Record<string, string[]>;
};

function bareType(entry: string): string {
  return entry.trim().replace(/@[^@]*$/, "");
}

export function computeRoster(input: RosterInput): string {
  const seen = new Set<string>();
  const reviewers = input.reviewers
    .map((r) => ({ type: bareType(r.type), model: r.model }))
    .filter((r) => r.type !== "" && !seen.has(r.type) && seen.add(r.type));
  if (reviewers.length < 2) return "";

  const counts = new Map<string, number>();
  for (const types of Object.values(input.sources ?? {})) {
    for (const t of new Set(types.map(bareType))) {
      counts.set(t, (counts.get(t) ?? 0) + 1);
    }
  }

  const lines = reviewers.map(({ type, model }) => {
    const n = counts.get(type) ?? 0;
    const label = n === 0 ? "no findings" : `${n} ${n === 1 ? "finding" : "findings"}`;
    return `- ${type} (${model}, ${label})`;
  });
  return ["Reviewers:", ...lines].join("\n");
}

if (import.meta.main) {
  const arg = process.argv[2];
  const raw = arg && arg.length > 0 ? arg : await Bun.stdin.text();
  const parsed = JSON.parse(raw) as Partial<RosterInput>;
  if (!Array.isArray(parsed.reviewers)) {
    throw new Error('Input JSON must have a "reviewers" array');
  }
  const roster = computeRoster({
    reviewers: parsed.reviewers,
    sources: parsed.sources ?? {},
  });
  console.log(JSON.stringify({ roster }));
}
