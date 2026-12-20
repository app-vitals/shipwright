/**
 * tools/review-findings-tool.ts
 * `review_findings`: grouped counts of review findings, plus an optional paged
 * list of the findings behind one group.
 *
 * Severity, category and reviewer were recorded only from some date on; older
 * rows come back as the group `not recorded`. When such rows fall in the
 * requested range the result says from which date severity is recorded.
 */

import { z } from "zod";
import { buildEnvelope } from "../envelope.ts";
import {
  accountInput,
  buildFilters,
  cursorInput,
  limitInput,
  periodInput,
  REPORTING_TZ,
  rejectUnsupported,
  repoInput,
  resolveAccount,
  resolvePeriod,
} from "./common-inputs.ts";
import { ToolInputError } from "./errors.ts";
import { defineTool, type ToolContext } from "./tool-module.ts";

const NOT_RECORDED = "not recorded";
const DIMENSIONS = [
  "severity",
  "category",
  "reviewer",
  "verification",
  "repo",
] as const;
type Dimension = (typeof DIMENSIONS)[number];
/** Upstream pages examined per call when looking for a group's findings. */
const MAX_PAGES = 5;

interface Group {
  key: Partial<Record<Dimension, string>>;
  bucket?: string;
  count: number;
}
interface Summary {
  groups?: Group[];
  total?: number;
}
interface Finding {
  id: string;
  title: string;
  file: string | null;
  line: number | null;
  repo: string;
  prRecordId: string;
  reviewers: string[];
  severity: string | null;
  category: string | null;
  verification: string;
  posted: boolean;
  outcome: string;
  createdAt: string;
}

/** The instant (UTC) at which `date` (YYYY-MM-DD) starts in the reporting zone. */
function startOfReportingDay(date: string): Date {
  const guess = new Date(`${date}T00:00:00Z`);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: REPORTING_TZ,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(guess);
  const p = (t: string) => Number(parts.find((x) => x.type === t)?.value);
  const asLocal = Date.UTC(
    p("year"),
    p("month") - 1,
    p("day"),
    p("hour"),
    p("minute"),
  );
  const offset = asLocal - guess.getTime();
  const result = new Date(guess.getTime() - offset);
  return result;
}

function nextDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function groupValues(f: Finding, dim: Dimension): string[] {
  switch (dim) {
    case "severity":
      return [f.severity ?? NOT_RECORDED];
    case "category":
      return [f.category ?? NOT_RECORDED];
    case "repo":
      return [f.repo];
    case "reviewer":
      return f.reviewers.length ? f.reviewers : [NOT_RECORDED];
    case "verification":
      if (f.posted) return ["posted"];
      if (f.verification === "dropped") return ["dropped"];
      if (f.verification === "verified") return ["verified, not posted"];
      return ["unverified"];
  }
}

async function recordedSince(
  ctx: ToolContext,
  repo: string | undefined,
  accountId: string | undefined,
  from: string,
  to: string,
): Promise<string | undefined> {
  const body = (await ctx.taskStore.get("/review-findings/summary", {
    groupBy: "severity",
    bucket: "day",
    repo,
    accountId,
  })) as Summary | null;
  const groups = body?.groups ?? [];
  const recorded = groups
    .filter((g) => g.key.severity !== NOT_RECORDED && g.bucket)
    .map((g) => g.bucket as string)
    .sort();
  const first = recorded[0];
  const olderInRange = groups.some(
    (g) =>
      g.key.severity === NOT_RECORDED &&
      g.bucket !== undefined &&
      g.bucket >= from &&
      g.bucket <= to &&
      (first === undefined || g.bucket < first),
  );
  if (!olderInRange) return undefined;
  return first === undefined
    ? "Severity has not been recorded for any finding yet: severity, category and reviewer figures are all `not recorded` for this range."
    : `Severity is recorded from ${first} (UTC day) onward; findings before that date count as \`not recorded\`.`;
}

