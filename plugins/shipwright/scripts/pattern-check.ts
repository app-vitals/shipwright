#!/usr/bin/env bun
/**
 * plugins/shipwright/scripts/pattern-check.ts
 *
 * Run every enabled `enforce` pattern against a repo and classify the result
 * against each pattern's shrink-only baseline. `candidate` patterns run too, but
 * their hits are listed apart for the agent to judge: they never fail the run
 * and have no baseline. `exemplar` patterns are skipped.
 * The config files under `.shipwright/` are checked against their JSON Schemas
 * (config-schemas.ts), with or without defaults; --base does not apply to them.
 *
 *   bun pattern-check.ts [--repo <dir>] [--defaults <dir> | --no-defaults]
 *                        [--base <ref>] [--metrics] [--update-baseline]
 *                        [--init-baseline]
 *
 *   --repo <dir>        repo root (default: cwd)
 *   --defaults <dir>    default pattern files (default: the plugin's own
 *                       references/patterns)
 *   --no-defaults       load no default patterns; a repo pattern that extends
 *                       or disables a default then fails to load. Exclusive
 *                       with --defaults
 *   --base <ref>        report as new only violations introduced since <ref>
 *                       (see below)
 *   --metrics           add a `metrics` key to the JSON (see below)
 *   --update-baseline   remove stale baseline entries (never adds); the result
 *                       lists them under `removed` and they no longer fail
 *   --init-baseline     create a baseline for each enforced pattern that has
 *                       none, from current violations; patterns already
 *                       baselined are skipped and reported under `init`
 *
 * With --base, a violation is new only in excess of both the baseline and the
 * tree at <ref>, counted per file plus snippet. The base tree is checked with
 * the working tree's patterns, and the working tree (uncommitted and untracked
 * files included, git-ignored files excluded) is the head. known, stale, the
 * baseline flags and the exit codes are unaffected. <ref> is compared as
 * given: to report what a branch introduced, pass its merge base
 * (`git merge-base <target> HEAD`). Submodule contents are not in the base
 * tree, so violations in them count as new. A candidate's `hits` then hold only
 * the hits in excess of the base tree. Each `new` entry and hit then also has
 * `lines`: every line of the file with that violation and text, the copies that
 * are not new included.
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
 *       counts: {new, known, stale},
 *       exempted: number               // occurrences covered by patternExemptions
 *     }],
 *     candidates: [{                   // candidate patterns: judged, never fail
 *       id, severity, route, principle?,
 *       hits: [{patternId, file, line, snippet}],
 *       exempted: number
 *     }],
 *     notApplicable: string[],         // ids skipped (enforce and candidate): no file matches `applies_when`
 *     totals: {new, known, stale, exempted, staleExemptions, candidates},
 *     staleExemptions: [{pattern, file, snippet}],  // exemptions matching nothing
 *     configErrors: [{file, field, message}],  // invalid config; no values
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
 * The `route-auth` detector does not report a file covered by a route sweep test
 * listed in <repo>/.shipwright/security.yml (`auth.sweep_tests`, coverage as in
 * security-access-control.ts). The sweep is not run here.
 *
 * Reviewed exemptions are read from `patternExemptions` in
 * <repo>/.shipwright/suppressions.yml (schema: references/patterns-schema.md).
 * One entry covers one occurrence with the same pattern id, file and snippet; it
 * is in neither new nor known, and the baseline flags never see it. The same
 * entries apply to the --base tree. An expired accepted_risk entry stops
 * exempting. An entry that matches no occurrence is stale and fails the run;
 * with --no-defaults, `shipwright/` entries cannot be evaluated and are skipped.
 *
 * Exit codes (candidate hits never affect them):
 *   0  no new or stale violations, no stale exemption and no invalid config
 *   1  at least one new or stale violation, stale exemption or invalid config
 *   2  usage error, pattern load error, invalid patternExemptions, baseline
 *      error, or a --base that does not resolve to a commit; stdout is
 *      {error: string, errors: string[], loadError?: true} (PatternError and SuppressionsError
 *      list every problem)
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  type Violation as BaselineViolation,
  classify,
  initBaseline,
  readBaseline,
  updateBaseline,
} from "./baselines.ts";
import { type Clock, SystemClock } from "./clock.ts";
import { checkConfig } from "./config-schemas.ts";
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
import {
  applicable,
  DEFAULT_NAMESPACE,
  loadPatterns,
  type Pattern,
  PatternError,
  PLUGIN_DEFAULTS_DIR,
} from "./patterns.ts";
import { sweepCoveredModules } from "./security-access-control.ts";
import {
  evaluateExpiry,
  type PatternExemption,
  parsePatternExemptions,
  SuppressionsError,
} from "./suppressions.ts";

interface Options {
  repo: string;
  defaults?: string;
  base?: string;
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
  let noDefaults = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--repo" || a === "--defaults" || a === "--base") {
      const v = argv[++i];
      if (!v || v.startsWith("--"))
        throw new UsageError(`${a} requires a value`);
      if (a === "--repo") o.repo = resolve(v);
      else if (a === "--defaults") o.defaults = resolve(v);
      else o.base = v;
    } else if (a === "--no-defaults") noDefaults = true;
    else if (a === "--metrics") o.metrics = true;
    else if (a === "--update-baseline") o.update = true;
    else if (a === "--init-baseline") o.init = true;
    else throw new UsageError(`unknown argument: ${a}`);
  }
  if (o.update && o.init)
    throw new UsageError("--update-baseline and --init-baseline are exclusive");
  if (noDefaults && o.defaults)
    throw new UsageError("--defaults and --no-defaults are exclusive");
  if (!noDefaults) o.defaults ??= PLUGIN_DEFAULTS_DIR;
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
  if ((SECURITY_DETECTOR_TYPES as readonly string[]).includes(type)) {
    const found = runSecurityDetector(p, files);
    return type === "route-auth" ? withoutSweepCovered(root, found) : found;
  }
  throw new Error(`${p.id}: unknown detector type ${type}`);
}

/**
 * The route rule reads one file at a time, so auth installed elsewhere is
 * invisible to it. A file a declared route sweep test covers is left to the
 * sweep. `root` is the tree being checked, so --base uses that tree's sweeps.
 */
