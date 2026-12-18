/**
 * task-store/src/routes/prs.ts
 * PR tracking routes — review claim/heartbeat/complete/patch/release lifecycle.
 *
 * Returns an OpenAPIHono sub-app mounted at /prs by app.ts. Auth is applied by
 * the parent app, so these handlers assume the caller is already authenticated.
 *
 * Agent tokens (agentId set) are repo-scoped:
 *   - writes validate that the PR's repo is in c.get('repos')
 *   - GET /prs is filtered to c.get('repos') (ANDed with ?repo/?org)
 *   - /prs/:id/* routes 404 when the PR's repo is out of scope (same as missing)
 *   - repos === [] means zero access (never "all"); POST /prs/claim → 400,
 *     POST /prs/census + GET /prs/census/cursor → 403, /prs/:id/* → 404
 * Admin tokens (agentId null) have no restrictions.
 *
 * Routes:
 *   GET    /prs               list (?repo, ?org, ?prNumber, ?state, ?reviewState, ?staged, ?ready, ?ciChecked, ?blocked, ?fields, ?sort)
 *                              — ?repo and ?org accept repeated query params (e.g. ?repo=a&repo=b)
 *   POST   /prs/claim         atomic claim (201 new, 200 update, 409 conflict)
 *   POST   /prs/claim-next    atomic find-and-claim oldest eligible PR (200+{pr,phase} or 204)
 *   GET    /prs/:id           fetch one (404 when missing)
 *   PATCH  /prs/:id           update fields
 *   POST   /prs/:id/heartbeat touch heartbeatAt
 *   POST   /prs/:id/complete  reviewState=posted
 *   POST   /prs/:id/patch     patchCycles++, reviewState=pending (conditionally on commitSha); optional ciFailureSignature tracks a CI-failure streak, auto-blocking at threshold
 *   POST   /prs/:id/release   unclaim → reviewState=pending
 *   POST   /prs/:id/skip      increment skipCount (optional {reason} stored as lastSkipReason), auto-block at threshold
 *   POST   /prs/:id/skip/reset  reset skipCount back to 0; also clears blocked/blockedReason
 *                                but only when blockedReason matches the skip-auto-block pattern
 *   POST   /prs/:id/unblock   atomically clear any block + skip/CI-streak counters (409 unless blocked, 404 when missing)
 *   POST   /prs/:id/findings  append a PrFinding row {ref, disposition, source, evidence, at?}
 *                              — source:"patch" may only submit disposition:"rejected" or
 *                              "resolved" (400 on "superseded"); source:"review" may submit any
 *                              disposition. A patch "resolved" entry is fixed-thread evidence
 *                              only — no consumer treats it as settling a finding
 *   POST   /prs/:id/closing-message  record a run's closing message {runId, phase?, message, statedReasons?, stepsRan?}
 *                              as a PullRequestEvent (field "closingMessage"); no other state changes
 *   POST   /prs/:id/gate      record a required-dispatch gate outcome {phase, outcome, missing[], mode, reason?, runId?, statedReasons?, stepsRan?}
 *                              as a PullRequestEvent (field "gate"); report mode changes no other state
 *   GET    /prs/:id/events    fetch a PR's PullRequestEvent audit trail (?limit, ?cursor; returns nextCursor),
 *                              ordered by `at` ascending (oldest first)
 *   GET    /prs/:id/ci-results  list the CI workflow results recorded for the PR (PATCH /prs/:id takes ciResults)
 *   POST   /prs/:id/review-passes  record one review pass (an outcome row per reviewer + a row per
 *                              finding) in one transaction, keyed by commitSha or reviewCycle;
 *                              a resend replaces the pass (200), a new key is 201. Separate from
 *                              the findings ledger; off the MCP surface.
 *   GET    /prs/:id/review-passes  list the PR's passes, oldest first (?commitSha, ?reviewCycle)
 *   PUT    /prs/:id/review-passes/:passKey/github-review-id  set the posted GitHub review id on an existing
 *                              pass (idempotent; an id already set is kept; 404 when the pass is missing)
 */

import { readJson } from "@app-vitals/agent-lib/http";
import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import {
  resolveAccountScope,
  resolveWriteAccountId,
} from "../account-scope.ts";
import {
  adminReposNarrowing,
  NO_ACCESS_ACCOUNT_ID,
  type TaskStoreAuthEnv,
} from "../auth.ts";
import { type CiResultInput, ciResultsInputError } from "../ci-results.ts";
import { withCommitsAfterOpen } from "../commits-after-open.ts";
import { BadRequestError, ForbiddenError, NotFoundError } from "../errors.ts";
import { gateInputError } from "../gate.ts";
import {
  HUMAN_FRICTION_FIELDS,
  humanFrictionInputError,
} from "../human-friction.ts";
import type {
  PrFindingDisposition,
  PrFindingSource,
  PrState,
  PullRequest,
} from "../index.ts";
import { Prisma, PrOrigin, PrPhase } from "../index.ts";
import {
  assertProjectedLimit,
  type FieldsSpec,
  parseFieldsParam,
  projectRecord,
} from "../lib/fields-projection.ts";
import {
  ACCOUNT_REQUIRED_RESPONSE,
  CensusBodySchema,
  CensusCursorQuerySchema,
  CensusCursorResponseSchema,
  CensusResponseSchema,
  CiCheckResultListResponseSchema,
  ClaimNextBodySchema,
  ClaimNextResponseSchema,
  ClaimPrBodySchema,
  ClosingMessageBodySchema,
  CreateFindingBodySchema,
  ErrorSchema,
  GateBodySchema,
  PatchPrBodySchema,
  PrEventsQuerySchema,
  PrEventsResponseSchema,
  PrFindingSchema,
  PrIdParamSchema,
  PrListQuerySchema,
  PrListResponseSchema,
  PullRequestSchema,
  RecordReviewPassBodySchema,
  ReviewPassKeyParamSchema,
  ReviewPassListQuerySchema,
  ReviewPassListResponseSchema,
  ReviewPassSchema,
  SetReviewPassGithubReviewIdBodySchema,
  SkipBodySchema,
  UpdatePrBodySchema,
} from "../openapi-schemas.ts";
import {
  type CensusEntryInput,
  type GetPullRequestOptions,
  MAX_CENSUS_ENTRIES,
  type PullRequestServiceLike,
  type PullRequestUpdate,
  type PullRequestWithLinkedDefects,
} from "../pull-request-service.ts";
import { reviewPassInputError } from "../review-pass.ts";
import type { ReviewPassServiceLike } from "../review-pass-service.ts";
import { isOrgRepo } from "../validate.ts";
import { moveReasonCode } from "./reason-code-field.ts";

// repos === null means admin token — bypass scope check; still enforce format.
function validateRepo(repo: unknown, repos: string[] | null): void {
  if (repo === undefined || repo === null) return;
  if (typeof repo !== "string" || !isOrgRepo(repo)) {
    throw new BadRequestError(`repo '${repo}' must be in org/repo format`);
  }
  if (repos !== null && !repos.includes(repo)) {
    throw new BadRequestError(`repo '${repo}' is not in this agent's scope`);
  }
}

// Census-specific repo scope check (POM-1.1): format violations are still
// 400 (matches validateRepo() above), but an out-of-scope repo is 403 —
// deliberately NOT reusing validateRepo()'s own 400-for-everything shape,
// per POM-1.1's acceptance criteria for POST /prs/census and
// GET /prs/census/cursor.
function validateCensusRepoScope(repo: string, repos: string[] | null): void {
  if (!isOrgRepo(repo)) {
    throw new BadRequestError(`repo '${repo}' must be in org/repo format`);
  }
  if (repos !== null && !repos.includes(repo)) {
    throw new ForbiddenError(`repo '${repo}' is not in this agent's scope`);
  }
}

