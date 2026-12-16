/**
 * task-store/src/ready.ts
 *
 * Ported from plugins/shipwright/scripts/store.ts `resolveReadyTasks`.
 *
 * A task is "ready" to execute when:
 *   - task.status === "pending"
 *   - task.hitl !== true
 *   - task.kind is unset or "dev" (initiative, idea and prd are excluded)
 *   - it has no fresh same-branch in_progress sibling (exclusivity guard, see below)
 *   - every dependency ID resolves to a known task whose status satisfies the
 *     dependency-satisfied rules below
 *
 * Dependency entries are parsed with parseDependency() (dependency.ts): a
 * flagged entry `ID@released|deployed` is gated on the dep's releasedAt /
 * deployedAt (isFlaggedEdgeSatisfied) — rules 1-3 below do not apply to it.
 *
 * Dependency-satisfied rules (unflagged entries):
 *   1. dep.status ∈ CLOSED_STATUSES (statuses.ts: merged, done, deployed,
 *      released, cancelled) → satisfied
 *   2. same-branch dep with status ∈ { pr_open, approved } → satisfied (bundled),
 *      unless the branch is listed in the repo's .shipwright/branches.json
 *      `unbundled` (branches-config.ts) — then it falls through to rule 3/4
 *   3. cross-branch dep with status === pr_open AND dep.pr set AND isPrMerged(pr)
 *   4. anything else → not satisfied
 *
 * Same-branch exclusivity guard: a pending task is excluded from the ready set
 * if another task shares its non-null/non-empty `branch` and is `in_progress`
 * with a fresh claim — a real dev-task session is likely mid-flight on that
 * shared git branch. "Fresh" mirrors stale-claim-reaper.ts's exact two-case
 * freshness formula (heartbeatAt, falling back to claimedAt) against the
 * resolved claim TTL — `process.env.SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS ??
 * DEFAULT_CLAIM_TTL_MS`, the same operator-overridable formula used by
 * stale-claim-reaper.ts and pull-request-service.ts's claimNext — so a
 * genuinely crashed/stale sibling does not permanently starve the rest of
 * the bundle.
 *
 * Operates on the Prisma `Task` shape (nullable fields) rather than the store.ts
 * interface — the dependency semantics are identical.
 */

import { isUnbundledBranch, type UnbundledLookup } from "./branches-config.ts";
import { DEFAULT_CLAIM_TTL_MS } from "./claim-ttl.ts";
import { isFlaggedEdgeSatisfied, parseDependency } from "./dependency.ts";
import { CLOSED_STATUSES } from "./statuses.ts";

const TERMINAL_STATUSES = new Set<string>(CLOSED_STATUSES);

/** The minimal Task shape resolveReadyTasks needs. */
export interface ReadyTaskLike {
  id: string;
  status: string;
  branch?: string | null;
  repo?: string | null;
  dependencies?: string[];
  pr?: number | null;
  hitl?: boolean | null;
  /**
   * TaskKind ("dev" | "prd" | "initiative" | "idea" | "command"). Typed as a plain string so this stays a
   * structural shape the Prisma Task satisfies without importing its enum.
   * Absent/undefined means "dev" — the column's default, and what every row
   * predating TKD-1.1 was backfilled to.
   */
  kind?: string | null;
  /** Reason recorded when status is 'blocked'. */
  blockedReason?: string | null;
  /** Edge-gate timestamps (`@released` / `@deployed` dependencies). */
  releasedAt?: string | null;
  deployedAt?: string | null;
  /** ISO timestamp when claimed. */
  claimedAt?: string | null;
  /** ISO timestamp of last heartbeat (liveness check). */
  heartbeatAt?: string | null;
}

/**
 * Mirrors stale-claim-reaper.ts's exact freshness formula: prefer
 * heartbeatAt when present, else fall back to claimedAt; a claim with
 * neither set is never fresh. The TTL itself mirrors stale-claim-reaper.ts
 * and pull-request-service.ts's claimNext: the operator-overridable
 * SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS env var, falling back to
 * DEFAULT_CLAIM_TTL_MS.
 */
function hasFreshClaim(task: ReadyTaskLike, nowMs: number): boolean {
  const effectiveTimestamp = task.heartbeatAt ?? task.claimedAt;
  if (!effectiveTimestamp) return false;
  const ttlMs = Number(
    process.env.SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS ?? DEFAULT_CLAIM_TTL_MS,
  );
  return nowMs - new Date(effectiveTimestamp).getTime() < ttlMs;
}

export async function resolveReadyTasks<T extends ReadyTaskLike>(
  tasks: T[],
  isPrMerged: (prNumber: number) => Promise<boolean>,
  now: () => Date = () => new Date(),
  isUnbundled: UnbundledLookup = isUnbundledBranch,
): Promise<T[]> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const results: T[] = [];
  const nowMs = now().getTime();

  for (const task of tasks) {
    if (task.status !== "pending") continue;
    if (task.hitl === true) continue;
    // Only `dev` tasks are dev work. `prd` (TKD-1.1) is dispatched as
    // `/shipwright:plan-session --autonomous`; `initiative` and `idea`
    // (INI-1.1) are not yet planned work and are never dispatched.
    if (task.kind && task.kind !== "dev") continue;

    if (task.branch) {
      const hasFreshInProgressSibling = tasks.some(
        (other) =>
          other.id !== task.id &&
          other.branch === task.branch &&
          other.repo === task.repo &&
          other.status === "in_progress" &&
          hasFreshClaim(other, nowMs),
      );
      if (hasFreshInProgressSibling) continue;
    }

    let ready = true;
    for (const entry of task.dependencies ?? []) {
      const { id: depId, gate } = parseDependency(entry);
      const dep = byId.get(depId);
      if (!dep) {
        ready = false;
        break;
      }

      // Flagged edge (`ID@released|deployed`): timestamp-gated (see dependency.ts) — bypasses the rules below, including same-branch
      // bundling and the cross-branch pr_open merged check.
      if (gate) {
        if (isFlaggedEdgeSatisfied(gate, dep)) continue;
        ready = false;
        break;
      }

      // Terminal / fully-satisfied statuses (single source: statuses.ts).
      if (TERMINAL_STATUSES.has(dep.status)) {
        continue;
      }

      // Same-branch pr_open / approved → bundled, satisfies — except on an
      // unbundled branch, where the dependency must be merged.
      if (
        !isUnbundled(task.repo, task.branch) &&
        dep.branch &&
        dep.branch === task.branch &&
        dep.repo === task.repo &&
        (dep.status === "pr_open" || dep.status === "approved")
      ) {
        continue;
      }

      // Cross-branch pr_open → check whether the PR is actually merged.
      if (dep.status === "pr_open" && dep.pr != null) {
        const merged = await isPrMerged(dep.pr);
        if (merged) continue;
      }

      // All other states → not satisfied.
      ready = false;
      break;
    }

    if (ready) results.push(task);
  }

  return results;
}
