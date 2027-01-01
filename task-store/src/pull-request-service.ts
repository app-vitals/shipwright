/**
 * task-store/src/pull-request-service.ts
 * PullRequestService — operations for tracking GitHub PRs through the
 * Shipwright review → patch → merge pipeline.
 *
 * claim() is atomic via a Prisma $transaction:
 *   1. Find existing record by @@unique([accountId, repo, prNumber])
 *   2. Update with the conflict conditions re-checked in the UPDATE's own WHERE
 *      clause (so Postgres, holding the row lock, is the sole arbiter of a
 *      concurrent claim — not a possibly-stale JS snapshot). A write that no
 *      longer matches affects 0 rows → P2025 → ConflictError(409) (or, if the
 *      row was deleted, NotFoundError). Otherwise → update (200)
 *   3. No record → create (201), stamping the caller's accountId; a
 *      concurrent INSERT loser hits the @@unique([accountId, repo, prNumber])
 *      constraint → P2002 → ConflictError(409). (Until SSP-6.4 drops the old
 *      @@unique([repo, prNumber]), a cross-account INSERT for an existing
 *      repo#prNumber also lands here as a 409.)
 *
 * Every write that creates a row stamps the caller-supplied `accountId`
 * (required — never NULL), and every repo+prNumber lookup is also
 * keyed by accountId (SSP-6.3).
 *
 * Timestamp fields are stored as ISO strings to match the application contract;
 * only createdAt/updatedAt are DateTime columns.
 */

import {
  assertAccountAccess,
  assertCanAccessPullRequest,
  assertRepoInScope,
  assertRepoInScopeForbidden,
  isAdmin,
  type Principal,
} from "./access-policy.ts";
import { isAccountScoped, resolveWriteAccount } from "./account-scope.ts";
import {
  type BlockWrite,
  blockWrite,
  NO_BLOCK_WRITE,
} from "./block-episode.ts";
import {
  fireTransition,
  type TransitionCallback,
} from "./block-episode-recorder.ts";
import { isUnbundledBranch, type UnbundledLookup } from "./branches-config.ts";
import {
  type CiResultInput,
  ciResultsInputError,
  normalizeCiResult,
} from "./ci-results.ts";
import {
  baseRedAfterMerge,
  isFailure,
  type WorkflowResult,
} from "./ci-verdict.ts";
import { resolveClaimTtlMs } from "./claim-state.ts";
import { type Clock, SystemClock } from "./clock.ts";
import {
  CLOSING_MESSAGE_EVENT_FIELD,
  CLOSING_MESSAGE_EVENT_METHOD,
  type ClosingMessageInput,
  closingMessageEventValue,
} from "./closing-message.ts";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "./errors.ts";
import {
  computeGateTransition,
  consecutiveGateMisses,
  GATE_EVENT_FIELD,
  GATE_EVENT_LOOKBACK,
  GATE_EVENT_METHOD,
  GATE_PR_BLOCK_FIELDS,
  type GateOutcomeInput,
  gateEventValue,
  gateFieldChanges,
  gateMissCountAfter,
  gatePrBlockChange,
} from "./gate.ts";
import {
  HUMAN_FRICTION_FIELDS,
  humanFrictionInputError,
} from "./human-friction.ts";
import {
  type CiCheckResult,
  type PrFinding,
  type PrFindingDisposition,
  type PrFindingSource,
  Prisma,
  type PrismaClient,
  type PrOrigin,
  PrPhase,
  type PrState,
  type PullRequest,
  type PullRequestEvent,
} from "./index.ts";
import { isoStringRangeVariants } from "./iso-range.ts";
import {
  cursorWhere,
  decodeCursor,
  decodeKeyCursor,
  decodeOffsetCursor,
  encodeCursor,
  encodeKeyCursor,
  encodeOffsetCursor,
  keyCursorWhere,
} from "./lib/cursor.ts";
import type { FieldsProjection } from "./lib/fields-projection.ts";
import { buildRepoOrgWhere } from "./lib/repo-org-filter.ts";
import { deriveOutcomeFields, type OutcomeFields } from "./outcome-fields.ts";
import {
  expandPullRequest,
  type PrExpand,
  type PrExpansion,
} from "./pr-expansion.ts";
import { deriveOrigin } from "./pr-origin-derivation.ts";
import { computePrTransitionDiff } from "./pr-transition-diff.ts";
import { computePrVerdict } from "./pr-verdict.ts";
import {
  DEFAULT_PRIORITY,
  normalizePriority,
  PRIORITIES,
  type Priority,
} from "./priority.ts";
import { moveReasonCode } from "./routes/reason-code-field.ts";
import type { SessionPrVerdict } from "./session-service.ts";
import { isOrgRepo } from "./validate.ts";

/**
 * The Prisma client surface shared by the top-level client and a $transaction
 * callback's `tx`. recordTransition() accepts this so it can run against either
 * — the write path always hands it the same `tx` that performed the source
 * update, keeping the event insert(s) atomic with it.
 *
 * Also the type stampOrigin()'s optional `client` param accepts (POM-1.1) —
 * exported as `PullRequestTxClient` so TaskService.update() can type the tx
 * it hands across the service boundary in the same $transaction.
 */
type PrismaTxClient = Pick<
  Prisma.TransactionClient,
  "pullRequest" | "pullRequestEvent"
>;
type PullRequestTxClient = PrismaTxClient;

/** Parses a named ISO timestamp bound; an unparseable value is a 400. */
function parseTimestamp(name: string, value: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new BadRequestError(
      `${name} '${value}' is not a valid ISO timestamp`,
    );
  }
  return date;
}

/**
 * Where clause for the PR window anchor `mergedAt ?? createdAt` falling in the
 * inclusive [anchorFrom, anchorTo] range. mergedAt is an ISO-string column
 * (compared lexically against the normalized `toISOString()` form); createdAt
 * is a DateTime, so the coalesce is an OR of two clauses.
 */
function prAnchorWhere(
  anchorFrom: string | undefined,
  anchorTo: string | undefined,
): Prisma.PullRequestWhereInput {
  const from = anchorFrom ? parseTimestamp("anchorFrom", anchorFrom) : null;
  const to = anchorTo ? parseTimestamp("anchorTo", anchorTo) : null;
  return {
    OR: [
      {
        OR: isoStringRangeVariants(from, to).map((v) => ({ mergedAt: v })),
      },
      {
        mergedAt: null,
        createdAt: {
          ...(from ? { gte: from } : {}),
          ...(to ? { lte: to } : {}),
        },
      },
    ],
  };
}

/**
 * Where clause for the quality-PR anchor (metrics `qualityPrAnchor`) falling in
 * the inclusive [verdictFrom, verdictTo] range: `verdictEvaluatedAt` for a PR
 * closed without merge, `mergedAt` for any other verdict, and no anchor (so
 * excluded) when there is no verdict. A null column never matches a range.
 */
export function verdictAnchorWhere(
  verdictFrom: string | undefined,
  verdictTo: string | undefined,
): Prisma.PullRequestWhereInput {
  const from = verdictFrom ? parseTimestamp("verdictFrom", verdictFrom) : null;
  const to = verdictTo ? parseTimestamp("verdictTo", verdictTo) : null;
  const variants = isoStringRangeVariants(from, to);
  return {
    OR: [
      {
        verdictOutcome: "closed_without_merge",
        OR: variants.map((v) => ({ verdictEvaluatedAt: v })),
      },
      {
        verdictOutcome: { in: ["perfect", "missed", "blank"] },
        OR: variants.map((v) => ({ mergedAt: v })),
      },
    ],
  };
}

/** PR columns an enforce-mode gate call can change; each gets an event row. */
const GATE_PR_FIELDS = ["reviewState", ...GATE_PR_BLOCK_FIELDS] as const;

/**
 * Parses an `updatedSince` filter value into a Date, matching the
 * BadRequestError(400) pattern used for `repo`/`prNumber` validation
 * elsewhere in the request stack rather than letting an unparseable value
 * surface as an Invalid Date that Prisma throws on (caught only by the
 * generic 500 handler).
 */
function parseUpdatedSince(value: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new BadRequestError(
      `updatedSince '${value}' is not a valid ISO timestamp`,
    );
  }
  return date;
}

/** Normalizes a `string | string[] | undefined` filter value into an array, for buildRepoOrgWhere. */
function toArray(value: string | string[] | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value : [value];
}

/** Minimal shape of a joined Task row needed to evaluate the blocked signal. */
interface LinkedTaskBlockedInfo {
  status: string;
  branch?: string | null;
  createdAt?: Date | string | null;
}

/**
 * The tasks whose status feeds a PR's block rollup. Normally every task
 * linked to the PR (a bundle). When the PR's branch is listed as unbundled in
 * the repo's .shipwright/branches.json, only the task that owns the PR counts
 * — the most recently created linked task — so a blocked sibling does not
 * block another task's PR.
 */
function rollupTasks(
  repo: string,
  tasks: readonly LinkedTaskBlockedInfo[],
  isUnbundled: UnbundledLookup,
): readonly LinkedTaskBlockedInfo[] {
  if (tasks.length < 2) return tasks;
  if (!tasks.some((t) => isUnbundled(repo, t.branch))) return tasks;
  const time = (t: LinkedTaskBlockedInfo) =>
    t.createdAt ? new Date(t.createdAt).getTime() : 0;
  return [tasks.reduce((a, b) => (time(b) >= time(a) ? b : a))];
}

/**
 * Map key for the accountId+repo+prNumber task join — mirrors
 * GET /tasks?repo=&pr= within a single account (SSP-6.3).
 */
function prKey(accountId: string, repo: string, prNumber: number): string {
  return `${accountId}|${repo}#${prNumber}`;
}

/**
 * True when a PR should be surfaced by `list({ blocked: true })`:
 * `pr.blocked === true` OR at least one linked task has `status ===
 * "blocked"`. `tasks` is empty for PRs no task points at — in that case only
 * `pr.blocked` is consulted, so a missing join never crashes or
 * false-positives. A PR can legitimately have several linked tasks (the
 * bundle case), and any one of them being blocked blocks the PR.
 *
 * Task.hitl is deliberately not consulted here: post-redesign, Type A tasks
 * (the only ones that keep hitl:true) never have a linked PR, so that branch
 * was dead code.
 *
 * Mirrors the combined signal agent/src/coding/check-helpers.ts already uses for
 * dispatch gating — `isTaskBlockedForDispatch(linkedTask) ||
 * isPrRecordBlockedForDispatch(pr)` — reimplemented natively here rather than
 * imported, since task-store must not depend on the agent package.
 */
function isPrBlocked(
  pr: Pick<PullRequest, "blocked">,
  tasks: readonly LinkedTaskBlockedInfo[],
): boolean {
  return pr.blocked === true || tasks.some((t) => t.status === "blocked");
}

/**
 * Skip-count auto-block threshold: once a PR's skipCount reaches this value,
 * recordSkip() also sets blocked:true + blockedReason so the loop
 * orchestrator stops re-selecting it. Mirrors SPIN_DETECTION_THRESHOLD in
 * agent/src/coding/loop-orchestrator.ts:179 — duplicated here (not imported) since
 * agent/ and task-store/ are separate deployables.
 */
const SKIP_BLOCK_THRESHOLD = 3;

/**
 * CI-failure streak auto-block threshold: once a PR's consecutiveCiFailureCount
 * reaches this value (i.e. patch() has been called this many times in a row
 * with the same ciFailureSignature), patch() also sets blocked:true +
 * blockedReason in the same request so the loop orchestrator stops
 * re-dispatching CI-fix cycles that keep hitting the same failure. Mirrors
 * SKIP_BLOCK_THRESHOLD above / SPIN_DETECTION_THRESHOLD in
 * agent/src/coding/loop-orchestrator.ts:179.
 */
const CI_FAILURE_BLOCK_THRESHOLD = 3;

/**
 * Prefix of the blockedReason the agent's patch no-progress escalation sets
 * (see PATCH_NO_PROGRESS_REASON_PREFIX in agent/src/coding/check-helpers.ts).
 * resetSkip() clears a block carrying this prefix so a PR whose head moved
 * re-enters candidacy. Mirrors that constant — duplicated here (not
 * imported) since agent/ and task-store/ are separate deployables.
 */
const PATCH_NO_PROGRESS_REASON_PREFIX = "patch dispatch made no progress";

/**
 * Substrings (case-insensitive) identifying a patch-phase blockedReason — see
 * the origin-phase table in plugins/shipwright/skills/unblock/SKILL.md. Once a PR
 * is merged these blocks are stale (nothing is left to patch), so update()
 * clears them. Merge-phase reasons ("Post-merge CI failed", "Deploy stage ...")
 * are deliberately absent: they are real post-merge signals and stay blocked.
 */
const PATCH_PHASE_REASON_MARKERS = [
  PATCH_NO_PROGRESS_REASON_PREFIX,
  "consecutive skips",
  "consecutive patch cycles hitting the same CI failure",
  "merge-conflict",
  "merge conflict",
  "superseded",
  "second-round disagreement",
  "structurally unfixable",
  "withheld for privacy",
  "review-finding fix blocked",
  "ci-fix blocked",
  "main_red:",
  "external_ci:",
  "ci_flaky:",
];

/** True when `reason` is a patch-phase block that a merge makes obsolete. */
export function isPatchPhaseBlockReason(
  reason: string | null | undefined,
): boolean {
  if (!reason) return false;
  const lower = reason.toLowerCase();
  return PATCH_PHASE_REASON_MARKERS.some((m) =>
    lower.includes(m.toLowerCase()),
  );
}

/** Fields that reset a block — mirrors what POST /prs/:id/unblock writes. */
const CLEARED_BLOCK_FIELDS = {
  blocked: false,
  blockedReason: null,
  blockedReasonCode: null,
  blockedHeadSha: null,
  skipCount: 0,
  lastSkippedAt: null,
  lastSkipReason: null,
  consecutiveCiFailureCount: 0,
  lastCiFailureSignature: null,
} as const;

