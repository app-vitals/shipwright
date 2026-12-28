/**
 * task-store/src/review-pass-service.ts
 * ReviewPassService — stores and reads per-reviewer review outcomes and
 * per-finding records for one review pass on a PR (quality-recording-2.1).
 *
 * record() writes a whole pass in one transaction: it locks the PR row,
 * deletes any rows already stored under the pass key and inserts the new
 * ones. Re-sending a pass therefore replaces it (no duplicates, also when two
 * sends race — the row lock serialises them), and a review at a new commit is
 * a new pass. accountId and repo are copied from the PR record.
 *
 * Every method takes the caller's Principal and applies the PR service's scope
 * rule (assertCanAccessPullRequest): a PR that is missing, outside the
 * principal's repos or in another account is the masking 404 "pr not found".
 *
 * This path never reads or writes PrFinding (the findings ledger).
 */

import { assertCanAccessPullRequest, type Principal } from "./access-policy.ts";
import { BadRequestError, NotFoundError } from "./errors.ts";
import type { PrismaClient, ReviewerOutcome, ReviewFinding } from "./index.ts";
import {
  type ReviewPassInput,
  reviewPassInputError,
  reviewPassKey,
} from "./review-pass.ts";

/** One stored pass: its key, pass-level verdict and every row it holds. */
export interface ReviewPass {
  prRecordId: string;
  passKey: string;
  commitSha: string | null;
  reviewCycle: number | null;
  verdict: string;
  totalFindings: number;
  githubReviewId: string | null;
  siblingMode: string | null;
  siblingsOffered: string[];
  privateScanStatus: string | null;
  privateScanReason: string | null;
  privateScanMs: number | null;
  pluginVersion: string | null;
  stampModel: string | null;
  createdAt: Date;
  outcomes: ReviewerOutcome[];
  findings: ReviewFinding[];
}

export interface RecordReviewPassResult {
  pass: ReviewPass;
  /** false when the pass key already held rows that were replaced. */
  created: boolean;
}

export interface ListReviewPassesFilter {
  commitSha?: string;
  reviewCycle?: number;
}

/** The subset of ReviewPassService the routes depend on. */
export interface ReviewPassServiceLike {
  record(
    principal: Principal,
    prRecordId: string,
    input: ReviewPassInput,
  ): Promise<RecordReviewPassResult>;
  list(
    principal: Principal,
    prRecordId: string,
    filter?: ListReviewPassesFilter,
  ): Promise<ReviewPass[]>;
  setGithubReviewId(
    principal: Principal,
    prRecordId: string,
    passKey: string,
    githubReviewId: string,
  ): Promise<ReviewPass>;
}

/**
 * Reads a PR's passes with no scope check. Only for callers that already
 * asserted access to the PR (the service's list(), PR expansion).
 */
export async function listReviewPassesUnscoped(
  prisma: PrismaClient,
  prRecordId: string,
  filter: ListReviewPassesFilter = {},
): Promise<ReviewPass[]> {
  const where = {
    prRecordId,
    ...(filter.commitSha !== undefined ? { commitSha: filter.commitSha } : {}),
    ...(filter.reviewCycle !== undefined
      ? { reviewCycle: filter.reviewCycle }
      : {}),
  };
  const [outcomes, findings] = await prisma.$transaction([
    prisma.reviewerOutcome.findMany({
      where,
      orderBy: [{ createdAt: "asc" }, { reviewerType: "asc" }],
    }),
    prisma.reviewFinding.findMany({
      where,
      orderBy: [{ createdAt: "asc" }, { position: "asc" }],
    }),
  ]);
  return groupPasses(outcomes, findings);
}

/** Groups rows into passes, oldest pass first. */
function groupPasses(
  outcomes: ReviewerOutcome[],
  findings: ReviewFinding[],
): ReviewPass[] {
  const passes = new Map<string, ReviewPass>();
  for (const o of outcomes) {
    let pass = passes.get(o.passKey);
    if (!pass) {
      pass = {
        prRecordId: o.prRecordId,
        passKey: o.passKey,
        commitSha: o.commitSha,
        reviewCycle: o.reviewCycle,
        verdict: o.verdict,
        totalFindings: o.totalFindings,
        githubReviewId: o.githubReviewId,
        siblingMode: o.siblingMode,
        siblingsOffered: o.siblingsOffered,
        privateScanStatus: o.privateScanStatus,
        privateScanReason: o.privateScanReason,
        privateScanMs: o.privateScanMs,
        pluginVersion: o.pluginVersion,
        stampModel: o.stampModel,
        createdAt: o.createdAt,
        outcomes: [],
        findings: [],
      };
      passes.set(o.passKey, pass);
    }
    pass.outcomes.push(o);
  }
  for (const f of findings) passes.get(f.passKey)?.findings.push(f);
  return [...passes.values()].sort(
    (a, b) =>
      a.createdAt.getTime() - b.createdAt.getTime() ||
      a.passKey.localeCompare(b.passKey),
  );
}

export class ReviewPassService implements ReviewPassServiceLike {
  constructor(private prisma: PrismaClient) {}

  /** Masking 404 when the PR is missing or outside the principal's scope. */
  private async assertPrAccess(
    principal: Principal,
    prRecordId: string,
  ): Promise<void> {
    const row = await this.prisma.pullRequest.findUnique({
      where: { id: prRecordId },
      select: { repo: true, accountId: true },
    });
    if (!row) throw new NotFoundError("pr not found");
    assertCanAccessPullRequest(principal, row);
  }

