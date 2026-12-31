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
 * A claim is often taken before its run starts (the loop claims the PR, then
 * records the run), so a claim also covers a run it was still held for at the
 * start; see claimCovers().
 */

import { DEFAULT_CLAUDE_TIMEOUT_MS } from "@app-vitals/agent-lib/claude-timeout";
import { type StepRan, statedIdMatchesStep } from "./adherence-reasons.ts";
import type { AdherenceFactPrRunFacts } from "./task-store-fetchers.ts";

/**
 * How long a claim lasts without a heartbeat. Mirrors the task store's default
 * (task-store/src/claim-ttl.ts: session timeout + 5min); an expired claim is
 * reaped without an event, so an older one cannot be read as still held.
 */
const PATCH_CLAIM_TTL_MS = DEFAULT_CLAUDE_TIMEOUT_MS + 300_000;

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
  /** A patch write in the run window changed the CI failure fields. */
  ciPatched: boolean;
  /** A patch write in the run window left the CI failure fields alone. */
  otherPatched: boolean;
  /** A patch write in the run window changed the commit. */
  pushed: boolean;
  /** A patch-source resolved finding falls in the run window. */
  resolved: boolean;
  /** A patch-phase claim covers the run. */
  claimed: boolean;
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

type PrWrite = NonNullable<AdherenceFactPrRunFacts["lifecycleEvents"]>[number];

const isPatchClaim = (e: PrWrite) =>
  (e.method === "claim" || e.method === "claimNext") &&
  e.claimPhase === "patch";

/**
 * Whether a patch-phase claim covers a run: one taken inside a run window, or
 * one still held when a window opened (the last claim-state write at or before
 * the start, no older than the claim TTL).
 */
function claimCovers(
  writes: PrWrite[],
  windows: PatchRunWindow[],
  inWindow: (at: string) => boolean,
): boolean {
  if (writes.some((e) => isPatchClaim(e) && inWindow(e.at))) return true;
  return windows.some(({ startedAt }) => {
    if (!startedAt) return false;
    const start = startedAt.getTime();
    // Every recorded write (claim, release, patch, complete) takes or ends it.
    const held = writes
      .filter((e) => Date.parse(e.at) <= start)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      .at(-1);
    return (
      held !== undefined &&
      isPatchClaim(held) &&
      start - Date.parse(held.at) <= PATCH_CLAIM_TTL_MS
    );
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
  const writes = run.facts?.lifecycleEvents ?? [];
  const patches = writes.filter((e) => e.method === "patch" && inWindow(e.at));
  const resolved = (run.facts?.resolvedFindings ?? []).some((f) =>
    inWindow(f.at),
  );
  const ciPatched = patches.some((e) => e.ciFailureChanged);
  return {
    review: stated("5a.6b") || stated("5a.7") || resolved,
    ci: stated("6b.6") || ciPatched,
    patched: patches.length > 0,
    ciPatched,
    otherPatched: patches.some((e) => !e.ciFailureChanged),
    pushed: patches.some((e) => e.commitChanged),
    resolved,
    claimed: claimCovers(writes, run.windows, inWindow),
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

/** A path's claim step: ran when a patch claim covers the run; never skipped. */
export function patchClaimStatus(
  path: PatchPath,
  lane: "review" | "ci",
): PatchStepStatus {
  return path[lane] && path.claimed ? "ran" : "unmeasured";
}

/**
 * A path's PR upsert: ran on a patch write in the run window (review path:
 * or a patch-source resolved finding, written by the same step); never skipped.
 * When the run took both paths, one path's write must not prove the other's:
 * CI needs a write that changed the CI failure fields (every upsert that sends
 * a signature does, a repeated one too), review one that did not. A CI upsert
 * with no signature is then indistinguishable from a review one.
 */
export function patchPathUpsertStatus(
  path: PatchPath,
  lane: "review" | "ci",
): PatchStepStatus {
  if (!path[lane]) return "unmeasured";
  if (lane === "review" && path.resolved) return "ran";
  const own = lane === "ci" ? path.ciPatched : path.otherPatched;
  const written = path.review && path.ci ? own : path.patched;
  return written ? "ran" : "unmeasured";
}

/**
 * The conflict path's PR upsert. Ran when the run patched the record and is
 * not known to be review-only or CI-only; never skipped.
 */
export function patchUpsertStatus(path: PatchPath): PatchStepStatus {
  return path.patched && path.review === path.ci ? "ran" : "unmeasured";
}