/** Filters accepted by PullRequestService.list. */
export interface PullRequestListFilters {
  /**
   * Skip the per-page total count (a second query in the same transaction).
   * `total` is then the number of rows on the page. For walkers that follow
   * `nextCursor` and never read `total`. Has no effect on `blocked` reads,
   * whose total is free (computed in memory).
   */
  skipTotal?: boolean;
  /**
   * A single repo string preserves today's exact-match behavior
   * (`where.repo = repo`). An array (or an `org` filter alongside it) is
   * built via `buildRepoOrgWhere` into a `{ repo: { in: [...] } }` clause.
   */
  repo?: string | string[];
  /**
   * Org filter — matched via `repo: { startsWith: "<org>/" }` (there's no
   * dedicated org column). Built via the shared `buildRepoOrgWhere` helper.
   */
  org?: string | string[];
  prNumber?: number;
  state?: string;
  reviewState?: string;
  staged?: boolean;
  /**
   * Attach the derived `linkedDefects` count to each returned PR. Ignored
   * when `fields` projects the record.
   */
  withLinkedDefects?: boolean;
  /**
   * Attach the list-safe derived outcome fields (`mainGreen`, `held`,
   * `strictPerfect`) and `coverageLinesDelta: null` (quality-recording 8.2).
   * Ignored when `fields` projects the record. Coverage is never looked up
   * on a list.
   */
  withOutcomeFields?: boolean;
  limit?: number;
  /**
   * Opaque keyset cursor (see lib/cursor.ts): return PRs strictly after the
   * encoded (createdAt, id) position. With `blocked` (in-memory filtering)
   * the cursor wraps an internal offset.
   */
  cursor?: string;
  /**
   * When true, only return unclaimed PRs (claimedBy IS NULL) — mirrors
   * /tasks?ready=true's semantics for tasks. Deliberately kept to the literal
   * "unclaimed" interpretation from the acceptance criteria rather than also
   * hardcoding claimNext()'s state='open' AND reviewState IN
   * ('pending','posted','approved') eligibility rules: GET /prs is a general
   * list endpoint used by multiple callers (not just the claim-next code
   * path), and those additional rules are already composable via the
   * existing `state`/`reviewState` filters when a caller needs them. Claim
   * staleness is handled entirely by StaleClaimReaper — this filter does not
   * duplicate that logic, it just reads the current claimedBy column.
   */
  ready?: boolean;
  /**
   * CI completeness: false = only PRs whose CI results are not complete
   * (ciCheckedAt IS NULL), true = only complete ones. Unset = no filter.
   */
  ciChecked?: boolean;
  /**
   * When true, only return PRs considered "blocked" — mirroring the combined
   * dispatch-gating signal agent/src/coding/check-helpers.ts uses (
   * isTaskBlockedForDispatch(linkedTask) || isPrRecordBlockedForDispatch(pr)),
   * reimplemented natively here since task-store must not import from the
   * agent package. A PR is blocked when pr.blocked===true OR any task
   * linked to it has status==='blocked'. The link is resolved live by
   * (Task.repo, Task.pr) — the same repo+pr lookup GET /tasks?repo=&pr=
   * exposes — since the stored PullRequest.taskId column was dropped in
   * PTL-3.1. PRs no task points at are evaluated on pr.blocked alone.
   * Task.hitl is deliberately not consulted: post-redesign, Type A tasks
   * (the only ones that keep hitl:true) never have a linked PR, so that
   * branch would be dead code.
   */
  blocked?: boolean;
  /**
   * Only PRs whose quality verdict outcome is this (`verdictOutcome`).
   * Applied in the database query, so `total` counts the filtered set.
   */
  verdict?: "perfect" | "missed";
  /**
   * Only PRs whose linked task belongs to this session: the PR's stored
   * `taskId` is a task of the session, or a task of the session points at the
   * PR by (repo, pr). Tasks are looked up within the caller's account scope.
   * Applied in the database query, so `total` counts the filtered set.
   */
  session?: string;
  /**
   * Parsed `?fields=` projection (lib/fields-projection.ts). When set, the
   * page query selects only the needed columns (and skips the findings/events
   * joins unless requested). Rows still carry the keyset sort fields; the
   * route strips them from the output. With `blocked`, the columns the
   * blocked predicate needs are selected internally as well.
   */
  fields?: FieldsProjection;
  /**
   * Order results by createdAt. Defaults to "asc", preserving current
   * behavior for every existing caller. Unrelated to claimNext()'s own
   * deterministic SQL ORDER BY (COALESCE(readyForReviewAt, ...) ASC) used
   * for phase-ready claiming — claimNext() does not call list() and does not
   * accept this filter.
   */
  sort?: "asc" | "desc";
  /**
   * ISO timestamp. Only return PRs with updatedAt >= this value. A
   * conservative pre-filter (not a precise sync anchor) — see
   * planning/task-store-date-filtering/PLAN.md for the root-cause/design
   * rationale. Omitting it preserves current (unfiltered) behavior.
   */
  updatedSince?: string;
  /**
   * ISO timestamp. Only return PRs with updatedAt < this value (exclusive).
   * Pairs with `updatedSince` (inclusive) as a half-open [updatedSince,
   * updatedBefore) pre-filter. Omitting it preserves unfiltered behavior.
   */
  updatedBefore?: string;
  /**
   * Window anchor lower bound (inclusive): only PRs whose anchor
   * (`mergedAt ?? createdAt`) is >= this ISO timestamp. Mirrors the metrics
   * client's prAnchor/inWindow.
   */
  anchorFrom?: string;
  /** Window anchor upper bound (inclusive): anchor <= this ISO timestamp. */
  anchorTo?: string;
  /**
   * Quality-PR anchor lower bound (inclusive), matching the metrics
   * `qualityPrAnchor`: `mergedAt` for a merged verdict, `verdictEvaluatedAt`
   * for closed-without-merge; PRs with no verdict are excluded.
   */
  verdictFrom?: string;
  /** Quality-PR anchor upper bound (inclusive). See `verdictFrom`. */
  verdictTo?: string;
  /**
   * PrOrigin values to match (OR'd together, i.e. `{ origin: { in: [...] } }`)
   * — POM-1.1's `GET /prs?origin=shipwright,ci` filter. Omitting it preserves
   * current (unfiltered) behavior.
   */
  origin?: PrOrigin[];
  /**
   * Admin `?repos=` narrowing: restricts results to PRs whose repo is a
   * member, ANDed with the Principal's own repo scope and any caller
   * `repo`/`org` filter. Omitted = no extra narrowing. The access scope
   * itself (repos and account) comes from the Principal passed to list().
   */
  reposNarrowing?: string[] | null;
}

/** Paginated list result from PullRequestService.list. */
/**
 * A PR record plus the derived `linkedDefects` count (quality-recording 7.1),
 * present only when the read asked for it.
 */
export type PullRequestWithLinkedDefects = PullRequest & {
  linkedDefects?: number;
  /** Present only when `expand` was requested. */
  expanded?: PrExpansion;
} & Partial<OutcomeFields>;

/** Options for PullRequestService.get. */
export interface GetPullRequestOptions {
  withLinkedDefects?: boolean;
  /** Attach mainGreen, held, strictPerfect and coverageLinesDelta. */
  withOutcomeFields?: boolean;
  /** With withOutcomeFields: look up coverageLinesDelta from snapshots. */
  withCoverage?: boolean;
  /** Join these onto the result as `expanded` (task, ci, passes, events). */
  expand?: readonly PrExpand[];
  /**
   * Admin-only visibility scope: the PR is returned only when its repo is in
   * this list; otherwise the same masking 404 as a missing/out-of-scope PR. An
   * empty list matches nothing. Agent principals get a 400.
   */
  scopeRepos?: readonly string[];
}

export interface PullRequestListResult {
  prs: PullRequestWithLinkedDefects[];
  total: number;
  limit: number;
  /** Cursor for the next page; null on the last page. Route coerces undefined to null. */
  nextCursor?: string | null;
}

/** Result from PullRequestService.getEvents. */
export interface GetEventsResult {
  events: PullRequestEvent[];
  total: number;
  /** Cursor for the next page; null on the last page. Route coerces undefined to null. */
  nextCursor?: string | null;
}

// ─── Origin metrics (POM-1.1) ──────────────────────────────────────────────────

/**
 * Fields PullRequestService.stampOrigin() may write for a (repo, prNumber)
 * pair. `origin` is first-write-wins: it is only applied when the target
 * row's existing `origin` is currently null (a row that already has an
 * origin is never overwritten). `authorLogin`/`headRef`/`title` are written
 * unconditionally whenever supplied — the latest known value always wins for
 * those three; a field simply omitted from `data` is left untouched on an
 * existing row (never forced to null).
 */
export interface StampOriginInput {
  origin?: PrOrigin;
  /** Id of the task that opened the PR. First-write-wins, like `origin`. */
  taskId?: string;
  authorLogin?: string | null;
  headRef?: string | null;
  title?: string | null;
}

/**
 * A single entry in a `POST /prs/census` batch upsert — StampOriginInput
 * plus the additional fields census writes unconditionally (`state`,
 * `mergedAt`, `prCreatedAt`, and the five commit-count fields from CPP-1.1).
 * Deliberately excludes claim/phase/review/patch/blocked fields — census
 * must never touch them, so there's no way to even supply them here.
 *
 * The five commit-count fields (`commitCount`/`commitsDocsRefresh`/
 * `commitsReviewPatch`/`commitsCiFix`/`commitsImplementation`, CPP-1.1) live
 * only on this interface, not on `StampOriginInput` — only the census sweep
 * ever supplies them, so TaskService.update()'s pr_open transition and
 * claim() (the other two StampOriginInput callers) never see them.
 */
export interface CensusEntryInput extends StampOriginInput {
  repo: string;
  prNumber: number;
  state?: PrState;
  mergedAt?: string | null;
  prCreatedAt?: string | null;
  commitCount?: number | null;
  commitsDocsRefresh?: number | null;
  commitsReviewPatch?: number | null;
  commitsCiFix?: number | null;
  commitsImplementation?: number | null;
}

/**
 * Hard cap on entries per `POST /prs/census` call — bounds the shared
 * transaction's per-call work, mirroring `MAX_BULK_TASKS` in
 * task-service.ts. An over-cap batch is rejected with 400 before any write.
 */
export const MAX_CENSUS_ENTRIES = 200;

/**
 * Narrow interface for the origin-stamping dependency TaskService.update()
 * needs — just stampOrigin(), not PullRequestServiceLike's full pipeline
 * surface — so TaskService's own unit tests can inject a minimal double
 * instead of building out dozens of unrelated PR-lifecycle stub methods. A
 * real PullRequestService instance satisfies this structurally (no explicit
 * `implements` needed).
 */
export interface PrOriginStamper {
  stampOrigin(
    repo: string,
    prNumber: number,
    data: StampOriginInput,
    client: PullRequestTxClient | undefined,
    accountId: string,
  ): Promise<PullRequest>;
  /**
   * Optional: clear the block on the PR record keyed by (repo, prNumber,
   * accountId) inside the caller's transaction. Used by TaskService.unblock
   * so unblocking a task also clears its blocked PR record. Resolves null
   * when no such record exists or it is not blocked. The caller must run
   * `afterCommit` once its transaction has committed so the PR's
   * onTransition callbacks (block episodes) fire.
   */
  unblockBlockedPrInTx?(
    tx: Prisma.TransactionClient,
    key: PrKey,
  ): Promise<{ pr: PullRequest; afterCommit: () => Promise<void> } | null>;
  /**
   * Optional: report a PR block column write the caller made itself
   * (TaskService.recordGate) to the PR's onTransition. Call only after commit.
   * Never throws.
   */
  fireBlockTransition?(
    before: PullRequest,
    after: PullRequest,
    method: string,
    actor: string | null,
    write: BlockWrite,
  ): Promise<void>;
}

/** (accountId, repo, prNumber) identity of a PR record, shared by both services. */
export interface PrKey {
  repo: string;
  prNumber: number;
  accountId: string;
}

/**
 * The task-side half of a symmetric unblock. TaskService satisfies this
 * structurally; main.ts hands it to PullRequestService after both are built
 * (PullRequestService cannot take a TaskService in its constructor without a
 * circular dependency).
 */
export interface LinkedTaskUnblocker {
  /** Interactive-transaction options the caller's transaction must use. */
  readonly txOptions: { timeout: number };
  /**
   * Unblock every blocked task linked to the PR (same repo, `pr`, accountId)
   * inside the caller's transaction, inferring each destination. Run
   * `afterCommit` once the caller's transaction has committed.
   */
  unblockLinkedTasksInTx(
    tx: Prisma.TransactionClient,
    key: PrKey,
  ): Promise<{ tasks: unknown[]; afterCommit: () => Promise<void> }>;
}

/**
 * One (accountId, repo, prNumber) key for lookupBlockedPrNumbers(). The
 * accountId is the linked task's own account, so a blocked PR in another
 * account never matches (SSP-6.3).
 */
interface BlockedPrLookupKey {
  accountId: string;
  repo: string;
  prNumber: number;
}

/** Input for PullRequestService.appendFinding. */
interface AppendFindingInput {
  ref: string;
  disposition: PrFindingDisposition;
  source: PrFindingSource;
  evidence: string;
  /** ISO timestamp. Defaults to the service's Clock.now() when omitted. */
  at?: string;
  /** Agent instance that triaged this finding. */
  agentId?: string;
}

/**
 * What update() accepts: PullRequest columns plus the CI results to record
 * (pipeline-friction 2.2). ciFinalize completes the PR even while a run is
 * still pending (the agent's time cap passed).
 */
export type PullRequestUpdate = Partial<PullRequest> & {
  ciResults?: CiResultInput[];
  ciFinalize?: boolean;
};

// Valid pipeline phases, derived from the Prisma PrPhase enum so a dropped
// value (e.g. `deploy`, MPD-3.5) is rejected with a 400 rather than reaching
// Prisma and surfacing as a raw 500.
const PR_PHASE_VALUES = new Set<string>(Object.values(PrPhase));

/**
 * Only these fields are writable via PATCH /prs/:id. All other fields are
 * managed by dedicated lifecycle endpoints (claim, complete, patch, release)
 * that enforce valid state transitions atomically.
 */
export const PR_PATCH_ALLOWED_FIELDS: Array<keyof PullRequest> = [
  "staged",
  "commitSha",
  "reviewedCommitSha",
  "agentId",
  "state",
  "mergedAt",
  "reviewState",
  // reviewedAt is normally set by POST /:id/complete, but review.md's
  // terminal-skip write-back paths need to advance it directly via PATCH too —
  // it's the watermark hasFreshNonAgentComment (agent/src/coding/check-review.ts)
  // uses to decide whether PR activity is "fresh" (RWA-1.2).
  "reviewedAt",
  "phase",
  "readyForReviewAt",
  "readyForPatchAt",
  "readyForMergeAt",
  "blocked",
  "blockedReason",
  "blockedReasonCode",
  "blockedHeadSha",
  // Quality recording 1.1: commit totals at open and at merge/close.
  "commitsAtOpen",
  "commitsAtMerge",
  // Quality recording 6.3: human-friction counts and their recorded-at time.
  ...HUMAN_FRICTION_FIELDS,
];

/**
 * Validate and normalize a raw PATCH /prs/:id body into the update the service
 * applies: allowlist filtering (unknown fields dropped), reasonCode moved to
 * blockedReasonCode, shape checks, null-count dropping and ciResults parsing.
 * Throws BadRequestError(400). Mutates `body` (reasonCode move) like the
 * handler it replaced.
 */
export function parsePrPatchInput(
  body: Record<string, unknown>,
): PullRequestUpdate {
  // Pipeline-friction 1.3: optional explicit block reason code; stored on the
  // record as blockedReasonCode. Absent changes nothing (older plugins).
  moveReasonCode(body);

  const filtered: Partial<PullRequest> = {};
  for (const key of PR_PATCH_ALLOWED_FIELDS) {
    if (key in body) {
      (filtered as Record<string, unknown>)[key] = body[key];
    }
  }
  if (
    "blockedHeadSha" in filtered &&
    filtered.blockedHeadSha !== null &&
    typeof filtered.blockedHeadSha !== "string"
  ) {
    throw new BadRequestError("blockedHeadSha must be a string or null");
  }
  // A count is written only when actually supplied: null is "not supplied"
  // (dropped, never stored), anything else must be a non-negative integer.
  for (const key of ["commitsAtOpen", "commitsAtMerge"] as const) {
    if (!(key in filtered)) continue;
    const value = filtered[key] as unknown;
    if (value === null || value === undefined) {
      delete filtered[key];
    } else if (!Number.isInteger(value) || (value as number) < 0) {
      throw new BadRequestError(`${key} must be a non-negative integer`);
    }
  }
  // Human friction: all four together or none (null is "not supplied").
  const frictionError = humanFrictionInputError(body);
  if (frictionError) throw new BadRequestError(frictionError);
  for (const key of HUMAN_FRICTION_FIELDS) {
    if (key in filtered && filtered[key] == null) delete filtered[key];
  }
  let ciUpdate: Pick<PullRequestUpdate, "ciResults" | "ciFinalize"> = {};
  if (body.ciResults !== undefined) {
    const error = ciResultsInputError(body.ciResults);
    if (error) throw new BadRequestError(error);
    ciUpdate = {
      ciResults: body.ciResults as CiResultInput[],
      ciFinalize: body.ciFinalize === true,
    };
  }
  if (
    "phase" in filtered &&
    filtered.phase !== null &&
    !(typeof filtered.phase === "string" && PR_PHASE_VALUES.has(filtered.phase))
  ) {
    throw new BadRequestError(
      `invalid phase: '${String(filtered.phase)}' (expected one of ${[...PR_PHASE_VALUES].join(", ")} or null)`,
    );
  }
  if (Object.keys(filtered).length === 0 && !ciUpdate.ciResults) {
    throw new BadRequestError("no updatable fields provided");
  }
  return { ...filtered, ...ciUpdate };
}