function withoutSweepCovered(root: string, found: Found[]): Found[] {
  if (found.length === 0) return found;
  const files = [...new Set(found.map((v) => v.file))];
  const covered = sweepCoveredModules(root, files);
  return found.filter((v) => !covered.has(v.file));
}

const SUPPRESSIONS_FILE = ".shipwright/suppressions.yml";

/** The repo's `patternExemptions`; errors name the file. */
function readExemptions(repo: string): PatternExemption[] {
  const path = join(repo, SUPPRESSIONS_FILE);
  if (!existsSync(path)) return [];
  try {
    return parsePatternExemptions(readFileSync(path, "utf8"));
  } catch (e) {
    if (!(e instanceof SuppressionsError)) throw e;
    throw new SuppressionsError(
      e.errors.map((m) => `${SUPPRESSIONS_FILE}: ${m}`),
    );
  }
}

/**
 * Take exempted occurrences out of one pattern's violations. One entry covers
 * one occurrence (a multiset, as for baselines). Expired entries exempt nothing;
 * `stale` holds the entries, expired or not, that no occurrence is left for.
 */
function exempt(
  violations: Found[],
  entries: PatternExemption[],
  clock: Clock,
) {
  const expired = (e: PatternExemption) => evaluateExpiry(e, clock).expired;
  const live = classify(
    violations,
    entries.filter((e) => !expired(e)),
  );
  const lapsed = classify(live.new, entries.filter(expired));
  return {
    kept: live.new,
    exempted: live.known.length,
    stale: [...live.stale, ...lapsed.stale],
  };
}

/** Inherited from e.g. a git hook, these would redirect `git -C <repo>`. */
const GIT_REDIRECTS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
];

