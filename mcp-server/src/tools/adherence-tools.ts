/**
 * tools/adherence-tools.ts
 * The four read-only adherence tools: `adherence_trend`, `adherence_explain`,
 * `adherence_skipped` and `adherence_run`. Each wraps one
 * `/metrics/quality/adherence/*` route (see the `adherence-*` catalog entries)
 * and returns the upstream payload in the standard envelope.
 */

import { z } from "zod";
import { buildEnvelope } from "../envelope.ts";
import { type QueryValue, UpstreamError } from "../upstream/upstream-reader.ts";
import {
  accountInput,
  buildFilters,
  periodInput,
  periodQuery,
  type ResolvedPeriod,
  repoInput,
  resolveAccount,
  resolvePeriod,
} from "./common-inputs.ts";
import { ToolInputError } from "./errors.ts";
import { QUALITY_OFF_MESSAGE } from "./metric-get.ts";
import { defineTool, type ToolContext } from "./tool-module.ts";

const COMMANDS = ["dev-task", "review", "patch", "merge"] as const;

const commandInput = {
  command: z
    .enum(COMMANDS)
    .optional()
    .describe("One command only: dev-task, review, patch or merge."),
};
const agentInput = {
  agent: z.string().min(1).optional().describe("Only runs of this agent id."),
};

/** The adherence reads take a single repo; naming several is a 400 upstream. */
function singleRepo(tool: string, repo: readonly string[] | undefined) {
  if (repo && repo.length > 1) {
    throw new ToolInputError(
      `${tool} accepts one repo at a time; got ${repo.length}. Call it once per repo.`,
    );
  }
  return repo?.[0];
}

/** GET an adherence route, mapping the Quality-tab-off 404 to a clear error. */
async function readAdherence(
  ctx: ToolContext,
  route: string,
  query: Record<string, QueryValue>,
): Promise<unknown> {
  try {
    return await ctx.metrics.get(route, query);
  } catch (err) {
    if (err instanceof UpstreamError && err.status === 404) {
      throw new ToolInputError(QUALITY_OFF_MESSAGE);
    }
    throw err;
  }
}

/** Metrics-route payloads are `{ data, meta }`; tolerate a bare payload. */
function unwrap(body: unknown): { data: unknown; meta: unknown } {
  if (body && typeof body === "object" && "data" in body) {
    const b = body as { data: unknown; meta?: unknown };
    return { data: b.data, meta: b.meta ?? null };
  }
  return { data: body, meta: null };
}

interface Common {
  account?: string;
  repo?: string[];
  command?: string;
  agent?: string;
}

/** Account, one repo, command and agent as upstream query + echoed filters. */
async function commonQuery(tool: string, ctx: ToolContext, args: Common) {
  const repo = singleRepo(tool, args.repo);
  const account = await resolveAccount(ctx, args.account);
  const query: Record<string, QueryValue> = {};
  if (account) query.accountId = account.id;
  if (repo) query.repo = repo;
  if (args.command) query.command = args.command;
  if (args.agent) query.agent = args.agent;
  return { account, query };
}

function echo(args: Common, extra: Record<string, unknown> = {}) {
  return {
    ...(args.command ? { command: args.command } : {}),
    ...(args.agent ? { agent: args.agent } : {}),
    ...extra,
  };
}

export const adherenceTrendTool = defineTool({
  name: "adherence_trend",
  description:
    "Skill adherence over time: per command (dev-task, review, patch) and day or week bucket, the judged runs, adherent runs, rate and, per required step, the followed, skipped and unmeasured counts. Use it to see when adherence moved. Optionally filter by repo (one), command or agent.",
  inputSchema: z.object({
    ...accountInput,
    ...repoInput,
    ...periodInput,
    ...commandInput,
    ...agentInput,
    groupBy: z
      .enum(["day", "week"])
      .optional()
      .describe(
        "Bucket width: `week` (default, Monday-anchored UTC) or `day`.",
      ),
  }),
  readOnlyHint: true,
  exampleInput: { period: "30d", groupBy: "week", command: "dev-task" },
  rowFields: ["commands", "bucket", "from", "to"],
  exampleQuestion: "When did dev-task adherence drop over the last 30 days?",
  handler: async (args, ctx) => {
    const { account, query } = await commonQuery("adherence_trend", ctx, args);
    const period = resolvePeriod(args, ctx.now());
    Object.assign(query, periodQuery(period));
    if (args.groupBy) query.groupBy = args.groupBy;
    const { data } = unwrap(
      await readAdherence(ctx, "/metrics/quality/adherence/trend", query),
    );
    return buildEnvelope({
      data,
      asOf: ctx.now().toISOString(),
      filters: {
        ...buildFilters({ account, period, repo: args.repo }),
        ...echo(args, args.groupBy ? { groupBy: args.groupBy } : {}),
      },
    });
  },
});

