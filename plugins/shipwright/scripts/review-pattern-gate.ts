#!/usr/bin/env bun
/**
 * plugins/shipwright/scripts/review-pattern-gate.ts
 *
 * Decides whether a review may approve as far as pattern hits go: every hit the
 * PR introduces, enforced or candidate, needs a decision.
 *
 *   bun review-pattern-gate.ts <pattern-check --base output> --repo org/repo
 *        [--decisions <decisions.json>]
 *
 * Decisions, one per hit; without --decisions every hit is undecided:
 *   {fingerprint, decision: "finding"}            raised, to be fixed in the PR
 *   {fingerprint, decision: "dismissed", reason}  not a problem
 *
 * Prints {approvable, undecided, findings, dismissed, report, error?,
 * patternsNotLoaded?}. `approvable` is true only when every hit is dismissed.
 * Dismissals are saved as the entropy patrol saves its own
 * (candidate-judgments.ts), covering every copy of the line in the file, so the
 * patrol does not ask again. A failed save sets `error`: the decision stands and
 * the patrol asks again. Stored dismissals are not read: code around an
 * unchanged line may change between pushes, so each review decides for itself.
 *
 * When pattern-check could not load the patterns (`loadError` output) there are
 * no hits to decide and `patternsNotLoaded` is set. Any other `error` output is
 * a crashed run: exit 1.
 *
 * The matched line may hold a secret, so its text is never printed or stored,
 * and a reason that quotes a value from it is refused.
 *
 * Exit codes: 0 done, 1 invalid input or decisions (nothing saved; do not
 * approve), 2 usage error (do not approve).
 */

import { parseArgs } from "node:util";
import {
  type Candidate,
  type CandidateGroup,
  type CandidatePattern,
  type Deps,
  type Dismissal,
  groupCandidates,
  message,
  oneLine,
  productionDeps,
  publicPart,
  readJson,
  reopenCandidates,
  reportLine,
  saveDismissals,
  textProblem,
} from "./candidate-judgments.ts";

type Hit = CandidatePattern["hits"][number] & { lines?: number[] };

interface CheckOutput {
  error?: string;
  loadError?: boolean;
  patterns?: { id: string; new: Hit[] }[];
  candidates?: { id: string; hits: Hit[] }[];
}

interface Decision {
  fingerprint: string;
  decision: "finding" | "dismissed";
  reason?: string;
}

/** The introduced hits, each with the line numbers of all its copies. */
function introducedHits(check: CheckOutput): CandidateGroup[] {
  if (!Array.isArray(check.patterns) || !Array.isArray(check.candidates))
    throw new Error("not a pattern-check result");
  const all = [
    ...check.patterns.map((p) => ({ id: p.id, hits: p.new })),
    ...check.candidates.map((c) => ({ id: c.id, hits: c.hits })),
  ];
  return groupCandidates(
    all.map(({ id, hits }) => ({
      id,
      hits: hits.flatMap((hit) => {
        if (!hit.lines?.length)
          throw new Error(
            "a hit has no `lines`: run pattern-check with --base",
          );
        return hit.lines.map((line) => ({ ...hit, line }));
      }),
    })),
  ).map((g) => ({ ...g, lines: [...new Set(g.lines)] }));
}

/** Decisions by fingerprint. Throws, naming every problem, if any is invalid. */
function checkDecisions(
  decisions: unknown,
  groups: CandidateGroup[],
): Map<string, Decision> {
  if (!Array.isArray(decisions))
    throw new Error("decisions: expected an array");
  const hits = new Map(groups.map((g) => [g.fingerprint, g]));
  const checked = new Map<string, Decision>();
  const problemWith = (d: Decision | null): string | undefined => {
    const g = hits.get(d?.fingerprint ?? "");
    if (!d || !g) return "fingerprint is not a hit of this review";
    if (checked.has(d.fingerprint))
      return "more than one decision for this fingerprint";
    if (d.decision === "finding") return undefined;
    if (d.decision !== "dismissed")
      return 'decision must be "finding" or "dismissed"';
    return textProblem(d.reason, "reason", g);
  };
  const problems: string[] = [];
  decisions.forEach((d, i) => {
    const problem = problemWith(d);
    if (problem) problems.push(`decisions[${i}]: ${problem}`);
    else checked.set(d.fingerprint, d);
  });
  if (problems.length)
    throw new Error(
      `invalid decisions, nothing saved:\n${problems.join("\n")}`,
    );
  return checked;
}

async function gate(
  check: CheckOutput,
  decisions: unknown,
  repo: string,
  deps: Deps,
) {
  const now = deps.clock.now();
  const patternsNotLoaded = check?.loadError === true;
  // Any other error means the check crashed: nothing was looked at.
  if (typeof check?.error === "string" && !patternsNotLoaded)
    throw new Error("pattern-check failed, so no hit was checked");
  const groups = patternsNotLoaded ? [] : introducedHits(check ?? {});
  const decisionOf = checkDecisions(decisions, groups);

  const undecided: Candidate[] = [];
  const findings: Candidate[] = [];
  const dismissals: Dismissal[] = [];
  for (const g of groups) {
    const d = decisionOf.get(g.fingerprint);
    if (!d) undecided.push(publicPart(g));
    else if (d.decision === "finding") findings.push(publicPart(g));
    else
      dismissals.push({
        ...publicPart(g),
        reason: oneLine(d.reason ?? ""),
        dismissedAt: now.toISOString(),
      });
  }

  const saved = new Set<string>();
  let error: string | undefined;
  if (dismissals.length > 0)
    try {
      await saveDismissals(repo, dismissals, undefined, now, deps, saved);
    } catch (e) {
      error = `dismissals could not be saved: ${message(e)}`;
    }
  if (findings.length > 0)
    try {
      await reopenCandidates(repo, findings, undefined, now, deps);
    } catch (e) {
      error = `earlier dismissals could not be cleared: ${message(e)}`;
    }
  const dismissed = dismissals.map((d) => ({
    ...d,
    saved: saved.has(d.fingerprint),
  }));
  return {
    approvable: undecided.length === 0 && findings.length === 0,
    undecided,
    findings,
    dismissed,
    report: dismissed.map(reportLine),
    ...(error ? { error } : {}),
    ...(patternsNotLoaded ? { patternsNotLoaded } : {}),
  };
}

const USAGE =
  "usage: review-pattern-gate.ts <pattern-check --base output> --repo org/repo [--decisions <file>]";

function parseCli(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { repo: { type: "string" }, decisions: { type: "string" } },
  });
  const [checkFile, ...extra] = positionals;
  const { repo = "", decisions } = values;
  if (!checkFile || extra.length) throw new Error("expected one input file");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo))
    throw new Error("--repo org/repo is required");
  return { checkFile, repo, decisions };
}

export async function main(argv: string[], deps: Deps): Promise<number> {
  let cli: ReturnType<typeof parseCli>;
  try {
    cli = parseCli(argv);
  } catch (e) {
    deps.warn(`error: ${message(e)}\n${USAGE}`);
    return 2;
  }
  try {
    const check = readJson(cli.checkFile) as CheckOutput;
    const decisions = cli.decisions ? readJson(cli.decisions) : [];
    const result = await gate(check, decisions, cli.repo, deps);
    deps.print(JSON.stringify(result, null, 2));
    return 0;
  } catch (e) {
    deps.warn(`error: ${message(e)}`);
    return 1;
  }
}

if (import.meta.main)
  process.exit(await main(process.argv.slice(2), productionDeps()));
