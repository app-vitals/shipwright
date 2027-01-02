/**
 * task-store/src/openapi-schemas.ts
 * Zod schemas for the task-store API — Task, PullRequest, and TaskToken response shapes.
 * Mirrors the platform admin's openapi-schemas.ts pattern: Zod schemas with OpenAPI metadata.
 *
 * Import z from "@hono/zod-openapi" so .openapi() metadata is available.
 */

import { z } from "@hono/zod-openapi";

import { CI_CLASSIFICATIONS, CI_PHASES } from "./ci-results.ts";
import { CLOSING_MESSAGE_MAX_LENGTH } from "./closing-message.ts";
import {
  GATE_MODES,
  GATE_OUTCOMES,
  GATE_PHASES,
  STATED_REASON_MAX_LENGTH,
  STATED_REASON_STEP_MAX_LENGTH,
  STATED_REASONS_MAX_ENTRIES,
} from "./gate.ts";
import { ORIGIN_KINDS } from "./origin-kinds.ts";
import { PRIORITIES } from "./priority.ts";
import { MAX_CENSUS_ENTRIES } from "./pull-request-service.ts";
import { REASON_CATEGORY_NAMES } from "./reason-code.ts";
import { REVIEW_FINDING_OUTCOMES } from "./review-finding-outcome.ts";
import {
  MAX_FINDING_CATEGORY_LENGTH,
  MAX_ORIGINAL_TEXT_LENGTH,
  MAX_REVIEW_PASS_FINDINGS,
  MAX_REVIEW_PASS_OUTCOMES,
  MAX_SCAN_DURATION_MS,
  MAX_SIBLING_REPO_LENGTH,
  MAX_SIBLING_REPOS,
  MAX_SIBLING_TEXT_LENGTH,
  REVIEW_FINDING_CRITERIA_COVERAGES,
  REVIEW_FINDING_SEVERITIES,
  REVIEW_FINDING_VERIFICATIONS,
  REVIEW_VERDICTS,
} from "./review-pass.ts";
import { TASK_COLUMNS } from "./statuses.ts";
import {
  BY_PR_TARGET_STATUSES,
  MAX_BULK_TASKS,
  MAX_PATCH_BY_PR_NUMBERS,
  UNBLOCK_TARGETS,
} from "./task-service.ts";
import {
  MAX_TASK_DESCRIPTION_CHARS,
  MAX_TASK_METADATA_CHARS,
  TASK_SIZE_LIMITS_DESCRIPTION,
} from "./task-size.ts";

/** PrOrigin enum values (POM-1.1), mirrored here rather than imported from
 * the generated Prisma client so this file stays a pure Zod-schema module. */
const PR_ORIGIN_VALUES = [
  "shipwright",
  "ci",
  "dependency_bot",
  "human",
  "unknown",
] as const;

/** PLU-2.5: the registered origin kinds, shared with the write validator. */
const OriginKindSchema = z.enum(ORIGIN_KINDS);

/** `?cursor=` query param shared by every cursor-paginated list route (TPG-1.2). */
const cursorQueryParam = (what: string) =>
  z
    .string()
    .optional()
    .openapi({
      description: `Opaque cursor from a previous response's \`nextCursor\`. Returns the next page of ${what}. A malformed cursor is a 400.`,
    });

/** `nextCursor` response field shared by every cursor-paginated list route (TPG-1.2). */
const nextCursorField = z.string().nullable().openapi({
  example: null,
  description:
    "Opaque cursor for the next page (pass as `?cursor=`); null on the last page.",
});
/** `ownerLookup` on GET /sessions, GET /tasks and GET /blocked-summary; present only with an `owner` filter. */
const ownerLookupField = z.enum(["ok", "unavailable"]).optional().openapi({
  example: "ok",
  description:
    "Present only when the `owner` (email) filter was sent. `ok` when the email resolved to a principal (or an explicit `ownerId` was also sent); `unavailable` when it could not be resolved (no matching principal, lookup outage or timeout, or no lookup configured) and the result is therefore empty.",
});
const ORIGIN_KIND_DESCRIPTION = `Typed origin of the task: one of ${ORIGIN_KINDS.join(", ")}. Writes and the \`?originKind=\` filter share this one list; any other value is 400.`;
const DEPENDENCIES_DESCRIPTION =
  "Dependency task ids. An entry is `ID` (satisfied by any closed status) or `ID@released` / `ID@deployed` (satisfied when the dependency has the matching releasedAt / deployedAt timestamp at a closed status, or is done/cancelled). Any other `@` suffix (e.g. `ID@merged`, `ID@`) is rejected with 400 on create, PATCH, bulk and session plan POST, and task ids may not contain `@`.";

// ─── Common ───────────────────────────────────────────────────────────────────

export const ErrorSchema = z
  .object({
    error: z.string().openapi({ example: "not found" }),
  })
  .openapi("Error");

export type ErrorResponse = z.infer<typeof ErrorSchema>;

export const OkSchema = z
  .object({
    ok: z.literal(true),
  })
  .openapi("Ok");

// ─── Task ─────────────────────────────────────────────────────────────────────

/**
 * Server-computed claim freshness shared by the Task and PullRequest read
 * shapes (claim-state.ts). Derived on read, never stored or writable.
 */
const claimStateFields = {
  claimState: z.enum(["fresh", "aging", "stale", "none"]).optional().openapi({
    example: "fresh",
    description:
      "Derived on read, not stored: freshness of the claim from `heartbeatAt ?? claimedAt` against the store's claim TTL (`SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS`, default 65 minutes). `fresh` below half the TTL, `aging` from half the TTL up to the TTL, `stale` at or beyond the TTL (age equal to the TTL is stale), `none` when there is no claim timestamp. Returned by GET list and GET by id; under `?fields=` only when named.",
  }),
  claimExpiresAt: z.string().nullable().optional().openapi({
    example: "2026-01-06T13:05:00.000Z",
    description:
      "Derived on read, not stored: ISO 8601 time the claim goes stale, `(heartbeatAt ?? claimedAt) + the claim TTL`. Null when `claimState` is `none`.",
  }),
};

export const TaskSchema = z
  .object({
    id: z.string().openapi({ example: "clx1234567890" }),
    title: z.string().openapi({ example: "Implement feature X" }),
    status: z
      .enum([
        "pending",
        "in_progress",
        "pr_open",
        "approved",
        "merged",
        "done",
        "deployed",
        "released",
        "blocked",
        "cancelled",
      ])
      .openapi({ example: "pending" }),
    source: z.string().nullable().optional().openapi({ example: "manual" }),
    session: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "session-123" }),
    repo: z.string().nullable().optional().openapi({ example: "org/repo" }),
    description: z
      .string()
      .nullable()
      .optional()
      .openapi({
        example: "Task description",
        description: `At most ${MAX_TASK_DESCRIPTION_CHARS} characters; a write over it is a 413.`,
      }),
    acceptanceCriteria: z
      .array(z.string())
      .optional()
      .openapi({ example: ["Criterion 1", "Criterion 2"] }),
    layer: z.string().nullable().optional().openapi({ example: "feature" }),
    branch: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "feat/feature-x" }),
    dependencies: z
      .array(z.string())
      .optional()
      .openapi({
        description: DEPENDENCIES_DESCRIPTION,
        example: ["task-1", "task-2@released"],
      }),
    pr: z.number().int().nullable().optional().openapi({ example: 42 }),
    hours: z.number().nullable().optional().openapi({ example: 5.5 }),
    startedAt: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "2026-01-02T00:00:00.000Z" }),
    prCreatedAt: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "2026-01-03T00:00:00.000Z" }),
    mergedAt: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "2026-01-04T00:00:00.000Z" }),
    blockedAt: z.string().nullable().optional().openapi({ example: null }),
    blockedReason: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "Waiting on dependency" }),
    blockedReasonCode: z.string().nullable().optional().openapi({
      example: "needs_decision",
      description: "The explicit reason code written with the block, if any.",
    }),
    note: z.string().nullable().optional().openapi({ example: "Some notes" }),
    type: z.string().nullable().optional().openapi({ example: "feature" }),
    priority: z.string().nullable().optional().openapi({
      example: "high",
      description:
        "Stored as a string; writes are limited to `low | medium | high` (400 otherwise). Legacy values are normalized on `GET /tasks?ready=true`.",
    }),
    cancelledAt: z.string().nullable().optional().openapi({ example: null }),
    completedAt: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "2026-01-05T00:00:00.000Z" }),
    deployedAt: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "2026-01-06T00:00:00.000Z" }),
    releasedAt: z.string().nullable().optional().openapi({ example: null }),
    ciFixAttempts: z
      .number()
      .int()
      .nullable()
      .optional()
      .openapi({ example: 2 }),
    mergeCommit: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "abc123def456" }),
    prUrl: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "https://github.com/org/repo/pull/42" }),
    assignee: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "user@example.com" }),
    issue: z.string().nullable().optional().openapi({ example: "GH-123" }),
    model: z.string().nullable().optional().openapi({ example: "sonnet" }),
    complexity: z.number().int().nullable().optional().openapi({ example: 7 }),
    hitl: z.boolean().nullable().optional().openapi({ example: true }),
    state: z
      .enum(["ready", "in_progress", "blocked", "closed"])
      .optional()
      .openapi({
        example: "blocked",
        description:
          "Derived, read-only; the single source for a task's state tab. closed = terminal status; blocked = status `blocked` or any `blockedBy` entry (unmet dependency or hitl wait); in_progress = in_progress/pr_open/approved with no blockers; ready = otherwise. Present on task reads; ignored on writes.",
      }),
    blockState: z
      .enum(["blocked", "waiting_on_dependency", "waiting_on_person"])
      .nullable()
      .optional()
      .openapi({
        example: "waiting_on_dependency",
        description:
          "Derived, read-only; tells blocked from waiting. blocked = status `blocked`; waiting_on_dependency = open, not blocked, with an unmet dependency (also when `hitl`); waiting_on_person = open, not blocked, a human step (`hitl`); null otherwise. Waiting is not blocked. Present on task reads.",
      }),
    owner: z.string().nullable().optional().openapi({
      example: "dev@example.com",
      description:
        "Deprecated (ACM-5.2): the owner email is no longer stored, so this is always null. A task's owner is its session's; read `ownerId`/`ownerType`. Distinct from `assignee`/`claimedBy`, which identify agents.",
    }),
    ownerId: z.string().nullable().optional().openapi({
      example: "cm0member0001",
      description:
        "ACM-3.1: the owner principal — AccountMember.id (ownerType user) or Agent.id (ownerType agent), filled from the task's session. Null until the session's owner is set.",
    }),
    ownerType: z.enum(["user", "agent"]).nullable().optional().openapi({
      example: "user",
      description: "ACM-3.1: kind of principal `ownerId` names.",
    }),
    planDocumentId: z.string().nullable().optional().openapi({
      example: "doc-plan-1",
      description: "Id of the plan document this task came from.",
    }),
    specDocumentId: z.string().nullable().optional().openapi({
      example: "doc-spec-1",
      description: "Id of the spec document this task implements.",
    }),
    originKind: OriginKindSchema.nullable().optional().openapi({
      example: "skill",
      description: ORIGIN_KIND_DESCRIPTION,
    }),
    originRef: z.string().nullable().optional().openapi({
      example: "plan-session",
      description:
        "Names the origin: a document id, skill name, cron name, etc.",
    }),
    docsSkipReason: z.string().nullable().optional().openapi({
      example: "no docs affected",
      description:
        "Why the dev-task docs-refresher was skipped, set at hand-off. Optional; null/omitted when it ran or was not recorded.",
    }),
    specComplianceResult: z
      .array(
        z.object({
          criterion: z.string(),
          result: z.enum(["met", "partial", "not_met"]),
        }),
      )
      .nullable()
      .optional()
      .openapi({
        example: [{ criterion: "accepts the fields", result: "met" }],
        description:
          "Per-criterion spec-compliance outcome from dev-task, as `{criterion, result: met|partial|not_met}[]`. Optional; a malformed value is a 400.",
      }),
    pluginVersion: z.string().nullable().optional().openapi({
      example: "1.42.0",
      description:
        "Version of the Shipwright plugin that ran the dev-task hand-off. Optional; first write wins (once set, later writes are ignored). Null for tasks handed off by older plugins.",
    }),
    stampModel: z.string().nullable().optional().openapi({
      example: "claude-opus-5-5",
      description:
        "Model that ran the dev-task hand-off (see `pluginVersion` for the first-write-wins rule). Distinct from `model`, the tier the task was planned for.",
    }),
    ciGateResult: z.string().nullable().optional().openapi({
      example: "passed",
      description:
        "CI gate outcome recorded at hand-off (e.g. `passed`, `failed`, `none`). Optional free string.",
    }),
    causedByPr: z.string().nullable().optional().openapi({
      example: "org/repo#12",
      description:
        "The PR this task was filed to fix a defect from, as `org/repo#number`. Distinct from `pr`, which is the PR this task itself produces. Set by the filer, never inferred; first write wins (once set, later writes are ignored). A malformed value is a 400. Counted as `linkedDefects` on the named PR.",
    }),
    kind: z
      .enum(["dev", "prd", "initiative", "idea", "command"])
      .default("dev")
      .openapi({
        example: "dev",
        description:
          "What the task is: `dev` (ordinary work item, the default) `prd` (a product spec awaiting an autonomous plan session), `initiative` (rough work item the team intends to do soon), `idea` (unprioritized, hidden by default in the UI) or `command` (dispatched and closed via `/complete` or `/fail`, never `pr_open`). Only `dev` tasks are ever part of the `?ready=true` set.",
      }),
    skipCount: z.number().int().default(0).openapi({
      example: 0,
      description:
        "Consecutive skip count for the current lastSkipReason streak. A skip whose reason differs from lastSkipReason resets this to 1 instead of incrementing. Auto-blocks (hitl+blockedReason) once it crosses the threshold (3).",
    }),
    lastSkippedAt: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "2026-01-02T00:00:00.000Z" }),
    lastSkipReason: z.string().nullable().optional().openapi({
      example: "dev-task:deferred:unmet-hidden-requirement",
      description:
        'The skip reason associated with the current skipCount streak. POST /tasks/:id/skip\'s optional `reason` field (default `"unspecified"`) is compared against this value: a match increments skipCount, a difference (including from null) resets skipCount to 1 and stores the new reason here.',
    }),
    claimedBy: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "agent-id-123" }),
    agentHint: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "prefer-sonnet" }),
    claimedAt: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "2026-01-02T00:00:00.000Z" }),
    heartbeatAt: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "2026-01-06T12:00:00.000Z" }),
    ...claimStateFields,
    simplifyTotal: z
      .number()
      .int()
      .nullable()
      .optional()
      .openapi({ example: 10 }),
    simplifyDry: z.number().int().nullable().optional().openapi({ example: 2 }),
    simplifyDeadCode: z
      .number()
      .int()
      .nullable()
      .optional()
      .openapi({ example: 3 }),
    simplifyNaming: z
      .number()
      .int()
      .nullable()
      .optional()
      .openapi({ example: 1 }),
    simplifyComplexity: z
      .number()
      .int()
      .nullable()
      .optional()
      .openapi({ example: 2 }),
    simplifyConsistency: z
      .number()
      .int()
      .nullable()
      .optional()
      .openapi({ example: 2 }),
    coverageDelta: z.number().nullable().optional().openapi({ example: 5.5 }),
    effortLevel: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "medium" }),
    inputTokens: z
      .number()
      .int()
      .nullable()
      .optional()
      .openapi({ example: 1000 }),
    outputTokens: z
      .number()
      .int()
      .nullable()
      .optional()
      .openapi({ example: 500 }),
    cacheReadTokens: z
      .number()
      .int()
      .nullable()
      .optional()
      .openapi({ example: 100 }),
    cacheCreationTokens: z
      .number()
      .int()
      .nullable()
      .optional()
      .openapi({ example: 50 }),
    costUsd: z.number().nullable().optional().openapi({ example: 0.02 }),
    metadata: z
      .record(z.string(), z.unknown())
      .nullable()
      .optional()
      .openapi({
        description:
          "Free-form JSON object. On PATCH /tasks/:id it is an RFC 7396 JSON Merge Patch: objects merge recursively, null deletes a key, arrays and scalars replace; a non-object body is a 400. Convention: each writer owns one top-level key. " +
          `At most ${MAX_TASK_METADATA_CHARS} characters as compact JSON (on PATCH, measured after the merge); a write over it is a 413.`,
        example: { customKey: "customValue" },
      }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
    updatedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-06T12:00:00.000Z" }),
  })
  .openapi("Task");

export type Task = z.infer<typeof TaskSchema>;

/** PATCH /tasks/:id response: the task, plus any reporting fields that were ignored. */
export const UpdatedTaskSchema = TaskSchema.extend({
  ignoredFields: z
    .array(
      z.object({
        field: z.enum([
          "specComplianceResult",
          "ciGateResult",
          "docsSkipReason",
          "pluginVersion",
          "stampModel",
        ]),
        reason: z.string(),
      }),
    )
    .optional()
    .openapi({
      description:
        "Present only when a reporting field (`specComplianceResult`, `ciGateResult`, `docsSkipReason`, `pluginVersion`, `stampModel`) in the PATCH was malformed. Each named field was ignored and keeps its stored value; the rest of the PATCH was applied.",
      example: [
        {
          field: "specComplianceResult",
          reason:
            "specComplianceResult must be an array of { criterion: string, result: 'met' | 'partial' | 'not_met' }",
        },
      ],
    }),
}).openapi("UpdatedTask");

// ─── PR Finding ───────────────────────────────────────────────────────────────
// Defined ahead of PullRequestSchema so PullRequestSchema's `findings` field
// can reference it directly (no z.lazy — there's no circular reference here,
// and zod-to-openapi can't introspect a z.lazy() wrapper without an explicit
// `type` annotation via .openapi()).

export const PrFindingSchema = z
  .object({
    id: z.string().openapi({ example: "clxfinding123456" }),
    prRecordId: z.string().openapi({ example: "clx0987654321" }),
    ref: z.string().openapi({ example: "src/foo.ts:42" }),
    disposition: z
      .enum(["resolved", "superseded", "rejected"])
      .openapi({ example: "resolved" }),
    source: z.enum(["review", "patch"]).openapi({ example: "review" }),
    evidence: z.string().openapi({
      example: "Fixed the null check in the follow-up commit.",
    }),
    at: z.string().openapi({ example: "2026-08-17T12:00:00.000Z" }),
    agentId: z.string().nullable().openapi({
      example: "agent-abc123",
      description: "Agent instance that triaged this finding, if any.",
    }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-08-17T12:00:00.000Z" }),
  })
  .openapi("PrFinding");

export type PrFinding = z.infer<typeof PrFindingSchema>;

// Defined ahead of PullRequestSchema so PullRequestSchema's `events` field can
// reference it directly, mirroring the PrFindingSchema pattern above.

const PullRequestEventSchema = z
  .object({
    id: z.string().openapi({ example: "clxevent123456" }),
    prRecordId: z.string().openapi({ example: "clx0987654321" }),
    field: z.string().openapi({ example: "reviewState" }),
    oldValue: z.string().nullable().openapi({ example: "pending" }),
    newValue: z.string().nullable().openapi({ example: "in_progress" }),
    actor: z.string().nullable().openapi({ example: "agent-abc123" }),
    method: z.string().openapi({ example: "claim" }),
    at: z.string().openapi({ example: "2026-08-17T12:00:00.000Z" }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-08-17T12:00:00.000Z" }),
  })
  .openapi("PullRequestEvent");

export type PullRequestEvent = z.infer<typeof PullRequestEventSchema>;

const TaskEventSchema = z
  .object({
    id: z.string().openapi({ example: "clxevent123456" }),
    taskId: z.string().openapi({ example: "clx0987654321" }),
    field: z.string().openapi({ example: "status" }),
    oldValue: z.string().nullable().openapi({ example: "pending" }),
    newValue: z.string().nullable().openapi({ example: "in_progress" }),
    actor: z.string().nullable().openapi({ example: "agent-abc123" }),
    method: z.string().openapi({ example: "claim" }),
    at: z.string().openapi({ example: "2026-08-17T12:00:00.000Z" }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-08-17T12:00:00.000Z" }),
  })
  .openapi("TaskEvent");

export type TaskEvent = z.infer<typeof TaskEventSchema>;

// ─── Pull Request ─────────────────────────────────────────────────────────────

export const PullRequestSchema = z
  .object({
    id: z.string().openapi({ example: "clx0987654321" }),
    repo: z.string().openapi({ example: "org/repo" }),
    prNumber: z.number().int().openapi({ example: 42 }),
    staged: z.boolean().default(false).openapi({ example: false }),
    state: z
      .enum(["open", "merged", "closed"])
      .default("open")
      .openapi({ example: "open" }),
    reviewState: z
      .enum(["pending", "in_progress", "posted", "approved"])
      .default("pending")
      .openapi({ example: "pending" }),
    commitSha: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "abc123def456" }),
    reviewedCommitSha: z.string().nullable().optional().openapi({
      example: "abc123def456",
      description:
        "The review pipeline's exclusive commit-tracking field, separate from the shared commitSha field written by claim()/patch()/merge for their own multi-phase bookkeeping.",
    }),
    patchCycles: z.number().int().default(0).openapi({ example: 1 }),
    reviewCycles: z.number().int().default(0).openapi({ example: 0 }),
    agentId: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "agent-id-123" }),
    reviewedAt: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "2026-01-03T00:00:00.000Z" }),
    patchedAt: z.string().nullable().optional().openapi({ example: null }),
    mergedAt: z.string().nullable().optional().openapi({ example: null }),
    prCreatedAt: z.string().nullable().optional().openapi({
      example: "2026-01-01T00:00:00.000Z",
      description:
        "ISO timestamp of the GitHub PR's actual creation time. Set once via POST /prs/claim (first claim only); read-only thereafter.",
    }),
    claimedBy: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "agent-id-123" }),
    claimedAt: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "2026-01-02T00:00:00.000Z" }),
    heartbeatAt: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "2026-01-06T12:00:00.000Z" }),
    ...claimStateFields,
    phase: z
      .enum(["review", "patch", "merge"])
      .nullable()
      .optional()
      .openapi({ example: "review" }),
    readyForReviewAt: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "2026-01-02T00:00:00.000Z" }),
    readyForPatchAt: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: null }),
    readyForMergeAt: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: null }),
    patchPluginVersion: z.string().nullable().optional().openapi({
      example: "1.42.0",
      description:
        "Version of the Shipwright plugin that ran the PR's first stamped patch cycle (`POST /prs/:id/patch`). First stamp wins across cycles. Null when no patch sent one.",
    }),
    patchStampModel: z.string().nullable().optional().openapi({
      example: "claude-opus-5-5",
      description:
        "Model of that patch run (see `patchPluginVersion` for the first-write-wins rule).",
    }),
    blocked: z.boolean().default(false).openapi({ example: false }),
    blockedReason: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "no linked task" }),
    blockedReasonCode: z.string().nullable().optional().openapi({
      example: "main_red",
      description: "The explicit reason code written with the block, if any.",
    }),
    origin: z.enum(PR_ORIGIN_VALUES).nullable().optional().openapi({
      example: "shipwright",
      description:
        "Where this PR record first learned about the PR — first-write-wins (see PullRequestService.stampOrigin()). Null means the row has never been stamped (POM-1.1's accepted gap: a PR that never passes through the pr_open transition, POST /prs/claim, or the census sweep has no origin at all).",
    }),
    taskId: z.string().nullable().optional().openapi({
      example: "one-shot-evidence-3.1",
      description:
        "Id of the task that opened this PR, written once when the task moves to pr_open (first write wins). Null for PRs not opened through a task; readers fall back to repo + PR number.",
    }),
    authorLogin: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "octocat" }),
    headRef: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "feat/some-branch" }),
    title: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "Add the origin metrics dimension" }),
    commitCount: z.number().int().nullable().optional().openapi({
      example: 12,
      description:
        "Total commit count on this PR (CPP-1.1). Written unconditionally by POST /prs/census whenever supplied — mirrors authorLogin/headRef/title, not origin's first-write-wins semantic.",
    }),
    commitsDocsRefresh: z.number().int().nullable().optional().openapi({
      example: 1,
      description:
        "Commits attributed to the docs-refresher subagent (CPP-1.1).",
    }),
    commitsReviewPatch: z.number().int().nullable().optional().openapi({
      example: 3,
      description: "Commits attributed to the review/patch cycle (CPP-1.1).",
    }),
    commitsCiFix: z.number().int().nullable().optional().openapi({
      example: 2,
      description: "Commits attributed to CI-fix cycles (CPP-1.1).",
    }),
    commitsImplementation: z.number().int().nullable().optional().openapi({
      example: 6,
      description:
        "Commits attributed to the initial implementation (CPP-1.1).",
    }),
    commitsAtOpen: z.number().int().nullable().optional().openapi({
      example: 2,
      description:
        "The PR's total commit count right after it was opened (quality recording). Null when unknown (opened before this was recorded, or by a path that did not record it) — never 0 for unknown. Written via PATCH /prs/:id only when a value is supplied.",
    }),
    commitsAtMerge: z.number().int().nullable().optional().openapi({
      example: 5,
      description:
        "The PR's total commit count when it was observed merged or closed. Null until recorded. Written via PATCH /prs/:id only when a value is supplied.",
    }),
    humanReviewComments: z.number().int().nullable().optional().openapi({
      example: 4,
      description:
        "Human review comments on the PR (quality recording 6.3). Null when never recorded — never 0 for unknown. Written via PATCH /prs/:id together with the other three human-friction fields or not at all.",
    }),
    humanChangeRequests: z.number().int().nullable().optional().openapi({
      example: 1,
      description:
        "Human change-request reviews on the PR. Null when never recorded. Written together with the other human-friction fields.",
    }),
    approvalsDismissed: z.number().int().nullable().optional().openapi({
      example: 0,
      description:
        "Approvals dismissed on the PR. Null when never recorded. Written together with the other human-friction fields.",
    }),
    humanFrictionRecordedAt: z.string().nullable().optional().openapi({
      example: "2026-12-12T10:00:00.000Z",
      description:
        "ISO 8601 time the human-friction counts were recorded. Null when never recorded.",
    }),
    linkedDefects: z.number().int().nonnegative().optional().openapi({
      example: 1,
      description:
        "Derived on read, not stored: the number of non-cancelled tasks whose `causedByPr` names this PR, never counting a task for this same PR (its own `pr`). Returned by GET /prs and GET /prs/:id (not under `?fields=`). Nothing is inferred - only tasks that set `causedByPr` count.",
    }),
    commitsAfterOpen: z.number().int().nullable().optional().openapi({
      example: 3,
      description:
        "Derived on read, not stored: max(0, commitsAtMerge - commitsAtOpen). Null (not 0) when either count is unknown.",
    }),
    mainGreen: z
      .enum(["pass", "miss", "unknown"])
      .nullable()
      .optional()
      .openapi({
        example: "pass",
        description:
          "Derived on read, not stored: whether the default branch was green when the PR merged, from the recorded post-merge CI result (pass = not red, miss = red, unknown = not recorded). Null when the PR has no quality verdict (a non-Shipwright PR, or not yet evaluated). Returned by GET /prs and GET /prs/:id (not under `?fields=`).",
      }),
    held: z.boolean().nullable().optional().openapi({
      example: true,
      description:
        "Derived on read, not stored: whether the PR held. Null until 30 days after merge, when unmerged, with no quality verdict, or when linked defects are unknown. False when mainGreen is miss or linkedDefects is above 0; true when linkedDefects is 0. Returned by GET /prs and GET /prs/:id.",
    }),
    strictPerfect: z.boolean().nullable().optional().openapi({
      example: true,
      description:
        "Derived on read, not stored: true only when the verdict is perfect, mainGreen is pass, held is true and there was no friction (no pre-merge CI first-attempt failures, no human change requests). False as soon as any of those is a known failure; null when nothing failed but something is unknown, or with no verdict. Returned by GET /prs and GET /prs/:id.",
    }),
    coverageLinesDelta: z.number().nullable().optional().openapi({
      example: 0.4,
      description:
        "Derived on read, not stored: lines coverage percent at the PR's merge commit minus the latest earlier snapshot on the same (default) branch; may be negative. Computed only by GET /prs/:id. GET /prs always returns null for it (no per-row snapshot lookups on a list). Null too when either snapshot is missing or the PR has no quality verdict.",
    }),
    verdictOutcome: z
      .enum(["perfect", "missed", "closed_without_merge", "blank"])
      .nullable()
      .optional()
      .openapi({
        example: "perfect",
        description:
          "Quality verdict (quality recording), stamped when an origin=shipwright PR is observed merged or closed. perfect = every part passed; missed = at least one part missed (see verdictMissedParts); closed_without_merge = closed unmerged; blank = no miss but at least one part unknown (re-evaluated once the commit count at merge arrives). perfect, missed and closed_without_merge are final. Null when never evaluated (non-Shipwright PR, still open, or merged before this existed — no backfill).",
      }),
    verdictCommits: z
      .enum(["pass", "miss", "unknown"])
      .nullable()
      .optional()
      .openapi({
        example: "pass",
        description:
          "Commits part: pass when commitsAfterOpen is 0, miss when above 0, unknown when a count is missing.",
      }),
    verdictCi: z
      .enum(["pass", "miss", "unknown"])
      .nullable()
      .optional()
      .openapi({
        example: "pass",
        description:
          "CI part across all tasks linked by (account, repo, PR number): pass when every one has ciFixAttempts 0, miss when any has 1 or more, unknown when none are linked or any is unrecorded.",
      }),
    verdictReview: z
      .enum(["pass", "miss", "unknown"])
      .nullable()
      .optional()
      .openapi({
        example: "pass",
        description:
          "Review part: pass when reviewed by Shipwright with patchCycles 0, miss when any patch cycle ran, unknown when not reviewed.",
      }),
    verdictMissedParts: z
      .array(z.enum(["commits", "ci", "review"]))
      .optional()
      .openapi({
        example: [],
        description:
          "Parts that missed, in commits, ci, review order. Empty unless verdictOutcome is missed.",
      }),
    verdictEvaluatedAt: z.string().nullable().optional().openapi({
      example: "2026-12-12T10:00:00.000Z",
      description:
        "ISO timestamp of the evaluation that last wrote the verdict. Null when never evaluated.",
    }),
    ciCheckedAt: z.string().nullable().optional().openapi({
      example: "2026-12-12T11:00:00.000Z",
      description:
        "ISO timestamp set when the PR's CI workflow results are complete (every run terminal, or finalized with `ciFinalize`). Null until then: a complete PR is not fetched again. Written via PATCH /prs/:id `ciResults`.",
    }),
    ciBaseRed: z.boolean().nullable().optional().openapi({
      example: false,
      description:
        "Whether the base branch was red after the merge: true when a post-merge result failed with a verdict other than `flake`; false when green, flaky only, or no CI ran. Null while provisional (a post-merge run is pending) or never evaluated.",
    }),
    skipCount: z.number().int().default(0).openapi({
      example: 0,
      description:
        "Consecutive skip count. Auto-blocks (blocked+blockedReason) once it crosses the threshold (3). POST /prs/:id/skip/reset resets this to 0 and, only when blockedReason matches the skip-auto-block message pattern (contains 'consecutive skips') or starts with the patch no-progress escalation prefix ('patch dispatch made no progress'), also clears blocked/blockedReason — a block set by a different mechanism (e.g. the CI-failure-streak auto-block) is left untouched.",
    }),
    lastSkippedAt: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "2026-01-02T00:00:00.000Z" }),
    lastSkipReason: z.string().nullable().optional().openapi({
      example: "no-progress",
      description:
        "Reason passed to the most recent POST /prs/:id/skip, named in the auto-block text. Informational: the PR skip streak is a plain increment, not reason-aware. Cleared by POST /prs/:id/skip/reset and POST /prs/:id/unblock.",
    }),
    lastCiFailureSignature: z.string().nullable().optional().openapi({
      example: "npm-test-failed-foo.unit.test.ts",
      description:
        "Signature of the most recent CI failure reported via POST /prs/:id/patch's ciFailureSignature field. Used to detect consecutive patch cycles hitting the same CI failure.",
    }),
    consecutiveCiFailureCount: z.number().int().default(0).openapi({
      example: 0,
      description:
        "Count of consecutive patch() calls whose ciFailureSignature matched lastCiFailureSignature. Auto-blocks (blocked+blockedReason) once it crosses the threshold (3).",
    }),
    blockedHeadSha: z.string().nullable().optional().openapi({
      description:
        "Head commit SHA at the moment this PR was blocked — set by recordSkip() on a skip auto-block (PSL-3.1) or written directly via PATCH /prs/:id by an escalation. Null until then.",
    }),
    blockedReviewId: z.string().nullable().optional().openapi({
      description:
        "Id of the latest review-source finding known when recordSkip() auto-blocked this PR (PSL-3.1). Null if none existed.",
    }),
    blockedAt: z.string().nullable().optional().openapi({
      description:
        "ISO timestamp of when the PR was most recently blocked: stamped by a skip auto-block (PSL-3.1), a dispatch-gate block, and `PATCH /prs/:id` with `blocked: true` on a PR that was not already blocked.",
    }),
    lastAutoBlockReason: z.string().nullable().optional().openapi({
      description:
        "blockedReason of the most recent skip auto-block; preserved across POST /prs/:id/skip/reset (PSL-3.1).",
    }),
    lastAutoBlockedAt: z.string().nullable().optional().openapi({
      description:
        "ISO timestamp of the most recent skip auto-block; preserved across POST /prs/:id/skip/reset (PSL-3.1).",
    }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
    updatedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-06T12:00:00.000Z" }),
    findings: z.array(PrFindingSchema).optional().openapi({
      description:
        "Review/patch findings recorded against this PR, if the caller's query included them (GET /prs/:id and list responses always include this array).",
    }),
    priority: z.enum(["low", "medium", "high"]).optional().openapi({
      description:
        "Present on `?ready=true` list responses only: the highest normalized priority among tasks linked by (repo, pr), `medium` when none. Derived on read; not stored on the PR.",
      example: "medium",
    }),
    events: z.array(PullRequestEventSchema).optional().openapi({
      description:
        "Field-level state transition audit trail for this PR, if the caller's query included them (GET /prs/:id and list responses always include this array).",
    }),
  })
  .openapi("PullRequest");

