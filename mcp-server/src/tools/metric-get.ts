/**
 * tools/metric-get.ts
 * `metric_get`: read one catalog metric from its upstream route. The common
 * filters are mapped onto the query parameters the entry's route supports;
 * anything the metric does not support is an error, never ignored.
 */

import { z } from "zod";
import { catalog, type MetricEntry } from "../catalog/index.ts";
import { buildEnvelope } from "../envelope.ts";
import { type QueryValue, UpstreamError } from "../upstream/upstream-reader.ts";
import {
  accountInput,
  buildFilters,
  periodInput,
  periodQuery,
  repoInput,
  reportingMidnightUtc,
  resolveAccount,
  resolvePeriod,
} from "./common-inputs.ts";
import { ToolInputError } from "./errors.ts";
import { defineTool } from "./tool-module.ts";

export const QUALITY_OFF_MESSAGE =
  "quality metrics are switched off on this deployment";

/** The `name: a | b` option lists in an entry's `buckets`, keyed by param. */
export function bucketOptions(
  entry: MetricEntry,
): Record<string, { options: string[]; required: boolean }> {
  const out: Record<string, { options: string[]; required: boolean }> = {};
  for (const b of entry.buckets) {
    const m = /^(\w+): (.+)$/.exec(b);
    if (!m) continue;
    const required = /\(required\)/.test(m[2]);
    const options = m[2]
      .replace(/\(required\)/, "")
      .split("|")
      .map((s) => s.trim())
      .filter(Boolean);
    out[m[1]] = { options, required };
  }
  return out;
}

function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
  return dp[a.length][b.length];
}

/** The day after a YYYY-MM-DD date. */
export function nextDay(date: string): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function unknownMetric(id: string): ToolInputError {
  const lower = id.toLowerCase();
  const close = catalog
    .filter(
      (e) =>
        e.id.includes(lower) ||
        lower.includes(e.id) ||
        levenshtein(e.id, lower) <= 4,
    )
    .map((e) => e.id);
  const hint = close.length ? `Close ids: ${close.join(", ")}. ` : "";
  return new ToolInputError(
    `Unknown metric "${id}". ${hint}Valid metric ids: ${catalog.map((e) => e.id).join(", ")}. Use metrics_catalog to search.`,
  );
}

/**
 * A route with `since` but no end bound (e.g. gate-events) can only take a
 * preset window, which ends now; a custom `to` could not be honoured.
 */
function openEnded(entry: MetricEntry): boolean {
  const f = new Set(entry.filters);
  return (
    f.has("since") && !f.has("until") && !f.has("from") && !f.has("preset")
  );
}

/** Names (in tool-input terms) of the common filters this entry supports. */
function supportedInputs(entry: MetricEntry): string[] {
  const f = new Set(entry.filters);
  const out: string[] = [];
  if (f.has("itemId")) out.push("itemId");
  if (f.has("accountId")) out.push("account");
  if (f.has("repo")) out.push("repo");
  if (f.has("preset") || f.has("from") || f.has("since")) {
    out.push("period");
    if (!openEnded(entry)) out.push("from", "to");
  }
  if (f.has("compare")) out.push("compare");
  const groups = bucketOptions(entry);
  if (groups.groupBy) out.push("groupBy");
  return out;
}

function unsupported(entry: MetricEntry, bad: string[]): ToolInputError {
  const ok = supportedInputs(entry);
  return new ToolInputError(
    `Metric "${entry.id}" does not support the ${bad.join(", ")} filter. Filters it supports: ${ok.length ? ok.join(", ") : "none"}. Remove ${bad.length > 1 ? "them" : "it"} rather than expecting it to be applied.`,
  );
}

