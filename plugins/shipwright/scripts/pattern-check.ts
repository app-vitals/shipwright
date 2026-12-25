#!/usr/bin/env bun
/**
 * plugins/shipwright/scripts/pattern-check.ts
 *
 * Run every enabled `enforce` pattern against a repo and classify the result
 * against each pattern's shrink-only baseline. `exemplar` patterns are skipped.
 *
 *   bun pattern-check.ts [--repo <dir>] [--defaults <dir>] [--metrics]
 *                        [--update-baseline] [--init-baseline]
 *
 *   --repo <dir>        repo root (default: cwd)
 *   --defaults <dir>    plugin default pattern files (default: none)
 *   --metrics           add a `metrics` key to the JSON (see below)
 *   --update-baseline   remove stale baseline entries (never adds); the result
 *                       lists them under `removed` and they no longer fail
 *   --init-baseline     create a baseline for each enforced pattern that has
 *                       none, from current violations; patterns already
 *                       baselined are skipped and reported under `init`
 *
 * Stdout is always one JSON document:
 *   {
 *     patternsDeclared: number,        // enforce patterns declared (incl. not applicable); 0 is explicit
 *     patterns: [{
 *       id, severity, route, principle?, baseline,
 *       new:   [{patternId, file, line, snippet}],
 *       known: [{patternId, file, line, snippet}],
 *       stale: [{file, snippet}],      // baseline entries with no violation
 *       removed?: [{file, snippet}],   // only with --update-baseline
 *       counts: {new, known, stale}
 *     }],
 *     notApplicable: string[],         // ids skipped: no file matches `applies_when`
 *     totals: {new, known, stale},
 *     init?: {                         // only with --init-baseline
 *       created: string[],             // ids of patterns given a new baseline
 *       skipped: string[]              // ids of patterns that already had one
 *     },
 *     disabled: [{id, reason, file}],
 *     metrics?: {                      // only with --metrics, for the cron run record
 *       patterns: [{id, baselineSize, new, known, stale}],
 *       totals: {baselineSize, new, known, stale}
 *     }
 *   }
 * baselineSize = entries in the baseline file (known + stale) at read time.
 *
 * Exit codes:
 *   0  no new or stale violations in any pattern
 *   1  at least one pattern has new or stale violations
 *   2  usage error, pattern load error or baseline error; stdout is
 *      {error: string, errors: string[]} (PatternError lists every problem)
 */

import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  type Violation as BaselineViolation,
  classify,
  initBaseline,
  readBaseline,
  updateBaseline,
} from "./baselines.ts";
import {
  DETECTOR_TYPES,
  listFiles,
  loadSourceFiles,
  runDetector,
} from "./pattern-detectors.ts";
import {
  runSecurityDetector,
  SECURITY_DETECTOR_TYPES,
} from "./pattern-security-detectors.ts";
import {
  runStructuralDetector,
  STRUCTURAL_DETECTOR_TYPES,
} from "./pattern-structural-detectors.ts";
import { loadPatterns, type Pattern, PatternError } from "./patterns.ts";

interface Options {
  repo: string;
  defaults?: string;
  metrics: boolean;
  update: boolean;
  init: boolean;
}

class UsageError extends Error {}

export function parseArgs(argv: string[]): Options {
  const o: Options = {
    repo: process.cwd(),
    metrics: false,
    update: false,
    init: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--repo" || a === "--defaults") {
      const v = argv[++i];
      if (!v || v.startsWith("--"))
        throw new UsageError(`${a} requires a value`);
      if (a === "--repo") o.repo = resolve(v);
      else o.defaults = resolve(v);
    } else if (a === "--metrics") o.metrics = true;
    else if (a === "--update-baseline") o.update = true;
    else if (a === "--init-baseline") o.init = true;
    else throw new UsageError(`unknown argument: ${a}`);
  }
  if (o.update && o.init)
    throw new UsageError("--update-baseline and --init-baseline are exclusive");
  return o;
}

type Found = BaselineViolation & { patternId: string; line: number };

