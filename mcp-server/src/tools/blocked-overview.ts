/**
 * tools/blocked-overview.ts
 * `blocked_overview`: blocked tasks and PRs grouped by reason code, session and
 * repo (oldest block first), plus the block-episode summary for the period.
 *
 * The task store does the work: `/blocked-summary` returns the totals, the
 * three groupings and the blocked items in one call (it takes `repo` as a list
 * and an `owner`), and `/block-episodes/summary` returns the episode summary
 * for all the requested repos (`repo` is repeatable there too), so the tool
 * makes two calls in total, however many repos are requested. The items are the first page only (at most
 * MAX_ITEMS, oldest block first); the totals and groupings always cover
 * everything.
 */

import { z } from "zod";
import { buildEnvelope } from "../envelope.ts";
import {
  accountInput,
  buildFilters,
  ownerInput,
  ownerNote,
  periodInput,
  repoInput,
  resolveAccount,
  resolveOwner,
  resolvePeriod,
} from "./common-inputs.ts";
import { defineTool } from "./tool-module.ts";

/** Blocked items returned in the one page. */
const MAX_ITEMS = 100;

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

const inputSchema = z.object({
  ...accountInput,
  ...repoInput,
  ...ownerInput,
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
    'What is blocked right now and why: blocked tasks and PRs grouped by reason code, by session and by repo, oldest block first, and apart from them the tasks that are only waiting (on a dependency or a person) — waiting is not blocked. Each item has a `state` (blocked, waiting_on_dependency or waiting_on_person); totals count blocked tasks and PRs, waiting tasks and merged PRs still flagged separately. Also the block-episode summary (episodes and time blocked by reason code and resolver) for the period (default 30d). Backed by the task store\'s blocked summary: totals and groupings cover everything, the item lists are the oldest 100. `owner` narrows to work in sessions owned by that owner. Use it for "what is stuck and for how long"; use tasks_list or prs_list for the rows in full.',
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

    // One blocked-summary call for all repos: totals and groupings cover
    // every blocked item; items are the first page.
    const body = await ctx.taskStore.get("/blocked-summary", {
      repo: args.repo?.length ? args.repo : undefined,
      owner,
      session: args.session,
      accountId: account?.id,
      limit: MAX_ITEMS,
    });
    const summary: Row = isRow(body) ? body : {};
    const items = asRows(summary.items).sort(oldestFirst);
    // An unresolved owner reads as an empty queue; say so instead.
    if (owner && summary.ownerLookup === "unavailable") {
      notes.push(ownerNote(owner, "blocked tasks or PRs"));
    }
    if (str(summary.nextCursor) !== null) {
      truncated = true;
      notes.push(
        `Listed the ${MAX_ITEMS} oldest blocked and waiting items; more exist. The totals and groupings cover all of them. Narrow with repo or session for the rest.`,
      );
    }
    // Split the one item list by kind for the tasks/prs output keys.
    const tasks: Row[] = [];
    const prs: Row[] = [];
    for (const i of items) (i.kind === "task" ? tasks : prs).push(i);
    const t = isRow(summary.totals) ? summary.totals : {};
    const totals = {
      tasks: num(t.tasks),
      prs: num(t.prs),
      waiting: num(t.waiting),
      mergedStillFlagged: num(t.mergedStillFlagged),
    };
    const w = isRow(summary.waiting) ? summary.waiting : {};
    const waiting = {
      byState: asRows(w.byState),
      bySession: asRows(w.bySession),
      byRepo: asRows(w.byRepo),
    };

    // Episode summary: one call; the route merges the repos into one set of groups.
    const episodeBody = await ctx.taskStore.get("/block-episodes/summary", {
      repo: args.repo?.length ? args.repo : undefined,
      accountId: account?.id,
      from: `${period.from}T00:00:00.000Z`,
      to: `${period.to}T23:59:59.999Z`,
    });
    const episodeSummary: Row = isRow(episodeBody) ? episodeBody : {};
    notes.push(
      "The episode summary covers episodes started in the period (days are UTC here) and is not narrowed by session or owner.",
    );

    const env = buildEnvelope({
      data: {
        totals,
        byReasonCode: asRows(summary.byReasonCode),
        bySession: asRows(summary.bySession),
        byRepo: asRows(summary.byRepo),
        waiting,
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