export type PullRequest = z.infer<typeof PullRequestSchema>;

// ─── Session ──────────────────────────────────────────────────────────────────

// PlanDocument is declared here (ahead of its own section below) because
// SessionSchema embeds it.
const PLAN_DOCUMENT_KIND_VALUES = ["spec", "plan"] as const;
const PLAN_DOCUMENT_RAN_BY_VALUES = [
  "person",
  "agent_with_person",
  "agent_autonomous",
] as const;
const STAMP_PLUGIN_VERSION_DESC =
  "Version of the Shipwright plugin that wrote the document. First stamp wins: once a document has any stamp, later registrations never change it. Null for documents from older plugins.";
const STAMP_MODEL_DESC =
  "Model that wrote the document (see `pluginVersion` for the first-write-wins rule).";
const STAMP_RAN_BY_DESC =
  "Who ran the planning session: `person`, `agent_with_person` or `agent_autonomous` (see `pluginVersion` for the first-write-wins rule).";
export const PlanDocumentSchema = z
  .object({
    id: z.string().openapi({ example: "clxdoc1234567890" }),
    accountId: z.string().openapi({ example: "acct_123" }),
    session: z.string().openapi({ example: "shipwright-may-launch" }),
    kind: z.enum(PLAN_DOCUMENT_KIND_VALUES).openapi({ example: "spec" }),
    number: z.number().int().openapi({
      example: 2,
      description: "Specs: 1, 2, 3… within the session. Plans: always 1.",
    }),
    repo: z.string().openapi({ example: "org/repo" }),
    path: z
      .string()
      .openapi({ example: "planning/shipwright-may-launch/SPEC-0002.md" }),
    ownerId: z.string().nullable().optional().openapi({
      example: "cm0member0001",
      description:
        "ACM-3.1: principal id — AccountMember.id (ownerType user) or Agent.id (ownerType agent). Null until set. Filled from the document's session; null when the session has no owner.",
    }),
    ownerType: z.enum(["user", "agent"]).nullable().optional().openapi({
      example: "user",
      description: "ACM-3.1: kind of principal `ownerId` names.",
    }),
    repos: z.array(z.string()).openapi({ example: ["org/repo"] }),
    prUrl: z
      .string()
      .nullable()
      .openapi({ example: "https://github.com/org/repo/pull/12" }),
    originTaskId: z.string().nullable().openapi({ example: null }),
    pluginVersion: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "1.42.0", description: STAMP_PLUGIN_VERSION_DESC }),
    model: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "claude-opus-5-5", description: STAMP_MODEL_DESC }),
    ranBy: z
      .enum(PLAN_DOCUMENT_RAN_BY_VALUES)
      .nullable()
      .optional()
      .openapi({ example: "person", description: STAMP_RAN_BY_DESC }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-11-17T12:00:00.000Z" }),
    updatedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-11-17T12:00:00.000Z" }),
  })
  .openapi("PlanDocument");

/**
 * A PlanDocument plus its read-time derived fields (nothing about PR status
 * or planned-ness is stored). Returned by GET /documents and
 * the `documents[]` of GET /sessions and GET /sessions/{slug}.
 */
export const PlanDocumentViewSchema = PlanDocumentSchema.extend({
  prState: z.enum(["open", "merged", "closed"]).nullable().openapi({
    example: "merged",
    description:
      "Derived from the task store's PullRequest record for the document's `prUrl` (same account): `open`, `merged` or `closed`. `null` when there is no `prUrl`, it is not a GitHub PR URL, or no PullRequest record exists. Never calls GitHub.",
  }),
  planned: z.boolean().nullable().openapi({
    example: true,
    description:
      "Specs only (`null` for plans): `true` when a task references this spec through `specDocumentId`. Sessions whose tasks predate `specDocumentId` show unplanned specs.",
  }),
}).openapi("PlanDocumentView");

/**
 * A Session row's own fields flattened together with its computed
 * session-rollup (SESH-2.1's computeSessionRollup) fields — never nested
 * under a `rollup` key. Mirrors SessionListItem in session-service.ts.
 */
export const SessionSchema = z
  .object({
    slug: z.string().openapi({ example: "shipwright-may-launch" }),
    accountId: z.string().openapi({
      example: "acct_123",
      description:
        "The account this session belongs to. Sessions are keyed by [accountId, slug]; two accounts may use the same slug independently.",
    }),
    title: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "May launch prep" }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
    updatedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-06T12:00:00.000Z" }),
    archivedAt: z.string().nullable().optional().openapi({ example: null }),
    archivedBy: z.string().nullable().optional().openapi({ example: null }),
    owner: z.string().nullable().openapi({
      example: null,
      description:
        "Deprecated (ACM-5.2): the owner email is no longer stored, so this is always null. Read `ownerId`/`ownerType`.",
    }),
    ownerId: z.string().nullable().optional().openapi({
      example: "cm0member0001",
      description:
        "ACM-3.1: the owner principal — AccountMember.id (ownerType user) or Agent.id (ownerType agent). Null until set.",
    }),
    ownerType: z.enum(["user", "agent"]).nullable().optional().openapi({
      example: "user",
      description: "ACM-3.1: kind of principal `ownerId` names.",
    }),
    homeRepo: z.string().nullable().openapi({
      example: "org/repo",
      description: "The org/repo the session's planning files live in.",
    }),
    documents: z.array(PlanDocumentViewSchema).openapi({
      description:
        "The session's planning documents. Agent tokens only see documents whose home repo or a target repo is in their scope.",
    }),
    state: z
      .enum(["waiting", "active", "closed", "empty"])
      .openapi({ example: "active" }),
    waitingSince: z
      .string()
      .nullable()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
    lastActivityAt: z
      .string()
      .nullable()
      .openapi({ example: "2026-01-06T12:00:00.000Z" }),
    counts: z
      .object({
        total: z.number().int(),
        open: z.number().int(),
        closed: z.number().int(),
      })
      .openapi({ example: { total: 3, open: 2, closed: 1 } }),
    totalHours: z.number().openapi({
      example: 3.5,
      description:
        "Sum of the session's tasks' `hours` (null counts as 0), across every task regardless of status. Matches the admin session page's Est. Hours.",
    }),
    distinctLayers: z.number().int().openapi({
      example: 2,
      description:
        "Count of distinct non-empty task `layer` values in the session. Matches the admin session page's Layers.",
    }),
    agentIds: z.array(z.string()).openapi({ example: ["agent-1"] }),
    repos: z.array(z.string()).openapi({
      example: ["org/repo"],
      description: "The session's task repos (derived; not writable).",
    }),
    waitingTasks: z
      .array(
        z.object({
          id: z.string(),
          kind: z.enum(["hitl", "blocked", "pr_blocked"]),
          title: z.string(),
        }),
      )
      .openapi({
        example: [{ id: "task-1", kind: "hitl", title: "Rotate the API key" }],
      }),
    archived: z.boolean().openapi({ example: false }),
    taskCounts: z
      .record(z.string(), z.number().int())
      .optional()
      .openapi({
        example: { pending: 2, done: 1 },
        description:
          "Task count per status (only statuses with at least one task appear), across every task of the session. Returned by GET /sessions/{slug} only; absent from list items. `counts` keeps its open/closed split.",
      }),
    prs: z
      .array(
        z.object({
          repo: z.string().openapi({ example: "org/repo" }),
          prNumber: z.number().int().openapi({ example: 42 }),
          state: z.string().openapi({ example: "merged" }),
          perfectPr: z.string().nullable().openapi({
            example: "perfect",
            description:
              "The Perfect PR verdict outcome (`verdictOutcome`). Null unless `state` is `merged`, and null for a merged PR never evaluated.",
          }),
          strictPerfect: z.boolean().nullable().openapi({
            example: true,
            description:
              "Derived strict-perfect flag (verdict perfect, main green, held, no friction). Null unless `state` is `merged`, or when not yet known.",
          }),
          missedParts: z.array(z.string()).openapi({
            example: [],
            description:
              "Parts that missed (commits, ci, review). Empty unless `state` is `merged` and the verdict is `missed`.",
          }),
        }),
      )
      .optional()
      .openapi({
        description:
          "PRs linked to the session's tasks (by task id or repo + PR number) with the merged-only Perfect PR verdict. Returned by GET /sessions/{slug} only; absent from list items.",
      }),
  })
  .openapi("Session");

export type Session = z.infer<typeof SessionSchema>;

/** Path param for GET /sessions/:slug */
export const SessionSlugParamSchema = z
  .object({
    slug: z.string().openapi({ example: "shipwright-may-launch" }),
  })
  .openapi("SessionSlugParam");

/** Query for GET/PATCH /sessions/:slug — which account's session to address. */
export const SessionAccountQuerySchema = z
  .object({
    accountId: z.string().optional().openapi({
      example: "acme-a",
      description:
        "Admin tokens only: the account whose session to address. When omitted, the one account holding the slug (several accounts: 422 listing them; none: 404). For POST /sessions/{slug}/plan, when omitted the account every repo involved resolves to (see AccountChoiceError). Ignored for agent tokens, which are pinned to their own account.",
    }),
  })
  .openapi("SessionAccountQuery");

/** multi-account-3.2: `?accountId=` on admin-token creates. */
export const WriteAccountQuerySchema = z
  .object({
    accountId: z.string().optional().openapi({
      example: "acme-a",
      description:
        "Admin tokens only: the account to write to. When omitted, the deployment's only account, else the one account every repo involved resolves to; otherwise a 422 (or a 503 when the account lookup fails) listing the choices. Ignored for agent tokens, which always write to their own account.",
    }),
  })
  .openapi("WriteAccountQuery");

/**
 * multi-account-3.2: an admin-token write or session lookup could not choose
 * an account on its own; retry with `?accountId=` from `accountIds`.
 */
export const AccountChoiceErrorSchema = z
  .object({
    error: z.string().openapi({
      example:
        "repos resolve to more than one account: org/repo-a (acme-a); org/repo-b (acme-b); pass ?accountId=<id> to choose the account",
    }),
    reason: z
      .enum([
        "multiple_accounts",
        "no_account",
        "no_repos",
        "lookup_failed",
        "session_in_several_accounts",
        "account_required",
      ])
      .openapi({ example: "multiple_accounts" }),
    accountIds: z.array(z.string()).openapi({ example: ["acme-a", "acme-b"] }),
    repos: z
      .array(z.object({ repo: z.string(), accountIds: z.array(z.string()) }))
      .optional(),
  })
  .openapi("AccountChoiceError");

/** The 422/503 responses of an admin create that chooses its account. */
export const ACCOUNT_CHOICE_RESPONSES = {
  422: {
    description:
      "Admin token without `?accountId=` and the account is unclear: repos spanning accounts, a repo in several or no accounts, no repo in a multi-account deployment, or no account lookup configured (`reason: account_required`). The body lists the choices; nothing was written",
    content: { "application/json": { schema: AccountChoiceErrorSchema } },
  },
  503: {
    description:
      "Admin token without `?accountId=` and the account lookup failed — pass `?accountId=`; nothing was written (never the default account)",
    content: { "application/json": { schema: AccountChoiceErrorSchema } },
  },
} as const;

/** The 422 response of an admin session lookup by slug alone. */
export const SESSION_ACCOUNT_CHOICE_RESPONSE = {
  422: {
    description:
      "Admin token without `?accountId=` and several accounts hold this slug (`accountIds` lists them), or no slug lookup is configured (`reason: account_required`)",
    content: { "application/json": { schema: AccountChoiceErrorSchema } },
  },
} as const;

/**
 * account-consistency-7.1: the 422 of an admin-token write that names no
 * account (no `?accountId=`, nor `accountId` in the body where accepted).
 * Never falls back to the default account.
 */
export const ACCOUNT_REQUIRED_RESPONSE = {
  422: {
    description:
      "Admin token without an account (`reason: account_required`): pass `?accountId=`; nothing was written (never the default account)",
    content: { "application/json": { schema: AccountChoiceErrorSchema } },
  },
} as const;

/** Query params for GET /sessions */
export const SessionListQuerySchema = z
  .object({
    state: z
      .enum(["waiting", "active", "closed", "empty", "archived", "all"])
      .optional()
      .openapi({
        example: "waiting",
        description:
          "Omitted: archived===false AND state!=='closed'. A named state (waiting/active/closed/empty) matches rollup.state alone (not additionally archived-filtered). 'archived': archived===true (rollup state ignored). 'all': no filtering.",
      }),
    sort: z
      .enum(["waitingSince", "lastActivityAt", "createdAt"])
      .optional()
      .openapi({
        example: "waitingSince",
        description:
          "'waitingSince': waiting sessions first (oldest waitingSince first), then non-waiting sessions by lastActivityAt desc. 'createdAt': all sessions by createdAt desc (newest first). Default (or 'lastActivityAt'): all sessions by lastActivityAt desc, nulls last.",
      }),
    agentId: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .openapi({
        example: "agent-id-123",
        description:
          "Only sessions whose rollup.agentIds includes this agent. Repeatable and comma-separated (`?agentId=a&agentId=b` or `?agentId=a,b`): any-of, so a session matches when it has at least one of the given agents. Applied before `total` and paging, so both reflect the filtered set. A single value behaves as before.",
      }),
    repo: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .openapi({
        example: "org/repo",
        description:
          "Only sessions whose rollup.repos includes any of the given repo(s). Repeatable (?repo=a&repo=b).",
      }),
    org: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .openapi({
        example: "org",
        description:
          "Only sessions with a repo whose `org/repo` string starts with `<org>/`. Repeatable — pass `?org=` multiple times to match any of several orgs (e.g. `?org=a&org=b`).",
      }),
    repos: z.string().optional().openapi({
      example: "org/a,org/b",
      description:
        "Admin tokens only: comma-separated repos. A session is returned only when it has at least one task and every task repo is in this set; an empty value returns no sessions; absent is unrestricted. Ignored for agent tokens (their own scope wins).",
    }),
    q: z.string().optional().openapi({
      example: "launch",
      description: "Case-insensitive substring match against slug OR title.",
    }),
    owner: z.string().optional().openapi({
      example: "a@example.com",
      description:
        "Only sessions owned by the principal this email resolves to (matched on ownerId). An email with no matching principal matches nothing.",
    }),
    ownerId: z.string().optional().openapi({
      example: "cmember123",
      description:
        "ACM-3.3: only sessions whose ownerId (AccountMember.id or Agent.id) equals this exactly.",
    }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description:
        "Admin tokens only: restrict to one account's sessions. Omitted: every account's sessions, each labeled by `accountId`. Ignored for agent tokens, which are pinned to their own account.",
    }),
    limit: z.string().optional().openapi({ example: "50" }),
    cursor: cursorQueryParam("sessions"),
  })
  .openapi("SessionListQuery");

/** Response for GET /sessions */
export const SessionListResponseSchema = z
  .object({
    sessions: z.array(SessionSchema),
    total: z.number().int().openapi({ example: 10 }),
    limit: z.number().int().openapi({ example: 50 }),
    nextCursor: nextCursorField,
    ownerLookup: ownerLookupField,
  })
  .openapi("SessionListResponse");

/** Request body for PATCH /sessions/:slug — owner and home repo (title/archived are rejected with 400). */
export const SessionPatchBodySchema = z
  .object({
    owner: z.string().nullable().optional().openapi({
      example: "dev@example.com",
      description:
        "Owner email, resolved to ownerId/ownerType and not stored. Omitted: untouched. A string: sets the principal when it resolves (an unmatched email changes nothing). null: clears.",
    }),
    ownerId: z.string().nullable().optional().openapi({
      example: "cm0member0001",
      description:
        "ACM-3.1: the owner principal — AccountMember.id (ownerType user) or Agent.id (ownerType agent). Null until set. Wins over an `owner` email when both are sent.",
    }),
    ownerType: z.enum(["user", "agent"]).nullable().optional().openapi({
      example: "user",
      description: "ACM-3.1: kind of principal `ownerId` names.",
    }),
    homeRepo: z.string().nullable().optional().openapi({
      example: "org/repo",
      description:
        "Owner email, resolved to ownerId/ownerType and not stored. Omitted: untouched. A string: sets the principal when it resolves (an unmatched email changes nothing). null: clears.",
    }),
  })
  .openapi("SessionPatchBody");

// ─── Planning lock + scope preflight (PLU-2.4) ────────────────────────────────

/** Optional body for POST/DELETE /sessions/:slug/lock. */
export const SessionLockBodySchema = z
  .object({
    holder: z.string().min(1).optional().openapi({
      example: "agent-1",
      description:
        "Who holds the lock. Defaults to the calling token's agent id (or 'admin' for admin tokens). Release must name the same holder.",
    }),
  })
  .openapi("SessionLockBody");

/** A held planning lock. */
export const SessionLockSchema = z
  .object({
    holder: z.string().openapi({ example: "agent-1" }),
    acquiredAt: z.string().openapi({ example: "2026-11-17T10:00:00.000Z" }),
    expiresAt: z.string().openapi({ example: "2026-11-17T10:15:00.000Z" }),
  })
  .openapi("SessionLock");

/** 409 body when the planning lock is already held and unexpired. */
export const SessionLockConflictSchema = z
  .object({
    error: z.string().openapi({
      example: "planning lock held by agent-1 since 2026-11-17T10:00:00.000Z",
    }),
    holder: z.string().openapi({ example: "agent-1" }),
    acquiredAt: z.string().openapi({ example: "2026-11-17T10:00:00.000Z" }),
    expiresAt: z.string().openapi({ example: "2026-11-17T10:15:00.000Z" }),
  })
  .openapi("SessionLockConflict");

/** Response for DELETE /sessions/:slug/lock. */
export const SessionLockReleaseSchema = z
  .object({ released: z.literal(true) })
  .openapi("SessionLockRelease");

/** Query for GET /sessions/preflight/scope. */
export const ScopePreflightQuerySchema = z
  .object({
    repo: z.union([z.string(), z.array(z.string())]).openapi({
      example: "org/repo",
      description: "A repo (org/repo) to check. Repeatable (?repo=a&repo=b).",
    }),
  })
  .openapi("ScopePreflightQuery");

/** Response for GET /sessions/preflight/scope. */
export const ScopePreflightResponseSchema = z
  .object({
    covered: z.array(z.string()).openapi({ example: ["org/a"] }),
    uncovered: z.array(z.string()).openapi({ example: ["org/b"] }),
  })
  .openapi("ScopePreflightResponse");

// ─── Task Token ───────────────────────────────────────────────────────────────

/**
 * Token metadata returned from list/create (never the hash).
 * The `token` field (the SHA-256 hash) is NEVER exposed via the API.
 */
