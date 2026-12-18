/**
 * agent/src/coding/pr-state-reconciler.ts
 *
 * PR state reconciler — self-heals task-store PullRequest records left
 * state:"open" after an untracked merge/close (a session crashed or hung
 * AFTER the real work happened on GitHub but BEFORE the completion PATCH
 * ran). Mirrors task-store's own StaleClaimReaper pattern (batch-scan +
 * per-item resolve + defensive continue-on-error) — see
 * task-store/src/stale-claim-reaper.ts — but lives in agent/src since it
 * needs GitHub read access, which agent/src/coding/check-helpers.ts already
 * provides (ghJson, resolveAllRepos, splitOrgRepo, createTaskStoreClient).
 *
 * Unlike the claim reaper (crash backstop for the *claim* fields only), this
 * reconciles the *business state* (state/mergedAt) against GitHub reality,
 * closing the gap CHU-1.x left: check-merge.ts/check-review.ts/check-patch.ts
 * only ever scan GitHub's *open* PR list, so a merged/closed PR silently
 * drops out of view before its task-store record gets corrected.
 *
 * This is a pure background interval (agent/src/index.ts), not a Claude
 * session and not folded into the loop-orchestrator's per-tick candidate
 * collection — purely mechanical field sync, no judgment required, and
 * running it every tick would multiply gh API calls unnecessarily.
 *
 * Usage: register via setInterval(() => void reconciler.reconcile(), <ms>)
 * with a 30-60 minute interval — see agent/src/index.ts.
 *
 * CHU-2.2 extends this module with a second, causally distinct step:
 * `reconcileReviewState()` self-heals task-store reviewState:"pending"
 * records that are actually terminal on GitHub. Unlike the state/mergedAt
 * drift above (a crash/hang case), this drift comes from an out-of-band
 * reviewer — a review posted directly to GitHub by an identity not wired
 * into any code path that writes to the task-store — so a stuck-pending
 * record would otherwise re-trigger check-review.ts's eligibility gate
 * (agent/src/coding/check-review.ts) forever, spawning a full review sub-agent
 * every time even though nothing is left to review. It shares this file's
 * repo-iteration/page-until-partial/continue-on-error scaffolding and reuses
 * the SAME setInterval tick in agent/src/index.ts — not a second timer.
 *
 * CHU-2.4 extends `reconcileReviewState()` with the mirror-image healing
 * direction of CHU-2.2's pending→terminal pass above: a record stuck at
 * reviewState:"posted" whose review(s) are no longer at the current head
 * commit at all (a new commit landed since the posted verdict, but nothing
 * reset reviewState back to pending — confirmed live on
 * app-vitals/shipwright#1814) gets PATCHed back to "pending" so
 * check-review.ts's dedup guard (`commitSha === headRefOid && reviewState
 * !== "pending" -> skip`) stops trapping the PR out of every phase's
 * candidate set. Runs as a second per-repo pass inside the same
 * `reconcileReviewState()` function — no new setInterval tick.
 *
 * PSR-1.1 introduced an `updatedSince` recency window on
 * `reconcilePrOpenTasks`, `reconcilePrState`'s own open-record scan, and
 * `reconcileReviewState`'s pending-record scan, to stop a full-table
 * gh-backed scan every tick from exhausting the shared GitHub GraphQL rate
 * limit on a long tail of untouched fixture/smoke-test records. An initial
 * 1-hour window was too tight (see this PR's own review history): every one
 * of those passes exists specifically to heal a record that is stuck
 * precisely BECAUSE nothing will ever touch its `updatedAt` again after the
 * crash/hang that stranded it — the exact reasoning `listPostedReviewRecords`
 * (CHU-2.4) is permanently exempted for below — so a record that aged out of
 * a too-tight window before the next tick caught it would never be healed
 * again. Rather than dropping the filter entirely (which fully reverts the
 * rate-limit mitigation), the window was widened to
 * `RECONCILER_UPDATED_SINCE_WINDOW_MS` (default 6h — several multiples of
 * the reconciler's own 30-60 minute tick interval), so a single missed or
 * delayed tick (restart, deploy) still self-corrects on the next tick or two
 * without ever fully losing the ability to heal a stuck record. `computeUpdatedSinceCutoff`
 * centralizes the cutoff computation used by these passes.
 *
 * RDG-1.1 extends `reconcilePrOpenTask()`'s DIRECT path (`task.pr` set) with
 * the same bundle-mate headcount (BBR-1.1) + startedAt (RCP-1.1) precondition
 * the branch-fallback path already enforced — a trailing sibling task on a
 * multi-task branch could otherwise ride a bundle-mate's real merge to
 * "merged" status via its own `task.pr` field alone, without its own
 * startedAt ever having been set. Confirmed live: IC-1.2/1.3/1.4, DPF-2.2,
 * PW-1.2, SBA-1.2 all false-completed this way (reset to pending as a
 * separate data fix). The guard only applies when the task also has a
 * `branch` set (the two fields can coexist); a `task.pr`-set task with no
 * branch, or on a solo-task branch, is unaffected and still advances purely
 * on GitHub's MERGED confirmation, as before.
 *
 * RCB-1.1 replaces `reconcilePrOpenTasks`'s own `updatedSince` recency filter
 * (PSR-1.1 above) with a batch + rotating keyset cursor, because that filter
 * has a permanent-exclusion failure mode this pass in particular is exposed
 * to: nothing ever bumps a pr_open task's `updatedAt` while it just sits
 * waiting on human review, so a PR that takes longer than the recency window
 * to merge falls out of the window on every subsequent tick and is never
 * reconciled again — even after it merges on GitHub. Confirmed live: over a
 * dozen tasks stuck at pr_open after review turnaround exceeded the window.
 * Unlike a crash/hang (the case the window was widened for), an
 * ordinary-but-slow human review is not rare enough to treat as an edge case.
 * `reconcileReviewState`'s pending/posted-record scans keep their existing
 * `updatedSince` window unchanged — those scans exist specifically to heal a
 * record stuck because of a crash/hang/out-of-band write, where "the record
 * won't be touched again on its own" is the correct staleness signal; the
 * pr_open task list has no such distinction; every record in it is, by
 * definition, "waiting", so filtering by recency just means dropping tasks
 * the pass exists to serve. Each call to `reconcilePrOpenTasks()` now fetches
 * up to `RECONCILER_PR_OPEN_TASK_BATCH_SIZE` tasks (default 200, paginated in
 * the usual `DEFAULT_PAGE_LIMIT` chunks) starting at a module-level rotating
 * keyset cursor (the opaque `nextCursor` string the task-store returned at
 * the point the previous batch stopped); when the list's `nextCursor` comes
 * back null (the end of the list was reached before the batch filled), the
 * cursor resets to the start for the next call, so a round-robin sweep across ticks still eventually
 * covers the entire list — including a task the very next tick after it was
 * last visited, once the round-robin comes back around — rather than
 * permanently dropping anything. The cursor lives as in-process module state
 * (not part of `PrStateReconcilerDeps`) since `buildProductionDeps()` is
 * constructed once and reused for the process lifetime (see
 * `reconcilerDeps ??= ...` in agent/src/index.ts); a process restart simply
 * resets the cursor to the start and the round-robin starts over, which is
 * acceptable since nothing here depends on cursor continuity for
 * correctness, only for eventually covering the full list.
 *
 * RPS-1.1 drops `reconcilePrState`'s own open-PR-record scan's `updatedSince`
 * window entirely (rather than porting RCB-1.1's batch/cursor machinery over)
 * — that window turned out to have the exact same permanent-exclusion failure
 * mode RCB-1.1 fixed for `reconcilePrOpenTasks`: nothing ever bumps a
 * task-store PullRequest record's `updatedAt` once it's abandoned
 * state:"open" by a crash, so a record that outlives the window is never
 * healed again, even after it merges/closes on GitHub. Confirmed live on
 * app-vitals/shipwright#2542 and #2570, which were genuinely MERGED on GitHub
 * since 2026-08-11 but sat at state:"open"/phase:"patch" for three-plus
 * weeks before being manually corrected — well past the 6h
 * `RECONCILER_UPDATED_SINCE_WINDOW_MS` this scan used to apply. A cursor
 * wasn't needed to fix it: unlike the pr_open task list (unbounded until a
 * human reviews it), this scan is already bounded per-repo by the agent's own
 * scope (WL-4.4's `getScopedRepos` intersection above) and is self-limiting —
 * a healed record leaves state:"open" immediately on its next PATCH, so
 * nothing here grows into an ever-larger full-table scan the way an
 * un-cursored pr_open sweep could. The original rate-limit concern PSR-1.1
 * introduced this window to guard against predates WL-4.4's per-repo scoping
 * fix, which already bounds this scan's gh-call volume independently.
 * `listOpenPrRecords`'s `updatedSince` parameter stays optional (mirroring
 * `makeListTasksByStatus`'s own already-optional param below) rather than
 * being removed outright, in case a future caller still wants recency
 * filtering; `reconcilePrState`/`listAllOpenRecords` simply never pass it as
 * of this change. `reconcileReviewState`'s separate pending-scan
 * `updatedSince` window (directly above) is untouched — it exists for the
 * same crash/hang reasoning PSR-1.1 originally established, and is out of
 * scope for this change.
 */

import type { Clock } from "@app-vitals/agent-runtime/clock";
import { SystemClock } from "@app-vitals/agent-runtime/clock";
import { canonicalLogin } from "../../../plugins/shipwright/scripts/login-identity.ts";
import {
  classifyReviewState,
  getCurrentUser,
  hasAnyReviewAtHead,
  ownerOfRepo,
  resolveAllRepos,
  resolveWorkspacePath,
  splitOrgRepo,
} from "./check-helpers.ts";
import type { PrReviewData } from "./check-patch.ts";
import { DEFAULT_CLAIM_TTL_MS } from "./claim-ttl.ts";
import {
  buildCiResult,
  CI_MAX_PAGES,
  CI_RECENCY_WINDOW_MS,
  CI_SETTLE_WINDOW_MS,
  CI_TIME_CAP_MS,
  type CiPhase,
  type CiResultPayload,
  type GhWorkflowRun,
  latestRunPerWorkflow,
  needsAttemptRead,
} from "./pr-ci-results.ts";
import {
  countHumanFriction,
  type FrictionComment,
  type FrictionReview,
  type RecordedIds,
} from "./pr-human-friction.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

/** Minimal shape of a task-store PullRequest record this reconciler needs. */
export interface PrStateRecord {
  id: string;
  repo: string;
  prNumber: number;
  state: string;
  /** Merge commit SHA. */
  commitSha?: string | null;
  /** Commit total recorded when the PR was observed merged/closed; null until fetched. */
  commitsAtMerge?: number | null;
  /** Commit total at PR creation; null until recorded (first write wins). */
  commitsAtOpen?: number | null;
  /** PR origin (task-store PrOrigin); only `shipwright` records get a count at open. */
  origin?: string | null;
}

/** Result of `gh pr view <n> --json state,mergedAt`. */
export interface GhPrView {
  state: "OPEN" | "MERGED" | "CLOSED";
  mergedAt: string | null;
  /** GitHub's PR creation time; used to backfill a task's null `prCreatedAt`. */
  createdAt?: string | null;
}

/** Minimal shape of a task-store Task this reconciler needs for the pr_open pass (DSR-1.1). */
export interface PrOpenTaskRecord {
  id: string;
  repo?: string;
  pr?: number;
  branch?: string;
  /** GitHub PR creation time already linked on the task, if any. */
  prCreatedAt?: string | null;
  /** Merge timestamp; read by the merged→deployed pass (DSR-2.1) to gate against a stale promote run. */
  mergedAt?: string | null;
  /**
   * Task-store's write-once "first claimed at" timestamp (RCP-1.1) —
   * task-service.ts's claim() sets this via COALESCE (never overwritten on a
   * re-claim) and release() (task-store/src/task-service.ts:450-464) leaves
   * it untouched even though it nulls `claimedAt` back out. This is the
   * durable signal `reconcilePrOpenTask`'s two branch-based heal paths
   * (the direct path with a `branch` set, and the branch-fallback path) gate
   * on: `null`/`undefined` (never claimed, pre-dating this field, or a
   * genuinely-never-worked task) means a branch-only PR match can't be
   * trusted to be THIS task's own work, even when the BBR-1.1 headcount
   * guard alone would pass (exactly one task shares the branch) — confirmed
   * failing live on TRD-1.2 (PR 2270) and RSG-1.2 (PR 2287), both healed to
   * a merged-looking state despite claimedBy/claimedAt/startedAt
   * all being null, because each shared a branch with a legitimately-worked
   * bundle-mate. `claimedAt` is deliberately NOT used for this gate — a
   * stale-claim reaper releasing a crashed session's claim nulls `claimedAt`
   * even though the session pushed a real commit and opened a real PR before
   * crashing.
   */
  startedAt?: string | null;
}

/**
 * One keyset page from a task-store list route: the page's items plus the
 * opaque `nextCursor` to pass back as `?cursor=` (null on the last page —
 * the only completeness signal).
 */
export interface CursorPage<T> {
  items: T[];
  nextCursor: string | null;
}

/** Minimal shape of a merged task-store PR record the CI-results pass needs. */
export interface CiPrRecord {
  id: string;
  repo: string;
  prNumber: number;
  mergedAt?: string | null;
}

