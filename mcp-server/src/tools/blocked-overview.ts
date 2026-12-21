/**
 * tools/blocked-overview.ts
 * `blocked_overview`: blocked tasks and PRs grouped by reason code, session and
 * repo (oldest block first), plus the block-episode summary for the period.
 *
 * The task store does the work: `/blocked-summary` returns the totals, the
 * three groupings and the blocked items in one call, and
 * `/block-episodes/summary` returns the episode summary. Both routes take a
 * single repo, so the tool makes one call of each per requested repo (one call
 * of each when no repo is given). The number of upstream calls therefore
 * depends on the repos asked for, never on how much is blocked. The items are
 * the first page only (at most MAX_ITEMS per repo, oldest block first); the
 * totals and groupings always cover everything.
 */

import { z } from "zod";
import { buildEnvelope } from "../envelope.ts";
import {
  accountInput,
  buildFilters,
  periodInput,
  repoInput,
  resolveAccount,
  resolveOwner,
  resolvePeriod,
} from "./common-inputs.ts";
import { defineTool } from "./tool-module.ts";

/** Blocked items returned per repo (the route's maximum page size). */
const MAX_ITEMS = 1000;
const NO_CODE = "(none)";

type Row = Record<string, unknown>;
const isRow = (v: unknown): v is Row =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const asRows = (v: unknown): Row[] => (Array.isArray(v) ? v.filter(isRow) : []);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number => (typeof v === "number" ? v : 0);

const time = (v: unknown): number => {
  const t = Date.parse(str(v) ?? "");
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
};

/** Oldest block first; rows with no `blockedAt` last. */
const oldestFirst = (a: Row, b: Row): number =>
  time(a.blockedAt) - time(b.blockedAt);

/** Combine the same grouping from several per-repo summaries. */
function mergeGroups(lists: Row[][]): Row[] {
  const merged = new Map<string, Row>();
  for (const g of lists.flat()) {
    const key = str(g.key) ?? NO_CODE;
    const prev = merged.get(key);
    if (!prev) {
      merged.set(key, { ...g, key });
      continue;
    }
    prev.count = num(prev.count) + num(g.count);
    prev.tasks = num(prev.tasks) + num(g.tasks);
    prev.prs = num(prev.prs) + num(g.prs);
    const at = str(g.oldestBlockedAt);
    if (at && time(at) < time(prev.oldestBlockedAt)) prev.oldestBlockedAt = at;
  }
  return [...merged.values()].sort(
    (a, b) =>
      time(a.oldestBlockedAt) - time(b.oldestBlockedAt) ||
      String(a.key).localeCompare(String(b.key)),
  );
}

const inputSchema = z.object({
  ...accountInput,
  ...repoInput,
  owner: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Accepted but not applied: the blocked summary has no owner filter, so tasks and PRs of every owner are returned. An email address, or `me`.",
    ),
  session: z
    .string()
    .min(1)
    .optional()
    .describe("Only blocked tasks of this session, and PRs of its tasks."),
  ...periodInput,
});

export const blockedOverview = defineTool({
  name: "blocked_overview",
  description:
    'What is blocked right now and why: blocked tasks and PRs grouped by reason code, by session and by repo, oldest block first, plus the block-episode summary (episodes and time blocked by reason code and resolver) for the period (default 30d). Backed by the task store\'s blocked summary: totals and groupings cover everything, the item lists are the oldest 1000 per repo. `owner` is not applied. Use it for "what is stuck and for how long"; use tasks_list or prs_list for the rows in full.',
  inputSchema,
  readOnlyHint: true,
  exampleInput: { repo: ["org/r"] },
  exampleQuestion: "What is blocked right now, and for what reasons?",
  handler: async (args, ctx) => {
    const account = await resolveAccount(ctx, args.account);
    const owner = resolveOwner(ctx, args.owner);
    const period = resolvePeriod(
      args.period === undefined &&
        args.from === undefined &&
        args.to === undefined
        ? { period: "30d" }
        : args,
      ctx.now(),
    );
    const notes: string[] = [];
    let truncated = false;
    if (owner) {
      notes.push(
        "`owner` is not applied: the task store's blocked summary has no owner filter, so tasks and PRs of every owner are listed.",
      );
    }

    const repos: (string | undefined)[] = args.repo?.length
      ? args.repo
      : [undefined];

    // One blocked-summary call per repo: totals and groupings cover every
    // blocked item; items are the first page.
    const summaries = await Promise.all(
      repos.map(async (repo) => {
        const body = await ctx.taskStore.get("/blocked-summary", {
          repo,
          session: args.session,
          accountId: account?.id,
          limit: MAX_ITEMS,
        });
        return isRow(body) ? body : {};
      }),
    );
    const items = summaries.flatMap((s) => asRows(s.items)).sort(oldestFirst);
    if (summaries.some((s) => str(s.nextCursor) !== null)) {
      truncated = true;
      notes.push(
        `Listed the ${MAX_ITEMS} oldest blocked items per repo; more exist. The totals and groupings cover all of them. Narrow with repo or session for the rest.`,
      );
    }
    // Split the one item list by kind for the tasks/prs output keys.
    const tasks: Row[] = [];
    const prs: Row[] = [];
    for (const i of items) (i.kind === "task" ? tasks : prs).push(i);
    const totals = {
      tasks: summaries.reduce(
        (n, s) => n + num((isRow(s.totals) ? s.totals : {}).tasks),
        0,
      ),
      prs: summaries.reduce(
        (n, s) => n + num((isRow(s.totals) ? s.totals : {}).prs),
        0,
      ),
    };

    // Episode summary: the route takes one repo, so one call per repo.
    const window = {
      from: `${period.from}T00:00:00.000Z`,
      to: `${period.to}T23:59:59.999Z`,
    };
    const episodeSummary: Row[] = [];
    for (const repo of repos) {
      const body = await ctx.taskStore.get("/block-episodes/summary", {
        repo,
        accountId: account?.id,
        ...window,
      });
      episodeSummary.push({ repo: repo ?? null, ...(isRow(body) ? body : {}) });
    }
    notes.push(
      "The episode summary covers episodes started in the period (days are UTC here) and is not narrowed by session or owner.",
    );

    const env = buildEnvelope({
      data: {
        totals,
        byReasonCode: mergeGroups(summaries.map((x) => asRows(x.byReasonCode))),
        bySession: mergeGroups(summaries.map((x) => asRows(x.bySession))),
        byRepo: mergeGroups(summaries.map((x) => asRows(x.byRepo))),
        tasks,
        prs,
        episodeSummary,
      },
      asOf: ctx.now().toISOString(),
      notes,
      filters: {
        ...buildFilters({ account, repo: args.repo, owner, period }),
        ...(args.session !== undefined ? { session: args.session } : {}),
      },
    });
    if (truncated) env.truncated = true;
    return env;
  },
});
