/**
 * tools/prs-list.ts
 * `prs_list`: pull requests with fixed row fields, verdict outcome and missed
 * parts.
 *
 * GET /prs has no `verdict` or `session` filter and ignores unknown params, so
 * this tool never sends them. It pages newest first (`sort=desc`) with the
 * filters the route supports, projected to the row fields (`fields=`), applies
 * `verdict`, `session` (and `blocked: false`) on the MCP side, and lets the
 * envelope's size cap truncate with a resumable cursor.
 *
 * `blocked: false` excludes exactly the PRs upstream `blocked=true` returns
 * (the row flag OR a blocked linked task), so the two never overlap.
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
import { ToolInputError } from "./errors.ts";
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

/** Rows fetched per upstream request. */
const UPSTREAM_PAGE = 100;
/** Upstream pages one call may read while filtering MCP-side. */
const MAX_PAGES = 10;
/** Task pages read to resolve a session. */
const MAX_TASK_PAGES = 20;
/** Upstream pages read to collect the blocked PR ids for `blocked: false`. */
const MAX_BLOCKED_PAGES = 20;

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
    .describe("Only PRs of this session's tasks (filtered on the MCP side)."),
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
    .describe(
      "Only PRs whose verdict outcome is this (filtered on the MCP side).",
    ),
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

// ─── Cursor: position in the upstream paging, so MCP-side filtering and the
// size cap can resume exactly after the last returned row. ────────────────────

interface Pos {
  /** Upstream cursor of the page, null for the first page. */
  p: string | null;
  /** Rows of that page already consumed. */
  o: number;
}

function encodeCursor(pos: Pos): string {
  return Buffer.from(JSON.stringify(pos)).toString("base64url");
}

function decodeCursor(cursor: string | undefined): Pos {
  if (cursor === undefined) return { p: null, o: 0 };
  try {
    const v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      v &&
      (v.p === null || typeof v.p === "string") &&
      Number.isInteger(v.o) &&
      v.o >= 0
    ) {
      return { p: v.p, o: v.o };
    }
  } catch {
    // fall through
  }
  throw new ToolInputError(
    "Invalid cursor. Pass the nextCursor from a previous prs_list result unchanged.",
  );
}

// ─── Session join ────────────────────────────────────────────────────────────

interface SessionTasks {
  ids: Set<string>;
  /** `repo#pr` of each session task that has a PR. */
  refs: Set<string>;
}

async function sessionTasks(
  ctx: ToolContext,
  session: string,
  accountId: string | undefined,
): Promise<SessionTasks> {
  const out: SessionTasks = { ids: new Set(), refs: new Set() };
  let cursor: string | undefined;
  for (let i = 0; i < MAX_TASK_PAGES; i++) {
    const body = (await ctx.taskStore.get("/tasks", {
      session,
      accountId,
      fields: "repo,pr",
      limit: 1000,
      cursor,
    })) as {
      tasks?: { id?: string; repo?: string | null; pr?: number | null }[];
      nextCursor?: string | null;
    } | null;
    for (const t of body?.tasks ?? []) {
      if (typeof t.id === "string") out.ids.add(t.id);
      if (t.repo && typeof t.pr === "number") out.refs.add(`${t.repo}#${t.pr}`);
    }
    cursor = body?.nextCursor ?? undefined;
    if (!cursor) break;
  }
  return out;
}

// ─── Blocked set (for `blocked: false`) ────────────────────────────────────────

/**
 * Ids of the PRs upstream `blocked=true` returns for the same filters, so
 * `blocked: false` uses the same predicate (row flag OR blocked linked task).
 * `complete` is false when the page cap stopped the read early.
 */