type Split = { key?: unknown };

export const adherenceExplainTool = defineTool({
  name: "adherence_explain",
  description:
    "Compare skill adherence for one command (default dev-task) over a period with the equal-length period just before it: each period's rate and runs, the change, and (when both periods have enough runs) the steps skipped more often, the reasons given for skips, and splits by repo, agent, command variant and plugin version. Report facts, not verdicts: say what moved and by how much, and do not conclude a cause. If the result says `enoughData: false`, say there are not enough runs to say anything about the steps or splits, and give only the counts. Always state the share of skipped steps with no recorded reason (the `noReasonShare` on the worsened steps' reasons), since a missing reason limits what can be explained. Filter by repo (one), agent or command; `minRuns` sets the run floor per period (default 20).",
  inputSchema: z.object({
    ...accountInput,
    ...repoInput,
    ...periodInput,
    ...commandInput,
    ...agentInput,
    minRuns: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        "Runs each period needs before steps and splits are returned (default 20).",
      ),
  }),
  readOnlyHint: true,
  exampleInput: { period: "7d", command: "dev-task" },
  rowFields: [
    "compare",
    "comparison",
    "enoughData",
    "current",
    "baseline",
    "change",
    "steps",
    "splits",
  ],
  exampleQuestion: "Why did dev-task adherence change versus last week?",
  handler: async (args, ctx) => {
    const { account, query } = await commonQuery(
      "adherence_explain",
      ctx,
      args,
    );
    const period = resolvePeriod(args, ctx.now());
    Object.assign(query, periodQuery(period), { compare: "previous" });
    if (args.minRuns !== undefined) query.minRuns = args.minRuns;
    const { data, meta } = unwrap(
      await readAdherence(ctx, "/metrics/quality/adherence/compare", query),
    );

    const notes: string[] = [];
    let compare = data;
    if (data && typeof data === "object") {
      const c = data as {
        enoughData?: boolean;
        splits?: Record<string, unknown>;
      };
      if (c.enoughData === false) {
        notes.push(
          "enoughData is false: not enough runs to say. Only the period counts are returned (no steps or splits).",
        );
      } else if (c.splits) {
        const byPlugin = c.splits.byPluginVersion as Split[] | undefined;
        if (!Array.isArray(byPlugin) || byPlugin.length === 0) {
          const { byPluginVersion: _omit, ...rest } = c.splits;
          compare = { ...c, splits: rest };
          notes.push(
            "No plugin-version split: no runs in either period recorded a plugin version, so it is omitted.",
          );
        }
      }
    }
    return buildEnvelope({
      data: {
        compare,
        comparison: (meta as { compare?: unknown } | null)?.compare ?? null,
      },
      asOf: ctx.now().toISOString(),
      filters: {
        ...buildFilters({ account, period, repo: args.repo }),
        ...echo(
          args,
          args.minRuns !== undefined ? { minRuns: args.minRuns } : {},
        ),
        compare: "previous",
      },
      notes,
    });
  },
});