export const TaskTokenSchema = z
  .object({
    id: z.string().openapi({ example: "clxtoken123456" }),
    label: z.string().nullable().optional().openapi({ example: "ci-runner" }),
    agentId: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "agent-id-123" }),
    readOnly: z.boolean().optional().openapi({
      example: false,
      description: "true = read-only token (GET only; writes and /tokens routes return 403)",
    }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
    revokedAt: z
      .string()
      .datetime()
      .nullable()
      .optional()
      .openapi({ example: null }),
    lastUsedAt: z.string().datetime().nullable().openapi({
      example: "2026-01-01T12:00:00.000Z",
      description:
        "Last successful authentication with this token, accurate to about an hour. null = not used since tracking began (tracking starts when this field ships; earlier use is not recorded).",
    }),
  })
  .openapi("TaskToken");

export type TaskToken = z.infer<typeof TaskTokenSchema>;

// ─── Task route schemas ───────────────────────────────────────────────────────

/** Path param for routes with /:id */
export const TaskIdParamSchema = z.object({
  id: z.string().openapi({ example: "clx1234567890" }),
});

/** Query params for GET /tasks/:id */
export const TaskGetQuerySchema = z.object({
  scopeAgentIds: z.string().optional().openapi({
    example: "agent-a,agent-b",
    description:
      "Admin tokens only: comma-separated agent ids. With `scopeRepos`, the task is returned only when its `assignee` is in these ids OR its `repo` is in `scopeRepos` (same rule as the list; assignee only, not claimedBy); otherwise the same `404` as a missing task. The scope is active when either param is present; an empty scope matches nothing. Agent tokens get a 400.",
  }),
  scopeRepos: z.string().optional().openapi({
    example: "org/a,org/b",
    description:
      "Admin tokens only: comma-separated repos (`org/repo`). See `scopeAgentIds`.",
  }),
});

/** Query params for GET /tasks */
export const TaskListQuerySchema = z.object({
  status: z.string().optional().openapi({
    example: "pending,blocked",
    description:
      "Filter by status. Comma-separated for any-of (e.g. `?status=pending,blocked`); items are trimmed and an unknown or empty value is a 400 `invalid status`. Takes precedence over `state`. Ignored by `?ready=true` / `?state=ready|blocked`.",
  }),
  idPrefix: z.string().optional().openapi({
    example: "ABC-1.",
    description:
      "Only tasks whose id starts with this prefix (case-sensitive). Composes with every other filter, including `?ready=true` / `?state=ready|blocked`.",
  }),
  q: z.string().optional().openapi({
    example: "login",
    description:
      "Case-insensitive substring match on the task title. Composes with every other filter, including `?ready=true` / `?state=ready|blocked`.",
  }),
  state: z
    .enum(["open", "closed", "in_progress", "ready", "blocked"])
    .optional()
    .openapi({ example: "open" }),
  source: z.string().optional().openapi({ example: "entropy-fix" }),
  session: z.string().optional().openapi({ example: "session-123" }),
  repo: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .openapi({
      example: "org/repo",
      description:
        "Filter by repo (`org/repo` format). Repeatable — pass `?repo=` multiple times to match any repo in the list (e.g. `?repo=org/a&repo=org/b`). A single `?repo=` behaves identically to before (exact match).",
    }),
  org: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .openapi({
      example: "org",
      description:
        "Filter by org — matches any repo whose `org/repo` string starts with `<org>/`. Repeatable — pass `?org=` multiple times to match any of several orgs. Combines with `repo` as an AND filter.",
    }),
  assignee: z.string().optional().openapi({ example: "user@example.com" }),
  owner: z.string().optional().openapi({
    example: "dev@example.com",
    description:
      "Only tasks whose session is owned by the principal this email resolves to (matched on ownerId, same account). An email with no matching principal matches nothing.",
  }),
  ownerId: z.string().optional().openapi({
    example: "cmember123",
    description:
      "Only tasks whose session's ownerId (AccountMember.id or Agent.id) equals this exactly (same account).",
  }),
  originKind: OriginKindSchema.optional().openapi({
    example: "cron",
    description: `Only tasks with this origin kind. ${ORIGIN_KIND_DESCRIPTION}`,
  }),
  originRef: z.string().optional().openapi({
    example: "test-readiness",
    description:
      "Only tasks with this origin ref (exact match). For cron tasks this is the SystemCronDefinition id.",
  }),
  blockedReasonCode: z.string().optional().openapi({
    example: "main_red",
    description:
      "Only tasks whose `blockedReasonCode` equals this value (exact match, open string). Works on the paginated list, on `?state=blocked` and on `?state=ready`, and composes with their other filters, including `repos`. The admin-only `scopeAgentIds`/`scopeRepos` apply to the paginated list only, not to `?state=ready|blocked`.",
  }),
  claimedBy: z.string().optional().openapi({ example: "agent-id-123" }),
  agentId: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .openapi({
      example: "agent-id-123",
      description:
        "Filter to tasks whose `assignee` OR `claimedBy` is any of the given agent ids. Repeatable (`?agentId=a&agentId=b`) and comma-separated values are accepted; blank values are ignored, so an absent or blank param is no filter. Narrows only (ANDs with every other filter, including `limit`/`cursor` paging, and `total` counts the filtered set). Also narrows `?state=ready|blocked`.",
    }),
  branch: z.string().optional().openapi({ example: "feat/feature-x" }),
  pr: z.string().optional().openapi({ example: "42" }),
  limit: z.string().optional().openapi({
    example: "50",
    description:
      "Page size. `?state=ready` and `?state=blocked` are unpaged unless this (or `cursor`) is sent; when sent they are paged by (createdAt, id) — ascending, or `sort=desc` for blocked — and `total` stays the full match count.",
  }),
  column: z.enum(TASK_COLUMNS).optional().openapi({
    example: "blocked",
    description:
      "Only tasks the board places in this column (planning, ideas, queued, in_progress, blocked) — identical to bucketTaskColumn, including dependency-blocked, hitl and PR-blocked tasks. Composes with limit/cursor; `total` is the exact column size. Paginated list only; an unknown value is a 400.",
  }),
  cursor: z.string().optional().openapi({
    description:
      "Opaque keyset cursor from a previous response's `nextCursor`. Returns rows after that (createdAt, id) position. A malformed cursor is a 400. Also honored by `?state=ready|blocked`, which stay unpaged unless `limit` or `cursor` is sent.",
  }),
  fields: z.string().optional().openapi({
    example: "status,repo",
    description:
      "Comma-separated field projection. Each record then carries exactly `id` plus the named fields (any Task column, or the derived `blockedBy`, `state`, `blockState`, `owner`, `ownerId`, `ownerType`, `claimState`, `claimExpiresAt`); the response envelope is unchanged. Stored columns are projected at the database query and derived fields are computed only when named. An unknown field is a 400 naming it. With `fields`, `limit` may be up to 1000 (a larger value is a 400); without it, behavior is unchanged. The keyset cursor behaves identically with or without `fields`.",
  }),
  ready: z.enum(["true", "false"]).optional().openapi({ example: "true" }),
  accountId: z.string().optional().openapi({
    example: "acct_123",
    description:
      "Admin tokens only: narrow results to one account. Ignored for agent tokens, which are always pinned to their own account.",
  }),
  hitl: z.enum(["true", "false"]).optional().openapi({ example: "true" }),
  hasPr: z.enum(["true", "false"]).optional().openapi({
    example: "true",
    description:
      "`true` returns only tasks with a `pr` set; `false` only tasks without one. Combines with every other filter as an AND; omitted, responses are unchanged.",
  }),
  kind: z
    .enum(["dev", "prd", "initiative", "idea", "command"])
    .optional()
    .openapi({
      example: "prd",
      description:
        "Filter by TaskKind. Combines with every other filter as an AND. Note `?kind=<prd|initiative|idea|command>&ready=true` is always empty — ready.ts excludes every non-dev kind structurally.",
    }),
  excludeKind: z
    .enum(["dev", "prd", "initiative", "idea", "command"])
    .optional()
    .openapi({
      example: "idea",
      description:
        "Exclude tasks of this TaskKind (e.g. `idea` to hide ideas). Narrows only: ANDs with every other filter, including `limit`/`cursor` paging, and `total` counts the filtered set. Ignored when `kind` is also given. Also narrows `?state=ready|blocked`.",
    }),
  scopeAgentIds: z.string().optional().openapi({
    example: "agent-a,agent-b",
    description:
      "Admin tokens only: comma-separated agent ids. With `scopeRepos`, restricts the list to tasks whose `assignee` is in these ids OR whose `repo` is in `scopeRepos` (assignee only, not claimedBy). The scope is active when either param is present; an empty scope returns no tasks. ANDs with every other filter. Agent tokens get a 400 — they cannot widen their own visibility.",
  }),
  repos: z.string().optional().openapi({
    example: "org/a,org/b",
    description:
      "Admin tokens only: comma-separated repos (`org/repo`) restricting the list (and its total) to tasks in those repos. An empty value returns no tasks; absent is unrestricted. Ignored for agent tokens (their own repo scope wins).",
  }),
  scopeRepos: z.string().optional().openapi({
    example: "org/a,org/b",
    description:
      "Admin tokens only: comma-separated repos (`org/repo`). See `scopeAgentIds`.",
  }),
  sort: z.enum(["asc", "desc"]).optional().openapi({ example: "asc" }),
  updatedSince: z.string().optional().openapi({
    example: "2026-01-01T00:00:00.000Z",
    description:
      "Only return tasks with updatedAt >= this ISO timestamp. A conservative pre-filter, not a precise sync anchor.",
  }),
  createdFrom: z.string().optional().openapi({
    example: "2026-11-01T00:00:00.000Z",
    description:
      "Only return tasks with createdAt >= this ISO timestamp (inclusive). Applies to the paginated list only, not `?state=ready|blocked`.",
  }),
  createdTo: z.string().optional().openapi({
    example: "2026-11-08T00:00:00.000Z",
    description:
      "Only return tasks with createdAt <= this ISO timestamp (inclusive). Applies to the paginated list only, not `?state=ready|blocked`.",
  }),
  anchorFrom: z.string().optional().openapi({
    example: "2026-11-01T00:00:00.000Z",
    description:
      "Only return tasks whose window anchor (`completedAt ?? mergedAt ?? startedAt ?? createdAt`) is >= this ISO timestamp (inclusive). An unparseable value is a 400. Applies to the paginated list only, not `?state=ready|blocked`.",
  }),
  anchorTo: z.string().optional().openapi({
    example: "2026-11-08T00:00:00.000Z",
    description:
      "Only return tasks whose window anchor (`completedAt ?? mergedAt ?? startedAt ?? createdAt`) is <= this ISO timestamp (inclusive). An unparseable value is a 400. Applies to the paginated list only, not `?state=ready|blocked`.",
  }),
});

/** Response for GET /tasks */
export const TaskListResponseSchema = z
  .object({
    tasks: z.array(TaskSchema),
    total: z.number().int().openapi({ example: 10 }),
    nextCursor: z.string().nullable().openapi({
      example: null,
      description:
        "Opaque cursor for the next page (pass as `?cursor=`); null on the last page and for `?ready=true` / `?state=blocked`.",
    }),
    scopeDegraded: z.boolean().openapi({
      example: false,
      description:
        "True only when the agent token's repo-scope resolver call itself failed upstream (network error, timeout, non-2xx, malformed JSON) — distinct from a legitimate empty repo scope. Always false for admin tokens.",
    }),
    ownerLookup: ownerLookupField,
  })
  .openapi("TaskListResponse");

/** Accepted forms for a client-supplied `pr` (normalized to the integer PR number server-side). */
const PrInputSchema = z.unknown().optional().openapi({
  example: 42,
  description:
    'PR number. Accepts a positive integer, an integer string (`"42"`), or a github.com pull-request URL (`https://github.com/<owner>/<repo>/pull/<n>`); stored as the integer. Any other value is rejected with 400 by the handler (not the schema, so the error message names the accepted forms).',
});

/** Request body for POST /tasks.
 * Required fields (title, status, repo) are validated by the handler rather
 * than by Zod so custom error messages are returned instead of ZodError objects.
 * All fields are optional here; the handler enforces presence at runtime.
 */
export const CreateTaskBodySchema = z
  .object({
    reasonCode: z.string().nullable().optional().openapi({
      example: "needs_decision",
      description:
        "Optional block reason code (open string, e.g. `main_red`, `gate`, or any new code). When given with a write that sets a block it wins over parsing `blockedReason` and is stored as `blockedReasonCode`; a code outside the seeded table is stored as given with resolver `unknown`. Omit it and the code is parsed from the reason text. Older clients that never send it keep working.",
    }),
    title: z
      .string()
      .min(1)
      .optional()
      .openapi({ example: "Implement feature X" }),
    status: z.string().min(1).optional().openapi({ example: "pending" }),
    repo: z.string().nullable().optional().openapi({ example: "org/repo" }),
    session: z.string().optional().openapi({ example: "session-123" }),
    description: z.string().optional().openapi({
      example: "Task description",
      description: TASK_SIZE_LIMITS_DESCRIPTION,
    }),
    layer: z.string().optional().openapi({ example: "service" }),
    branch: z.string().optional().openapi({ example: "feat/feature-x" }),
    pr: PrInputSchema,
    dependencies: z
      .array(z.string())
      .optional()
      .openapi({ description: DEPENDENCIES_DESCRIPTION, example: [] }),
    acceptanceCriteria: z.array(z.string()).optional().openapi({ example: [] }),
    assignee: z.string().optional().openapi({ example: "user@example.com" }),
    priority: z.enum(PRIORITIES).nullable().optional().openapi({
      example: "high",
      description:
        "`low | medium | high`; other values are rejected with 400. Null/absent defaults to `medium` on create.",
    }),
    type: z.string().optional().openapi({ example: "feature" }),
    source: z.string().optional().openapi({ example: "manual" }),
    owner: z.unknown().optional().openapi({
      description:
        "ACM-8.6: accepted and ignored — a task's owner is its session's. Older plugins still send it.",
    }),
    ownerId: z.unknown().optional().openapi({
      description: "ACM-8.6: accepted and ignored (see `owner`).",
    }),
    ownerType: z.unknown().optional().openapi({
      description: "ACM-8.6: accepted and ignored (see `owner`).",
    }),
    planDocumentId: z.string().nullable().optional().openapi({
      example: "doc-plan-1",
    }),
    specDocumentId: z.string().nullable().optional().openapi({
      example: "doc-spec-1",
    }),
    originKind: OriginKindSchema.nullable().optional().openapi({
      example: "skill",
      description: ORIGIN_KIND_DESCRIPTION,
    }),
    originRef: z.string().nullable().optional().openapi({
      example: "plan-session",
    }),
    docsSkipReason: z.string().nullable().optional().openapi({
      example: "no docs affected",
      description:
        "Why the dev-task docs-refresher was skipped, set at hand-off. Optional; null/omitted when it ran or was not recorded.",
    }),
    specComplianceResult: z
      .array(
        z.object({
          criterion: z.string(),
          result: z.enum(["met", "partial", "not_met"]),
        }),
      )
      .nullable()
      .optional()
      .openapi({
        example: [{ criterion: "accepts the fields", result: "met" }],
        description:
          "Per-criterion spec-compliance outcome from dev-task, as `{criterion, result: met|partial|not_met}[]`. Optional; a malformed value is a 400.",
      }),
    pluginVersion: z.string().nullable().optional().openapi({
      example: "1.42.0",
      description:
        "Version of the Shipwright plugin that ran the dev-task hand-off. Optional; first write wins (once set, later writes are ignored). Null for tasks handed off by older plugins.",
    }),
    stampModel: z.string().nullable().optional().openapi({
      example: "claude-opus-5-5",
      description:
        "Model that ran the dev-task hand-off (see `pluginVersion` for the first-write-wins rule). Distinct from `model`, the tier the task was planned for.",
    }),
    ciGateResult: z.string().nullable().optional().openapi({
      example: "passed",
      description:
        "CI gate outcome recorded at hand-off (e.g. `passed`, `failed`, `none`). Optional free string.",
    }),
    causedByPr: z.string().nullable().optional().openapi({
      example: "org/repo#12",
      description:
        "The PR this task was filed to fix a defect from, as `org/repo#number`. Distinct from `pr`, which is the PR this task itself produces. Set by the filer, never inferred; first write wins (once set, later writes are ignored). A malformed value is a 400. Counted as `linkedDefects` on the named PR.",
    }),
    kind: z
      .enum(["dev", "prd", "initiative", "idea", "command"])
      .optional()
      .openapi({
        example: "dev",
        description: "What the task is (TKD-1.1). Defaults to `dev`.",
      }),
  })
  .passthrough()
  .openapi("CreateTaskBody");

/** Request body for PATCH /tasks/:id */
export const UpdateTaskBodySchema = z
  .object({
    reasonCode: z.string().nullable().optional().openapi({
      example: "needs_decision",
      description:
        "Optional block reason code (open string, e.g. `main_red`, `gate`, or any new code). When given with a write that sets a block it wins over parsing `blockedReason` and is stored as `blockedReasonCode`; a code outside the seeded table is stored as given with resolver `unknown`. Omit it and the code is parsed from the reason text. Older clients that never send it keep working.",
    }),
    pr: PrInputSchema,
    priority: z.enum(PRIORITIES).nullable().optional().openapi({
      example: "high",
      description: "`low | medium | high`; other values are rejected with 400.",
    }),
    docsSkipReason: z.unknown().optional().openapi({
      example: "no docs affected",
      description:
        "Why the dev-task docs-refresher was skipped, set at hand-off. Optional string (or null); null/omitted when it ran or was not recorded. On PATCH a non-string value is ignored and named in `ignoredFields`, not a 400.",
    }),
    specComplianceResult: z
      .unknown()
      .optional()
      .openapi({
        example: [{ criterion: "accepts the fields", result: "met" }],
        description:
          "Per-criterion spec-compliance outcome from dev-task, as `{criterion, result: met|partial|not_met}[]`. Optional array (or null). On PATCH a malformed value (not an array, or an entry without a string `criterion` and a `result` of met/partial/not_met in any case, e.g. `MET`, `NOT MET`) is ignored, not a 400: the stored value is kept and the field is named in `ignoredFields` on the response. Accepted spellings are stored as `met`, `partial`, `not_met`.",
      }),
    pluginVersion: z.unknown().optional().openapi({
      example: "1.42.0",
      description:
        "Version of the Shipwright plugin that ran the hand-off. Optional string (or null); first write wins. On PATCH a non-string value is ignored and named in `ignoredFields`, not a 400.",
    }),
    stampModel: z.unknown().optional().openapi({
      example: "claude-opus-5-5",
      description:
        "Model that ran the hand-off (see `pluginVersion`). Optional string (or null); first write wins; a non-string value is ignored like `pluginVersion`.",
    }),
    ciGateResult: z.unknown().optional().openapi({
      example: "passed",
      description:
        "CI gate outcome recorded at hand-off (e.g. `passed`, `failed`, `none`). Optional free string (string or null). On PATCH a non-string value is ignored and named in `ignoredFields`, not a 400.",
    }),
    causedByPr: z.string().nullable().optional().openapi({
      example: "org/repo#12",
      description:
        "The PR this task was filed to fix a defect from, as `org/repo#number`. Distinct from `pr`, which is the PR this task itself produces. Set by the filer, never inferred; first write wins (once set, later writes are ignored). A malformed value is a 400. Counted as `linkedDefects` on the named PR.",
    }),
    kind: z
      .enum(["dev", "prd", "initiative", "idea", "command"])
      .optional()
      .openapi({
        example: "initiative",
        description:
          "Change what the task is (INI-1.1) — e.g. promote an `idea` to an `initiative`, or an `initiative` to `dev`.",
      }),
  })
  .passthrough()
  .openapi("UpdateTaskBody");

/** Single item in a bulk insert array.
 * Required fields (title, status, repo) are optional here so the handler can
 * return custom error messages rather than raw ZodError objects.
 */
const BulkInsertItemSchema = z
  .object({
    title: z
      .string()
      .min(1)
      .optional()
      .openapi({ example: "Implement feature X" }),
    status: z.string().min(1).optional().openapi({ example: "pending" }),
    repo: z.string().nullable().optional().openapi({ example: "org/repo" }),
    pr: PrInputSchema,
  })
  .passthrough();

/** Request body for POST /tasks/bulk.
 * The batch-size cap (MAX_BULK_TASKS in task-service.ts) is enforced by the
 * service rather than by Zod here, for the same reason the required fields
 * above are — a custom BadRequestError message instead of a raw ZodError —
 * but it is advertised in the generated spec via `maxItems` below.
 */
export const BulkInsertBodySchema = z
  .array(BulkInsertItemSchema)
  .openapi("BulkInsertBody", {
    maxItems: MAX_BULK_TASKS,
    description: `Tasks to insert, at most ${MAX_BULK_TASKS} per call (TSW-1.3: the whole array runs in one transaction, and the cap bounds that transaction's budget). An over-cap batch is rejected with 400 — split it.`,
  });

/** Response for POST /tasks/bulk */
export const BulkInsertResponseSchema = z
  .object({
    inserted: z.number().int().openapi({ example: 3 }),
    updated: z.number().int().openapi({ example: 1 }),
    skipped: z.array(z.string()).openapi({
      example: [],
      description:
        "Always empty on success (TSW-1.3). bulk() is atomic — a single task id collision (P2002) now hard-fails the whole batch with 409 instead of skipping that task and continuing. This field is retained only for response-shape backward compatibility.",
    }),
  })
  .openapi("BulkInsertResponse");

// ─── Session plan write (PWE-3.1) ──────────────────────────────────────────────

/** The plan document part of POST /sessions/:slug/plan. */
const SessionPlanDocumentSchema = z
  .object({
    repo: z.string().min(1).openapi({
      example: "org/home",
      description: "Home repo (org/repo) the plan file lives in.",
    }),
    path: z
      .string()
      .min(1)
      .openapi({ example: "planning/shipwright-may-launch/PLAN.md" }),
    owner: z.string().nullable().optional().openapi({
      example: "dev@example.com",
      description:
        "Resolved to the session's ownerId when it has none (first one wins, as POST /documents); the email is not stored. A `title` sent by older plugins is ignored.",
    }),
    ownerId: z.string().nullable().optional().openapi({
      example: "cm0member0001",
      description:
        "ACM-3.1: the owner principal — AccountMember.id (ownerType user) or Agent.id (ownerType agent). Null until set. Wins over an `owner` email when both are sent.",
    }),
    ownerType: z.enum(["user", "agent"]).nullable().optional().openapi({
      example: "user",
      description: "ACM-3.1: kind of principal `ownerId` names.",
    }),
    repos: z
      .array(z.string().min(1))
      .optional()
      .openapi({ example: ["org/repo", "org/other"] }),
    pluginVersion: z
      .string()
      .min(1)
      .nullable()
      .optional()
      .openapi({ example: "1.42.0", description: STAMP_PLUGIN_VERSION_DESC }),
    model: z
      .string()
      .min(1)
      .nullable()
      .optional()
      .openapi({ example: "claude-opus-5-5", description: STAMP_MODEL_DESC }),
    ranBy: z
      .enum(PLAN_DOCUMENT_RAN_BY_VALUES)
      .nullable()
      .optional()
      .openapi({ example: "person", description: STAMP_RAN_BY_DESC }),
  })
  .openapi("SessionPlanDocument");

/** Request body for POST /sessions/:slug/plan. */
export const SessionPlanBodySchema = z
  .object({
    plan: SessionPlanDocumentSchema,
    tasks: z.array(BulkInsertItemSchema).openapi({
      maxItems: MAX_BULK_TASKS,
      description: `Tasks to create, same shape and validation as POST /tasks/bulk (at most ${MAX_BULK_TASKS}). Each is stamped with the session, \`planDocumentId\` and \`originRef\` (both the plan document id) and \`originKind: document\`; a task's own \`session\` must be absent or equal the slug. A task's \`owner\`, \`ownerId\` and \`ownerType\` are accepted and ignored: a task's owner is its session's. A task may carry \`specNumber\` (the number of a spec in \`specs\`; resolved to \`specDocumentId\` and not stored) instead of \`specDocumentId\`. Any other key that is not a task field is a 400 naming it.`,
    }),
    specs: z
      .array(z.number().int().positive())
      .optional()
      .openapi({
        example: [1, 2],
        description:
          "Spec numbers in this session this plan covers. Each must be registered and referenced by a task (via `specNumber` or `specDocumentId`) — that reference is what makes a spec `planned` (derived, nothing is stamped on the spec). An unregistered number, or a number no task references, is a 400 and rolls back the whole write.",
      }),
    holder: z.string().min(1).optional().openapi({
      example: "agent-1",
      description:
        "Planning-lock identity. Defaults to the calling token's agent id (or 'admin'). A live lock held by anyone else is a 409. When sent explicitly, the lock is released on success (no-op if free or expired) and left held on failure.",
    }),
    closes: z
      .object({
        taskId: z.string().min(1).openapi({ example: "ini-1" }),
      })
      .nullable()
      .optional()
      .openapi({
        description:
          "Close the initiative/idea/prd task this plan answers, in the same transaction: an open one becomes `done` with `source` = the plan path and `planDocumentId` set; an already-closed one only gets `planDocumentId` linked. A missing task, a `dev` task or a task outside an agent token's repo scope is left alone (never an error).",
      }),
  })
  .openapi("SessionPlanBody");

/** Response for POST /sessions/:slug/plan. */
export const SessionPlanResponseSchema = z
  .object({
    planDocumentId: z.string().openapi({ example: "clx0plan" }),
    inserted: z.number().int().openapi({ example: 3 }),
  })
  .openapi("SessionPlanResponse");

/**
 * Request body for PATCH /tasks/by-pr (MPD-1.2). Shape violations (empty or
 * over-cap prNumbers, non-positive-integer entries, unknown status) are
 * rejected by the app's validation hook as 400.
 */
export const PatchTasksByPrBodySchema = z
  .object({
    repo: z.string().min(1).openapi({ example: "org/repo" }),
    prNumbers: z
      .array(z.number().int().positive())
      .min(1)
      .max(MAX_PATCH_BY_PR_NUMBERS)
      .openapi({
        example: [101, 102],
        description: `PR numbers of \`repo\`, 1 to ${MAX_PATCH_BY_PR_NUMBERS} positive integers.`,
      }),
    status: z.enum(BY_PR_TARGET_STATUSES).openapi({ example: "deployed" }),
    at: z.string().min(1).optional().openapi({
      example: "2026-07-02T00:00:00.000Z",
      description:
        "ISO timestamp stamped into deployedAt/releasedAt. Defaults to now.",
    }),
  })
  .openapi("PatchTasksByPrBody");

