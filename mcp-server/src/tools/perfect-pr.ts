/**
 * tools/perfect-pr.ts
 * `perfect_pr`: the Perfect PR rate in one call. Everything comes from the
 * `perfect-pr` metrics route (the one `metric_get` reads): the headline, part
 * rates and trend, the per-repo and per-account groups (`groupBy=repo|account`)
 * and the period's missed PRs (`includeMissed=true`). A fixed number of route
 * calls, whatever the repo and account count.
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
  resolveAccount,
  resolvePeriod,
} from "./common-inputs.ts";
import { ToolInputError } from "./errors.ts";
import { QUALITY_OFF_MESSAGE } from "./metric-get.ts";
import { defineTool, type ToolContext } from "./tool-module.ts";

const ROUTE = "/metrics/quality/perfect-pr";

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

interface Group {
  key: string;
  headline: unknown;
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

    const base: Record<string, QueryValue> = { ...periodQuery(period) };
    if (account) base.accountId = account.id;
    if (args.repo) base.repo = args.repo;

    const bucket = args.groupBy ?? "week";
    const figures = await readFigures(ctx, {
      ...base,
      groupBy: bucket,
      includeMissed: "true",
      limit: args.limit,
    });
    const groupsBy = async (by: "repo" | "account"): Promise<Group[]> => {
      const f = await readFigures(ctx, { ...base, groupBy: by });
      return (f.groups as Group[] | undefined) ?? [];
    };

    const byRepo = (await groupsBy("repo")).map((g) => ({
      repo: g.key,
      headline: g.headline,
    }));

    let byAccount: { account: unknown; headline: unknown }[] | undefined;
    if (!account) {
      const names = new Map(
        (await listAccounts(ctx)).map((a) => [a.id, a.name]),
      );
      byAccount = (await groupsBy("account")).map((g) => ({
        account: { id: g.key, name: names.get(g.key) ?? null },
        headline: g.headline,
      }));
    }

    notes.push(
      "The entry-point split is omitted: the entry point (how the PR was started) is not recorded on pull requests or in the Perfect PR figures.",
    );

    const { meta: _meta, groups: _groups, ...rest } = figures;
    return buildEnvelope({
      data: {
        ...rest,
        byRepo,
        ...(byAccount ? { byAccount } : {}),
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
        groupBy: bucket,
      },
    });
  },
});
