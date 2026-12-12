/**
 * agent/src/coding/check-patch.ts
 *
 * Native, directly-importable equivalent of
 * plugins/shipwright/scripts/check-patch.ts — candidate provider for the
 * patch phase.
 *
 * Unlike the plugin script (a boolean gate that exits 0/1 for a cron
 * precheck), this function collects and returns the FULL SET of own open PRs
 * with unaddressed review findings, failing CI, or a real merge conflict as
 * WorkPrCandidate[], tagged phase: "patch". It does not early-return after
 * the first match — the selector needs the whole candidate set to pick the
 * globally-oldest ready item.
 *
 * Does NOT read state/reviews.json — all data comes from GitHub directly. The
 * task-store /prs record is consulted for qualification — a record with
 * claimedBy set means another agent currently holds the claim on this PR and
 * it is excluded (see the explicit claimedBy check below, mirroring
 * check-review.ts). age is populated from the linked task's createdAt (via
 * queryTaskStatus, LPF-3.2), falling back to the PR's GitHub createdAt when
 * no task is linked or the lookup fails — readyForPatchAt is a necessarily-
 * recent phase-readiness stamp, not the work item's true origination age,
 * and is no longer used for age sourcing (it remains in PrRecord solely for
 * queryPrRecord's other historical callers). Unlike check-merge.ts's
 * queryTaskStatus usage, a lookup failure here is NOT gating — it is only
 * ever consumed for its createdAt field, so a thrown error just falls back
 * to pr.createdAt rather than disqualifying the PR.
 */

import { agentReposRef } from "@app-vitals/agent-runtime/agent-repos-ref";
import {
  ciRef,
  hasUnaddressedFindings,
  isAddressedByAuthorReply,
  isRejectedByPatchLedger,
  isSelfCleanApprove,
} from "../../../plugins/shipwright/scripts/compute-unaddressed-findings.ts";
import { isCiGreen } from "../../../plugins/shipwright/scripts/is-ci-green.ts";
import type { CommitInfo, LinkedTaskInfo } from "./check-helpers.ts";
import {
  candidateId,
  clearStaleSkipBlock,
  createBundleCompleteQuery,
  createPrRecordQuery,
  createPrSkipResetter,
  createTaskStatusQuery,
  formatTaskBlockedReason,
  hasSelfApproveReview,
  isMergeOnlyUpdate,
  isPrRecordBlockedForDispatch,
  isTaskBlockedForDispatch,
  mapReposTolerant,
  ownerOfRepo,
  readAllowSelfReview,
  resolveAllRepos,
  resolveWorkspacePath,
  splitOrgRepo,
} from "./check-helpers.ts";
import {
  type PatchAuthorAllowlistRef,
  patchAuthorAllowlistRef,
} from "./patch-author-allowlist-ref.ts";
import type { WorkPrCandidate } from "./work-selector.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface OwnPr {
  number: number;
  title: string;
  headRefName: string;
  headRefOid: string;
  repo: string;
  createdAt?: string;
  /**
   * The PR's actual author login (DBR-1.4). Populated by
   * `listAllowlistedOpenPrs` from the allowlisted `login` it queried with;
   * deliberately left undefined by `listOwnOpenPrs`, whose PRs are by
   * definition authored by the authenticated user, so `currentUser` is already
   * the correct author there. Consumed by `getPatchCandidates` to thread a
   * real `prAuthor` into the review-findings checks — without it,
   * `isAddressedByAuthorReply`/`isThreadAddressedByAuthorReply` would compare
   * an allowlisted PR's replies against the agent's own login (RAS-1.1's
   * `prAuthor ?? currentUser` default), never recognizing a genuine author
   * reply and never releasing the PR from patch candidacy.
   */
  author?: string;
}

export interface ReviewNode {
  author: { login: string };
  state: string;
  submittedAt: string;
  commit: { oid: string };
  body: string;
}

export interface ReviewThread {
  /** Thread node id + comment count form the PHS-1.2 ledger ref. */
  id?: string;
  isResolved: boolean;
  comments: {
    totalCount?: number;
    nodes: Array<{
      author: { login: string };
      body: string;
      /**
       * Optional (RVG-2.1): only check-review.ts's fetchPrReviews query
       * requests createdAt on thread comments (needed to detect a fresh
       * author reply posted inline on a review thread). check-patch.ts's and
       * pr-state-reconciler.ts's own queries don't request it and don't read
       * thread-comment authorship/freshness — left undefined there, which
       * is fine since neither consumer touches this field.
       */
      createdAt?: string;
    }>;
  };
}

export interface IssueCommentNode {
  author: { login: string };
  body: string;
  createdAt: string;
}

