/**
 * tools/tasks.ts
 * `tasks_list` and `task_get`: read tasks from the task store.
 *
 * Both tools only issue GETs. Every filter, including `blockedReasonCode`, is
 * forwarded to the task store's `GET /tasks` and applied there; nothing is
 * filtered here. `state=blocked` and `state=ready` ignore `status` and
 * `updatedSince` upstream, and the envelope says so when they are passed.
 */

import { z } from "zod";
import { buildEnvelope } from "../envelope.ts";
import { UpstreamError } from "../upstream/upstream-reader.ts";
import {
  accountInput,
  buildFilters,
  cursorInput,
  limitInput,
  ownerInput,
  repoInput,
  resolveAccount,
} from "./common-inputs.ts";
import { ToolInputError } from "./errors.ts";
import { defineTool, type ToolContext } from "./tool-module.ts";

/** Upstream pages followed per call before stopping with a note. */
export const MAX_PAGES = 10;
const EVENT_PAGE_SIZE = 100;

export const TASK_STATES = [
  "open",
  "in_progress",
  "ready",
  "blocked",
  "closed",
] as const;

export const TASK_STATUSES = [
  "pending",
  "in_progress",
  "pr_open",
  "approved",
  "merged",
  "done",
  "deployed",
  "released",
  "blocked",
  "cancelled",
] as const;

type Row = Record<string, unknown>;

const isRow = (v: unknown): v is Row =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const asRows = (v: unknown): Row[] => (Array.isArray(v) ? v.filter(isRow) : []);

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** The fixed fields a `tasks_list` row carries. */
export const TASK_ROW_FIELDS = [
  "id",
  "title",
  "session",
  "repo",
  "status",
  "hitl",
  "blockedReason",
  "blockedReasonCode",
  "blockedAt",
  "pr",
  "prUrl",
  "branch",
  "assignee",
  "updatedAt",
] as const;

function taskRow(t: Row): Row {
  const out: Row = {};
  for (const f of TASK_ROW_FIELDS) out[f] = t[f] ?? null;
  return out;
}

/** `me` needs a signed-in identity, which a tool context does not carry yet. */
function ownerEmail(owner: string | undefined): string | undefined {
  if (owner === undefined) return undefined;
  if (owner.toLowerCase() === "me") {
    throw new ToolInputError(
      "`owner: me` cannot be resolved here because no signed-in user is available. Pass the owner's email address instead.",
    );
  }
  return owner;
}

function ownerNote(owner: string): string {
  return `The task store could not resolve owner "${owner}", so no tasks matched the owner filter. This does not mean that owner has no tasks.`;
}

// ─── tasks_list ───────────────────────────────────────────────────────────────

const tasksListInput = z.object({
  session: z
    .string()
    .min(1)
    .optional()
    .describe("Only tasks in this session (slug)."),
  ...accountInput,
  ...repoInput,
  ...ownerInput,
  state: z
    .enum(TASK_STATES)
    .optional()
    .describe(
      "Task state group: open, in_progress, ready, blocked or closed. Omit for every task.",
    ),
  status: z
    .enum(TASK_STATUSES)
    .optional()
    .describe(
      "Exact task status, for example pr_open. Not applied by the task store when state is ready or blocked.",
    ),
  hitl: z
    .boolean()
    .optional()
    .describe("true for tasks waiting on a human, false for the rest."),
  blockedReasonCode: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Only tasks blocked with this reason code (exact match, filtered by the task store).",
    ),
  updatedSince: z
    .string()
    .min(1)
    .optional()
    .describe(
      "ISO timestamp; only tasks updated at or after it. Not applied by the task store when state is ready or blocked.",
    ),
  ...limitInput,
  ...cursorInput,
});