// Derived from the runtime PrOrigin enum rather than hand-listed, so this
// stays in sync with the Prisma schema without a second literal to update.
const PR_ORIGIN_VALUES = new Set<string>(Object.values(PrOrigin));
// Valid pipeline phases, derived from the Prisma PrPhase enum so a dropped
// value (e.g. `deploy`, MPD-3.5) is rejected with a 400 rather than reaching
// Prisma and surfacing as a raw 500.
const PR_PHASE_VALUES = new Set<string>(Object.values(PrPhase));
function isPrPhase(value: unknown): value is PrPhase {
  return typeof value === "string" && PR_PHASE_VALUES.has(value);
}

/** Parse a raw census-entry value into a nullable-or-undefined string field:
 * a real string or explicit null are passed through; anything else
 * (undefined, wrong type) becomes undefined ("leave untouched"). */
function stringOrNull(value: unknown): string | null | undefined {
  if (typeof value === "string" || value === null) return value;
  return undefined;
}

/** Parse a raw census-entry value into a nullable-or-undefined integer field:
 * a real integer or explicit null are passed through; anything else
 * (undefined, wrong type, non-integer) becomes undefined ("leave untouched"). */
function numberOrNull(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value === "number" && Number.isInteger(value)) return value;
  return undefined;
}

/** Parse a raw request-body value into a boolean-or-undefined field: a real
 * boolean is passed through; anything else (undefined, null, wrong type)
 * becomes undefined. Unlike stringOrNull/numberOrNull these fields (POF-1.1's
 * `authorIsBot`/`hasAutomatedLabel`/`hasShipwrightLabel`) are pure
 * deriveOrigin() inputs, not persisted/refreshed columns, so there's no
 * "explicit null clears it" semantics to preserve. */
function boolOrUndefined(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

/**
 * `?fields=` catalogue for GET /prs: every PullRequest column (derived from the
 * Prisma enum so it cannot drift) plus the `findings` and `events` relations
 * the unprojected list embeds. Cursor sort fields (createdAt, id) are always
 * selected so keyset pagination works whether or not they are requested.
 */
export const PR_FIELDS_SPEC: FieldsSpec = {
  stored: [
    ...Object.values(Prisma.PullRequestScalarFieldEnum),
    "findings",
    "events",
  ],
  // strictPerfect needs the outcome inputs plus the PR ref linkedDefects keys on.
  derived: {
    strictPerfect: [
      "accountId",
      "repo",
      "prNumber",
      "verdictOutcome",
      "mergedAt",
      "ciBaseRed",
      "ciCheckedAt",
      "humanChangeRequests",
    ],
  },
  always: ["id"],
  sortFields: ["createdAt", "id"],
  maxLimit: 1000,
};

// ─── Route definitions ────────────────────────────────────────────────────────

const listRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["PRs"],
  summary: "List pull requests",
  description:
    "Returns `{ prs, total, limit, nextCursor }`. `nextCursor` is an opaque cursor — pass it back as `?cursor=` to fetch the next page; it is `null` on the last page. A malformed cursor is a 400. Keyset order is (createdAt, id); `?blocked=true` wraps an internal offset in the cursor. `?fields=a,b` projects each record to exactly `id` plus the named fields (unknown field: 400; `limit` up to 1000 only with `fields`) — see the `fields` parameter; it composes with `?ready` and `?blocked` and leaves cursors unchanged. `?ready=true` returns only unclaimed PRs (`claimedBy IS NULL`); `?blocked=true` returns PRs where `pr.blocked===true` OR a linked task has `status='blocked'` (resolved live via `(Task.repo, Task.pr)`, so a PR shared by several bundled tasks is blocked if any one of them is). `repo`/`org` are repeatable query params combined via AND; `sort` orders by `createdAt` (`asc` default). Agent tokens only see PRs in their configured repos (ANDed with `repo`/`org`); `repos: []` means zero access and returns an empty list (`total: 0`), never all PRs. Admin tokens see all. Each unprojected record also carries the derived `mainGreen`, `held` and `strictPerfect`. Under `?fields=` only `strictPerfect` is available, and only when named (derived with the service clock; it is `true`, `false` or `null` for unknown); `mainGreen` and `held` are not returned; `coverageLinesDelta` is always `null` on a list - read `GET /prs/:id` for it.",
  request: {
    query: PrListQuerySchema,
  },
  responses: {
    200: {
      content: { "application/json": { schema: PrListResponseSchema } },
      description: "List of pull requests",
    },
  },
});

const claimRoute = createRoute({
  method: "post",
  path: "/claim",
  tags: ["PRs"],
  summary: "Claim a pull request (atomic)",
  description:
    "Atomic via Postgres row locking, keyed on `(repo, prNumber)`. No existing record creates and returns `201` (a concurrent INSERT loser hits the `@@unique([repo, prNumber])` constraint and gets `409`). Against an existing record, the conflict conditions are re-checked inside the UPDATE's own WHERE clause so only one writer can win: same `commitSha` + same `phase` + already claimed by another agent returns `409` (phase locked); already claimed + same `commitSha` + `reviewState !== pending` (review phase only) returns `409` (already reviewed at this commit); otherwise the row is updated and `200` returned (new cycle). Agent tokens pin `claimedBy` to their own ID; admin tokens supply it in the body. Optional `phase` (default `review`) sets the pipeline phase — `patch`/`merge` phases preserve `reviewState` as-is rather than resetting it; `merge` also stamps `readyForMergeAt` when unset. Optional `authorLogin`/`headRef`/`title` (POM-1.2) are forwarded server-side into an atomic origin-stamping write: a linked Task row (matching `repo`+`pr`) or `hasShipwrightLabel` (POF-1.1) always derives `origin='shipwright'`; otherwise `authorIsBot`/`hasAutomatedLabel` (POF-1.1) and `authorLogin`/`headRef` are checked against known CI/dependency-bot signals, falling back to `human`/`unknown`. Origin is first-write-wins (never overwritten once set); `authorLogin`/`headRef`/`title` are refreshed to the latest value on every claim (`authorIsBot`/`hasAutomatedLabel`/`hasShipwrightLabel` are pure derivation inputs, not persisted columns).",
  request: {
    body: {
      content: { "application/json": { schema: ClaimPrBodySchema } },
      required: true,
    },
  },
  responses: {
    ...ACCOUNT_REQUIRED_RESPONSE,
    200: {
      content: { "application/json": { schema: PullRequestSchema } },
      description: "Updated existing claim",
    },
    201: {
      content: { "application/json": { schema: PullRequestSchema } },
      description: "New claim created",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Bad request — malformed body, or `repo` is outside the agent token's scope (400, not 403/404)",
    },
    409: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Conflict — already claimed with same commitSha",
    },
  },
});

const claimNextRoute = createRoute({
  method: "post",
  path: "/claim-next",
  tags: ["PRs"],
  summary: "Atomic find-and-claim of oldest eligible PR",
  description:
    "Atomically finds and claims the oldest eligible PR not yet claimed by the calling agent, in one round-trip — useful for agents implementing a pull-based queue instead of manually claiming a specific PR. Optional `maxConcurrent` (default `1`) caps how many PRs the agent may hold at once; if the agent already has that many claimed, returns `204`. Agent tokens see only PRs in their configured repo scope; admin tokens see all. Returns `200` with `{ pr, phase }`, or `204` if nothing eligible.",
  request: {
    body: {
      content: { "application/json": { schema: ClaimNextBodySchema } },
      required: false,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: ClaimNextResponseSchema,
        },
      },
      description: "PR claimed — returns {pr, phase}",
    },
    204: {
      description: "No eligible PR found",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Bad request",
    },
  },
});