export interface PrReviewData {
  headRefOid: string;
  reviews: { nodes: ReviewNode[] };
  reviewThreads: { nodes: ReviewThread[] };
  comments: { nodes: IssueCommentNode[] };
  /**
   * Task-store ledger findings (PFL-5.3), threaded in from the PR record
   * already fetched via queryPrRecord — fetchPrReviews's GraphQL query has
   * no ledger access of its own. Optional/undefined when no record exists
   * yet or the query failed; hasUnaddressedFindings/hasMergeOnlyStaleFindings
   * both default an absent value to `[]`.
   */
  findings?: PrFinding[];
  /**
   * The PR's actual author login (RAS-1.1), mirroring the identical optional
   * field on compute-unaddressed-findings.ts's own PrReviewData. Absent for
   * self-authored PRs, where `currentUser` IS the author — both
   * `hasUnaddressedFindings` and `hasMergeOnlyStaleFindings` resolve it as
   * `data.prAuthor ?? currentUser`. Populated by `getPatchCandidates` from
   * `OwnPr.author` for allowlisted (non-self) PRs (DBR-1.4), which broke the
   * "patch only ever acts on the authenticated user's own open PRs"
   * precondition that default relied on.
   */
  prAuthor?: string;
}

export interface CiCheckStatus {
  hasFailing: boolean;
  /**
   * True when this PR's latest run for some workflow is `cancelled`, with no
   * newer run for that same workflow since (PCC-1.1) — e.g. a job that hit
   * `timeout-minutes` and was reported by GitHub's API as `cancelled` rather
   * than `timed_out`. Distinct from `hasFailing` — not mutually exclusive
   * with it, since a different workflow can genuinely fail at the same time.
   * A PR qualifying solely through this field is still a valid patch
   * candidate (see getPatchCandidates below) so patch.md's rerun-first
   * branch (Step 6b.8) gets a chance to resolve it before ever escalating to
   * the CI-fix subagent.
   *
   * Optional (defaults to false when absent) so existing fixtures/deps that
   * predate PCC-1.1 and only ever set `hasFailing` keep compiling and
   * behaving exactly as before — this field is purely additive.
   */
  hasCancelled?: boolean;
  /**
   * True when every workflow's latest run on the head is green (shared
   * isCiGreen semantics, so in-flight runs are NOT green). Optional: absent
   * falls back to `!hasFailing && !hasCancelled`. Consumed only by the
   * BEHIND-readiness gate (SBU-1.2).
   */
  isGreen?: boolean;
  /**
   * The `id` of the qualifying cancelled run (needed for `gh run rerun
   * {run_id}` in patch.md's Step 6b.8), when `hasCancelled` is true. When
   * multiple workflows qualify, the highest `run_number` wins — arbitrary
   * but deterministic, since patch.md only needs one run id to attempt a
   * rerun. `undefined` when `hasCancelled` is false.
   */
  cancelledRunId?: number;
  /**
   * patch.md Step 6b's `ciFailureSignature` — failing job names, sorted and
   * comma-joined (SLS-2.1). Used with the head SHA to build the `ci:` ledger
   * ref (see ciRef). Absent/empty when unknown or cancelled-only, in which
   * case the ref is `ci:{headSha}:`.
   */
  ciFailureSignature?: string;
}

export interface MergeStatusInfo {
  isDirty: boolean;
  /** mergeStateStatus === "BEHIND" (SBU-1.2); false when unreadable, like isDirty. */
  isBehind?: boolean;
  /** GitHub's PR reviewDecision — feeds the BEHIND-readiness approval check. */
  reviewDecision?: string | null;
}

/**
 * Minimal local mirror of task-store's PrFinding shape
 * (task-store/src/openapi-schemas.ts) — mirrors check-review.ts's identical
 * local mirror type (PFL-3.1) rather than importing it, since agent/src has
 * no dependency on the task-store package.
 */
export interface PrFinding {
  id: string;
  prRecordId: string;
  ref: string;
  disposition: "resolved" | "superseded" | "rejected";
  source: "review" | "patch";
  evidence: string;
  at: string;
  createdAt: string;
}

export interface PrRecord {
  id?: string;
  readyForPatchAt?: string | null;
  claimedBy?: string | null;
  blocked?: boolean | null;
  /** Skip auto-block state (PSL-3.1), consulted by clearStaleSkipBlock (PSL-3.2). */
  blockedReason?: string | null;
  blockedHeadSha?: string | null;
  blockedReviewId?: string | null;
  /**
   * Ledger findings for this PR (PFL-1.2's POST /prs/:id/findings). Already
   * present on the task-store /prs record returned by queryPrRecord below —
   * only newly declared here (PFL-5.3) so this file's local PrRecord
   * interface carries it through, mirroring check-review.ts's identical
   * field. Without this, `isResolvedByLedger` (PFL-3.2) is dead code at this
   * call site: hasUnaddressedFindings would never see any ledger entries
   * regardless of what's actually in the task store.
   */
  findings?: PrFinding[];
}

