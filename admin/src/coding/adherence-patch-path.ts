/**
 * admin/src/coding/adherence-patch-path.ts
 * The path a patch run took (review, CI), derived from what it stated and the
 * PR events of its run window, and the status of the patch steps under it.
 * Events carry no run id, so they are matched to a run by time. The
 * merge-conflict path leaves no mark and cannot be identified. A rejected
 * finding is no evidence: classification writes them on CI-only runs too.
 * Absent data proves nothing, so it never makes a step read skipped.
 * Each run (a session: a stalled run and its resume) is scored on its own
 * evidence; an item's merged row combines the statuses, never the evidence.
 */

import { type StepRan, statedIdMatchesStep } from "./adherence-reasons.ts";
import type { AdherenceFactPrRunFacts } from "./task-store-fetchers.ts";

/** When one run row ran; null `endedAt` = no known end. */
interface PatchRunWindow {
  startedAt: Date | null;
  endedAt: Date | null;
}

export interface PatchEvidence {
  windows: PatchRunWindow[];
  /** The PR's run facts; absent when the task store returned none. */
  facts?: AdherenceFactPrRunFacts;
}

/** One patch run (one session's rows) and everything it is scored on. */
export interface PatchRun extends PatchEvidence {
  /** Cron-run ids of its rows. */
  ids: string[];
  /** Steps its own closing messages stated. */
  stepsRan: StepRan[];
  /** Agent dispatches its own rows recorded. */
  dispatches: number;
  /** Cut off: its latest recorded row never completed. */
  cutOff: boolean;
}

interface PatchPath {
  review: boolean;
  ci: boolean;
  /** A patch write falls in the run window. */
  patched: boolean;
  /** A patch write in the run window changed the commit. */
  pushed: boolean;
}

export type PatchStepStatus = "ran" | "skipped" | "unmeasured";

/**
 * Windows of `runs`. A run that never completed ends where the item's next run
 * (of `itemRuns`) starts, so a later run's events are not read as its own.
 */
export function patchRunWindows(
  runs: { startedAt?: Date | null; completedAt?: Date | null }[],
  itemRuns: { startedAt?: Date | null }[],
): PatchRunWindow[] {
  return runs.map((run) => {
    const startedAt = run.startedAt ?? null;
    const next = itemRuns
      .flatMap((r) =>
        startedAt && r.startedAt && r.startedAt > startedAt
          ? [r.startedAt.getTime()]
          : [],
      )
      .sort((a, b) => a - b)[0];
    return {
      startedAt,
      endedAt:
        run.completedAt ?? (next === undefined ? null : new Date(next - 1)),
    };
  });
}

export function derivePatchPath(
  run: Pick<PatchRun, "stepsRan" | "windows" | "facts">,
): PatchPath {
  const inWindow = (at: string) => {
    const t = Date.parse(at);
    return run.windows.some(
      (w) =>
        w.startedAt !== null &&
        t >= w.startedAt.getTime() &&
        (w.endedAt === null || t <= w.endedAt.getTime()),
    );
  };
  const stated = (id: string) =>
    run.stepsRan.some((r) => statedIdMatchesStep(r.step, id));
  const patches = (run.facts?.lifecycleEvents ?? []).filter(
    (e) => e.method === "patch" && inWindow(e.at),
  );
  return {
    review:
      stated("5a.6b") ||
      stated("5a.7") ||
      (run.facts?.resolvedFindings ?? []).some((f) => inWindow(f.at)),
    ci: stated("6b.6") || patches.some((e) => e.ciFailureChanged),
    patched: patches.length > 0,
    pushed: patches.some((e) => e.commitChanged),
  };
}

/**
 * An item's status for a step from its runs' statuses. A run that did the step
 * outweighs one that skipped it, as in the other commands' merged rows; skipped
 * therefore always names a run that skipped it.
 */
export function combinePatchStatuses(
  statuses: PatchStepStatus[],
): PatchStepStatus {
  if (statuses.includes("ran")) return "ran";
  return statuses.includes("skipped") ? "skipped" : "unmeasured";
}

/**
 * A path's fix-dispatch step. Ran: the run dispatched at least one agent per
 * path it took. Skipped: its only path is this one, it pushed a commit and it
 * dispatched none. Anything else is unmeasured: a run that pushed nothing may
 * have stopped at a guard or an escalation.
 */
export function patchDispatchStatus(
  path: PatchPath,
  lane: "review" | "ci",
  dispatches: number,
): PatchStepStatus {
  if (!path[lane]) return "unmeasured";
  const paths = Number(path.review) + Number(path.ci);
  if (dispatches >= paths) return "ran";
  return paths === 1 && path.pushed ? "skipped" : "unmeasured";
}

/**
 * The conflict path's PR upsert. Ran when the run patched the record and is
 * not known to be review-only or CI-only; never skipped.
 */
export function patchUpsertStatus(path: PatchPath): PatchStepStatus {
  return path.patched && path.review === path.ci ? "ran" : "unmeasured";
}
