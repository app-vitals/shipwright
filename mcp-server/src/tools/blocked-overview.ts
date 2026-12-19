/**
 * tools/blocked-overview.ts
 * `blocked_overview`: blocked tasks and PRs grouped by reason code, session and
 * repo (oldest block first), plus the block-episode summary for the period.
 *
 * Reads three upstream routes, all GET: `/tasks?state=blocked` (one unpaged
 * response), `/prs?blocked=true` (paged; this tool follows the pages up to
 * MAX_PAGES and says so when capped) and `/block-episodes/summary` (one call
 * per repo, since the route takes a single repo). The PR list has no session
 * filter, so `session` is applied here from the session's task refs.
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
import { defineTool, type ToolContext } from "./tool-module.ts";

/** Upstream pages followed per list before stopping with a note. */
export const MAX_PAGES = 10;
const PR_PAGE = 100;
const NO_CODE = "(none)";
const NO_SESSION = "(no session)";

type Row = Record<string, unknown>;
const isRow = (v: unknown): v is Row =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const asRows = (v: unknown): Row[] => (Array.isArray(v) ? v.filter(isRow) : []);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

const TASK_FIELDS = [
  "id",
  "title",
  "session",
  "repo",
  "blockedReason",
  "blockedReasonCode",
  "blockedAt",
  "hitl",
  "pr",
] as const;
const PR_FIELDS = [
  "id",
  "repo",
  "prNumber",
  "title",
  "blockedReason",
  "blockedReasonCode",
  "blockedAt",
  "taskId",
] as const;

const pick = (r: Row, fields: readonly string[]): Row => {
  const out: Row = {};
  for (const f of fields) out[f] = r[f] ?? null;
  return out;
};

const time = (v: unknown): number => {
  const t = Date.parse(str(v) ?? "");
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
};

/** Oldest block first; rows with no `blockedAt` last. */
const oldestFirst = (a: Row, b: Row): number =>
  time(a.blockedAt) - time(b.blockedAt);

interface Group {
  key: string;
  count: number;
  tasks: number;
  prs: number;
  oldestBlockedAt: string | null;
}

/** Group items by `keyOf`, groups ordered by their oldest block. */
function groupBy(
  items: { kind: "task" | "pr"; row: Row }[],
  keyOf: (i: { kind: "task" | "pr"; row: Row }) => string,
): Group[] {
  const groups = new Map<string, Group>();
  for (const i of items) {
    const key = keyOf(i);
    let g = groups.get(key);
    if (!g) {
      g = { key, count: 0, tasks: 0, prs: 0, oldestBlockedAt: null };
      groups.set(key, g);
    }
    g.count++;
    if (i.kind === "task") g.tasks++;
    else g.prs++;
    const at = str(i.row.blockedAt);
    if (
      at &&
      (g.oldestBlockedAt === null || time(at) < time(g.oldestBlockedAt))
    ) {
      g.oldestBlockedAt = at;
    }
  }
  return [...groups.values()].sort(
    (a, b) =>
      time(a.oldestBlockedAt) - time(b.oldestBlockedAt) ||
      a.key.localeCompare(b.key),
  );
}

async function pagePrs(
  ctx: ToolContext,
  query: Record<string, string | number | boolean | string[] | undefined>,
): Promise<{ prs: Row[]; capped: boolean }> {
  const prs: Row[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const body = await ctx.taskStore.get("/prs", { ...query, cursor });
    const b = isRow(body) ? body : {};
    prs.push(...asRows(b.prs));
    const next = str(b.nextCursor);
    if (next === null) return { prs, capped: false };
    cursor = next;
  }
  return { prs, capped: true };
}