export interface CheckPatchDeps {
  listOwnOpenPrs: (repo: string) => Promise<OwnPr[]>;
  /**
   * Open PRs authored by any login in patchAuthorAllowlistRef (DBR-1.4).
   * Contrast with check-review.ts's isAuthorAllowed: review's allowlist is a
   * FILTER applied to an already-broad candidate pool (fail-open — empty
   * allowlist means unfiltered). Patch's allowlist is instead an ADDITIVE
   * SOURCE — it contributes MORE candidates on top of the existing
   * self-authored-only list from listOwnOpenPrs, merged and deduplicated by
   * (repo, PR number) in getPatchCandidates below. Optional, and expected to
   * return [] (or simply not be called) when the allowlist is empty, so
   * pre-DBR-1.4 self-authored-only behavior is preserved exactly by default —
   * unlike review, there is no fail-open here: an empty patch allowlist means
   * self-authored-only, not "allow everyone."
   */
  listAllowlistedOpenPrs?: (repo: string) => Promise<OwnPr[]>;
  fetchPrReviews: (
    org: string,
    repo: string,
    pr: number,
  ) => Promise<PrReviewData>;
  fetchCiStatus: (
    org: string,
    repo: string,
    pr: number,
    sha: string,
  ) => Promise<CiCheckStatus>;
  fetchMergeStatus: (
    org: string,
    repo: string,
    pr: number,
  ) => Promise<MergeStatusInfo>;
  listPrCommits: (prNumber: number, repo?: string) => Promise<CommitInfo[]>;
  getCurrentUser: (owner: string) => Promise<string>;
  /**
   * Whether the agent may count its own clean-APPROVE review as approval of
   * its own PR (same policy check-merge.ts uses). Optional; absent = false.
   */
  isSelfReviewAllowed?: () => Promise<boolean>;
  /**
   * Task-store PR record lookup, used both to gate qualification (a record
   * with claimedBy set means another agent currently holds the claim on this
   * PR — see the explicit claimedBy check below, mirroring check-review.ts)
   * and to source the age field (readyForPatchAt) when present. Queried
   * WITHOUT `ready=true` so a `null` result unambiguously means "no record
   * exists yet" (e.g. review skipped claim() for a self-authored PR under
   * allow_self_review: false) rather than conflating it with "claimed" — the
   * task-store's `ready=true` filter maps to `claimedBy IS NULL` server-side,
   * which would collapse both cases into the same empty result.
   */
  queryPrRecord?: (repo: string, prNumber: number) => Promise<PrRecord | null>;
  /**
   * POST /prs/:id/skip/reset, used to auto-clear a stale skip-count block
   * (PSL-3.2). Must throw on failure so the block stays in place.
   */
  resetSkip?: (prRecordId: string) => Promise<void>;
  /**
   * Returns the agent's currently configured repo scope (org/repo strings).
   * Called at the top of every getPatchCandidates() invocation — not once at
   * deps-build time — so a repo present in the local clone list (and
   * therefore returned by listOwnOpenPrs) but absent from this call's result
   * is excluded from candidates, and a later scope change is picked up on the
   * very next call.
   */
  getScopedRepos: () => string[];
  // Task status lookup for the linked task (if any), used PURELY to source
  // the age field via its createdAt — unlike check-merge.ts, this is never
  // used as a gating/disqualifying check here. A thrown error is treated the
  // same as "no linked task" (age falls back to pr.createdAt); it must not
  // disqualify an otherwise-eligible PR from patch candidacy.
  queryTaskStatus?: (
    repo: string,
    prNumber: number,
  ) => Promise<LinkedTaskInfo | null>;
  /**
   * Bundle completeness gate: returns false if any bundle-mate task on the branch
   * is still pending/in_progress/blocked. PR is skipped when it returns false.
   */
  isBundleComplete?: (
    branch: string,
    repo: string,
    prNumber?: number,
  ) => Promise<boolean>;
}

// ─── CI status (dedup stale reruns — CPC-1.1, PCC-1.1) ────────────────────────

/**
 * Reduces a list of Actions API run entries to the latest run per workflow
 * (highest run_number per workflow_id).
 *
 * The GitHub Actions API returns one entry per *run*, not per workflow — a
 * rerun of a failed/cancelled workflow appears as an additional entry with
 * the same workflow_id and a higher run_number, alongside the original
 * entry. Evaluating every historical run at a SHA (rather than just the
 * latest per workflow) produces a false positive when an older run
 * failed/was cancelled but a newer rerun succeeded. This mirrors how `gh pr
 * checks` already reports only the latest run per check. Shared by both
 * `hasFailingCi` and `findCancelledRuns` below so the dedup semantics never
 * drift between the two checks.
 */
function latestRunPerWorkflow<
  T extends { workflow_id: number; run_number: number },
>(runs: T[]): T[] {
  const latestByWorkflow = new Map<number, T>();
  for (const run of runs) {
    const current = latestByWorkflow.get(run.workflow_id);
    if (!current || run.run_number > current.run_number) {
      latestByWorkflow.set(run.workflow_id, run);
    }
  }
  return [...latestByWorkflow.values()];
}

/**
 * Returns true if any workflow's latest run (highest run_number per
 * workflow_id) failed or timed out.
 */
