/**
 * metrics/src/providers/plan-grouping.ts
 * Grouping helpers for the back-to-the-plan route. Pure — no I/O.
 *
 * The unit is the task. A task takes the verdict of its pull request (join by
 * repo + PR number; several tasks can share one). A task with no PR, or whose
 * PR has no final pass/miss verdict (blank, closed without merge, never
 * evaluated), is counted in the task total and in no rate.
 */

import { deriveEntryPoint, type EntryPoint } from "../lib/entry-point.ts";
import type {
  PlanDocumentRecord,
  PlanTaskRecord,
  VerdictPrRecord,
} from "../lib/task-store-client.ts";

/** Plans with fewer tasks in range than this are not listed. */
export const MIN_PLAN_TASKS = 10;

/** A rate kept as its numerator and denominator, never a bare percentage. */
export interface Rate {
  pass: number;
  known: number;
}

/** Task total plus pass-out-of-known for each verdict part and the overall. */
export interface OutcomeCounts {
  tasks: number;
  commits: Rate;
  ci: Rate;
  review: Rate;
  overall: Rate;
}

export interface OutcomeGroup extends OutcomeCounts {
  /** Group key; null when the tasks carry no value for it. */
  key: string | null;
}

/**
 * Tasks of a plan edited after planning, out of the plan's tasks in range.
 * Null on a PlanRow when the summary is missing or its call failed.
 */
export interface EditedShare {
  edited: number;
  tasks: number;
}

export interface PlanRow {
  planDocumentId: string;
  session: string | null;
  pluginVersion: string | null;
  model: string | null;
  ranBy: string | null;
  /** False when the plan has no stamp (older plugin, dev checkout, no row). */
  stamped: boolean;
  tasks: number;
  /** Share perfect: tasks whose PR verdict is perfect, out of known. */
  perfect: Rate;
  /** Edited after planning out of the plan's tasks; null when not available. */
  editedAfterPlanning: EditedShare | null;
}

export function emptyCounts(): OutcomeCounts {
  return {
    tasks: 0,
    commits: { pass: 0, known: 0 },
    ci: { pass: 0, known: 0 },
    review: { pass: 0, known: 0 },
    overall: { pass: 0, known: 0 },
  };
}

/** Index key of a PR: repo and number. */
export function prVerdictKey(repo: string, prNumber: number): string {
  return `${repo}#${prNumber}`;
}

/** PR verdict rows by their join key. */
export function verdictIndex(
  prs: readonly VerdictPrRecord[],
): Map<string, VerdictPrRecord> {
  const index = new Map<string, VerdictPrRecord>();
  for (const p of prs) {
    if (p.repo == null || p.prNumber == null) continue;
    index.set(prVerdictKey(p.repo, p.prNumber), p);
  }
  return index;
}

function addPart(rate: Rate, part: string | null | undefined): void {
  if (part === "pass") {
    rate.pass++;
    rate.known++;
  } else if (part === "miss") {
    rate.known++;
  }
}

/**
 * Counts one task into `counts` with its PR's verdict. Only a perfect or
 * missed overall verdict feeds any rate; an unknown part of such a verdict
 * stays out of that part's rate.
 */
export function tallyTask(
  counts: OutcomeCounts,
  verdict: VerdictPrRecord | undefined,
): void {
  counts.tasks++;
  const outcome = verdict?.verdictOutcome;
  if (outcome !== "perfect" && outcome !== "missed") return;
  addPart(counts.commits, verdict?.verdictCommits);
  addPart(counts.ci, verdict?.verdictCi);
  addPart(counts.review, verdict?.verdictReview);
  counts.overall.known++;
  if (outcome === "perfect") counts.overall.pass++;
}

/** The verdict of the PR a task sits on, when the task has one. */
function verdictFor(
  t: PlanTaskRecord,
  index: ReadonlyMap<string, VerdictPrRecord>,
): VerdictPrRecord | undefined {
  return t.repo != null && t.pr != null
    ? index.get(prVerdictKey(t.repo, t.pr))
    : undefined;
}

/** Display order of the starting points in the by-starting-point group. */
const ENTRY_POINT_ORDER: readonly string[] = [
  "prd",
  "plan-session",
  "cron",
  "skill",
  "task",
  "unknown",
];