export const metricGetTool = defineTool({
  name: "metric_get",
  description:
    "Read one Shipwright metric by id (see metrics_catalog), for a period, optionally per account or repo, grouped, or compared with the previous period. Returns the upstream figures, the comparison when requested, and what the metric means. Filters the metric does not support are rejected with the list it supports.",
  inputSchema: z.object({
    metric: z
      .string()
      .min(1)
      .describe("Metric id from metrics_catalog, e.g. `perfect-pr`."),
    itemId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Task id or PR record id, for metrics about one item (those listing `itemId` in their filters, e.g. `adherence-runs`). Required by those metrics.",
      ),
    ...accountInput,
    ...repoInput,
    ...periodInput,
    groupBy: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Grouping or bucket for metrics that offer one (see `buckets` in metrics_catalog), e.g. `day` or `week`.",
      ),
    compare: z
      .enum(["previous"])
      .optional()
      .describe(
        "`previous` compares with the equal-length period immediately before.",
      ),
  }),
  readOnlyHint: true,
  exampleInput: { metric: "perfect-pr", period: "7d", compare: "previous" },
  rowFields: ["metric", "figures", "comparison"],
  exampleQuestion: "How does our perfect-PR rate this week compare with last?",
  handler: async (args, ctx) => {
    const entry = catalog.find((e) => e.id === args.metric);
    if (!entry) throw unknownMetric(args.metric);

    const f = new Set(entry.filters);
    const groups = bucketOptions(entry);
    const timeGiven =
      args.period !== undefined ||
      args.from !== undefined ||
      args.to !== undefined;
    const timeSupported = f.has("preset") || f.has("from") || f.has("since");

    const bad: string[] = [];
    if (args.itemId !== undefined && !f.has("itemId")) bad.push("itemId");
    if (args.account !== undefined && !f.has("accountId")) bad.push("account");
    if (args.repo !== undefined && !f.has("repo")) bad.push("repo");
    if (timeGiven && !timeSupported) {
      for (const k of ["period", "from", "to"] as const)
        if (args[k] !== undefined) bad.push(k);
    } else if (openEnded(entry)) {
      // `from` needs `to`, so neither half of a custom range can be applied.
      for (const k of ["from", "to"] as const)
        if (args[k] !== undefined) bad.push(k);
    }
    if (args.compare !== undefined && !f.has("compare")) bad.push("compare");
    if (args.groupBy !== undefined && !groups.groupBy) bad.push("groupBy");
    if (bad.length) throw unsupported(entry, bad);

    if (f.has("itemId") && args.itemId === undefined) {
      throw new ToolInputError(
        `Metric "${entry.id}" requires itemId (a task id or PR record id).`,
      );
    }

    // Task-store routes read a single `repo` (the first value only), so extra
    // repos would be dropped silently while `filters` still echoed them.
    if (entry.upstream === "task-store" && args.repo && args.repo.length > 1) {
      throw new ToolInputError(
        `Metric "${entry.id}" accepts one repo at a time; got ${args.repo.length}. Call metric_get once per repo.`,
      );
    }

    if (args.groupBy !== undefined) {
      const { options } = groups.groupBy;
      if (!options.includes(args.groupBy)) {
        throw new ToolInputError(
          `groupBy "${args.groupBy}" is not supported by metric "${entry.id}". Supported groupBy values: ${options.join(", ")}.`,
        );
      }
    } else if (groups.groupBy?.required) {
      throw new ToolInputError(
        `Metric "${entry.id}" requires groupBy. Supported groupBy values: ${groups.groupBy.options.join(", ")}.`,
      );
    }

    const account = await resolveAccount(ctx, args.account);
    const query: Record<string, QueryValue> = {};
    if (args.itemId) query.itemId = args.itemId;
    if (account) query.accountId = account.id;
    if (args.repo) query.repo = args.repo;
    if (args.compare) query.compare = args.compare;
    if (args.groupBy) query.groupBy = args.groupBy;

    // Item-scoped metrics (adherence-runs) read the item's whole history when
    // no range is sent, so only apply a period the caller actually asked for.
    const rangeOptional = f.has("itemId");
    let period: ReturnType<typeof resolvePeriod> | undefined;
    if (timeSupported && (timeGiven || !rangeOptional)) {
      period = resolvePeriod(args, ctx.now());
      // Task-store routes read bare dates as UTC midnight and treat
      // `to`/`until` as exclusive, so send the reporting-zone midnight of the
      // first day and of the day after the inclusive last day as instants.
      // Metrics routes take reporting-zone dates, `to` inclusive.
      const taskStore = entry.upstream === "task-store";
      const start = taskStore ? reportingMidnightUtc(period.from) : period.from;
      const end = taskStore
        ? reportingMidnightUtc(nextDay(period.to))
        : period.to;
      if (f.has("preset") || f.has("from")) {
        const pq = periodQuery(period);
        if ("preset" in pq && !f.has("preset")) {
          query.from = start;
          query.to = end;
        } else if ("from" in pq && !f.has("from")) {
          throw unsupported(entry, ["from", "to"]);
        } else if ("from" in pq) {
          query.from = start;
          query.to = end;
        } else {
          Object.assign(query, pq);
        }
      } else {
        query.since = start;
        if (f.has("until")) query.until = end;
      }
    }

    const reader =
      entry.upstream === "task-store" ? ctx.taskStore : ctx.metrics;
    let body: unknown;
    try {
      body = await reader.get(entry.route, query);
    } catch (err) {
      if (
        err instanceof UpstreamError &&
        err.status === 404 &&
        (entry.dependencies.includes("quality tab enabled") ||
          // The metrics service 404s every /metrics/quality route while the
          // Quality tab is off, including quality-status itself.
          (entry.upstream === "metrics" &&
            entry.route.startsWith("/metrics/quality")))
      ) {
        throw new ToolInputError(QUALITY_OFF_MESSAGE);
      }
      throw err;
    }

    const meta = (body as { meta?: { compare?: unknown } } | null)?.meta;
    return buildEnvelope({
      data: {
        metric: {
          id: entry.id,
          title: entry.title,
          meaning: entry.meaning,
          unit: entry.unit,
        },
        figures: body,
        comparison: meta?.compare ?? null,
      },
      asOf: ctx.now().toISOString(),
      filters: {
        ...buildFilters({ account, period, repo: args.repo }),
        ...(args.itemId ? { itemId: args.itemId } : {}),
        ...(args.groupBy ? { groupBy: args.groupBy } : {}),
        ...(args.compare ? { compare: args.compare } : {}),
      },
    });
  },
});