  async record(
    principal: Principal,
    prRecordId: string,
    input: ReviewPassInput,
  ): Promise<RecordReviewPassResult> {
    const error = reviewPassInputError(input);
    if (error) throw new BadRequestError(error);
    const passKey = reviewPassKey(input) as string;
    const commitSha = input.commitSha || null;
    const reviewCycle =
      typeof input.reviewCycle === "number" ? input.reviewCycle : null;

    return await this.prisma.$transaction(async (tx) => {
      // Row lock: concurrent writes for this PR run one after the other, so a
      // racing resend sees the first copy and replaces it.
      const locked = await tx.$queryRaw<
        Array<{ accountId: string; repo: string }>
      >`SELECT "accountId", "repo" FROM "PullRequest" WHERE "id" = ${prRecordId} FOR UPDATE`;
      const pr = locked[0];
      if (!pr) throw new NotFoundError("pr not found");
      assertCanAccessPullRequest(principal, pr);

      const key = { prRecordId, passKey };
      // First stamp wins: a re-sent pass keeps the stamp its first copy held
      // (read before the rows are replaced).
      const stamped = await tx.reviewerOutcome.findFirst({
        where: {
          ...key,
          OR: [{ pluginVersion: { not: null } }, { stampModel: { not: null } }],
        },
        select: { pluginVersion: true, stampModel: true },
      });
      const stamp = stamped ?? {
        pluginVersion: input.pluginVersion ?? null,
        stampModel: input.stampModel ?? null,
      };
      const removed = await tx.reviewerOutcome.deleteMany({ where: key });
      await tx.reviewFinding.deleteMany({ where: key });

      const common = {
        accountId: pr.accountId,
        prRecordId,
        repo: pr.repo,
        passKey,
        commitSha,
        reviewCycle,
      };
      await tx.reviewerOutcome.createMany({
        data: input.outcomes.map((o) => ({
          ...common,
          reviewerType: o.reviewerType,
          model: o.model ?? null,
          returnedCount: o.returnedCount,
          survivedCount: o.survivedCount,
          postedCount: o.postedCount,
          verdict: input.verdict,
          totalFindings: input.totalFindings,
          siblingMode: input.siblingMode ?? null,
          siblingsOffered: input.siblingsOffered ?? [],
          privateScanStatus: input.privateScanStatus ?? null,
          privateScanReason: input.privateScanReason ?? null,
          privateScanMs: input.privateScanDurationMs ?? null,
          pluginVersion: stamp.pluginVersion,
          stampModel: stamp.stampModel,
          siblingsOpened: o.siblingsOpened ?? [],
        })),
      });
      if (input.findings.length > 0) {
        await tx.reviewFinding.createMany({
          data: input.findings.map((f, position) => ({
            ...common,
            position,
            reviewers: f.reviewers,
            verification: f.verification,
            posted: f.posted,
            file: f.file ?? null,
            line: f.line ?? null,
            title: f.title,
            originalText: f.originalText ?? null,
            commentId: f.commentId ?? null,
            advisory: f.advisory ?? false,
            siblingsRelied: f.siblingsRelied ?? [],
            threadId: f.threadId ?? null,
            severity: f.severity ?? null,
            category: f.category ?? null,
            confidence: f.confidence ?? null,
            criteriaCoverage: f.criteriaCoverage ?? null,
          })),
        });
      }

      const [outcomes, findings] = await Promise.all([
        tx.reviewerOutcome.findMany({
          where: key,
          orderBy: { reviewerType: "asc" },
        }),
        tx.reviewFinding.findMany({
          where: key,
          orderBy: { position: "asc" },
        }),
      ]);
      const [pass] = groupPasses(outcomes, findings);
      return { pass: pass as ReviewPass, created: removed.count === 0 };
    });
  }

  /**
   * Sets the posted review id on every outcome row of an existing pass. A pass
   * that already has an id keeps it (resending is a no-op; a different id is
   * ignored). Throws NotFoundError when the pass does not exist.
   */
  async setGithubReviewId(
    principal: Principal,
    prRecordId: string,
    passKey: string,
    githubReviewId: string,
  ): Promise<ReviewPass> {
    await this.assertPrAccess(principal, prRecordId);
    return await this.prisma.$transaction(async (tx) => {
      const key = { prRecordId, passKey };
      await tx.reviewerOutcome.updateMany({
        where: { ...key, githubReviewId: null },
        data: { githubReviewId },
      });
      const [outcomes, findings] = await Promise.all([
        tx.reviewerOutcome.findMany({
          where: key,
          orderBy: { reviewerType: "asc" },
        }),
        tx.reviewFinding.findMany({
          where: key,
          orderBy: { position: "asc" },
        }),
      ]);
      const [pass] = groupPasses(outcomes, findings);
      if (!pass) throw new NotFoundError("review pass not found");
      return pass;
    });
  }

  async list(
    principal: Principal,
    prRecordId: string,
    filter: ListReviewPassesFilter = {},
  ): Promise<ReviewPass[]> {
    await this.assertPrAccess(principal, prRecordId);
    return listReviewPassesUnscoped(this.prisma, prRecordId, filter);
  }
}