/**
 * Starting point of each task: that of the first task (read order) on its
 * pull request, or its own when it has no PR.
 */
export function taskEntryPoints(
  tasks: readonly PlanTaskRecord[],
): Map<PlanTaskRecord, EntryPoint> {
  const byPr = new Map<string, EntryPoint>();
  const out = new Map<PlanTaskRecord, EntryPoint>();
  for (const t of tasks) {
    const own = deriveEntryPoint(t);
    if (t.repo == null || t.pr == null) {
      out.set(t, own);
      continue;
    }
    const key = prVerdictKey(t.repo, t.pr);
    if (!byPr.has(key)) byPr.set(key, own);
    out.set(t, byPr.get(key) as EntryPoint);
  }
  return out;
}

/** Orders keys numerically when both are numbers, else as text; null last. */
function compareKeys(a: string | null, b: string | null): number {
  if (a === b) return 0;
  const ia = ENTRY_POINT_ORDER.indexOf(a ?? "");
  const ib = ENTRY_POINT_ORDER.indexOf(b ?? "");
  if (ia >= 0 && ib >= 0) return ia - ib;
  if (a === null) return 1;
  if (b === null) return -1;
  const na = Number(a);
  const nb = Number(b);
  return Number.isNaN(na) || Number.isNaN(nb) ? a.localeCompare(b) : na - nb;
}

/** Outcome counts per `keyOf` group, keys in ascending order, null last. */
export function groupOutcomes(
  tasks: readonly PlanTaskRecord[],
  index: ReadonlyMap<string, VerdictPrRecord>,
  keyOf: (t: PlanTaskRecord) => string | null,
): OutcomeGroup[] {
  const groups = new Map<string | null, OutcomeCounts>();
  for (const t of tasks) {
    const key = keyOf(t);
    let counts = groups.get(key);
    if (!counts) {
      counts = emptyCounts();
      groups.set(key, counts);
    }
    tallyTask(counts, verdictFor(t, index));
  }
  return [...groups.entries()]
    .map(([key, counts]) => ({ key, ...counts }))
    .sort((a, b) => compareKeys(a.key, b.key));
}

/** Orders by share perfect ascending; a plan with nothing known sorts last. */
function compareShare(a: Rate, b: Rate): number {
  if (a.known === 0 || b.known === 0) {
    return (a.known === 0 ? 1 : 0) - (b.known === 0 ? 1 : 0);
  }
  return a.pass / a.known - b.pass / b.known;
}

/**
 * Plans with at least `minTasks` tasks in range, worst share perfect first.
 * A plan whose document is missing or carries no stamp is listed unstamped.
 */
export function listPlans(
  tasks: readonly PlanTaskRecord[],
  documents: readonly PlanDocumentRecord[],
  index: ReadonlyMap<string, VerdictPrRecord>,
  minTasks: number = MIN_PLAN_TASKS,
): PlanRow[] {
  const docs = new Map(documents.map((d) => [d.id, d]));
  const byPlan = new Map<string, PlanTaskRecord[]>();
  for (const t of tasks) {
    if (!t.planDocumentId) continue;
    const list = byPlan.get(t.planDocumentId);
    if (list) list.push(t);
    else byPlan.set(t.planDocumentId, [t]);
  }
  const rows: PlanRow[] = [];
  for (const [planDocumentId, planTasks] of byPlan) {
    if (planTasks.length < minTasks) continue;
    const counts = emptyCounts();
    for (const t of planTasks) tallyTask(counts, verdictFor(t, index));
    const doc = docs.get(planDocumentId);
    const pluginVersion = doc?.pluginVersion ?? null;
    const model = doc?.model ?? null;
    const ranBy = doc?.ranBy ?? null;
    rows.push({
      planDocumentId,
      session: doc?.session ?? planTasks[0].session ?? null,
      pluginVersion,
      model,
      ranBy,
      stamped: pluginVersion !== null || model !== null || ranBy !== null,
      tasks: counts.tasks,
      perfect: counts.overall,
      // Filled in by the provider from the task store's per-plan summary.
      editedAfterPlanning: null,
    });
  }
  return rows.sort(
    (a, b) =>
      compareShare(a.perfect, b.perfect) ||
      b.tasks - a.tasks ||
      a.planDocumentId.localeCompare(b.planDocumentId),
  );
}