export function hasFailingCi(
  runs: {
    workflow_id: number;
    run_number: number;
    conclusion: string | null;
  }[],
): boolean {
  return latestRunPerWorkflow(runs).some(
    (r) => r.conclusion === "failure" || r.conclusion === "timed_out",
  );
}

/**
 * Returns the qualifying run(s) — one per workflow, at most — whose LATEST
 * run (highest run_number per workflow_id) has conclusion "cancelled", with
 * no newer run for that workflow since (PCC-1.1). "Latest" already implies
 * "no newer run since" once the per-workflow dedup below has run — mirrors
 * hasFailingCi's dedup exactly (via the shared latestRunPerWorkflow helper)
 * but is evaluated independently: a run that's cancelled is not treated as
 * failure-equivalent by hasFailingCi, and a run that's failure/timed_out is
 * not counted here — the two checks are not mutually exclusive (a PR can
 * have one workflow genuinely fail and a different workflow's latest run be
 * cancelled at the same time).
 *
 * Returns the full run objects (not just a boolean) so callers can recover
 * the qualifying run's `id` for `gh run rerun {run_id}` (patch.md Step
 * 6b.8) — the boolean-only shape of hasFailingCi doesn't carry enough
 * information for that follow-up action.
 */
export function findCancelledRuns<
  T extends {
    workflow_id: number;
    run_number: number;
    conclusion: string | null;
  },
>(runs: T[]): T[] {
  return latestRunPerWorkflow(runs).filter((r) => r.conclusion === "cancelled");
}

/** patch.md Step 6b's signature: failing job names, sorted and comma-joined. */
export function ciFailureSignatureFromJobs(
  jobs: { name: string; conclusion: string | null }[],
): string {
  return jobs
    .filter((j) => j.conclusion === "failure")
    .map((j) => j.name)
    .sort()
    .join(",");
}

/**
 * Whether CI makes a PR a patch candidate (SLS-2.1): failing or cancelled CI,
 * unless a `source: "patch"`, `disposition: "rejected"` ledger entry exists at
 * `ci:{headSha}:{ciFailureSignature}`. Shared by getPatchCandidates and the
 * PHS-3.1 outcome snapshot so candidacy cannot drift between them.
 */
export function isCiPatchTrigger(
  ci: CiCheckStatus,
  headSha: string,
  findings: PrFinding[] = [],
): boolean {
  if (!ci.hasFailing && !ci.hasCancelled) return false;
  return !isRejectedByPatchLedger(
    ciRef(headSha, ci.ciFailureSignature ?? ""),
    findings,
  );
}

// ─── Staleness check (mirrors patch.md Step 3b) ───────────────────────────────
//
// isSelfCleanApprove, isAddressedByAuthorReply, isSupersededBySelfReview, and
// hasUnaddressedFindings were extracted to
// plugins/shipwright/scripts/compute-unaddressed-findings.ts (PVD-1.1) —
// mirroring compute-review-verdict.ts's structure (DRO-1.1) so
// review.md's Step 9.5 can invoke the same definition mechanically via a CLI
// instead of freehand-replicating it in prose. Only hasMergeOnlyStaleFindings
// below (which is NOT part of that extraction) remains here, importing back
// the two helpers it still needs.

// ─── Merge-only stale findings ────────────────────────────────────────────────

/**
 * Returns true if the PR has unaddressed review findings at a stale commit and
 * all commits since that review are merge commits. Mirrors check-review's
 * merge-only skip: a branch updated only via merge-from-main hasn't had real
 * author activity, so findings from the pre-merge review are still valid.
 *
 * A self-authored review is excluded only when it is a clean APPROVE verdict
 * (see isSelfCleanApprove) — a self-review with a real (non-APPROVE) verdict
 * still counts as a stale finding.
 *
 * A stale review's non-empty body is also excluded when there are no
 * unresolved threads AND the PR author has replied after the review (see
 * isAddressedByAuthorReply, CPF-2.3). The PR author's identity for that check
 * is `data.prAuthor`, defaulting to `currentUser` when absent — mirroring
 * hasUnaddressedFindings's identical `data.prAuthor ?? currentUser`
 * resolution (RAS-1.1) so the two gates never disagree about who the author
 * is. Note this is deliberately NOT applied to isSelfCleanApprove below,
 * which asks whether the AGENT authored the review, not who authored the PR.
 */