export const tasksList = defineTool({
  name: "tasks_list",
  description:
    "List tasks (work items) with their status, block reason and linked PR. Use it to answer what is blocked, what is in flight in a session or repo, or what changed recently. Rows carry id, title, session, repo, status, hitl, blockedReason, blockedReasonCode, blockedAt, pr, prUrl, branch, assignee and updatedAt. Follows the task store's pages itself. When a note says the result is truncated, narrow the filters or pass nextCursor.",
  inputSchema: tasksListInput,
  readOnlyHint: true,
  exampleInput: { session: "s1", state: "blocked" },
  rowFields: TASK_ROW_FIELDS,
  exampleQuestion: "Which tasks in session onboarding are blocked, and why?",
  handler: async (args, ctx) => {
    const owner = ownerEmail(args.owner);
    const account = await resolveAccount(ctx, args.account);

    if (args.updatedSince && Number.isNaN(Date.parse(args.updatedSince))) {
      throw new ToolInputError("`updatedSince` must be an ISO timestamp.");
    }

    const base: Record<string, string | number | boolean | string[]> = {};
    if (args.session) base.session = args.session;
    if (account) base.accountId = account.id;
    if (args.repo?.length) base.repo = args.repo;
    if (owner) base.owner = owner;
    if (args.state) base.state = args.state;
    if (args.hitl !== undefined) base.hitl = String(args.hitl);
    if (args.blockedReasonCode) base.blockedReasonCode = args.blockedReasonCode;
    if (args.status) base.status = args.status;
    if (args.updatedSince) base.updatedSince = args.updatedSince;

    const fetchPage = (pageCursor: string | undefined) =>
      ctx.taskStore.get("/tasks", {
        ...base,
        limit: args.limit,
        cursor: pageCursor,
      });

    const rows: Row[] = [];
    const notes: string[] = [];
    let cursor = args.cursor;
    let total: number | null = null;
    let nextCursor: string | null = null;
    let truncated = false;
    let ownerUnavailable = false;
    let pages = 0;

    while (true) {
      const body = await fetchPage(cursor);
      pages++;
      const page = isRow(body) ? body : {};
      if (page.ownerLookup === "unavailable") ownerUnavailable = true;
      if (pages === 1 && typeof page.total === "number") {
        total = page.total;
      }
      rows.push(...asRows(page.tasks));
      const next = str(page.nextCursor);
      if (next === null) {
        nextCursor = null;
        break;
      }
      cursor = next;
      nextCursor = next;
      if (rows.length >= args.limit) break;
      if (pages >= MAX_PAGES) {
        truncated = true;
        notes.push(
          `Stopped after ${MAX_PAGES} pages with ${rows.length} tasks; pass nextCursor to keep following.`,
        );
        break;
      }
    }

    if (rows.length > args.limit) {
      rows.length = args.limit;
      nextCursor = null;
      truncated = true;
      notes.push(
        `More than ${args.limit} tasks match; showing the first ${args.limit}. Narrow the filters or raise \`limit\` (at most 100) to see the rest.`,
      );
    }
    if (ownerUnavailable && owner) notes.push(ownerNote(owner));
    if (
      (args.state === "ready" || args.state === "blocked") &&
      (args.status !== undefined || args.updatedSince !== undefined)
    ) {
      notes.push(
        `The task store does not apply \`status\` or \`updatedSince\` when state is ${args.state}; those two filters were not applied.`,
      );
    }

    const env = buildEnvelope({
      data: rows.map(taskRow),
      asOf: ctx.now().toISOString(),
      total,
      nextCursor,
      notes,
      filters: {
        ...buildFilters({
          account,
          repo: args.repo,
          owner,
          limit: args.limit,
          cursor: args.cursor,
        }),
        ...(args.session !== undefined ? { session: args.session } : {}),
        ...(args.state !== undefined ? { state: args.state } : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(args.hitl !== undefined ? { hitl: args.hitl } : {}),
        ...(args.blockedReasonCode !== undefined
          ? { blockedReasonCode: args.blockedReasonCode }
          : {}),
        ...(args.updatedSince !== undefined
          ? { updatedSince: args.updatedSince }
          : {}),
      },
    });
    if (truncated) env.truncated = true;
    return env;
  },
});

// ─── task_get ─────────────────────────────────────────────────────────────────

const EVENT_FIELDS = [
  "at",
  "field",
  "oldValue",
  "newValue",
  "actor",
  "method",
] as const;
const EPISODE_FIELDS = [
  "id",
  "reasonCode",
  "reasonText",
  "resolver",
  "hitl",
  "startTime",
  "endTime",
  "endedBy",
  "durationMs",
] as const;
const PR_FIELDS = [
  "id",
  "repo",
  "prNumber",
  "state",
  "reviewState",
  "blocked",
  "blockedReason",
  "blockedReasonCode",
  "title",
  "headRef",
  "mergedAt",
] as const;

const pick = (r: Row, fields: readonly string[]): Row => {
  const out: Row = {};
  for (const f of fields) out[f] = r[f] ?? null;
  return out;
};

/** Follow `nextCursor` on a list route; stops at MAX_PAGES and reports it. */
async function pageAll(
  ctx: ToolContext,
  path: string,
  query: Record<string, string | number>,
  key: string,
): Promise<{ items: Row[]; capped: boolean }> {
  const items: Row[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const body = await ctx.taskStore.get(path, { ...query, cursor });
    const b = isRow(body) ? body : {};
    items.push(...asRows(b[key]));
    const next = str(b.nextCursor);
    if (next === null) return { items, capped: false };
    cursor = next;
  }
  return { items, capped: true };
}

export const taskGet = defineTool({
  name: "task_get",
  description:
    "Get one task by id: the task itself, its events in order (oldest first), its block episodes (when and why it was blocked, and for how long), its dependencies, what currently blocks it (blockers), and its linked PR. Use it to explain why a task is stuck or how it got to its current state.",
  inputSchema: z.object({
    id: z.string().min(1).describe("The task id."),
  }),
  readOnlyHint: true,
  exampleInput: { id: "t1" },
  exampleQuestion: "Why is task t1 blocked and since when?",
  handler: async ({ id }, ctx) => {
    const path = `/tasks/${encodeURIComponent(id)}`;
    let task: Row;
    try {
      const body = await ctx.taskStore.get(path);
      task = isRow(body) ? body : {};
    } catch (err) {
      if (err instanceof UpstreamError && err.status === 404) {
        throw new ToolInputError(
          `No task with id "${id}" was found, or it is outside your scope.`,
        );
      }
      throw err;
    }

    const notes: string[] = [];
    const repo = str(task.repo);
    const prNumber = typeof task.pr === "number" ? task.pr : null;

    const events = await pageAll(
      ctx,
      `${path}/events`,
      { limit: EVENT_PAGE_SIZE },
      "events",
    );
    if (events.capped) {
      notes.push(
        `Events stopped after ${MAX_PAGES} pages (${events.items.length} events, oldest first); later ones follow in the task store.`,
      );
    }

    // The episodes route filters by subject; it returns newest first.
    const found = await pageAll(
      ctx,
      "/block-episodes",
      { subjectKind: "task", subjectId: id, limit: 100 },
      "episodes",
    );
    const episodes = [...found.items].reverse();
    if (found.capped) {
      notes.push(
        `Block episodes stopped after ${MAX_PAGES} pages (${found.items.length} episodes); older ones follow in the task store.`,
      );
    }

    let pullRequest: Row | null = null;
    if (repo && prNumber !== null) {
      const body = await ctx.taskStore.get("/prs", {
        repo: [repo],
        prNumber,
        limit: 1,
      });
      const pr = asRows(isRow(body) ? body.prs : undefined)[0];
      if (pr) pullRequest = pick(pr, PR_FIELDS);
      else notes.push(`PR #${prNumber} is recorded on the task but not found.`);
    }

    const { blockedBy, ...rest } = task;
    return buildEnvelope({
      data: {
        task: rest,
        events: events.items.map((e) => pick(e, EVENT_FIELDS)),
        blockEpisodes: episodes.map((e) => pick(e, EPISODE_FIELDS)),
        dependencies: Array.isArray(task.dependencies) ? task.dependencies : [],
        blockers: Array.isArray(blockedBy) ? blockedBy : [],
        pullRequest,
      },
      asOf: ctx.now().toISOString(),
      filters: { id },
      notes,
    });
  },
});