/** Deps for the CI-results pass. Absent on `PrStateReconcilerDeps` means the pass is off. */
export interface CiResultsDeps {
  /** SHIPWRIGHT_AGENT_PR_CI_RESULTS_ENABLED, read once at construction; false = zero calls. */
  enabled: boolean;
  /** SHIPWRIGHT_AGENT_PR_CI_RESULTS_INTERVAL_MS; undefined = no throttle beyond the tick. */
  intervalMs?: number;
  /** One page of merged PR records with no checked-at time, updated since `updatedSince`. */
  listUncheckedMergedPrs: (
    repo: string,
    limit: number,
    cursor: string | null,
    updatedSince: string,
  ) => Promise<CursorPage<CiPrRecord>>;
  /** The PR's final head commit and its merge commit. Throws on lookup failure. */
  ghPrShas: (
    repo: string,
    prNumber: number,
  ) => Promise<{ headSha: string; mergeSha: string | null }>;
  /** Workflow runs on a commit (latest attempt of each run). Throws on failure. */
  ghListRuns: (repo: string, sha: string) => Promise<GhWorkflowRun[]>;
  /** One attempt's conclusion (null while it has not completed). Throws on failure. */
  ghRunAttemptConclusion: (
    repo: string,
    runId: number,
    attempt: number,
  ) => Promise<string | null>;
}

/** Minimal shape of a merged task-store PR record the human-friction pass needs. */
export interface HumanFrictionPrRecord {
  id: string;
  repo: string;
  prNumber: number;
  mergedAt?: string | null;
  /** Set once the three counts are stored; the pass skips a PR that has it. */
  humanFrictionRecordedAt?: string | null;
}

/** Deps for the human-friction pass. Absent on `PrStateReconcilerDeps` means the pass is off. */
export interface HumanFrictionDeps {
  /** SHIPWRIGHT_AGENT_PR_HUMAN_FRICTION_ENABLED, read once at construction; false = zero calls. */
  enabled: boolean;
  /** The agent's GitHub login for an owner (the cached lookup the review-id derivation uses). Throws on failure; the PR is skipped that tick. */
  getCurrentUser: (owner: string) => Promise<string>;
  /** One page of merged PR records updated since `updatedSince`. */
  listMergedPrs: (
    repo: string,
    limit: number,
    cursor: string | null,
    updatedSince: string,
  ) => Promise<CursorPage<HumanFrictionPrRecord>>;
  /** Every review on the PR (all pages). Throws on failure. */
  ghListReviews: (repo: string, prNumber: number) => Promise<FrictionReview[]>;
  /** Every inline review comment on the PR (all pages). Throws on failure. */
  ghListReviewComments: (
    repo: string,
    prNumber: number,
  ) => Promise<FrictionComment[]>;
  /** Review and comment ids Shipwright recorded when posting on the PR. Throws on failure. */
  getRecordedIds: (prId: string) => Promise<RecordedIds>;
}

/** Deps for the review-pass id derivation hook. Absent means the hook is a no-op. */
export interface ReviewPassIdDeps {
  /**
   * The login the agent posts reviews as (App or token), resolved at runtime
   * for the repo's owner. Called only when a pass needs an id. Throws on failure.
   */
  getCurrentUser: (owner: string) => Promise<string>;
  /** The record's review passes. Throws on failure. */
  listPasses: (
    prId: string,
  ) => Promise<Array<{ passKey: string; githubReviewId?: string | null }>>;
  /** Every review on the PR (all pages). Throws on failure. */
  ghListReviews: (repo: string, prNumber: number) => Promise<FrictionReview[]>;
  /** Idempotent, first-write-wins server-side. Throws on failure. */
  putGithubReviewId: (
    prId: string,
    passKey: string,
    reviewId: string,
  ) => Promise<void>;
}

export interface PrStateReconcilerDeps {
  /** Review-pass id derivation deps; the hook is a no-op when omitted. */
  reviewPassIds?: ReviewPassIdDeps;
  /** CI-results pass deps; the pass is skipped when omitted. */
  ci?: CiResultsDeps;
  /** Human-friction pass deps; the pass is skipped when omitted. */
  humanFriction?: HumanFrictionDeps;
  /**
   * Returns the local-clone repo list, read fresh on every call so repos
   * cloned after startup are visible to the long-lived reconciler passes
   * (the built deps are memoized in index.ts).
   */
  getRepos: () => string[];
  /** Page size for listing state:"open" records; defaults to the task-store's own default (50). */
  pageLimit?: number;
  /**
   * List one page of state:"open" PR records for a repo. Deliberately NOT
   * recency-filtered (RPS-1.1) — this scan used to require an `updatedSince`
   * (an ISO timestamp; PSR-1.1) cutoff, but that filter had a
   * permanent-exclusion failure mode: nothing ever bumps a record's
   * `updatedAt` once it's abandoned state:"open" by a crash, so a record that
   * outlived the window was never healed again even after merging/closing on
   * GitHub (confirmed live on app-vitals/shipwright#2542 and #2570 — see the
   * module doc comment's RPS-1.1 paragraph for the full rationale). The
   * `updatedSince` param stays optional (mirroring `makeListTasksByStatus`'s
   * own already-optional param) rather than being removed outright, in case a
   * future caller still wants recency filtering; `listAllOpenRecords`/
   * `reconcilePrState` never pass it as of RPS-1.1.
   */
  listOpenPrRecords: (
    repo: string,
    limit: number,
    cursor: string | null,
    updatedSince?: string,
  ) => Promise<CursorPage<PrStateRecord>>;
  /** PATCH a task-store PR record's fields. */
  patchPrRecord: (id: string, fields: Record<string, unknown>) => Promise<void>;
  /**
   * GitHub's reported commit total for a PR (the PR's own `commits` count —
   * NOT the length of a capped `commits` array). Throws on lookup failure.
   */
  ghPrCommitCount: (repo: string, prNumber: number) => Promise<number>;
  /**
   * Number of the PR's commits whose committer date is at or before the PR's
   * GitHub creation time (the count at open). Commits pushed later (CI fix
   * loop) are excluded. Throws on lookup failure.
   */
  ghPrOpenCommitCount: (
    repo: string,
    prNumber: number,
  ) => Promise<{ count: number }>;
  /**
   * List one page of state:"merged" PR records for a repo updated since
   * `updatedSince` (ISO), projected to include `commitsAtMerge`. Used by the
   * bounded count-backfill pass.
   */
  listMergedPrRecords: (
    repo: string,
    limit: number,
    cursor: string | null,
    updatedSince: string,
  ) => Promise<CursorPage<PrStateRecord>>;
  /** Fetch live GitHub state for a single PR. Throws on lookup failure. */
  ghViewPr: (repo: string, prNumber: number) => Promise<GhPrView>;
  /**
   * List one page of task-store Tasks with status "pr_open" (DSR-1.1).
   * Deliberately NOT recency-filtered (RCB-1.1) — unlike `listOpenPrRecords`
   * above, this list is scanned via a batch + rotating keyset cursor instead
   * of an `updatedSince` window; see the module doc comment's RCB-1.1
   * paragraph for the full rationale.
   */
  listPrOpenTasks: (
    limit: number,
    cursor: string | null,
  ) => Promise<CursorPage<PrOpenTaskRecord>>;
  /** PATCH a task-store Task's fields (DSR-1.1). */
  updateTaskStatus: (
    id: string,
    fields: Record<string, unknown>,
  ) => Promise<void>;
  /** Branch-fallback PR lookup (`gh pr list --head <branch> --state merged`) for tasks with no `pr` number set (DSR-1.1). */
  ghListMergedPrsForBranch: (
    repo: string,
    branch: string,
  ) => Promise<Array<{ number: number }>>;
  /**
   * List every task-store Task sharing a given repo+branch (BBR-1.1's
   * bundle-mate guard) — `GET /tasks?repo=<repo>&branch=<branch>`, paged the
   * same way this file's other list* deps page (see `listAllOpenRecords`).
   * Multiple tasks can share one branch when a
   * bundle of tasks was dispatched together onto the same branch;
   * `reconcilePrOpenTask`'s branch-fallback path calls this BEFORE
   * auto-healing a task via a branch-only PR match, and skips the auto-heal
   * entirely when it returns more than one task — a branch-only PR lookup
   * can't tell which sibling's work the PR actually contains, so guessing is
   * worse than leaving the task untouched (a real bundle only advances a
   * sibling when something explicit says so, e.g. dev-task's own status
   * PATCH — never by branch-level inference alone).
   *
   * RSG-1.2: may resolve to the `SCOPE_DEGRADED` sentinel instead of an
   * array. The task-store's GET /tasks response carries a `scopeDegraded`
   * flag (RSG-1.1) that is true only when the calling agent token's
   * repo-scope resolver call itself failed, forcing `repos` to `[]`
   * server-side — which silently starves the agent-scope OR-union this
   * query relies on and under-counts (or zeroes out) real bundle-mates. A
   * production implementation retries once (bounded delay) on a degraded
   * response; if still degraded after the retry, the true sibling count is
   * unknowable, so it resolves to `SCOPE_DEGRADED` rather than the
   * (possibly under-counted) task list — callers must treat this exactly
   * like the already-handled ">1 sibling" case (skip the heal), but log a
   * distinct message so the two causes stay distinguishable in practice. A
   * non-degraded response (including a legitimate 0- or 1-task result)
   * still resolves to a plain array, identical to pre-RSG-1.2 behavior.
   */
  listAllTasksForBranch: (
    repo: string,
    branch: string,
  ) => Promise<PrOpenTaskRecord[] | typeof SCOPE_DEGRADED>;
  /** List one page of task-store Tasks with status "in_progress" (server-derived PR link pass). */
  listInProgressTasks: (
    limit: number,
    cursor: string | null,
  ) => Promise<CursorPage<PrOpenTaskRecord>>;
  /** Open PRs whose head ref equals `branch` (`gh pr list --head <branch> --state open`). */
  ghListOpenPrsForBranch: (
    repo: string,
    branch: string,
  ) => Promise<Array<{ number: number; createdAt: string }>>;
  /** Injected clock — mergedAt fallback when GitHub doesn't report one (DSR-1.1). */
  now: () => string;
  /**
   * Returns the agent's currently-configured repo scope (WL-4.2's live
   * agent-repos-ref.ts), read fresh on every reconcilePrState() call — not
   * closed over at buildProductionDeps time — so a scope change takes effect
   * on the very next tick. `getRepos` above is the local-clone filesystem scan
   * (built once); this filter is intersected with it at call time so a repo
   * cloned locally for reference but absent from this list never gets
   * reconciled (see WL-4.4). This scope-filtering is new as of WL-4.4 —
   * check-merge.ts/check-review.ts/check-patch.ts do not yet apply
   * equivalent filtering and still call resolveAllRepos() unscoped.
   */
  getScopedRepos: () => string[];
  /**
   * Pause for `ms` milliseconds (PSR-1.2) — called once per record/task
   * iteration across every gh-call-issuing loop in this file, so a large
   * batch spreads its calls out over time instead of firing them all in a
   * tight sequential burst (confirmed live: 70+ calls in 21s exhausted the
   * shared GH_TOKEN's GraphQL rate limit for ~9 minutes, blocking sibling
   * agents' dispatch work). Production implementations use a real
   * `setTimeout`; tests inject a no-op so existing correctness-focused tests
   * stay fast and unaffected.
   */
  delay: (ms: number) => Promise<void>;
}

/** Minimal shape of a task-store PullRequest record reviewState reconciliation needs. */
export interface PrReviewStateRecord {
  id: string;
  repo: string;
  prNumber: number;
  claimedBy: string | null;
  claimedAt: string | null;
  heartbeatAt: string | null;
}