async function hasMergeOnlyStaleFindings(
  prNumber: number,
  data: PrReviewData,
  deps: Pick<CheckPatchDeps, "listPrCommits">,
  repo: string | undefined,
  currentUser: string,
): Promise<boolean> {
  const { headRefOid, reviews, reviewThreads, comments } = data;
  const prAuthor = data.prAuthor ?? currentUser;

  const staleReviews = reviews.nodes.filter(
    (r) =>
      (r.state === "COMMENTED" || r.state === "CHANGES_REQUESTED") &&
      r.commit.oid !== headRefOid &&
      !isSelfCleanApprove(r, currentUser),
  );

  if (staleReviews.length === 0) return false;

  const unresolvedThreads = reviewThreads.nodes.filter((t) => !t.isResolved);
  const hasFindings =
    unresolvedThreads.length > 0 ||
    staleReviews.some(
      (r) =>
        r.body.trim().length > 0 &&
        !isAddressedByAuthorReply(r, comments.nodes, prAuthor),
    );

  if (!hasFindings) return false;

  // Anchor on the most recent stale review commit
  const anchorCommit = [...staleReviews].sort(
    (a, b) =>
      new Date(b.submittedAt).getTime() - new Date(a.submittedAt).getTime(),
  )[0].commit.oid;

  return isMergeOnlyUpdate(prNumber, anchorCommit, deps, repo);
}

// ─── BEHIND readiness (SBU-1.2) ───────────────────────────────────────────────

/**
 * Whether a BEHIND PR is a patch candidate on that alone: approved (same rule
 * as check-merge.ts — GitHub APPROVED, or for self-authored PRs when policy
 * allows a clean self-APPROVE), CI green on the head, and no unaddressed
 * findings. Gating on readiness keeps strict-mode repos from re-running CI on
 * every open PR after each merge to main. Shared by getPatchCandidates and the
 * PHS-3.1 outcome snapshot so candidacy cannot drift between them.
 */
export async function isBehindReady(
  deps: Pick<CheckPatchDeps, "isSelfReviewAllowed">,
  merge: MergeStatusInfo,
  ci: CiCheckStatus,
  reviewData: PrReviewData,
  opts: { currentUser: string; isAllowlistedAuthor: boolean },
): Promise<boolean> {
  if (!merge.isBehind) return false;
  if (!(ci.isGreen ?? (!ci.hasFailing && !ci.hasCancelled))) return false;
  if (hasUnaddressedFindings(reviewData, opts.currentUser)) return false;
  if (merge.reviewDecision === "APPROVED") return true;
  if (opts.isAllowlistedAuthor) return false;
  if (!(await deps.isSelfReviewAllowed?.())) return false;
  return hasSelfApproveReview(reviewData.reviews.nodes, opts.currentUser);
}

// ─── Core logic ───────────────────────────────────────────────────────────────

/**
 * Collect all own open PRs that need patch attention (unaddressed findings,
 * failing CI, or a real merge conflict) as WorkPrCandidate[] tagged
 * phase: "patch".
 */
