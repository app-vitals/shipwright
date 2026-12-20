/**
 * tools/perfect-pr.ts
 * `perfect_pr`: the Perfect PR rate in one call. The headline, each part's
 * pass rate and the trend come from the `perfect-pr` metrics route (the one
 * `metric_get` reads); the per-repo and per-account splits call that route once
 * per repo or account (bounded); the period's missed PRs come from the task
 * store's GET /prs with their verdict's missed parts.
 *
 * The route has no entry-point split and PR rows carry no entry point, so that
 * split is omitted with a note.
 */

import { z } from "zod";
import { buildEnvelope } from "../envelope.ts";
import { type QueryValue, UpstreamError } from "../upstream/upstream-reader.ts";
import {
  accountInput,
  buildFilters,
  limitInput,
  listAccounts,
  periodInput,
  periodQuery,
  repoInput,
  reportingMidnightUtc,
  resolveAccount,
  resolvePeriod,
} from "./common-inputs.ts";
import { ToolInputError } from "./errors.ts";
import { nextDay, QUALITY_OFF_MESSAGE } from "./metric-get.ts";
import { defineTool, type ToolContext } from "./tool-module.ts";

const ROUTE = "/metrics/quality/perfect-pr";
/** Most repos, and most accounts, split out per call (one route call each). */
const MAX_SPLITS = 10;
/** GET /prs rows per page, and pages read to find the period's PRs. */
const PRS_PAGE = 100;
const MAX_PRS_PAGES = 10;

type Row = Record<string, unknown>;

interface Figures {
  headline?: unknown;
  [k: string]: unknown;
}

async function readFigures(
  ctx: ToolContext,
  query: Record<string, QueryValue>,
): Promise<Figures> {
  try {
    return ((await ctx.metrics.get(ROUTE, query)) ?? {}) as Figures;
  } catch (err) {
    // The metrics service 404s every quality route while the tab is off.
    if (err instanceof UpstreamError && err.status === 404) {
      throw new ToolInputError(QUALITY_OFF_MESSAGE);
    }
    throw err;
  }
}

interface PeriodPrs {
  repos: string[];
  missed: Row[];
  complete: boolean;
}

/** Shipwright-origin PRs with a final verdict placed in [start, end). */
async function periodPrs(
  ctx: ToolContext,
  query: { accountId?: string; repo?: string[] },
  start: string,
  end: string,
): Promise<PeriodPrs> {
  const repos = new Set<string>();
  const missed: Row[] = [];
  let cursor: string | undefined;
  let complete = false;
  for (let page = 0; page < MAX_PRS_PAGES; page++) {
    const body = (await ctx.taskStore.get("/prs", {
      accountId: query.accountId,
      repo: query.repo,
      origin: "shipwright",
      // A PR placed in the window was updated at or after its start.
      updatedSince: start,
      sort: "desc",
      fields:
        "repo,prNumber,title,mergedAt,verdictOutcome,verdictMissedParts,verdictEvaluatedAt",
      limit: PRS_PAGE,
      cursor,
    })) as { prs?: Row[]; nextCursor?: string | null } | null;
    for (const p of body?.prs ?? []) {
      if (p.verdictOutcome !== "perfect" && p.verdictOutcome !== "missed")
        continue;
      // A merged PR is placed by its merge time, a closed one by its verdict.
      const placed = (p.mergedAt ?? p.verdictEvaluatedAt) as string | null;
      if (!placed || placed < start || placed >= end) continue;
      if (typeof p.repo === "string") repos.add(p.repo);
      if (p.verdictOutcome === "missed") missed.push(p);
    }
    cursor = body?.nextCursor ?? undefined;
    if (!cursor) {
      complete = true;
      break;
    }
  }
  return { repos: [...repos].sort(), missed, complete };
}

export const perfectPrTool = defineTool({
  name: "perfect_pr",
  description:
    "The Perfect PR rate: the share of Shipwright PRs that were perfect, each part's pass rate (commits, ci, review), the weekly or daily trend, a split by repo and by account, and the period's missed PRs with the part each missed. Reads the same routes as metric_get (metric `perfect-pr`). The entry-point split is left out, with a note, because it is not recorded. Use it for 'how is our Perfect PR rate and which PRs missed?'.",
  inputSchema: z.object({
    ...accountInput,
    ...repoInput,
    ...periodInput,
    groupBy: z
      .enum(["day", "week"])
      .optional()
      .describe("Trend bucket: `week` (default) or `day`."),
    ...limitInput,
  }),
  readOnlyHint: true,
  exampleInput: { period: "30d" },
  rowFields: ["repo", "prNumber", "title", "missedParts", "mergedAt"],
  exampleQuestion:
    "What is our Perfect PR rate this month and which PRs missed?",
  handler: async (args, ctx) => {
    const account = await resolveAccount(ctx, args.account);
    const period = resolvePeriod(args, ctx.now());
    const notes: string[] = [];

    const base: Record<string, QueryValue> = {
      ...periodQuery(period),
      groupBy: args.groupBy ?? "week",
    };
    if (account) base.accountId = account.id;
    if (args.repo) base.repo = args.repo;
    const figures = await readFigures(ctx, base);

    const start = reportingMidnightUtc(period.from);
    const end = reportingMidnightUtc(nextDay(period.to));
    const prs = await periodPrs(
      ctx,
      { accountId: account?.id, repo: args.repo },
      start,
      end,
    );
    if (!prs.complete) {
      notes.push(
        "Too many PRs to read in full: the missed list and the repo split cover the most recently updated PRs only.",
      );
    }

    const split = async (extra: Record<string, QueryValue>) => {
      const f = await readFigures(ctx, { ...base, ...extra });
      return f.headline ?? null;
    };

    const repos = args.repo ?? prs.repos;
    const byRepo = [];
    for (const repo of repos.slice(0, MAX_SPLITS)) {
      byRepo.push({ repo, headline: await split({ repo }) });
    }
    if (repos.length > MAX_SPLITS) {
      notes.push(
        `The repo split covers ${MAX_SPLITS} of ${repos.length} repos; pass \`repo\` to see others.`,
      );
    }

    let byAccount: { account: unknown; headline: unknown }[] | undefined;
    if (!account) {
      const accounts = await listAccounts(ctx);
      byAccount = [];
      for (const a of accounts.slice(0, MAX_SPLITS)) {
        byAccount.push({
          account: { id: a.id, name: a.name },
          headline: await split({ accountId: a.id }),
        });
      }
      if (accounts.length > MAX_SPLITS) {
        notes.push(
          `The account split covers ${MAX_SPLITS} of ${accounts.length} accounts; pass \`account\` to see others.`,
        );
      }
    }

    notes.push(
      "The entry-point split is omitted: the entry point (how the PR was started) is not recorded on pull requests or in the Perfect PR figures.",
    );

    const missedPrs = prs.missed.slice(0, args.limit).map((p) => ({
      repo: p.repo,
      prNumber: p.prNumber,
      title: p.title ?? null,
      missedParts: Array.isArray(p.verdictMissedParts)
        ? p.verdictMissedParts
        : [],
      mergedAt: p.mergedAt ?? null,
    }));

    const { meta: _meta, ...rest } = figures;
    return buildEnvelope({
      data: {
        ...rest,
        byRepo,
        ...(byAccount ? { byAccount } : {}),
        missedPrs,
        missedTotal: prs.missed.length,
      },
      asOf: ctx.now().toISOString(),
      notes,
      filters: {
        ...buildFilters({
          account,
          period,
          repo: args.repo,
          limit: args.limit,
        }),
        groupBy: args.groupBy ?? "week",
      },
    });
  },
});