/** Response for PATCH /tasks/by-pr */
export const PatchTasksByPrResponseSchema = z
  .object({
    updated: z.array(z.string()).openapi({
      description: "Ids of `merged` tasks moved to the requested status.",
    }),
    unchanged: z.array(z.string()).openapi({
      description: "Ids of tasks already at the requested status (no-op).",
    }),
    skipped: z.array(z.object({ id: z.string(), status: z.string() })).openapi({
      description:
        "Matching tasks in any other status; never modified. Carries their current status.",
    }),
  })
  .openapi("PatchTasksByPrResponse");

/** Response for GET /tasks/distinct */
export const DistinctResponseSchema = z
  .object({
    sessions: z.array(z.string()).openapi({ example: ["session-1"] }),
    repos: z.array(z.string()).openapi({ example: ["org/repo"] }),
    orgs: z.array(z.string()).openapi({ example: ["org"] }),
  })
  .openapi("DistinctResponse");

/** Request body for POST /tasks/:id/claim (admin tokens supply claimedBy) */
export const ClaimBodySchema = z
  .object({
    claimedBy: z.string().optional().openapi({ example: "agent-id-123" }),
  })
  .openapi("ClaimBody");

/** Request body for POST /tasks/:id/fail */
export const FailBodySchema = z
  .object({
    reason: z.string().optional().openapi({ example: "build failed" }),
    reasonCode: z.string().nullable().optional().openapi({
      example: "ci_needs_human",
      description:
        "Optional block reason code (open string, e.g. `main_red`, `gate`, or any new code). When given with a write that sets a block it wins over parsing `blockedReason` and is stored as `blockedReasonCode`; a code outside the seeded table is stored as given with resolver `unknown`. Omit it and the code is parsed from the reason text. Older clients that never send it keep working.",
    }),
  })
  .openapi("FailBody");

/**
 * Request body for POST /tasks/:id/skip (SRB-1.1). `reason` is optional —
 * when omitted, the route defaults it server-side to "unspecified" before
 * calling TaskService.recordSkip(), so recordSkip() always has a concrete
 * string to compare against the task's current lastSkipReason.
 */
export const SkipBodySchema = z
  .object({
    reason: z.string().optional().openapi({
      example: "dev-task:deferred:unmet-hidden-requirement",
    }),
  })
  .openapi("SkipBody");

/** UBL-1.1: optional body of POST /tasks/:id/unblock. */
export const UnblockBodySchema = z
  .object({
    to: z.enum(UNBLOCK_TARGETS).optional().openapi({
      description:
        "Target status. Omit to infer from task.pr and the PR record (never deployed/released).",
    }),
  })
  .openapi("UnblockBody");

/** Most characters a close-unstarted reason may carry (it is stored as the task note). */
export const MAX_CLOSE_REASON_LENGTH = 1000;

/** patrol-self-cleanup-3.1: body of POST /tasks/:id/close-unstarted. */
export const CloseUnstartedBodySchema = z
  .object({
    reason: z.string().trim().min(1).max(MAX_CLOSE_REASON_LENGTH).openapi({
      description:
        "Why the task is cancelled, stored as the task note. Name the scan that no longer reports the finding.",
      example:
        "patrol self-close: environments-scan no longer reports lockfile for org/repo",
    }),
  })
  .openapi("CloseUnstartedBody");

/** Optional self-reported reasons, shared by the gate and closing-message bodies. */
export const StatedReasonsSchema = z
  .array(
    z.object({
      step: z.string().min(1).max(STATED_REASON_STEP_MAX_LENGTH).openapi({
        example: "shipwright:code-reviewer",
        description: "Id of the required step the reason is about.",
      }),
      reason: z.string().min(1).max(STATED_REASON_MAX_LENGTH).openapi({
        description:
          "Short self-reported reason, already scrubbed of secret patterns by the caller.",
      }),
    }),
  )
  .max(STATED_REASONS_MAX_ENTRIES)
  .optional()
  .openapi({
    description:
      "Optional self-reported reasons for missed required steps. Distinct from `reason` (why a run was exempt). Stored in the event's JSON value only (gate event, or closing-message event for patch and merge, which have no gate record) and never changes a gate outcome. GET /adherence-facts returns the closing-message ones parsed, without the message text.",
  });

/** Optional self-reported steps done, shared by the gate and closing-message bodies. */
export const StepsRanSchema = z
  .array(
    z.object({
      step: z.string().min(1).max(STATED_REASON_STEP_MAX_LENGTH).openapi({
        example: "9.5",
        description: "Id of the step the run says it did.",
      }),
      result: z.string().min(1).max(STATED_REASON_MAX_LENGTH).openapi({
        description:
          "Short self-reported result, already scrubbed of secret patterns by the caller.",
      }),
    }),
  )
  .max(STATED_REASONS_MAX_ENTRIES)
  .optional()
  .openapi({
    description:
      "Optional self-reported steps the run says it did (`[step-ran:<id>] <result>` lines). Stored in the event's JSON value only and never changes a gate outcome.",
  });

/**
 * Request body for POST /prs/:id/gate and POST /tasks/:id/gate
 * (review-dispatch-gate-3.3): one required-dispatch gate outcome. The
 * cross-field rule (a miss names its missing types, pass/exempt name none)
 * is checked by gateInputError() in the handler.
 */
export const GateBodySchema = z
  .object({
    phase: z.enum(GATE_PHASES).openapi({
      example: "review",
      description: "The gated phase whose run this outcome is for.",
    }),
    outcome: z.enum(GATE_OUTCOMES).openapi({
      example: "miss",
      description:
        "`pass` (every required dispatch ran), `miss` (one or more did not) or `exempt` (the run ended in an early exit before producing a review or PR).",
    }),
    missing: z
      .array(z.string().min(1).max(200))
      .max(20)
      .default([])
      .openapi({
        example: ["shipwright:code-reviewer"],
        description:
          "Required dispatch types the run did not make. Non-empty on a `miss`, empty otherwise.",
      }),
    mode: z.enum(GATE_MODES).default("report").openapi({
      example: "report",
      description:
        "Gate mode. `report` (default) appends a gate event and changes no other state. `enforce` also applies the gate transitions (hold, withdraw review, block, clear) in the same transaction.",
    }),
    reason: z.string().min(1).max(500).optional().openapi({
      example: "silent",
      description: "Why the run was exempt (e.g. `silent`, a skip reason).",
    }),
    runId: z.string().min(1).max(200).optional().openapi({
      example: "cmrchtve8000bcf0182orcsbb",
      description:
        "Optional id of the run the outcome belongs to. Stored in the gate event's JSON value only; omit it and older records stay valid.",
    }),
    statedReasons: StatedReasonsSchema,
    stepsRan: StepsRanSchema,
  })
  .openapi("GateBody");

/**
 * Body of POST /tasks/:id/closing-message and POST /prs/:id/closing-message
 * (adherence-reasons-5.3).
 */
export const ClosingMessageBodySchema = z
  .object({
    runId: z.string().min(1).max(200).openapi({
      example: "cmrchtve8000bcf0182orcsbb",
      description: "Id of the loop run whose closing message this is.",
    }),
    phase: z.string().min(1).max(50).optional().openapi({
      example: "dev-task",
      description: "Phase the run executed (dev-task, review or patch).",
    }),
    message: z.string().min(1).max(CLOSING_MESSAGE_MAX_LENGTH).openapi({
      description:
        "The run's final message, already scrubbed of secret patterns and capped by the caller.",
    }),
    statedReasons: StatedReasonsSchema,
    stepsRan: StepsRanSchema,
  })
  .openapi("ClosingMessageBody");

// ─── PR Route Schemas ─────────────────────────────────────────────────────────

export const PrIdParamSchema = z
  .object({
    id: z.string().openapi({ example: "clx0987654321" }),
  })
  .openapi("PrIdParam");

export const PrListQuerySchema = z
  .object({
    accountId: z.string().optional().openapi({
      example: "acme-a",
      description:
        "Admin tokens only: narrow the list (and its total) to one account's PRs. Ignored for agent tokens, which are pinned to their own account.",
    }),
    repo: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .openapi({
        example: "org/repo",
        description:
          "Filter by repo. Repeatable (?repo=a&repo=b) to match any of several repos.",
      }),
    repos: z.string().optional().openapi({
      example: "org/a,org/b",
      description:
        "Admin tokens only: comma-separated repos restricting the list (and its total) to PRs in those repos. An empty value returns no PRs; absent is unrestricted. Ignored for agent tokens (their own repo scope wins).",
    }),
    org: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .openapi({
        example: "org",
        description:
          "Filter by org — matches repos whose 'org/repo' starts with '<org>/'. Repeatable (?org=a&org=b) to match any of several orgs. Composable with repo (AND).",
      }),
    prNumber: z
      .string()
      .optional()
      .openapi({ example: "42", description: "PR number (parsed as integer)" }),
    state: z
      .enum(["open", "merged", "closed"])
      .optional()
      .openapi({ example: "open" }),
    reviewState: z
      .enum(["pending", "in_progress", "posted", "approved"])
      .optional()
      .openapi({ example: "pending" }),
    staged: z
      .enum(["true", "false"])
      .optional()
      .openapi({ example: "false", description: "Filter by staged flag" }),
    limit: z
      .string()
      .optional()
      .openapi({ example: "50", description: "Max records to return" }),
    ciChecked: z.enum(["true", "false"]).optional().openapi({
      example: "false",
      description:
        "CI completeness filter on `ciCheckedAt`: false returns only PRs whose CI results are not complete (ciCheckedAt is null), true only complete ones. Omit for no filter. Compose with `state=merged` to list merged PRs still needing a CI check.",
    }),
    ready: z.enum(["true", "false"]).optional().openapi({
      example: "true",
      description:
        "When true, return only unclaimed PRs (claimedBy IS NULL) — mirrors /tasks?ready=true. Composable with other filters (repo, state, reviewState); does not itself apply state/reviewState eligibility rules the way claim-next does.",
    }),
    blocked: z.enum(["true", "false"]).optional().openapi({
      example: "true",
      description:
        "When true, return only PRs considered blocked: pr.blocked===true OR (linked task exists AND task.status==='blocked'). When false, return exactly the complement (PRs that are not blocked by that predicate). Task.hitl is not consulted — post-redesign, Type A tasks (the only ones that keep hitl:true) never have a linked PR. Composable with other filters (e.g. state=open).",
    }),
    verdict: z.enum(["perfect", "missed"]).optional().openapi({
      example: "missed",
      description:
        "Only PRs whose quality verdict outcome (`verdictOutcome`) is this. `total` counts the filtered set. Any other value is a 400.",
    }),
    session: z.string().optional().openapi({
      example: "my-session",
      description:
        "Only PRs whose linked task belongs to this session: the PR's stored `taskId` is a task of the session, or a task of the session points at the PR by repo and PR number. `total` counts the filtered set.",
    }),
    fields: z.string().optional().openapi({
      example: "state,reviewState",
      description:
        "Comma-separated field projection. Each record then carries exactly `id` plus the named fields (any PullRequest column, or the `findings` / `events` relations); the response envelope is unchanged. Stored columns are projected at the database query, and the findings/events joins are skipped unless named. An unknown field is a 400 naming it. With `fields`, `limit` may be up to 1000 (a larger value is a 400); without it, behavior is unchanged. The keyset cursor (including the `?blocked=true` offset cursor) behaves identically with or without `fields`.",
    }),
    sort: z.enum(["asc", "desc"]).optional().openapi({
      example: "asc",
      description:
        "Order results by createdAt. Default is ascending (asc), preserving current behavior for existing callers. Unrelated to claim-next's own deterministic ordering.",
    }),
    updatedSince: z.string().optional().openapi({
      example: "2026-01-01T00:00:00.000Z",
      description:
        "Only return PRs with updatedAt >= this ISO timestamp. A conservative pre-filter, not a precise sync anchor.",
    }),
    updatedBefore: z.string().optional().openapi({
      example: "2026-02-01T00:00:00.000Z",
      description:
        "Only return PRs with updatedAt < this ISO timestamp (exclusive). Pairs with `updatedSince` (inclusive) as a half-open window. An unparseable value is a 400.",
    }),
    anchorFrom: z.string().optional().openapi({
      example: "2026-11-01T00:00:00.000Z",
      description:
        "Only return PRs whose window anchor (`mergedAt ?? createdAt`) is >= this ISO timestamp (inclusive). An unparseable value is a 400.",
    }),
    anchorTo: z.string().optional().openapi({
      example: "2026-11-08T00:00:00.000Z",
      description:
        "Only return PRs whose window anchor (`mergedAt ?? createdAt`) is <= this ISO timestamp (inclusive). An unparseable value is a 400.",
    }),
    verdictFrom: z.string().optional().openapi({
      example: "2026-11-01T00:00:00.000Z",
      description:
        "Only return PRs whose quality anchor is >= this ISO timestamp (inclusive). The quality anchor is `verdictEvaluatedAt` for a PR closed without merge and `mergedAt` for any other verdict; PRs with no verdict (or no usable anchor time) are excluded. An unparseable value is a 400.",
    }),
    verdictTo: z.string().optional().openapi({
      example: "2026-11-08T00:00:00.000Z",
      description:
        "Only return PRs whose quality anchor (see `verdictFrom`) is <= this ISO timestamp (inclusive). An unparseable value is a 400.",
    }),
    origin: z.string().optional().openapi({
      example: "shipwright,ci",
      description:
        "Comma-separated list of PrOrigin values (shipwright, ci, dependency_bot, human, unknown). Matches rows whose origin is any of the given values.",
    }),
    cursor: cursorQueryParam("pull requests"),
  })
  .openapi("PrListQuery");

export const PrListResponseSchema = z
  .object({
    prs: z
      .array(PullRequestSchema)
      .openapi({ description: "Array of pull requests" }),
    total: z.number().int().openapi({ example: 1 }),
    limit: z.number().int().openapi({ example: 50 }),
    nextCursor: nextCursorField,
  })
  .openapi("PrListResponse");

// ─── Census (POM-1.1) ───────────────────────────────────────────────────────

/** A single entry in a POST /prs/census batch upsert. */
const CensusEntrySchema = z
  .object({
    repo: z.string().openapi({ example: "org/repo" }),
    prNumber: z.number().int().openapi({ example: 42 }),
    origin: z.enum(PR_ORIGIN_VALUES).optional().openapi({
      example: "unknown",
      description:
        "First-write-wins: only applied when the row's existing origin is currently null.",
    }),
    authorLogin: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "octocat" }),
    headRef: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "feat/some-branch" }),
    title: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "Add the origin metrics dimension" }),
    state: z
      .enum(["open", "merged", "closed"])
      .optional()
      .openapi({ example: "merged" }),
    mergedAt: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "2026-01-04T00:00:00.000Z" }),
    prCreatedAt: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "2026-01-01T00:00:00.000Z" }),
    commitCount: z
      .number()
      .int()
      .nullable()
      .optional()
      .openapi({ example: 12 }),
    commitsDocsRefresh: z
      .number()
      .int()
      .nullable()
      .optional()
      .openapi({ example: 1 }),
    commitsReviewPatch: z
      .number()
      .int()
      .nullable()
      .optional()
      .openapi({ example: 3 }),
    commitsCiFix: z
      .number()
      .int()
      .nullable()
      .optional()
      .openapi({ example: 2 }),
    commitsImplementation: z
      .number()
      .int()
      .nullable()
      .optional()
      .openapi({ example: 6 }),
  })
  .openapi("CensusEntry");

/** Request body for POST /prs/census — a batch of CensusEntry, max
 * MAX_CENSUS_ENTRIES per call. */
export const CensusBodySchema = z
  .array(CensusEntrySchema)
  .openapi("CensusBody", {
    maxItems: MAX_CENSUS_ENTRIES,
    description: `Entries to upsert, at most ${MAX_CENSUS_ENTRIES} per call — the whole batch runs in one transaction. An over-cap batch is rejected with 400.`,
  });

/** Response for POST /prs/census */
export const CensusResponseSchema = z
  .object({
    prs: z.array(PullRequestSchema).openapi({
      description: "The upserted PullRequest rows, one per input entry.",
    }),
  })
  .openapi("CensusResponse");

/** Query params for GET /prs/census/cursor */
export const CensusCursorQuerySchema = z
  .object({
    repo: z.string().openapi({
      example: "org/repo",
      description: "Repository in org/repo format.",
    }),
  })
  .openapi("CensusCursorQuery");

/** Response for GET /prs/census/cursor */
export const CensusCursorResponseSchema = z
  .object({
    cursor: z.string().nullable().openapi({
      example: "2026-01-04T00:00:00.000Z",
      description:
        "Max mergedAt (ISO string) among rows scoped to `repo` whose origin is not null, or null when no such row exists.",
    }),
  })
  .openapi("CensusCursorResponse");

/** Query params for GET /prs/:id/events */
export const PrEventsQuerySchema = z
  .object({
    limit: z
      .string()
      .optional()
      .openapi({ example: "50", description: "Max records to return" }),
    cursor: cursorQueryParam("events"),
  })
  .openapi("PrEventsQuery");

/** Response for GET /prs/:id/events */
export const PrEventsResponseSchema = z
  .object({
    events: z.array(PullRequestEventSchema).openapi({
      description:
        "This PR's PullRequestEvent audit trail, ordered by `at` ascending (oldest first).",
    }),
    total: z.number().int().openapi({ example: 1 }),
    limit: z.number().int().openapi({ example: 50 }),
    nextCursor: nextCursorField,
  })
  .openapi("PrEventsResponse");

/** Query params for GET /tasks/:id/events */
export const TaskEventsQuerySchema = z
  .object({
    limit: z
      .string()
      .optional()
      .openapi({ example: "50", description: "Max records to return" }),
    cursor: cursorQueryParam("events"),
  })
  .openapi("TaskEventsQuery");

/** Response for GET /tasks/:id/events */
export const TaskEventsResponseSchema = z
  .object({
    events: z.array(TaskEventSchema).openapi({
      description:
        "This task's TaskEvent audit trail, ordered by `at` ascending (oldest first).",
    }),
    total: z.number().int().openapi({ example: 1 }),
    limit: z.number().int().openapi({ example: 50 }),
    nextCursor: nextCursorField,
  })
  .openapi("TaskEventsResponse");

export const ClaimPrBodySchema = z
  .object({
    repo: z.string().openapi({
      example: "org/repo",
      description: "Repository in org/repo format",
    }),
    prNumber: z
      .number()
      .int()
      .openapi({ example: 42, description: "Pull request number" }),
    commitSha: z.string().openapi({
      example: "abc123def456",
      description: "Commit SHA to associate",
    }),
    claimedBy: z.string().optional().openapi({
      example: "agent-id-123",
      description: "Agent claiming this PR (admin tokens only)",
    }),
    phase: z.enum(["review", "patch", "merge"]).optional().openapi({
      example: "patch",
      description:
        "Pipeline phase this claim is for (defaults to 'review' when omitted)",
    }),
    prCreatedAt: z.string().optional().openapi({
      example: "2026-01-01T00:00:00.000Z",
      description:
        "ISO timestamp of the GitHub PR's actual creation time. Only applied on first claim (record creation); ignored on subsequent claims since the field is immutable once set.",
    }),
    authorLogin: z.string().nullable().optional().openapi({
      example: "octocat",
      description:
        "PR author's GitHub login (POM-1.2). Used server-side to derive `origin` (first-write-wins) and refreshed unconditionally on every claim.",
    }),
    headRef: z.string().nullable().optional().openapi({
      example: "feat/some-branch",
      description:
        "PR's head branch name (POM-1.2). Used server-side to derive `origin` (first-write-wins) and refreshed unconditionally on every claim.",
    }),
    title: z.string().nullable().optional().openapi({
      example: "Add the origin metrics dimension",
      description:
        "PR title (POM-1.2). Refreshed unconditionally on every claim.",
    }),
    authorIsBot: z.boolean().optional().openapi({
      example: true,
      description:
        "True when the caller's GitHub client reports `is_bot: true` for the PR author (POF-1.1), e.g. `gh pr list --json author` normalizing a bot author to `app/<slug>`. Used server-side to derive `origin`, checked ahead of the legacy `authorLogin` string matching.",
    }),
    hasAutomatedLabel: z.boolean().optional().openapi({
      example: false,
      description:
        "True when the PR carries a label indicating CI/automation opened it (POF-1.1). Used server-side to derive `origin='ci'`, independent of `authorLogin`.",
    }),
    hasShipwrightLabel: z.boolean().optional().openapi({
      example: false,
      description:
        "True when the PR carries a label indicating Shipwright itself opened it (POF-1.1). Used server-side to derive `origin='shipwright'` at the same precedence step as a linked Task row — no linked task is required.",
    }),
  })
  .openapi("ClaimPrBody");

export const ClaimNextBodySchema = z
  .object({
    agentId: z.string().optional().openapi({
      example: "agent-id-123",
      description:
        "Agent ID (admin tokens only; agent tokens use token identity)",
    }),
    maxConcurrent: z
      .number()
      .int()
      .optional()
      .openapi({ example: 1, description: "Maximum concurrent PRs to claim" }),
  })
  .openapi("ClaimNextBody");

export const UpdatePrBodySchema = z
  .object({
    reasonCode: z.string().nullable().optional().openapi({
      example: "main_red",
      description:
        "Optional block reason code (open string). When given with a write that sets `blocked: true` it wins over parsing `blockedReason` and is stored as `blockedReasonCode`; a code outside the seeded table is stored as given with resolver `unknown`. Omit it and the code is parsed from the reason text. Older clients that never send it keep working.",
    }),
  })
  .catchall(z.unknown())
  .openapi("UpdatePrBody");

export const PatchPrBodySchema = z
  .object({
    commitSha: z.string().optional().openapi({
      example: "abc123def456",
      description:
        "Current head commit SHA. When provided and it differs from the record's stored commitSha, reviewState resets to pending and commitSha is updated. When it matches, reviewState is left untouched (no-op patch cycle). When omitted, reviewState unconditionally resets to pending (legacy behavior).",
    }),
    pluginVersion: z.unknown().optional().openapi({
      example: "1.42.0",
      description:
        "Version of the Shipwright plugin running the patch (from `scripts/stamp.ts`). Optional; stored as `patchPluginVersion`. First stamp wins across patch cycles: once the PR holds one, later values are ignored. A non-string value is ignored and never fails the patch.",
    }),
    stampModel: z.unknown().optional().openapi({
      example: "claude-opus-5-5",
      description:
        "Model running the patch (see `pluginVersion`); stored as `patchStampModel`.",
    }),
    ciFailureSignature: z.string().optional().openapi({
      example: "npm-test-failed-foo.unit.test.ts",
      description:
        "Signature identifying the current CI failure (e.g. which check + which test). When it matches the record's stored lastCiFailureSignature, consecutiveCiFailureCount increments; when it differs (or none is stored), the count resets to 1 and the new signature is stored. Crossing CI_FAILURE_BLOCK_THRESHOLD (3) auto-sets blocked:true plus a descriptive blockedReason. When omitted (e.g. merge-conflict/review-fix patch calls unrelated to CI), both fields are left untouched.",
    }),
  })
  .openapi("PatchPrBody");

export const ClaimNextResponseSchema = z
  .object({
    pr: PullRequestSchema,
    phase: z.enum(["review", "patch", "merge"]).openapi({ example: "review" }),
  })
  .openapi("ClaimNextResponse");

/** Request body for POST /prs/:id/findings. */
export const CreateFindingBodySchema = z
  .object({
    ref: z.string().openapi({
      example: "src/foo.ts:42",
      description: "Identifier for the finding (e.g. file:line or a slug).",
    }),
    disposition: z.enum(["resolved", "superseded", "rejected"]).openapi({
      example: "resolved",
      description:
        "Triage outcome. source:'patch' may only submit 'rejected' or 'resolved' (fixed-thread evidence; never settles a finding) — server-enforced (400 on 'superseded'); source:'review' may submit any value.",
    }),
    source: z.enum(["review", "patch"]).openapi({
      example: "review",
      description: "Which pipeline phase is recording this finding.",
    }),
    evidence: z.string().openapi({
      example: "Fixed the null check in the follow-up commit.",
    }),
    at: z.string().optional().openapi({
      example: "2026-08-17T12:00:00.000Z",
      description:
        "ISO timestamp of when the finding was triaged. Defaults to the current time when omitted.",
    }),
    agentId: z.string().optional().openapi({
      example: "agent-abc123",
      description: "Agent instance that triaged this finding.",
    }),
  })
  .openapi("CreateFindingBody");

// ─── Review passes (quality-recording-2.1) ─────────────────────────────────────
// One review pass = one ReviewerOutcome row per configured reviewer plus one
// ReviewFinding row per merged finding. Separate from PrFinding (the findings
// ledger); see prisma/schema.prisma.

const countField = (description: string) =>
  z.number().int().min(0).openapi({ example: 0, description });

const siblingRepoListInput = (description: string) =>
  z
    .array(z.string().min(1).max(MAX_SIBLING_REPO_LENGTH))
    .max(MAX_SIBLING_REPOS)
    .optional()
    .openapi({ example: ["org/sibling"], description });

const ReviewerOutcomeInputSchema = z
  .object({
    reviewerType: z.string().min(1).max(200).openapi({
      example: "shipwright:code-reviewer",
      description: "The reviewer subagent type. Unique within a pass.",
    }),
    model: z.string().min(1).max(200).nullable().optional().openapi({
      example: "opus",
      description:
        "The model the review command resolved for this reviewer's dispatch; omit or null when unknown.",
    }),
    returnedCount: countField("Merged findings naming this reviewer."),
    survivedCount: countField("Of those, findings that survived verification."),
    postedCount: countField(
      "Of those, findings posted after the confidence floor and cap.",
    ),
    siblingsOpened: siblingRepoListInput(
      `Sibling repos this reviewer opened (at most ${MAX_SIBLING_REPOS}); omit when none.`,
    ),
  })
  .openapi("ReviewerOutcomeInput");