/** The subset of PullRequestService the routes depend on. */
export interface PullRequestServiceLike {
  /**
   * The Principal's repo and account scope is applied as a filter (an
   * unrestricted principal sees everything).
   */
  list(
    principal: Principal,
    filters?: PullRequestListFilters,
  ): Promise<PullRequestListResult>;
  /**
   * Null when the PR does not exist. Throws NotFoundError("pr not found")
   * when it exists but its repo is outside the principal's scope or it
   * belongs to another account — callers surface both as the same 404.
   */
  get(
    principal: Principal,
    id: string,
    opts?: GetPullRequestOptions,
  ): Promise<PullRequestWithLinkedDefects | null>;
  /** NotFoundError("pr not found") when missing or out of the principal's scope. */
  update(
    principal: Principal,
    id: string,
    data: PullRequestUpdate,
  ): Promise<PullRequest>;
  /** NotFoundError("pr not found") when missing or out of the principal's scope. */
  listCiResults(principal: Principal, id: string): Promise<CiCheckResult[]>;
  /**
   * Claim (upsert) a PR for review/patch/merge. Owns the repo-format and
   * repo-scope checks (400) and the claim-pinning rule: an agent principal's
   * `claimedBy` is its own id, an unrestricted principal supplies it. The
   * stamped account resolves from the principal (an admin's `accountOverride`
   * wins over its `?accountId=`; a 403/422 follows those checks).
   */
  claim(
    principal: Principal,
    input: ClaimInput,
    accountOverride?: string,
  ): Promise<{ status: 200 | 201; record: PullRequest }>;
  /** NotFoundError("pr not found") when missing or out of the principal's scope. */
  heartbeat(principal: Principal, id: string): Promise<PullRequest>;
  /** NotFoundError("pr not found") when missing or out of the principal's scope. */
  complete(principal: Principal, id: string): Promise<PullRequest>;
  /** NotFoundError("pr not found") when missing or out of the principal's scope. */
  patch(
    principal: Principal,
    id: string,
    commitSha?: string,
    ciFailureSignature?: string,
    stamp?: { pluginVersion?: string; stampModel?: string },
  ): Promise<PullRequest>;
  /** release/recordSkip/resetSkip/unblock: 404 when missing or out of scope. */
  release(principal: Principal, id: string): Promise<PullRequest>;
  recordSkip(
    principal: Principal,
    id: string,
    reason?: string,
  ): Promise<PullRequest>;
  resetSkip(principal: Principal, id: string): Promise<PullRequest>;
  unblock(principal: Principal, id: string): Promise<PullRequest>;
  /**
   * Record one required-dispatch gate outcome (review-dispatch-gate-3.3):
   * appends a PullRequestEvent with field "gate" and returns the PR. Report
   * mode changes no other state; enforce mode also applies the gate
   * transition (see gate.ts). 404 (NotFoundError) when the PR is missing.
   */
  recordGate(
    principal: Principal,
    id: string,
    input: GateOutcomeInput,
    actor: string,
  ): Promise<PullRequest>;
  /**
   * Record a run's closing message (adherence-reasons-5.3): appends one
   * PullRequestEvent (field "closingMessage") and changes nothing else. 404
   * (NotFoundError) when the PR is missing.
   */
  recordClosingMessage(
    principal: Principal,
    id: string,
    input: ClosingMessageInput,
    actor: string,
  ): Promise<PullRequest>;
  /**
   * Atomically find and claim the oldest eligible PR. Refuses a
   * no-access-account principal (403); an agent principal claims only as its
   * own id and only in-scope PRs, an unrestricted principal supplies `agentId`.
   */
  claimNext(
    principal: Principal,
    input: ClaimNextInput,
  ): Promise<{ pr: PullRequest; phase: PrPhase } | null>;
  /** NotFoundError("pr not found") when missing or out of the principal's scope. */
  appendFinding(
    principal: Principal,
    prId: string,
    data: AppendFindingInput,
  ): Promise<PrFinding>;
  /** NotFoundError("pr not found") when missing or out of the principal's scope. */
  getEvents(
    principal: Principal,
    prId: string,
    opts?: { limit?: number; cursor?: string },
  ): Promise<GetEventsResult>;
  lookupBlockedPrNumbers(pairs: BlockedPrLookupKey[]): Promise<Set<number>>;
  /**
   * Upsert a PullRequest row for (repo, prNumber): authorLogin/headRef/title
   * are written unconditionally when supplied; origin follows first-write-
   * wins (see StampOriginInput). When `client` is supplied, runs against it
   * directly (no nested transaction) so a caller — e.g. TaskService.update()
   * — can fold this into its own $transaction; when omitted, wraps the write
   * in its own transaction. Keyed by (accountId, repo, prNumber);
   * `accountId` is required.
   */
  stampOrigin(
    repo: string,
    prNumber: number,
    data: StampOriginInput,
    client: PullRequestTxClient | undefined,
    accountId: string,
  ): Promise<PullRequest>;
  /**
   * Batch upsert for POST /prs/census (max MAX_CENSUS_ENTRIES per call, all
   * in one transaction). Never touches claim/phase/review/patch/blocked
   * fields; new rows get phase=null, reviewState='pending', staged=false.
   * The five commit-count fields (CPP-1.1) are written unconditionally
   * whenever supplied, same as authorLogin/headRef/title. Every entry is
   * keyed/stamped with the principal's write account (`accountOverride` is
   * an admin's explicit account).
   */
  census(
    principal: Principal,
    entries: CensusEntryInput[],
    accountOverride?: string,
  ): Promise<PullRequest[]>;
  /**
   * Max `mergedAt` (ISO string) among rows scoped to `repo` whose `origin`
   * is not null, or null when no such row exists — the incremental search
   * window POM-4.1's census sweep reads via GET /prs/census/cursor. Only rows
   * in `accountId` are considered. Bad repo format is 400, an out-of-scope
   * repo 403, a no-access-account principal 403.
   */
  getCensusCursor(
    principal: Principal,
    repo: string,
    accountOverride?: string,
  ): Promise<string | null>;
}

/** Parsed POST /prs/claim body; `claimedBy` is the raw admin-supplied value. */
export interface ClaimInput {
  repo: string;
  prNumber: number;
  commitSha: string;
  claimedBy?: unknown;
  phase?: PrPhase;
  prCreatedAt?: string;
  authorLogin?: string | null;
  headRef?: string | null;
  title?: string | null;
  authorIsBot?: boolean;
  hasAutomatedLabel?: boolean;
  hasShipwrightLabel?: boolean;
}

/** Parsed POST /prs/claim-next body; `agentId` is the raw admin-supplied value. */
export interface ClaimNextInput {
  agentId?: unknown;
  maxConcurrent: number;
}

/**
 * The claim() access rules: repo format then scope (400 for both), agent
 * principals' `claimedBy` pinned to their own id (unrestricted principals
 * supply it), and the account (resolveWriteAccount) resolved last so its 403/422 follows them.
 * Exported so in-memory fakes of PullRequestServiceLike enforce the same
 * rules as the real service.
 */
export function resolveClaimInput(
  principal: Principal,
  input: ClaimInput,
  accountOverride?: string,
): Omit<ClaimInput, "claimedBy"> & { claimedBy: string; accountId: string } {
  if (!isOrgRepo(input.repo)) {
    throw new BadRequestError(
      `repo '${input.repo}' must be in org/repo format`,
    );
  }
  assertRepoInScope(principal, input.repo);

  let claimedBy: string;
  if (principal.agentId !== null) {
    claimedBy = principal.agentId;
  } else {
    if (typeof input.claimedBy !== "string" || !input.claimedBy) {
      throw new BadRequestError("claimedBy is required");
    }
    claimedBy = input.claimedBy;
  }
  return {
    ...input,
    claimedBy,
    accountId: resolveWriteAccount(principal, accountOverride),
  };
}

/**
 * The claimNext() access rules: no-access-account principals are refused
 * (403), agent principals claim as their own id and only in-scope repos.
 * Exported for the same reason as resolveClaimInput().
 */
export function resolveClaimNextInput(
  principal: Principal,
  input: ClaimNextInput,
): {
  agentId: string;
  maxConcurrent: number;
  repos: string[] | undefined;
  accountScope: string | null;
} {
  assertAccountAccess(principal);

  let agentId: string;
  if (principal.agentId !== null) {
    agentId = principal.agentId;
  } else {
    if (typeof input.agentId !== "string" || !input.agentId) {
      throw new BadRequestError("agentId is required");
    }
    agentId = input.agentId;
  }
  return {
    agentId,
    maxConcurrent: input.maxConcurrent,
    repos:
      principal.agentId !== null ? (principal.repos ?? undefined) : undefined,
    accountScope: principal.accountId,
  };
}

/** Census scope (POM-1.1): bad format is 400, out-of-scope repo is 403. */
function assertCensusRepo(principal: Principal, repo: string): void {
  if (!isOrgRepo(repo)) {
    throw new BadRequestError(`repo '${repo}' must be in org/repo format`);
  }
  assertRepoInScopeForbidden(principal, repo);
}

/** census() access rules: account access (403), then every entry's repo. */
export function assertCanCensus(
  principal: Principal,
  entries: CensusEntryInput[],
): void {
  assertAccountAccess(principal);
  for (const entry of entries) assertCensusRepo(principal, entry.repo);
}

/** getCensusCursor() access rules: account access (403), then the repo. */
export function assertCanReadCensusCursor(
  principal: Principal,
  repo: string,
): void {
  assertAccountAccess(principal);
  assertCensusRepo(principal, repo);
}

/** A transition waiting for its transaction to commit: before, after, method, actor. */
type QueuedTransition = [
  PullRequest | null,
  PullRequest,
  string,
  string | null,
  BlockWrite,
];

export class PullRequestService implements PullRequestServiceLike {
  private queues = new WeakMap<object, QueuedTransition[]>();
  private linkedTasks?: LinkedTaskUnblocker;

  constructor(
    private prisma: PrismaClient,
    private clock: Clock = SystemClock(),
    private isUnbundled: UnbundledLookup = isUnbundledBranch,
    /**
     * Optional after-commit hook (pipeline-friction 1.3), called once per
     * recorded transition after the update has committed, never inside the
     * transaction. Errors it throws are logged as warnings and swallowed.
     */
    private onTransition?: TransitionCallback<PullRequest>,
  ) {}

  /**
   * Wire the task side of a symmetric unblock. Set once after construction
   * (TaskService is built with this service, so the reverse link can't be a
   * constructor argument). Without it unblock() clears only the PR record.
   */
  setLinkedTaskUnblocker(unblocker: LinkedTaskUnblocker | undefined): void {
    this.linkedTasks = unblocker;
  }

  // ─── Reads ─────────────────────────────────────────────────────────────────

  async list(
    principal: Principal,
    filters: PullRequestListFilters = {},
  ): Promise<PullRequestListResult> {
    const result = await this.listRows(principal, filters);
    if (filters.fields) {
      // Opt-in: only a projection naming `strictPerfect` pays for the two
      // derivation queries. The rows already carry its stored inputs
      // (PR_FIELDS_SPEC.derived); the route emits only the requested keys.
      if (!filters.fields.derived.has("strictPerfect")) return result;
      const withDefects = await this.withLinkedDefects(
        result.prs as PullRequest[],
      );
      return {
        ...result,
        prs: (await this.withOutcomeFields(
          withDefects,
          false,
        )) as typeof result.prs,
      };
    }
    let prs: PullRequestWithLinkedDefects[] = result.prs;
    if (filters.withLinkedDefects || filters.withOutcomeFields) {
      prs = await this.withLinkedDefects(prs);
    }
    if (filters.withOutcomeFields) {
      prs = await this.withOutcomeFields(prs, false);
    }
    return { ...result, prs };
  }

  /**
   * The PRs linked to a session's tasks, each with its Perfect PR verdict.
   * A PR is linked when a task's id equals its stored `taskId` or a task's
   * (repo, pr) names it, within `accountId`. The verdict exists only once the
   * PR has merged: a merged PR reports `perfectPr` (verdictOutcome),
   * `strictPerfect` (derived, see outcome-fields.ts) and `missedParts`; any
   * other PR reports null / null / []. Ordered by repo then PR number.
   */
  async lookupSessionPrVerdicts(
    accountId: string,
    tasks: { id: string; repo: string | null; pr: number | null }[],
  ): Promise<SessionPrVerdict[]> {
    if (tasks.length === 0) return [];
    const byRepo = new Map<string, number[]>();
    for (const t of tasks) {
      if (t.repo === null || t.pr === null) continue;
      const prs = byRepo.get(t.repo);
      if (prs) prs.push(t.pr);
      else byRepo.set(t.repo, [t.pr]);
    }
    const rows = await this.prisma.pullRequest.findMany({
      where: {
        accountId,
        OR: [
          { taskId: { in: tasks.map((t) => t.id) } },
          ...[...byRepo].map(([repo, prNumber]) => ({
            repo,
            prNumber: { in: prNumber },
          })),
        ],
      },
      orderBy: [{ repo: "asc" }, { prNumber: "asc" }],
    });
    const merged = rows.filter((r) => r.state === "merged");
    const derived = new Map<string, boolean | null>(
      (
        await this.withOutcomeFields(
          await this.withLinkedDefects(merged),
          false,
        )
      ).map((r) => [r.id, r.strictPerfect]),
    );
    return rows.map((r) => {
      const isMerged = r.state === "merged";
      return {
        repo: r.repo,
        prNumber: r.prNumber,
        state: r.state,
        perfectPr: isMerged ? (r.verdictOutcome ?? null) : null,
        strictPerfect: isMerged ? (derived.get(r.id) ?? null) : null,
        missedParts: isMerged ? r.verdictMissedParts : [],
      };
    });
  }

  /**
   * quality-recording 8.2: attach the derived outcome fields. Needs each row's
   * `linkedDefects` (see withLinkedDefects). `ciFailures` is the number of
   * pre-merge workflow results whose first attempt failed; null (unknown)
   * until the PR's CI has been checked. All inputs are batched, so a list
   * costs one extra CiCheckResult query. With `withCoverage` (single read
   * only) each row also gets `coverageLinesDelta`.
   */
  private async withOutcomeFields<
    T extends PullRequest & { linkedDefects?: number },
  >(rows: T[], withCoverage: boolean): Promise<(T & OutcomeFields)[]> {
    if (rows.length === 0) return [];
    const results = await this.prisma.ciCheckResult.findMany({
      where: {
        prRecordId: { in: rows.map((r) => r.id) },
        phase: "pre_merge",
      },
      select: { prRecordId: true, firstConclusion: true },
    });
    const ciFailures = new Map<string, number>();
    for (const r of results) {
      if (r.prRecordId === null || !isFailure(r.firstConclusion)) continue;
      ciFailures.set(r.prRecordId, (ciFailures.get(r.prRecordId) ?? 0) + 1);
    }
    const now = this.clock.now();
    return Promise.all(
      rows.map(async (r) => {
        const coverage = withCoverage ? await this.coverageForMerge(r) : null;
        const fields = deriveOutcomeFields({
          verdictOutcome: r.verdictOutcome,
          mergedAt: r.mergedAt ? new Date(r.mergedAt) : null,
          baseRed: r.ciBaseRed,
          linkedDefects: r.linkedDefects,
          frictionCounts: {
            ciFailures:
              r.ciCheckedAt == null ? null : (ciFailures.get(r.id) ?? 0),
            changeRequests: r.humanChangeRequests,
          },
          coverageAtMerge: coverage?.atMerge,
          priorDefaultBranchCoverage: coverage?.prior,
          now,
        });
        return { ...r, ...fields };
      }),
    );
  }