/** `repo#pr` refs and ids of a session's tasks, for the MCP-side session filter. */
async function sessionRefs(
  ctx: ToolContext,
  session: string,
  accountId: string | undefined,
): Promise<{ refs: Set<string>; ids: Set<string>; capped: boolean }> {
  const refs = new Set<string>();
  const ids = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const body = await ctx.taskStore.get("/tasks", {
      session,
      accountId,
      fields: "repo,pr",
      limit: 1000,
      cursor,
    });
    const b = isRow(body) ? body : {};
    for (const t of asRows(b.tasks)) {
      if (typeof t.id === "string") ids.add(t.id);
      if (t.repo && typeof t.pr === "number") refs.add(`${t.repo}#${t.pr}`);
    }
    const next = str(b.nextCursor);
    if (next === null) return { refs, ids, capped: false };
    cursor = next;
  }
  return { refs, ids, capped: true };
}

const inputSchema = z.object({
  ...accountInput,
  ...repoInput,
  owner: z
    .string()
    .min(1)
    .optional()
    .describe(
      "A task owner's email address, or `me`. Applies to tasks only, not PRs.",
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
    'What is blocked right now and why: blocked tasks and PRs grouped by reason code, by session and by repo, oldest block first, plus the block-episode summary (episodes and time blocked by reason code and resolver) for the period (default 30d). Follows the task store\'s pages itself up to a cap and says so in a note when capped. `owner` applies to tasks only. Use it for "what is stuck and for how long"; use tasks_list or prs_list for the rows in full.',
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

    // Blocked tasks: one unpaged response.
    const taskBody = await ctx.taskStore.get("/tasks", {
      state: "blocked",
      accountId: account?.id,
      repo: args.repo,
      session: args.session,
      owner,
    });
    const tb = isRow(taskBody) ? taskBody : {};
    const tasks = asRows(tb.tasks).filter(
      (t) => t.status === "blocked" || t.status === undefined,
    );
    if (tb.ownerLookup === "unavailable" && owner) {
      notes.push(
        `The task store could not resolve owner "${owner}", so no tasks matched the owner filter. This does not mean that owner has no tasks.`,
      );
    }

    // Blocked PRs.
    const found = await pagePrs(ctx, {
      blocked: true,
      accountId: account?.id,
      repo: args.repo,
      sort: "asc",
      limit: PR_PAGE,
    });
    let prs = found.prs;
    if (found.capped) {
      truncated = true;
      notes.push(
        `Stopped reading blocked PRs after ${MAX_PAGES} pages (${prs.length} PRs); more exist, so PR counts are a lower bound. Narrow with repo or session.`,
      );
    }
    if (args.session) {
      const s = await sessionRefs(ctx, args.session, account?.id);
      if (s.capped) {
        truncated = true;
        notes.push(
          `Stopped reading the session's tasks after ${MAX_PAGES} pages, so some of its PRs may be missing.`,
        );
      }
      prs = prs.filter(
        (p) =>
          (typeof p.taskId === "string" && s.ids.has(p.taskId)) ||
          s.refs.has(`${p.repo}#${p.prNumber}`),
      );
    }
    if (args.owner !== undefined) {
      notes.push(
        "`owner` was applied to tasks only; PRs are not filtered by owner.",
      );
    }

    // Episode summary: the route takes one repo, so one call per repo.
    const window = {
      from: `${period.from}T00:00:00.000Z`,
      to: `${period.to}T23:59:59.999Z`,
    };
    const repos: (string | undefined)[] = args.repo?.length
      ? args.repo
      : [undefined];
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

    const items = [
      ...tasks.sort(oldestFirst).map((row) => ({ kind: "task" as const, row })),
      ...prs.sort(oldestFirst).map((row) => ({ kind: "pr" as const, row })),
    ];
    const sessionOf = (i: { kind: "task" | "pr"; row: Row }) =>
      i.kind === "task" ? (str(i.row.session) ?? NO_SESSION) : NO_SESSION;

    const env = buildEnvelope({
      data: {
        totals: { tasks: tasks.length, prs: prs.length },
        byReasonCode: groupBy(
          items,
          (i) => str(i.row.blockedReasonCode) ?? NO_CODE,
        ),
        bySession: groupBy(items, sessionOf),
        byRepo: groupBy(items, (i) => str(i.row.repo) ?? "(no repo)"),
        tasks: tasks.map((t) => pick(t, TASK_FIELDS)),
        prs: prs.sort(oldestFirst).map((p) => pick(p, PR_FIELDS)),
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