const ReviewFindingInputSchema = z
  .object({
    reviewers: z
      .array(z.string().min(1).max(200))
      .min(1)
      .max(MAX_REVIEW_PASS_OUTCOMES)
      .openapi({
        example: ["shipwright:code-reviewer", "example:security-reviewer"],
        description:
          "Every reviewer that raised this finding (a finding raised by two reviewers is one entry naming both).",
      }),
    verification: z.enum(REVIEW_FINDING_VERIFICATIONS).openapi({
      example: "verified",
      description:
        "`verified` (kept by the verifier), `dropped` (removed by the verifier) or `unverified` (the verifier did not run or failed).",
    }),
    posted: z.boolean().openapi({ example: true }),
    file: z.string().max(1000).nullable().optional().openapi({
      example: "src/auth.ts",
    }),
    line: z
      .number()
      .int()
      .min(1)
      .max(2147483647)
      .nullable()
      .optional()
      .openapi({
        example: 12,
      }),
    title: z.string().min(1).max(500).openapi({
      example: "Token compared with ==",
      description: "Short title of the finding.",
    }),
    commentId: z.string().min(1).max(100).nullable().optional().openapi({
      example: "2400012345",
      description: "GitHub id of the posted review comment, when posted.",
    }),
    originalText: z
      .string()
      .min(1)
      .max(MAX_ORIGINAL_TEXT_LENGTH)
      .nullable()
      .optional()
      .openapi({
        example: "if (token == input) {",
        description: `The finding's text before it was rewritten for privacy; omit or null when it was not rewritten. At most ${MAX_ORIGINAL_TEXT_LENGTH} characters. May hold private code: returned only by \`GET /prs/:id/review-passes\`, never by \`GET /review-findings\` or \`GET /review-passes/summary\`, and never logged.`,
      }),
    advisory: z.boolean().optional().openapi({
      example: false,
      description: "True when the finding is advisory. Defaults to false.",
    }),
    siblingsRelied: siblingRepoListInput(
      `Sibling repos the finding relied on (at most ${MAX_SIBLING_REPOS}); omit when none.`,
    ),
    threadId: z.string().min(1).max(200).nullable().optional().openapi({
      example: "PRRT_kwDOAbc123",
      description:
        "GraphQL node id of the GitHub review thread holding the posted inline comment; omit or null for a body finding or when it could not be read.",
    }),
    severity: z.enum(REVIEW_FINDING_SEVERITIES).nullable().optional().openapi({
      example: "important",
      description:
        "Severity after the duplicate merge (the highest in the group); omit or null when not recorded.",
    }),
    category: z
      .string()
      .min(1)
      .max(MAX_FINDING_CATEGORY_LENGTH)
      .nullable()
      .optional()
      .openapi({
        example: "security",
        description: `Short category of the finding whose severity was kept, at most ${MAX_FINDING_CATEGORY_LENGTH} characters. Unknown values are stored as given; omit or null when not recorded.`,
      }),
    confidence: z.number().int().min(0).max(100).nullable().optional().openapi({
      example: 85,
      description:
        "Confidence 0-100 (the highest in the merged group); omit or null when not recorded.",
    }),
    criteriaCoverage: z
      .enum(REVIEW_FINDING_CRITERIA_COVERAGES)
      .nullable()
      .optional()
      .openapi({
        example: "named",
        description:
          "The verifier's judgment of whether the linked task's criteria named the finding (`no_task` when the PR has no linked task); omit or null when the verifier did not run.",
      }),
  })
  .openapi("ReviewFindingInput");

/** Request body for POST /prs/:id/review-passes. */
export const RecordReviewPassBodySchema = z
  .object({
    commitSha: z.string().min(1).max(100).optional().openapi({
      example: "9fceb02d0ae598e95dc970b74767f19372d61af8",
      description:
        "The reviewed commit. With the PR it keys the pass: re-sending it replaces the pass, a new commit is a new pass. Wins over `reviewCycle` when both are sent.",
    }),
    reviewCycle: z.number().int().min(0).optional().openapi({
      example: 1,
      description:
        "Review cycle number, used as the pass key when `commitSha` is not sent. One of the two is required.",
    }),
    verdict: z.enum(REVIEW_VERDICTS).openapi({
      example: "COMMENT",
      description: "The verdict the review posted.",
    }),
    totalFindings: countField(
      "Findings in the pass after merge and verification.",
    ),
    siblingMode: z
      .string()
      .min(1)
      .max(MAX_SIBLING_TEXT_LENGTH)
      .nullable()
      .optional()
      .openapi({
        example: "available",
        description:
          "How sibling repos were offered to the reviewers; stored on every outcome row of the pass. Omit or null when not recorded.",
      }),
    siblingsOffered: siblingRepoListInput(
      `Sibling repos offered to the reviewers (at most ${MAX_SIBLING_REPOS}); omit when none.`,
    ),
    privateScanStatus: z
      .string()
      .min(1)
      .max(MAX_SIBLING_TEXT_LENGTH)
      .nullable()
      .optional()
      .openapi({
        example: "clean",
        description:
          "Status of the private-detail scan; omit or null when it did not run.",
      }),
    privateScanReason: z
      .string()
      .min(1)
      .max(MAX_SIBLING_TEXT_LENGTH)
      .nullable()
      .optional()
      .openapi({
        example: "no private names found",
        description:
          "Why the scan ended with that status; omit or null when not given.",
      }),
    privateScanDurationMs: z
      .number()
      .int()
      .min(0)
      .max(MAX_SCAN_DURATION_MS)
      .nullable()
      .optional()
      .openapi({
        example: 1200,
        description: "How long the private-detail scan took, in milliseconds.",
      }),
    pluginVersion: z.string().min(1).max(200).nullable().optional().openapi({
      example: "1.42.0",
      description:
        "Version of the Shipwright plugin running the review (from `scripts/stamp.ts`). Optional; stored on every outcome row. First stamp wins: re-sending the pass never changes a stamp already stored. Omit or null when unknown.",
    }),
    stampModel: z.string().min(1).max(200).nullable().optional().openapi({
      example: "claude-opus-5-5",
      description:
        "Model running the review (see `pluginVersion` for the first-write-wins rule); not the per-reviewer `model` on each outcome. Omit or null when unknown.",
    }),
    outcomes: z
      .array(ReviewerOutcomeInputSchema)
      .min(1)
      .max(MAX_REVIEW_PASS_OUTCOMES)
      .openapi({
        description:
          "One entry per configured reviewer, including reviewers that returned nothing (all counts 0). A single-reviewer review sends one entry.",
      }),
    findings: z
      .array(ReviewFindingInputSchema)
      .max(MAX_REVIEW_PASS_FINDINGS)
      .default([])
      .openapi({
        description: "One entry per merged finding, in posting order.",
      }),
  })
  .openapi("RecordReviewPassBody");

export const ReviewerOutcomeSchema = z
  .object({
    id: z.string().openapi({ example: "clxoutcome123456" }),
    accountId: z.string().openapi({ example: "acct_123" }),
    prRecordId: z.string().openapi({ example: "clx0987654321" }),
    repo: z.string().openapi({ example: "org/repo" }),
    passKey: z.string().openapi({ example: "commit:9fceb02d" }),
    commitSha: z.string().nullable().openapi({ example: "9fceb02d" }),
    reviewCycle: z.number().int().nullable().openapi({ example: null }),
    reviewerType: z.string().openapi({ example: "shipwright:code-reviewer" }),
    model: z.string().nullable().openapi({ example: "opus" }),
    returnedCount: z.number().int().openapi({ example: 3 }),
    survivedCount: z.number().int().openapi({ example: 2 }),
    postedCount: z.number().int().openapi({ example: 2 }),
    verdict: z.string().openapi({ example: "COMMENT" }),
    totalFindings: z.number().int().openapi({ example: 3 }),
    githubReviewId: z.string().nullable().openapi({ example: "2500012345" }),
    siblingMode: z.string().nullable().openapi({ example: "available" }),
    siblingsOffered: z.array(z.string()).openapi({ example: ["org/sibling"] }),
    privateScanStatus: z.string().nullable().openapi({ example: "clean" }),
    privateScanReason: z.string().nullable().openapi({ example: null }),
    privateScanMs: z.number().int().nullable().openapi({ example: 1200 }),
    siblingsOpened: z.array(z.string()).openapi({ example: ["org/sibling"] }),
    pluginVersion: z.string().nullable().openapi({
      example: "1.42.0",
      description:
        "Version of the Shipwright plugin that wrote the review pass (pass level, repeated on each row). First stamp wins: a re-sent pass keeps the stamp its first copy held. Null when the plugin sent none.",
    }),
    stampModel: z.string().nullable().openapi({
      example: "claude-opus-5-5",
      description:
        "Model of the run that wrote the review pass (see `pluginVersion` for the first-write-wins rule). Distinct from the per-reviewer `model` on each outcome.",
    }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-12-12T12:00:00.000Z" }),
  })
  .openapi("ReviewerOutcome");

export const ReviewFindingSchema = z
  .object({
    id: z.string().openapi({ example: "clxrfinding123456" }),
    accountId: z.string().openapi({ example: "acct_123" }),
    prRecordId: z.string().openapi({ example: "clx0987654321" }),
    repo: z.string().openapi({ example: "org/repo" }),
    passKey: z.string().openapi({ example: "commit:9fceb02d" }),
    commitSha: z.string().nullable().openapi({ example: "9fceb02d" }),
    reviewCycle: z.number().int().nullable().openapi({ example: null }),
    position: z.number().int().openapi({ example: 0 }),
    reviewers: z
      .array(z.string())
      .openapi({ example: ["shipwright:code-reviewer"] }),
    verification: z
      .enum(REVIEW_FINDING_VERIFICATIONS)
      .openapi({ example: "verified" }),
    posted: z.boolean().openapi({ example: true }),
    file: z.string().nullable().openapi({ example: "src/auth.ts" }),
    line: z.number().int().nullable().openapi({ example: 12 }),
    title: z.string().openapi({ example: "Token compared with ==" }),
    commentId: z.string().nullable().openapi({ example: "2400012345" }),
    advisory: z.boolean().openapi({ example: false }),
    siblingsRelied: z.array(z.string()).openapi({ example: [] }),
    threadId: z.string().nullable().openapi({
      example: "PRRT_kwDOAbc123",
      description:
        "GitHub review thread node id of the posted inline comment; null when not recorded.",
    }),
    severity: z.string().nullable().openapi({
      example: "important",
      description:
        "`critical`, `important` or `suggestion`; null when not recorded.",
    }),
    category: z.string().nullable().openapi({ example: "security" }),
    confidence: z.number().int().nullable().openapi({
      example: 85,
      description: "0-100; null when not recorded.",
    }),
    criteriaCoverage: z.string().nullable().openapi({
      example: "named",
      description:
        "`named`, `not_named` or `no_task` (a judgment); null when not recorded.",
    }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-12-12T12:00:00.000Z" }),
  })
  .openapi("ReviewFinding");

/** A finding as `GET /review-findings` returns it: the export shape plus the derived `outcome`. */
export const ReviewFindingListItemSchema = ReviewFindingSchema.extend({
  outcome: z.enum(REVIEW_FINDING_OUTCOMES).openapi({
    example: "fixed",
    description:
      "Derived on read, never stored. `not posted` when the finding was not posted; `unknown` with no thread id, or when the PR is not merged and the patch ledger has no entry; otherwise the latest patch ledger entry for the thread (`resolved` reads `fixed`, `rejected` reads `rejected`); `open at merge` when the PR merged with no entry.",
  }),
}).openapi("ReviewFindingListItem");

/** A finding as `GET /prs/:id/review-passes` returns it: the export shape plus `originalText`. */
export const ReviewPassFindingSchema = ReviewFindingSchema.extend({
  originalText: z.string().nullable().openapi({
    example: null,
    description:
      "The finding's text before it was rewritten for privacy; null when not recorded. May hold private code, so only this route returns it.",
  }),
}).openapi("ReviewPassFinding");

export const ReviewPassSchema = z
  .object({
    prRecordId: z.string().openapi({ example: "clx0987654321" }),
    passKey: z.string().openapi({
      example: "commit:9fceb02d",
      description: "`commit:<sha>` or `cycle:<n>`.",
    }),
    commitSha: z.string().nullable().openapi({ example: "9fceb02d" }),
    reviewCycle: z.number().int().nullable().openapi({ example: null }),
    verdict: z.string().openapi({ example: "COMMENT" }),
    totalFindings: z.number().int().openapi({ example: 3 }),
    githubReviewId: z.string().nullable().openapi({
      example: "2500012345",
      description:
        "GitHub id of the posted review; null until set by `PUT /prs/:id/review-passes/:passKey/github-review-id`.",
    }),
    siblingMode: z.string().nullable().openapi({ example: "available" }),
    siblingsOffered: z.array(z.string()).openapi({ example: ["org/sibling"] }),
    privateScanStatus: z.string().nullable().openapi({ example: "clean" }),
    privateScanReason: z.string().nullable().openapi({ example: null }),
    privateScanMs: z.number().int().nullable().openapi({
      example: 1200,
      description: "Private-detail scan duration in milliseconds.",
    }),
    pluginVersion: z.string().nullable().openapi({
      example: "1.42.0",
      description:
        "Version of the Shipwright plugin that wrote the review pass (pass level, repeated on each row). First stamp wins: a re-sent pass keeps the stamp its first copy held. Null when the plugin sent none.",
    }),
    stampModel: z.string().nullable().openapi({
      example: "claude-opus-5-5",
      description:
        "Model of the run that wrote the review pass (see `pluginVersion` for the first-write-wins rule). Distinct from the per-reviewer `model` on each outcome.",
    }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-12-12T12:00:00.000Z" }),
    outcomes: z.array(ReviewerOutcomeSchema),
    findings: z.array(ReviewPassFindingSchema),
  })
  .openapi("ReviewPass");

/** Path params for PUT /prs/:id/review-passes/:passKey/github-review-id */
export const ReviewPassKeyParamSchema = z.object({
  id: z.string().openapi({ param: { name: "id", in: "path" } }),
  passKey: z
    .string()
    .min(1)
    .openapi({
      param: { name: "passKey", in: "path" },
      example: "commit:9fceb02d",
      description: "The pass key (`commit:<sha>` or `cycle:<n>`), URL-encoded.",
    }),
});

/** Body for PUT /prs/:id/review-passes/:passKey/github-review-id */
export const SetReviewPassGithubReviewIdBodySchema = z
  .object({
    githubReviewId: z
      .string()
      .min(1)
      .openapi({ example: "2500012345", description: "GitHub review id." }),
  })
  .strict()
  .openapi("SetReviewPassGithubReviewIdBody");

/** Query params for GET /prs/:id/review-passes */
export const ReviewPassListQuerySchema = z
  .object({
    commitSha: z.string().optional().openapi({
      example: "9fceb02d",
      description: "Only the pass for this reviewed commit.",
    }),
    reviewCycle: z.string().optional().openapi({
      example: "1",
      description: "Only passes stored with this review cycle number.",
    }),
  })
  .openapi("ReviewPassListQuery");

/** Response for GET /prs/:id/review-passes */
export const ReviewPassListResponseSchema = z
  .object({
    passes: z.array(ReviewPassSchema).openapi({
      description: "The PR's review passes, oldest first.",
    }),
  })
  .openapi("ReviewPassListResponse");

export const CiCheckResultSchema = z
  .object({
    id: z.string().openapi({ example: "clx0000000001" }),
    prRecordId: z.string().nullable().openapi({ example: "clx0987654321" }),
    repo: z.string().openapi({ example: "org/repo" }),
    commitSha: z.string().openapi({ example: "9fceb02d" }),
    workflowName: z.string().openapi({ example: "CI" }),
    phase: z.enum(CI_PHASES).openapi({
      example: "post_merge",
      description:
        "`pre_merge` = the PR's final head commit; `post_merge` = its merge commit.",
    }),
    firstConclusion: z.string().nullable().openapi({
      example: "failure",
      description: "Attempt 1's conclusion; null while running or unread.",
    }),
    finalConclusion: z.string().nullable().openapi({
      example: "success",
      description:
        "The latest attempt's conclusion. Null = the run is still pending.",
    }),
    attemptCount: z.number().int().openapi({ example: 2 }),
    verdict: z.enum(["flake", "real", "unknown"]).nullable().openapi({
      example: "flake",
      description:
        "Derived server-side for a result whose first attempt failed: `flake` when a later attempt passed, `real` when a later attempt failed, `unknown` when never rerun. Null when the first attempt did not fail.",
    }),
    classification: z.enum(CI_CLASSIFICATIONS).nullable().openapi({
      example: null,
      description: "The merge step's classifier result, when it sent one.",
    }),
    failedJobNames: z
      .array(z.string())
      .nullable()
      .openapi({
        example: ["unit-tests"],
        description:
          "Names of the failed jobs when the final conclusion is a failure; null when not read.",
      }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-12-12T12:00:00.000Z" }),
    updatedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-12-12T12:00:00.000Z" }),
  })
  .openapi("CiCheckResult");

export const CiCheckResultListResponseSchema = z
  .object({
    results: z.array(CiCheckResultSchema).openapi({
      description:
        "The PR's CI workflow results, by commit then workflow name.",
    }),
  })
  .openapi("CiCheckResultListResponse");

/** Query params for GET /prs/:id */
export const PrGetQuerySchema = z
  .object({
    scopeRepos: z.string().optional().openapi({
      example: "org/a,org/b",
      description:
        "Admin tokens only: comma-separated repos. The PR is returned only when its repo is in this set; otherwise the same `404` as a missing PR. An empty value matches nothing. Agent tokens get a 400 — they cannot widen their own visibility. Absent is unrestricted.",
    }),
    expand: z.string().optional().openapi({
      example: "task,ci,passes,events",
      description:
        "Comma-separated joins to return beside the PR under `expanded`: `task` (the linked task, or null), `ci` (the CI results), `passes` (the review passes, each finding carrying its derived `outcome`) and `events` (the event trail, oldest first, at most 100 rows; `expanded.eventsTruncated` is true when more exist). Any other value is a 400. Omitted or empty: the response has no `expanded` key and is unchanged.",
    }),
  })
  .openapi("PrGetQuery");

export const ExpandedReviewPassFindingSchema = ReviewPassFindingSchema.extend({
  outcome: z
    .enum(["fixed", "rejected", "open at merge", "not posted", "unknown"])
    .openapi({
      example: "fixed",
      description:
        "Derived on read from the posted flag, thread id, PR state and patch ledger entries; the same value `GET /review-findings` returns.",
    }),
}).openapi("ExpandedReviewPassFinding");

export const ExpandedReviewPassSchema = ReviewPassSchema.extend({
  findings: z.array(ExpandedReviewPassFindingSchema),
}).openapi("ExpandedReviewPass");

/** The `expanded` object on GET /prs/:id; only the requested keys are present. */
export const PrExpandedSchema = z
  .object({
    task: TaskSchema.nullable().optional().openapi({
      description:
        "`expand=task`: the task that opened the PR (by its task id, else by repo and PR number within the PR's account); null when none.",
    }),
    ci: z.array(CiCheckResultSchema).optional().openapi({
      description: "`expand=ci`: the PR's CI results, by commit then workflow.",
    }),
    passes: z.array(ExpandedReviewPassSchema).optional().openapi({
      description:
        "`expand=passes`: the review passes, oldest first, each finding with its `outcome`.",
    }),
    events: z.array(PullRequestEventSchema).optional().openapi({
      description:
        "`expand=events`: the PR's events, oldest first, at most 100.",
    }),
    eventsTruncated: z.boolean().optional().openapi({
      description:
        "With `expand=events`: true when the trail holds more than the 100 events returned.",
    }),
  })
  .openapi("PrExpanded");

/** Response for GET /prs/:id: the PR, plus `expanded` when `?expand=` is given. */
export const PullRequestDetailSchema = PullRequestSchema.extend({
  expanded: PrExpandedSchema.optional(),
}).openapi("PullRequestDetail");

// ─── CI result reads (pipeline-friction 3.2) ───────────────────────────────────

export const CiResultSummaryQuerySchema = z
  .object({
    repo: z.string().optional().openapi({
      example: "org/repo",
      description: "Only results for this repo.",
    }),
    workflowName: z.string().optional().openapi({
      example: "CI",
      description: "Only results for this workflow name.",
    }),
    phase: z.enum(CI_PHASES).optional().openapi({
      example: "post_merge",
      description: "Only `pre_merge` or only `post_merge` results.",
    }),
    since: z.string().optional().openapi({
      example: "2026-12-01T00:00:00.000Z",
      description:
        "ISO timestamp; only results first stored at or after it (`createdAt`).",
    }),
    until: z.string().optional().openapi({
      example: "2026-12-10T00:00:00.000Z",
      description:
        "ISO timestamp; only results first stored before it (`createdAt`).",
    }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description: "Admin tokens only: narrow to one account.",
    }),
  })
  .openapi("CiResultSummaryQuery");

export const CiResultListQuerySchema = CiResultSummaryQuerySchema.extend({
  verdict: z.enum(["flake", "real", "unknown"]).optional().openapi({
    example: "flake",
    description: "Only results with this verdict.",
  }),
  limit: z.string().optional().openapi({
    example: "50",
    description: "Max results to return (default 50, at most 200).",
  }),
  cursor: cursorQueryParam("results"),
}).openapi("CiResultListQuery");

export const CiResultListResponseSchema = z
  .object({
    results: z.array(CiCheckResultSchema),
    total: z.number().int().openapi({
      example: 1,
      description: "Matching results across all pages.",
    }),
    limit: z.number().int().openapi({ example: 50 }),
    nextCursor: nextCursorField,
  })
  .openapi("CiResultListResponse");

export const CiSummaryGroupSchema = z
  .object({
    workflowName: z.string().openapi({ example: "CI" }),
    phase: z.enum(CI_PHASES).openapi({ example: "pre_merge" }),
    failedFirstAttempt: z.number().int().openapi({
      example: 5,
      description:
        "Results whose first attempt failed (those with a verdict): flake + real + unknown.",
    }),
    flake: z.number().int().openapi({ example: 3 }),
    real: z.number().int().openapi({ example: 1 }),
    unknown: z.number().int().openapi({ example: 1 }),
    flakeRate: z.number().nullable().openapi({
      example: 0.75,
      description:
        "flake / (flake + real); null when there are none of either.",
    }),
    denominator: z.number().int().openapi({
      example: 4,
      description:
        "flake + real: the reruns the rate is built on. A small value means the rate is weak.",
    }),
    unknownShare: z.number().nullable().openapi({
      example: 0.2,
      description:
        "unknown / failedFirstAttempt; null when no first attempt failed.",
    }),
  })
  .openapi("CiSummaryGroup");

export const CiResultSummaryResponseSchema = z
  .object({ groups: z.array(CiSummaryGroupSchema) })
  .openapi("CiResultSummaryResponse");

// ─── Review-pass summary (metrics-quality-tab 4.3) ─────────────────────────────

export const ReviewPassSummaryQuerySchema = z
  .object({
    repo: z.string().optional().openapi({
      example: "org/repo",
      description: "Only passes for this repo.",
    }),
    since: z.string().optional().openapi({
      example: "2026-12-01T00:00:00.000Z",
      description:
        "ISO timestamp; only rows first stored at or after it (`createdAt`).",
    }),
    until: z.string().optional().openapi({
      example: "2026-12-10T00:00:00.000Z",
      description:
        "ISO timestamp; only rows first stored before it (`createdAt`).",
    }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description: "Admin tokens only: narrow to one account.",
    }),
  })
  .openapi("ReviewPassSummaryQuery");

export const ReviewerSummarySchema = z
  .object({
    reviewerType: z.string().openapi({ example: "shipwright:code-reviewer" }),
    passes: z.number().int().openapi({
      example: 12,
      description: "Review passes the reviewer took part in.",
    }),
    returned: z.number().int().openapi({
      example: 20,
      description:
        "Merged findings naming the reviewer, over passes where it has an outcome row.",
    }),
    survived: z.number().int().openapi({
      example: 15,
      description: "Of those, findings that survived verification.",
    }),
    posted: z.number().int().openapi({
      example: 10,
      description: "Of those, findings posted.",
    }),
    caughtAlone: z.number().int().openapi({
      example: 4,
      description:
        "Merged findings whose reviewer list is exactly this reviewer.",
    }),
    alsoRaised: z.number().int().openapi({
      example: 6,
      description:
        "Merged findings naming this reviewer and at least one other.",
    }),
  })
  .openapi("ReviewerSummary");

export const ReviewPassSummaryResponseSchema = z
  .object({ reviewers: z.array(ReviewerSummarySchema) })
  .openapi("ReviewPassSummaryResponse");

// ─── Verification Check (LVB-5.1) ──────────────────────────────────────────────
// Mirrored here rather than imported from the generated Prisma client so this
// file stays a pure Zod-schema module (mirrors PR_ORIGIN_VALUES above).

const VERIFICATION_CHECK_STATUS_VALUES = [
  "ran_passed",
  "ran_failed",
  "skipped",
  "timed_out",
] as const;

const VERIFICATION_CHECK_REASON_CATEGORY_VALUES = [
  "check_timeout",
  "install_timeout",
  "resource_limit",
  "missing_tool",
  "missing_secret",
  "missing_dependency",
  "not_configured",
  "learned_skip",
] as const;

export const VerificationCheckSchema = z
  .object({
    id: z.string().openapi({ example: "clxvcheck1234567" }),
    taskId: z.string().nullable().openapi({ example: null }),
    prRecordId: z.string().nullable().openapi({ example: "clx0987654321" }),
    repo: z.string().openapi({ example: "org/repo" }),
    checkName: z.string().openapi({ example: "unit" }),
    status: z.enum(VERIFICATION_CHECK_STATUS_VALUES).openapi({
      example: "ran_passed",
      description:
        "Outcome of the check attempt. A 'ran_failed' row must never carry a reasonCategory — that field means the agent could not attempt/complete the check in its own environment, never that the code has a real problem.",
    }),
    reasonCategory: z
      .enum(VERIFICATION_CHECK_REASON_CATEGORY_VALUES)
      .nullable()
      .openapi({
        example: null,
        description:
          "A closed set of ENVIRONMENTAL causes, only valid alongside status: 'skipped' or 'timed_out'.",
      }),
    learnedFromCategory: z
      .enum(VERIFICATION_CHECK_REASON_CATEGORY_VALUES)
      .nullable()
      .openapi({
        example: null,
        description:
          "Only valid alongside reasonCategory: 'learned_skip' — the original root-cause category that triggered the learned classification.",
      }),
    durationMs: z.number().int().nullable().openapi({ example: 4200 }),
    at: z.string().openapi({ example: "2026-09-24T12:00:00.000Z" }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-09-24T12:00:00.000Z" }),
  })
  .openapi("VerificationCheck");

export type VerificationCheck = z.infer<typeof VerificationCheckSchema>;

/** Request body for POST /verification-checks. */
export const CreateVerificationCheckBodySchema = z
  .object({
    taskId: z.string().optional().openapi({
      example: "clx1234567890",
      description:
        "Exactly one of taskId/prId is required — supplying neither or both is 400.",
    }),
    prId: z.string().optional().openapi({ example: "clx0987654321" }),
    repo: z.string().openapi({ example: "org/repo" }),
    checkName: z.string().openapi({
      example: "unit",
      description:
        "Free-form check name — 'install', 'lint', 'typecheck', 'unit', 'integration', etc.",
    }),
    status: z.enum(VERIFICATION_CHECK_STATUS_VALUES).openapi({
      example: "ran_passed",
    }),
    reasonCategory: z
      .enum(VERIFICATION_CHECK_REASON_CATEGORY_VALUES)
      .optional()
      .openapi({
        example: "missing_tool",
        description:
          "Only valid alongside status: 'skipped' or 'timed_out'. A status:'ran_failed' (or 'ran_passed') request supplying this is 400.",
      }),
    learnedFromCategory: z
      .enum(VERIFICATION_CHECK_REASON_CATEGORY_VALUES)
      .optional()
      .openapi({
        example: "missing_tool",
        description:
          "Only valid alongside reasonCategory: 'learned_skip', and must not itself be 'learned_skip'.",
      }),
    durationMs: z.number().int().optional().openapi({ example: 4200 }),
    at: z.string().optional().openapi({
      example: "2026-09-24T12:00:00.000Z",
      description:
        "ISO timestamp of when the check completed. Defaults to the current time when omitted.",
    }),
  })
  .openapi("CreateVerificationCheckBody");

/** Query params for GET /verification-checks */
export const VerificationCheckListQuerySchema = z
  .object({
    taskId: z.string().optional().openapi({
      example: "clx1234567890",
      description:
        "Selects task mode. Exactly one of ?taskId=, ?prId=, (?repo=+?checkName=) or ?since= is required.",
    }),
    prId: z.string().optional().openapi({ example: "clx0987654321" }),
    repo: z.string().optional().openapi({
      example: "org/repo",
      description:
        "Selects repo+checkName mode (LVB-4.4) — paired with ?checkName=, both required together. Returns history for this repo+check across ALL tasks/PRs, ordered by `at` DESCENDING (most recent first) — a deliberate deviation from the taskId/prId modes' ascending order, so a caller can walk backward from the most recent outcome to detect a consecutive skipped/timed_out streak.",
    }),
    checkName: z.string().optional().openapi({
      example: "unit",
      description:
        "Paired with ?repo= — supplying only one of the pair is 400.",
    }),
    since: z.string().optional().openapi({
      example: "2026-01-01T00:00:00.000Z",
      description:
        "Selects window mode: every check whose `at` is at or after this ISO timestamp, across all tasks and PRs in scope, ordered by `at` ascending (oldest first). Exclusive with the other modes; malformed is 400.",
    }),
    latest: z.enum(["true", "false"]).optional().openapi({
      example: "true",
      description:
        "`true` keeps only the most recent check per `checkName` within the selected mode (max `at`, sorted by `checkName`). All names return in one response: `limit`/`cursor` are ignored and `nextCursor` is null. Omitted or `false` leaves the list unchanged.",
    }),
    limit: z
      .string()
      .optional()
      .openapi({ example: "50", description: "Max records to return" }),
    cursor: cursorQueryParam("verification checks"),
  })
  .openapi("VerificationCheckListQuery");

/** Response for GET /verification-checks */
export const VerificationCheckListResponseSchema = z
  .object({
    checks: z.array(VerificationCheckSchema).openapi({
      description:
        "Verification checks matching the selected mode. Ordered by `at` ascending (oldest first) for taskId/prId/since modes; ordered by `at` descending (most recent first) for repo+checkName mode.",
    }),
    total: z.number().int().openapi({ example: 1 }),
    limit: z.number().int().openapi({ example: 50 }),
    nextCursor: nextCursorField,
  })
  .openapi("VerificationCheckListResponse");

/** Query params for GET /verification-checks/summary */
export const VerificationCheckSummaryQuerySchema = z
  .object({
    from: z.string().openapi({
      example: "2026-12-01T00:00:00.000Z",
      description: "ISO timestamp, inclusive lower bound on `at`. Required.",
    }),
    to: z.string().openapi({
      example: "2026-12-08T00:00:00.000Z",
      description:
        "ISO timestamp, exclusive upper bound on `at`. Required; must be later than `from`.",
    }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description: "Admin tokens only: narrow to one account.",
    }),
  })
  .openapi("VerificationCheckSummaryQuery");

export const VerificationCheckSummaryRowSchema = z
  .object({
    checkName: z.string().openapi({ example: "unit" }),
    status: z
      .enum(["ran_passed", "ran_failed", "skipped", "timed_out"])
      .openapi({ example: "ran_passed" }),
    count: z.number().int().openapi({ example: 12 }),
  })
  .openapi("VerificationCheckSummaryRow");

/** Response for GET /verification-checks/summary */
export const VerificationCheckSummaryResponseSchema = z
  .object({
    from: z.string().openapi({ example: "2026-12-01T00:00:00.000Z" }),
    to: z.string().openapi({ example: "2026-12-08T00:00:00.000Z" }),
    checks: z.array(VerificationCheckSummaryRowSchema).openapi({
      description:
        "One row per (checkName, status) pair with at least one check in range, sorted by checkName then status.",
    }),
  })
  .openapi("VerificationCheckSummaryResponse");

// ─── Coverage Snapshot (CVT-2.1) ───────────────────────────────────────────────

export const CoverageSnapshotSchema = z
  .object({
    id: z.string().openapi({ example: "clxcov1234567890" }),
    accountId: z.string().openapi({ example: "acct_123" }),
    repo: z.string().openapi({ example: "org/repo" }),
    branch: z.string().openapi({ example: "main" }),
    commitSha: z
      .string()
      .openapi({ example: "9fceb02d0ae598e95dc970b74767f19372d61af8" }),
    linesCovered: z.number().int().openapi({ example: 820 }),
    linesTotal: z.number().int().openapi({ example: 1000 }),
    linesPct: z.number().openapi({
      example: 82,
      description: "Computed server-side: linesCovered / linesTotal * 100.",
    }),
    branchesCovered: z.number().int().nullable().openapi({ example: 40 }),
    branchesTotal: z.number().int().nullable().openapi({ example: 50 }),
    branchesPct: z.number().nullable().openapi({ example: 80 }),
    functionsCovered: z.number().int().nullable().openapi({ example: 90 }),
    functionsTotal: z.number().int().nullable().openapi({ example: 100 }),
    functionsPct: z.number().nullable().openapi({ example: 90 }),
    tool: z.string().openapi({ example: "bun" }),
    runUrl: z
      .string()
      .nullable()
      .openapi({ example: "https://github.com/org/repo/actions/runs/1" }),
    measuredAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-11-17T12:00:00.000Z" }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-11-17T12:00:05.000Z" }),
  })
  .openapi("CoverageSnapshot");