export async function getPatchCandidates(
  deps: CheckPatchDeps,
): Promise<WorkPrCandidate[]> {
  const scopedRepos = new Set(deps.getScopedRepos());
  // Nothing in scope means nothing to patch (and no org to route gh by).
  // The viewer identity is the same under any installation token; the owner
  // only routes the token, so use the first scoped repo's org.
  const [firstScopedRepo] = scopedRepos;
  if (firstScopedRepo === undefined) return [];
  const currentUser = await deps.getCurrentUser(ownerOfRepo(firstScopedRepo));
  const allOwnPrs = await deps.listOwnOpenPrs("default");
  // Additive allowlisted-author source (DBR-1.4) — merged with allOwnPrs and
  // deduplicated by (repo, PR number) via candidateId before scope-filtering.
  // deps.listAllowlistedOpenPrs is optional (undefined for callers/fixtures
  // that predate DBR-1.4) and, per its own contract, returns [] when the
  // allowlist itself is empty — either way this defaults to [], preserving
  // exact self-authored-only behavior when no allowlist is configured.
  const allowlistedPrs = (await deps.listAllowlistedOpenPrs?.("default")) ?? [];
  const seen = new Set<string>();
  const mergedPrs: OwnPr[] = [];
  for (const pr of [...allOwnPrs, ...allowlistedPrs]) {
    const id = candidateId(pr.repo, pr.number);
    if (seen.has(id)) continue;
    seen.add(id);
    mergedPrs.push(pr);
  }
  const prs = mergedPrs.filter((pr) => scopedRepos.has(pr.repo));
  if (prs.length === 0) return [];

  const candidates: WorkPrCandidate[] = [];

  for (const pr of prs) {
    const [org, repo] = splitOrgRepo(pr.repo);

    // Fetch the task-store PR record FIRST (PFL-5.3), before deciding
    // needsPatch — mirrors check-review.ts's own ordering. Needed early (not
    // just for the claimedBy/blocked gate further down) so `record.findings`
    // can be threaded into `reviewData` below: without this, isResolvedByLedger
    // (PFL-3.2) is dead code in hasUnaddressedFindings/hasMergeOnlyStaleFindings
    // at this call site, regardless of what's actually in the task-store ledger.
    let record: PrRecord | null = null;
    if (deps.queryPrRecord) {
      try {
        record = await deps.queryPrRecord(pr.repo, pr.number);
      } catch {
        // Query failed → fall back to PR createdAt below (fail open — a
        // transient task-store error must not silently exclude an
        // otherwise-qualifying PR from patch candidacy).
      }
      // A record with claimedBy set means another agent currently holds the
      // claim on this PR — skip. A null record (no record was ever created,
      // e.g. review skipped claim() for a self-authored PR under
      // allow_self_review: false, or the query failed above) must NOT be
      // treated as claimed — only an explicit claimedBy gates candidacy,
      // mirroring check-review.ts.
      if (record?.claimedBy != null) continue;

      // Skip PRs whose task-store PR record is blocked:true — a human has
      // already been escalated to at the PR-record level (independent of
      // any linked task) and needs to act before patch tries again (PRB-2.2,
      // PRB-3.1: patch.md Step 5a.7's second-round-disagreement escalation
      // writes blocked:true directly on the PR record when there's no linked
      // task to flag — via the shared isPrRecordBlockedForDispatch helper).
      // Uses the same fetched `record` above — no new network call.
      // A skip-count block whose head SHA / latest review has since changed
      // is auto-cleared and the PR treated as unblocked (PSL-3.2).
      if (
        isPrRecordBlockedForDispatch(record) &&
        !(await clearStaleSkipBlock(record, pr.headRefOid, deps.resetSkip))
      ) {
        continue;
      }
    }

    let needsPatch = false;

    // A real merge conflict (DIRTY) needs patch attention. A branch that's
    // BEHIND main is patch-worthy only once otherwise ready to merge (SBU-1.2,
    // see isBehindReady) — evaluated after the other triggers below.
    const mergeStatus = await deps.fetchMergeStatus(org, repo, pr.number);
    if (mergeStatus.isDirty) {
      needsPatch = true;
    }

    if (!needsPatch) {
      const fetchedReviewData = await deps.fetchPrReviews(org, repo, pr.number);
      // Thread the task-store ledger findings (PFL-5.3) into the reviewData
      // passed to hasUnaddressedFindings/hasMergeOnlyStaleFindings, so
      // isResolvedByLedger has real data to check against — fetchPrReviews's
      // GraphQL query has no ledger access of its own.
      // Also thread the PR's real author (DBR-1.4). `pr.author` is only set
      // for allowlisted (non-self) PRs; for self-authored PRs it's undefined
      // and this resolves to `currentUser`, exactly the pre-DBR-1.4 behavior.
      // Without it, RAS-1.1's `prAuthor ?? currentUser` default silently
      // compares an allowlisted PR's replies against the AGENT's login —
      // never recognizing a real author reply (PR stuck as a permanent patch
      // candidate) and misreading the agent's own comments as author replies
      // (genuine findings wrongly suppressed).
      const reviewData: PrReviewData = {
        ...fetchedReviewData,
        findings: record?.findings,
        prAuthor: pr.author ?? currentUser,
      };
      if (hasUnaddressedFindings(reviewData, currentUser)) {
        needsPatch = true;
      } else if (
        await hasMergeOnlyStaleFindings(
          pr.number,
          reviewData,
          deps,
          pr.repo,
          currentUser,
        )
      ) {
        // If findings exist at a stale commit but all new commits are
        // merges, the findings are still valid — only a merge-from-main
        // landed, not real author work.
        needsPatch = true;
      } else {
        const ciStatus = await deps.fetchCiStatus(
          org,
          repo,
          pr.number,
          pr.headRefOid,
        );
        // A PR qualifying solely via hasCancelled (no genuine failure) is
        // still a valid patch candidate (PCC-1.1) — patch.md's Step 6b.8
        // rerun-first branch is what actually resolves it, but candidacy
        // itself is decided here per the Candidate Selection Contract.
        if (isCiPatchTrigger(ciStatus, pr.headRefOid, record?.findings)) {
          needsPatch = true;
        } else if (
          await isBehindReady(deps, mergeStatus, ciStatus, reviewData, {
            currentUser,
            isAllowlistedAuthor: pr.author !== undefined,
          })
        ) {
          needsPatch = true;
        }
      }
    }

    if (!needsPatch) continue;

    // Task-store task lookup, used to source the age field from the linked
    // task's createdAt (LPF-3.2) and to gate on hitl/blocked status
    // (CBD-2.2, PRB-2.2). A thrown error is treated as "no linked task" so a
    // lookup failure never disqualifies an otherwise-eligible PR from patch
    // candidacy — unlike check-merge.ts, which fails closed, patch
    // re-dispatch is not consequential enough to block on an unreachable
    // task-store.
    let linkedTask: LinkedTaskInfo | null = null;
    if (deps.queryTaskStatus) {
      try {
        linkedTask = await deps.queryTaskStatus(pr.repo, pr.number);
      } catch {
        linkedTask = null;
      }
    }

    // Skip PRs whose linked task is hitl:true or status:"blocked" — a human
    // has already been escalated to (hitl) or the task itself is blocked,
    // and either way needs a human look before patch tries again (CBD-2.2,
    // PRB-2.2 via the shared isTaskBlockedForDispatch helper: without this
    // gate, an escalated/blocked PR whose CI stays red for the same
    // already-known reason gets re-selected as a candidate on every drain
    // tick, indefinitely, until a human clears the flag).
    if (isTaskBlockedForDispatch(linkedTask)) {
      console.log(
        `[check-patch] ${JSON.stringify({ repo: pr.repo, pr: pr.number, check: "task-blocked", hitl: linkedTask?.hitl, taskStatus: linkedTask?.status, taskIds: (linkedTask?.blockingTasks ?? []).map((t) => t.id), skipReason: formatTaskBlockedReason(linkedTask) })}`,
      );
      continue;
    }

    if (deps.isBundleComplete) {
      const bundleComplete = await deps
        .isBundleComplete(pr.headRefName, pr.repo, pr.number)
        .catch(() => true);
      if (!bundleComplete) continue;
    }

    candidates.push({
      id: candidateId(pr.repo, pr.number),
      age: linkedTask?.createdAt ?? pr.createdAt ?? "",
      phase: "patch",
      priority: linkedTask?.priority,
      title: pr.title,
      authorLogin: pr.author,
      headRefName: pr.headRefName,
      commitSha: pr.headRefOid,
    });
  }

  return candidates;
}

