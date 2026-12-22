/**
 * tools/blocked-overview.ts
 * `blocked_overview`: blocked tasks and PRs grouped by reason code, session and
 * repo (oldest block first), plus the block-episode summary for the period.
 *
 * The task store does the work: `/blocked-summary` returns the totals, the
 * three groupings and the blocked items in one call (it takes `repo` as a list
 * and an `owner`), and `/block-episodes/summary` returns the episode summary.
 * The blocked summary is one call whatever is blocked or however many repos
 * are asked for. The items are the first page only (at most MAX_ITEMS, oldest
 * block first); the totals and groupings always cover everything. The episode
 * summary route takes a single repo, so it is called once per requested repo
 * (once when no repo is given).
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

/** Blocked items returned (the route's maximum page size). */
const MAX_ITEMS = 1000;

type Row = Record<string, unknown>;
const isRow = (v: unknown): v is Row =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const asRows = (v: unknown): Row[] => (Array.isArray(v) ? v.filter(isRow) : []);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number => (typeof v === "number" ? v : 0);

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
    'What is blocked right now and why: blocked tasks and PRs grouped by reason code, by session and by repo, oldest block first, plus the block-episode summary (episodes and time blocked by reason code and resolver) for the period (default 30d). Backed by the task store\'s blocked summary: totals and groupings cover everything, the item lists are the oldest 1000. `owner` narrows to work in sessions owned by that owner. Use it for "what is stuck and for how long"; use tasks_list or prs_list for the rows in full.',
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

    const repos: (string | undefined)[] = args.repo?.length
      ? args.repo
      : [undefined];

    // One blocked-summary call: totals and groupings cover every blocked item;
    // items are the first page.
    const body = await ctx.taskStore.get("/blocked-summary", {
      repo: args.repo?.length ? args.repo : undefined,
      owner,
      session: args.session,
      accountId: account?.id,
      limit: MAX_ITEMS,
    });
    const summary: Row = isRow(body) ? body : {};
    const items = asRows(summary.items);
    // An unresolved owner reads as an empty queue; say so instead.
    if (owner && summary.ownerLookup === "unavailable") {
      notes.push(ownerNote(owner, "blocked tasks or PRs"));
    }
    if (str(summary.nextCursor) !== null) {
      truncated = true;
      notes.push(
        `Listed the ${MAX_ITEMS} oldest blocked items; more exist. The totals and groupings cover all of them. Narrow with repo or session for the rest.`,
      );
    }
    // Split the one item list by kind for the tasks/prs output keys.
    const tasks: Row[] = [];
    const prs: Row[] = [];
    for (const i of items) (i.kind === "task" ? tasks : prs).push(i);
    const totalsRow = isRow(summary.totals) ? summary.totals : {};
    const totals = { tasks: num(totalsRow.tasks), prs: num(totalsRow.prs) };

    // Episode summary: the route takes one repo, so one call per repo.
    const window = {
      from: `${period.from}T00:00:00.000Z`,
      to: `${period.to}T23:59:59.999Z`,
    };
    const episodeSummary: Row[] = await Promise.all(
      repos.map(async (repo) => {
        const eb = await ctx.taskStore.get("/block-episodes/summary", {
          repo,
          accountId: account?.id,
          ...window,
        });
        return { repo: repo ?? null, ...(isRow(eb) ? eb : {}) };
      }),
    );
    notes.push(
      "The episode summary covers episodes started in the period (days are UTC here) and is not narrowed by session or owner.",
    );

    const env = buildEnvelope({
      data: {
        totals,
        byReasonCode: asRows(summary.byReasonCode),
        bySession: asRows(summary.bySession),
        byRepo: asRows(summary.byRepo),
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