export type CoverageSnapshot = z.infer<typeof CoverageSnapshotSchema>;

/** Request body for POST /coverage-snapshots. */
export const CreateCoverageSnapshotBodySchema = z
  .object({
    repo: z.string().openapi({
      example: "org/repo",
      description: "Repository in `owner/repo` form — anything else is 400.",
    }),
    branch: z.string().openapi({ example: "main" }),
    commitSha: z.string().openapi({
      example: "9fceb02d0ae598e95dc970b74767f19372d61af8",
      description:
        "Commit the coverage was measured at. (accountId, repo, commitSha) is unique — a repeat POST updates the row.",
    }),
    linesCovered: z.number().int().openapi({
      example: 820,
      description: "Must be >= 0 and <= linesTotal.",
    }),
    linesTotal: z.number().int().openapi({
      example: 1000,
      description: "Must be > 0.",
    }),
    branchesCovered: z.number().int().optional().openapi({ example: 40 }),
    branchesTotal: z.number().int().optional().openapi({
      example: 50,
      description:
        "Optional; branchesCovered/branchesTotal must be given together with covered <= total.",
    }),
    functionsCovered: z.number().int().optional().openapi({ example: 90 }),
    functionsTotal: z.number().int().optional().openapi({
      example: 100,
      description:
        "Optional; functionsCovered/functionsTotal must be given together with covered <= total.",
    }),
    tool: z.string().openapi({
      example: "bun",
      description: "Tool that produced the measurement (bun, c8, nyc, ...).",
    }),
    runUrl: z.string().optional().openapi({
      example: "https://github.com/org/repo/actions/runs/1",
    }),
    measuredAt: z.string().optional().openapi({
      example: "2026-11-17T12:00:00.000Z",
      description:
        "ISO timestamp of the measurement. Defaults to the current time.",
    }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description:
        "Admin tokens only: the account to stamp the snapshot with (required: pass it here or as `?accountId=`, `422` without one; there is no default account). Ignored for agent tokens, which always write to their own account.",
    }),
  })
  .openapi("CreateCoverageSnapshotBody");

/** Query params for GET /coverage-snapshots */
export const CoverageSnapshotListQuerySchema = z
  .object({
    repo: z.string().optional().openapi({
      example: "org/repo",
      description: "Only snapshots for this repo.",
    }),
    since: z.string().optional().openapi({
      example: "2026-11-01T00:00:00.000Z",
      description: "ISO timestamp; only snapshots measured at or after it.",
    }),
    limit: z
      .string()
      .optional()
      .openapi({ example: "50", description: "Max records to return" }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description: "Admin tokens only: narrow to one account.",
    }),
    cursor: cursorQueryParam("snapshots"),
  })
  .openapi("CoverageSnapshotListQuery");

/** Query params for GET /coverage-snapshots/latest */
export const CoverageSnapshotLatestQuerySchema = z
  .object({
    repo: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .openapi({
        example: "org/repo",
        description:
          "Only these repos. Repeat the param for several. Repos outside the caller's scope are ignored. Omitted = every visible repo.",
      }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description: "Admin tokens only: narrow to one account.",
    }),
  })
  .openapi("CoverageSnapshotLatestQuery");

/** Response for GET /coverage-snapshots */
export const CoverageSnapshotListResponseSchema = z
  .object({
    snapshots: z.array(CoverageSnapshotSchema).openapi({
      description:
        "Snapshots ordered by `measuredAt` descending (newest first).",
    }),
    total: z.number().int().openapi({ example: 1 }),
    limit: z.number().int().openapi({ example: 50 }),
    nextCursor: nextCursorField,
  })
  .openapi("CoverageSnapshotListResponse");

/** Response for GET /coverage-snapshots/latest */
export const CoverageSnapshotLatestResponseSchema = z
  .object({
    snapshots: z.array(CoverageSnapshotSchema).openapi({
      description:
        "Exactly one snapshot per repo — the newest by `measuredAt` — ordered by repo.",
    }),
  })
  .openapi("CoverageSnapshotLatestResponse");

// ─── Readiness Snapshot (RDY-1.2) ──────────────────────────────────────────────

/**
 * Per-check result: `n/a` counts as a pass when computing the level; `unknown`
 * means the check's source could not be read and resolves via the 7-day rule
 * in plugins/shipwright/scripts/readiness-unknown.ts.
 */
export const READINESS_CHECK_RESULTS = [
  "pass",
  "fail",
  "n/a",
  "unknown",
] as const;

/** One scored check inside a readiness snapshot. */
export const ReadinessCheckResultSchema = z
  .object({
    id: z.string().min(1).openapi({ example: "readme-present" }),
    level: z.number().int().min(1).max(5).openapi({ example: 1 }),
    result: z.enum(READINESS_CHECK_RESULTS).openapi({ example: "pass" }),
    owner: z.string().min(1).openapi({ example: "docs-freshness" }),
    reason: z.string().optional().openapi({
      example: "README found at the repo root",
      description:
        "Short explanation of the result. Always sent by the scorer; optional so older snapshots still parse.",
    }),
    lastResult: z.enum(["pass", "fail", "n/a"]).optional().openapi({
      example: "pass",
      description:
        "Only on `unknown`: the last known result, taken from the repo's previous snapshot. Absent when there was none.",
    }),
    unknownSince: z.string().datetime().optional().openapi({
      example: "2026-11-27T00:00:00.000Z",
      description:
        "Only on `unknown`: when the check first became unknown. Unknown for more than 7 days (or with no `lastResult`) counts as failing.",
    }),
  })
  .openapi("ReadinessCheckResult");

export const ReadinessSnapshotSchema = z
  .object({
    id: z.string().openapi({ example: "clxrdy1234567890" }),
    accountId: z.string().openapi({ example: "acct_123" }),
    repo: z.string().openapi({ example: "org/repo" }),
    commitSha: z
      .string()
      .openapi({ example: "9fceb02d0ae598e95dc970b74767f19372d61af8" }),
    level: z.number().int().min(0).max(5).openapi({
      example: 3,
      description: "Readiness level 0-5 (0 = a Level 1 check fails).",
    }),
    passing: z.number().int().openapi({ example: 17 }),
    failing: z.number().int().openapi({ example: 5 }),
    checks: z.array(ReadinessCheckResultSchema),
    catalogueVersion: z.string().openapi({ example: "1" }),
    measuredAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-11-28T06:00:00.000Z" }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-11-28T06:00:05.000Z" }),
  })
  .openapi("ReadinessSnapshot");

export type ReadinessSnapshot = z.infer<typeof ReadinessSnapshotSchema>;

/** Request body for POST /readiness-snapshots. */
export const CreateReadinessSnapshotBodySchema = z
  .object({
    repo: z.string().openapi({
      example: "org/repo",
      description: "Repository in `owner/repo` form — anything else is 400.",
    }),
    commitSha: z.string().openapi({
      example: "9fceb02d0ae598e95dc970b74767f19372d61af8",
      description:
        "Commit the repo was scored at. (accountId, repo, commitSha) is unique — a repeat POST updates the row.",
    }),
    level: z.number().int().openapi({
      example: 3,
      description: "Integer 0-5; anything else is 400.",
    }),
    passing: z.number().int().openapi({
      example: 17,
      description: "Count of passing checks; must be >= 0.",
    }),
    failing: z.number().int().openapi({
      example: 5,
      description: "Count of failing checks; must be >= 0.",
    }),
    checks: z.array(ReadinessCheckResultSchema).openapi({
      description:
        "Per-check results. Each entry needs `id`, integer `level` 1-5, `result` (`pass` | `fail` | `n/a` | `unknown`) and `owner`, plus optional `reason`, `lastResult` and `unknownSince`; a malformed entry is 400.",
    }),
    catalogueVersion: z.string().openapi({ example: "1" }),
    measuredAt: z.string().optional().openapi({
      example: "2026-11-28T06:00:00.000Z",
      description:
        "ISO timestamp of the measurement. Defaults to the current time.",
    }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description:
        "Admin tokens only: the account to stamp the snapshot with (required: pass it here or as `?accountId=`, `422` without one; there is no default account). Ignored for agent tokens, which always write to their own account.",
    }),
  })
  .openapi("CreateReadinessSnapshotBody");

/** Query params for GET /readiness-snapshots */
export const ReadinessSnapshotListQuerySchema = z
  .object({
    repo: z.string().optional().openapi({
      example: "org/repo",
      description: "Only snapshots for this repo.",
    }),
    since: z.string().optional().openapi({
      example: "2026-11-01T00:00:00.000Z",
      description: "ISO timestamp; only snapshots measured at or after it.",
    }),
    limit: z
      .string()
      .optional()
      .openapi({ example: "50", description: "Max records to return" }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description: "Admin tokens only: narrow to one account.",
    }),
    cursor: cursorQueryParam("snapshots"),
  })
  .openapi("ReadinessSnapshotListQuery");

/** Query params for GET /readiness-snapshots/latest */
export const ReadinessSnapshotLatestQuerySchema = z
  .object({
    repo: z.string().optional().openapi({
      example: "org/repo",
      description:
        "Only this repo's newest snapshot. An out-of-scope repo is 403 for agent tokens.",
    }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description: "Admin tokens only: narrow to one account.",
    }),
  })
  .openapi("ReadinessSnapshotLatestQuery");

/** Response for GET /readiness-snapshots */
export const ReadinessSnapshotListResponseSchema = z
  .object({
    snapshots: z.array(ReadinessSnapshotSchema).openapi({
      description:
        "Snapshots ordered by `measuredAt` descending (newest first).",
    }),
    total: z.number().int().openapi({ example: 1 }),
    limit: z.number().int().openapi({ example: 50 }),
    nextCursor: nextCursorField,
  })
  .openapi("ReadinessSnapshotListResponse");

/** Response for GET /readiness-snapshots/latest */
export const ReadinessSnapshotLatestResponseSchema = z
  .object({
    snapshots: z.array(ReadinessSnapshotSchema).openapi({
      description:
        "One snapshot per repo — the newest by `measuredAt` — ordered by repo. With `?repo=` it holds that repo's newest snapshot, or is empty when none exists.",
    }),
  })
  .openapi("ReadinessSnapshotLatestResponse");

// ─── Readiness Summary (RDY-4.1) ───────────────────────────────────────────────

export const ReadinessSummaryQuerySchema = z
  .object({
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description: "Admin tokens only: narrow to one account.",
    }),
    changeWindowDays: z.enum(["1", "7", "30", "90"]).optional().openapi({
      example: "30",
      description:
        "Window for every `levelChange`: the current level is compared with the newest agent-readiness run finished at or before now minus this many days. One of 1, 7, 30 or 90; default 30. Any other value is a 400.",
    }),
  })
  .openapi("ReadinessSummaryQuery");

export const ReadinessSummaryFailingCheckSchema = z
  .object({
    id: z.string().openapi({ example: "linter-configured" }),
    level: z.number().int().min(1).max(5).openapi({ example: 1 }),
    owner: z.string().openapi({ example: "entropy-patrol" }),
    ownerRunning: z.boolean().openapi({
      description:
        "False when the owning system cron is disabled, does not exist, or is not scoped to this repo. The `operator` owner is always true.",
    }),
    title: z.string().openapi({
      example: "Linter configured",
      description:
        "Catalogue title of the check; the check id when the check is not in the catalogue.",
    }),
    reason: z.string().nullable().openapi({
      example: "no linter config found",
      description:
        "Reason recorded on the snapshot check; null when none was recorded.",
    }),
  })
  .openapi("ReadinessSummaryFailingCheck");

export const ReadinessSummaryCronSchema = z
  .object({
    cron: z.string().openapi({ example: "entropy-patrol" }),
    level: z.number().int().min(0).max(5).openapi({ example: 2 }),
    levelChange: z.number().int().nullable().openapi({
      example: 1,
      description:
        "Level now minus the `level_<cron>` metric on the newest agent-readiness run finished at or before the window start; null when there is no such run or metric.",
    }),
    cronOff: z.enum(["disabled", "out_of_scope"]).nullable().openapi({
      description:
        "`disabled` when the cron is disabled, or missing for an unscoped caller; `out_of_scope` when it is enabled but does not cover this repo, or is hidden from a repo-scoped caller; null when it runs for the repo.",
    }),
    failingAtNextLevel: z.boolean().openapi({
      description:
        "True when a check owned by this cron fails at the cron's next level.",
    }),
    openTasks: z.number().int().openapi({
      example: 1,
      description: "Tasks of this cron for this repo in an open status.",
    }),
    waitingTasks: z.number().int().openapi({
      example: 0,
      description: "Open tasks that are blocked or need a human (hitl).",
    }),
    session: z.string().nullable().openapi({
      example: "entropy-patrol-repo",
      description:
        "Session slug of the cron's tasks for this repo (derived from the cron id and repo name).",
    }),
  })
  .openapi("ReadinessSummaryCron");

export const ReadinessSummaryRepoSchema = z
  .object({
    repo: z.string().openapi({ example: "org/repo" }),
    level: z.number().int().min(0).max(5).openapi({ example: 3 }),
    failingChecks: z.array(ReadinessSummaryFailingCheckSchema),
    scoredAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-11-28T06:00:00.000Z" }),
    stale: z.boolean().openapi({
      description:
        "True when the latest snapshot is more than 7 days old or was recorded under an older catalogue version; stale repos are excluded from the percentage, `repoCount` and `levelDistribution`.",
    }),
    catalogueVersion: z.number().int().nullable().openapi({
      example: 3,
      description:
        "Catalogue version the latest snapshot was scored under; null when unrecorded.",
    }),
    rescorePending: z.boolean().openapi({
      description:
        "True when the latest snapshot is from an older catalogue version and the repo awaits a re-score; it is not counted at any level.",
    }),
    cronLevels: z
      .record(z.string(), z.number().int().min(0).max(5))
      .nullable()
      .openapi({
        example: { "docs-freshness": 4, "entropy-patrol": 3 },
        description:
          "Level per system cron id from the latest snapshot; null when the repo is stale.",
      }),
    levelChange: z.number().int().nullable().openapi({
      example: -1,
      description:
        "Current level minus the `level` metric on the newest agent-readiness run finished at or before the start of the change window; null when there is no such run or the repo is stale.",
    }),
    anyOwnerRunning: z.boolean().openapi({
      description:
        "True when at least one owning system cron is enabled and covers the repo.",
    }),
    crons: z.array(ReadinessSummaryCronSchema).openapi({
      description:
        "One entry per owning system cron; empty when the repo is stale.",
    }),
  })
  .openapi("ReadinessSummaryRepo");

export const ReadinessSummaryTrendPointSchema = z
  .object({
    weekStart: z.string().datetime().openapi({
      example: "2026-11-21T12:00:00.000Z",
      description: "Inclusive start of the 7-day bucket.",
    }),
    weekEnd: z.string().datetime().openapi({
      example: "2026-11-28T12:00:00.000Z",
      description: "Exclusive end of the 7-day bucket.",
    }),
    percentAtOrAboveFloor: z.number().nullable().openapi({
      example: 66.7,
      description:
        "Share of repos at Level 3+ using each repo's latest snapshot in the week; null when no repo was scored that week.",
    }),
    repoCount: z.number().int().openapi({ example: 3 }),
    catalogueVersions: z.array(z.number().int()).openapi({
      example: [2, 3],
      description:
        "Distinct catalogue versions among the snapshots in the bucket, ascending.",
    }),
    catalogueChange: z.boolean().openapi({
      description:
        "True when the bucket includes a snapshot from an older catalogue version; its level is not comparable with the current catalogue.",
    }),
  })
  .openapi("ReadinessSummaryTrendPoint");

export const ReadinessSummaryResponseSchema = z
  .object({
    changeWindowDays: z.number().int().openapi({
      example: 30,
      description: "The change window (days) used for every `levelChange`.",
    }),
    percentAtOrAboveFloor: z.number().nullable().openapi({
      example: 75,
      description:
        "Percent (0-100, 1 decimal) of non-stale repos at Level 3+; null when there are none.",
    }),
    repoCount: z.number().int().openapi({
      example: 4,
      description: "Non-stale repos counted in the percentage.",
    }),
    staleCount: z.number().int().openapi({ example: 0 }),
    rescorePendingCount: z.number().int().openapi({
      example: 0,
      description:
        "Repos whose latest snapshot is from an older catalogue version (a subset of `staleCount`).",
    }),
    levelDistribution: z.record(z.string(), z.number().int()).openapi({
      example: { "0": 0, "1": 1, "2": 0, "3": 2, "4": 1, "5": 0 },
      description:
        'Non-stale repo count per level, keys "0" to "5" always present.',
    }),
    repos: z.array(ReadinessSummaryRepoSchema),
    trend: z.array(ReadinessSummaryTrendPointSchema).openapi({
      description: "12 weekly points, oldest first.",
    }),
  })
  .openapi("ReadinessSummaryResponse");

// ─── Readiness catalogue (RDY-13.2) ───────────────────────────────────────────

export const ReadinessCatalogueResponseSchema = z
  .object({
    version: z.number().int().openapi({
      example: 2,
      description: "Readiness catalogue version.",
    }),
    levels: z
      .array(
        z.object({
          level: z.number().int().openapi({ example: 1 }),
          question: z
            .string()
            .openapi({ example: "Can an agent find its way around?" }),
        }),
      )
      .openapi({
        description: "The five levels, 1 to 5, with their question.",
      }),
    checks: z
      .array(
        z.object({
          id: z.string().openapi({ example: "readme-present" }),
          title: z.string().openapi({ example: "README present" }),
          level: z.number().int().openapi({ example: 1 }),
          owner: z.string().openapi({ example: "docs-freshness" }),
        }),
      )
      .openapi({ description: "Every readiness check." }),
    systemCrons: z
      .array(
        z.object({
          id: z.string().openapi({ example: "docs-freshness" }),
          summary: z.string(),
          docsAnchor: z.string().openapi({ example: "docs-freshness" }),
        }),
      )
      .openapi({
        description:
          "Summary and docs anchor for every seeded system cron (fragment on the system-crons docs page).",
      }),
    owners: z
      .array(
        z.object({
          id: z.string().openapi({ example: "security-patrol" }),
          joinsAt: z.number().int().openapi({ example: 2 }),
          levels: z.array(
            z.object({
              level: z.number().int().openapi({ example: 1 }),
              description: z.string(),
              docsAnchor: z
                .string()
                .openapi({ example: "security-patrol-level-1" }),
              notYet: z.boolean().openapi({
                description:
                  "True below the cron's joins-at level: it has no checks there yet.",
              }),
            }),
          ),
        }),
      )
      .openapi({
        description:
          "Every owning cron: joins-at level plus a description and docs anchor at each level 1-5.",
      }),
  })
  .openapi("ReadinessCatalogueResponse");

// ─── Repo Cron Run (PCR-1.1) ──────────────────────────────────────────────────

const REPO_CRON_RUN_OUTCOME = z.enum(["ok", "no_op", "failed"]);

export const RepoCronRunSchema = z
  .object({
    id: z.string().openapi({ example: "clxrcr1234567890" }),
    accountId: z.string().openapi({ example: "acct_123" }),
    cronId: z.string().openapi({ example: "error-patrol" }),
    repo: z.string().openapi({ example: "org/repo" }),
    taskId: z.string().nullable().openapi({ example: "SC-2026-11-27-1" }),
    scheduledFor: z
      .string()
      .datetime()
      .nullable()
      .openapi({ example: "2026-11-27T06:00:00.000Z" }),
    startedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-11-27T06:00:05.000Z" }),
    finishedAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-11-27T06:04:00.000Z" }),
    commitSha: z
      .string()
      .openapi({ example: "9fceb02d0ae598e95dc970b74767f19372d61af8" }),
    outcome: REPO_CRON_RUN_OUTCOME,
    metrics: z.record(z.string(), z.number()).openapi({
      example: { scanned: 12, auto: 2, review: 1, plan: 0 },
      description:
        "Object of finite numbers. `auto` / `review` / `plan` routing counts, when present, are non-negative integers.",
    }),
    machineState: z
      .record(z.string(), z.unknown())
      .nullable()
      .optional()
      .openapi({
        description:
          "Small non-finding state (e.g. a Sentry project-to-repo mapping or page anchors). Omitted from list responses unless `includeDetail=true`; always present on `/latest`.",
      }),
    createdAt: z
      .string()
      .datetime()
      .openapi({ example: "2026-11-27T06:04:01.000Z" }),
  })
  .openapi("RepoCronRun");