const getOneRoute = createRoute({
  method: "get",
  path: "/:id",
  tags: ["PRs"],
  summary: "Fetch a single pull request",
  description:
    "Fetches a single PR record by its ID. Returns `404` if not found or out of the token's repo scope. Agent tokens with `repos: []` have zero access. Also returns the derived outcome fields `mainGreen`, `held`, `strictPerfect` and `coverageLinesDelta` (the only read that computes the coverage delta, from the merge commit's snapshot and the latest earlier snapshot on the same branch).",
  request: {
    params: PrIdParamSchema,
  },
  responses: {
    200: {
      content: { "application/json": { schema: PullRequestSchema } },
      description: "Pull request record",
    },
    404: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Not found — the PR does not exist, or its repo is outside the token's scope (indistinguishable by design)",
    },
  },
});

const updateRoute = createRoute({
  method: "patch",
  path: "/:id",
  tags: ["PRs"],
  summary: "Update pull request fields",
  description:
    "Writable fields: `staged`, `commitSha`, `reviewedCommitSha`, `agentId`, `state`, `mergedAt`, `reviewState`, `reviewedAt`, `phase`, `readyForReviewAt`, `readyForPatchAt`, `readyForMergeAt`, `blocked`, `blockedReason`, `reasonCode` (optional string or null; the block reason code, stored as `blockedReasonCode`, wins over parsing `blockedReason` when the block opens; an unseeded code is stored as given; omit it and the code is parsed from the text), `blockedHeadSha` (string or null; null clears it, omitting leaves it unchanged; any other type returns `400`), `commitsAtOpen`, `commitsAtMerge` (non-negative integers; written only when supplied — a null or omitted value changes nothing, and a non-integer or negative value returns `400`), `humanReviewComments`, `humanChangeRequests`, `approvalsDismissed` (non-negative integers) and `humanFrictionRecordedAt` (ISO 8601 string) — accepted together or not at all: some-but-not-all of the four returns `400` and writes nothing — `ciResults` (optional array of CI workflow results, at most 200 per call: `{commitSha, workflowName, phase: pre_merge|post_merge, firstConclusion?, finalConclusion?, attemptCount, attemptConclusions?, classification?: infra-flake|real-failure, failedJobNames?}` — one stored result per account, repo, commit and workflow name, upserted so a resend changes nothing; the verdict is derived server-side; a null `finalConclusion` is a pending run; the same call sets `ciCheckedAt` and `ciBaseRed`, which stay unset/null while a post-merge run is pending) and `ciFinalize` (boolean; with `ciResults`, completes the PR even though a run is still pending) — every other field is managed by a lifecycle endpoint instead. Returns `400` if no writable field is provided. Unlike the lifecycle endpoints, PATCH does not record a PullRequestEvent audit row; it's meant for late-stage corrections (e.g. force-setting `state=merged` after GitHub confirms it) that don't need transactional field-diff auditing. Setting `state` to `merged`/`closed`, or `reviewState` to `posted`/`approved`, clears the claim fields (`claimedBy`, `claimedAt`, `heartbeatAt`, `phase`) as a side effect so a completed PR isn't left held by a stale claim. Setting `reviewState=posted` together with `reviewedCommitSha` records the commit-level dedup marker the review phase's staged-review guard reads to decide whether re-review is needed.",
  request: {
    params: PrIdParamSchema,
    body: {
      content: { "application/json": { schema: UpdatePrBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: PullRequestSchema } },
      description: "Updated pull request",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Bad request",
    },
    404: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Not found — the PR does not exist, or its repo is outside the token's scope (indistinguishable by design)",
    },
  },
});

const heartbeatRoute = createRoute({
  method: "post",
  path: "/:id/heartbeat",
  tags: ["PRs"],
  summary: "Touch heartbeatAt for a claimed PR",
  description:
    "Updates `heartbeatAt` to now to signal the claiming agent is still working. Deliberately excluded from the PullRequestEvent audit trail — a bare liveness ping recording would be a guaranteed no-op, and keeping this a single cheap UPDATE avoids dominating write volume.",
  request: {
    params: PrIdParamSchema,
  },
  responses: {
    200: {
      content: { "application/json": { schema: PullRequestSchema } },
      description: "PR with updated heartbeatAt",
    },
    404: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Not found — the PR does not exist, or its repo is outside the token's scope (indistinguishable by design)",
    },
  },
});

const completeRoute = createRoute({
  method: "post",
  path: "/:id/complete",
  tags: ["PRs"],
  summary: "Mark PR review as complete (reviewState=posted)",
  description:
    "Sets `reviewState=posted`, increments `reviewCycles`, sets `reviewedAt`, and clears `claimedBy`/`claimedAt`/`heartbeatAt`/`phase` so the review claim is released as soon as the review is done. Records field-level transitions as PullRequestEvent rows.",
  request: {
    params: PrIdParamSchema,
  },
  responses: {
    200: {
      content: { "application/json": { schema: PullRequestSchema } },
      description: "Completed PR",
    },
    404: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Not found — the PR does not exist, or its repo is outside the token's scope (indistinguishable by design)",
    },
  },
});

const patchRoute = createRoute({
  method: "post",
  path: "/:id/patch",
  tags: ["PRs"],
  summary:
    "Increment patchCycles and conditionally reset reviewState=pending; optionally track a CI-failure streak via ciFailureSignature",
  description:
    "Increments `patchCycles`, sets `patchedAt`, and clears `claimedBy`/`claimedAt`/`heartbeatAt`/`phase`. `reviewState` is reset conditionally based on the optional `commitSha` field: omitted resets unconditionally to `pending`; provided and differing from the stored `commitSha` also resets to `pending` and updates `commitSha`; provided and matching leaves `reviewState` untouched (a no-op patch cycle). The optional `ciFailureSignature` field tracks consecutive patch cycles hitting the same CI failure — a matching signature increments `consecutiveCiFailureCount`, a differing or absent one resets it to 1; crossing the threshold (3, `SPIN_DETECTION_THRESHOLD`) auto-sets `blocked=true` with a descriptive `blockedReason`. Records field-level transitions as PullRequestEvent rows.",
  request: {
    params: PrIdParamSchema,
    body: {
      content: { "application/json": { schema: PatchPrBodySchema } },
      required: false,
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: PullRequestSchema } },
      description: "Patched PR",
    },
    404: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Not found — the PR does not exist, or its repo is outside the token's scope (indistinguishable by design)",
    },
  },
});

const releaseRoute = createRoute({
  method: "post",
  path: "/:id/release",
  tags: ["PRs"],
  summary: "Release a claim (reviewState=pending, claimedBy cleared)",
  description:
    "Clears `claimedBy`, `claimedAt`, and `heartbeatAt`. Resets `reviewState=pending` unless it's already a terminal value (`posted`/`approved`), in which case `reviewState` is left untouched. Records field-level transitions as PullRequestEvent rows.",
  request: {
    params: PrIdParamSchema,
  },
  responses: {
    200: {
      content: { "application/json": { schema: PullRequestSchema } },
      description: "Released PR",
    },
    404: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Not found — the PR does not exist, or its repo is outside the token's scope (indistinguishable by design)",
    },
  },
});

