/**
 * tools/pr-get.ts
 * `pr_get`: one pull request in depth, from the task store's read-only
 * `/prs/{id}` route.
 *
 * `org/repo#number` resolves to a PR id through `GET /prs`, then one
 * `GET /prs/{id}?expand=task,ci,passes,events` returns the record, verdict
 * parts, ledger findings, linked task, CI results, review passes (each finding
 * with its derived outcome) and the event trail together.
 *
 * Note: this module takes its types from tool-module.ts (never registry.ts) so the
 * registry can import it without an import cycle.
 */

import { z } from "zod";
import { buildEnvelope } from "../envelope.ts";
import { UpstreamError } from "../upstream/upstream-reader.ts";
import { accountInput, buildFilters, resolveAccount } from "./common-inputs.ts";
import { ToolInputError } from "./errors.ts";
import type { ToolContext, ToolModule } from "./tool-module.ts";

type Row = Record<string, unknown>;

const PR_REF = /^([^/\s#]+\/[^/\s#]+)#(\d+)$/;

const inputSchema = z.object({
  pr: z
    .string()
    .regex(PR_REF, "must be org/repo#number")
    .describe("The pull request as org/repo#number, e.g. acme/app#42."),
  ...accountInput,
});

type Args = z.output<typeof inputSchema>;

const asRows = (v: unknown): Row[] => (Array.isArray(v) ? (v as Row[]) : []);
const asNum = (v: unknown): number => (typeof v === "number" ? v : 0);
const orNull = (v: unknown) => v ?? null;

async function resolvePrId(
  ctx: ToolContext,
  repo: string,
  prNumber: number,
  accountId: string | undefined,
): Promise<string> {
  const ref = `${repo}#${prNumber}`;
  const body = (await ctx.taskStore.get("/prs", {
    repo,
    prNumber,
    accountId,
    fields: "accountId",
    limit: 10,
  })) as Row | null;
  const found = asRows(body?.prs);
  if (found.length === 0) {
    throw new ToolInputError(`No pull request ${ref} was found.`);
  }
  if (found.length > 1) {
    throw new ToolInputError(
      `${ref} exists in several accounts. Pass \`account\` to choose one.`,
    );
  }
  return String(found[0].id);
}

function ciView(r: Row): Row {
  return {
    commitSha: orNull(r.commitSha),
    workflowName: orNull(r.workflowName),
    phase: orNull(r.phase),
    firstConclusion: orNull(r.firstConclusion),
    finalConclusion: orNull(r.finalConclusion),
    attemptCount: asNum(r.attemptCount),
    // flake (a later attempt passed), real (a later attempt failed) or unknown.
    verdict: orNull(r.verdict),
    classification: orNull(r.classification),
    failedJobNames: r.failedJobNames ?? [],
  };
}

function reviewerRollup(passes: Row[]): Row[] {
  const by = new Map<string, Row>();
  for (const pass of passes) {
    for (const o of asRows(pass.outcomes)) {
      const type = String(o.reviewerType);
      const acc = by.get(type) ?? {
        reviewerType: type,
        passes: 0,
        returned: 0,
        survived: 0,
        posted: 0,
        models: [] as string[],
      };
      acc.passes = asNum(acc.passes) + 1;
      acc.returned = asNum(acc.returned) + asNum(o.returnedCount);
      acc.survived = asNum(acc.survived) + asNum(o.survivedCount);
      acc.posted = asNum(acc.posted) + asNum(o.postedCount);
      const models = acc.models as string[];
      if (typeof o.model === "string" && !models.includes(o.model)) {
        models.push(o.model);
      }
      by.set(type, acc);
    }
  }
  return [...by.values()];
}

async function handler(args: Args, ctx: ToolContext) {
  const account = await resolveAccount(ctx, args.account);
  const match = PR_REF.exec(args.pr);
  if (!match) throw new ToolInputError("pr must be org/repo#number.");
  const [, repo, num] = match;
  const notes: string[] = [];

  const id = await resolvePrId(ctx, repo, Number(num), account?.id);
  let pr: Row;
  try {
    pr = ((await ctx.taskStore.get(`/prs/${id}`, {
      expand: "task,ci,passes,events",
    })) ?? {}) as Row;
  } catch (err) {
    if (err instanceof UpstreamError && err.status === 404) {
      throw new ToolInputError(`No pull request ${args.pr} was found.`);
    }
    throw err;
  }
  const expanded = (pr.expanded ?? {}) as Row;
  const task = (expanded.task ?? null) as Row | null;
  const taskId = typeof pr.taskId === "string" ? pr.taskId : null;
  const passRows = asRows(expanded.passes);
  const findings = passRows.flatMap((p) =>
    asRows(p.findings).map((f) => ({
      passKey: p.passKey,
      commitSha: orNull(p.commitSha),
      reviewers: f.reviewers ?? [],
      verification: orNull(f.verification),
      posted: f.posted ?? false,
      file: orNull(f.file),
      line: orNull(f.line),
      title: orNull(f.title),
      severity: orNull(f.severity),
      category: orNull(f.category),
      confidence: orNull(f.confidence),
      outcome: orNull(f.outcome),
    })),
  );
  if (expanded.eventsTruncated === true) {
    notes.push("Events capped at the first 100, oldest first.");
  }

  const merged = pr.state === "merged";
  const data = {
    pr: {
      id,
      repo: pr.repo ?? repo,
      prNumber: pr.prNumber ?? Number(num),
      title: orNull(pr.title),
      state: orNull(pr.state),
      reviewState: orNull(pr.reviewState),
      blocked: pr.blocked ?? false,
      blockedReason: orNull(pr.blockedReason),
      origin: orNull(pr.origin),
      authorLogin: orNull(pr.authorLogin),
      headRef: orNull(pr.headRef),
      prCreatedAt: orNull(pr.prCreatedAt),
      mergedAt: orNull(pr.mergedAt),
      patchCycles: pr.patchCycles ?? 0,
      reviewCycles: pr.reviewCycles ?? 0,
    },
    task: task
      ? {
          id: task.id ?? taskId,
          title: orNull(task.title),
          status: orNull(task.status),
          repo: orNull(task.repo),
          pr: orNull(task.pr),
        }
      : taskId
        ? { id: taskId }
        : null,
    session:
      task && typeof task.session === "string" ? { slug: task.session } : null,
    verdict: {
      outcome: orNull(pr.verdictOutcome),
      commits: orNull(pr.verdictCommits),
      ci: orNull(pr.verdictCi),
      review: orNull(pr.verdictReview),
      missedParts: pr.verdictMissedParts ?? [],
      evaluatedAt: orNull(pr.verdictEvaluatedAt),
    },
    commits: {
      atOpen: orNull(pr.commitsAtOpen),
      atMerge: orNull(pr.commitsAtMerge),
    },
    reviewers: reviewerRollup(passRows),
    reviewPasses: passRows.map((p) => ({
      passKey: p.passKey,
      commitSha: orNull(p.commitSha),
      reviewCycle: orNull(p.reviewCycle),
      verdict: orNull(p.verdict),
      totalFindings: asNum(p.totalFindings),
      createdAt: orNull(p.createdAt),
    })),
    findings,
    findingDispositions: asRows(pr.findings).map((f) => ({
      ref: f.ref,
      disposition: f.disposition,
      source: f.source,
      evidence: orNull(f.evidence),
      at: orNull(f.at),
    })),
    ciResults: asRows(expanded.ci).map(ciView),
    events: asRows(expanded.events).map((e) => ({
      at: e.at,
      field: e.field,
      oldValue: orNull(e.oldValue),
      newValue: orNull(e.newValue),
      actor: orNull(e.actor),
      method: orNull(e.method),
    })),
  };

  if (!merged && pr.verdictOutcome == null) {
    notes.push(
      "The verdict is only recorded once a PR merges or closes, so its parts are empty for now.",
    );
  }
  return buildEnvelope({
    data,
    asOf: ctx.now().toISOString(),
    notes,
    filters: buildFilters({ account }),
  });
}

const tool = {
  name: "pr_get",
  description:
    "Get one pull request in depth by `org/repo#number`: the PR, its linked task and session, the verdict with its commits, CI and review parts and when it was evaluated, commits at open and at merge, review passes per reviewer, the review findings (severity, category, confidence and outcome when recorded), CI results (first and final conclusion, attempts, flake or real, failed jobs) and the ordered events. Use it to explain why a PR missed a perfect verdict; use prs_list to find PRs. If the PR exists in several accounts, pass `account`.",
  inputSchema,
  readOnlyHint: true,
  exampleInput: { pr: "org/repo#1" },
  exampleQuestion: "Why did org/repo#42 miss a perfect verdict?",
  handler,
} satisfies ToolModule<typeof inputSchema>;

/** Typed as the registry's loose module; the handler's args are validated by `inputSchema` first. */
export const prGetTool = tool as unknown as ToolModule;