export type RepoCronRun = z.infer<typeof RepoCronRunSchema>;

/** Request body for POST /cron-runs. */
export const CreateRepoCronRunBodySchema = z
  .object({
    cronId: z.string().openapi({ example: "error-patrol" }),
    repo: z.string().openapi({
      example: "org/repo",
      description: "Repository in `owner/repo` form — anything else is 400.",
    }),
    taskId: z.string().optional().nullable().openapi({
      example: "SC-2026-11-27-1",
      description: "The SC task that ran the cron.",
    }),
    scheduledFor: z.string().optional().nullable().openapi({
      example: "2026-11-27T06:00:00.000Z",
      description: "ISO timestamp of the trigger slot.",
    }),
    startedAt: z.string().openapi({ example: "2026-11-27T06:00:05.000Z" }),
    finishedAt: z.string().openapi({ example: "2026-11-27T06:04:00.000Z" }),
    commitSha: z.string().openapi({
      example: "9fceb02d0ae598e95dc970b74767f19372d61af8",
      description: "Commit of the repo the run observed.",
    }),
    outcome: REPO_CRON_RUN_OUTCOME,
    metrics: z.record(z.string(), z.unknown()).openapi({
      example: { scanned: 12, auto: 2, review: 1, plan: 0 },
      description:
        "Object of finite numbers (else 400). `auto` / `review` / `plan`, when present, must be non-negative integers.",
    }),
    machineState: z.record(z.string(), z.unknown()).optional().nullable(),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description:
        "Admin tokens only: the account to stamp the run with (required: pass it here or as `?accountId=`, `422` without one; there is no default account). Ignored for agent tokens.",
    }),
  })
  .openapi("CreateRepoCronRunBody");

/** Query params for GET /cron-runs */
export const RepoCronRunListQuerySchema = z
  .object({
    cronId: z.string().optional().openapi({ example: "error-patrol" }),
    repo: z.string().optional().openapi({ example: "org/repo" }),
    includeDetail: z.string().optional().openapi({
      example: "true",
      description: "`true` to include `machineState` on each run.",
    }),
    limit: z
      .string()
      .optional()
      .openapi({ example: "50", description: "Max records to return" }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description: "Admin tokens only: narrow to one account.",
    }),
    cursor: cursorQueryParam("runs"),
  })
  .openapi("RepoCronRunListQuery");

/** Query params for GET /cron-runs/latest */
export const RepoCronRunLatestQuerySchema = z
  .object({
    cronId: z.string().openapi({ example: "error-patrol" }),
    repo: z.string().openapi({ example: "org/repo" }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description: "Admin tokens only: narrow to one account.",
    }),
  })
  .openapi("RepoCronRunLatestQuery");

/** Query params for GET /cron-runs/latest-by-repo */
export const RepoCronRunLatestByRepoQuerySchema = z
  .object({
    cronId: z.string().openapi({ example: "error-patrol" }),
    repos: z.string().optional().openapi({
      example: "org/a,org/b",
      description:
        "Comma-separated `owner/repo` filter (max 500). Omit for the caller's repos — at most 500 are returned (first by repo name), so pass `repos` to page larger sets.",
    }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description: "Admin tokens only: narrow to one account.",
    }),
  })
  .openapi("RepoCronRunLatestByRepoQuery");

/** Response for GET /cron-runs/latest-by-repo */
export const RepoCronRunLatestByRepoResponseSchema = z
  .object({
    runs: z.array(RepoCronRunSchema).openapi({
      description:
        "Newest run per repo, ordered by repo; repos with no runs are absent. `machineState` is omitted.",
    }),
  })
  .openapi("RepoCronRunLatestByRepoResponse");

/** Response for GET /cron-runs */
export const RepoCronRunListResponseSchema = z
  .object({
    runs: z.array(RepoCronRunSchema).openapi({
      description: "Runs ordered by `finishedAt` descending (newest first).",
    }),
    total: z.number().int().openapi({ example: 1 }),
    limit: z.number().int().openapi({ example: 50 }),
    nextCursor: nextCursorField,
  })
  .openapi("RepoCronRunListResponse");

// ─── Patrol Finding (PCR-1.2) ─────────────────────────────────────────────────

const PATROL_FINDING_STATUS = z.enum([
  "tracking",
  "ready_to_propose",
  "open",
  "resolved",
  "suppressed",
]);

export const PatrolFindingHistoryEntrySchema = z
  .object({
    at: z.string().datetime().openapi({ example: "2026-11-27T06:00:00.000Z" }),
    status: PATROL_FINDING_STATUS,
    occurrenceCount: z.number().int().openapi({ example: 2 }),
  })
  .openapi("PatrolFindingHistoryEntry");

export const PatrolFindingSchema = z
  .object({
    id: z.string().openapi({ example: "clxpf1234567890" }),
    accountId: z.string().openapi({ example: "acct_123" }),
    cronId: z.string().openapi({ example: "duplication-patrol" }),
    repo: z.string().openapi({ example: "org/repo" }),
    fingerprint: z.string().openapi({ example: "dup-3f9a1c" }),
    status: PATROL_FINDING_STATUS,
    firstSeen: z
      .string()
      .datetime()
      .openapi({ example: "2026-11-20T06:00:00.000Z" }),
    lastSeen: z
      .string()
      .datetime()
      .openapi({ example: "2026-11-27T06:00:00.000Z" }),
    occurrenceCount: z.number().int().openapi({ example: 3 }),
    history: z.array(PatrolFindingHistoryEntrySchema).openapi({
      description:
        "Append-only status history, oldest first; one entry per distinct observation.",
    }),
    detail: z.record(z.string(), z.unknown()).nullable().openapi({
      description: "Patrol-specific fields (free-form JSON object).",
    }),
    taskId: z
      .string()
      .nullable()
      .openapi({ example: "T-123", description: "Fix task, once filed." }),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("PatrolFinding");

export type PatrolFinding = z.infer<typeof PatrolFindingSchema>;

/** Request body for POST /patrol-findings/batch. */
export const UpsertPatrolFindingsBodySchema = z
  .object({
    cronId: z.string().openapi({ example: "duplication-patrol" }),
    repo: z.string().openapi({
      example: "org/repo",
      description: "Repository in `owner/repo` form — anything else is 400.",
    }),
    observedAt: z.string().optional().openapi({
      example: "2026-11-27T06:00:00.000Z",
      description:
        "ISO timestamp of the scan (default: now). A finding whose `lastSeen` is already >= this is treated as a replay and left unchanged, which makes retries idempotent.",
    }),
    findings: z
      .array(
        z.object({
          fingerprint: z.string().openapi({ example: "dup-3f9a1c" }),
          status: PATROL_FINDING_STATUS,
          detail: z.record(z.string(), z.unknown()).optional().nullable(),
          taskId: z.string().optional().nullable(),
        }),
      )
      .openapi({ description: "At most 500 findings; fingerprints unique." }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description:
        "Admin tokens only: the account to stamp the rows with (required: pass it here or as `?accountId=`, `422` without one; there is no default account). Ignored for agent tokens.",
    }),
  })
  .openapi("UpsertPatrolFindingsBody");

/** Response for POST /patrol-findings/batch */
export const UpsertPatrolFindingsResponseSchema = z
  .object({ findings: z.array(PatrolFindingSchema) })
  .openapi("UpsertPatrolFindingsResponse");

/** Query params for GET /patrol-findings */
export const PatrolFindingListQuerySchema = z
  .object({
    cronId: z.string().optional().openapi({ example: "duplication-patrol" }),
    repo: z.string().optional().openapi({ example: "org/repo" }),
    status: z.string().optional().openapi({ example: "tracking" }),
    severity: z.string().optional().openapi({
      example: "high",
      description: "Exact match on `detail.severity`.",
    }),
    olderThan: z.string().optional().openapi({
      example: "2026-11-27T00:00:00.000Z",
      description:
        "ISO timestamp; only findings first seen before it. A non-ISO value is a 400.",
    }),
    limit: z
      .string()
      .optional()
      .openapi({ example: "50", description: "Max records to return" }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description: "Admin tokens only: narrow to one account.",
    }),
    cursor: cursorQueryParam("findings"),
  })
  .openapi("PatrolFindingListQuery");

/** Response for GET /patrol-findings */
export const PatrolFindingListResponseSchema = z
  .object({
    findings: z.array(PatrolFindingSchema).openapi({
      description: "Findings ordered by `lastSeen` descending (newest first).",
    }),
    total: z.number().int().openapi({ example: 1 }),
    limit: z.number().int().openapi({ example: 50 }),
    nextCursor: nextCursorField,
  })
  .openapi("PatrolFindingListResponse");

// ─── System Cron (SCR-1.1) ────────────────────────────────────────────────────

export const SystemCronDefinitionSchema = z
  .object({
    id: z.string().openapi({
      example: "dep-audit",
      description:
        "Lowercase slug ([a-z0-9][a-z0-9-]*, max 63 chars). Embedded verbatim in generated task ids.",
    }),
    accountId: z.string().openapi({
      example: "acct_123",
      description:
        "The account this definition belongs to. Tasks it generates inherit it.",
    }),
    name: z.string().openapi({ example: "Dependency audit" }),
    schedule: z.string().openapi({
      example: "0 9 * * 1",
      description:
        "5-field cron expression, interpreted by the external scheduler that calls /fire.",
    }),
    timezone: z.string().openapi({
      example: "UTC",
      description:
        "Always UTC — timezone is not a setting; the column is kept for the scheduler.",
    }),
    enabled: z.boolean().openapi({ example: true }),
    enabledAt: z.string().datetime().nullable().openapi({
      example: "2026-11-14T00:00:00.000Z",
      description:
        "When the definition last went disabled→enabled; null while disabled. The scheduler never fires a slot at or before it.",
    }),
    titleTemplate: z.string().openapi({
      example: "Dependency audit: {repo}",
      description:
        "Task title template. `{repo}` is the only placeholder, replaced by plain substitution with the org/repo string; nothing else is evaluated.",
    }),
    descriptionTemplate: z.string().openapi({
      example: "Audit {repo}'s dependencies and open a PR for safe bumps.",
      description:
        "Task description template — same `{repo}`-only plain substitution as titleTemplate.",
    }),
    repoScope: z.enum(["all", "selected"]).openapi({
      example: "all",
      description:
        "Which repos the cron fans out to: every repo ('all') or only `repos` ('selected').",
    }),
    repos: z.array(z.string()).openapi({
      example: ["acme/widgets"],
      description:
        "org/repo list used when repoScope is 'selected'; always [] when 'all'.",
    }),
    maxOpenTasks: z.number().int().openapi({
      example: 3,
      description:
        "Cap on unfinished tasks this cron may have filed per repo (default 3). The patrol fix skills apply it when filing; the task store does not reject writes over it.",
    }),
    createdAt: z.string().datetime().nullable().openapi({
      example: "2026-11-14T00:00:00.000Z",
      description:
        "When the account's stored row was created; null for a built-in the account has never enabled, disabled or scoped.",
    }),
    updatedAt: z.string().datetime().nullable().openapi({
      example: "2026-11-14T00:00:00.000Z",
      description:
        "When the account's stored row last changed; null for a built-in with no stored row.",
    }),
    builtIn: z.boolean().openapi({
      example: false,
      description:
        "True for a built-in cron: name, schedule, timezone and both templates always come from code; the account stores only enabled, enabledAt, repoScope, repos and maxOpenTasks.",
    }),
  })
  .openapi("SystemCronDefinition");

/** Path param for /system-crons/:id routes. */
export const SystemCronIdParamSchema = z
  .object({
    id: z.string().openapi({ example: "dep-audit" }),
  })
  .openapi("SystemCronIdParam");

/** Query for GET /system-crons */
export const SystemCronListQuerySchema = z
  .object({
    enabled: z.enum(["true", "false"]).optional().openapi({
      example: "true",
      description: "Only definitions with this enabled state.",
    }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description:
        "One account: every built-in resolved for it plus its custom crons. Omitted (admin token): every account that has at least one stored row. Ignored for agent tokens (always their own account).",
    }),
  })
  .openapi("SystemCronListQuery");

/** Query for the single-cron routes (POST, PATCH, enable, disable, fire, last-trigger). */
export const SystemCronAccountQuerySchema = z
  .object({
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description:
        "The account the route acts on. Required for an admin token (422 without it, never the default account); ignored for agent tokens (always their own account).",
    }),
  })
  .openapi("SystemCronAccountQuery");

/** Response for GET /system-crons */
export const SystemCronListResponseSchema = z
  .object({
    systemCrons: z.array(SystemCronDefinitionSchema),
  })
  .openapi("SystemCronListResponse");

/**
 * Documented as an integer but unchecked here: the service validates it, so a
 * bad value is a 422 like every other field rule.
 */
const maxOpenTasksBodyField = z.unknown().optional().openapi({
  type: "integer",
  minimum: 1,
  maximum: 2147483647,
  example: 3,
});

/** Request body for POST /system-crons */
export const CreateSystemCronBodySchema = z
  .object({
    id: z.string().openapi({ example: "dep-audit" }),
    name: z.string().openapi({ example: "Dependency audit" }),
    schedule: z.string().openapi({ example: "0 9 * * 1" }),
    timezone: z.string().optional().openapi({
      example: "UTC",
      description: 'Optional; only the literal "UTC" is accepted (else 422).',
    }),
    enabled: z
      .boolean()
      .optional()
      .openapi({ example: true, description: "Defaults to true." }),
    titleTemplate: z.string().openapi({ example: "Dependency audit: {repo}" }),
    descriptionTemplate: z
      .string()
      .openapi({ example: "Audit {repo}'s dependencies." }),
    repoScope: z
      .enum(["all", "selected"])
      .optional()
      .openapi({ example: "all", description: "Defaults to 'all'." }),
    repos: z
      .array(z.string())
      .optional()
      .openapi({
        example: ["acme/widgets"],
        description:
          "org/repo list; required non-empty when repoScope is 'selected', ignored when 'all'. De-duplicated; capped at 500.",
      }),
    maxOpenTasks: maxOpenTasksBodyField.openapi({
      description: "Positive integer; defaults to 3.",
    }),
  })
  .openapi("CreateSystemCronBody");

/** Request body for PATCH /system-crons/:id — every field optional. */
export const PatchSystemCronBodySchema = z
  .object({
    name: z.string().optional().openapi({
      description: "Custom definitions only; 422 for platform default ids.",
    }),
    schedule: z.string().optional().openapi({
      description: "Custom definitions only; 422 for platform default ids.",
    }),
    timezone: z.string().optional().openapi({
      description:
        'Never editable: 422 for platform default ids; for custom ids only the literal "UTC" is accepted.',
    }),
    titleTemplate: z.string().optional().openapi({
      description: "Custom definitions only; 422 for platform default ids.",
    }),
    descriptionTemplate: z.string().optional().openapi({
      description: "Custom definitions only; 422 for platform default ids.",
    }),
    repoScope: z.enum(["all", "selected"]).optional(),
    repos: z.array(z.string()).optional(),
    maxOpenTasks: maxOpenTasksBodyField.openapi({
      description: "Positive integer; omitted leaves it unchanged.",
    }),
  })
  .openapi("PatchSystemCronBody");

/** Request body for POST /system-crons/:id/fire */
export const FireSystemCronBodySchema = z
  .object({
    scheduledFor: z.string().openapi({
      example: "2026-11-14T09:00:00Z",
      description:
        "The slot being fired — ISO-8601 with an explicit timezone (`Z` or `±HH:MM`), truncated to whole seconds. Together with the cron id this is the idempotency key.",
    }),
    repos: z
      .array(z.string())
      .max(MAX_BULK_TASKS)
      .openapi({
        example: ["org/repo-a", "org/repo-b"],
        description: `One task is created per distinct org/repo (max ${MAX_BULK_TASKS}). An empty list is allowed: it claims the slot with \`taskCount\` 0 and creates no task.`,
      }),
  })
  .openapi("FireSystemCronBody");

/** Response for POST /system-crons/:id/fire */
export const FireSystemCronResponseSchema = z
  .object({
    claimed: z.boolean().openapi({
      example: true,
      description:
        "true: this call claimed the slot and created the tasks. false: the slot was already claimed (or lost a concurrent race) — nothing was created.",
    }),
    cronId: z.string().openapi({ example: "dep-audit" }),
    scheduledFor: z.string().openapi({ example: "2026-11-14T09:00:00.000Z" }),
    slot: z.string().openapi({
      example: "20261114T090000Z",
      description:
        "Compact UTC form of scheduledFor (YYYYMMDDTHHMMSSZ) used in task ids.",
    }),
    taskIds: z.array(z.string()).openapi({
      example: [
        "SC-dep-audit-20261114T090000Z-org-repo-a",
        "SC-dep-audit-20261114T090000Z-org-repo-b",
      ],
      description:
        "Ids of tasks created by this call: SC-{cronId}-{slot}-{owner}-{repo}. Always empty when claimed is false.",
    }),
  })
  .openapi("FireSystemCronResponse");

/** Response for GET /system-crons/:id/last-trigger */
export const LastTriggerResponseSchema = z
  .object({
    scheduledFor: z.string().nullable().openapi({
      example: "2026-11-14T09:00:00.000Z",
      description:
        "Max claimed scheduledFor (whole-second UTC ISO) for the definition; null when it has never fired.",
    }),
  })
  .openapi("LastTriggerResponse");

/** Query for GET /system-crons/:id/triggers */
export const SystemCronTriggersQuerySchema = z
  .object({
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description:
        "The account the route acts on. Required for an admin token (422 without it, never the default account); ignored for agent tokens (always their own account).",
    }),
    limit: z.coerce.number().int().min(1).max(50).default(5).openapi({
      example: 5,
      description: "Max triggers to return (1-50, default 5).",
    }),
    cursor: cursorQueryParam("triggers"),
  })
  .openapi("SystemCronTriggersQuery");

/** Response for GET /system-crons/:id/triggers */
export const SystemCronTriggersResponseSchema = z
  .object({
    triggers: z
      .array(
        z.object({
          scheduledFor: z
            .string()
            .openapi({ example: "2026-11-14T09:00:00.000Z" }),
          claimedAt: z.string().openapi({
            example: "2026-11-14T09:00:01.234Z",
            description: "When the slot was claimed (trigger row createdAt).",
          }),
          taskCount: z.number().int().openapi({ example: 2 }),
        }),
      )
      .openapi({
        description:
          "Claimed slots, newest first by scheduledFor (createdAt desc tie-break).",
      }),
    nextCursor: nextCursorField,
  })
  .openapi("SystemCronTriggersResponse");

// ─── Planning documents (PLU-2.2) ──────────────────────────────────────────────

/**
 * Request body for POST /documents. `state`, `plannedAt`, `commitSha` and
 * `title` from older plugins are accepted and ignored (unknown keys pass).
 */
export const RegisterPlanDocumentBodySchema = z
  .object({
    session: z.string().openapi({ example: "shipwright-may-launch" }),
    kind: z.enum(PLAN_DOCUMENT_KIND_VALUES).openapi({ example: "spec" }),
    number: z.number().int().positive().optional().openapi({
      example: 2,
      description:
        "Required for specs; plans are always number 1 (omit it or send 1).",
    }),
    repo: z.string().openapi({
      example: "org/repo",
      description:
        "Home repo (org/repo) the file lives in. Agent tokens: must be in the token's repo scope (else 403).",
    }),
    path: z
      .string()
      .openapi({ example: "planning/shipwright-may-launch/SPEC-0002.md" }),
    owner: z.string().nullable().optional().openapi({
      example: "dev@example.com",
      description:
        "Resolved to the session's ownerId when it has none (first one wins); the email is not stored.",
    }),
    ownerId: z.string().nullable().optional().openapi({
      example: "cm0member0001",
      description:
        "ACM-3.1: the owner principal — AccountMember.id (ownerType user) or Agent.id (ownerType agent). Null until set. Wins over an `owner` email when both are sent.",
    }),
    ownerType: z.enum(["user", "agent"]).nullable().optional().openapi({
      example: "user",
      description: "ACM-3.1: kind of principal `ownerId` names.",
    }),
    repos: z
      .array(z.string())
      .optional()
      .openapi({ example: ["org/repo", "org/other"] }),
    prUrl: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: "https://github.com/org/repo/pull/12" }),
    originTaskId: z.string().nullable().optional().openapi({
      example: null,
      description:
        "Specs only: the initiative/idea/prd task this spec answers. When set, an open task is closed (`done`, `source` = the spec path) and gets `specDocumentId` linked; an already-closed one is only linked; a `dev` task or missing task is left alone.",
    }),
    pluginVersion: z
      .string()
      .min(1)
      .nullable()
      .optional()
      .openapi({ example: "1.42.0", description: STAMP_PLUGIN_VERSION_DESC }),
    model: z
      .string()
      .min(1)
      .nullable()
      .optional()
      .openapi({ example: "claude-opus-5-5", description: STAMP_MODEL_DESC }),
    ranBy: z
      .enum(PLAN_DOCUMENT_RAN_BY_VALUES)
      .nullable()
      .optional()
      .openapi({ example: "person", description: STAMP_RAN_BY_DESC }),
  })
  .openapi("RegisterPlanDocumentBody");

/**
 * Request body for PATCH /documents/:id. `owner`, `state`, `plannedAt`,
 * `commitSha` and `title` from older plugins are accepted and ignored.
 */
export const PatchPlanDocumentBodySchema = z
  .object({
    prUrl: z.string().nullable().optional().openapi({ example: null }),
    ownerId: z.unknown().optional().openapi({
      description:
        "ACM-8.6: accepted and ignored — a document's owner is its session's.",
    }),
    ownerType: z.unknown().optional().openapi({
      description: "ACM-8.6: accepted and ignored (see `ownerId`).",
    }),
  })
  .openapi("PatchPlanDocumentBody");

/** Query params for GET /documents. Unknown parameters are rejected with 400. */
export const PlanDocumentListQuerySchema = z
  .object({
    session: z
      .string()
      .optional()
      .openapi({ example: "shipwright-may-launch" }),
    kind: z.enum(PLAN_DOCUMENT_KIND_VALUES).optional().openapi({
      example: "spec",
    }),
    planned: z.enum(["true", "false"]).optional().openapi({
      example: "false",
      description:
        "Derived from tasks: `false` returns specs no task references (via `specDocumentId`) whose PR is not `closed`; `true` returns specs a task references.",
    }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description:
        "Admin tokens only: narrow to one account. Ignored for agent tokens.",
    }),
  })
  .openapi("PlanDocumentListQuery");

/** Response for GET /documents. */
export const PlanDocumentListResponseSchema = z
  .object({
    documents: z.array(PlanDocumentViewSchema),
    total: z.number().int().openapi({ example: 1 }),
  })
  .openapi("PlanDocumentListResponse");

/** Path param for PATCH /documents/:id. */
export const PlanDocumentIdParamSchema = z
  .object({ id: z.string().openapi({ example: "clxdoc1234567890" }) })
  .openapi("PlanDocumentIdParam");

// ─── Block episodes (pipeline-friction 3.1) ───────────────────────────────────

const blockEpisodeWindowQuery = {
  repo: z.string().optional().openapi({
    example: "org/repo",
    description: "Only episodes for this repo.",
  }),
  from: z.string().optional().openapi({
    example: "2026-12-01T00:00:00.000Z",
    description: "ISO timestamp; only episodes started at or after it.",
  }),
  to: z.string().optional().openapi({
    example: "2026-12-08T00:00:00.000Z",
    description: "ISO timestamp; only episodes started at or before it.",
  }),
  accountId: z.string().optional().openapi({
    example: "acct_123",
    description: "Admin tokens only: narrow to one account.",
  }),
};

const blockCategoryParam = z
  .string()
  .optional()
  .openapi({
    example: "plan",
    description: `Only this reason category: ${REASON_CATEGORY_NAMES.join(", ")}.`,
  });
const blockCategoryField = z
  .enum(REASON_CATEGORY_NAMES as [string, ...string[]])
  .openapi({ example: "plan" });

/** Query params for GET /block-episodes */
export const BlockEpisodeListQuerySchema = z
  .object({
    ...blockEpisodeWindowQuery,
    reasonCode: z.string().optional().openapi({ example: "main_red" }),
    resolver: z.string().optional().openapi({
      example: "human",
      description: "human | automation | either | unknown",
    }),
    category: blockCategoryParam,
    subjectKind: z.string().optional().openapi({
      example: "task",
      description: "`task` or `pull_request`; only that subject kind.",
    }),
    subjectId: z.string().optional().openapi({
      example: "my-task-1.1",
      description: "Only episodes for this subject id.",
    }),
    state: z
      .string()
      .optional()
      .openapi({ example: "open", description: "`open` or `closed`." }),
    limit: z.string().optional().openapi({
      example: "50",
      description: "Max records (default 50, max 500).",
    }),
    cursor: cursorQueryParam("block episodes"),
  })
  .openapi("BlockEpisodeListQuery");

/** Query params for GET /block-episodes/summary */
export const BlockEpisodeSummaryQuerySchema = z
  .object({
    ...blockEpisodeWindowQuery,
    category: blockCategoryParam,
    subjectKind: z.string().optional().openapi({
      example: "task",
      description: "`task` or `pull_request`; only that subject kind.",
    }),
    repo: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .openapi({
        example: "org/repo",
        description:
          "Only episodes for these repos. Repeat the param for several; groups are merged across them. Repos outside the caller's scope are ignored.",
      }),
  })
  .openapi("BlockEpisodeSummaryQuery");

