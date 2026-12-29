#!/usr/bin/env bun
/**
 * plugins/shipwright/scripts/pattern-findings.ts
 *
 * Map `pattern-check.ts --metrics` output to entropy-scan handoff findings.
 *
 *   bun pattern-findings.ts <pattern-check.json>
 *   bun pattern-check.ts --metrics | bun pattern-findings.ts -
 *
 * Prints {findings, linkedPrinciples, metrics, exempted, staleExemptions}:
 *   findings         one per pattern with new, known or stale entries; severity comes from
 *                    the pattern (critical maps to high), `file` is the first affected file
 *                    and `symbol` is the pattern id (the suppression match key);
 *                    `baseline` is the pattern's baseline file and `locations` lists
 *                    every entry as {file, line?, state} with no matched content
 *   linkedPrinciples principle ids named by a declared pattern's `principle` field, candidate
 *                    patterns included (candidate-judgments.ts makes their findings); the scan
 *                    skips natural-language Detection for these so nothing is reported twice
 *   metrics          flat numeric run-record metrics: `patternBaseline.<id>` (baseline size
 *                    per pattern) and `patternBaselineTotal`; run-record metrics must all be
 *                    numbers, so no nested objects
 *   exempted         occurrences left out of the findings by `patternExemptions`
 *   staleExemptions  exemptions matching nothing, as {pattern, file} with no matched content
 */

import { readFileSync } from "node:fs";

interface Hit {
  file: string;
  line?: number;
}
interface PatternResult {
  id: string;
  severity?: string;
  route?: string;
  principle?: string;
  baseline?: string;
  new: Hit[];
  known: Hit[];
  stale: { file: string }[];
  counts?: { new: number; known: number; stale: number };
}
interface CheckOutput {
  patterns?: PatternResult[];
  candidates?: { id: string; principle?: string }[];
  totals?: { exempted?: number };
  staleExemptions?: { pattern: string; file: string; snippet?: string }[];
  metrics?: {
    patterns: { id: string; baselineSize: number }[];
    totals: { baselineSize: number };
  };
}

export interface PatternLocation {
  file: string;
  line?: number;
  state: "new" | "known" | "stale";
}

export interface PatternFinding {
  ruleId: string;
  severity: "high" | "medium" | "low";
  category: "inconsistent_patterns";
  file: string;
  line: number;
  symbol: string;
  description: string;
  effort: "small";
  route: string;
  patternId: string;
  counts: { new: number; known: number; stale: number };
  baseline?: string;
  locations?: PatternLocation[];
}

/** A `kind: candidate` pattern's hits judged real; see candidate-judgments.ts. */
export type CandidateFinding = Omit<
  PatternFinding,
  "counts" | "baseline" | "locations" | "route"
> & {
  route: "auto" | "review" | "hitl";
  candidates: { file: string; lines: number[]; reason: string; risk: string }[];
};

const SEVERITY = {
  critical: "high",
  high: "high",
  medium: "medium",
  low: "low",
} as const;

export const reportSeverity = (severity = "medium") =>
  SEVERITY[severity as keyof typeof SEVERITY] ?? "medium";

/** Flat numeric metrics: one `patternBaseline.<id>` key per pattern plus the total. */
export function patternMetrics(out: CheckOutput): Record<string, number> {
  const metrics: Record<string, number> = {};
  for (const m of out.metrics?.patterns ?? []) {
    metrics[`patternBaseline.${m.id}`] = m.baselineSize;
  }
  // No metrics means pattern-check never ran the patterns: record no total,
  // since a 0 would read as baseline growth on the next good run.
  if (out.metrics) {
    metrics.patternBaselineTotal = out.metrics.totals.baselineSize;
  }
  return metrics;
}

export function mapPatternFindings(out: CheckOutput) {
  const findings: PatternFinding[] = [];
  const linked = new Set<string>();
  for (const c of out.candidates ?? [])
    if (c.principle) linked.add(c.principle);
  for (const p of out.patterns ?? []) {
    if (p.principle) linked.add(p.principle);
    const counts = {
      new: p.new.length,
      known: p.known.length,
      stale: p.stale.length,
    };
    const first = p.new[0] ?? p.known[0] ?? p.stale[0];
    if (!first) continue;
    findings.push({
      ruleId: `pattern:${p.id}`,
      severity: reportSeverity(p.severity),
      category: "inconsistent_patterns",
      file: first.file,
      line: (first as Hit).line ?? 0,
      symbol: p.id,
      description: `pattern ${p.id}: ${counts.new} new, ${counts.known} known, ${counts.stale} stale`,
      effort: "small",
      route: p.route ?? "review",
      patternId: p.id,
      counts,
      baseline: p.baseline,
      // file and line only: matched content must not reach task text
      locations: (["new", "known", "stale"] as const).flatMap((state) =>
        (p[state] as Hit[]).map(({ file, line }) => ({ file, line, state })),
      ),
    });
  }
  return {
    findings,
    linkedPrinciples: [...linked].sort(),
    metrics: patternMetrics(out),
    exempted: out.totals?.exempted ?? 0,
    // pattern and file only: matched content must not reach docs or task text
    staleExemptions: (out.staleExemptions ?? []).map(({ pattern, file }) => ({
      pattern,
      file,
    })),
  };
}

if (import.meta.main) {
  const arg = process.argv[2];
  if (!arg) {
    console.error("usage: pattern-findings.ts <pattern-check.json | ->");
    process.exit(2);
  }
  const raw = readFileSync(arg === "-" ? 0 : arg, "utf-8");
  console.log(JSON.stringify(mapPatternFindings(JSON.parse(raw)), null, 2));
}
