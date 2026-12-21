/**
 * task-store/src/stale-claim-reaper.ts
 *
 * StaleClaimReaper — background job that reclaims stuck in_progress tasks
 * and stuck in_progress PullRequest review records.
 *
 * A record is considered stale when the agent holding it has stopped sending
 * heartbeats. Two cases are handled:
 *   1. heartbeatAt IS NOT NULL and heartbeatAt < cutoff (agent stopped beating)
 *   2. heartbeatAt IS NULL and claimedAt < cutoff (agent claimed but never beat)
 *
 * The cutoff is: clock.now() - ttlMs. Both Task and PullRequest claims use a
 * single unified TTL, derived from the shared DEFAULT_CLAIM_TTL_MS constant
 * in task-store/src/claim-ttl.ts (which combines the 1-hour `claude -p` hard
 * ceiling timeout plus a 5-minute buffer) — overridable via
 * SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS.
 *
 * Lifecycle writes go through the service layer under SYSTEM_PRINCIPAL:
 * TaskService.reapStale() and PullRequestService.reapStaleClaims() own the
 * SQL, the audit rows and the after-commit transitions; this class only
 * computes the cutoff and orchestrates.
 *
 * Usage: register via setInterval(() => reaper.reap(), 60_000) in main.ts.
 */

import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { DEFAULT_CLAIM_TTL_MS } from "./claim-ttl.ts";
import { type Clock, SystemClock } from "./clock.ts";
import type { PullRequestService } from "./pull-request-service.ts";
import type { TaskService } from "./task-service.ts";

export class StaleClaimReaper {
  /** The resolved claim TTL (ms), read once at construction. Exposed so
   * startup code (main.ts) can validate it against other configured
   * timeouts — see `checkClaimTtlBuffer` in ./claim-ttl-buffer-check.ts. */
  readonly ttlMs: number;

  /**
   * The after-commit transition hook (pipeline-friction 1.3) is configured on
   * the injected TaskService (its `onTransition`), which fires it once per
   * reaped task after the reap transaction commits.
   */
  constructor(
    private readonly taskService: TaskService,
    private readonly pullRequestService: PullRequestService,
    private readonly clock: Clock = SystemClock(),
    ttlMs?: number,
  ) {
    this.ttlMs =
      ttlMs ??
      Number(
        process.env.SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS ?? DEFAULT_CLAIM_TTL_MS,
      );
  }

  /**
   * Reset stale in_progress Task and PullRequest claims back to pending.
   * Returns the total number of records reaped (tasks + PRs).
   *
   * The reap rules (single-transaction task reap with TaskEvent audit rows and
   * the no-progress skip streak; the PR reviewState CASE from
   * app-vitals/shipwright#1016) live in TaskService.reapStale() and
   * PullRequestService.reapStaleClaims().
   */
  async reap(): Promise<number> {
    const now = this.clock.now().getTime();
    const cutoff = new Date(now - this.ttlMs).toISOString();
    const at = this.clock.now().toISOString();

    const tasksAffected = await this.taskService.reapStale(
      SYSTEM_PRINCIPAL,
      cutoff,
      at,
    );
    const prsAffected = await this.pullRequestService.reapStaleClaims(
      SYSTEM_PRINCIPAL,
      cutoff,
    );

    if (tasksAffected > 0) {
      console.log(`[stale-claim-reaper] reaped ${tasksAffected} stale task(s)`);
    }
    if (prsAffected > 0) {
      console.log(
        `[stale-claim-reaper] reaped ${prsAffected} stale PR review(s)`,
      );
    }

    return tasksAffected + prsAffected;
  }
}