function git(repo: string, args: string[], indexFile?: string): string {
  const env = { ...process.env };
  for (const name of GIT_REDIRECTS) delete env[name];
  if (indexFile) env.GIT_INDEX_FILE = indexFile;
  const r = spawnSync("git", ["-C", repo, ...args], {
    env,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.status !== 0)
    throw new Error(
      `git ${args[0]} failed: ${r.error?.message ?? r.stderr.trim()}`,
    );
  return r.stdout.replace(/\n$/, "");
}

function resolveCommit(repo: string, ref: string): string {
  try {
    return git(repo, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${ref}^{commit}`,
    ]);
  } catch (e) {
    throw new Error(
      `--base ${ref}: cannot resolve to a commit in ${repo} (${(e as Error).message})`,
    );
  }
}

/**
 * Violations in the tree of `commit`, by pattern id. The tree is written to a
 * temp directory through a temp index, so the repo's index and working tree are
 * untouched. Not `git archive`: its export-ignore attributes drop files.
 */
function detectAtCommit(
  repo: string,
  commit: string,
  patterns: Pattern[],
): Map<string, Found[]> {
  const tmp = mkdtempSync(join(tmpdir(), "pattern-check-base-"));
  try {
    const index = join(tmp, "index");
    const tree = join(tmp, "tree");
    git(repo, ["read-tree", commit], index);
    git(repo, ["checkout-index", "-a", `--prefix=${tree}/`], index);
    // `repo` may be a subdirectory, which may not have existed at `commit`.
    const root = join(tree, git(repo, ["rev-parse", "--show-prefix"]));
    const present = existsSync(root);
    return new Map(patterns.map((p) => [p.id, present ? detect(root, p) : []]));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Adds the line of every copy of the same text in the file to each violation. */
const withCopies = (added: Found[], all: Found[]) =>
  added.map((v) => ({
    ...v,
    lines: all
      .filter((o) => o.file === v.file && o.snippet === v.snippet)
      .map((o) => o.line),
  }));

/** Git-ignored files cannot be part of a change, so nothing in them is new. */
function ignoredMatcher(repo: string): (file: string) => boolean {
  const args = ["--others", "--ignored", "--exclude-standard", "--directory"];
  const list = git(repo, ["ls-files", "-z", ...args])
    .split("\0")
    .filter(Boolean);
  const files = new Set(list);
  // --directory collapses a wholly ignored directory to `dir/`.
  const dirs = list.filter((e) => e.endsWith("/"));
  return (file) => files.has(file) || dirs.some((d) => file.startsWith(d));
}

export function check(o: Options, clock: Clock = SystemClock()) {
  const commit =
    o.base === undefined ? undefined : resolveCommit(o.repo, o.base);
  const { patterns, disabled } = loadPatterns({
    repoRoot: o.repo,
    defaultsDir: o.defaults,
  });
  const declared = patterns.filter((p) => p.kind === "enforce");
  const checked = patterns.filter((p) => p.kind !== "exemplar");
  const repoFiles = checked.some((p) => p.applies_when)
    ? listFiles(o.repo)
    : [];
  const ran = checked.filter((p) => applicable(repoFiles, p));
  const enforced = ran.filter((p) => p.kind === "enforce");
  const judged = ran.filter((p) => p.kind === "candidate");
  const notApplicable = checked
    .filter((p) => !ran.includes(p))
    .map((p) => p.id);
  const basePath = (p: Pattern) =>
    isAbsolute(p.baseline) ? p.baseline : join(o.repo, p.baseline);

  const exemptions = readExemptions(o.repo);
  const entriesFor = (id: string) => exemptions.filter((e) => e.pattern === id);
  // With --no-defaults no default ran, so its entries cannot be judged stale.
  const unjudged = (id: string) =>
    o.defaults === undefined && id.startsWith(`${DEFAULT_NAMESPACE}/`);
  const ranIds = new Set(ran.map((p) => p.id));
  // Entries for an unknown, disabled or inapplicable pattern match nothing.
  const staleExemptions = exemptions
    .filter((e) => !ranIds.has(e.pattern) && !unjudged(e.pattern))
    .map(({ pattern, file, snippet }) => ({ pattern, file, snippet }));

  // `found` holds what is left after exemptions; everything below, the baseline
  // flags included, sees only that.
  const found = new Map<string, Found[]>();
  const exempted = new Map<string, number>();
  for (const p of ran) {
    const r = exempt(detect(o.repo, p), entriesFor(p.id), clock);
    found.set(p.id, r.kept);
    exempted.set(p.id, r.exempted);
    staleExemptions.push(...r.stale.map((s) => ({ pattern: p.id, ...s })));
  }
  const atBase = commit ? detectAtCommit(o.repo, commit, ran) : undefined;
  const ignored = commit ? ignoredMatcher(o.repo) : undefined;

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
    // Base copies the baseline already accounts for must not also absorb an
    // added duplicate, so only the base's surplus over `known` is subtracted.
    // The base is exempted like the head, or an exempted base copy would absorb
    // an added one.
    const added = atBase
      ? classify(
          c.new.filter((v) => !ignored?.(v.file)),
          classify(
            exempt(atBase.get(p.id) ?? [], entriesFor(p.id), clock).kept,
            c.known,
          ).new,
        ).new
      : c.new;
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
      new: atBase ? withCopies(added, violations) : added,
      known: c.known,
      stale,
      ...(removed ? { removed } : {}),
      counts: { new: added.length, known: c.known.length, stale: stale.length },
      exempted: exempted.get(p.id) ?? 0,
      baselineSize,
    };
  });

  // Candidates have no baseline; with --base only the base's surplus is new.
  const candidates = judged.map((p) => {
    const kept = found.get(p.id) ?? [];
    const hits = atBase
      ? classify(
          kept.filter((v) => !ignored?.(v.file)),
          exempt(atBase.get(p.id) ?? [], entriesFor(p.id), clock).kept,
        ).new
      : kept;
    return {
      id: p.id,
      severity: p.severity,
      route: p.route,
      ...(p.principle ? { principle: p.principle } : {}),
      hits: atBase ? withCopies(hits, kept) : hits,
      exempted: exempted.get(p.id) ?? 0,
    };
  });

  // After the baseline flags, so a baseline they write is checked too.
  const configErrors = checkConfig(o.repo);
  const sum = (f: (r: (typeof results)[number]) => number) =>
    results.reduce((n, r) => n + f(r), 0);
  const totals = {
    new: sum((r) => r.counts.new),
    known: sum((r) => r.counts.known),
    stale: sum((r) => r.counts.stale),
  };
  const key = (e: (typeof staleExemptions)[number]) =>
    JSON.stringify([e.pattern, e.file, e.snippet]);
  staleExemptions.sort((a, b) => key(a).localeCompare(key(b)));
  const out: Record<string, unknown> = {
    patternsDeclared: declared.length,
    notApplicable,
    patterns: results.map(({ baselineSize: _b, ...r }) => r),
    candidates,
    totals: {
      ...totals,
      exempted:
        sum((r) => r.exempted) + candidates.reduce((n, c) => n + c.exempted, 0),
      staleExemptions: staleExemptions.length,
      candidates: candidates.reduce((n, c) => n + c.hits.length, 0),
    },
    staleExemptions,
    configErrors,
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
  const failed =
    totals.new > 0 ||
    totals.stale > 0 ||
    staleExemptions.length > 0 ||
    configErrors.length > 0;
  return { out, failed };
}

if (import.meta.main) {
  try {
    const { out, failed } = check(parseArgs(process.argv.slice(2)));
    console.log(JSON.stringify(out, null, 2));
    process.exit(failed ? 1 : 0);
  } catch (e) {
    const invalid =
      e instanceof PatternError
        ? "invalid patterns"
        : e instanceof SuppressionsError
          ? "invalid suppressions"
          : undefined;
    const errors =
      e instanceof PatternError || e instanceof SuppressionsError
        ? e.errors
        : [(e as Error).message];
    console.log(
      JSON.stringify(
        {
          error: invalid ?? errors[0],
          errors,
          // Config that would not load, as opposed to a run that crashed. The
          // review gate only lets the former through.
          ...(invalid ? { loadError: true } : {}),
        },
        null,
        2,
      ),
    );
    process.exit(2);
  }
}