const skipRoute = createRoute({
  method: "post",
  path: "/:id/skip",
  tags: ["PRs"],
  summary: "Record a skip — increments skipCount, auto-blocks at threshold",
  description:
    'Increments `skipCount` and updates `lastSkippedAt` to now. Optional body `{ reason: string }` is stored as `lastSkipReason` (cleared when omitted) but does not affect the streak, which is a plain increment. When `skipCount` crosses the threshold (3), auto-sets `blocked=true` and `blockedReason="Auto-blocked after {skipCount} consecutive skips: {reason}"` when a reason was given, else `"Auto-blocked after {skipCount} consecutive skips (dispatched but found nothing to do)"`. Records field-level transitions as PullRequestEvent rows.',
  request: {
    params: PrIdParamSchema,
    body: {
      content: { "application/json": { schema: SkipBodySchema } },
      required: false,
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: PullRequestSchema } },
      description: "Updated PR",
    },
    404: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Not found — the PR does not exist, or its repo is outside the token's scope (indistinguishable by design)",
    },
  },
});

const skipResetRoute = createRoute({
  method: "post",
  path: "/:id/skip/reset",
  tags: ["PRs"],
  summary:
    "Reset skip tracking — skipCount back to 0; also clears blocked/blockedReason if the PR was blocked by the skip mechanism",
  description:
    'Resets `skipCount` to 0 and clears `lastSkippedAt`. If the PR is currently blocked with a `blockedReason` matching the skip-auto-block message (contains "consecutive skips") or starting with the patch no-progress escalation prefix ("patch dispatch made no progress"), also clears `blocked=false` and `blockedReason=null` in the same update — a block set by a different mechanism (e.g. the CI-failure-streak auto-block from `POST /:id/patch`) is left untouched. Records field-level transitions as PullRequestEvent rows.',
  request: {
    params: PrIdParamSchema,
  },
  responses: {
    200: {
      content: { "application/json": { schema: PullRequestSchema } },
      description: "Updated PR",
    },
    404: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Not found — the PR does not exist, or its repo is outside the token's scope (indistinguishable by design)",
    },
  },
});

const unblockRoute = createRoute({
  method: "post",
  path: "/:id/unblock",
  tags: ["PRs"],
  summary:
    "Unblock a blocked PR — atomically resets blocked, blockedReason, blockedHeadSha, skip tracking and the CI-failure streak",
  description:
    "Human-driven unblock via a single conditional update (`WHERE blocked=true`) that sets `blocked=false` and resets `blockedReason`, `blockedHeadSha`, `skipCount`, `lastSkippedAt`, `lastSkipReason`, `consecutiveCiFailureCount` and `lastCiFailureSignature` — regardless of which mechanism set the block (unlike `POST /:id/skip/reset`, which only clears skip-mechanism blocks and leaves the CI-failure streak untouched). Resetting the CI-failure streak counter and signature means the next `POST /:id/patch` starts a fresh streak instead of re-blocking. Also unblocks every blocked task linked to the PR (same repo, `pr` and account; all tasks of a bundle) in the same transaction, inferring each destination as `POST /tasks/{id}/unblock` does (a linked task of a PR closed without merging fails the whole call with `409`). Returns `409` only if neither the PR nor any linked task is blocked (never a silent no-op). Records field-level transitions as PullRequestEvent rows.",
  request: {
    params: PrIdParamSchema,
  },
  responses: {
    200: {
      content: { "application/json": { schema: PullRequestSchema } },
      description: "Unblocked PR",
    },
    404: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Not found — the PR does not exist, or its repo is outside the token's scope (indistinguishable by design)",
    },
    409: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Conflict — the PR is not currently blocked",
    },
  },
});

const findingsRoute = createRoute({
  method: "post",
  path: "/:id/findings",
  tags: ["PRs"],
  summary:
    "Append a review/patch finding to a PR — source:'patch' may only submit disposition:'rejected' or 'resolved'",
  description:
    'Appends a `PrFinding` row: `{ ref, disposition, source, evidence, at?, agentId? }`, where `disposition` is one of `resolved`, `superseded`, `rejected`, and `source` is one of `review`, `patch`. Server-enforced authority rule: `source:"patch"` may only submit `disposition:"rejected"` or `disposition:"resolved"` — `superseded` returns `400`. A patch `resolved` entry is fixed-thread evidence (the fixing commit sha) and never settles a finding: only a `source:"review"` `resolved`/`superseded` entry does. `source:"review"` may submit any disposition. Returns `201` with the created finding.',
  request: {
    params: PrIdParamSchema,
    body: {
      content: { "application/json": { schema: CreateFindingBodySchema } },
      required: true,
    },
  },
  responses: {
    201: {
      content: { "application/json": { schema: PrFindingSchema } },
      description: "Finding recorded",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Bad request — including the authority violation of source:'patch' submitting a disposition other than 'rejected'",
    },
    404: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Not found — the PR does not exist, or its repo is outside the token's scope (indistinguishable by design)",
    },
  },
});

const gateRoute = createRoute({
  method: "post",
  path: "/:id/gate",
  tags: ["PRs"],
  summary:
    "Record a required-dispatch gate outcome for a review run — report mode writes only an event; enforce mode also applies withdraw/block transitions",
  description:
    'Records one gate outcome `{ phase, outcome, missing, mode, reason?, runId?, statedReasons?, stepsRan? }` for the PR as a `PullRequestEvent` row with `field: "gate"`, `method: "recordGate"` and the outcome as JSON in `newValue`. `outcome` is `pass`, `miss` or `exempt`; a `miss` must name at least one `missing` type and `pass`/`exempt` must name none (400 otherwise). `mode` is `report` (default) or `enforce`. In `report` mode the call changes no other state. In `enforce` mode it also updates the PR in the same transaction, writing one extra event row per changed field. The consecutive-miss count is derived from the own gate events of the PR (trailing `miss` events since the last `pass`; `exempt` is ignored), so there is no counter column. A `pass` clears `blocked` only when the `blockedReason` starts with `gate:`; an `exempt` changes nothing; the first `miss` sets `reviewState` to `pending` for a `review` phase, or `blocked=true` with `blockedReason` `gate: dev-task missing <types>` and `blockedAt` for a `dev-task` phase; a second consecutive `miss` sets `blocked=true` with a `blockedReason` naming the phase and missing types (no third automatic attempt). Concurrent gate calls on one PR serialize on a row lock. In `enforce` mode the response carries the derived count after this call as `gateMissCount` (1 on a first miss, 0 after a pass). The actor is the agent token\'s agentId, or `system` for an admin token. Returns the PR record.',
  request: {
    params: PrIdParamSchema,
    body: {
      content: { "application/json": { schema: GateBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: PullRequestSchema } },
      description:
        "PR record (unchanged in report mode; updated in enforce mode)",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Bad request — unknown phase/outcome/mode, or missing types inconsistent with the outcome",
    },
    404: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Not found — the PR does not exist, or its repo is outside the token's scope (indistinguishable by design)",
    },
  },
});