function detect(root: string, p: Pattern): Found[] {
  const type = p.detector.type;
  const files = loadSourceFiles(root, p);
  if ((DETECTOR_TYPES as readonly string[]).includes(type))
    return runDetector(p, files);
  if ((STRUCTURAL_DETECTOR_TYPES as readonly string[]).includes(type))
    return runStructuralDetector(p, files);
  if ((SECURITY_DETECTOR_TYPES as readonly string[]).includes(type))
    return runSecurityDetector(p, files);
  throw new Error(`${p.id}: unknown detector type ${type}`);
}

/** True when the pattern has no `applies_when` guard or a repo file matches one. */
function applicable(files: string[], p: Pattern): boolean {
  const globs = p.applies_when;
  if (!globs) return true;
  const matchers = globs.map((g) => new Bun.Glob(g));
  return files.some((f) => matchers.some((m) => m.match(f)));
}

export function check(o: Options) {
  const { patterns, disabled } = loadPatterns({
    repoRoot: o.repo,
    defaultsDir: o.defaults,
  });
  const declared = patterns.filter((p) => p.kind === "enforce");
  const repoFiles = declared.some((p) => p.applies_when)
    ? listFiles(o.repo)
    : [];
  const enforced = declared.filter((p) => applicable(repoFiles, p));
  const notApplicable = declared
    .filter((p) => !enforced.includes(p))
    .map((p) => p.id);
  const basePath = (p: Pattern) =>
    isAbsolute(p.baseline) ? p.baseline : join(o.repo, p.baseline);

  const found = new Map<string, Found[]>();
  for (const p of enforced) found.set(p.id, detect(o.repo, p));

  const init: { created: string[]; skipped: string[] } = {
    created: [],
    skipped: [],
  };
  if (o.init) {
    for (const p of enforced) {
      if (existsSync(basePath(p))) {
        init.skipped.push(p.id);
        continue;
      }
      initBaseline(basePath(p), found.get(p.id) ?? []);
      init.created.push(p.id);
    }
  }

  const results = enforced.map((p) => {
    const violations = found.get(p.id) ?? [];
    const baseline = readBaseline(basePath(p));
    const baselineSize = baseline.length;
    const c = classify(violations, baseline);
    let stale = c.stale;
    let removed: BaselineViolation[] | undefined;
    if (o.update) {
      removed = updateBaseline(basePath(p), violations);
      stale = [];
    }
    return {
      id: p.id,
      severity: p.severity,
      route: p.route,
      ...(p.principle ? { principle: p.principle } : {}),
      baseline: p.baseline,
      new: c.new,
      known: c.known,
      stale,
      ...(removed ? { removed } : {}),
      counts: { new: c.new.length, known: c.known.length, stale: stale.length },
      baselineSize,
    };
  });

  const sum = (f: (r: (typeof results)[number]) => number) =>
    results.reduce((n, r) => n + f(r), 0);
  const totals = {
    new: sum((r) => r.counts.new),
    known: sum((r) => r.counts.known),
    stale: sum((r) => r.counts.stale),
  };
  const out: Record<string, unknown> = {
    patternsDeclared: declared.length,
    notApplicable,
    patterns: results.map(({ baselineSize: _b, ...r }) => r),
    totals,
    disabled,
    ...(o.init ? { init } : {}),
  };
  if (o.metrics)
    out.metrics = {
      patterns: results.map((r) => ({
        id: r.id,
        baselineSize: r.baselineSize,
        ...r.counts,
      })),
      totals: { baselineSize: sum((r) => r.baselineSize), ...totals },
    };
  return { out, failed: totals.new > 0 || totals.stale > 0 };
}

if (import.meta.main) {
  try {
    const { out, failed } = check(parseArgs(process.argv.slice(2)));
    console.log(JSON.stringify(out, null, 2));
    process.exit(failed ? 1 : 0);
  } catch (e) {
    const errors =
      e instanceof PatternError ? e.errors : [(e as Error).message];
    console.log(
      JSON.stringify(
        {
          error: e instanceof PatternError ? "invalid patterns" : errors[0],
          errors,
        },
        null,
        2,
      ),
    );
    process.exit(2);
  }
}