async function blockedIds(
  ctx: ToolContext,
  upstream: Record<string, unknown>,
): Promise<{ ids: Set<string>; complete: boolean }> {
  const ids = new Set<string>();
  let cursor: string | undefined;
  for (let i = 0; i < MAX_BLOCKED_PAGES; i++) {
    const body = (await ctx.taskStore.get("/prs", {
      ...upstream,
      blocked: true,
      fields: "blocked",
      limit: 1000,
      cursor,
    })) as { prs?: Row[]; nextCursor?: string | null } | null;
    for (const p of body?.prs ?? []) {
      if (typeof p.id === "string") ids.add(p.id);
    }
    cursor = body?.nextCursor ?? undefined;
    if (!cursor) return { ids, complete: true };
  }
  return { ids, complete: false };
}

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
  const start = decodeCursor(args.cursor);
  const session = args.session
    ? await sessionTasks(ctx, args.session, account?.id)
    : undefined;

  const filters = {
    accountId: account?.id,
    repo: args.repo,
    state: args.state,
    reviewState: args.reviewState,
    origin: args.origin?.join(","),
    updatedSince: args.updatedSince,
  };
  const upstream = {
    ...filters,
    blocked: args.blocked === true ? true : undefined,
    sort: "desc",
    fields: UPSTREAM_FIELDS,
    limit: UPSTREAM_PAGE,
  };
  const blocked =
    args.blocked === false ? await blockedIds(ctx, filters) : undefined;

  const rows: Row[] = [];
  /** Cursor that resumes right after rows[i]. */
  const after: (string | null)[] = [];
  let fallbackUsed = false;
  let total: number | null = null;
  let pageCursor = start.p;
  let skip = start.o;
  let next: string | null = null;

  for (let page = 0; page < MAX_PAGES; page++) {
    const body = (await ctx.taskStore.get("/prs", {
      ...upstream,
      cursor: pageCursor ?? undefined,
    })) as { prs?: Row[]; total?: number; nextCursor?: string | null } | null;
    const prs = body?.prs ?? [];
    if (page === 0) total = body?.total ?? null;
    const nextPage = body?.nextCursor ?? null;

    for (let i = skip; i < prs.length; i++) {
      if (rows.length >= args.limit) break;
      const p = prs[i];
      const resume = () =>
        i + 1 < prs.length
          ? encodeCursor({ p: pageCursor, o: i + 1 })
          : nextPage
            ? encodeCursor({ p: nextPage, o: 0 })
            : null;
      if (args.verdict && p.verdictOutcome !== args.verdict) continue;
      if (blocked && (p.blocked === true || blocked.ids.has(p.id as string)))
        continue;
      if (session) {
        const linked =
          typeof p.taskId === "string" && session.ids.has(p.taskId);
        const byRef = session.refs.has(`${p.repo}#${p.prNumber}`);
        if (!linked && !byRef) continue;
        if (!linked) fallbackUsed = true;
      }
      rows.push(p);
      after.push(resume());
    }
    skip = 0;

    // Resume point if we stop here: after the last row examined.
    if (rows.length >= args.limit) {
      next = after[after.length - 1] ?? null;
      break;
    }
    if (!nextPage) {
      next = null;
      break;
    }
    pageCursor = nextPage;
    next = encodeCursor({ p: nextPage, o: 0 });
  }

  const notes: string[] = [];
  const filteredClientSide = args.verdict || session || args.blocked === false;
  if (filteredClientSide) {
    notes.push(
      "verdict, session and blocked=false are applied on the MCP side, so `total` is unknown.",
    );
    total = null;
  }
  if (fallbackUsed) {
    notes.push(
      "Some PRs were matched to the session by repo and PR number, falling back from the task link (the PR has no linked task id).",
    );
  }
  if (blocked && !blocked.complete) {
    notes.push(
      "Too many blocked PRs to read in full: some PRs blocked only by their linked task may still appear under blocked=false.",
    );
  }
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
  // The size cap dropped rows: resume right after the last one returned.
  if (env.returned < rows.length) {
    env.nextCursor =
      env.returned === 0 ? (args.cursor ?? null) : after[env.returned - 1];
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