const closingMessageRoute = createRoute({
  method: "post",
  path: "/:id/closing-message",
  tags: ["PRs"],
  summary:
    "Record a run's closing message as one PullRequestEvent — no other state changes",
  description:
    'Records the final message of a review or patch dispatch as one `PullRequestEvent` row with `field: "closingMessage"`, `method: "recordClosingMessage"` and `{ runId, phase?, message, statedReasons?, stepsRan? }` as JSON in `newValue`. The caller scrubs secret patterns and caps the message; the route only bounds its length. Transcripts are not stored. The actor is the agent token\'s agentId, or `system` for an admin token. Returns the PR record unchanged.',
  request: {
    params: PrIdParamSchema,
    body: {
      content: { "application/json": { schema: ClosingMessageBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: PullRequestSchema } },
      description: "PR record (unchanged)",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Bad request — invalid body",
    },
    404: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Not found — the PR does not exist, or its repo is outside the token's scope (indistinguishable by design)",
    },
  },
});

const eventsRoute = createRoute({
  method: "get",
  path: "/:id/events",
  tags: ["PRs"],
  summary:
    "Fetch a PR's PullRequestEvent audit trail, ordered by `at` ascending (oldest first)",
  description:
    "Returns `{ events, total, limit, nextCursor }` — the PR's append-only `PullRequestEvent` rows recording field-level state transitions, oldest first. `total` counts all events regardless of `limit` (default `limit=50`). Returns `404` if the PR doesn't exist. `nextCursor` is an opaque cursor — pass it back as `?cursor=` to fetch the next page; it is `null` on the last page. A malformed cursor is a 400.",
  request: {
    params: PrIdParamSchema,
    query: PrEventsQuerySchema,
  },
  responses: {
    200: {
      content: { "application/json": { schema: PrEventsResponseSchema } },
      description: "PR's event history",
    },
    404: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Not found — the PR does not exist, or its repo is outside the token's scope (indistinguishable by design)",
    },
  },
});

const censusRoute = createRoute({
  method: "post",
  path: "/census",
  tags: ["PRs"],
  summary: "Batch upsert PR origin/author/branch/title/state metadata",
  description: `Upserts a PullRequest row for each (repo, prNumber) entry — at most ${MAX_CENSUS_ENTRIES} entries per call, all in one transaction. Writes \`authorLogin\`/\`headRef\`/\`title\`/\`state\`/\`mergedAt\`/\`prCreatedAt\`/\`commitCount\`/\`commitsDocsRefresh\`/\`commitsReviewPatch\`/\`commitsCiFix\`/\`commitsImplementation\` unconditionally; \`origin\` follows first-write-wins (only applied when the row's existing origin is currently null). Never touches claim/phase/review/patch/blocked fields — safe to run alongside review/patch/merge's separate POST /prs/claim lock. New rows get \`phase=null\`, \`reviewState='pending'\`, \`staged=false\`. Not part of the public MCP tool surface.`,
  request: {
    body: {
      content: { "application/json": { schema: CensusBodySchema } },
      required: true,
    },
  },
  responses: {
    ...ACCOUNT_REQUIRED_RESPONSE,
    200: {
      content: { "application/json": { schema: CensusResponseSchema } },
      description: "Upserted PR rows, one per input entry",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description: `Bad request — malformed entry, or more than ${MAX_CENSUS_ENTRIES} entries in one batch`,
    },
    403: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Forbidden — an entry's repo is outside the agent token's scope",
    },
  },
});

const censusCursorRoute = createRoute({
  method: "get",
  path: "/census/cursor",
  tags: ["PRs"],
  summary: "Get the census incremental-search-window cursor for a repo",
  description:
    "Returns `{ cursor }`: the max `mergedAt` (ISO string) among rows scoped to `repo` whose `origin` is not null, or `null` when no such row exists. Used by POM-4.1's census sweep to derive its incremental search window.",
  request: {
    query: CensusCursorQuerySchema,
  },
  responses: {
    ...ACCOUNT_REQUIRED_RESPONSE,
    200: {
      content: { "application/json": { schema: CensusCursorResponseSchema } },
      description: "Census cursor",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Bad request — missing or malformed repo",
    },
    403: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Forbidden — repo is outside the agent token's scope",
    },
  },
});

const listCiResultsRoute = createRoute({
  method: "get",
  path: "/:id/ci-results",
  tags: ["PRs"],
  summary: "List the CI workflow results recorded for a PR",
  description:
    "Returns `{ results }`: every workflow result written for the PR through `PATCH /prs/:id` `ciResults` (phase, first and final conclusion, attempt count, verdict, classification, failed job names), ordered by commit then workflow name. Not part of the public MCP tool surface.",
  request: { params: PrIdParamSchema },
  responses: {
    200: {
      content: {
        "application/json": { schema: CiCheckResultListResponseSchema },
      },
      description: "The PR's CI results",
    },
    404: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Not found — the PR does not exist, or its repo is outside the token's scope (indistinguishable by design)",
    },
  },
});

const recordReviewPassRoute = createRoute({
  method: "post",
  path: "/:id/review-passes",
  tags: ["PRs"],
  summary:
    "Record one review pass: an outcome row per reviewer and a row per finding, in one transaction",
  description:
    "Stores one review pass on the PR: one `ReviewerOutcome` row per entry in `outcomes` (reviewer type, model, and the `returnedCount` / `survivedCount` / `postedCount` counts, zero stored as zero) carrying the pass `verdict` and `totalFindings`, and one `ReviewFinding` row per entry in `findings` (the reviewers that raised it, `verification` of `verified`, `dropped` or `unverified`, `posted`, `file`, `line`, `title`, `commentId`). The pass is keyed by the PR plus `commitSha`, or `reviewCycle` when no commit is sent (one is required). The whole pass is written in one transaction: re-sending a pass replaces its rows and returns `200`; a new key returns `201`. Rows take the PR's account and repo. Does not touch the findings ledger (`POST /prs/:id/findings`). Not part of the public MCP tool surface. `400` on a malformed body, no key, no outcomes, a reviewer type listed twice, or a finding with no reviewers.",
  request: {
    params: PrIdParamSchema,
    body: {
      content: { "application/json": { schema: RecordReviewPassBodySchema } },
      required: true,
    },
  },
  responses: {
    201: {
      content: { "application/json": { schema: ReviewPassSchema } },
      description: "New pass recorded",
    },
    200: {
      content: { "application/json": { schema: ReviewPassSchema } },
      description: "Existing pass replaced",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Bad request — malformed or inconsistent pass",
    },
    404: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Not found — the PR does not exist, or its repo is outside the token's scope (indistinguishable by design)",
    },
  },
});

const listReviewPassesRoute = createRoute({
  method: "get",
  path: "/:id/review-passes",
  tags: ["PRs"],
  summary: "List a PR's recorded review passes, oldest first",
  description:
    "Returns `{ passes }`: each pass with its key, `verdict`, `totalFindings`, the per-reviewer `outcomes` and the `findings`. Optional `?commitSha=` or `?reviewCycle=` narrow to one pass. Not part of the public MCP tool surface.",
  request: {
    params: PrIdParamSchema,
    query: ReviewPassListQuerySchema,
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: ReviewPassListResponseSchema },
      },
      description: "The PR's review passes",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Bad request — `reviewCycle` is not a non-negative integer",
    },
    404: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Not found — the PR does not exist, or its repo is outside the token's scope (indistinguishable by design)",
    },
  },
});