  /**
   * Lines coverage at the PR's merge commit and the latest earlier snapshot
   * on the same branch. The merge commit comes from the linked task's
   * `mergeCommit`; the default branch is the branch that merge-commit
   * snapshot was measured on (the store keeps no repo-level default branch).
   */
  private async coverageForMerge(
    pr: PullRequest,
  ): Promise<{ atMerge: number; prior: number | null } | null> {
    const task = await this.prisma.task.findFirst({
      where: {
        accountId: pr.accountId,
        repo: pr.repo,
        pr: pr.prNumber,
        mergeCommit: { not: null },
      },
      orderBy: { updatedAt: "desc" },
      select: { mergeCommit: true },
    });
    if (!task?.mergeCommit) return null;
    const atMerge = await this.prisma.coverageSnapshot.findUnique({
      where: {
        accountId_repo_commitSha: {
          accountId: pr.accountId,
          repo: pr.repo,
          commitSha: task.mergeCommit,
        },
      },
    });
    if (!atMerge) return null;
    const prior = await this.prisma.coverageSnapshot.findFirst({
      where: {
        accountId: pr.accountId,
        repo: pr.repo,
        branch: atMerge.branch,
        commitSha: { not: atMerge.commitSha },
        measuredAt: { lt: atMerge.measuredAt },
      },
      orderBy: [{ measuredAt: "desc" }, { id: "desc" }],
    });
    return { atMerge: atMerge.linesPct, prior: prior?.linesPct ?? null };
  }