export interface PrReviewStateReconcilerDeps {
  /** Returns the local-clone repo list, read fresh on every call (see PrStateReconcilerDeps.getRepos). */
  getRepos: () => string[];
  /**
   * Returns the agent's currently-configured repo scope, read fresh on
   * every reconcileReviewState() call — mirrors PrStateReconcilerDeps's own
   * getScopedRepos field (WL-4.4/PSR-1.3). `getRepos` above is the local-clone
   * filesystem scan (re-read per call); this filter is intersected with it at
   * call time so a repo cloned locally for reference but absent from this
   * list never gets reconciled.
   */
  getScopedRepos: () => string[];
  /** Page size for listing reviewState:"pending" records; defaults to the task-store's own default (50). */
  pageLimit?: number;
  /** Injected time source — never call Date.now()/new Date() directly. */
  clock: Clock;
  /** Claim freshness window in ms; defaults to DEFAULT_CLAIM_TTL_MS (mirrors SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS's own default). */
  claimTtlMs?: number;
  /**
   * List one page of state:"open" && reviewState:"pending" PR records for a
   * repo, updated at or after `updatedSince` (PSR-1.1). Deliberately NOT
   * mirrored onto `listPostedReviewRecords` below — CHU-2.4's healing pass
   * specifically targets records that have gone stale (untouched for a
   * while), so filtering it at all would defeat its purpose. This pass's own
   * window is deliberately wide (see the module doc comment); it just needs
   * to survive a missed tick or two, not exclude every record that isn't
   * brand-new.
   */
  listPendingReviewRecords: (
    repo: string,
    limit: number,
    cursor: string | null,
    updatedSince: string,
  ) => Promise<CursorPage<PrReviewStateRecord>>;
  /**
   * List one page of state:"open" && reviewState:"posted" PR records for a
   * repo (CHU-2.4) — mirrors `listPendingReviewRecords`'s exact signature,
   * paged the same way, but for the mirror-image healing direction: a
   * posted verdict that's gone stale because a new commit landed with no
   * review targeting it yet.
   */
  listPostedReviewRecords: (
    repo: string,
    limit: number,
    cursor: string | null,
  ) => Promise<CursorPage<PrReviewStateRecord>>;
  /** Fetch head commit + reviews + review threads for a single PR. Throws on lookup failure. */
  fetchPrReviews: (
    org: string,
    repo: string,
    prNumber: number,
  ) => Promise<PrReviewData>;
  /** PATCH a task-store PR record's fields. */
  patchPrRecord: (id: string, fields: Record<string, unknown>) => Promise<void>;
  /** Pause for `ms` milliseconds (PSR-1.2) — see `PrStateReconcilerDeps.delay`'s doc comment for the full rationale. */
  delay: (ms: number) => Promise<void>;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const DEFAULT_PAGE_LIMIT = 50;

/**
 * Sentinel returned by `listAllTasksForBranch` (RSG-1.2) when the
 * task-store's GET /tasks response reported `scopeDegraded: true` both on
 * the initial call and its single bounded-delay retry — signals "the true
 * sibling count for this branch is unknown" to both BBR-1.1 guard call
 * sites, as distinct from a confirmed count (including a confirmed >1).
 * A plain string literal (not a class/Symbol) keeps the sentinel trivially
 * serializable/comparable across the dependency-injection boundary tests
 * exercise, and `typeof SCOPE_DEGRADED` gives callers/tests a precise
 * literal type instead of widening to `string`.
 */
export const SCOPE_DEGRADED = "scope-degraded" as const;

/**
 * Bounded pause (RSG-1.2) before `listAllTasksForBranch`'s single retry of a
 * scopeDegraded:true GET /tasks response — reuses the same
 * `deps.delay`/`SHIPWRIGHT_RECONCILER_DELAY_MS`-style injected-pause pattern
 * this file already uses for its gh-call throttling (PSR-1.2), so tests
 * inject a no-op and production waits for real. Deliberately its own
 * constant (not reusing `DEFAULT_RECONCILER_DELAY_MS`) since this retry is a
 * one-shot "give the resolver a beat to recover" pause, not a
 * per-batch-item throttle — a distinct, independently-tunable env var keeps
 * the two concerns from being accidentally coupled.
 */
const SCOPE_DEGRADED_RETRY_DELAY_MS = Number(
  process.env.SHIPWRIGHT_RECONCILER_SCOPE_DEGRADED_RETRY_DELAY_MS ?? 1000,
);

/**
 * Default pause between gh-call-issuing loop iterations (PSR-1.2), in ms.
 * Overridable via SHIPWRIGHT_RECONCILER_DELAY_MS for ops tuning without a
 * code change. Chosen to spread a large batch's calls out over real time
 * (e.g. 70 records × 300ms ≈ 21s instead of a sub-second burst) without
 * meaningfully slowing a normal-sized reconcile pass.
 */
const DEFAULT_RECONCILER_DELAY_MS = Number(
  process.env.SHIPWRIGHT_RECONCILER_DELAY_MS ?? 300,
);

/**
 * Recency window (PSR-1.1): `reconcileReviewState`'s pending-record scan only
 * re-fetches records updated within this window, computed fresh once per
 * pass from the injected time source (never `Date.now()`/`new Date()`
 * directly) — a single unconditional full-table gh-backed scan every tick
 * was exhausting the shared GitHub GraphQL rate limit on a long tail of
 * untouched fixture/smoke-test records. Deliberately wide — several
 * multiples of the reconciler's own 30-60 minute tick interval — so a
 * record stuck since a crash/hang (the exact case this pass exists to heal)
 * survives a missed or delayed tick rather than aging out of the window
 * permanently. Overridable via SHIPWRIGHT_RECONCILER_UPDATED_SINCE_WINDOW_MS
 * for ops tuning without a code change. `reconcilePrState`'s open-PR-record
 * scan and `reconcilePrOpenTasks`'s pr_open-task scan no longer use this
 * window at all (RPS-1.1 and RCB-1.1 respectively — see the module doc
 * comment for both).
 */
const RECONCILER_UPDATED_SINCE_WINDOW_MS = Number(
  process.env.SHIPWRIGHT_RECONCILER_UPDATED_SINCE_WINDOW_MS ??
    6 * 60 * 60 * 1000,
);

/** Cutoff ISO timestamp `RECONCILER_UPDATED_SINCE_WINDOW_MS` before `nowMs` (epoch ms), for the `updatedSince` recency window above. */
function computeUpdatedSinceCutoff(nowMs: number): string {
  return new Date(nowMs - RECONCILER_UPDATED_SINCE_WINDOW_MS).toISOString();
}

/**
 * Per-tick fetch cap for `reconcilePrOpenTasks`'s batch + rotating-cursor
 * scan (RCB-1.1 — see the module doc comment for the full rationale). Each
 * call fetches up to this many pr_open tasks (paginated in
 * `DEFAULT_PAGE_LIMIT` chunks) starting at `prOpenTasksCursor` below.
 * Overridable via SHIPWRIGHT_RECONCILER_PR_OPEN_TASK_BATCH_SIZE for ops
 * tuning without a code change, mirroring this file's other
 * SHIPWRIGHT_RECONCILER_*-namespaced tuning knobs.
 */
const RECONCILER_PR_OPEN_TASK_BATCH_SIZE = Number(
  process.env.SHIPWRIGHT_RECONCILER_PR_OPEN_TASK_BATCH_SIZE ?? 200,
);

/**
 * Rotating keyset cursor for `reconcilePrOpenTasks`'s batch scan (RCB-1.1).
 * Module-level (not part of `PrStateReconcilerDeps`) — deliberately: this
 * pass's production deps object is constructed once and reused for the
 * process lifetime (`reconcilerDeps ??= ...` in agent/src/index.ts), so
 * in-process state here is safe and needs no persistence layer. Holds the
 * opaque `nextCursor` string the task-store returned where the previous
 * batch stopped (never parsed or built here); resets to null (start of the
 * list) once a call reaches a null `nextCursor` (the end of the list was
 * reached before the batch filled). A process restart resets this to null,
 * restarting the round-robin from the beginning — see the
 * module doc comment's RCB-1.1 paragraph.
 */
let prOpenTasksCursor: string | null = null;

/**
 * Test-only reset for `prOpenTasksCursor` above, so each test can start from
 * a known cursor state regardless of execution order — this file has no
 * other module-level mutable state that needs an equivalent seam.
 */
export function __resetPrOpenTasksCursorForTests(): void {
  prOpenTasksCursor = null;
}

/**
 * RCO-1.5: per-pass record-outcome tally, accumulated across every repo a
 * reconcile pass scans and logged once as a single summary line at the end
 * of the pass — see `logPassSummary` below. A clean, fully successful pass
 * previously produced zero log output, making it impossible to tell "ran and
 * succeeded" apart from "never ran at all" from logs alone.
 *
 * `skippedClaimed` is always 0 for `reconcilePrState()`'s pass — `PrStateRecord`
 * has no claim concept at all — but is included here for schema consistency
 * across all three passes (`reconcilePrState`, and `reconcileReviewState`'s
 * two scans, which DO have a live isActivelyClaimed skip).
 */
interface PassSummary {
  /** Records fetched and considered by this pass (a per-repo list-call failure does NOT add to this — the would-be count is unknown). */
  evaluated: number;
  /** Records that received a PATCH reconciling state/mergedAt to live GitHub reality (merged/closed) — does NOT include `closedOrphaned` below, which is a causally distinct outcome (see RPS-1.2). */
  patched: number;
  /** Records skipped because `isActivelyClaimed()` returned true — always 0 for reconcilePrState's pass. */
  skippedClaimed: number;
  /** Per-record reconcile failures PLUS per-repo list-call failures (each list failure counts as 1, representing the failed call itself). */
  errored: number;
  /**
   * RPS-1.2: records auto-closed as orphaned because GitHub confirmed the
   * PR doesn't exist at all (`isPrNotFoundError`) — kept distinct from
   * `patched` (a record reconciled to a real merged/closed PR) and from
   * `errored` (this outcome is not logged as an error; it's the expected,
   * successful handling of a known case). Always 0 for
   * `reconcileReviewState()`'s two passes — orphaned-PR detection only
   * applies to `reconcilePrState()`'s `ghViewPr` call site.
   */
  closedOrphaned: number;
}

function newPassSummary(): PassSummary {
  return {
    evaluated: 0,
    patched: 0,
    skippedClaimed: 0,
    errored: 0,
    closedOrphaned: 0,
  };
}

/** Logs one summary line for a completed pass — see `PassSummary`'s doc comment for what each count means. */
function logPassSummary(
  prefix: string,
  label: string,
  summary: PassSummary,
): void {
  console.log(
    `${prefix} ${label} summary: evaluated=${summary.evaluated} patched=${summary.patched} skippedClaimed=${summary.skippedClaimed} errored=${summary.errored} closedOrphaned=${summary.closedOrphaned}`,
  );
}

/** Map GitHub's uppercase PR state to the task-store's lowercase PrState enum. */
function mapGhStateToPrState(
  state: GhPrView["state"],
): "merged" | "closed" | null {
  if (state === "MERGED") return "merged";
  if (state === "CLOSED") return "closed";
  return null; // still OPEN on GitHub — nothing to reconcile
}

/**
 * Stable substring of `gh`'s stderr for a PR number that GitHub can't
 * resolve at all — distinct from every other `gh pr view` failure shape
 * (rate limit, auth, network, transient 5xx). `ghJson()`
 * (agent/src/coding/check-helpers.ts) wraps this text into a generic
 * `Error(\`gh ... failed (exit N): ${stderr}\`)`, so this is matched as a
 * substring rather than the whole message. The number itself and any
 * trailing punctuation are deliberately excluded from the match — only the
 * fixed prefix GitHub emits regardless of which PR number was requested.
 */
const GH_PR_NOT_FOUND_SIGNATURE =
  "Could not resolve to a PullRequest with the number of";

/**
 * True when `err` is a `gh pr view` failure whose message carries GitHub's
 * stable "no such PR" signature (`GH_PR_NOT_FOUND_SIGNATURE`) — i.e. the PR
 * record's `repo`+`prNumber` genuinely doesn't exist on GitHub, as opposed to
 * a transient lookup failure (rate limit, auth, network, 5xx). Isolated as
 * its own named helper (rather than an inline `.includes()` check at the
 * call site) so the not-found signature is unit-testable on its own and so
 * `reconcileRecord()` below reads as "known case, then everything else" per
 * this repo's error_handling principle. A non-`Error` throw (e.g. a raw
 * string or object) never matches — `gh`/`ghJson()` only ever throws real
 * `Error` instances, so anything else is unexpected and should fall through
 * to the generic log-and-retry path rather than being guessed at.
 */
export function isPrNotFoundError(err: unknown): boolean {
  return (
    err instanceof Error && err.message.includes(GH_PR_NOT_FOUND_SIGNATURE)
  );
}

/**
 * Fields PATCHed onto a PR record once `isPrNotFoundError` confirms GitHub
 * has no record of it at all (RPS-1.2) — the record was written into the
 * task store (fixture/test data, or a stale manual entry) pointing at a
 * `repo`+`prNumber` that never existed or has since been deleted outright
 * (distinct from a real closed/merged PR, which `mapGhStateToPrState` above
 * already handles via a normal `gh pr view` success response). Closing +
 * blocking it here stops it from being re-evaluated by this same pass on
 * every future tick forever.
 */
const ORPHANED_PR_PATCH_FIELDS: Record<string, unknown> = {
  state: "closed",
  blocked: true,
  blockedReason:
    "orphaned -- PR does not exist on GitHub (auto-closed by pr-state-reconciler)",
};

/**
 * List every state:"open" PR record for a repo, paging through the
 * task-store's keyset pages (following `nextCursor`) until it is null. No longer recency-filtered (RPS-1.1) — see the module doc
 * comment's RPS-1.1 paragraph and `listOpenPrRecords`'s own doc comment for
 * the full rationale.
 */
async function listAllOpenRecords(
  deps: PrStateReconcilerDeps,
  repo: string,
): Promise<PrStateRecord[]> {
  const limit = deps.pageLimit ?? DEFAULT_PAGE_LIMIT;
  const records: PrStateRecord[] = [];
  let cursor: string | null = null;

  do {
    const page: CursorPage<PrStateRecord> = await deps.listOpenPrRecords(
      repo,
      limit,
      cursor,
    );
    records.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== null);

  return records;
}

/**
 * Fetch one batch (up to `RECONCILER_PR_OPEN_TASK_BATCH_SIZE` tasks) of
 * task-store Tasks with status "pr_open" (DSR-1.1, RCB-1.1), starting at
 * `prOpenTasksCursor` and following the task-store's `nextCursor` (same loop
 * shape as `listAllOpenRecords` above) until either `nextCursor` is null
 * (end of the whole list reached) or the batch cap is hit. Stores the last
 * `nextCursor` in `prOpenTasksCursor`; null (reset to the start) when the end
 * of the list was reached before the batch filled — see the module doc comment's
 * RCB-1.1 paragraph and `prOpenTasksCursor`'s own doc comment for the full
 * rationale. Does NOT advance the cursor when the underlying list call
 * throws — the batch didn't complete cleanly, so re-attempting from the same
 * cursor next tick is safer than skipping ahead blind.
 */
async function fetchPrOpenTasksBatch(
  deps: PrStateReconcilerDeps,
): Promise<PrOpenTaskRecord[]> {
  const limit = deps.pageLimit ?? DEFAULT_PAGE_LIMIT;
  const tasks: PrOpenTaskRecord[] = [];
  let cursor = prOpenTasksCursor;

  for (;;) {
    const page: CursorPage<PrOpenTaskRecord> = await deps.listPrOpenTasks(
      limit,
      cursor,
    );
    tasks.push(...page.items);
    cursor = page.nextCursor;
    if (cursor === null) break; // end of the whole list reached
    if (tasks.length >= RECONCILER_PR_OPEN_TASK_BATCH_SIZE) break; // batch cap reached
  }

  // null (end of list reached) restarts the rotation from the beginning;
  // otherwise resume from where this batch stopped.
  prOpenTasksCursor = cursor;

  return tasks;
}

/**
 * Reconcile a single PR record against live GitHub state. Issues a PATCH
 * only when GitHub reports MERGED or CLOSED while the record still says
 * "open" — records still OPEN on GitHub are left completely untouched.
 *
 * Local worktree removal for finished PRs is NOT done here: the periodic
 * worktree-finished-pr-cleanup.ts pass owns it (retries every tick, 24h
 * quiet period, squash-merge aware).
 *
 * RCO-1.5: returns "patched" or "no-op" (rather than void) so the calling
 * loop in `reconcilePrState()` can tally outcomes for its end-of-pass summary
 * log — purely a reporting addition, does not change which branch runs or
 * what gets written.
 *
 * RPS-1.2: also returns "closed-orphaned" when `deps.ghViewPr` rejects with
 * `isPrNotFoundError(err)` true — GitHub has confirmed this repo+prNumber
 * doesn't exist at all (as opposed to a transient lookup failure: rate
 * limit, auth, network), so the record is PATCHed to closed/blocked instead
 * of leaving the throw to propagate. This is deliberately its own early
 * catch scoped ONLY to the `ghViewPr` call — every other error (a different
 * `ghViewPr` failure shape, or any error from the PATCH below) still propagates unchanged to `reconcilePrState()`'s existing
 * per-record catch/log/errored-tally path.
 */
async function reconcileRecord(
  deps: PrStateReconcilerDeps,
  record: PrStateRecord,
): Promise<"patched" | "no-op" | "closed-orphaned"> {
  let ghState: GhPrView;
  try {
    ghState = await deps.ghViewPr(record.repo, record.prNumber);
  } catch (err) {
    if (!isPrNotFoundError(err)) throw err;
    await deps.patchPrRecord(record.id, ORPHANED_PR_PATCH_FIELDS);
    return "closed-orphaned";
  }
  await deriveReviewPassIds(deps, record);
  const newState = mapGhStateToPrState(ghState.state);
  if (newState === null) {
    // Still open on GitHub: the only write is the count at open.
    const telemetry = await derivePrTelemetry(deps, record);
    if (Object.keys(telemetry).length > 0)
      await deps.patchPrRecord(record.id, telemetry);
    return "no-op";
  }

  // claimedBy/claimedAt/heartbeatAt aren't in routes/prs.ts's PATCH
  // allowlist, so including them here is documentation-of-intent rather than
  // a functional requirement — the actual clearing happens server-side in
  // PullRequestService.update()'s state === "merged" || "closed" special
  // case (mirrors CHU-1.3's pattern). `phase` IS allowlisted and is included
  // here for defense-in-depth alongside the server-side clear.
  const fields: Record<string, unknown> = {
    state: newState,
    claimedBy: null,
    claimedAt: null,
    heartbeatAt: null,
    phase: null,
  };
  if (newState === "merged" && ghState.mergedAt) {
    fields.mergedAt = ghState.mergedAt;
  }

  const commits = await fetchCommitCount(deps, record);
  if (commits !== null) fields.commitsAtMerge = commits;
  Object.assign(fields, await derivePrTelemetry(deps, record));

  await deps.patchPrRecord(record.id, fields);

  return "patched";
}

/**
 * Fetch GitHub's commit total for a PR, or null on any failure — a failed
 * fetch must leave `commitsAtMerge` unwritten (never 0) and must not fail
 * the reconcile pass.
 */
async function fetchCommitCount(
  deps: PrStateReconcilerDeps,
  record: PrStateRecord,
): Promise<number | null> {
  try {
    const n = await deps.ghPrCommitCount(record.repo, record.prNumber);
    return Number.isInteger(n) && n >= 0 ? n : null;
  } catch (err) {
    console.error(
      `[pr-state-reconciler] commit-count fetch failed for ${record.repo}#${record.prNumber}:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

/**
 * Per-record telemetry hook: returns the fields to PATCH for a record, `{}`
 * when nothing applies. Later per-record derivations plug in here.
 *
 * Today: `commitsAtOpen` for a shipwright-origin record that has none yet.
 * Other origins and already-counted records (first write wins) make no
 * GitHub call; a failed fetch leaves the field absent (never 0) and never
 * fails the pass.
 */
export async function derivePrTelemetry(
  deps: PrStateReconcilerDeps,
  record: PrStateRecord,
): Promise<Record<string, unknown>> {
  const fields: Record<string, unknown> = {};
  if (record.origin === "shipwright" && record.commitsAtOpen == null) {
    try {
      const { count } = await deps.ghPrOpenCommitCount(
        record.repo,
        record.prNumber,
      );
      if (Number.isInteger(count) && count >= 0) fields.commitsAtOpen = count;
    } catch (err) {
      console.error(
        `[pr-state-reconciler] open-count fetch failed for ${record.repo}#${record.prNumber}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  return fields;
}

const MIN_SHA_PREFIX = 7;

/** Full equality, or one SHA a prefix of the other (both >= 7 chars). */
function shaMatches(passSha: string, reviewSha: string): boolean {
  const a = passSha.trim().toLowerCase();
  const b = reviewSha.trim().toLowerCase();
  if (a.length < MIN_SHA_PREFIX || b.length < MIN_SHA_PREFIX) return false;
  return a.startsWith(b) || b.startsWith(a);
}

/**
 * Derives `githubReviewId` for `commit:<sha>` review passes that lack one, by
 * matching the PR's agent-authored GitHub reviews on commit. Exactly one match
 * writes the id; zero or several are a no-op. No GitHub call when no pass
 * needs an id. Never throws: a failure must not fail the pass.
 */
export async function deriveReviewPassIds(
  deps: PrStateReconcilerDeps,
  record: PrStateRecord,
): Promise<void> {
  const rp = deps.reviewPassIds;
  if (!rp) return;
  try {
    const passes = await rp.listPasses(record.id);
    const pending = passes.filter(
      (p) => !p.githubReviewId && p.passKey.startsWith("commit:"),
    );
    if (pending.length === 0) return;
    const agentLogin = canonicalLogin(
      await rp.getCurrentUser(ownerOfRepo(record.repo)),
    );
    const reviews = await rp.ghListReviews(record.repo, record.prNumber);
    const agentReviews = reviews.filter(
      (r) =>
        r.user?.login &&
        canonicalLogin(r.user.login) === agentLogin &&
        r.commit_id,
    );
    for (const pass of pending) {
      const sha = pass.passKey.slice("commit:".length);
      const matches = agentReviews.filter((r) =>
        shaMatches(sha, r.commit_id as string),
      );
      if (matches.length !== 1) continue;
      await rp.putGithubReviewId(
        record.id,
        pass.passKey,
        String(matches[0].id),
      );
    }
  } catch (err) {
    console.error(
      `[pr-state-reconciler] review-pass id derivation failed for ${record.repo}#${record.prNumber}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

/** Max merged records examined per repo per tick by the count-backfill pass. */
const MERGE_COUNT_BACKFILL_MAX_PAGES = Number(
  process.env.SHIPWRIGHT_RECONCILER_MERGE_COUNT_MAX_PAGES ?? 4,
);
/** Recency window for the count-backfill pass (merged records updated within it). */
const MERGE_COUNT_BACKFILL_WINDOW_MS = Number(
  process.env.SHIPWRIGHT_RECONCILER_MERGE_COUNT_WINDOW_MS ??
    48 * 60 * 60 * 1000,
);

/**
 * Second pass: PRs merged by an agent are PATCHed to merged before the
 * open-record scan sees them, so backfill `commitsAtMerge` for recently
 * merged records where it is still null. Bounded (recency window + page cap)
 * and paged; records that already carry a count are never re-fetched, and a
 * record drops out of the pass once its count is written.
 *
 * Also derives review-pass ids for every record in the window: a review
 * posted just before an agent merge would otherwise never get its
 * `githubReviewId`, since the open-record scan no longer sees the record.
 * `deriveReviewPassIds` makes no GitHub call once every pass has an id.
 */
async function backfillMergeCounts(
  deps: PrStateReconcilerDeps,
  repo: string,
): Promise<void> {
  const limit = deps.pageLimit ?? DEFAULT_PAGE_LIMIT;
  const updatedSince = new Date(
    Date.parse(deps.now()) - MERGE_COUNT_BACKFILL_WINDOW_MS,
  ).toISOString();
  let cursor: string | null = null;
  for (let page = 0; page < MERGE_COUNT_BACKFILL_MAX_PAGES; page++) {
    const result: CursorPage<PrStateRecord> = await deps.listMergedPrRecords(
      repo,
      limit,
      cursor,
      updatedSince,
    );
    for (const record of result.items) {
      await deriveReviewPassIds(deps, record);
      const needsMerge = record.commitsAtMerge == null;
      const needsOpen =
        record.origin === "shipwright" && record.commitsAtOpen == null;
      if (!needsMerge && !needsOpen) continue;
      try {
        const fields: Record<string, unknown> = {};
        if (needsMerge) {
          const commits = await fetchCommitCount(deps, record);
          if (commits !== null) fields.commitsAtMerge = commits;
        }
        Object.assign(fields, await derivePrTelemetry(deps, record));
        if (Object.keys(fields).length > 0) {
          await deps.patchPrRecord(record.id, fields);
        }
      } catch (err) {
        console.error(
          `[pr-state-reconciler] failed to record merge count for ${repo}#${record.prNumber}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
      await deps.delay(DEFAULT_RECONCILER_DELAY_MS);
    }
    cursor = result.nextCursor;
    if (cursor === null) break;
  }
}

// ─── CI results pass ──────────────────────────────────────────────────────────

/** Wall-clock time of the last completed CI-results tick (in-process; resets on restart). */
let ciLastRunAtMs: number | null = null;

/** Test-only: clear the CI-results throttle state. */
export function __resetCiResultsThrottleForTests(): void {
  ciLastRunAtMs = null;
}

/** Read the runs on one commit and build their results, reading attempts where the rule says. */
async function collectCiResults(
  ci: CiResultsDeps,
  repo: string,
  sha: string,
  phase: CiPhase,
): Promise<CiResultPayload[]> {
  const runs = latestRunPerWorkflow(await ci.ghListRuns(repo, sha));
  const results: CiResultPayload[] = [];
  for (const run of runs) {
    const earlier: Array<string | null> = [];
    if (needsAttemptRead(run)) {
      // The listing already carries the latest attempt; read the ones before it.
      for (let attempt = 1; attempt < run.run_attempt; attempt++) {
        earlier.push(await ci.ghRunAttemptConclusion(repo, run.id, attempt));
      }
    }
    results.push(buildCiResult(run, sha, phase, earlier));
  }
  return results;
}

/** Record one PR's results. A failed fetch throws before anything is written. */
async function recordCiResultsForPr(
  deps: PrStateReconcilerDeps,
  ci: CiResultsDeps,
  record: CiPrRecord,
  ageMs: number,
): Promise<void> {
  const { headSha, mergeSha } = await ci.ghPrShas(record.repo, record.prNumber);
  const results: CiResultPayload[] = [];
  if (headSha !== mergeSha) {
    results.push(
      ...(await collectCiResults(ci, record.repo, headSha, "pre_merge")),
    );
  }
  const atCap = ageMs >= CI_TIME_CAP_MS;
  if (mergeSha) {
    const post = await collectCiResults(
      ci,
      record.repo,
      mergeSha,
      "post_merge",
    );
    // No post-merge run yet: stay provisional until the cap rather than
    // recording a PR as complete before its workflows have started.
    if (post.length === 0 && !atCap) return;
    results.push(...post);
  }
  await deps.patchPrRecord(record.id, {
    ciResults: results,
    ciFinalize: atCap,
  });
}

/**
 * Third pass: for recently merged PRs with no checked-at time, once the settle
 * window has passed, read the workflow runs on the PR's final head commit and
 * its merge commit and send them to the task store. Bounded (recency window +
 * page cap), paged, optionally throttled, and killable with
 * SHIPWRIGHT_AGENT_PR_CI_RESULTS_ENABLED=false (zero GitHub/task-store calls).
 * A PR the store marks checked drops out of the listing, so it is not fetched
 * again; a failed fetch or write logs and moves on to the next PR.
 */
async function recordCiResults(
  deps: PrStateReconcilerDeps,
  repo: string,
  ci: CiResultsDeps,
): Promise<void> {
  const limit = deps.pageLimit ?? DEFAULT_PAGE_LIMIT;
  const nowMs = Date.parse(deps.now());
  const updatedSince = new Date(nowMs - CI_RECENCY_WINDOW_MS).toISOString();
  let cursor: string | null = null;
  for (let page = 0; page < CI_MAX_PAGES; page++) {
    const result: CursorPage<CiPrRecord> = await ci.listUncheckedMergedPrs(
      repo,
      limit,
      cursor,
      updatedSince,
    );
    for (const record of result.items) {
      const mergedMs = Date.parse(record.mergedAt ?? "");
      if (Number.isNaN(mergedMs)) continue;
      const ageMs = nowMs - mergedMs;
      if (ageMs < CI_SETTLE_WINDOW_MS || ageMs > CI_RECENCY_WINDOW_MS) continue;
      try {
        await recordCiResultsForPr(deps, ci, record, ageMs);
      } catch (err) {
        console.warn(
          `[pr-state-reconciler] CI results skipped for ${repo}#${record.prNumber}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
      await deps.delay(DEFAULT_RECONCILER_DELAY_MS);
    }
    cursor = result.nextCursor;
    if (cursor === null) break;
  }
}

async function runCiResultsPass(
  deps: PrStateReconcilerDeps,
  repos: string[],
): Promise<void> {
  const ci = deps.ci;
  if (!ci?.enabled) return;
  const nowMs = Date.parse(deps.now());
  if (
    ci.intervalMs !== undefined &&
    ciLastRunAtMs !== null &&
    nowMs - ciLastRunAtMs < ci.intervalMs
  ) {
    return;
  }
  for (const repo of repos) {
    try {
      await recordCiResults(deps, repo, ci);
    } catch (err) {
      console.warn(
        `[pr-state-reconciler] CI results pass failed for ${repo}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  ciLastRunAtMs = nowMs;
}

// ─── Human friction pass ──────────────────────────────────────────────────────

/** Max merged-record pages examined per repo per tick by the human-friction pass. */
const HUMAN_FRICTION_MAX_PAGES = 4;
/** Recency window for the human-friction pass (merged records updated within it). */
const HUMAN_FRICTION_WINDOW_MS = 48 * 60 * 60 * 1000;

/**
 * Record one PR's human friction counts. Every fetch happens before the write,
 * so a failed fetch throws with nothing stored and the PR is retried next tick.
 */
async function recordHumanFrictionForPr(
  deps: PrStateReconcilerDeps,
  hf: HumanFrictionDeps,
  record: HumanFrictionPrRecord,
): Promise<void> {
  const reviews = await hf.ghListReviews(record.repo, record.prNumber);
  const comments = await hf.ghListReviewComments(record.repo, record.prNumber);
  const recorded = await hf.getRecordedIds(record.id);
  const agentLogin = await hf.getCurrentUser(ownerOfRepo(record.repo));
  const counts = countHumanFriction({
    reviews,
    comments,
    recorded,
    agentLogin,
  });
  await deps.patchPrRecord(record.id, {
    ...counts,
    humanFrictionRecordedAt: deps.now(),
  });
}

/**
 * Fourth pass: for recently merged PRs with no human-friction recorded-at
 * time, count human comments, change requests and dismissed approvals from
 * GitHub (minus Shipwright's own recorded ids and non-human actors) and store
 * them. Bounded (recency window + page cap), paged, and killable with
 * SHIPWRIGHT_AGENT_PR_HUMAN_FRICTION_ENABLED=false (zero GitHub/task-store
 * calls). A recorded PR is skipped; a failed fetch or write logs a warning,
 * leaves the counts null, and moves on.
 */
async function recordHumanFriction(
  deps: PrStateReconcilerDeps,
  repo: string,
  hf: HumanFrictionDeps,
): Promise<void> {
  const limit = deps.pageLimit ?? DEFAULT_PAGE_LIMIT;
  const updatedSince = new Date(
    Date.parse(deps.now()) - HUMAN_FRICTION_WINDOW_MS,
  ).toISOString();
  let cursor: string | null = null;
  for (let page = 0; page < HUMAN_FRICTION_MAX_PAGES; page++) {
    const result: CursorPage<HumanFrictionPrRecord> = await hf.listMergedPrs(
      repo,
      limit,
      cursor,
      updatedSince,
    );
    for (const record of result.items) {
      if (record.humanFrictionRecordedAt) continue;
      try {
        await recordHumanFrictionForPr(deps, hf, record);
      } catch (err) {
        console.warn(
          `[pr-state-reconciler] human friction skipped for ${repo}#${record.prNumber}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
      await deps.delay(DEFAULT_RECONCILER_DELAY_MS);
    }
    cursor = result.nextCursor;
    if (cursor === null) break;
  }
}

async function runHumanFrictionPass(
  deps: PrStateReconcilerDeps,
  repos: string[],
): Promise<void> {
  const hf = deps.humanFriction;
  if (!hf?.enabled) return;
  for (const repo of repos) {
    try {
      await recordHumanFriction(deps, repo, hf);
    } catch (err) {
      console.warn(
        `[pr-state-reconciler] human friction pass failed for ${repo}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

/**
 * Resolve the repo to check a pr_open task against, mirroring the legacy
 * check-merge.ts reconcileStalePrOpenTasks fallback: a task's own `repo`
 * field wins when it's already "org/repo" shaped, otherwise fall back to
 * the first configured repo. Returns undefined when neither is available
 * (bare repo name + no configured repos) — callers must skip defensively
 * rather than guess.
 */
function resolveTaskRepo(
  deps: PrStateReconcilerDeps,
  task: PrOpenTaskRecord,
): string | undefined {
  if (task.repo?.includes("/")) return task.repo;
  return deps.getRepos()[0];
}

/**
 * RCP-1.1: a hard precondition for both of `reconcilePrOpenTask`'s
 * branch-based heal paths (the direct path with a `branch` set, and the
 * branch-fallback path) — `task.startedAt` must be set before a branch-only
 * PR match is ever trusted as this task's own work, regardless of what the
 * BBR-1.1 headcount guard (`listAllTasksForBranch`) finds. That guard only
 * answers "how many task-store records share this branch" — a single-task
 * branch still passes it even when that one task was never actually
 * claimed/started, which is exactly the gap TRD-1.2 (PR 2270) and RSG-1.2
 * (PR 2287) fell through: both healed to a merged-looking state
 * purely because a bundle-mate's real work happened to live on the same
 * branch.
 *
 * Falsy-checked (`!task.startedAt`) rather than strictly `=== null` —
 * `startedAt` is only ever a non-empty ISO string or null/undefined
 * (undefined covers task-store records that pre-date this field), and both
 * must skip identically.
 *
 * Deliberately checked by callers BEFORE their GitHub list call (not just
 * before the BBR-1.1 guard) — a task that can't qualify regardless of what's
 * found on GitHub shouldn't spend a GitHub API call finding out.
 */
function hasStarted(task: PrOpenTaskRecord): boolean {
  return !!task.startedAt;
}

/**
 * Distinct-from-BBR-1.1 skip log for the RCP-1.1 startedAt precondition
 * above — shared by both branch-based heal paths so the message shape stays
 * identical between them.
 */
function logStartedAtSkip(task: PrOpenTaskRecord, taskRepo: string): void {
  console.error(
    `[pr-state-reconciler] skipping branch-based heal for task ${task.id} — startedAt is null/missing on ${taskRepo}#${task.branch}, cannot confirm this task was ever actually claimed/started, so a branch-only PR match cannot be trusted as this task's own work`,
  );
}

/**
 * Server-derived PR link: for an in_progress/pr_open task with no `pr` and a
 * `branch`, link the single open PR whose head ref is that branch by PATCHing
 * `pr` and `prCreatedAt` (GitHub's created_at) — never `status`, never over an
 * existing `pr`. Bundle branches, degraded scope resolution, and zero or
 * multiple open PRs are logged no-ops.
 */
export async function deriveTaskPrLink(
  deps: PrStateReconcilerDeps,
  task: PrOpenTaskRecord,
): Promise<void> {
  if (task.pr != null || !task.branch) return;
  const repo = resolveTaskRepo(deps, task);
  if (!repo) return;
  const tag = `[pr-state-reconciler] pr-link skip for task ${task.id} (${repo}#${task.branch})`;

  const branchTasks = await deps.listAllTasksForBranch(repo, task.branch);
  if (branchTasks === SCOPE_DEGRADED) {
    console.error(`${tag} — degraded scope resolution, sibling count unknown`);
    return;
  }
  if (branchTasks.length > 1) {
    console.error(`${tag} — ${branchTasks.length} tasks share this branch`);
    return;
  }
  const prs = await deps.ghListOpenPrsForBranch(repo, task.branch);
  if (prs.length !== 1) {
    console.error(`${tag} — ${prs.length} open PRs for branch`);
    return;
  }
  const [pr] = prs;
  await deps.updateTaskStatus(task.id, {
    pr: pr.number,
    prCreatedAt: pr.createdAt,
  });
}

/** Run `deriveTaskPrLink` with per-task error isolation. */
async function tryDeriveTaskPrLink(
  deps: PrStateReconcilerDeps,
  task: PrOpenTaskRecord,
): Promise<void> {
  try {
    await deriveTaskPrLink(deps, task);
  } catch (err) {
    console.error(
      `[pr-state-reconciler] failed to derive PR link for task ${task.id}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

/** Scan in_progress tasks (bounded batch) and link their open PRs. */
export async function reconcileInProgressTasks(
  deps: PrStateReconcilerDeps,
): Promise<void> {
  const limit = deps.pageLimit ?? DEFAULT_PAGE_LIMIT;
  const tasks: PrOpenTaskRecord[] = [];
  try {
    let cursor: string | null = null;
    for (;;) {
      const page: CursorPage<PrOpenTaskRecord> = await deps.listInProgressTasks(
        limit,
        cursor,
      );
      tasks.push(...page.items);
      cursor = page.nextCursor;
      if (cursor === null || tasks.length >= RECONCILER_PR_OPEN_TASK_BATCH_SIZE)
        break;
    }
  } catch (err) {
    console.error(
      "[pr-state-reconciler] failed to list in_progress tasks:",
      err instanceof Error ? err.message : String(err),
    );
    return;
  }
  const scoped = new Set(deps.getScopedRepos());
  for (const task of tasks) {
    const repo = resolveTaskRepo(deps, task);
    if (!repo || !scoped.has(repo)) continue;
    await tryDeriveTaskPrLink(deps, task);
    await deps.delay(DEFAULT_RECONCILER_DELAY_MS);
  }
}

/**
 * Reconcile one pr_open task against live GitHub state (DSR-1.1 —
 * ports check-merge.ts's reconcileStalePrOpenTasks two-path logic into the
 * ongoing background sweep instead of a one-shot precheck script).
 *
 * Direct path (task.pr set): reuse the same ghViewPr dep the PR-record pass
 * above already calls, so a real GitHub mergedAt is used when available
 * (falling back to the injected clock only when GitHub didn't report one —
 * unlike the legacy script, which always used `now`). RDG-1.1: when the task
 * also has a `branch` set, applies the same bundle-mate headcount (BBR-1.1) +
 * startedAt (RCP-1.1) precondition the branch-fallback path below already
 * enforces, gating only the merge-advance (not the ghViewPr call itself,
 * which must always run to learn GitHub's state) — see the module doc
 * comment above for the full rationale.
 *
 * Branch-fallback path (no task.pr, task.branch set): `gh pr list --head
 * <branch> --state merged` only returns the PR number, never a mergedAt, so
 * this path always uses the injected clock — matching the legacy script.
 *
 */
async function reconcilePrOpenTask(
  deps: PrStateReconcilerDeps,
  task: PrOpenTaskRecord,
): Promise<void> {
  const taskRepo = resolveTaskRepo(deps, task);
  if (!taskRepo) return; // no repo to resolve against — skip defensively

  let mergedAt: string;
  let backfillPr: number | undefined; // only set on the branch path, matching the legacy PATCH shape

  if (task.pr) {
    const ghState = await deps.ghViewPr(taskRepo, task.pr);

    // Server-derived prCreatedAt: Step 10 sets `pr` itself, so deriveTaskPrLink
    // (which only links tasks with no `pr`) never fills the timestamp. Fill a
    // null one from the PR's GitHub created_at. This reuses the ghViewPr result
    // above (no extra GitHub call), needs no sibling guard because it links
    // nothing (the task already carries `pr`), and never aborts the merge heal.
    if (task.prCreatedAt == null && ghState.createdAt) {
      try {
        await deps.updateTaskStatus(task.id, {
          prCreatedAt: ghState.createdAt,
        });
      } catch (err) {
        console.error(
          `[pr-state-reconciler] prCreatedAt backfill failed for task ${task.id}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    if (ghState.state !== "MERGED") return; // still open/closed on GitHub — no-op

    // RDG-1.1: unlike the branch-fallback path below, task.pr is already
    // known, so the ghViewPr call above must always run regardless of the
    // bundle-mate guard — there's no gh call to save by checking first. This
    // guard only applies when the task ALSO has a `branch` set (a task can
    // carry both fields at once); a task.pr-set task with no branch is
    // unaffected (see the `else` fallthrough below). Same BBR-1.1 headcount +
    // RCP-1.1 startedAt precondition as the branch-fallback path — a trailing
    // sibling task on a multi-task branch must not ride a bundle-mate's real
    // merge to "merged" status purely because its own `pr` field happens to
    // point at the same (or another) merged PR, without its own startedAt
    // ever having been set. Confirmed live: IC-1.2/1.3/1.4, DPF-2.2, PW-1.2,
    // SBA-1.2 all false-completed this way.
    if (task.branch) {
      const branchTasks = await deps.listAllTasksForBranch(
        taskRepo,
        task.branch,
      );
      if (branchTasks === SCOPE_DEGRADED) {
        console.error(
          `[pr-state-reconciler] skipping direct-path merge heal for task ${task.id} — degraded scope resolution for ${taskRepo}#${task.branch} (sibling task count unknown, not a confirmed single-task branch), cannot confirm PR #${task.pr} is this task's own work`,
        );
        return;
      }
      if (branchTasks.length > 1 && !hasStarted(task)) {
        logStartedAtSkip(task, taskRepo);
        return;
      }
    }

    mergedAt = ghState.mergedAt ?? deps.now();
  } else if (task.branch) {
    // RCP-1.1: checked before the GitHub call — a task that was never
    // claimed/started can't qualify for the branch-fallback heal regardless
    // of what's found on GitHub, so no gh call should be spent finding out.
    if (!hasStarted(task)) {
      logStartedAtSkip(task, taskRepo);
      return;
    }

    const merged = await deps.ghListMergedPrsForBranch(taskRepo, task.branch);
    const first = merged[0];
    if (!first) return; // no merged PR found for this branch yet

    // BBR-1.1: a branch-only PR match can't tell which sibling's work a
    // shared branch's PR actually contains — on a bundle (>1 task sharing
    // this branch), skip the auto-heal entirely rather than guessing.
    // Single-task branches
    // (the original DSR-1.1 crash-recovery case) are unaffected.
    //
    // RSG-1.2: `listAllTasksForBranch` may resolve to `SCOPE_DEGRADED`
    // instead of a task list when the task-store couldn't confirm the true
    // sibling count (its own scope resolver failed, even after a retry) —
    // treat that identically to the >1-sibling skip above (same outcome:
    // don't guess), but log a message that names the real cause instead of
    // implying a confirmed count.
    const branchTasks = await deps.listAllTasksForBranch(taskRepo, task.branch);
    if (branchTasks === SCOPE_DEGRADED) {
      console.error(
        `[pr-state-reconciler] skipping branch-fallback merge heal for task ${task.id} — degraded scope resolution for ${taskRepo}#${task.branch} (sibling task count unknown, not a confirmed single-task branch), cannot determine which one PR #${first.number} belongs to`,
      );
      return;
    }
    if (branchTasks.length > 1) {
      console.error(
        `[pr-state-reconciler] skipping branch-fallback merge heal for task ${task.id} — ${branchTasks.length} tasks share branch ${taskRepo}#${task.branch}, cannot determine which one PR #${first.number} belongs to`,
      );
      return;
    }

    backfillPr = first.number;
    mergedAt = deps.now();
  } else {
    return; // neither path resolvable — nothing to do
  }

  await deps.updateTaskStatus(task.id, {
    status: "merged",
    ...(backfillPr !== undefined ? { pr: backfillPr } : {}),
    mergedAt,
  });
}

/**
 * Scan one batch of pr_open tasks (RCB-1.1 — see the module doc comment and
 * `fetchPrOpenTasksBatch`'s doc comment for the batch + rotating-cursor
 * scan's full rationale), resolve each linked PR (directly via task.pr, or
 * via the branch fallback), and PATCH the task to merged when GitHub
 * confirms the PR is actually merged. A single per-task failure is logged
 * and does not abort reconciliation of the rest of the batch — mirrors
 * reconcilePrState's own per-record error isolation above.
 */
export async function reconcilePrOpenTasks(
  deps: PrStateReconcilerDeps,
): Promise<void> {
  let tasks: PrOpenTaskRecord[];
  try {
    tasks = await fetchPrOpenTasksBatch(deps);
  } catch (err) {
    console.error(
      "[pr-state-reconciler] failed to list pr_open tasks:",
      err instanceof Error ? err.message : String(err),
    );
    return;
  }

  const scopedReposSet = new Set(deps.getScopedRepos());

  for (const task of tasks) {
    const taskRepo = resolveTaskRepo(deps, task);
    if (!taskRepo || !scopedReposSet.has(taskRepo)) continue; // out of scope — skip, zero gh calls

    await tryDeriveTaskPrLink(deps, task);
    try {
      await reconcilePrOpenTask(deps, task);
    } catch (err) {
      console.error(
        `[pr-state-reconciler] failed to reconcile pr_open task ${task.id}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
    await deps.delay(DEFAULT_RECONCILER_DELAY_MS);
  }
}

// ─── Core logic ───────────────────────────────────────────────────────────────

/**
 * Scan every repo's state:"open" PR records, compare each against live
 * GitHub state, and PATCH only the ones that disagree (GitHub shows
 * MERGED/CLOSED but the record still says "open"). A single per-PR gh
 * lookup failure is logged and does not abort reconciliation of the rest
 * of the batch. Then runs the pr_open-task reconciliation pass (DSR-1.1) so
 * agent/src/index.ts's single call site doesn't need to change.
 *
 * RCO-1.5: logs one end-of-pass summary line (evaluated/patched/
 * skippedClaimed/errored) via `logPassSummary` — additive only, does not
 * change any reconciliation decision or write. `skippedClaimed` is always 0
 * here (see `PassSummary`'s doc comment); included for schema consistency
 * with `reconcileReviewState()`'s two scans. Scoped to this function's own
 * PR-record scan only — `reconcilePrOpenTasks()` below has its own
 * pre-existing error handling and is out of scope for this summary line.
 */
export async function reconcilePrState(
  deps: PrStateReconcilerDeps,
): Promise<void> {
  const scopedReposSet = new Set(deps.getScopedRepos());
  const scopedRepos = deps
    .getRepos()
    .filter((repo) => scopedReposSet.has(repo));

  const summary = newPassSummary();

  for (const repo of scopedRepos) {
    let records: PrStateRecord[];
    try {
      records = await listAllOpenRecords(deps, repo);
    } catch (err) {
      console.error(
        `[pr-state-reconciler] failed to list open PRs for ${repo}:`,
        err instanceof Error ? err.message : String(err),
      );
      summary.errored += 1; // the failed list-call itself — would-be record count is unknown
      continue;
    }

    for (const record of records) {
      summary.evaluated += 1;
      try {
        const outcome = await reconcileRecord(deps, record);
        if (outcome === "patched") summary.patched += 1;
        else if (outcome === "closed-orphaned") summary.closedOrphaned += 1;
      } catch (err) {
        console.error(
          `[pr-state-reconciler] failed to reconcile ${repo}#${record.prNumber}:`,
          err instanceof Error ? err.message : String(err),
        );
        summary.errored += 1;
      }
      await deps.delay(DEFAULT_RECONCILER_DELAY_MS);
    }
  }

  logPassSummary("[pr-state-reconciler]", "pass", summary);

  for (const repo of scopedRepos) {
    try {
      await backfillMergeCounts(deps, repo);
    } catch (err) {
      console.error(
        `[pr-state-reconciler] merge-count backfill failed for ${repo}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  await runCiResultsPass(deps, scopedRepos);

  await runHumanFrictionPass(deps, scopedRepos);

  await reconcilePrOpenTasks(deps);

  await reconcileInProgressTasks(deps);
}

// ─── reconcileReviewState ───────────────────────────────────────────────────────
//
// reviewsAtHeadCommit/hasAnyReviewAtHead/classifyReviewState now live in
// check-helpers.ts (RVD-1.1) — promoted so check-review.ts's candidate
// selection can reuse the same live-review classification for its own
// identity-agnostic dedup, not just this file's async background reconcile
// pass. Imported above; see check-helpers.ts for the full doc comments.

/**
 * A record is "actively claimed" (skip it — never overwrite a live claim's
 * reviewState) when `claimedBy` is set AND its freshness timestamp
 * (`heartbeatAt`, falling back to `claimedAt` when null) is within the claim
 * TTL window of `clock.now()`. If `claimedBy` is null, or both timestamps
 * are null, the record is NOT actively claimed.
 */
function isActivelyClaimed(
  record: PrReviewStateRecord,
  clock: Clock,
  claimTtlMs: number,
): boolean {
  if (!record.claimedBy) return false;
  const freshnessTimestamp = record.heartbeatAt ?? record.claimedAt;
  if (!freshnessTimestamp) return false;
  const cutoff = clock.now().getTime() - claimTtlMs;
  return new Date(freshnessTimestamp).getTime() >= cutoff;
}

/**
 * List every record a paginated per-repo list-fn returns for a repo, paging
 * through the task-store's default 50-record page until a page returns
 * fewer than `limit` records. Shared pagination-until-partial-page loop for
 * both the reviewState:"pending" scan (`listPendingReviewRecords`) and the
 * reviewState:"posted" scan (`listPostedReviewRecords`, CHU-2.4) — the loop
 * body is identical, only the underlying dep function differs.
 */
async function listAllReviewRecords(
  deps: PrReviewStateReconcilerDeps,
  repo: string,
  listFn: (
    repo: string,
    limit: number,
    cursor: string | null,
  ) => Promise<CursorPage<PrReviewStateRecord>>,
): Promise<PrReviewStateRecord[]> {
  const limit = deps.pageLimit ?? DEFAULT_PAGE_LIMIT;
  const records: PrReviewStateRecord[] = [];
  let cursor: string | null = null;

  do {
    const page: CursorPage<PrReviewStateRecord> = await listFn(
      repo,
      limit,
      cursor,
    );
    records.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== null);

  return records;
}

/**
 * Reconcile a single reviewState:"pending" record against live GitHub
 * review data. Skips actively-claimed records without any GitHub call.
 * Issues a PATCH only when GitHub shows a terminal review at the PR's
 * current head commit — a genuine unaddressed finding, a stale-commit-only
 * review, or no review at all are all left completely untouched.
 *
 * RCO-1.5: returns "patched" | "no-op" | "skipped-claimed" (rather than
 * void) so the calling loop in `reconcileReviewState()` can tally outcomes
 * for its end-of-pass summary log — purely a reporting addition, does not
 * change which branch runs or what gets written.
 */
async function reconcileReviewStateRecord(
  deps: PrReviewStateReconcilerDeps,
  record: PrReviewStateRecord,
): Promise<"patched" | "no-op" | "skipped-claimed"> {
  // deps.claimTtlMs is NOT left unwired here: buildReviewStateProductionDeps
  // (below) reads process.env.SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS itself and
  // sets it on the returned deps object, so index.ts's bare
  // buildReviewStateReconcilerDeps({ ghGraphql }) call site still gets the
  // env var end-to-end — confirmed by this factory's own unit tests below.
  const claimTtlMs = deps.claimTtlMs ?? DEFAULT_CLAIM_TTL_MS;
  if (isActivelyClaimed(record, deps.clock, claimTtlMs))
    return "skipped-claimed"; // live claim — never overwrite

  const [org, repoName] = splitOrgRepo(record.repo);
  const reviewData = await deps.fetchPrReviews(org, repoName, record.prNumber);
  const newReviewState = classifyReviewState(reviewData);
  if (newReviewState === null) return "no-op"; // nothing terminal at head — no-op

  await deps.patchPrRecord(record.id, { reviewState: newReviewState });
  return "patched";
}

/**
 * Reconcile a single reviewState:"posted" record against live GitHub review
 * data (CHU-2.4 — the mirror-image direction of
 * `reconcileReviewStateRecord` above). Skips actively-claimed records
 * without any GitHub call, same as the pending-scan guard.
 *
 * Unlike the pending-scan reconciler, this does NOT use
 * `classifyReviewState()`'s return value directly — that function collapses
 * "nothing at head at all" and "a genuine finding exists at head" into the
 * same `null`, which is the right no-op for a *pending* record but wrong
 * for a *posted* one. Here the two cases must be told apart:
 *
 *   - NO review at all at the current head commit (confirmed live on
 *     app-vitals/shipwright#1814: a new commit landed one commit past every
 *     review on file) means the posted verdict is stale — PATCH back to
 *     "pending" so check-review.ts re-selects the PR for a fresh review.
 *   - Anything else (a genuine unresolved finding at head, a still-terminal
 *     review, or a still-approved review) leaves the record completely
 *     untouched — there's nothing to heal.
 *
 * RCO-1.5: returns "patched" | "no-op" | "skipped-claimed" (rather than
 * void) — see `reconcileReviewStateRecord`'s doc comment above for the same
 * rationale.
 */
async function reconcilePostedReviewStateRecord(
  deps: PrReviewStateReconcilerDeps,
  record: PrReviewStateRecord,
): Promise<"patched" | "no-op" | "skipped-claimed"> {
  const claimTtlMs = deps.claimTtlMs ?? DEFAULT_CLAIM_TTL_MS;
  if (isActivelyClaimed(record, deps.clock, claimTtlMs))
    return "skipped-claimed"; // live claim — never overwrite

  const [org, repoName] = splitOrgRepo(record.repo);
  const reviewData = await deps.fetchPrReviews(org, repoName, record.prNumber);
  if (hasAnyReviewAtHead(reviewData)) return "no-op"; // something at head (finding or terminal) — untouched

  await deps.patchPrRecord(record.id, { reviewState: "pending" });
  return "patched";
}

/**
 * Scan every repo's reviewState:"pending" PR records, compare each against
 * live GitHub review data, and PATCH only the ones that have gone terminal
 * at the current head commit (an out-of-band reviewer posted an APPROVED or
 * clean-approve-shaped/terminal review directly to GitHub). Then runs the
 * mirror-image reviewState:"posted" scan (CHU-2.4): a posted verdict whose
 * review(s) are no longer at the current head commit at all (a new commit
 * landed since the posted verdict, but nothing reset reviewState back to
 * pending) gets PATCHed back to "pending" so check-review.ts's dedup guard
 * (`commitSha === headRefOid && reviewState !== "pending" -> skip`) stops
 * trapping the PR out of every phase's candidate set. A single per-record
 * failure (claim check aside) is logged and does not abort reconciliation
 * of the rest of the batch, for either scan.
 *
 * RCO-1.5: each scan logs its OWN end-of-pass summary line (evaluated/
 * patched/skippedClaimed/errored) via `logPassSummary` — additive only, does
 * not change any reconciliation decision or write.
 */
export async function reconcileReviewState(
  deps: PrReviewStateReconcilerDeps,
): Promise<void> {
  // Computed once per reconcile pass (PSR-1.1) — never freshly inside the
  // page loop, so a single pass uses one consistent cutoff across all pages.
  // Deliberately only threaded into the pending-scan below —
  // listPostedReviewRecords (CHU-2.4's healing pass) must keep scanning
  // regardless of record age; see its dep-interface doc comment above.
  const updatedSince = computeUpdatedSinceCutoff(deps.clock.now().getTime());

  const scopedReposSet = new Set(deps.getScopedRepos());
  const scopedRepos = deps
    .getRepos()
    .filter((repo) => scopedReposSet.has(repo));

  const pendingSummary = newPassSummary();

  for (const repo of scopedRepos) {
    let records: PrReviewStateRecord[];
    try {
      records = await listAllReviewRecords(deps, repo, (r, limit, cursor) =>
        deps.listPendingReviewRecords(r, limit, cursor, updatedSince),
      );
    } catch (err) {
      console.error(
        `[pr-state-reconciler:review] failed to list pending-review PRs for ${repo}:`,
        err instanceof Error ? err.message : String(err),
      );
      pendingSummary.errored += 1; // the failed list-call itself — would-be record count is unknown
      continue;
    }

    for (const record of records) {
      pendingSummary.evaluated += 1;
      try {
        const outcome = await reconcileReviewStateRecord(deps, record);
        if (outcome === "patched") pendingSummary.patched += 1;
        else if (outcome === "skipped-claimed")
          pendingSummary.skippedClaimed += 1;
      } catch (err) {
        console.error(
          `[pr-state-reconciler:review] failed to reconcile ${repo}#${record.prNumber}:`,
          err instanceof Error ? err.message : String(err),
        );
        pendingSummary.errored += 1;
      }
      await deps.delay(DEFAULT_RECONCILER_DELAY_MS);
    }
  }

  logPassSummary(
    "[pr-state-reconciler:review]",
    "pending scan",
    pendingSummary,
  );

  const postedSummary = newPassSummary();

  for (const repo of scopedRepos) {
    let postedRecords: PrReviewStateRecord[];
    try {
      postedRecords = await listAllReviewRecords(
        deps,
        repo,
        deps.listPostedReviewRecords,
      );
    } catch (err) {
      console.error(
        `[pr-state-reconciler:review] failed to list posted-review PRs for ${repo}:`,
        err instanceof Error ? err.message : String(err),
      );
      postedSummary.errored += 1; // the failed list-call itself — would-be record count is unknown
      continue;
    }

    for (const record of postedRecords) {
      postedSummary.evaluated += 1;
      try {
        const outcome = await reconcilePostedReviewStateRecord(deps, record);
        if (outcome === "patched") postedSummary.patched += 1;
        else if (outcome === "skipped-claimed")
          postedSummary.skippedClaimed += 1;
      } catch (err) {
        console.error(
          `[pr-state-reconciler:review] failed to reconcile posted ${repo}#${record.prNumber}:`,
          err instanceof Error ? err.message : String(err),
        );
        postedSummary.errored += 1;
      }
      await deps.delay(DEFAULT_RECONCILER_DELAY_MS);
    }
  }

  logPassSummary("[pr-state-reconciler:review]", "posted scan", postedSummary);
}

// ─── Production deps ──────────────────────────────────────────────────────────

interface PrListResponseJson {
  prs: PrStateRecord[];
  nextCursor?: string | null;
}

interface PrReviewListResponseJson {
  prs: PrReviewStateRecord[];
  nextCursor?: string | null;
}

interface ReviewGraphqlResponse {
  data: {
    repository: {
      pullRequest: PrReviewData;
    };
  };
}

/** Shared PATCH-fetch helper for both production-deps factories in this file. */
function makePatchPrRecord(opts: {
  baseUrl: string;
  headers: Record<string, string>;
  doFetch: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}): (id: string, fields: Record<string, unknown>) => Promise<void> {
  const { baseUrl, headers, doFetch } = opts;
  return async (id: string, fields: Record<string, unknown>) => {
    const res = await doFetch(`${baseUrl}/prs/${id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify(fields),
    });
    if (!res.ok) {
      throw new Error(`task-store PATCH /prs/${id} → ${res.status}`);
    }
  };
}

/** GET /tasks response shape — mirrors createTaskStoreClient's own legacy-bare-array tolerance. */
interface TaskListResponseJson {
  tasks: PrOpenTaskRecord[];
  nextCursor?: string | null;
}

/**
 * Shared GET /tasks?status=<status>&limit=<limit>[&cursor=<cursor>][&updatedSince=<updatedSince>]
 * helper backing `listPrOpenTasks`. `limit`/`cursor` are passed straight
 * through, same as `listOpenPrRecords`'s own GET /prs helper, so the
 * module-level `fetchPrOpenTasksBatch` pagination loop above can page to
 * completion instead of only ever seeing the task-store's default first
 * page. `updatedSince` is optional and omitted from the querystring entirely
 * when not passed — the pr_open call site (this function's sole caller) never
 * passes it as of RCB-1.1, since that list is now scanned via a batch +
 * rotating-cursor sweep instead of a recency filter (see the module doc
 * comment's RCB-1.1 paragraph). Kept optional rather than dropped outright in
 * case a future status-scan callsite still wants recency filtering.
 */
function makeListTasksByStatus(opts: {
  baseUrl: string;
  headers: Record<string, string>;
  doFetch: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}): (
  status: string,
  limit: number,
  cursor: string | null,
  updatedSince?: string,
) => Promise<CursorPage<PrOpenTaskRecord>> {
  const { baseUrl, headers, doFetch } = opts;
  return async (
    status: string,
    limit: number,
    cursor: string | null,
    updatedSince?: string,
  ) => {
    const params = new URLSearchParams({
      status,
      limit: String(limit),
      ...(cursor !== null ? { cursor } : {}),
      ...(updatedSince !== undefined ? { updatedSince } : {}),
    });
    const res = await doFetch(`${baseUrl}/tasks?${params}`, { headers });
    if (!res.ok) {
      throw new Error(`task-store GET /tasks?${params} → ${res.status}`);
    }
    const data = (await res.json()) as unknown;
    // Same legacy-bare-array tolerance as createTaskStoreClient's query().
    if (Array.isArray(data)) {
      return { items: data as PrOpenTaskRecord[], nextCursor: null };
    }
    const parsed = data as TaskListResponseJson;
    return { items: parsed.tasks, nextCursor: parsed.nextCursor ?? null };
  };
}

/** A single GET /tasks?repo=&branch= page, plus RSG-1.1's scopeDegraded signal. */
interface TasksByBranchPage {
  tasks: PrOpenTaskRecord[];
  /**
   * Mirrors the task-store's own `scopeDegraded` response field (RSG-1.1) —
   * true only when the calling agent token's repo-scope resolver call
   * itself failed upstream, forcing this response's `tasks` (and the
   * agent-scope OR-union it depends on) to under-report. Defaults to
   * `false` for legacy bare-array responses (pre-RSG-1.1 fixtures/servers),
   * matching that field's own documented default semantics.
   */
  scopeDegraded: boolean;
  /** Opaque keyset cursor for the next page; null on the last page. */
  nextCursor: string | null;
}

/**
 * GET /tasks?repo=<repo>&branch=<branch>&limit=<limit>[&cursor=<cursor>] helper
 * for `listAllTasksForBranch` (BBR-1.1's bundle-mate guard) — same request
 * shape/response handling as `makeListTasksByStatus` above, but filtered by
 * repo+branch instead of status. `repo=` scoping mirrors
 * `listOpenPrRecords`'s own GET /prs helper; `branch=` mirrors
 * check-merge.ts's `createBundleCompleteQuery` (GET /tasks?branch=), the
 * existing "check every task on a branch individually" pattern this guard
 * follows.
 *
 * RSG-1.2: unlike `makeListTasksByStatus`, this returns the page alongside
 * the response's `scopeDegraded` flag (rather than just the task array) —
 * `listAllTasksForBranchImpl` below needs it to decide whether to retry.
 */
function makeListTasksByBranch(opts: {
  baseUrl: string;
  headers: Record<string, string>;
  doFetch: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}): (
  repo: string,
  branch: string,
  limit: number,
  cursor: string | null,
) => Promise<TasksByBranchPage> {
  const { baseUrl, headers, doFetch } = opts;
  return async (
    repo: string,
    branch: string,
    limit: number,
    cursor: string | null,
  ) => {
    const params = new URLSearchParams({
      repo,
      branch,
      limit: String(limit),
      ...(cursor !== null ? { cursor } : {}),
    });
    const res = await doFetch(`${baseUrl}/tasks?${params}`, { headers });
    if (!res.ok) {
      throw new Error(`task-store GET /tasks?${params} → ${res.status}`);
    }
    const data = (await res.json()) as unknown;
    // Same legacy-bare-array tolerance as createTaskStoreClient's query().
    if (Array.isArray(data)) {
      return {
        tasks: data as PrOpenTaskRecord[],
        scopeDegraded: false,
        nextCursor: null,
      };
    }
    const parsed = data as TaskListResponseJson & { scopeDegraded?: boolean };
    return {
      tasks: parsed.tasks,
      scopeDegraded: parsed.scopeDegraded ?? false,
      nextCursor: parsed.nextCursor ?? null,
    };
  };
}

/** GitHub's PR commits endpoint returns at most 250 commits: 3 pages of 100. */
const OPEN_COUNT_MAX_PAGES = 3;

/** Max 100-item pages read from a GitHub list endpoint per PR. */
const GH_LIST_MAX_PAGES = 20;

export function buildProductionDeps(opts: {
  ghJson: <T>(args: string[], owner: string) => Promise<T>;
  fetchFn?: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  getScopedRepos: () => string[];
  /**
   * Optional override for the resolved workspace root, normally derived from
   * WORKSPACE_PATH/AGENT_HOME via resolveWorkspacePath(). Exists so tests
   * that only care about other deps don't need AGENT_HOME/WORKSPACE_PATH set
   * in the ambient process.env — avoiding a shared-process test-isolation
   * hazard where another suite's temporary env mutation (e.g.
   * check-helpers.unit.test.ts's resolveWorkspacePath tests deleting
   * AGENT_HOME around their own assertions) could otherwise leak into these
   * tests since Bun runs all test files in one process. Defaults to
   * resolveWorkspacePath() when omitted, so production callers are
   * unaffected.
   */
  workspacePath?: string;
  /** Resolves the agent's GitHub login for an owner; defaults to the real `getCurrentUser`. Injected by tests. */
  getCurrentUser?: (owner: string) => Promise<string>;
}): PrStateReconcilerDeps {
  const workspacePath = opts.workspacePath ?? resolveWorkspacePath();
  const { ghJson } = opts;
  const resolveCurrentUser = opts.getCurrentUser ?? getCurrentUser;

  const taskStoreUrl = (process.env.SHIPWRIGHT_TASK_STORE_URL ?? "").trim();
  const taskStoreToken = (process.env.SHIPWRIGHT_TASK_STORE_TOKEN ?? "").trim();
  const baseUrl = taskStoreUrl.replace(/\/$/, "");
  const headers = {
    Authorization: `Bearer ${taskStoreToken}`,
    "Content-Type": "application/json",
  };
  const doFetch = opts.fetchFn ?? fetch;
  const listTasksByStatus = makeListTasksByStatus({
    baseUrl,
    headers,
    doFetch,
  });
  const listTasksByBranch = makeListTasksByBranch({
    baseUrl,
    headers,
    doFetch,
  });

  /**
   * Page a single repo+branch query to completion (BBR-1.1) — same loop
   * shape as `listAllOpenRecords` elsewhere in this file, but over
   * `listTasksByBranch`. Used by `listAllTasksForBranch`
   * below so a bundle branch with more task-store records than one page
   * still yields its true sibling count instead of silently truncating.
   *
   * RSG-1.2: the *first* page's `scopeDegraded` flag gates a single bounded
   * retry of that same first page before any further pagination happens —
   * a degraded response means the task-store's own agent-scope OR-union was
   * starved by a resolver failure, so continuing to page a response that
   * may already be under-counted would just compound the problem. If the
   * retried first page is STILL degraded, the true count is unknowable and
   * this resolves to `SCOPE_DEGRADED` without ever paging further. A
   * non-degraded first page (0, 1, or N tasks) proceeds exactly as before —
   * no retry, no delay call, identical to pre-RSG-1.2 behavior.
   *
   * Reads `deps.delay` (via the `deps` closure below, populated once
   * `buildProductionDeps` assembles its return object) rather than a
   * separately-captured delay function, so a caller that reassigns
   * `deps.delay` post-construction (this file's own tests do exactly that,
   * to inject a no-op/spy) transparently governs this retry's pause too —
   * there is only ever one "the delay dep" for a given deps object.
   */
  const listAllTasksForBranchImpl = async (
    repo: string,
    branch: string,
  ): Promise<PrOpenTaskRecord[] | typeof SCOPE_DEGRADED> => {
    const limit = DEFAULT_PAGE_LIMIT;

    let firstPage = await listTasksByBranch(repo, branch, limit, null);
    if (firstPage.scopeDegraded) {
      await deps.delay(SCOPE_DEGRADED_RETRY_DELAY_MS);
      firstPage = await listTasksByBranch(repo, branch, limit, null);
      if (firstPage.scopeDegraded) {
        return SCOPE_DEGRADED;
      }
    }

    const tasks: PrOpenTaskRecord[] = [...firstPage.tasks];
    let cursor = firstPage.nextCursor;
    while (cursor !== null) {
      const page: TasksByBranchPage = await listTasksByBranch(
        repo,
        branch,
        limit,
        cursor,
      );
      tasks.push(...page.tasks);
      cursor = page.nextCursor;
    }

    return tasks;
  };

  // RSG-1.2: assembled as a named `const` (rather than a bare `return {...}`)
  // so `listAllTasksForBranchImpl` above can close over `deps.delay` by
  // reference — see its doc comment for why that matters for post-construction
  // test overrides of the delay dep.
  const ciEnabled =
    (process.env.SHIPWRIGHT_AGENT_PR_CI_RESULTS_ENABLED ?? "")
      .trim()
      .toLowerCase() !== "false";
  const ciIntervalRaw = process.env.SHIPWRIGHT_AGENT_PR_CI_RESULTS_INTERVAL_MS;
  const ciIntervalMs =
    ciIntervalRaw !== undefined && ciIntervalRaw.trim() !== ""
      ? Number(ciIntervalRaw)
      : undefined;

  const humanFrictionEnabled =
    (process.env.SHIPWRIGHT_AGENT_PR_HUMAN_FRICTION_ENABLED ?? "")
      .trim()
      .toLowerCase() !== "false";

  /** Page a GitHub list endpoint (100 per page, capped) into one array. */
  const ghListAll = async <T>(repo: string, path: string): Promise<T[]> => {
    const all: T[] = [];
    for (let page = 1; page <= GH_LIST_MAX_PAGES; page++) {
      const items = await ghJson<T[]>(
        ["api", `${path}?per_page=100&page=${page}`],
        ownerOfRepo(repo),
      );
      all.push(...items);
      if (items.length < 100) break;
    }
    return all;
  };

  // The agent's login is stable per owner within a process; cache successes so
  // a tick over many PRs makes one GraphQL call per owner. Failures are not cached.
  const currentUserByOwner = new Map<string, string>();
  const cachedCurrentUser = async (owner: string): Promise<string> => {
    const hit = currentUserByOwner.get(owner);
    if (hit) return hit;
    const login = await resolveCurrentUser(owner);
    currentUserByOwner.set(owner, login);
    return login;
  };

  const deps: PrStateReconcilerDeps = {
    reviewPassIds: {
      getCurrentUser: cachedCurrentUser,
      listPasses: async (prId) => {
        const res = await doFetch(`${baseUrl}/prs/${prId}/review-passes`, {
          headers,
        });
        if (!res.ok) {
          throw new Error(
            `task-store GET /prs/${prId}/review-passes → ${res.status}`,
          );
        }
        const data = (await res.json()) as {
          passes: Array<{ passKey: string; githubReviewId?: string | null }>;
        };
        return data.passes;
      },
      ghListReviews: (repo, prNumber) =>
        ghListAll<FrictionReview>(
          repo,
          `repos/${repo}/pulls/${prNumber}/reviews`,
        ),
      putGithubReviewId: async (prId, passKey, reviewId) => {
        const res = await doFetch(
          `${baseUrl}/prs/${prId}/review-passes/${encodeURIComponent(passKey)}/github-review-id`,
          {
            method: "PUT",
            headers,
            body: JSON.stringify({ githubReviewId: reviewId }),
          },
        );
        if (!res.ok) {
          throw new Error(
            `task-store PUT github-review-id ${passKey} → ${res.status}`,
          );
        }
      },
    },
    humanFriction: {
      enabled: humanFrictionEnabled,
      getCurrentUser: cachedCurrentUser,
      listMergedPrs: async (repo, limit, cursor, updatedSince) => {
        const params = new URLSearchParams({
          repo,
          state: "merged",
          limit: String(limit),
          fields: "id,repo,prNumber,mergedAt,humanFrictionRecordedAt",
          updatedSince,
          ...(cursor !== null ? { cursor } : {}),
        });
        const res = await doFetch(`${baseUrl}/prs?${params}`, { headers });
        if (!res.ok) {
          throw new Error(`task-store GET /prs?${params} → ${res.status}`);
        }
        const data = (await res.json()) as {
          prs: HumanFrictionPrRecord[];
          nextCursor?: string | null;
        };
        return { items: data.prs, nextCursor: data.nextCursor ?? null };
      },
      ghListReviews: (repo, prNumber) =>
        ghListAll<FrictionReview>(
          repo,
          `repos/${repo}/pulls/${prNumber}/reviews`,
        ),
      ghListReviewComments: (repo, prNumber) =>
        ghListAll<FrictionComment>(
          repo,
          `repos/${repo}/pulls/${prNumber}/comments`,
        ),
      getRecordedIds: async (prId) => {
        const res = await doFetch(`${baseUrl}/prs/${prId}/review-passes`, {
          headers,
        });
        if (!res.ok) {
          throw new Error(
            `task-store GET /prs/${prId}/review-passes → ${res.status}`,
          );
        }
        const data = (await res.json()) as {
          passes: Array<{
            githubReviewId?: string | null;
            findings?: Array<{ commentId?: string | null }>;
          }>;
        };
        const reviewIds = new Set<string>();
        const commentIds = new Set<string>();
        for (const pass of data.passes) {
          if (pass.githubReviewId) reviewIds.add(pass.githubReviewId);
          for (const f of pass.findings ?? []) {
            if (f.commentId) commentIds.add(f.commentId);
          }
        }
        return { reviewIds, commentIds };
      },
    },
    ci: {
      enabled: ciEnabled,
      intervalMs: ciIntervalMs,
      listUncheckedMergedPrs: async (repo, limit, cursor, updatedSince) => {
        const params = new URLSearchParams({
          repo,
          state: "merged",
          ciChecked: "false",
          limit: String(limit),
          fields: "id,repo,prNumber,mergedAt",
          updatedSince,
          ...(cursor !== null ? { cursor } : {}),
        });
        const res = await doFetch(`${baseUrl}/prs?${params}`, { headers });
        if (!res.ok) {
          throw new Error(`task-store GET /prs?${params} → ${res.status}`);
        }
        const data = (await res.json()) as {
          prs: CiPrRecord[];
          nextCursor?: string | null;
        };
        return { items: data.prs, nextCursor: data.nextCursor ?? null };
      },
      ghPrShas: async (repo, prNumber) => {
        const pr = await ghJson<{
          head: { sha: string };
          merge_commit_sha: string | null;
        }>(["api", `repos/${repo}/pulls/${prNumber}`], ownerOfRepo(repo));
        return { headSha: pr.head.sha, mergeSha: pr.merge_commit_sha };
      },
      ghListRuns: async (repo, sha) => {
        const data = await ghJson<{ workflow_runs: GhWorkflowRun[] }>(
          ["api", `repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`],
          ownerOfRepo(repo),
        );
        return data.workflow_runs;
      },
      ghRunAttemptConclusion: async (repo, runId, attempt) => {
        const data = await ghJson<{
          status: string;
          conclusion: string | null;
        }>(
          ["api", `repos/${repo}/actions/runs/${runId}/attempts/${attempt}`],
          ownerOfRepo(repo),
        );
        return data.status === "completed" ? data.conclusion : null;
      },
    },
    getRepos: () => resolveAllRepos(workspacePath),
    getScopedRepos: opts.getScopedRepos,
    listOpenPrRecords: async (
      repo: string,
      limit: number,
      cursor: string | null,
      updatedSince?: string,
    ) => {
      const params = new URLSearchParams({
        repo,
        state: "open",
        limit: String(limit),
        ...(cursor !== null ? { cursor } : {}),
        ...(updatedSince !== undefined ? { updatedSince } : {}),
      });
      const res = await doFetch(`${baseUrl}/prs?${params}`, { headers });
      if (!res.ok) {
        throw new Error(`task-store GET /prs?${params} → ${res.status}`);
      }
      const data = (await res.json()) as PrListResponseJson;
      return { items: data.prs, nextCursor: data.nextCursor ?? null };
    },
    patchPrRecord: makePatchPrRecord({ baseUrl, headers, doFetch }),
    listMergedPrRecords: async (
      repo: string,
      limit: number,
      cursor: string | null,
      updatedSince: string,
    ) => {
      const params = new URLSearchParams({
        repo,
        state: "merged",
        limit: String(limit),
        fields: "id,repo,prNumber,state,commitsAtMerge,commitsAtOpen,origin",
        updatedSince,
        ...(cursor !== null ? { cursor } : {}),
      });
      const res = await doFetch(`${baseUrl}/prs?${params}`, { headers });
      if (!res.ok) {
        throw new Error(`task-store GET /prs?${params} → ${res.status}`);
      }
      const data = (await res.json()) as PrListResponseJson;
      return { items: data.prs, nextCursor: data.nextCursor ?? null };
    },
    ghPrCommitCount: async (repo: string, prNumber: number) => {
      const pr = await ghJson<{ commits: number }>(
        ["api", `repos/${repo}/pulls/${prNumber}`],
        ownerOfRepo(repo),
      );
      return pr.commits;
    },
    ghPrOpenCommitCount: async (repo: string, prNumber: number) => {
      const owner = ownerOfRepo(repo);
      const pr = await ghJson<{ created_at: string }>(
        ["api", `repos/${repo}/pulls/${prNumber}`],
        owner,
      );
      const createdMs = Date.parse(pr.created_at);
      if (Number.isNaN(createdMs)) {
        throw new Error(`no created_at for ${repo}#${prNumber}`);
      }
      let count = 0;
      for (let page = 1; page <= OPEN_COUNT_MAX_PAGES; page++) {
        const commits = await ghJson<
          Array<{ commit: { committer: { date: string } | null } }>
        >(
          [
            "api",
            `repos/${repo}/pulls/${prNumber}/commits?per_page=100&page=${page}`,
          ],
          owner,
        );
        for (const c of commits) {
          const d = Date.parse(c.commit.committer?.date ?? "");
          if (!Number.isNaN(d) && d <= createdMs) count += 1;
        }
        if (commits.length < 100) break;
      }
      return { count };
    },
    ghViewPr: async (repo: string, prNumber: number) => {
      return await ghJson<GhPrView>(
        [
          "pr",
          "view",
          String(prNumber),
          "--repo",
          repo,
          "--json",
          "state,mergedAt,createdAt",
        ],
        ownerOfRepo(repo),
      );
    },
    listPrOpenTasks: (limit: number, cursor: string | null) =>
      listTasksByStatus("pr_open", limit, cursor),
    listInProgressTasks: (limit: number, cursor: string | null) =>
      listTasksByStatus("in_progress", limit, cursor),
    ghListOpenPrsForBranch: async (repo: string, branch: string) => {
      return await ghJson<Array<{ number: number; createdAt: string }>>(
        [
          "pr",
          "list",
          "--head",
          branch,
          "--state",
          "open",
          "--repo",
          repo,
          "--json",
          "number,createdAt",
        ],
        ownerOfRepo(repo),
      );
    },
    updateTaskStatus: async (id: string, fields: Record<string, unknown>) => {
      const res = await doFetch(`${baseUrl}/tasks/${id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify(fields),
      });
      if (!res.ok) {
        throw new Error(`task-store PATCH /tasks/${id} → ${res.status}`);
      }
    },
    ghListMergedPrsForBranch: async (repo: string, branch: string) => {
      return await ghJson<Array<{ number: number }>>(
        [
          "pr",
          "list",
          "--head",
          branch,
          "--state",
          "merged",
          "--repo",
          repo,
          "--json",
          "number",
        ],
        ownerOfRepo(repo),
      );
    },
    listAllTasksForBranch: listAllTasksForBranchImpl,
    now: () => new Date().toISOString(),
    delay: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
  };

  return deps;
}

/**
 * Production deps for `reconcileReviewState()`. Kept as a distinctly-named
 * factory (not a `buildProductionDeps` overload) since its query shape
 * (`state=open&reviewState=pending`) and GitHub call (GraphQL review fetch)
 * are unrelated to `reconcilePrState()`'s (`state=open` list + `gh pr view`).
 */
export function buildReviewStateProductionDeps(opts: {
  ghGraphql: <T>(
    query: string,
    owner: string,
    opts?: { baseDelayMs?: number },
  ) => Promise<T>;
  fetchFn?: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  clock?: Clock;
  getScopedRepos: () => string[];
  /**
   * Optional override for the resolved workspace root, normally derived from
   * WORKSPACE_PATH/AGENT_HOME via resolveWorkspacePath(). Exists so tests
   * that only care about other deps don't need AGENT_HOME/WORKSPACE_PATH set
   * in the ambient process.env — avoiding a shared-process test-isolation
   * hazard where another suite's temporary env mutation (e.g.
   * check-helpers.unit.test.ts's resolveWorkspacePath tests deleting
   * AGENT_HOME around their own assertions) could otherwise leak into these
   * tests since Bun runs all test files in one process. Defaults to
   * resolveWorkspacePath() when omitted, so production callers are
   * unaffected.
   */
  workspacePath?: string;
}): PrReviewStateReconcilerDeps {
  const workspacePath = opts.workspacePath ?? resolveWorkspacePath();
  const { ghGraphql } = opts;

  const taskStoreUrl = (process.env.SHIPWRIGHT_TASK_STORE_URL ?? "").trim();
  const taskStoreToken = (process.env.SHIPWRIGHT_TASK_STORE_TOKEN ?? "").trim();
  const baseUrl = taskStoreUrl.replace(/\/$/, "");
  const headers = {
    Authorization: `Bearer ${taskStoreToken}`,
    "Content-Type": "application/json",
  };
  const doFetch = opts.fetchFn ?? fetch;

  /**
   * Shared GET
   * /prs?repo=<repo>&state=open&reviewState=<reviewState>[&updatedSince=<updatedSince>]
   * helper for both the pending scan and the posted scan (CHU-2.4) —
   * identical request shape, only the `reviewState` query value differs (and,
   * as of PSR-1.1, whether `updatedSince` is included at all: the pending
   * scan passes it through from its caller, the posted scan never does — see
   * `PrReviewStateReconcilerDeps.listPendingReviewRecords`'s doc comment for
   * why CHU-2.4's healing pass must not be recency-filtered).
   */
  const listReviewRecordsByState = (
    reviewState: "pending" | "posted",
  ): ((
    repo: string,
    limit: number,
    cursor: string | null,
    updatedSince?: string,
  ) => Promise<CursorPage<PrReviewStateRecord>>) => {
    return async (
      repo: string,
      limit: number,
      cursor: string | null,
      updatedSince?: string,
    ) => {
      const params = new URLSearchParams({
        repo,
        state: "open",
        reviewState,
        limit: String(limit),
        ...(cursor !== null ? { cursor } : {}),
        ...(updatedSince !== undefined ? { updatedSince } : {}),
      });
      const res = await doFetch(`${baseUrl}/prs?${params}`, { headers });
      if (!res.ok) {
        throw new Error(`task-store GET /prs?${params} → ${res.status}`);
      }
      const data = (await res.json()) as PrReviewListResponseJson;
      return { items: data.prs, nextCursor: data.nextCursor ?? null };
    };
  };

  return {
    getRepos: () => resolveAllRepos(workspacePath),
    getScopedRepos: opts.getScopedRepos,
    clock: opts.clock ?? SystemClock(),
    claimTtlMs: Number(
      process.env.SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS ?? DEFAULT_CLAIM_TTL_MS,
    ),
    listPendingReviewRecords: listReviewRecordsByState("pending"),
    listPostedReviewRecords: listReviewRecordsByState("posted"),
    patchPrRecord: makePatchPrRecord({ baseUrl, headers, doFetch }),
    fetchPrReviews: async (org: string, repo: string, pr: number) => {
      const query = `{
  repository(owner: "${org}", name: "${repo}") {
    pullRequest(number: ${pr}) {
      headRefOid
      reviews(first: 50) {
        nodes {
          author { login }
          state
          submittedAt
          commit { oid }
          body
        }
      }
      reviewThreads(first: 100) {
        nodes {
          isResolved
          comments(first: 1) {
            nodes {
              author { login }
              body
            }
          }
        }
      }
      comments(last: 50) {
        nodes {
          author { login }
          body
          createdAt
        }
      }
    }
  }
}`;
      const response = await ghGraphql<ReviewGraphqlResponse>(query, org);
      return response.data.repository.pullRequest;
    },
    delay: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}
