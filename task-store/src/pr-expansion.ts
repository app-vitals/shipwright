/**
 * task-store/src/pr-expansion.ts
 * The `?expand=` joins for GET /prs/:id: the linked task, the CI results, the
 * review passes (each finding carrying its derived outcome) and a bounded slice
 * of the event trail, returned beside the PR in one response.
 *
 * The caller has already loaded the PR through the scoped read, so these reads
 * are keyed by that PR's id and its own account: nothing outside the PR's
 * account is ever joined in. Outcomes come from the same derivation as
 * GET /review-findings (findingOutcomeResolver).
 */

import type {
  CiCheckResult,
  PrismaClient,
  PullRequest,
  PullRequestEvent,
  Task,
} from "./index.ts";
import type { ReviewFindingOutcome } from "./review-finding-outcome.ts";
import { findingOutcomeResolver } from "./review-finding-read-service.ts";
import {
  listReviewPassesUnscoped,
  type ReviewPass,
} from "./review-pass-service.ts";

export const PR_EXPAND_VALUES = ["task", "ci", "passes", "events"] as const;
export type PrExpand = (typeof PR_EXPAND_VALUES)[number];

/** Most events `expand=events` returns (oldest first); more sets `eventsTruncated`. */
export const MAX_EXPAND_EVENTS = 100;

export type ExpandedReviewPass = Omit<ReviewPass, "findings"> & {
  findings: Array<
    ReviewPass["findings"][number] & {
      outcome: ReviewFindingOutcome;
    }
  >;
};

export interface PrExpansion {
  task?: Task | null;
  ci?: CiCheckResult[];
  passes?: ExpandedReviewPass[];
  events?: PullRequestEvent[];
  /** Present with `events`: true when the trail has more than MAX_EXPAND_EVENTS rows. */
  eventsTruncated?: boolean;
}

/**
 * Parse a raw `expand` query value: comma-separated, whitespace and repeats
 * ignored, empty = none. Returns the first unknown value as `invalid`.
 */
export function parseExpand(raw: string | undefined): {
  expand: PrExpand[];
  invalid?: string;
} {
  const expand: PrExpand[] = [];
  for (const part of (raw ?? "").split(",")) {
    const v = part.trim();
    if (!v) continue;
    if (!(PR_EXPAND_VALUES as readonly string[]).includes(v)) {
      return { expand: [], invalid: v };
    }
    if (!expand.includes(v as PrExpand)) expand.push(v as PrExpand);
  }
  return { expand };
}

async function linkedTask(
  prisma: PrismaClient,
  pr: Pick<PullRequest, "accountId" | "repo" | "prNumber" | "taskId">,
): Promise<Task | null> {
  if (pr.taskId) {
    const byId = await prisma.task.findFirst({
      where: { id: pr.taskId, accountId: pr.accountId },
    });
    if (byId) return byId;
  }
  return prisma.task.findFirst({
    where: { accountId: pr.accountId, repo: pr.repo, pr: pr.prNumber },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
}

async function passesWithOutcomes(
  prisma: PrismaClient,
  prId: string,
): Promise<ExpandedReviewPass[]> {
  const passes = await listReviewPassesUnscoped(prisma, prId);
  const outcomeOf = await findingOutcomeResolver(
    prisma,
    passes.flatMap((p) => p.findings),
  );
  return passes.map((p) => ({
    ...p,
    findings: p.findings.map((f) => ({ ...f, outcome: outcomeOf(f) })),
  }));
}

/** Build the requested expansions for an already scope-checked PR row. */
export async function expandPullRequest(
  prisma: PrismaClient,
  pr: Pick<PullRequest, "id" | "accountId" | "repo" | "prNumber" | "taskId">,
  expand: readonly PrExpand[],
): Promise<PrExpansion> {
  const want = new Set(expand);
  const [task, ci, passes, events] = await Promise.all([
    want.has("task") ? linkedTask(prisma, pr) : undefined,
    want.has("ci")
      ? prisma.ciCheckResult.findMany({
          where: { prRecordId: pr.id },
          orderBy: [{ commitSha: "asc" }, { workflowName: "asc" }],
        })
      : undefined,
    want.has("passes") ? passesWithOutcomes(prisma, pr.id) : undefined,
    want.has("events")
      ? prisma.pullRequestEvent.findMany({
          where: { prRecordId: pr.id },
          orderBy: [{ at: "asc" }, { id: "asc" }],
          take: MAX_EXPAND_EVENTS + 1,
        })
      : undefined,
  ]);
  const out: PrExpansion = {};
  if (task !== undefined) out.task = task;
  if (ci !== undefined) out.ci = ci;
  if (passes !== undefined) out.passes = passes;
  if (events !== undefined) {
    out.events = events.slice(0, MAX_EXPAND_EVENTS);
    out.eventsTruncated = events.length > MAX_EXPAND_EVENTS;
  }
  return out;
}