export const reviewFindingsTool = defineTool({
  name: "review_findings",
  description:
    "Counts of review findings grouped by severity, category, reviewer, verification or repo (default severity), optionally per day or week, for a period. Findings from before severity/category/reviewer were recorded appear as the group `not recorded`, and a note names the first date severity is recorded when such findings fall in the range. Set `listGroup` to a value of the (single) groupBy dimension to also page through the findings in that group (title, file, PR, reviewers, severity, category, outcome). Use for questions like which kinds of problems reviewers find and how many are fixed.",
  inputSchema: z.object({
    ...accountInput,
    ...repoInput,
    ...periodInput,
    groupBy: z
      .enum(DIMENSIONS)
      .default("severity")
      .describe("Dimension to count by (default severity)."),
    bucket: z
      .enum(["day", "week"])
      .optional()
      .describe("Also split the counts per day or ISO week (UTC)."),
    listGroup: z
      .string()
      .min(1)
      .optional()
      .describe(
        "A group value of `groupBy` (for example `important`, or `not recorded`): also list the findings in it, oldest first.",
      ),
    ...limitInput,
    ...cursorInput,
  }),
  readOnlyHint: true,
  exampleQuestion:
    "How many review findings were there by severity this month?",
  exampleInput: { period: "30d" },
  rowFields: [
    "summary.groups[].key",
    "summary.groups[].bucket",
    "summary.groups[].count",
    "summary.total",
    "findings[].title",
    "findings[].file",
    "findings[].pr",
    "findings[].reviewers",
    "findings[].severity",
    "findings[].category",
    "findings[].outcome",
  ],
  handler: async (args, ctx) => {
    rejectUnsupported("review_findings", args, [
      "account",
      "repo",
      "period",
      "limit",
      "cursor",
    ]);
    if (args.repo && args.repo.length > 1) {
      throw new ToolInputError(
        "review_findings accepts one repo at a time; call it once per repo.",
      );
    }
    if (args.cursor !== undefined && args.listGroup === undefined) {
      throw new ToolInputError(
        "`cursor` only applies together with `listGroup`.",
      );
    }
    const [account, period] = [
      await resolveAccount(ctx, args.account),
      resolvePeriod(args, ctx.now()),
    ];
    const repo = args.repo?.[0];
    const accountId = account?.id;
    const window = {
      from: startOfReportingDay(period.from).toISOString(),
      to: startOfReportingDay(nextDay(period.to)).toISOString(),
    };

    const summary = (await ctx.taskStore.get("/review-findings/summary", {
      groupBy: args.groupBy,
      bucket: args.bucket,
      repo,
      accountId,
      ...window,
    })) as Summary | null;

    const notes: string[] = [];
    const note = await recordedSince(
      ctx,
      repo,
      accountId,
      period.from,
      period.to,
    );
    if (note) notes.push(note);

    let findings: ReturnType<typeof toRow>[] | undefined;
    let nextCursor: string | null = null;
    if (args.listGroup !== undefined) {
      let cursor = args.cursor;
      findings = [];
      for (let page = 0; page < MAX_PAGES; page++) {
        const body = (await ctx.taskStore.get("/review-findings", {
          repo,
          accountId,
          ...window,
          limit: args.limit,
          cursor,
        })) as { findings?: Finding[]; nextCursor?: string | null } | null;
        const hits = (body?.findings ?? []).filter((f) =>
          groupValues(f, args.groupBy).includes(args.listGroup as string),
        );
        cursor = body?.nextCursor ?? undefined;
        if (hits.length > 0) {
          findings = hits.map(toRow);
          break;
        }
        if (!cursor) break;
      }
      nextCursor = cursor ?? null;
      if (findings.length === 0 && nextCursor) {
        notes.push(
          "No findings in that group in the pages examined; pass nextCursor to continue.",
        );
      }
    }

    return buildEnvelope({
      data: {
        summary: {
          groupBy: args.groupBy,
          bucket: args.bucket ?? null,
          groups: summary?.groups ?? [],
          total: summary?.total ?? 0,
        },
        ...(findings ? { findings } : {}),
      },
      filters: {
        ...buildFilters({
          account,
          period,
          repo: args.repo,
          limit: findings ? args.limit : undefined,
          cursor: args.cursor,
        }),
        groupBy: args.groupBy,
        ...(args.bucket ? { bucket: args.bucket } : {}),
        ...(args.listGroup !== undefined ? { listGroup: args.listGroup } : {}),
      },
      asOf: ctx.now().toISOString(),
      total: summary?.total ?? 0,
      nextCursor,
      notes,
    });
  },
});

function toRow(f: Finding) {
  return {
    title: f.title,
    file: f.file,
    line: f.line,
    repo: f.repo,
    pr: f.prRecordId,
    reviewers: f.reviewers,
    severity: f.severity ?? NOT_RECORDED,
    category: f.category ?? NOT_RECORDED,
    outcome: f.outcome,
    createdAt: f.createdAt,
  };
}
