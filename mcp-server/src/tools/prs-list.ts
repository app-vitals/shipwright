/**
 * tools/prs-list.ts
 * `prs_list`: pull requests with fixed row fields, verdict outcome and missed
 * parts.
 *
 * Every filter (`verdict`, `session`, `blocked` true or false, and the rest)
 * is applied by GET /prs, newest first (`sort=desc`), projected to the row
 * fields (`fields=`). `total` is the upstream filtered count and `nextCursor`
 * is the upstream cursor. When the envelope's size cap drops rows, one more
 * upstream request for exactly the returned rows yields the cursor that
 * resumes after them.
 *
 * Note: this module takes its types from tool-module.ts (never registry.ts) so the
 * registry can import it without an import cycle.
 */

import { z } from "zod";
import { buildEnvelope } from "../envelope.ts";
import {
  accountInput,
  buildFilters,
  cursorInput,
  limitInput,
  repoInput,
  resolveAccount,
} from "./common-inputs.ts";
import type { ToolContext, ToolModule } from "./tool-module.ts";

const STATES = ["open", "merged", "closed"] as const;
const REVIEW_STATES = ["pending", "in_progress", "posted", "approved"] as const;
const ORIGINS = [
  "shipwright",
  "ci",
  "dependency_bot",
  "human",
  "unknown",
] as const;

/** Fields always returned on a row (null when unset). */
const FIXED_FIELDS = [
  "id",
  "repo",
  "prNumber",
  "title",
  "state",
  "reviewState",
  "blocked",
  "blockedReason",
  "origin",
  "authorLogin",
  "taskId",
  "prCreatedAt",
  "mergedAt",
  "verdictOutcome",
  "verdictMissedParts",
  "verdictEvaluatedAt",
] as const;

/**
 * Plugin stamp of the PR's first patch run (PullRequest.patchPluginVersion /
 * patchStampModel): returned when recorded, else omitted with a note.
 */
const EVIDENCE_FIELDS = ["patchPluginVersion", "patchStampModel"] as const;

/** Projection sent upstream so the list skips findings/events it would discard. */
const UPSTREAM_FIELDS = [...FIXED_FIELDS, ...EVIDENCE_FIELDS]
  .filter((f) => f !== "id")
  .join(",");

const inputSchema = z.object({
  ...accountInput,
  ...repoInput,
  session: z
    .string()
    .min(1)
    .optional()
    .describe("Only PRs of this session's tasks."),
  state: z.enum(STATES).optional().describe("PR state."),
  reviewState: z.enum(REVIEW_STATES).optional().describe("Review state."),
  blocked: z
    .boolean()
    .optional()
    .describe(
      "true: only blocked PRs (the PR is blocked or its linked task is). false: only PRs that are not.",
    ),
  origin: z
    .array(z.enum(ORIGINS))
    .min(1)
    .optional()
    .describe("Only PRs with one of these origins."),
  verdict: z
    .enum(["perfect", "missed"])
    .optional()
    .describe("Only PRs whose verdict outcome is this."),
  updatedSince: z
    .string()
    .refine((s) => !Number.isNaN(Date.parse(s)), "must be an ISO timestamp")
    .optional()
    .describe("Only PRs updated at or after this ISO timestamp."),
  ...limitInput,
  ...cursorInput,
});

type Args = z.output<typeof inputSchema>;
type Row = Record<string, unknown>;

// ─── Handler ─────────────────────────────────────────────────────────────────

function toRow(raw: Row): Row {
  const row: Row = {};
  for (const f of FIXED_FIELDS) {
    row[f] = raw[f] ?? (f === "verdictMissedParts" ? [] : null);
  }
  for (const f of EVIDENCE_FIELDS) if (raw[f] != null) row[f] = raw[f];
  return row;
}

async function handler(args: Args, ctx: ToolContext) {
  const account = await resolveAccount(ctx, args.account);
  const upstream = {
    accountId: account?.id,
    repo: args.repo,
    state: args.state,
    reviewState: args.reviewState,
    origin: args.origin?.join(","),
    updatedSince: args.updatedSince,
    verdict: args.verdict,
    session: args.session,
    blocked: args.blocked,
    sort: "desc",
    fields: UPSTREAM_FIELDS,
  };
  const body = (await ctx.taskStore.get("/prs", {
    ...upstream,
    limit: args.limit,
    cursor: args.cursor,
  })) as { prs?: Row[]; total?: number; nextCursor?: string | null } | null;
  const rows = body?.prs ?? [];
  const total = typeof body?.total === "number" ? body.total : null;
  const next = body?.nextCursor ?? null;

  const notes: string[] = [];
  const absent = EVIDENCE_FIELDS.filter((f) => rows.some((r) => r[f] == null));
  if (absent.length) {
    notes.push(
      `Fields not recorded by the task store for some rows are omitted: ${absent.join(", ")}.`,
    );
  }

  const data = rows.map(toRow);
  const env = buildEnvelope({
    data,
    asOf: ctx.now().toISOString(),
    total,
    nextCursor: next,
    notes,
    filters: {
      ...buildFilters({
        account,
        repo: args.repo,
        limit: args.limit,
        cursor: args.cursor,
      }),
      ...(args.session !== undefined && { session: args.session }),
      ...(args.state !== undefined && { state: args.state }),
      ...(args.reviewState !== undefined && { reviewState: args.reviewState }),
      ...(args.blocked !== undefined && { blocked: args.blocked }),
      ...(args.origin !== undefined && { origin: args.origin }),
      ...(args.verdict !== undefined && { verdict: args.verdict }),
      ...(args.updatedSince !== undefined && {
        updatedSince: args.updatedSince,
      }),
    },
  });
  // The size cap dropped rows: ask upstream for the cursor right after the
  // last row returned.
  if (env.returned < rows.length) {
    if (env.returned === 0) {
      env.nextCursor = args.cursor ?? null;
    } else {
      const resume = (await ctx.taskStore.get("/prs", {
        ...upstream,
        fields: "blocked",
        limit: env.returned,
        cursor: args.cursor,
      })) as { nextCursor?: string | null } | null;
      env.nextCursor = resume?.nextCursor ?? null;
    }
  }
  return env;
}

const tool = {
  name: "prs_list",
  description:
    "List pull requests tracked by Shipwright, newest first. Filter by account, repo, session, state, reviewState, blocked, origin, verdict (perfect or missed) and updatedSince. Each row carries the verdict outcome and which parts were missed (commits, ci, review). Use it to find missed or blocked PRs; use pr_get for one PR in depth.",
  inputSchema,
  readOnlyHint: true,
  exampleInput: { verdict: "missed" },
  rowFields: [...FIXED_FIELDS, ...EVIDENCE_FIELDS],
  exampleQuestion:
    "Which PRs in this repo missed a perfect verdict this month?",
  handler,
} satisfies ToolModule<typeof inputSchema>;

/** Typed as the registry's loose module; the handler's args are validated by `inputSchema` first. */
export const prsListTool = tool as unknown as ToolModule;
