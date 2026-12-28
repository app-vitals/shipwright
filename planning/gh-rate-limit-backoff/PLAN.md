# Plan: gh-rate-limit-backoff

Error-patrol theme 3: `ghGraphql` failures. Several agents share one GitHub user and the loop retries every minute after a rate-limit error, so the shared 5,000-point GraphQL budget stays drained and every agent hits GitHub at the same moment when it resets.

## Pass 1

### Findings

- Transient failures are already handled: `ghGraphql` retries 502/503/504 and timeouts 3x with backoff (`agent/runtime/gh-helpers.ts`). TLS-handshake-timeout issues (VITALS-OS-71/72/74/75) were last seen 2026-11-25/26; `Something went wrong` issues (4A, 4G) 2026-10-26. These resolve as done.
- Rate limits are live: VITALS-OS-4N (1,188 events), 6Q (134), 4M (53), last seen 2026-12-17, in bursts (46 events on 12-15, 54 on 12-17). Message: `API rate limit already exceeded for user ID ...`. It is GitHub's hourly budget for the shared user; retrying cannot help until reset.
- The loop cron runs every minute. The only backoff is the empty-queue backoff (3 empty ticks, then 5 min skip). An error has no backoff, and `withGhAuthGuard` (`agent/src/coding/gh-auth-guard.ts`) only covers 401s, so a rate-limit error reaches Sentry via the cron failure path.
- Candidate collection runs at the top of each drain iteration, after the previous dispatch finished and before any claim, so a rate-limit throw there holds no claim.
- Run records are created per dispatch (`cronRunReporter.createRun` at dispatch start). A collection-phase throw leaves no run row, so a guarded skip would be log-only unless the guard records one.

### Design

One task, one repo, no agent-lib release:

- Extend the loop guard (new rate-limit branch beside the auth branch, same file/wiring in `extension.ts`): on an error whose message matches `/API rate limit (already )?exceeded/i`, compute a resume time from GitHub's GraphQL reset (`gh api rate_limit` does not consume the budget; owner from the first scoped repo), falling back to 10 minutes, capped at 60 minutes, plus 0-60s random jitter per process. While `now < skipUntil` the tick returns immediately with no GitHub or task-store calls.
- Visibility: one warning per backoff episode (not per skipped minute); `Sentry.metrics.count("gh_rate_limited", 1, {attributes:{agent_id, owner}})` via the existing sentryClient; and one skipped cron run per episode through `cronRunReporter.createRun`/`skipRun` with reason `gh:rate-limited until {ISO}` so the admin runs list shows it. The rate-limit error no longer reaches Sentry as an error. Implementation must first confirm `createRun`/`skipRun` work with no item (the item args are optional in the signature but unverified for the loop cron).
- Typed `GhRateLimitError` in agent-runtime is a possible later change; message matching is used now to avoid an `app-vitals/agent` release.

### Not planned (decided with Dan)

- Exempting dispatch failures during a backoff from the skip streak: risks hiding real failures that should block. Revisit only if a rate-limit-caused auto-block is actually observed (the counter and skipped runs will show it). No blocked tasks were found from the 12-15 and 12-17 bursts.
- Caching `getCurrentUser`: saves a few percent of the budget at most, and the login can change if an agent is reconfigured (would need a ~15 min TTL). Revisit when `gh_rate_limited` shows call-site data.
- A runtime-wide gate in agent-runtime covering `ghJson`/`ghRun`: more than needed; the reconciler and periodic passes stay unguarded until the metric shows they matter.

### Tasks

| Task | Depends on | HITL |
|---|---|---|
| gh-rate-limit-backoff-1.1 | — | |

Safe to deploy standalone: yes (additive branch in the existing guard).

After deploy: resolve the quiet transient-error Sentry issues (71, 72, 74, 75, 4A, 4G) and close their blocked error-* tasks; keep the rate-limit ones (4N, 6Q, 4M) open until the guard ships. Bookkeeping, not a task.

### Decision Log

- Backoff in the loop guard rather than a runtime-wide gate (Dan: check for over-complication).
- No skip-streak exemption and no getCurrentUser cache for now (Dan).