// ─── Production deps ──────────────────────────────────────────────────────────

interface GhPrListItem {
  number: number;
  title: string;
  headRefName: string;
  headRefOid: string;
  createdAt?: string;
}

interface GraphqlResponse {
  data: {
    repository: {
      pullRequest: {
        headRefOid: string;
        reviews: { nodes: ReviewNode[] };
        reviewThreads: { nodes: ReviewThread[] };
        comments: { nodes: IssueCommentNode[] };
      };
    };
  };
}

export async function buildProductionDeps(opts: {
  ghJson: <T>(args: string[], owner: string) => Promise<T>;
  ghGraphql: <T>(
    query: string,
    owner: string,
    opts?: { baseDelayMs?: number },
  ) => Promise<T>;
  getCurrentUser: (owner: string) => Promise<string>;
  fetchFn?: typeof fetch;
  getScopedRepos?: () => string[];
  /**
   * Optional override for which PatchAuthorAllowlistRef instance
   * listAllowlistedOpenPrs reads from (DBR-1.4). Defaults to the
   * process-wide patchAuthorAllowlistRef singleton so config-sync changes
   * take effect on the next call without rebuilding deps — mirrors
   * check-review.ts's authorAllowlistRef override, kept here mainly so tests
   * can inject a fresh, independent ref rather than mutating the shared
   * singleton.
   */
  patchAuthorAllowlistRef?: PatchAuthorAllowlistRef;
}): Promise<CheckPatchDeps> {
  const workspacePath = resolveWorkspacePath();
  const { ghJson, ghGraphql, getCurrentUser: getUser } = opts;
  const allowlistRef = opts.patchAuthorAllowlistRef ?? patchAuthorAllowlistRef;

  // Scope BEFORE issuing any `gh pr list` call (RSF-1.1) — re-evaluated on
  // every call (not baked in once here) so a scope change takes effect on
  // the very next call, mirroring pr-state-reconciler.ts's own
  // unconditional-intersection pattern. A repo present in the
  // filesystem-scanned allRepos but absent from the live scope never
  // reaches gh at all.
  const getScopedAllRepos = () => {
    const scopedRepos = new Set((opts.getScopedRepos ?? agentReposRef.get)());
    // Re-scanned per call (LRR-1.1) so a repo auto-cloned after deps were
    // built becomes a candidate without a restart.
    return resolveAllRepos(workspacePath).filter((repo) =>
      scopedRepos.has(repo),
    );
  };

  return {
    getScopedRepos: opts.getScopedRepos ?? agentReposRef.get,
    isSelfReviewAllowed: () => readAllowSelfReview(workspacePath),
    listOwnOpenPrs: async (_repo: string) => {
      const repos = getScopedAllRepos();
      if (repos.length === 0) return [];
      const user = await getUser(ownerOfRepo(repos[0]));
      return mapReposTolerant(repos, "check-patch", async (repo) => {
        const items = await ghJson<GhPrListItem[]>(
          [
            "pr",
            "list",
            "--state",
            "open",
            "--repo",
            repo,
            "--author",
            user,
            "--json",
            "number,title,headRefName,headRefOid,createdAt",
          ],
          ownerOfRepo(repo),
        );
        return items.map((item) => ({ ...item, repo }));
      });
    },
    // DBR-1.4: additive source, not a filter (see CheckPatchDeps's field
    // doc). Skipped entirely — no gh calls at all — when the allowlist is
    // empty, so an unconfigured allowlist has zero effect (no fail-open,
    // unlike review's isAuthorAllowed).
    listAllowlistedOpenPrs: async (_repo: string) => {
      const logins = allowlistRef.get();
      if (logins.length === 0) return [];
      const repos = getScopedAllRepos();
      return mapReposTolerant(repos, "check-patch", async (repo) => {
        const results: OwnPr[] = [];
        for (const login of logins) {
          const items = await ghJson<GhPrListItem[]>(
            [
              "pr",
              "list",
              "--state",
              "open",
              "--repo",
              repo,
              "--author",
              login,
              "--json",
              "number,title,headRefName,headRefOid,createdAt",
            ],
            ownerOfRepo(repo),
          );
          // Attach the login we queried with as the PR's author — the `gh pr
          // list --author {login}` filter guarantees it, and
          // getPatchCandidates needs it to thread a real `prAuthor` into the
          // review-findings checks (see OwnPr.author).
          results.push(
            ...items.map((item) => ({ ...item, repo, author: login })),
          );
        }
        return results;
      });
    },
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
          id
          isResolved
          comments(first: 1) {
            totalCount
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
      const response = await ghGraphql<GraphqlResponse>(query, org);
      return response.data.repository.pullRequest;
    },
    fetchCiStatus: async (
      org: string,
      repo: string,
      pr: number,
      sha: string,
    ) => {
      type ApiResponse = {
        workflow_runs: {
          id: number;
          status: string;
          conclusion: string | null;
          workflow_id: number;
          run_number: number;
        }[];
      };
      try {
        const data = await ghJson<ApiResponse>(
          ["api", `repos/${org}/${repo}/actions/runs?head_sha=${sha}`],
          org,
        );
        const hasFailing = hasFailingCi(data.workflow_runs);
        const cancelledRuns = findCancelledRuns(data.workflow_runs);
        // Highest run_number wins when more than one workflow's latest run
        // is cancelled — arbitrary but deterministic, since patch.md's Step
        // 6b.8 only needs one run id to attempt a rerun.
        const cancelledRunId = cancelledRuns.sort(
          (a, b) => b.run_number - a.run_number,
        )[0]?.id;
        // patch.md Step 6b's signature: failing job names of the most recent
        // failed run, sorted + comma-joined. Only fetched when CI is failing,
        // and a jobs-lookup error degrades to "" (the ref then just won't
        // match a ledger entry — fail open to candidacy).
        let ciFailureSignature = "";
        if (hasFailing) {
          const latestFailed = latestRunPerWorkflow(data.workflow_runs)
            .filter(
              (r) => r.conclusion === "failure" || r.conclusion === "timed_out",
            )
            .sort((a, b) => b.id - a.id)[0];
          if (latestFailed) {
            try {
              const jobs = await ghJson<{
                jobs: { name: string; conclusion: string | null }[];
              }>(
                [
                  "api",
                  `repos/${org}/${repo}/actions/runs/${latestFailed.id}/jobs`,
                ],
                org,
              );
              ciFailureSignature = ciFailureSignatureFromJobs(jobs.jobs);
            } catch {
              // fall through with ""
            }
          }
        }
        return {
          hasFailing,
          isGreen: isCiGreen(data.workflow_runs),
          hasCancelled: cancelledRuns.length > 0,
          ...(cancelledRunId !== undefined ? { cancelledRunId } : {}),
          ...(ciFailureSignature ? { ciFailureSignature } : {}),
        };
      } catch (err) {
        process.stderr.write(
          `check-patch: actions/runs query failed for PR ${pr} sha ${sha}: ${String(err)}\n`,
        );
        return { hasFailing: false, hasCancelled: false };
      }
    },
    fetchMergeStatus: async (org: string, repo: string, pr: number) => {
      try {
        const data = await ghJson<{
          mergeStateStatus: string;
          reviewDecision?: string | null;
        }>(
          [
            "pr",
            "view",
            String(pr),
            "--repo",
            `${org}/${repo}`,
            "--json",
            "mergeStateStatus,reviewDecision",
          ],
          org,
        );
        return {
          isDirty: data.mergeStateStatus === "DIRTY",
          isBehind: data.mergeStateStatus === "BEHIND",
          reviewDecision: data.reviewDecision,
        };
      } catch (err) {
        process.stderr.write(
          `check-patch: gh merge status query failed for PR ${pr}: ${String(err)}\n`,
        );
        return { isDirty: false, isBehind: false };
      }
    },
    listPrCommits: async (prNumber: number, repo?: string) => {
      const targetRepo = repo ?? resolveAllRepos(workspacePath)[0];
      return await ghJson<CommitInfo[]>(
        ["api", `repos/${targetRepo}/pulls/${prNumber}/commits`, "--paginate"],
        ownerOfRepo(targetRepo),
      );
    },
    getCurrentUser: getUser,
    queryPrRecord: createPrRecordQuery<PrRecord>({ fetchFn: opts.fetchFn }),
    resetSkip: createPrSkipResetter({ fetchFn: opts.fetchFn }),
    queryTaskStatus: createTaskStatusQuery({ fetchFn: opts.fetchFn }),
    isBundleComplete: createBundleCompleteQuery({ fetchFn: opts.fetchFn }),
  };
}