export const adherenceSkippedTool = defineTool({
  name: "adherence_skipped",
  description:
    "The skipped required steps behind the adherence numbers: one row per skipped step (plus unmeasured steps that carry a stated reason) with command, run id, start time, repo, PR number, step, status, the stated reason (null when none was recorded) and where the reason came from. Paged with limit and offset; `total` and `nextOffset` say what remains. For a single day, set `from` and `to` to the same date. Filter by repo (one), command or agent.",
  inputSchema: z.object({
    ...accountInput,
    ...repoInput,
    ...periodInput,
    ...commandInput,
    ...agentInput,
    limit: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .optional()
      .describe("Page size (default 100, at most 1000)."),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Rows to skip (default 0); use the previous `nextOffset`."),
  }),
  readOnlyHint: true,
  exampleInput: { period: "30d", limit: 25 },
  rowFields: [
    "command",
    "runId",
    "startedAt",
    "repo",
    "prNumber",
    "stepNumber",
    "title",
    "status",
    "reason",
    "reasonSource",
  ],
  exampleQuestion: "Which required steps were skipped this month, and why?",
  handler: async (args, ctx) => {
    const { account, query } = await commonQuery(
      "adherence_skipped",
      ctx,
      args,
    );
    const period = resolvePeriod(args, ctx.now(), { allowOneDay: true });
    Object.assign(query, periodQuery(period));
    if (args.limit !== undefined) query.limit = args.limit;
    if (args.offset !== undefined) query.offset = args.offset;
    const { data } = unwrap(
      await readAdherence(ctx, "/metrics/quality/adherence/skipped", query),
    );
    const page = data as {
      rows?: unknown[];
      total?: number;
      nextOffset?: number | null;
    } | null;
    const rows = page?.rows ?? [];
    const nextOffset = page?.nextOffset ?? null;
    const moreRows = (offset: number) =>
      `More rows: call again with offset=${offset}.`;
    const env = buildEnvelope({
      data: rows,
      asOf: ctx.now().toISOString(),
      filters: {
        ...buildFilters({ account, period, repo: args.repo }),
        ...echo(args, {
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
          ...(args.offset !== undefined ? { offset: args.offset } : {}),
        }),
      },
      total: page?.total ?? null,
      nextCursor: nextOffset === null ? null : String(nextOffset),
      notes: nextOffset === null ? [] : [moreRows(nextOffset)],
    });
    // The size cap dropped rows: resume right after the last one returned.
    if (env.returned < rows.length) {
      const resume = (args.offset ?? 0) + env.returned;
      env.nextCursor = String(resume);
      env.notes = [
        ...env.notes.filter((n) => !n.startsWith("More rows:")),
        moreRows(resume),
      ];
    }
    return env;
  },
});

export const adherenceRunTool = defineTool({
  name: "adherence_run",
  description:
    "Every dev-task, review and patch run on one task or PR (`itemId`, required), oldest first, each with its required steps as ran, skipped or unmeasured and the stored reason for a skip (an unmeasured step shows the reason the run stated for it, if any). Without a period it reads the item's whole history. Optionally narrow to one command.",
  inputSchema: z.object({
    itemId: z
      .string()
      .min(1)
      .describe("Task id or PR record id, e.g. `T-1.2`."),
    ...accountInput,
    ...periodInput,
    ...commandInput,
  }),
  readOnlyHint: true,
  exampleInput: { itemId: "T-1.2" },
  rowFields: ["runId", "command", "startedAt", "pr", "state", "steps"],
  exampleQuestion: "Did the runs on task T-1.2 follow every required step?",
  handler: async (args, ctx) => {
    const account = await resolveAccount(ctx, args.account);
    const query: Record<string, QueryValue> = { itemId: args.itemId };
    if (account) query.accountId = account.id;
    if (args.command) query.command = args.command;
    // The range is optional for one item; only send one the caller asked for.
    let period: ResolvedPeriod | undefined;
    if (
      args.period !== undefined ||
      args.from !== undefined ||
      args.to !== undefined
    ) {
      period = resolvePeriod(args, ctx.now());
      Object.assign(query, periodQuery(period));
    }
    const { data } = unwrap(
      await readAdherence(ctx, "/metrics/quality/adherence/runs", query),
    );
    const runs = (data as { runs?: unknown[] } | null)?.runs ?? [];
    return buildEnvelope({
      data: runs,
      asOf: ctx.now().toISOString(),
      filters: {
        ...buildFilters({ account, period }),
        itemId: args.itemId,
        ...echo(args),
      },
      total: runs.length,
    });
  },
});