const setReviewPassGithubReviewIdRoute = createRoute({
  method: "put",
  path: "/:id/review-passes/:passKey/github-review-id",
  tags: ["PRs"],
  summary: "Set the posted GitHub review id on an existing review pass",
  description:
    "Sets `githubReviewId` on every outcome row of the pass identified by the PR and `passKey` (`commit:<sha>` or `cycle:<n>`, URL-encoded). The review pass is written before the review is posted, so the id is added by this second write. Accepts only the id. Idempotent: re-sending the same id changes nothing, and a different id for a pass that already has one is ignored (the stored id is returned). Returns the pass. Not part of the public MCP tool surface. `400` on a malformed body; `404` when the PR or the pass does not exist (nothing is written).",
  request: {
    params: ReviewPassKeyParamSchema,
    body: {
      content: {
        "application/json": { schema: SetReviewPassGithubReviewIdBodySchema },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: ReviewPassSchema } },
      description: "The pass, carrying its stored review id",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Bad request — malformed body",
    },
    404: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Not found — the PR or the pass does not exist, or the PR's repo is outside the token's scope",
    },
  },
});

// ─── Factory ──────────────────────────────────────────────────────────────────

/** A stamp field from a raw body: the string when non-blank, else undefined (never an error). */
function nonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

/** Default when no review-pass service is wired: every call fails loudly. */
const unwiredReviewPassService: ReviewPassServiceLike = {
  async record() {
    throw new Error("review passes are not configured");
  },
  async list() {
    throw new Error("review passes are not configured");
  },
  async setGithubReviewId() {
    throw new Error("review passes are not configured");
  },
};