  /**
   * quality-recording 7.1: attach `linkedDefects` - the number of non-cancelled
   * tasks (same account) whose `causedByPr` names the PR, never counting a task
   * for that same PR (its own repo + pr). Derived on read, one batched query.
   */
  private async withLinkedDefects<T extends PullRequest>(
    rows: T[],
  ): Promise<(T & { linkedDefects: number })[]> {
    if (rows.length === 0) return [];
    const refs = rows.map((r) => `${r.repo}#${r.prNumber}`);
    const tasks = await this.prisma.task.findMany({
      where: {
        accountId: { in: [...new Set(rows.map((r) => r.accountId))] },
        causedByPr: { in: refs },
        status: { not: "cancelled" },
      },
      select: { accountId: true, causedByPr: true, repo: true, pr: true },
    });
    const counts = new Map<string, number>();
    for (const t of tasks) {
      if (t.causedByPr === null) continue;
      // A task never counts as a defect of the PR it itself produces.
      if (
        t.pr !== null &&
        t.repo !== null &&
        t.causedByPr === `${t.repo}#${t.pr}`
      )
        continue;
      const key = `${t.accountId}|${t.causedByPr}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return rows.map((r) => ({
      ...r,
      linkedDefects: counts.get(`${r.accountId}|${r.repo}#${r.prNumber}`) ?? 0,
    }));
  }

  /**
   * `where` clause for the `session` filter: PRs whose stored `taskId` is a
   * task of the session, or that a task of the session points at by
   * (account, repo, pr). Matches nothing for a session with no tasks.
   */
  private async sessionWhere(
    principal: Principal,
    filters: PullRequestListFilters,
  ): Promise<Prisma.PullRequestWhereInput> {
    const tasks = await this.prisma.task.findMany({
      where: {
        session: filters.session,
        ...(isAccountScoped(principal.accountId)
          ? { accountId: principal.accountId }
          : {}),
      },
      select: { id: true, accountId: true, repo: true, pr: true },
    });
    if (tasks.length === 0) return { id: { in: [] } };
    const byRepo = new Map<
      string,
      { accountId: string; repo: string; prs: number[] }
    >();
    for (const t of tasks) {
      if (t.repo === null || t.pr === null) continue;
      const key = `${t.accountId}|${t.repo}`;
      const entry = byRepo.get(key);
      if (entry) entry.prs.push(t.pr);
      else
        byRepo.set(key, { accountId: t.accountId, repo: t.repo, prs: [t.pr] });
    }
    return {
      OR: [
        { taskId: { in: tasks.map((t) => t.id) } },
        ...[...byRepo.values()].map((e) => ({
          accountId: e.accountId,
          repo: e.repo,
          prNumber: { in: e.prs },
        })),
      ],
    };
  }

  private async listRows(
    principal: Principal,
    filters: PullRequestListFilters,
  ): Promise<PullRequestListResult> {
    const callerWhere: Prisma.PullRequestWhereInput = {};
    if (typeof filters.repo === "string" && filters.org === undefined) {
      // Preserves today's exact-match behavior for a single repo string.
      callerWhere.repo = filters.repo;
    } else if (filters.repo !== undefined || filters.org !== undefined) {
      Object.assign(
        callerWhere,
        buildRepoOrgWhere({
          repos: toArray(filters.repo),
          orgs: toArray(filters.org),
        }),
      );
    }
    if (filters.prNumber !== undefined) callerWhere.prNumber = filters.prNumber;
    if (filters.state)
      callerWhere.state = filters.state as PullRequest["state"];
    if (filters.reviewState)
      callerWhere.reviewState =
        filters.reviewState as PullRequest["reviewState"];
    if (filters.staged !== undefined) callerWhere.staged = filters.staged;
    if (filters.ready) callerWhere.claimedBy = null;
    if (filters.ciChecked !== undefined) {
      callerWhere.ciCheckedAt = filters.ciChecked ? { not: null } : null;
    }
    if (filters.origin && filters.origin.length > 0) {
      callerWhere.origin = { in: filters.origin };
    }
    if (filters.updatedSince || filters.updatedBefore) {
      callerWhere.updatedAt = {
        ...(filters.updatedSince
          ? { gte: parseUpdatedSince(filters.updatedSince) }
          : {}),
        ...(filters.updatedBefore
          ? { lt: parseTimestamp("updatedBefore", filters.updatedBefore) }
          : {}),
      };
    }
    if (filters.verdict) callerWhere.verdictOutcome = filters.verdict;

    // AND the token scope on top of the caller's own repo/org filters (never
    // merged into callerWhere — buildRepoOrgWhere may already own `AND`/`OR`).
    const scopeClauses: Prisma.PullRequestWhereInput[] = [];
    if (principal.repos) scopeClauses.push({ repo: { in: principal.repos } });
    if (filters.reposNarrowing)
      scopeClauses.push({ repo: { in: filters.reposNarrowing } });
    if (isAccountScoped(principal.accountId))
      scopeClauses.push({ accountId: principal.accountId });
    if (filters.anchorFrom || filters.anchorTo) {
      scopeClauses.push(prAnchorWhere(filters.anchorFrom, filters.anchorTo));
    }
    if (filters.verdictFrom || filters.verdictTo) {
      scopeClauses.push(
        verdictAnchorWhere(filters.verdictFrom, filters.verdictTo),
      );
    }
    if (filters.session !== undefined) {
      scopeClauses.push(await this.sessionWhere(principal, filters));
    }
    const where: Prisma.PullRequestWhereInput =
      scopeClauses.length > 0
        ? { AND: [callerWhere, ...scopeClauses] }
        : callerWhere;

    const limit = filters.limit ?? 50;
    const sortDir = filters.sort ?? ("asc" as const);
    const orderBy = [{ createdAt: sortDir }, { id: sortDir }];

    if (filters.blocked !== undefined) {
      // The blocked predicate depends on linked Task rows, which are joined
      // by (Task.repo, Task.pr) — there is no relation and no stored
      // PullRequest→Task column (PTL-3.1 dropped taskId) — so it can't be
      // expressed in the Prisma `where` above. Fetch every where-matching
      // candidate (unpaginated), compute the blocked signal in JS via a
      // single batched Task lookup, then paginate the filtered set — total
      // must reflect the post-filter count, not the raw Prisma count, or
      // pagination would be wrong.
      const candidates = (await this.prisma.pullRequest.findMany({
        where,
        orderBy,
        ...(filters.fields
          ? {
              // The blocked filter needs these regardless of what was asked for.
              select: {
                ...(filters.fields.select as Prisma.PullRequestSelect),
                accountId: true,
                repo: true,
                prNumber: true,
                blocked: true,
              },
            }
          : { include: { findings: true, events: true } }),
      } as Prisma.PullRequestFindManyArgs)) as unknown as PullRequest[];

      // Over-fetch on accountId × repo × prNumber (a cheap cross-product pre-filter,
      // since Prisma can't express "any of these (repo, pr) pairs" without
      // an OR-per-candidate query), then match exact pairs in JS below.
      const accountIds = [...new Set(candidates.map((pr) => pr.accountId))];
      const repos = [...new Set(candidates.map((pr) => pr.repo))];
      const prNumbers = [...new Set(candidates.map((pr) => pr.prNumber))];
      const tasks = candidates.length
        ? await this.prisma.task.findMany({
            where: {
              accountId: { in: accountIds },
              repo: { in: repos },
              pr: { in: prNumbers },
            },
            select: {
              accountId: true,
              repo: true,
              pr: true,
              status: true,
              branch: true,
              createdAt: true,
            },
          })
        : [];

      const tasksByPr = new Map<string, LinkedTaskBlockedInfo[]>();
      for (const task of tasks) {
        if (task.repo === null || task.pr === null) continue;
        const key = prKey(task.accountId, task.repo, task.pr);
        const bucket = tasksByPr.get(key);
        if (bucket) bucket.push(task);
        else tasksByPr.set(key, [task]);
      }

      // blocked=false is the exact complement of blocked=true.
      const wantBlocked = filters.blocked;
      const blockedPrs = candidates.filter(
        (pr) =>
          isPrBlocked(
            pr,
            rollupTasks(
              pr.repo,
              tasksByPr.get(prKey(pr.accountId, pr.repo, pr.prNumber)) ?? [],
              this.isUnbundled,
            ),
          ) === wantBlocked,
      );

      // The blocked set is derived in memory, so the cursor wraps an offset.
      const start =
        filters.cursor !== undefined ? decodeOffsetCursor(filters.cursor) : 0;
      const end = start + limit;
      return {
        prs: blockedPrs.slice(start, end),
        total: blockedPrs.length,
        limit,
        nextCursor: end < blockedPrs.length ? encodeOffsetCursor(end) : null,
      };
    }

    // The cursor is only a position (never a row lookup). ANDed in so it
    // can't clobber the caller's own OR/AND. `total` counts the un-cursored set.
    const pageWhere: Prisma.PullRequestWhereInput =
      filters.cursor !== undefined
        ? {
            AND: [where, cursorWhere(decodeCursor(filters.cursor), sortDir)],
          }
        : where;

    // Fetch limit+1 rows to learn whether another page exists.
    const pageQuery = {
      where: pageWhere,
      orderBy,
      take: limit + 1,
      // Projection pushes down to the query; cursor sort fields are always
      // part of `select` (see parseFields).
      ...(filters.fields
        ? { select: filters.fields.select as Prisma.PullRequestSelect }
        : { include: { findings: true, events: true } }),
    } as Prisma.PullRequestFindManyArgs;
    const [fetched, total] = filters.skipTotal
      ? [await this.prisma.pullRequest.findMany(pageQuery), null]
      : await this.prisma.$transaction([
          this.prisma.pullRequest.findMany(pageQuery),
          this.prisma.pullRequest.count({ where }),
        ]);
    const hasMore = fetched.length > limit;
    const prs = (hasMore
      ? fetched.slice(0, limit)
      : fetched) as unknown as PullRequest[];
    const last = prs[prs.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeCursor({ createdAt: last.createdAt, id: last.id })
        : null;

    return {
      prs: filters.ready ? await this.withLinkedPriority(prs) : prs,
      total: total ?? prs.length,
      limit,
      nextCursor,
    };
  }

  /**
   * Adds a normalized `priority` to each PR: the highest priority among the
   * tasks linked by (accountId, repo, pr), or `medium` when no task links it.
   * Derived on read — PullRequest has no priority column.
   */
  private async withLinkedPriority(prs: PullRequest[]): Promise<PullRequest[]> {
    if (prs.length === 0) return prs;
    const tasks = await this.prisma.task.findMany({
      where: {
        accountId: { in: [...new Set(prs.map((p) => p.accountId))] },
        repo: { in: [...new Set(prs.map((p) => p.repo))] },
        pr: { in: [...new Set(prs.map((p) => p.prNumber))] },
      },
      select: { accountId: true, repo: true, pr: true, priority: true },
    });
    const best = new Map<string, Priority>();
    for (const t of tasks) {
      if (t.repo === null || t.pr === null) continue;
      const key = prKey(t.accountId, t.repo, t.pr);
      const p = normalizePriority(t.priority);
      const cur = best.get(key);
      if (!cur || PRIORITIES.indexOf(p) > PRIORITIES.indexOf(cur))
        best.set(key, p);
    }
    return prs.map((pr) => ({
      ...pr,
      priority:
        best.get(prKey(pr.accountId, pr.repo, pr.prNumber)) ?? DEFAULT_PRIORITY,
    })) as unknown as PullRequest[];
  }

  async get(
    principal: Principal,
    id: string,
    opts: GetPullRequestOptions = {},
  ): Promise<PullRequestWithLinkedDefects | null> {
    if (opts.scopeRepos !== undefined && !isAdmin(principal)) {
      throw new BadRequestError("scopeRepos is admin-token only");
    }
    const row = await this.prisma.pullRequest.findUnique({
      where: { id },
      include: { findings: true, events: true },
    });
    if (row) assertCanAccessPullRequest(principal, row);
    if (!row) return row;
    if (opts.scopeRepos !== undefined && !opts.scopeRepos.includes(row.repo)) {
      throw new NotFoundError("pr not found");
    }
    const base = await this.getWithDerived(row, opts);
    if (!opts.expand?.length) return base;
    // Scope was asserted above: the joins are keyed by this PR and its account.
    return {
      ...base,
      expanded: await expandPullRequest(this.prisma, row, opts.expand),
    };
  }

  private async getWithDerived(
    row: PullRequest,
    opts: GetPullRequestOptions,
  ): Promise<PullRequestWithLinkedDefects> {
    if (!(opts.withLinkedDefects || opts.withOutcomeFields)) return row;
    const withDefects = (await this.withLinkedDefects([row]))[0] ?? row;
    if (!opts.withOutcomeFields) return withDefects;
    return (
      (
        await this.withOutcomeFields([withDefects], opts.withCoverage ?? false)
      )[0] ?? withDefects
    );
  }

  // ─── Writes ────────────────────────────────────────────────────────────────

  async listCiResults(
    principal: Principal,
    id: string,
  ): Promise<CiCheckResult[]> {
    await this.assertPrAccess(principal, id);
    return this.prisma.ciCheckResult.findMany({
      where: { prRecordId: id },
      orderBy: [{ commitSha: "asc" }, { workflowName: "asc" }],
    });
  }

  /** The principal's repo/account scope as a Prisma filter (mirrors assertCanAccessPullRequest). */
  private scopeWhere(principal: Principal): {
    repo?: { in: string[] };
    accountId?: string;
  } {
    return {
      ...(principal.repos !== null ? { repo: { in: principal.repos } } : {}),
      ...(principal.accountId !== null
        ? { accountId: principal.accountId }
        : {}),
    };
  }

  /** Masking 404 when the PR is missing or outside the principal's scope. */
  private async assertPrAccess(
    principal: Principal,
    id: string,
  ): Promise<void> {
    const row = await this.prisma.pullRequest.findUnique({
      where: { id },
      select: { repo: true, accountId: true },
    });
    if (!row) throw new NotFoundError("pr not found");
    assertCanAccessPullRequest(principal, row);
  }

  async update(
    principal: Principal,
    id: string,
    input: PullRequestUpdate,
  ): Promise<PullRequest> {
    const { ciResults, ciFinalize, ...data } = input;
    await this.assertPrAccess(principal, id);
    try {
      // Pipeline-friction 1.3: the pre-write snapshot the after-commit callback
      // needs. Skipped without a callback so the default path is unchanged.
      const before = this.onTransition
        ? await this.prisma.pullRequest.findUnique({ where: { id } })
        : null;
      const after =
        ciResults !== undefined
          ? // Results and the PR's own columns commit together.
            await this.prisma.$transaction((tx) =>
              this.applyUpdate(tx, id, data, {
                results: ciResults,
                finalize: ciFinalize === true,
              }),
            )
          : await this.applyUpdate(this.prisma, id, data);
      // Fired after the write (and any CI-results transaction) has committed.
      if (before) {
        await fireTransition(
          this.onTransition,
          before,
          after,
          "update",
          before.claimedBy ?? "system",
          blockWrite(data),
        );
      }
      return after;
    } catch (err: unknown) {
      throw this.translateNotFound(err, "pr not found");
    }
  }

  /**
   * Upserts the batch (one row per account, repo, commit and workflow name),
   * then derives the PR-level result from every result stored for the PR:
   * base-red per baseRedAfterMerge, and checked-at once none is pending (or
   * the caller finalizes). While a post-merge run is pending and the caller
   * has not finalized, base-red stays null and checked-at is left unset.
   */
  private async ciFields(
    db: Prisma.TransactionClient,
    id: string,
    results: CiResultInput[],
    finalize: boolean,
  ): Promise<Prisma.PullRequestUpdateInput> {
    const pr = await db.pullRequest.findUnique({
      where: { id },
      select: { accountId: true, repo: true },
    });
    if (!pr) throw new NotFoundError("pr not found");
    for (const input of results) {
      const r = normalizeCiResult(input);
      const key = {
        accountId_repo_commitSha_workflowName: {
          accountId: pr.accountId,
          repo: pr.repo,
          commitSha: r.commitSha,
          workflowName: r.workflowName,
        },
      };
      const fields = {
        prRecordId: id,
        phase: r.phase,
        firstConclusion: r.firstConclusion,
        finalConclusion: r.finalConclusion,
        attemptCount: r.attemptCount,
        verdict: r.verdict,
        classification: r.classification,
        failedJobNames: r.failedJobNames ?? Prisma.DbNull,
      };
      await db.ciCheckResult.upsert({
        where: key,
        create: {
          accountId: pr.accountId,
          repo: pr.repo,
          commitSha: r.commitSha,
          workflowName: r.workflowName,
          ...fields,
        },
        update: fields,
      });
    }

    const stored = await db.ciCheckResult.findMany({
      where: { prRecordId: id },
    });
    const pending = stored.some((r) => r.finalConclusion === null);
    const provisional = pending && !finalize;
    // A finalized PR judges only the runs that finished: a pending run is
    // stored as pending and is not a block.
    const judged: WorkflowResult[] = stored
      .filter((r) => !finalize || r.finalConclusion !== null)
      .map((r) => ({
        phase: r.phase,
        finalConclusion: r.finalConclusion,
        verdict: r.verdict,
      }));
    return {
      ciBaseRed: provisional ? null : baseRedAfterMerge(judged),
      ...(provisional ? {} : { ciCheckedAt: this.clock.now().toISOString() }),
    };
  }

  private async applyUpdate(
    db: Prisma.TransactionClient,
    id: string,
    data: Partial<PullRequest>,
    ci?: { results: CiResultInput[]; finalize: boolean },
  ): Promise<PullRequest> {
    {
      const updateData: Prisma.PullRequestUpdateInput = { ...data };

      // Lifting a block drops its code unless the caller sets one in the same write.
      if (data.blocked === false && data.blockedReasonCode === undefined) {
        updateData.blockedReasonCode = null;
      }

      // Quality recording 1.1: a commit count is written only when actually
      // supplied. null/undefined means "not fetched" — never overwrite a
      // stored count with it (and never coerce it to 0).
      // A PATCH that moves the PR into `blocked` stamps blockedAt. A
      // caller-supplied value wins; a PR already blocked keeps its own.
      if (data.blocked === true && data.blockedAt === undefined) {
        const existing = await db.pullRequest.findUnique({
          where: { id },
          select: { blocked: true },
        });
        if (existing && !existing.blocked) {
          updateData.blockedAt = this.clock.now().toISOString();
        }
      }

      if (updateData.commitsAtOpen == null) delete updateData.commitsAtOpen;
      if (updateData.commitsAtMerge == null) delete updateData.commitsAtMerge;

      // When a caller transitions reviewState to 'approved' and hasn't already
      // supplied readyForMergeAt, stamp it now rather than leaving it to be
      // set lazily on the next claim/claimNext. claimNext's
      // COALESCE(...) NULLS LAST ordering tolerates an unset value, but setting
      // it at the actual approval moment keeps the merge-readiness ordering
      // accurate for PRs that sit approved-but-unclaimed for a while.
      if (
        data.reviewState === "approved" &&
        data.readyForMergeAt === undefined
      ) {
        const existing = await db.pullRequest.findUnique({
          where: { id },
          select: { readyForMergeAt: true },
        });
        if (existing && existing.readyForMergeAt === null) {
          updateData.readyForMergeAt = this.clock.now().toISOString();
        }
      }

      // When a review session transitions reviewState to 'posted' or
      // 'approved' it is done with the record, so release its claim in the same
      // write — mirroring the state:'merged' block below. Review skills
      // historically left claimedBy/claimedAt/heartbeatAt/phase set and relied
      // on a follow-up release call that agents often skipped; a claim left
      // dangling past the reaper TTL then got reaped and its reviewState
      // regressed, re-dispatching a duplicate review (app-vitals/shipwright#1016).
      if (data.reviewState === "posted" || data.reviewState === "approved") {
        updateData.claimedBy = null;
        updateData.claimedAt = null;
        updateData.heartbeatAt = null;
        updateData.phase = null;
      }

      // merge.md's merge-completion PATCH transitions state to 'merged' —
      // explicitly release the claim in the same call, mirroring patch()'s
      // always-release behavior. Defense-in-depth: claimNext()'s WHERE clause
      // already excludes state:'merged' records, so this is currently
      // harmless if omitted, but keeps claim state consistent regardless.
      // 'closed' gets the same treatment (CHU-2.1's PR state reconciler PATCHes
      // both merged and closed records and relies on this to clear claim
      // fields without having to send them explicitly, since claimedBy/
      // claimedAt/heartbeatAt are not in the PATCH allowlist in routes/prs.ts).
      if (data.state === "merged" || data.state === "closed") {
        updateData.claimedBy = null;
        updateData.claimedAt = null;
        updateData.heartbeatAt = null;
        updateData.phase = null;

        // A terminal PR's block is stale and floods unblock triage (BKH-2.1).
        // Closed: always clear. Merged: clear only patch-phase reasons — keep
        // merge-phase ones. A caller that sets blocked/blockedReason in the
        // same PATCH wins.
        if (data.blocked === undefined && data.blockedReason === undefined) {
          if (data.state === "closed") {
            Object.assign(updateData, CLEARED_BLOCK_FIELDS);
          } else {
            const existing = await db.pullRequest.findUnique({
              where: { id },
              select: { blocked: true, blockedReason: true },
            });
            if (
              existing?.blocked &&
              isPatchPhaseBlockReason(existing.blockedReason)
            ) {
              Object.assign(updateData, CLEARED_BLOCK_FIELDS);
            }
          }
        }
      }

      // Quality recording 3.1: stamp the verdict in the same write as the
      // transition (or the late commit count) that triggers it.
      Object.assign(updateData, await this.verdictFields(id, data));

      if (ci) {
        Object.assign(
          updateData,
          await this.ciFields(db, id, ci.results, ci.finalize),
        );
      }

      return await db.pullRequest.update({
        where: { id },
        data: updateData,
      });
    }
  }

  /**
   * Verdict columns to write alongside an update() (quality recording 3.1), or
   * {} when nothing should change. Evaluates when the PR transitions to
   * merged/closed, and again when a commit count (open or merge) arrives for an already
   * terminal PR whose outcome is still blank. Only origin=shipwright PRs get a
   * verdict, and perfect/missed/closed_without_merge are final: later activity
   * never rewrites the outcome, the parts or the missed list.
   */
  private async verdictFields(
    id: string,
    data: Partial<PullRequest>,
  ): Promise<Prisma.PullRequestUpdateInput> {
    const transition = data.state === "merged" || data.state === "closed";
    const lateCount = data.commitsAtMerge != null || data.commitsAtOpen != null;
    if (!transition && !lateCount) return {};

    const existing = await this.prisma.pullRequest.findUnique({
      where: { id },
    });
    if (!existing || existing.origin !== "shipwright") return {};

    const state = data.state ?? existing.state;
    if (state !== "merged" && state !== "closed") return {};
    const prior = existing.verdictOutcome;
    // Final outcomes (perfect, missed, closed_without_merge) never change.
    if (prior != null && prior !== "blank") return {};
    // A late count only re-evaluates a blank verdict; it never creates one
    // for a PR that was never evaluated (no backfill).
    if (!transition && prior !== "blank") return {};

    // Effective post-update values: the incoming write over the stored row.
    const pick = <K extends keyof PullRequest>(key: K): PullRequest[K] =>
      key in data && data[key] !== undefined
        ? (data[key] as PullRequest[K])
        : existing[key];
    const reviewState = pick("reviewState");

    const tasks = await this.prisma.task.findMany({
      where: {
        accountId: existing.accountId,
        repo: existing.repo,
        pr: existing.prNumber,
      },
      select: { ciFixAttempts: true },
    });

    const verdict = computePrVerdict({
      merged: state === "merged",
      commitsAtOpen: pick("commitsAtOpen"),
      commitsAtMerge: pick("commitsAtMerge"),
      linkedTaskCiFixAttempts: tasks.map((t) => t.ciFixAttempts),
      reviewed:
        pick("reviewedAt") != null ||
        pick("reviewCycles") > 0 ||
        reviewState === "posted" ||
        reviewState === "approved",
      patchCycles: pick("patchCycles"),
    });
    return {
      verdictOutcome: verdict.outcome,
      verdictCommits: verdict.commits,
      verdictCi: verdict.ci,
      verdictReview: verdict.review,
      verdictMissedParts: verdict.missedParts,
      verdictEvaluatedAt: this.clock.now().toISOString(),
    };
  }

  // ─── Claim / liveness ─────────────────────────────────────────────────────

  /**
   * Atomically claim a PR using a Prisma transaction.
   *
   * phase defaults to 'review'. Phase-specific behaviour:
   *   - review (default): sets reviewState='in_progress', phase='review';
   *     on first creation of the record, also stamps readyForReviewAt=now
   *     (mirrors claimNext()'s behaviour for pre-existing records)
   *   - patch: sets phase='patch', claim fields; does NOT touch reviewState
   *   - merge: sets phase='merge', claim fields, sets readyForMergeAt=now if null
   *     (MPD-1.1); does NOT touch reviewState
   *
   * Conflict detection:
   *   - Same commitSha AND claimedBy IS NOT NULL for same phase → 409. Staleness of
   *     the existing claim's heartbeat is never checked inline here — a stale claim
   *     still blocks; only the reaper (a separate process) adjudicates staleness and
   *     clears stale claims asynchronously.
   *   - Legacy review path: claimedBy IS NOT NULL AND same commitSha AND
   *     reviewState !== 'pending' → 409
   *
   * Origin stamping (POM-1.2): after the claim write succeeds (update or
   * create branch), looks up whether a Task row exists for (accountId, repo,
   * prNumber),
   * derives a PrOrigin via deriveOrigin() (a task-row match always wins,
   * taking precedence over any author/branch-based signal), and calls
   * stampOrigin() with the same `tx` so it's atomic with the claim write.
   * stampOrigin()'s first-write-wins contract means this is safe to call on
   * every claim — an already-set origin is never overwritten, while
   * authorLogin/headRef/title are refreshed to the latest supplied value
   * every time. The final `record` returned is stampOrigin()'s return value,
   * not the raw claim-write result, so the API response reflects the
   * freshly-stamped fields.
   */
  async claim(
    principal: Principal,
    input: ClaimInput,
    accountOverride?: string,
  ): Promise<{ status: 200 | 201; record: PullRequest }> {
    const {
      repo,
      prNumber,
      commitSha,
      claimedBy,
      phase = "review",
      prCreatedAt,
      authorLogin,
      headRef,
      title,
      authorIsBot,
      hasAutomatedLabel,
      hasShipwrightLabel,
      accountId,
    } = resolveClaimInput(principal, input, accountOverride);
    const now = this.clock.now().toISOString();

    const result = await this.transact(async (tx) => {
      const existing = await tx.pullRequest.findUnique({
        where: { accountId_repo_prNumber: { accountId, repo, prNumber } },
      });

      if (existing) {
        // Build update payload based on phase
        const updateData: Prisma.PullRequestUpdateInput = {
          commitSha,
          claimedBy,
          claimedAt: now,
          heartbeatAt: now,
          phase,
        };

        if (phase === "review") {
          updateData.reviewState = "in_progress";
        } else if (phase === "merge") {
          // Set readyForMergeAt only if not already set
          if (existing.readyForMergeAt === null) {
            updateData.readyForMergeAt = now;
          }
        }
        // phase === 'patch': do NOT touch reviewState (preserve 'posted')

        // Re-validate the two conflict conditions in the UPDATE's own WHERE
        // clause so Postgres — holding the row lock at execution time — is the
        // sole arbiter of who wins a concurrent claim, not application-level JS
        // reading a possibly-stale findUnique() snapshot. Under READ COMMITTED
        // two racers could both pass a pre-update JS `if` against the same stale
        // read and the second writer would silently clobber the first's claim
        // (a lost-update race, CRF-1.1). Expressing the guards as negated WHERE
        // filters means the losing writer matches 0 rows and Prisma throws
        // P2025 instead — which we disambiguate into ConflictError vs
        // NotFoundError below.
        //
        // Conflict conditions (the UPDATE must match only when NEITHER holds):
        //   1. Modern phase guard: same commitSha AND already claimed AND same phase.
        //      Heartbeat staleness is not checked — a stale claim still blocks; only
        //      the reaper resolves staleness and clears stale claims.
        //   2. Legacy review guard (phase === 'review' only): already claimed, same
        //      commitSha, and reviewState !== 'pending' (covers the case where phase
        //      was not set yet). The claimedBy check keeps this guard from firing
        //      while the PR is idle (claimedBy: null) — e.g. after release()/
        //      complete() clear the claim — so a legitimate re-claim (such as the
        //      fresh-author-reply re-candidacy case) is not permanently blocked.
        const conflictConditions: Prisma.PullRequestWhereInput[] = [
          { commitSha, claimedBy: { not: null }, phase },
        ];
        if (phase === "review") {
          conflictConditions.push({
            commitSha,
            claimedBy: { not: null },
            reviewState: { not: "pending" },
          });
        }

        try {
          const record = await tx.pullRequest.update({
            where: {
              id: existing.id,
              NOT: { OR: conflictConditions },
            },
            data: updateData,
          });
          // Audit the claim transition against the pre-update snapshot, inside
          // the same tx (the CRF-1.1 WHERE-guard/conflict-detection logic above
          // is untouched — recordTransition only runs once the update succeeds).
          await this.recordTransition(
            tx,
            existing,
            record,
            "claim",
            claimedBy,
            NO_BLOCK_WRITE,
          );
          const stamped = await this.stampClaimOrigin(
            tx,
            accountId,
            repo,
            prNumber,
            authorLogin,
            headRef,
            title,
            authorIsBot,
            hasAutomatedLabel,
            hasShipwrightLabel,
          );
          return { status: 200 as const, record: stamped };
        } catch (err: unknown) {
          // The combined WHERE matched 0 rows → Prisma throws P2025. Distinguish
          // the two causes: the row still exists (a concurrent claim() now
          // satisfies a conflict condition — the expected outcome this fix
          // closes the race for) → ConflictError; the row was deleted entirely
          // (much rarer) → genuine NotFoundError.
          if (
            typeof err === "object" &&
            err !== null &&
            "code" in err &&
            (err as { code: string }).code === "P2025"
          ) {
            const stillExists = await tx.pullRequest.findUnique({
              where: { id: existing.id },
              select: { id: true },
            });
            if (stillExists) {
              throw new ConflictError(
                `pr ${repo}#${prNumber} is already claimed with the same commit`,
              );
            }
            throw new NotFoundError(`pr ${repo}#${prNumber} not found`);
          }
          throw err;
        }
      }

      // No existing record → create, stamped with the caller's accountId.
      // Guard against a concurrent INSERT winning the race: Postgres enforces
      // @@unique([accountId, repo, prNumber]) and the losing writer gets a
      // P2002. Map that to ConflictError(409) so callers see a clean error
      // instead of a raw 500. (Until SSP-6.4 drops the old
      // @@unique([repo, prNumber]), a different account's row for the same
      // repo#prNumber also trips P2002 here — same 409, no row is touched.)
      try {
        const createData: Prisma.PullRequestCreateInput = {
          accountId,
          repo,
          prNumber,
          commitSha,
          claimedBy,
          claimedAt: now,
          heartbeatAt: now,
          phase,
          // prCreatedAt is only ever set here, at record creation — it is
          // immutable thereafter (never touched by the update branch above),
          // matching the "read-only via the API" contract in docs/task-store.md.
          ...(prCreatedAt !== undefined ? { prCreatedAt } : {}),
        };

        if (phase === "review") {
          createData.reviewState = "in_progress";
          createData.readyForReviewAt = now;
        } else if (phase === "merge") {
          createData.readyForMergeAt = now;
        }

        await tx.pullRequest.create({ data: createData });
        const stamped = await this.stampClaimOrigin(
          tx,
          accountId,
          repo,
          prNumber,
          authorLogin,
          headRef,
          title,
          authorIsBot,
          hasAutomatedLabel,
          hasShipwrightLabel,
        );
        return { status: 201 as const, record: stamped };
      } catch (err: unknown) {
        if (
          typeof err === "object" &&
          err !== null &&
          "code" in err &&
          (err as { code: string }).code === "P2002"
        ) {
          throw new ConflictError(`pr ${repo}#${prNumber} is already claimed`);
        }
        throw err;
      }
    });

    return result;
  }

  /**
   * Touch heartbeatAt for liveness. Errors if the PR is missing.
   *
   * Deliberately writes NO audit event and stays outside a $transaction: a bare
   * heartbeat only ever changes heartbeatAt, which is excluded from the audit
   * trail (see computePrTransitionDiff), so recordTransition() would be a
   * guaranteed no-op here. Skipping it entirely keeps this hot liveness path a
   * single cheap UPDATE. (This is the concrete realization of acceptance
   * criterion 3: a bare heartbeat() writes zero event rows.)
   */
  async heartbeat(principal: Principal, id: string): Promise<PullRequest> {
    const now = this.clock.now().toISOString();
    try {
      // Scope rides in the UPDATE's WHERE (one query on this hot path): an
      // out-of-scope row matches nothing, so P2025 masks as the same 404.
      return await this.prisma.pullRequest.update({
        where: { id, ...this.scopeWhere(principal) },
        data: { heartbeatAt: now },
      });
    } catch (err: unknown) {
      throw this.translateNotFound(err, "pr not found");
    }
  }

  /** Mark a PR review as posted. Increments reviewCycles, sets reviewState=posted, reviewedAt, and readyForPatchAt, and releases the claim. */
  async complete(principal: Principal, id: string): Promise<PullRequest> {
    const now = this.clock.now().toISOString();
    try {
      return await this.transact(async (tx) => {
        // Capture the before-state up front — the actor is the current
        // claimant, which the same update clears to null.
        const before = await tx.pullRequest.findUnique({ where: { id } });
        if (before) assertCanAccessPullRequest(principal, before);
        const record = await tx.pullRequest.update({
          where: { id },
          data: {
            reviewCycles: { increment: 1 },
            reviewState: "posted",
            reviewedAt: now,
            readyForPatchAt: now,
            // The review session is done with the record, so release its claim
            // in the same write — mirroring update()'s posted/approved release.
            // This is the path the review flow actually uses
            // (POST /prs/:id/complete), so without the clear the claim lingers
            // until the reaper TTL and the stale-claim reap re-dispatches a
            // duplicate review (app-vitals/shipwright#1016).
            claimedBy: null,
            claimedAt: null,
            heartbeatAt: null,
            phase: null,
          },
        });
        await this.recordTransition(
          tx,
          before,
          record,
          "complete",
          before?.claimedBy ?? null,
          NO_BLOCK_WRITE,
        );
        return record;
      });
    } catch (err: unknown) {
      throw this.translateNotFound(err, "pr not found");
    }
  }

  /**
   * Increment patch cycles and always release the claim — the patch invocation
   * is complete regardless of outcome. Sets patchCycles+1, patchedAt=now, and
   * clears claimedBy/claimedAt/heartbeatAt/phase to null (mirrors release()'s
   * claim-clearing, extended to phase).
   *
   * reviewState reset is conditional on `commitSha`:
   *   - commitSha omitted: reviewState unconditionally resets to 'pending'
   *     (legacy behavior — preserved for callers not yet passing commitSha).
   *   - commitSha provided and differs from the record's stored commitSha: a
   *     real fix landed — reviewState resets to 'pending' and commitSha is
   *     updated to the new value.
   *   - commitSha provided and matches the record's stored commitSha: a no-op
   *     patch cycle — reviewState is left untouched entirely (absent from the
   *     update payload, so Prisma does not touch it).
   *
   * Root-cause fix for PR app-vitals/shipwright#1321's review pile-up: patch()
   * was unconditionally resetting reviewState even on no-op cycles, causing
   * findings to be re-reviewed forever.
   *
   * CI-failure streak tracking is entirely independent of the reviewState
   * logic above and self-contained (no linked-task lookup), mirroring
   * recordSkip()'s auto-block pattern:
   *   - ciFailureSignature omitted: lastCiFailureSignature/
   *     consecutiveCiFailureCount are left untouched (absent from the update
   *     payload) — covers merge-conflict/review-fix patch calls unrelated to
   *     CI.
   *   - ciFailureSignature provided and matches the record's stored
   *     lastCiFailureSignature: increments consecutiveCiFailureCount.
   *   - ciFailureSignature provided and differs (or none stored yet): resets
   *     consecutiveCiFailureCount to 1 and stores the new signature.
   *   - Crossing CI_FAILURE_BLOCK_THRESHOLD (3) on a matching-signature
   *     increment also sets blocked:true + a descriptive blockedReason, in the
   *     same request/update call. A reset never trips the threshold, even if
   *     the prior count was at/above it.
   */
  async patch(
    principal: Principal,
    id: string,
    commitSha?: string,
    ciFailureSignature?: string,
    stamp?: { pluginVersion?: string; stampModel?: string },
  ): Promise<PullRequest> {
    const now = this.clock.now().toISOString();

    const updateData: Prisma.PullRequestUpdateInput = {
      patchCycles: { increment: 1 },
      patchedAt: now,
      claimedBy: null,
      claimedAt: null,
      heartbeatAt: null,
      phase: null,
    };

    // Always read the before-state (rather than only when commitSha/
    // ciFailureSignature is provided as before): recordTransition needs a
    // "before" snapshot to diff against, and reading it inside the tx keeps the
    // audit atomic with the update. When neither optional arg is provided the
    // read also stands in for the update's own existence check.
    return await this.transact(async (tx) => {
      const existing = await tx.pullRequest.findUnique({ where: { id } });

      // A missing record is a NotFoundError regardless of which args were
      // passed. (Previously the no-arg path let the update's own P2025 surface
      // via translateNotFound; reading the record up front for the audit diff
      // means we detect the absence here and throw the same NotFoundError.)
      if (!existing) {
        throw new NotFoundError("pr not found");
      }
      assertCanAccessPullRequest(principal, existing);

      if (commitSha === undefined) {
        updateData.reviewState = "pending";
      } else if (existing.commitSha !== commitSha) {
        updateData.reviewState = "pending";
        updateData.commitSha = commitSha;
      }

      // First stamp wins across patch cycles; the stamp is read inside this
      // transaction and the row is only written while it holds none.
      if (
        (stamp?.pluginVersion !== undefined ||
          stamp?.stampModel !== undefined) &&
        existing.patchPluginVersion == null &&
        existing.patchStampModel == null
      ) {
        updateData.patchPluginVersion = stamp.pluginVersion ?? null;
        updateData.patchStampModel = stamp.stampModel ?? null;
      }

      if (ciFailureSignature !== undefined) {
        if (existing.lastCiFailureSignature === ciFailureSignature) {
          updateData.consecutiveCiFailureCount = { increment: 1 };
          const newCount = existing.consecutiveCiFailureCount + 1;
          if (newCount >= CI_FAILURE_BLOCK_THRESHOLD) {
            updateData.blocked = true;
            updateData.blockedReason = `Auto-blocked after ${newCount} consecutive patch cycles hitting the same CI failure (${ciFailureSignature})`;
          }
        } else {
          updateData.consecutiveCiFailureCount = 1;
          updateData.lastCiFailureSignature = ciFailureSignature;
        }
      }

      const record = await tx.pullRequest.update({
        where: { id },
        data: updateData,
      });
      await this.recordTransition(
        tx,
        existing,
        record,
        "patch",
        existing.claimedBy ?? null,
        blockWrite(updateData),
      );
      return record;
    });
  }

  /**
   * Atomically find the oldest unclaimed eligible PR and claim it.
   *
   * Steps (all in one transaction):
   *   1. Count active claims by agentId — if >= maxConcurrent, return null
   *   2. Find oldest unclaimed eligible PR ordered by
   *      COALESCE(readyForReviewAt, readyForPatchAt, readyForMergeAt) ASC
   *      WHERE claimedBy IS NULL AND state='open' AND reviewState IN ('pending','posted','approved')
   *   3. Determine phase from reviewState: pending→review, posted→patch, approved→merge
   *   4. Set readyForReviewAt=now if null (first claim)
   *   5. Claim with the appropriate phase
   *   6. Return {pr, phase}
   */
  async claimNext(
    principal: Principal,
    input: ClaimNextInput,
  ): Promise<{ pr: PullRequest; phase: PrPhase } | null> {
    const {
      agentId,
      maxConcurrent,
      repos,
      accountScope: accountId,
    } = resolveClaimNextInput(principal, input);
    const now = this.clock.now();
    const nowIso = now.toISOString();
    // Cutoff for "fresh" heartbeat — mirrors the reaper's own default
    // (DEFAULT_CLAIM_TTL_MS in task-store/src/claim-ttl.ts).
    const cutoffMs = resolveClaimTtlMs();
    const cutoff = new Date(now.getTime() - cutoffMs).toISOString();

    return this.transact(async (tx) => {
      // Step 1: Count active claims by this agent
      const activeCount = await tx.pullRequest.count({
        where: {
          claimedBy: agentId,
          heartbeatAt: { gt: cutoff },
        },
      });

      if (activeCount >= maxConcurrent) {
        return null;
      }

      // Step 2: Find oldest unclaimed eligible PR via raw SQL for COALESCE ordering.
      // When repos is provided, filter in SQL so out-of-scope PRs don't block
      // in-scope work (application-layer filtering would return null on first
      // out-of-scope hit without examining remaining rows).
      const repoFilter =
        repos && repos.length > 0
          ? Prisma.sql`AND "repo" = ANY(${repos})`
          : Prisma.sql``;

      // SSP-6.6: a scoped caller only ever claims its own account's PRs, even
      // for an identical repo string. null/undefined = unrestricted (admin).
      const accountFilter = isAccountScoped(accountId)
        ? Prisma.sql`AND "accountId" = ${accountId}`
        : Prisma.sql``;

      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT id
          FROM "PullRequest"
         WHERE "claimedBy" IS NULL
           AND "state" = 'open'
           AND "reviewState" IN ('pending', 'posted', 'approved')
           ${repoFilter}
           ${accountFilter}
         ORDER BY COALESCE("readyForReviewAt", "readyForPatchAt", "readyForMergeAt") ASC NULLS LAST,
                  "createdAt" ASC
         LIMIT 1
      `;

      if (rows.length === 0) {
        return null;
      }

      const targetId = rows[0].id;

      // Step 3: Fetch full record to determine phase
      const target = await tx.pullRequest.findUnique({
        where: { id: targetId },
      });
      if (!target) return null; // concurrent claim took it

      // Determine phase from reviewState
      let phase: PrPhase;
      if (target.reviewState === "pending") {
        phase = "review";
      } else if (target.reviewState === "posted") {
        phase = "patch";
      } else {
        phase = "merge"; // approved
      }

      // Step 4 & 5: Build claim update
      const updateData: Prisma.PullRequestUpdateInput = {
        claimedBy: agentId,
        claimedAt: nowIso,
        heartbeatAt: nowIso,
        phase,
      };

      if (phase === "review") {
        updateData.reviewState = "in_progress";
        // Set readyForReviewAt=now if this is the first time
        if (target.readyForReviewAt === null) {
          updateData.readyForReviewAt = nowIso;
        }
      } else if (phase === "merge") {
        if (target.readyForMergeAt === null) {
          updateData.readyForMergeAt = nowIso;
        }
      }
      // patch: preserve reviewState='posted', no readyForPatchAt change here

      const pr = await tx.pullRequest.update({
        where: {
          id: targetId,
          claimedBy: null, // optimistic lock — ensures we win the race
        },
        data: updateData,
      });

      // Audit the claim transition against the pre-claim snapshot (`target`),
      // inside the same tx as the update above. Actor is the claiming agent.
      await this.recordTransition(
        tx,
        target,
        pr,
        "claimNext",
        agentId,
        NO_BLOCK_WRITE,
      );

      return { pr, phase };
    });
  }

  /**
   * Unclaim a PR — always clears claim fields (claimedBy/claimedAt/heartbeatAt).
   * reviewState is reset to 'pending' only if it is not already a terminal
   * value ('posted' or 'approved'); a terminal reviewState is left untouched.
   *
   * Without this guard, a caller racing /complete or a direct PATCH that just
   * set reviewState='posted'/'approved' would have that terminal verdict
   * clobbered back to 'pending' by a subsequent release(), causing
   * check-review / /shipwright:review to re-process a PR that was already
   * reviewed and terminally verdicted on GitHub (18+ documented recurrences,
   * app-vitals/shipwright CHU-2.3). Mirrors the same terminal-state guard
   * already used by update() (posted/approved release, ~line 191) and
   * patch()'s no-op-cycle guard (~line 411), and StaleClaimReaper.reap()'s
   * equivalent SQL CASE expression.
   */
  async release(principal: Principal, id: string): Promise<PullRequest> {
    // Existence check stays outside the transaction (preserves the existing
    // synchronous-NotFoundError-before-any-write behavior), but is used only
    // for that check now — the audit `before` snapshot is re-read inside the
    // transaction below so a concurrent write in the gap can't produce a
    // stale `oldValue` in the persisted PullRequestEvent row.
    const existsCheck = await this.prisma.pullRequest.findUnique({
      where: { id },
    });
    if (!existsCheck) {
      throw new NotFoundError("pr not found");
    }
    assertCanAccessPullRequest(principal, existsCheck);

    try {
      return await this.transact(async (tx) => {
        const existing = await tx.pullRequest.findUnique({ where: { id } });
        if (!existing) {
          throw new NotFoundError("pr not found");
        }

        const updateData: Prisma.PullRequestUpdateInput = {
          claimedBy: null,
          claimedAt: null,
          heartbeatAt: null,
        };
        if (
          existing.reviewState !== "posted" &&
          existing.reviewState !== "approved"
        ) {
          updateData.reviewState = "pending";
        }

        const record = await tx.pullRequest.update({
          where: { id },
          data: updateData,
        });
        // Actor is whoever held the claim being given up.
        await this.recordTransition(
          tx,
          existing,
          record,
          "release",
          existing.claimedBy ?? null,
          NO_BLOCK_WRITE,
        );
        return record;
      });
    } catch (err: unknown) {
      throw this.translateNotFound(err, "pr not found");
    }
  }

  /**
   * Release every stale PR review claim (StaleClaimReaper's PR half).
   * System-only: requires the unrestricted principal. A claim is stale when
   * its heartbeatAt is older than `cutoffIso`, or — never having beaten — its
   * claimedAt is. The claim fields and phase are always cleared, but
   * reviewState only regresses to 'pending' when it is still
   * 'pending'/'in_progress' (an unfinished review); a record already at
   * 'posted'/'approved' keeps it — regressing it there re-dispatches a
   * duplicate review (app-vitals/shipwright#1016). One bulk UPDATE; no
   * PullRequestEvent rows or transitions are recorded (unchanged behavior).
   *
   * Returns the number of PR records reaped.
   */
  async reapStaleClaims(
    principal: Principal,
    cutoffIso: string,
  ): Promise<number> {
    if (!isAdmin(principal)) {
      throw new ForbiddenError(
        "reapStaleClaims requires an unrestricted principal",
      );
    }
    return this.prisma.$executeRaw`
      UPDATE "PullRequest"
      SET "reviewState" = CASE
            WHEN "reviewState" IN ('pending', 'in_progress')
              THEN 'pending'::"PrReviewState"
            ELSE "reviewState"
          END,
          "claimedBy" = NULL,
          "claimedAt" = NULL,
          "heartbeatAt" = NULL,
          "phase" = NULL,
          "updatedAt" = now()
      WHERE "claimedBy" IS NOT NULL
        AND (
          ("heartbeatAt" IS NOT NULL AND "heartbeatAt" < ${cutoffIso})
          OR
          ("heartbeatAt" IS NULL AND "claimedAt" IS NOT NULL AND "claimedAt" < ${cutoffIso})
        )
    `;
  }

  /**
   * Record a skip: atomically increments skipCount and sets lastSkippedAt.
   * When the new skipCount crosses SKIP_BLOCK_THRESHOLD (3), also sets
   * blocked:true + a descriptive blockedReason in the same request — self
   * contained, no linked-task lookup needed. Every call increments
   * regardless of current count (not a guard), and re-checks the threshold
   * each time in case a prior resetSkip() brought the count back down.
   *
   * `reason` (optional) is stored as lastSkipReason and named in the
   * auto-block text (`Auto-blocked after N consecutive skips: {reason}`). The
   * streak stays a plain increment — unlike TaskService.recordSkip(), a
   * differing reason does not reset it. Without a reason, lastSkipReason is
   * cleared and the generic text is used.
   */
  async recordSkip(
    principal: Principal,
    id: string,
    reason?: string,
  ): Promise<PullRequest> {
    const now = this.clock.now().toISOString();
    try {
      return await this.transact(async (tx) => {
        // Snapshot before the first update so the audit diff spans the whole
        // recordSkip (both the increment and any threshold auto-block).
        const before = await tx.pullRequest.findUnique({ where: { id } });
        if (before) assertCanAccessPullRequest(principal, before);
        let updated = await tx.pullRequest.update({
          where: { id },
          data: {
            skipCount: { increment: 1 },
            lastSkippedAt: now,
            lastSkipReason: reason ?? null,
          },
        });
        let blockData: { blockedReason?: string } = {};
        if (updated.skipCount >= SKIP_BLOCK_THRESHOLD) {
          const latestReview = await tx.prFinding.findFirst({
            where: { prRecordId: id, source: "review" },
            orderBy: { createdAt: "desc" },
            select: { id: true },
          });
          const blockedReason = reason
            ? `Auto-blocked after ${updated.skipCount} consecutive skips: ${reason}`
            : `Auto-blocked after ${updated.skipCount} consecutive skips (dispatched but found nothing to do)`;
          blockData = { blockedReason };
          updated = await tx.pullRequest.update({
            where: { id },
            data: {
              blocked: true,
              blockedReason,
              blockedHeadSha: updated.commitSha ?? updated.reviewedCommitSha,
              blockedReviewId: latestReview?.id ?? null,
              blockedAt: now,
              lastAutoBlockReason: blockedReason,
              lastAutoBlockedAt: now,
            },
          });
        }
        // Actor is the claim holder if any; recordSkip can fire on unclaimed
        // PRs (no actor in scope at the route), in which case attribute to
        // "system".
        await this.recordTransition(
          tx,
          before,
          updated,
          "recordSkip",
          before?.claimedBy ?? "system",
          blockWrite(blockData),
        );
        return updated;
      });
    } catch (err: unknown) {
      throw this.translateNotFound(err, "pr not found");
    }
  }

  /**
   * Reset skip tracking — sets skipCount back to 0 and lastSkippedAt to null.
   * If the PR is currently blocked AND its blockedReason matches the
   * skip-auto-block message pattern set by recordSkip() (contains
   * "consecutive skips") or the patch no-progress escalation prefix
   * (PATCH_NO_PROGRESS_REASON_PREFIX), also clears blocked:false and blockedReason:null
   * in the same update — giving a human-retried PR a way back into
   * candidacy. The preserved lastAutoBlockReason/lastAutoBlockedAt history
   * (PSL-3.1) is never cleared. A block set by a different mechanism (e.g. the CI-failure-
   * streak auto-block in patch()) is left untouched.
   */
  async resetSkip(principal: Principal, id: string): Promise<PullRequest> {
    // Existence check stays outside the transaction (preserves the existing
    // synchronous-NotFoundError-before-any-write behavior), but is used only
    // for that check now — the audit `before` snapshot is re-read inside the
    // transaction below so a concurrent write in the gap can't produce a
    // stale `oldValue` in the persisted PullRequestEvent row.
    const existsCheck = await this.prisma.pullRequest.findUnique({
      where: { id },
    });
    if (!existsCheck) {
      throw new NotFoundError("pr not found");
    }
    assertCanAccessPullRequest(principal, existsCheck);

    try {
      return await this.transact(async (tx) => {
        const existing = await tx.pullRequest.findUnique({ where: { id } });
        if (!existing) {
          throw new NotFoundError("pr not found");
        }

        const updateData: Prisma.PullRequestUpdateInput = {
          skipCount: 0,
          lastSkippedAt: null,
          lastSkipReason: null,
        };
        if (
          existing.blocked &&
          (existing.blockedReason?.includes("consecutive skips") ||
            existing.blockedReason?.startsWith(PATCH_NO_PROGRESS_REASON_PREFIX))
        ) {
          updateData.blocked = false;
          updateData.blockedReason = null;
          updateData.blockedReasonCode = null;
        }

        const record = await tx.pullRequest.update({
          where: { id },
          data: updateData,
        });
        await this.recordTransition(
          tx,
          existing,
          record,
          "resetSkip",
          existing.claimedBy ?? "system",
          blockWrite(updateData),
        );
        return record;
      });
    } catch (err: unknown) {
      throw this.translateNotFound(err, "pr not found");
    }
  }

  /**
   * Human-driven unblock (UBL-1.2): atomically clears a block regardless of
   * which mechanism set it. A single conditional updateMany (WHERE id AND
   * blocked=true) resets blocked, blockedReason, blockedHeadSha, skipCount,
   * lastSkippedAt, consecutiveCiFailureCount and lastCiFailureSignature —
   * the CI-streak counter/signature must go too, otherwise the next patch()
   * would re-trip the threshold. Throws NotFoundError when the PR is missing
   * and ConflictError when it is not currently blocked (never a silent
   * no-op). The preserved lastAutoBlock* history is left untouched. Records
   * PullRequestEvent rows (method "unblock") in the same transaction.
   */
  async unblock(principal: Principal, id: string): Promise<PullRequest> {
    let afterCommit: () => Promise<void> = async () => {};
    const result = await this.transact(async (tx) => {
      const before = await tx.pullRequest.findUnique({ where: { id } });
      if (!before) {
        throw new NotFoundError("pr not found");
      }
      assertCanAccessPullRequest(principal, before);
      const cleared = before.blocked
        ? await this.clearBlockInTx(tx, before)
        : null;
      // Linked tasks are resolved live (not via a stored id) so every task of
      // a bundle is covered. A closed-unmerged PR with a blocked linked task
      // fails the whole unblock with the task endpoint's 409 (explicit `to`
      // required): nothing is half-applied, and the task can still be
      // unblocked explicitly via POST /tasks/:id/unblock.
      const linked = await this.linkedTasks?.unblockLinkedTasksInTx(tx, {
        repo: before.repo,
        prNumber: before.prNumber,
        accountId: before.accountId,
      });
      if (!cleared && (linked?.tasks.length ?? 0) === 0) {
        throw new ConflictError("pr is not currently blocked");
      }
      if (linked) afterCommit = linked.afterCommit;
      return cleared ?? before;
    }, this.linkedTasks?.txOptions);
    await afterCommit();
    return result;
  }

  /**
   * Clear the block on the PR record keyed by `key` inside the caller's
   * transaction (the task-entry half of a symmetric unblock). Resolves null
   * when there is no such record or it is not blocked. The caller must await
   * `afterCommit` once its transaction has committed.
   */
  async unblockBlockedPrInTx(
    tx: Prisma.TransactionClient,
    key: PrKey,
  ): Promise<{ pr: PullRequest; afterCommit: () => Promise<void> } | null> {
    const before = await tx.pullRequest.findFirst({
      where: {
        repo: key.repo,
        prNumber: key.prNumber,
        accountId: key.accountId,
        blocked: true,
      },
    });
    if (!before) return null;
    const queue: QueuedTransition[] = [];
    this.queues.set(tx, queue);
    const pr = await this.clearBlockInTx(tx, before);
    if (!pr) return null;
    return {
      pr,
      afterCommit: async () => {
        for (const transition of queue) {
          await fireTransition(this.onTransition, ...transition);
        }
      },
    };
  }

  /** See PrOriginStamper.fireBlockTransition. */
  async fireBlockTransition(
    before: PullRequest,
    after: PullRequest,
    method: string,
    actor: string | null,
    write: BlockWrite,
  ): Promise<void> {
    await fireTransition(
      this.onTransition,
      before,
      after,
      method,
      actor,
      write,
    );
  }

  /** unblock()'s PR write: reset the block columns, record the transition. Null when it lost a race. */
  private async clearBlockInTx(
    tx: Prisma.TransactionClient,
    before: PullRequest,
  ): Promise<PullRequest | null> {
    const id = before.id;
    const { count } = await tx.pullRequest.updateMany({
      where: { id, blocked: true },
      data: {
        blocked: false,
        blockedReason: null,
        blockedHeadSha: null,
        skipCount: 0,
        lastSkippedAt: null,
        lastSkipReason: null,
        consecutiveCiFailureCount: 0,
        lastCiFailureSignature: null,
      },
    });
    if (count === 0) return null;
    let after = await tx.pullRequest.findUnique({ where: { id } });
    if (!after) {
      throw new NotFoundError("pr not found");
    }
    // The block's reason code goes with it. A separate write, only when a
    // code was stored, so a block without one costs nothing extra.
    if (after.blockedReasonCode) {
      after = await tx.pullRequest.update({
        where: { id },
        data: { blockedReasonCode: null },
      });
    }
    await this.recordTransition(
      tx,
      before,
      after,
      "unblock",
      before.claimedBy ?? "system",
      NO_BLOCK_WRITE,
    );
    return after;
  }

  /**
   * Record a required-dispatch gate outcome as one PullRequestEvent row
   * (`field: "gate"`, `newValue` = gateEventValue(input)). In `report` mode
   * that is the only write. In `enforce` mode (review-dispatch-gate-4.1) the
   * PR row is also updated per computeGateTransition() and each changed
   * field gets its own event row (method "recordGate"), all in the same
   * transaction so history shows why a review was withdrawn or a PR held /
   * blocked. The read and the writes share a transaction so a missing PR is a
   * clean 404 rather than a P2003 FK violation.
   */
  async recordClosingMessage(
    principal: Principal,
    id: string,
    input: ClosingMessageInput,
    actor: string,
  ): Promise<PullRequest> {
    return await this.transact(async (tx) => {
      const pr = await tx.pullRequest.findUnique({ where: { id } });
      if (!pr) throw new NotFoundError("pr not found");
      assertCanAccessPullRequest(principal, pr);
      await tx.pullRequestEvent.create({
        data: {
          prRecordId: id,
          field: CLOSING_MESSAGE_EVENT_FIELD,
          oldValue: null,
          newValue: closingMessageEventValue(input),
          actor,
          method: CLOSING_MESSAGE_EVENT_METHOD,
          at: this.clock.now().toISOString(),
        },
      });
      return pr;
    });
  }

  async recordGate(
    principal: Principal,
    id: string,
    input: GateOutcomeInput,
    actor: string,
  ): Promise<PullRequest> {
    return await this.transact(async (tx) => {
      const enforce = input.mode === "enforce";
      if (enforce) {
        // Serialize concurrent gate calls on this PR so the event-derived miss
        // count below cannot miss a concurrent call's event.
        const locked = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "PullRequest" WHERE id = ${id} FOR UPDATE
        `;
        if (locked.length === 0) throw new NotFoundError("pr not found");
      }
      const pr = await tx.pullRequest.findUnique({ where: { id } });
      if (!pr) {
        throw new NotFoundError("pr not found");
      }
      assertCanAccessPullRequest(principal, pr);
      const at = this.clock.now().toISOString();
      // Derived before this call's own event is written.
      const priorMisses = enforce
        ? consecutiveGateMisses(
            await tx.pullRequestEvent.findMany({
              where: {
                prRecordId: id,
                field: GATE_EVENT_FIELD,
                method: GATE_EVENT_METHOD,
              },
              orderBy: [{ at: "desc" }, { createdAt: "desc" }, { id: "desc" }],
              take: GATE_EVENT_LOOKBACK,
              select: { newValue: true },
            }),
          )
        : 0;
      await tx.pullRequestEvent.create({
        data: {
          prRecordId: id,
          field: GATE_EVENT_FIELD,
          oldValue: null,
          newValue: gateEventValue(input),
          actor,
          method: GATE_EVENT_METHOD,
          at,
        },
      });
      if (!enforce) return pr;

      // The response carries the derived count as `gateMissCount` (the
      // column is no longer written); the agent's reaction reads it.
      const gateMissCount = gateMissCountAfter(input.outcome, priorMisses);
      const t = computeGateTransition({
        phase: input.phase,
        outcome: input.outcome,
        missing: input.missing,
        consecutiveMisses: priorMisses,
      });
      const data: Prisma.PullRequestUpdateManyMutationInput =
        t.action === "withdraw-review"
          ? { reviewState: "pending" }
          : (gatePrBlockChange(pr, t, at) ?? {});
      if (Object.keys(data).length === 0) return { ...pr, gateMissCount };

      // A gate block or clear never carries a reason code, and a stale one must not outlive the block.
      if ("blocked" in data) {
        (data as Prisma.PullRequestUpdateManyMutationInput).blockedReasonCode =
          null;
      }
      const after = await tx.pullRequest.update({ where: { id }, data });
      this.queueTransition(
        tx,
        pr,
        after,
        "recordGate",
        actor,
        blockWrite(data),
      );
      for (const change of gateFieldChanges(pr, after, GATE_PR_FIELDS)) {
        await tx.pullRequestEvent.create({
          data: {
            prRecordId: id,
            ...change,
            actor,
            method: GATE_EVENT_METHOD,
            at,
          },
        });
      }
      return { ...after, gateMissCount };
    });
  }

  /**
   * Append a PrFinding row to a PR — a single unlocked INSERT, race-safe
   * against concurrent writers (see the schema.prisma comment on PrFinding
   * for the rationale: a JSON-array read-modify-write PATCH is not race-safe,
   * a plain INSERT is). Validates the PR exists first via an explicit
   * findUnique() check (rather than letting a bad prRecordId surface as a
   * Prisma P2003 FK-violation error) so callers get a clean 404 via
   * NotFoundError, matching the translateNotFound pattern used elsewhere.
   *
   * Server-side source/disposition authority enforcement (source:'patch' may
   * only submit disposition:'rejected' or 'resolved') lives in the route handler
   * (routes/prs.ts), consistent with this codebase's existing pattern of
   * validating request fields inline in the handler before calling the
   * service (see claimRoute's repo/prNumber/commitSha checks).
   *
   * `at` defaults to this.clock.now() when the caller omits it, keeping the
   * route handler thin (mirrors this.clock usage elsewhere in this class).
   */
  async appendFinding(
    principal: Principal,
    prId: string,
    data: AppendFindingInput,
  ): Promise<PrFinding> {
    await this.assertPrAccess(principal, prId);

    return this.prisma.prFinding.create({
      data: {
        prRecordId: prId,
        ref: data.ref,
        disposition: data.disposition,
        source: data.source,
        evidence: data.evidence,
        at: data.at ?? this.clock.now().toISOString(),
        agentId: data.agentId ?? null,
      },
    });
  }

  /**
   * Fetch a PR's PullRequestEvent audit trail (PSA-1.2), ordered by `at`
   * ascending (oldest first) — uses the (prRecordId, at) index (PSA-1.1).
   * Existence-checks the PR first (mirrors appendFinding()) so a missing PR
   * surfaces as a clean NotFoundError rather than an empty result being
   * indistinguishable from "PR exists but has zero events".
   */
  async getEvents(
    principal: Principal,
    prId: string,
    opts: { limit?: number; cursor?: string } = {},
  ): Promise<GetEventsResult> {
    await this.assertPrAccess(principal, prId);

    const limit = opts.limit ?? 50;
    const pageWhere: Prisma.PullRequestEventWhereInput =
      opts.cursor !== undefined
        ? {
            AND: [
              { prRecordId: prId },
              keyCursorWhere(decodeKeyCursor(opts.cursor), "asc", "at"),
            ],
          }
        : { prRecordId: prId };

    // Fetch limit+1 rows to learn whether another page exists.
    const [fetched, total] = await this.prisma.$transaction([
      this.prisma.pullRequestEvent.findMany({
        where: pageWhere,
        orderBy: [{ at: "asc" }, { id: "asc" }],
        take: limit + 1,
      }),
      this.prisma.pullRequestEvent.count({ where: { prRecordId: prId } }),
    ]);
    const hasMore = fetched.length > limit;
    const events = hasMore ? fetched.slice(0, limit) : fetched;
    const last = events[events.length - 1];
    const nextCursor =
      hasMore && last ? encodeKeyCursor({ key: last.at, id: last.id }) : null;

    return { events, total, nextCursor };
  }

  /**
   * Given a batch of (accountId, repo, prNumber) keys — typically every
   * linked-PR reference across a set of tasks, each carrying its task's own
   * accountId — return the subset of prNumbers whose
   * PullRequest record has `blocked === true`, in ONE query. Built for
   * SessionService.list()/get() (SESH-2.2): computeSessionRollup()'s
   * `prBlockedSet` param needs exactly this signal, and batching the lookup
   * across an entire session list avoids a per-session round trip.
   *
   * Deliberately narrower than the private isPrBlocked()/list({blocked:true})
   * pair above: this does NOT also consult linked-task status. Callers here
   * already have the full task set for their own use (SessionService reads
   * every Task row for the sessions it's rolling up) and
   * computeSessionRollup's classifyWaiting() independently checks
   * `task.status === "blocked"` with higher precedence than pr_blocked — so
   * re-deriving task-blocked-ness inside this helper would be redundant.
   *
   * Mirrors list()'s `{blocked:true}` branch: over-fetch on the repo ×
   * prNumber cross-product (Prisma can't express "any of these (repo, pr)
   * pairs" without an OR-per-pair query), then filter exact pairs in JS via
   * the shared prKey() helper. Returns a Set of prNumbers ONLY (not repo+
   * prNumber pairs) — matches computeSessionRollup's prBlockedSet shape,
   * itself a pre-existing limitation carried over from SESH-2.1 (a task's pr
   * field alone, without its repo, is what's compared against the set).
   */
  async lookupBlockedPrNumbers(
    pairs: BlockedPrLookupKey[],
  ): Promise<Set<number>> {
    if (pairs.length === 0) return new Set();

    const accountIds = [...new Set(pairs.map((p) => p.accountId))];
    const repos = [...new Set(pairs.map((p) => p.repo))];
    const prNumbers = [...new Set(pairs.map((p) => p.prNumber))];
    const rows = await this.prisma.pullRequest.findMany({
      where: {
        accountId: { in: accountIds },
        repo: { in: repos },
        prNumber: { in: prNumbers },
        blocked: true,
      },
      select: { accountId: true, repo: true, prNumber: true },
    });

    const exactPairs = new Set(
      pairs.map((p) => prKey(p.accountId, p.repo, p.prNumber)),
    );
    const result = new Set<number>();
    for (const row of rows) {
      if (exactPairs.has(prKey(row.accountId, row.repo, row.prNumber))) {
        result.add(row.prNumber);
      }
    }
    return result;
  }

  // ─── Origin metrics (POM-1.1 / POM-1.2) ─────────────────────────────────────

  /**
   * claim()'s origin-stamping tail call (POM-1.2): looks up whether a Task
   * row in the same account links (repo, prNumber), derives a PrOrigin via deriveOrigin() (a
   * task-row match always wins over any author/branch-based signal), and
   * calls stampOrigin() against the same `tx` so the origin write is atomic
   * with the claim write that preceded it. Returns stampOrigin()'s record —
   * the final value claim() returns to its caller.
   */
  private async stampClaimOrigin(
    tx: Prisma.TransactionClient,
    accountId: string,
    repo: string,
    prNumber: number,
    authorLogin: string | null | undefined,
    headRef: string | null | undefined,
    title: string | null | undefined,
    authorIsBot?: boolean,
    hasAutomatedLabel?: boolean,
    hasShipwrightLabel?: boolean,
  ): Promise<PullRequest> {
    const linkedTask = await tx.task.findFirst({
      where: { accountId, repo, pr: prNumber },
      select: { id: true },
    });
    const origin = deriveOrigin({
      hasLinkedTask: linkedTask !== null,
      authorLogin,
      headRef,
      authorIsBot,
      hasAutomatedLabel,
      hasShipwrightLabel,
    });
    return this.stampOrigin(
      repo,
      prNumber,
      { origin, authorLogin, headRef, title },
      tx,
      accountId,
    );
  }

  async stampOrigin(
    repo: string,
    prNumber: number,
    data: StampOriginInput,
    client: PullRequestTxClient | undefined,
    accountId: string,
  ): Promise<PullRequest> {
    const entry: CensusEntryInput = { repo, prNumber, ...data };
    if (client) {
      return this.upsertOriginFields(client, entry, accountId);
    }
    return this.prisma.$transaction((tx) =>
      this.upsertOriginFields(tx, entry, accountId),
    );
  }

  async census(
    principal: Principal,
    entries: CensusEntryInput[],
    accountOverride?: string,
  ): Promise<PullRequest[]> {
    const accountId = resolveWriteAccount(principal, accountOverride);
    assertCanCensus(principal, entries);
    if (entries.length > MAX_CENSUS_ENTRIES) {
      throw new BadRequestError(
        `census accepts at most ${MAX_CENSUS_ENTRIES} entries per call (received ${entries.length}) — split the batch`,
      );
    }
    return this.prisma.$transaction(async (tx) => {
      const results: PullRequest[] = [];
      for (const entry of entries) {
        results.push(await this.upsertOriginFields(tx, entry, accountId));
      }
      return results;
    });
  }

  async getCensusCursor(
    principal: Principal,
    repo: string,
    accountOverride?: string,
  ): Promise<string | null> {
    const accountId = resolveWriteAccount(principal, accountOverride);
    assertCanReadCensusCursor(principal, repo);
    const row = await this.prisma.pullRequest.findFirst({
      where: {
        accountId,
        repo,
        origin: { not: null },
        mergedAt: { not: null },
      },
      orderBy: { mergedAt: "desc" },
      select: { mergedAt: true },
    });
    return row?.mergedAt ?? null;
  }

  /**
   * Core upsert shared by stampOrigin() and census(): findUnique by the
   * (accountId, repo, prNumber) unique key (new rows are stamped with
   * `accountId`), then either update (authorLogin/headRef/
   * title/state/mergedAt/prCreatedAt/commitCount/commitsDocsRefresh/
   * commitsReviewPatch/commitsCiFix/commitsImplementation written
   * unconditionally when supplied; origin only when currently null) or
   * create (new rows pick up the schema's own phase=null/
   * reviewState='pending'/staged=false defaults — left absent from
   * createData rather than restated here, so a future default change
   * doesn't need updating in two places).
   *
   * Deliberately does NOT call recordTransition()/write PullRequestEvent
   * rows — stampOrigin/census are metrics-plumbing writes, not pipeline
   * lifecycle transitions, and origin/authorLogin/headRef/title are not in
   * pr-transition-diff.ts's AUDITED_FIELDS allowlist.
   *
   * A concurrent create race (two callers upserting the same never-before-
   * seen (accountId, repo, prNumber) at once) surfaces as Prisma P2002; the loser
   * retries once as a plain update against the now-existing row rather than
   * surfacing a 409 — stampOrigin/census are idempotent upserts, not claims.
   */
  private async upsertOriginFields(
    client: PullRequestTxClient,
    entry: CensusEntryInput,
    accountId: string,
  ): Promise<PullRequest> {
    const {
      repo,
      prNumber,
      origin,
      taskId,
      authorLogin,
      headRef,
      title,
      state,
      mergedAt,
      prCreatedAt,
      commitCount,
      commitsDocsRefresh,
      commitsReviewPatch,
      commitsCiFix,
      commitsImplementation,
    } = entry;

    const existing = await client.pullRequest.findUnique({
      where: { accountId_repo_prNumber: { accountId, repo, prNumber } },
    });

    // First-write-wins: only apply `origin` when it was supplied AND the
    // target row (if any) doesn't already have a non-null origin.
    const resolvedOrigin =
      origin !== undefined && (!existing || existing.origin === null)
        ? origin
        : undefined;

    // Same first-write-wins rule for the linking task id.
    const resolvedTaskId =
      taskId !== undefined && (!existing || existing.taskId === null)
        ? taskId
        : undefined;

    if (existing) {
      const updateData: Prisma.PullRequestUpdateInput = {};
      if (authorLogin !== undefined) updateData.authorLogin = authorLogin;
      if (headRef !== undefined) updateData.headRef = headRef;
      if (title !== undefined) updateData.title = title;
      if (state !== undefined) updateData.state = state;
      if (mergedAt !== undefined) updateData.mergedAt = mergedAt;
      if (prCreatedAt !== undefined) updateData.prCreatedAt = prCreatedAt;
      if (commitCount !== undefined) updateData.commitCount = commitCount;
      if (commitsDocsRefresh !== undefined)
        updateData.commitsDocsRefresh = commitsDocsRefresh;
      if (commitsReviewPatch !== undefined)
        updateData.commitsReviewPatch = commitsReviewPatch;
      if (commitsCiFix !== undefined) updateData.commitsCiFix = commitsCiFix;
      if (commitsImplementation !== undefined)
        updateData.commitsImplementation = commitsImplementation;
      if (resolvedOrigin !== undefined) updateData.origin = resolvedOrigin;
      if (resolvedTaskId !== undefined) updateData.taskId = resolvedTaskId;

      if (Object.keys(updateData).length === 0) return existing;

      return client.pullRequest.update({
        where: { id: existing.id },
        data: updateData,
      });
    }

    try {
      return await client.pullRequest.create({
        data: {
          accountId,
          repo,
          prNumber,
          authorLogin: authorLogin ?? null,
          headRef: headRef ?? null,
          title: title ?? null,
          origin: resolvedOrigin ?? null,
          taskId: resolvedTaskId ?? null,
          ...(state !== undefined ? { state } : {}),
          mergedAt: mergedAt ?? null,
          prCreatedAt: prCreatedAt ?? null,
          commitCount: commitCount ?? null,
          commitsDocsRefresh: commitsDocsRefresh ?? null,
          commitsReviewPatch: commitsReviewPatch ?? null,
          commitsCiFix: commitsCiFix ?? null,
          commitsImplementation: commitsImplementation ?? null,
        },
      });
    } catch (err: unknown) {
      if (
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        (err as { code: string }).code === "P2002"
      ) {
        // Lost a concurrent create race — the row now exists; retry once as
        // a plain update against it.
        return this.upsertOriginFields(client, entry, accountId);
      }
      throw err;
    }
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────────

  /**
   * Write the audit trail for a single mutation: diff `before` vs `after` and
   * insert one PullRequestEvent row per changed, auditable field. Runs on the
   * same `tx` the source update ran on, so the event rows land atomically with
   * the field change (or not at all).
   *
   * heartbeatAt-only changes produce zero rows (see computePrTransitionDiff);
   * a create-path `before === null` also produces zero rows. Every row is
   * stamped with the same `at` timestamp from the injected Clock so an entire
   * transition's rows share one instant, and carries the `method` name and
   * `actor` that drove the write for later diagnostics.
   */
  private async recordTransition(
    tx: PrismaTxClient,
    before: PullRequest | null,
    after: PullRequest,
    method: string,
    actor: string | null,
    write: BlockWrite,
  ): Promise<void> {
    this.queueTransition(tx, before, after, method, actor, write);
    const changes = computePrTransitionDiff(before, after);
    if (changes.length === 0) return;
    const at = this.clock.now().toISOString();
    for (const change of changes) {
      await tx.pullRequestEvent.create({
        data: {
          prRecordId: after.id,
          field: change.field,
          oldValue: change.oldValue,
          newValue: change.newValue,
          actor,
          method,
          at,
        },
      });
    }
  }

  /**
   * Run `fn` in a `$transaction`, then, only once it has committed, hand each
   * transition queued on its `tx` to `onTransition`. A rollback queues nothing
   * and fires nothing. Callback failures never reach the caller (see
   * fireTransition).
   */
  private async transact<T>(
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    opts?: { timeout?: number },
  ): Promise<T> {
    const queue: QueuedTransition[] = [];
    const result = await this.prisma.$transaction(async (tx) => {
      this.queues.set(tx, queue);
      return fn(tx);
    }, opts);
    for (const transition of queue) {
      await fireTransition(this.onTransition, ...transition);
    }
    return result;
  }

  /** Queue a transition for `transact` to fire after commit; no-op with no callback. */
  private queueTransition(
    tx: object,
    before: PullRequest | null,
    after: PullRequest,
    method: string,
    actor: string | null,
    write: BlockWrite,
  ): void {
    if (!this.onTransition) return;
    this.queues.get(tx)?.push([before, after, method, actor, write]);
  }

  /** Map Prisma's P2025 (record not found) to a NotFoundError; re-throw the rest. */
  private translateNotFound(err: unknown, message: string): unknown {
    if (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code: string }).code === "P2025"
    ) {
      return new NotFoundError(message);
    }
    return err;
  }
}