export const BlockEpisodeSchema = z
  .object({
    id: z.string(),
    accountId: z.string(),
    subjectKind: z.enum(["task", "pull_request"]),
    subjectId: z.string(),
    repo: z.string().openapi({ example: "org/repo" }),
    reasonCode: z.string().openapi({ example: "main_red" }),
    reasonText: z.string().nullable(),
    checkName: z.string().nullable(),
    resolver: z.string().openapi({ example: "either" }),
    category: blockCategoryField,
    hitl: z.boolean(),
    groupKey: z.string().nullable(),
    reasonSource: z.enum(["sent", "parsed", "missing"]).nullable().openapi({
      description:
        "How the reason arrived; null with SHIPWRIGHT_BLOCK_REASON_REQUIRED=off, and on episodes opened before it was stored.",
    }),
    startedMethod: z.string().nullable().openapi({
      example: "fail",
      description:
        "Method of the write that opened the episode; null on episodes opened before it was stored.",
    }),
    startTime: z.string().openapi({ example: "2026-12-01T00:00:00.000Z" }),
    endTime: z.string().nullable(),
    endedBy: z.enum(["auto", "human", "merged", "cancelled"]).nullable(),
    endedMethod: z.string().nullable().openapi({
      example: "unblock",
      description:
        "Method of the write that closed the episode; null while open, and on episodes closed before it was stored.",
    }),
    endedActor: z.string().nullable().openapi({
      example: "system",
      description:
        "Actor recorded on the write that closed the episode; may be null.",
    }),
    durationMs: z.number().int().openapi({
      description:
        "End minus start; an open episode reports elapsed time to now.",
    }),
  })
  .openapi("BlockEpisode");

export const BlockEpisodeListResponseSchema = z
  .object({
    episodes: z
      .array(BlockEpisodeSchema)
      .openapi({ description: "Newest first by start time." }),
    total: z.number().int().openapi({ example: 1 }),
    limit: z.number().int().openapi({ example: 50 }),
    nextCursor: nextCursorField,
  })
  .openapi("BlockEpisodeListResponse");

export const BlockSummaryGroupSchema = z
  .object({
    key: z.string().openapi({ example: "main_red" }),
    episodes: z.number().int(),
    groupKeys: z
      .number()
      .int()
      .openapi({ description: "Distinct non-null group keys." }),
    open: z.number().int(),
    totalDurationMs: z.number().int(),
    medianDurationMs: z.number().int(),
    p90DurationMs: z.number().int(),
  })
  .openapi("BlockSummaryGroup");

export const BlockReasonSummaryGroupSchema = BlockSummaryGroupSchema.extend({
  category: blockCategoryField,
  resolver: z.string().openapi({
    example: "either",
    description: "Who is expected to clear a block with this code.",
  }),
}).openapi("BlockReasonSummaryGroup");

export const BlockTrendWeekSchema = z
  .object({
    weekStart: z.string().openapi({
      example: "2026-11-30",
      description: "Monday of the week, America/Los_Angeles.",
    }),
    categories: z
      .array(
        z.object({
          category: blockCategoryField,
          episodes: z.number().int(),
          totalDurationMs: z.number().int(),
        }),
      )
      .openapi({
        description:
          "Categories with an episode started that week; empty for a quiet week.",
      }),
  })
  .openapi("BlockTrendWeek");

export const BlockReasonSourcesSchema = z
  .object({
    sent: z.number().int().openapi({
      description: "Episodes whose writer sent a reason code.",
    }),
    parsed: z.number().int().openapi({
      description: "Episodes whose code was read from the reason text.",
    }),
    missing: z.number().int().openapi({
      description: "Episodes whose reason text was blank or matched nothing.",
    }),
    notRecorded: z.number().int().openapi({
      description:
        "Episodes with no recorded source (switch off, or opened before it was stored); in none of the other counts.",
    }),
    missingByMethod: z
      .array(
        z.object({
          method: z.string().openapi({ example: "update" }),
          episodes: z.number().int(),
        }),
      )
      .openapi({
        description:
          "`missing` episodes by writing method, most first; `unknown` when no method was stored.",
      }),
  })
  .openapi("BlockReasonSources");

export const BlockSummaryResponseSchema = z
  .object({
    byReasonCode: z.array(BlockReasonSummaryGroupSchema),
    byResolver: z.array(BlockSummaryGroupSchema).openapi({
      description: "`either` and `unknown` are their own buckets.",
    }),
    byEndedBy: z.array(BlockSummaryGroupSchema).openapi({
      description:
        "Keys are `auto`, `human`, `merged` and `cancelled`, plus `open` for episodes not yet ended.",
    }),
    byCategory: z
      .array(BlockSummaryGroupSchema)
      .openapi({ description: "Keys are reason categories." }),
    trend: z.array(BlockTrendWeekSchema).openapi({
      description:
        "One entry per week of the window, oldest first, quiet weeks included.",
    }),
    reasonSources: BlockReasonSourcesSchema,
  })
  .openapi("BlockSummaryResponse");

// ─── Review findings export list (metrics quality tab 6.3) ────────────────────

/** Query params for GET /review-findings */
export const ReviewFindingListQuerySchema = z
  .object({
    repo: z.string().optional().openapi({
      example: "org/repo",
      description: "Only findings for this repo.",
    }),
    from: z.string().optional().openapi({
      example: "2026-12-01T00:00:00.000Z",
      description: "ISO timestamp; only findings created at or after it.",
    }),
    to: z.string().optional().openapi({
      example: "2026-12-08T00:00:00.000Z",
      description: "ISO timestamp; only findings created before it.",
    }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description: "Admin tokens only: narrow to one account.",
    }),
    severity: z.string().optional().openapi({
      example: "important",
      description:
        "Only findings with this severity; `not recorded` matches a null one.",
    }),
    category: z.string().optional().openapi({
      example: "security",
      description:
        "Only findings with this category; `not recorded` matches a null one.",
    }),
    reviewer: z.string().optional().openapi({
      example: "code",
      description:
        "Only findings that name this reviewer; `not recorded` matches an empty reviewer list.",
    }),
    verification: z.string().optional().openapi({
      example: "posted",
      description:
        "Only findings in this verification group: `posted`, `dropped`, `verified, not posted` or `unverified`.",
    }),
    limit: z.string().optional().openapi({
      example: "100",
      description: "Max findings per page (default 100, at most 500).",
    }),
    cursor: cursorQueryParam("review findings"),
  })
  .openapi("ReviewFindingListQuery");

export const ReviewFindingListResponseSchema = z
  .object({
    findings: z.array(ReviewFindingListItemSchema).openapi({
      description: "Oldest first by `createdAt`, then `id`.",
    }),
    total: z.number().int().openapi({
      example: 1,
      description: "Matching findings across all pages.",
    }),
    limit: z.number().int().openapi({ example: 100 }),
    nextCursor: nextCursorField,
  })
  .openapi("ReviewFindingListResponse");

// ─── Review findings summary (grouped counts) ──────────────────────────────────

/** Query params for GET /review-findings/summary */
export const ReviewFindingSummaryQuerySchema = z
  .object({
    groupBy: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .openapi({
        example: "severity,category",
        description:
          "Dimensions to group by, comma-separated or repeated: `severity`, `category`, `reviewer`, `verification`, `repo`. Unknown names are a 400. At least one of `groupBy` and `bucket` is required.",
      }),
    bucket: z.enum(["day", "week"]).optional().openapi({
      example: "week",
      description:
        "Also group by the `createdAt` day or week (UTC). A week is an ISO week and is reported as its Monday, `YYYY-MM-DD`.",
    }),
    repo: z.string().optional().openapi({
      example: "org/repo",
      description: "Only findings for this repo.",
    }),
    from: z.string().optional().openapi({
      example: "2026-12-01T00:00:00.000Z",
      description: "ISO timestamp; only findings created at or after it.",
    }),
    to: z.string().optional().openapi({
      example: "2026-12-08T00:00:00.000Z",
      description: "ISO timestamp; only findings created before it.",
    }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description: "Admin tokens only: narrow to one account.",
    }),
  })
  .openapi("ReviewFindingSummaryQuery");

export const ReviewFindingSummaryGroupSchema = z
  .object({
    key: z.record(z.string(), z.string()).openapi({
      example: { severity: "important", category: "not recorded" },
      description:
        "One entry per `groupBy` dimension. A null `severity`/`category` (or an empty reviewer list) is `not recorded`.",
    }),
    bucket: z.string().optional().openapi({
      example: "2026-12-07",
      description: "Start date of the day or ISO week; present with `bucket`.",
    }),
    count: z.number().int().openapi({ example: 3 }),
  })
  .openapi("ReviewFindingSummaryGroup");

export const ReviewFindingSummaryResponseSchema = z
  .object({
    groupBy: z.array(z.string()),
    bucket: z.enum(["day", "week"]).nullable(),
    groups: z.array(ReviewFindingSummaryGroupSchema).openapi({
      description:
        "Ordered by bucket, then by the `groupBy` values. A finding naming several reviewers counts once under each when grouping by `reviewer`.",
    }),
    total: z.number().int().openapi({
      example: 10,
      description:
        "Distinct findings matching the filters; with `reviewer` in `groupBy` the group counts can sum to more.",
    }),
  })
  .openapi("ReviewFindingSummaryResponse");

// ─── Advisory sibling findings list ───────────────────────────────────────────

/** Query params for GET /review-findings/advisory-siblings */
export const AdvisorySiblingFindingListQuerySchema = z
  .object({
    repo: z.string().optional().openapi({
      example: "org/repo",
      description: "Only findings for this repo.",
    }),
    since: z.string().optional().openapi({
      example: "2026-12-01T00:00:00.000Z",
      description: "ISO timestamp; only findings created at or after it.",
    }),
    until: z.string().optional().openapi({
      example: "2026-12-08T00:00:00.000Z",
      description:
        "ISO timestamp; only findings created before it (exclusive). Pairs with `since` (inclusive) as a half-open window.",
    }),
    siblingRepo: z.string().optional().openapi({
      example: "org/sibling",
      description: "Only findings whose `siblingsRelied` contains this repo.",
    }),
    verification: z.string().optional().openapi({
      example: "verified",
      description:
        "Only findings with this verification result: `verified`, `dropped` or `unverified`.",
    }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description: "Admin tokens only: narrow to one account.",
    }),
    limit: z.string().optional().openapi({
      example: "100",
      description: "Max findings per page (default 100, at most 500).",
    }),
    cursor: cursorQueryParam("advisory sibling findings"),
  })
  .openapi("AdvisorySiblingFindingListQuery");

/** An advisory finding without `originalText`, plus its pass's sibling usage. */
export const AdvisorySiblingFindingSchema = ReviewFindingSchema.extend({
  siblingMode: z.string().nullable().openapi({
    example: "available",
    description: "How siblings were offered in the finding's pass.",
  }),
  siblingsOffered: z.array(z.string()).openapi({ example: ["org/sibling"] }),
  privateScanStatus: z.string().nullable().openapi({ example: "clean" }),
  privateScanReason: z.string().nullable().openapi({ example: null }),
  privateScanMs: z.number().int().nullable().openapi({
    example: 1200,
    description: "Private-detail scan duration in milliseconds.",
  }),
}).openapi("AdvisorySiblingFinding");

export const AdvisorySiblingFindingListResponseSchema = z
  .object({
    findings: z.array(AdvisorySiblingFindingSchema).openapi({
      description: "Oldest first by `createdAt`, then `id`.",
    }),
    total: z.number().int().openapi({
      example: 1,
      description: "Matching findings across all pages.",
    }),
    limit: z.number().int().openapi({ example: 100 }),
    nextCursor: nextCursorField,
  })
  .openapi("AdvisorySiblingFindingListResponse");

// ─── Review-pass sibling usage list ───────────────────────────────────────────

/** Query params for GET /review-passes/sibling-usage */
export const SiblingUsageListQuerySchema = z
  .object({
    repo: z.string().optional().openapi({
      example: "org/repo",
      description: "Only passes for this repo.",
    }),
    since: z.string().optional().openapi({
      example: "2026-12-01T00:00:00.000Z",
      description: "ISO timestamp; only rows first stored at or after it.",
    }),
    until: z.string().optional().openapi({
      example: "2026-12-10T00:00:00.000Z",
      description: "ISO timestamp; only rows first stored before it.",
    }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description: "Admin tokens only: narrow to one account.",
    }),
    limit: z.string().optional().openapi({
      example: "500",
      description: "Max rows per page (default 500, at most 1000).",
    }),
    cursor: cursorQueryParam("sibling usage rows"),
  })
  .openapi("SiblingUsageListQuery");

/** One reviewer's row of a pass: the pass's sibling usage and what it opened. */
export const SiblingUsageRowSchema = z
  .object({
    id: z.string().openapi({ example: "clxoutcome1234567" }),
    prRecordId: z.string().openapi({ example: "clx0987654321" }),
    passKey: z.string().openapi({ example: "commit:abc123" }),
    repo: z.string().openapi({ example: "org/repo" }),
    reviewerType: z.string().openapi({ example: "shipwright:code-reviewer" }),
    siblingMode: z.string().nullable().openapi({ example: "available" }),
    siblingsOffered: z.array(z.string()).openapi({ example: ["org/sibling"] }),
    siblingsOpened: z.array(z.string()).openapi({
      example: ["org/sibling"],
      description: "Sibling repos this reviewer opened.",
    }),
    privateScanStatus: z.string().nullable().openapi({ example: "clean" }),
    privateScanReason: z.string().nullable().openapi({ example: null }),
    privateScanMs: z.number().int().nullable().openapi({
      example: 1200,
      description: "Private-detail scan duration in milliseconds.",
    }),
    createdAt: z.string().openapi({ example: "2026-12-01T00:00:00.000Z" }),
  })
  .openapi("SiblingUsageRow");

export const SiblingUsageListResponseSchema = z
  .object({
    rows: z.array(SiblingUsageRowSchema).openapi({
      description: "Oldest first by `createdAt`, then `id`.",
    }),
    limit: z.number().int().openapi({ example: 500 }),
    nextCursor: nextCursorField,
  })
  .openapi("SiblingUsageListResponse");

// ─── Gate events list (adherence-reasons 3.5) ────────────────────────────────

/** Query params for GET /gate-events */
export const GateEventListQuerySchema = z
  .object({
    repo: z.string().optional().openapi({
      example: "org/repo",
      description: "Only events of PRs in this repo.",
    }),
    since: z.string().optional().openapi({
      example: "2026-12-01T00:00:00.000Z",
      description: "ISO timestamp; only events recorded at or after it.",
    }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description: "Admin tokens only: narrow to one account.",
    }),
    limit: z.string().optional().openapi({
      example: "100",
      description: "Max events per page (default 100, at most 1000).",
    }),
    cursor: cursorQueryParam("gate events"),
  })
  .openapi("GateEventListQuery");

export const GateEventSchema = z
  .object({
    id: z.string(),
    prId: z.string().openapi({ description: "The PR record id." }),
    repo: z.string(),
    prNumber: z.number().int(),
    field: z.string().openapi({ example: "gate" }),
    method: z.string().openapi({ example: "recordGate" }),
    newValue: z.string().nullable().openapi({
      description:
        "Gate payload as JSON: outcome, missing reviewer types and run id.",
    }),
    at: z.string(),
    createdAt: z.string(),
  })
  .openapi("GateEvent");

export const GateEventListResponseSchema = z
  .object({
    events: z.array(GateEventSchema).openapi({
      description: "Oldest first by `createdAt`, then `id`.",
    }),
    limit: z.number().int().openapi({ example: 100 }),
    nextCursor: nextCursorField,
  })
  .openapi("GateEventListResponse");

// ─── Adherence facts (service-layer-consolidation 15.1) ──────────────────────

/** Query params for GET /adherence-facts */
export const AdherenceFactsQuerySchema = z
  .object({
    since: z.string().optional().openapi({
      example: "2026-12-01T00:00:00.000Z",
      description:
        "ISO timestamp; only tasks and PR records updated at or after it.",
    }),
    taskIds: z.string().optional().openapi({
      example: "task-1,task-2",
      description:
        "Comma-separated task ids (at most 500). Limits the tasks to these and adds the PR records they point at.",
    }),
    prRefs: z.string().optional().openapi({
      example: "org/repo#12,org/repo#13",
      description:
        "Comma-separated `org/repo#N` PR references (at most 500). Adds those PR records, for review and patch runs that have no task.",
    }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description: "Admin tokens only: narrow to one account.",
    }),
    limit: z.string().optional().openapi({
      example: "200",
      description: "Max rows per page (default 200, at most 1000).",
    }),
    cursor: cursorQueryParam("adherence facts"),
  })
  .openapi("AdherenceFactsQuery");

export const AdherenceFactCheckSchema = z
  .object({
    status: z.string().openapi({ example: "ran_passed" }),
    checkName: z.string().openapi({ example: "lint" }),
    at: z.string(),
    reasonCategory: z.string().nullable().openapi({
      example: null,
      description:
        "The check's environmental reason category, set alongside status skipped or timed_out.",
    }),
    learnedFromCategory: z.string().nullable().openapi({
      example: null,
      description:
        "Only set alongside reasonCategory learned_skip: the original category that triggered the learned classification.",
    }),
  })
  .openapi("AdherenceFactCheck");

export const AdherenceFactGateEventSchema = z
  .object({
    id: z.string(),
    field: z.string().openapi({ example: "gate" }),
    method: z.string().openapi({ example: "recordGate" }),
    newValue: z.string().nullable().openapi({
      description:
        "Gate payload as JSON: outcome, missing reviewer types and run id.",
    }),
    at: z.string(),
  })
  .openapi("AdherenceFactGateEvent");

export const AdherenceFactClosingEventSchema = z
  .object({
    runId: z.string(),
    statedReasons: z
      .array(z.object({ step: z.string(), reason: z.string() }))
      .openapi({
        description:
          "Self-reported reasons stored on the event; empty when it stored none.",
      }),
    stepsRan: z
      .array(z.object({ step: z.string(), result: z.string() }))
      .openapi({
        description:
          "Self-reported steps done stored on the event; empty when it stored none.",
      }),
  })
  .openapi("AdherenceFactClosingEvent");

const adherenceFactClosingEvents = z
  .array(AdherenceFactClosingEventSchema)
  .openapi({
    description:
      "One entry per recorded closing message, oldest first, including those with no stated line. The message text is not returned.",
  });

export const AdherenceFactTaskSchema = z
  .object({
    id: z.string(),
    repo: z.string().nullable(),
    startedAt: z.string().nullable(),
    pr: z.number().int().nullable(),
    prCreatedAt: z.string().nullable(),
    mergedAt: z.string().nullable(),
    deployedAt: z.string().nullable(),
    ciFixAttempts: z.number().int().nullable(),
    simplifyTotal: z.number().int().nullable(),
    docsSkipReason: z.string().nullable(),
    blockedReason: z.string().nullable(),
    blockedReasonCode: z.string().nullable(),
    specComplianceResult: z.unknown().nullable().openapi({
      description: "Per-criterion JSON array, as stored on the task.",
    }),
    ciGateResult: z.string().nullable(),
    checks: z.array(AdherenceFactCheckSchema).openapi({
      description: "The task's verification checks, oldest first.",
    }),
    gateEvents: z.array(AdherenceFactGateEventSchema).openapi({
      description: "The task's gate events, oldest first.",
    }),
    closingEvents: adherenceFactClosingEvents,
  })
  .openapi("AdherenceFactTask");

export const AdherenceFactPrWriteSchema = z
  .object({
    method: z
      .enum(["claim", "claimNext", "release", "patch", "complete"])
      .openapi({ description: "The service method that wrote." }),
    at: z.string(),
    claimPhase: z.enum(["review", "patch", "merge"]).nullable().openapi({
      description:
        "Claims only: the pipeline phase claimed. Null on other methods, or when nothing stored says what it was.",
    }),
    commitChanged: z
      .boolean()
      .openapi({ description: "True when a patch changed the commit." }),
    ciFailureChanged: z.boolean().openapi({
      description: "True when a patch changed the CI failure fields.",
    }),
  })
  .openapi("AdherenceFactPrWrite");

export const AdherenceFactResolvedFindingSchema = z
  .object({ at: z.string() })
  .openapi("AdherenceFactResolvedFinding");

export const AdherenceFactPrSchema = z
  .object({
    id: z.string(),
    repo: z.string(),
    prNumber: z.number().int(),
    accountId: z.string(),
    state: z.string(),
    mergedAt: z.string().nullable(),
    prCreatedAt: z.string().nullable(),
    commitCount: z.number().int().nullable(),
    commitsCiFix: z.number().int().nullable(),
    patchCycles: z.number().int(),
    reviewCycles: z.number().int(),
    commitSha: z.string().nullable(),
    consecutiveCiFailureCount: z.number().int(),
    reviewState: z.string(),
    reviewedCommitSha: z.string().nullable(),
    agentId: z.string().nullable(),
    gateEvents: z.array(AdherenceFactGateEventSchema).openapi({
      description: "The PR's gate events, oldest first.",
    }),
    closingEvents: adherenceFactClosingEvents,
    lifecycleEvents: z.array(AdherenceFactPrWriteSchema).openapi({
      description:
        "One entry per claim, release, patch and complete write, oldest first. A write that changed no audited field, and the claim that created the record, have none.",
    }),
    resolvedFindings: z.array(AdherenceFactResolvedFindingSchema).openapi({
      description:
        "Patch-source findings with disposition resolved, oldest first: time only.",
    }),
    privateScanStatuses: z.array(z.string()).openapi({
      description:
        "Distinct non-empty private-detail scan statuses of the PR's review passes.",
    }),
  })
  .openapi("AdherenceFactPr");

export const AdherenceFactsResponseSchema = z
  .object({
    phase: z.enum(["tasks", "prs"]).openapi({
      description:
        "Which collection this page carries: the other one is empty. Walks go tasks first, then prs.",
    }),
    tasks: z.array(AdherenceFactTaskSchema),
    prs: z.array(AdherenceFactPrSchema),
    limit: z.number().int().openapi({ example: 200 }),
    nextCursor: nextCursorField,
  })
  .openapi("AdherenceFactsResponse");

// ─── Blocked summary (service-layer-consolidation 19.5) ──────────────────────

/** Query params for GET /blocked-summary */
export const BlockedSummaryQuerySchema = z
  .object({
    repo: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .openapi({
        example: "org/repo",
        description:
          "Only blocked tasks and PRs of this repo. Repeatable (`?repo=a/b&repo=c/d`): any of the repos, merged and sorted.",
      }),
    owner: z.string().optional().openapi({
      example: "dev@example.com",
      description:
        "Only blocked work whose session is owned by this principal (email). A PR matches by its linked task's session; a PR with no linked task never matches. No such principal: nothing.",
    }),
    session: z.string().optional().openapi({
      example: "my-session",
      description: "Only blocked tasks of this session, and PRs of its tasks.",
    }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description: "Admin tokens only: narrow to one account.",
    }),
    limit: z.string().optional().openapi({
      example: "100",
      description: "Max items per page (default 100, at most 1000).",
    }),
    cursor: cursorQueryParam("blocked items"),
  })
  .openapi("BlockedSummaryQuery");

export const BlockedSummaryGroupSchema = z
  .object({
    key: z.string(),
    count: z.number().int(),
    tasks: z.number().int(),
    prs: z.number().int(),
    oldestBlockedAt: z.string().nullable(),
  })
  .openapi("BlockedSummaryGroup");

export const BlockedReasonGroupSchema = BlockedSummaryGroupSchema.extend({
  category: blockCategoryField,
}).openapi("BlockedReasonGroup");

export const BlockedSummaryItemSchema = z
  .object({
    kind: z.enum(["task", "pr"]),
    state: z
      .enum(["blocked", "waiting_on_dependency", "waiting_on_person"])
      .openapi({
        description:
          "blocked = task status `blocked` or a PR record flagged blocked; the waiting states are open tasks held only by an unmet dependency or a human step. Waiting is not blocked.",
      }),
    waitingOn: z
      .array(z.object({ id: z.string(), status: z.string() }))
      .openapi({
        description:
          "The unmet dependencies of a `waiting_on_dependency` item; empty otherwise.",
      }),
    id: z.string(),
    repo: z.string().nullable(),
    session: z.string(),
    taskId: z.string().nullable(),
    prNumber: z.number().int().nullable(),
    title: z.string().nullable(),
    blockedReason: z.string().nullable(),
    blockedReasonCode: z.string().nullable(),
    resolver: z.string().openapi({ example: "either" }),
    category: blockCategoryField,
    blockedAt: z.string().nullable(),
    blockedVia: z.enum(["pr", "task"]).nullable().openapi({
      description: "PRs only: blocked on its own, or through a linked task.",
    }),
    hitl: z.boolean().nullable(),
  })
  .openapi("BlockedSummaryItem");

export const BlockedSummaryResponseSchema = z
  .object({
    totals: z.object({
      tasks: z.number().int().openapi({ description: "Blocked tasks only." }),
      prs: z
        .number()
        .int()
        .openapi({ description: "Blocked PRs only; merged ones excluded." }),
      waiting: z
        .number()
        .int()
        .openapi({ description: "Waiting tasks, which are not blocked." }),
      mergedStillFlagged: z.number().int().openapi({
        description: "Merged PR records whose `blocked` flag is still set.",
      }),
    }),
    byReasonCode: z.array(BlockedReasonGroupSchema),
    bySession: z.array(BlockedSummaryGroupSchema),
    byRepo: z.array(BlockedSummaryGroupSchema),
    waiting: z
      .object({
        byState: z.array(BlockedSummaryGroupSchema),
        bySession: z.array(BlockedSummaryGroupSchema),
        byRepo: z.array(BlockedSummaryGroupSchema),
      })
      .openapi({ description: "Groupings of the waiting items." }),
    items: z.array(BlockedSummaryItemSchema),
    limit: z.number().int().openapi({ example: 100 }),
    nextCursor: nextCursorField,
    ownerLookup: ownerLookupField,
  })
  .openapi("BlockedSummaryResponse");

// ─── Task summaries (metrics-quality-tab 4.1) ────────────────────────────────

/** Query params for GET /task-summaries/edited-after-planning */
export const EditedAfterPlanningQuerySchema = z
  .object({
    repo: z.string().optional().openapi({
      example: "org/repo",
      description: "Only tasks of this repo.",
    }),
    planDocumentId: z.string().optional().openapi({
      example: "clx0plan",
      description:
        "Only tasks stamped with this plan document (Task.planDocumentId).",
    }),
    from: z.string().optional().openapi({
      example: "2026-12-01T00:00:00.000Z",
      description: "ISO timestamp; only edits made at or after it.",
    }),
    to: z.string().optional().openapi({
      example: "2026-12-08T00:00:00.000Z",
      description: "ISO timestamp; only edits made at or before it.",
    }),
    accountId: z.string().optional().openapi({
      example: "acct_123",
      description: "Admin tokens only: narrow to one account.",
    }),
  })
  .openapi("EditedAfterPlanningQuery");

export const EditedAfterPlanningResponseSchema = z
  .object({
    editedAfterPlanning: z.number().int().openapi({
      example: 3,
      description:
        "Distinct tasks with a description or model edit in the window.",
    }),
  })
  .openapi("EditedAfterPlanningResponse");