export function createPrsRoutes(
  prService: PullRequestServiceLike,
  reviewPassService: ReviewPassServiceLike = unwiredReviewPassService,
): OpenAPIHono<TaskStoreAuthEnv> {
  const app = new OpenAPIHono<TaskStoreAuthEnv>();

  // Shared :id guard: load the PR and 404 ("pr not found") when it is missing
  // or its repo is outside the token's scope — indistinguishable on purpose, so
  // an out-of-scope id can't be probed. repos === null (admin) bypasses;
  // repos === [] denies all. Runs before any write.
  // SSP-6.6: also 404s when the PR belongs to another account (agent token:
  // its resolved account; admin: only when narrowed via ?accountId=).
  async function loadScopedPr(
    c: Context<TaskStoreAuthEnv>,
    opts?: GetPullRequestOptions,
  ): Promise<PullRequestWithLinkedDefects> {
    const pr = await prService.get(c.req.param("id") ?? "", opts);
    const repos = c.get("repos");
    const accountScope = resolveAccountScope(c);
    if (
      !pr ||
      (repos !== null && !repos?.includes(pr.repo)) ||
      (accountScope !== null && pr.accountId !== accountScope)
    ) {
      throw new NotFoundError("pr not found");
    }
    return pr;
  }

  // ─── List ──────────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(listRoute, async (c): Promise<any> => {
    const limitRaw = c.req.query("limit");
    const cursor = c.req.query("cursor");
    const prNumberRaw = c.req.query("prNumber");
    const fields = parseFieldsParam(c.req.query("fields"), PR_FIELDS_SPEC);
    if (fields) assertProjectedLimit(limitRaw, PR_FIELDS_SPEC);

    const stagedRaw = c.req.query("staged");
    const staged =
      stagedRaw === "true" ? true : stagedRaw === "false" ? false : undefined;
    const ready = c.req.query("ready") === "true" ? true : undefined;
    const blocked = c.req.query("blocked") === "true" ? true : undefined;
    const sort = c.req.query("sort") === "desc" ? "desc" : undefined;
    const ciCheckedRaw = c.req.query("ciChecked");
    const ciChecked =
      ciCheckedRaw === "true"
        ? true
        : ciCheckedRaw === "false"
          ? false
          : undefined;
    const originRaw = c.req.query("origin");
    const origin = originRaw
      ? (originRaw
          .split(",")
          .map((v) => v.trim())
          .filter((v) => PR_ORIGIN_VALUES.has(v)) as PrOrigin[])
      : undefined;

    const result = await prService.list({
      repoScope: adminReposNarrowing(c) ?? c.get("repos"),
      accountScope: resolveAccountScope(c),
      repo: c.req.queries("repo"),
      org: c.req.queries("org"),
      prNumber:
        prNumberRaw !== undefined
          ? Number.parseInt(prNumberRaw, 10)
          : undefined,
      state: c.req.query("state"),
      reviewState: c.req.query("reviewState"),
      staged,
      ready,
      ciChecked,
      blocked,
      sort,
      origin,
      cursor,
      fields,
      limit:
        limitRaw !== undefined
          ? Number.parseInt(limitRaw, 10) || undefined
          : undefined,
      updatedSince: c.req.query("updatedSince"),
      withLinkedDefects: true,
      withOutcomeFields: true,
    });
    return c.json(
      {
        ...result,
        prs: fields
          ? result.prs.map((p) => ({
              ...projectRecord(p, fields),
              // Derived (not a column) so it survives ?fields projection.
              ...("priority" in p ? { priority: p.priority } : {}),
              // Derived too; only computable when both raw counts are projected.
              ...(fields.requested.includes("commitsAtOpen") &&
              fields.requested.includes("commitsAtMerge")
                ? {
                    commitsAfterOpen: withCommitsAfterOpen(p).commitsAfterOpen,
                  }
                : {}),
            }))
          : result.prs.map(withCommitsAfterOpen),
        nextCursor: result.nextCursor ?? null,
      },
      200,
    );
  });

  // ─── Claim (atomic) — must be before /:id to avoid param capture ───────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(claimRoute, async (c): Promise<any> => {
    const agentId = c.get("agentId");
    const repos = c.get("repos");
    const body = await readJson(c);

    const {
      repo,
      prNumber,
      commitSha,
      claimedBy,
      phase,
      prCreatedAt,
      authorLogin,
      headRef,
      title,
      authorIsBot,
      hasAutomatedLabel,
      hasShipwrightLabel,
    } = body;

    // Validate required fields
    if (typeof repo !== "string" || !repo) {
      throw new BadRequestError("repo is required");
    }
    if (!isOrgRepo(repo)) {
      throw new BadRequestError(`repo '${repo}' must be in org/repo format`);
    }
    if (typeof prNumber !== "number" || !Number.isInteger(prNumber)) {
      throw new BadRequestError("prNumber must be an integer");
    }
    if (typeof commitSha !== "string" || !commitSha) {
      throw new BadRequestError("commitSha is required");
    }

    // Validate repo scope for agent tokens
    validateRepo(repo, agentId !== null ? repos : null);

    // Agent tokens: pin claimedBy to the token's agentId.
    // Admin tokens: read claimedBy from the request body.
    let resolvedClaimedBy: string;
    if (agentId !== null) {
      resolvedClaimedBy = agentId;
    } else {
      if (typeof claimedBy !== "string" || !claimedBy) {
        throw new BadRequestError("claimedBy is required");
      }
      resolvedClaimedBy = claimedBy;
    }

    // Only pass an explicit phase when the caller supplied one — leaving it
    // undefined lets the service's own `= "review"` default parameter apply,
    // matching callers (like review.md) that don't send phase at all.
    // readJson reads the raw body, not the Zod-validated payload — this guard
    // narrows phase to the allowed enum values before forwarding to the service.
    const resolvedPhase = isPrPhase(phase) ? phase : undefined;

    const resolvedPrCreatedAt =
      typeof prCreatedAt === "string" && prCreatedAt ? prCreatedAt : undefined;

    const { status, record } = await prService.claim(
      repo,
      prNumber,
      commitSha,
      resolvedClaimedBy,
      resolvedPhase,
      resolvedPrCreatedAt,
      stringOrNull(authorLogin),
      stringOrNull(headRef),
      stringOrNull(title),
      boolOrUndefined(authorIsBot),
      boolOrUndefined(hasAutomatedLabel),
      boolOrUndefined(hasShipwrightLabel),
      // SSP-6.3: key/stamp the PR by the caller's account (agent token:
      // resolved account; admin token: ?accountId=, else a 422).
      resolveWriteAccountId(c),
    );

    return c.json(record, status);
  });

  // An agent whose account lookup failed carries the empty no-access scope;
  // the PR routes refuse it up front (as the task routes do) rather than
  // running unscoped.
  function assertAccountAccess(c: Context<TaskStoreAuthEnv>): void {
    if (c.get("accountId") === NO_ACCESS_ACCOUNT_ID) {
      throw new ForbiddenError("account scope unavailable");
    }
  }

  // ─── Claim-next (atomic find-and-claim) ───────────────────────────────────
  // Must be before /:id to avoid param capture.
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(claimNextRoute, async (c): Promise<any> => {
    assertAccountAccess(c);
    const agentId = c.get("agentId");
    const repos = c.get("repos");
    const body = await readJson(c);

    const { maxConcurrent } = body;

    // Agent tokens: pin agentId from the token.
    // Admin tokens: read agentId from the request body.
    let resolvedAgentId: string;
    if (agentId !== null) {
      resolvedAgentId = agentId;
    } else {
      if (typeof body.agentId !== "string" || !body.agentId) {
        throw new BadRequestError("agentId is required");
      }
      resolvedAgentId = body.agentId as string;
    }

    const resolvedMaxConcurrent =
      typeof maxConcurrent === "number" && maxConcurrent > 0
        ? maxConcurrent
        : 1;

    // Pass repo scope for agent tokens so claimNext only returns in-scope PRs
    const result = await prService.claimNext(
      resolvedAgentId,
      resolvedMaxConcurrent,
      agentId !== null ? (repos ?? undefined) : undefined,
      resolveAccountScope(c),
    );

    if (result === null) {
      return c.body(null, 204);
    }

    return c.json(result, 200);
  });

  // ─── Census (batch upsert) — must be before /:id to avoid param capture ───
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(censusRoute, async (c): Promise<any> => {
    assertAccountAccess(c);
    const agentId = c.get("agentId");
    const repos = c.get("repos");
    // readJson() deliberately collapses an array body to {} (it's built for
    // object-shaped PATCH bodies) — read the raw JSON directly here, mirroring
    // routes/tasks.ts's bulkRoute handler for the same array-body shape.
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new BadRequestError("body must be a JSON array of census entries");
    }
    if (!Array.isArray(body)) {
      throw new BadRequestError("body must be a JSON array of census entries");
    }
    if (body.length > MAX_CENSUS_ENTRIES) {
      throw new BadRequestError(
        `census accepts at most ${MAX_CENSUS_ENTRIES} entries per call (received ${body.length}) — split the batch`,
      );
    }

    const entries: CensusEntryInput[] = (body as Record<string, unknown>[]).map(
      (raw, i) => {
        const { repo, prNumber } = raw;
        if (typeof repo !== "string" || !repo) {
          throw new BadRequestError(`entry ${i}: repo is required`);
        }
        if (typeof prNumber !== "number" || !Number.isInteger(prNumber)) {
          throw new BadRequestError(`entry ${i}: prNumber must be an integer`);
        }
        validateCensusRepoScope(repo, agentId !== null ? repos : null);

        const origin =
          typeof raw.origin === "string" && PR_ORIGIN_VALUES.has(raw.origin)
            ? (raw.origin as PrOrigin)
            : undefined;
        const state =
          raw.state === "open" ||
          raw.state === "merged" ||
          raw.state === "closed"
            ? (raw.state as PrState)
            : undefined;

        return {
          repo,
          prNumber,
          origin,
          authorLogin: stringOrNull(raw.authorLogin),
          headRef: stringOrNull(raw.headRef),
          title: stringOrNull(raw.title),
          state,
          mergedAt: stringOrNull(raw.mergedAt),
          prCreatedAt: stringOrNull(raw.prCreatedAt),
          commitCount: numberOrNull(raw.commitCount),
          commitsDocsRefresh: numberOrNull(raw.commitsDocsRefresh),
          commitsReviewPatch: numberOrNull(raw.commitsReviewPatch),
          commitsCiFix: numberOrNull(raw.commitsCiFix),
          commitsImplementation: numberOrNull(raw.commitsImplementation),
        };
      },
    );

    const prs = await prService.census(entries, resolveWriteAccountId(c));
    return c.json({ prs }, 200);
  });

  // ─── Census cursor — must be before /:id to avoid param capture ───────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(censusCursorRoute, async (c): Promise<any> => {
    assertAccountAccess(c);
    const agentId = c.get("agentId");
    const repos = c.get("repos");
    const repo = c.req.query("repo");
    if (typeof repo !== "string" || !repo) {
      throw new BadRequestError("repo is required");
    }
    validateCensusRepoScope(repo, agentId !== null ? repos : null);

    const cursor = await prService.getCensusCursor(
      repo,
      resolveWriteAccountId(c),
    );
    return c.json({ cursor }, 200);
  });

  // ─── Get one ───────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(getOneRoute, async (c): Promise<any> => {
    const pr = await loadScopedPr(c, {
      withLinkedDefects: true,
      withOutcomeFields: true,
      withCoverage: true,
    });
    return c.json(withCommitsAfterOpen(pr), 200);
  });

  // ─── Update ────────────────────────────────────────────────────────────────
  // Only these fields are writable via PATCH. All other fields are managed by
  // dedicated lifecycle endpoints (claim, complete, patch, release) that enforce
  // valid state transitions atomically.
  //
  // Extensions for merge.md upsert flow:
  //   state, mergedAt, reviewState — set when marking a PR as merged
  //
  // Pipeline phase tracking:
  //   phase, readyForReviewAt, readyForPatchAt, readyForMergeAt — set by the
  //   review/patch/merge skills to record when a PR enters each phase
  //
  // PR-level block (blocks automation on a PR with no linked Task):
  //   blocked, blockedReason, blockedHeadSha
  const PATCH_ALLOWED_FIELDS: Array<keyof PullRequest> = [
    "staged",
    "commitSha",
    "reviewedCommitSha",
    "agentId",
    "state",
    "mergedAt",
    "reviewState",
    // reviewedAt is normally set by POST /:id/complete, but review.md's terminal-skip
    // write-back paths (Step 5, Step 14.3, Live-Review Pre-Check) need to advance it
    // directly via PATCH too — it's the watermark hasFreshNonAgentComment
    // (agent/src/coding/check-review.ts) uses to decide whether PR activity is "fresh"; without
    // this, a PR skipped via those paths keeps a frozen reviewedAt and gets re-selected
    // for review on every subsequent tick (RWA-1.2).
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

  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(updateRoute, async (c): Promise<any> => {
    const body = await readJson(c);
    await loadScopedPr(c);
    // Pipeline-friction 1.3: optional explicit block reason code; stored on the
    // record as blockedReasonCode. Absent changes nothing (older plugins).
    moveReasonCode(body);

    // Apply field allowlist — silently drop any fields not in the list
    const filtered: Partial<PullRequest> = {};
    for (const key of PATCH_ALLOWED_FIELDS) {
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
      !isPrPhase(filtered.phase)
    ) {
      throw new BadRequestError(
        `invalid phase: '${String(filtered.phase)}' (expected one of ${[...PR_PHASE_VALUES].join(", ")} or null)`,
      );
    }
    if (Object.keys(filtered).length === 0 && !ciUpdate.ciResults) {
      throw new BadRequestError("no updatable fields provided");
    }

    const updated = await prService.update(c.req.param("id"), {
      ...filtered,
      ...ciUpdate,
    });
    return c.json(withCommitsAfterOpen(updated), 200);
  });

  // ─── Heartbeat ─────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(heartbeatRoute, async (c): Promise<any> => {
    await loadScopedPr(c);
    const pr = await prService.heartbeat(c.req.param("id"));
    return c.json(pr, 200);
  });

  // ─── Complete ──────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(completeRoute, async (c): Promise<any> => {
    await loadScopedPr(c);
    const pr = await prService.complete(c.req.param("id"));
    return c.json(pr, 200);
  });

  // ─── Patch ─────────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(patchRoute, async (c): Promise<any> => {
    await loadScopedPr(c);
    const body = await readJson(c);
    const commitSha =
      typeof body.commitSha === "string" && body.commitSha
        ? body.commitSha
        : undefined;
    const ciFailureSignature =
      typeof body.ciFailureSignature === "string" && body.ciFailureSignature
        ? body.ciFailureSignature
        : undefined;
    const pr = await prService.patch(
      c.req.param("id"),
      commitSha,
      ciFailureSignature,
      {
        pluginVersion: nonEmptyString(body.pluginVersion),
        stampModel: nonEmptyString(body.stampModel),
      },
    );
    return c.json(pr, 200);
  });

  // ─── Release ───────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(releaseRoute, async (c): Promise<any> => {
    await loadScopedPr(c);
    const pr = await prService.release(c.req.param("id"));
    return c.json(pr, 200);
  });

  // ─── Skip ──────────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(skipRoute, async (c): Promise<any> => {
    await loadScopedPr(c);
    const body = await readJson(c);
    const reason =
      typeof body.reason === "string" && body.reason !== ""
        ? body.reason
        : undefined;
    const pr = await prService.recordSkip(c.req.param("id"), reason);
    return c.json(pr, 200);
  });

  // ─── Skip reset ────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(skipResetRoute, async (c): Promise<any> => {
    await loadScopedPr(c);
    const pr = await prService.resetSkip(c.req.param("id"));
    return c.json(pr, 200);
  });

  // ─── Unblock ───────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(unblockRoute, async (c): Promise<any> => {
    await loadScopedPr(c);
    const pr = await prService.unblock(c.req.param("id"));
    return c.json(pr, 200);
  });

  // ─── Findings ──────────────────────────────────────────────────────────────
  // Server-side source/disposition authority enforcement — mirrors the
  // PATCH_ALLOWED_FIELDS allowlist pattern above: the API layer, not command
  // prose, is the sole arbiter. source:"patch" may write "rejected" (a
  // rebuttal) or "resolved" (fixed-thread evidence: the fixing commit sha),
  // never "superseded"; source:"review" may write any disposition. A patch
  // "resolved" entry does not settle anything — compute-unaddressed-findings'
  // isResolvedByLedger honors only source:"review" resolved/superseded
  // entries, and check-review's fresh-ledger bypass counts only patch
  // "rejected" entries — so patch still cannot unilaterally close a finding.
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(findingsRoute, async (c): Promise<any> => {
    await loadScopedPr(c);
    const body = await readJson(c);
    const { ref, evidence, at, agentId } = body;

    // disposition/source are already constrained to their valid enum values
    // by CreateFindingBodySchema's z.enum() — the OpenAPIHono request
    // validator rejects any other value with its own 400 before this handler
    // ever runs, so re-checking them here would be dead code; the cast below
    // just recovers the type narrowing the validator already enforced at
    // runtime. ref/evidence are schema-typed as z.string() (no .min(1)), so
    // an empty string still reaches the handler — these two checks are the
    // only ones that matter.
    const disposition = body.disposition as PrFindingDisposition;
    const source = body.source as PrFindingSource;

    if (typeof ref !== "string" || !ref) {
      throw new BadRequestError("ref is required");
    }
    if (typeof evidence !== "string" || !evidence) {
      throw new BadRequestError("evidence is required");
    }
    if (
      source === "patch" &&
      disposition !== "rejected" &&
      disposition !== "resolved"
    ) {
      throw new BadRequestError(
        "source:'patch' may only submit disposition:'rejected' or 'resolved' — only source:'review' may supersede a finding",
      );
    }

    const resolvedAt = typeof at === "string" && at ? at : undefined;
    const resolvedAgentId =
      typeof agentId === "string" && agentId ? agentId : undefined;

    const finding = await prService.appendFinding(c.req.param("id"), {
      ref,
      disposition,
      source,
      evidence,
      at: resolvedAt,
      agentId: resolvedAgentId,
    });
    return c.json(finding, 201);
  });

  // ─── Gate ──────────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(gateRoute, async (c): Promise<any> => {
    await loadScopedPr(c);
    const input = c.req.valid("json");
    const error = gateInputError(input);
    if (error) throw new BadRequestError(error);
    const pr = await prService.recordGate(
      c.req.param("id"),
      input,
      c.get("agentId") ?? "system",
    );
    return c.json(pr, 200);
  });

  // ─── Closing message ───────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(closingMessageRoute, async (c): Promise<any> => {
    await loadScopedPr(c);
    const pr = await prService.recordClosingMessage(
      c.req.param("id"),
      c.req.valid("json"),
      c.get("agentId") ?? "system",
    );
    return c.json(pr, 200);
  });

  // ─── Events ────────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(eventsRoute, async (c): Promise<any> => {
    await loadScopedPr(c);
    const limitRaw = c.req.query("limit");
    const cursor = c.req.query("cursor");
    const limit =
      limitRaw !== undefined
        ? Number.parseInt(limitRaw, 10) || undefined
        : undefined;

    const result = await prService.getEvents(c.req.param("id"), {
      limit,
      cursor,
    });

    return c.json(
      {
        events: result.events,
        total: result.total,
        limit: limit ?? 50,
        nextCursor: result.nextCursor ?? null,
      },
      200,
    );
  });

  // ─── CI results ────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(listCiResultsRoute, async (c): Promise<any> => {
    await loadScopedPr(c);
    const results = await prService.listCiResults(c.req.param("id"));
    return c.json({ results }, 200);
  });

  // ─── Review passes ─────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(recordReviewPassRoute, async (c): Promise<any> => {
    await loadScopedPr(c);
    const input = c.req.valid("json");
    const error = reviewPassInputError(input);
    if (error) throw new BadRequestError(error);
    const { pass, created } = await reviewPassService.record(
      c.req.param("id"),
      input,
    );
    return c.json(pass, created ? 201 : 200);
  });

  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(listReviewPassesRoute, async (c): Promise<any> => {
    await loadScopedPr(c);
    const commitSha = c.req.query("commitSha") || undefined;
    const cycleRaw = c.req.query("reviewCycle");
    let reviewCycle: number | undefined;
    if (cycleRaw !== undefined && cycleRaw !== "") {
      reviewCycle = Number(cycleRaw);
      if (!Number.isInteger(reviewCycle) || reviewCycle < 0) {
        throw new BadRequestError("reviewCycle must be a non-negative integer");
      }
    }
    const passes = await reviewPassService.list(c.req.param("id"), {
      commitSha,
      reviewCycle,
    });
    return c.json({ passes }, 200);
  });

  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(setReviewPassGithubReviewIdRoute, async (c): Promise<any> => {
    await loadScopedPr(c);
    const { githubReviewId } = c.req.valid("json");
    const pass = await reviewPassService.setGithubReviewId(
      c.req.param("id"),
      c.req.valid("param").passKey,
      githubReviewId,
    );
    return c.json(pass, 200);
  });

  return app;
}
