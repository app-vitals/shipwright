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
 *
 * PR rows are normalised before grouping. A PR blocked on its own takes its
 * block time from its open `/block-episodes` row (`PullRequest.blockedAt` is
 * only written by the skip auto-block and never cleared). `/prs?blocked=true`
 * also returns PRs blocked only through a linked blocked task: those are
 * dropped when the task is already listed, and otherwise take the task's
 * reason code and block time. A PR's session is its linked task's session.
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
const EPISODE_PAGE = 500;
/** Per-PR linked-task lookups made before stopping with a note. */
export const MAX_TASK_LOOKUPS = 50;
const LINK_FIELDS = "repo,pr,session,status,blockedReasonCode,blockedAt";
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
  "status",
  "blockedReason",
  "blockedReasonCode",
  "blockedAt",
  "blockedBy",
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

/** Tasks indexed by id and by `repo#pr`, to resolve a PR's linked task. */
class TaskIndex {
  readonly byId = new Map<string, Row>();
  readonly byRef = new Map<string, Row>();
  add(t: Row): void {
    if (typeof t.id === "string" && !this.byId.has(t.id))
      this.byId.set(t.id, t);
    if (typeof t.repo === "string" && typeof t.pr === "number") {
      const ref = `${t.repo}#${t.pr}`;
      // A blocked task wins the ref: it is the one that blocks the PR.
      const prev = this.byRef.get(ref);
      if (!prev || (prev.status !== "blocked" && t.status === "blocked")) {
        this.byRef.set(ref, t);
      }
    }
  }
  /** The PR's task: its `taskId` first, then `repo#pr`. */
  linkOf(p: Row): Row | null {
    const byId = typeof p.taskId === "string" ? this.byId.get(p.taskId) : null;
    return byId ?? this.byRef.get(`${p.repo}#${p.prNumber}`) ?? null;
  }
}

/** A session's tasks (link fields only), for the MCP-side session filter. */
async function sessionTasks(
  ctx: ToolContext,
  session: string,
  accountId: string | undefined,
): Promise<{ tasks: Row[]; capped: boolean }> {
  const tasks: Row[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const body = await ctx.taskStore.get("/tasks", {
      session,
      accountId,
      fields: LINK_FIELDS,
      limit: 1000,
      cursor,
    });
    const b = isRow(body) ? body : {};
    tasks.push(...asRows(b.tasks));
    const next = str(b.nextCursor);
    if (next === null) return { tasks, capped: false };
    cursor = next;
  }
  return { tasks, capped: true };
}

/** Open PR block episodes by PR record id, one scan per repo. */
async function openPrEpisodes(
  ctx: ToolContext,
  repos: (string | undefined)[],
  accountId: string | undefined,
): Promise<{ byPr: Map<string, Row>; capped: boolean }> {
  const byPr = new Map<string, Row>();
  let capped = false;
  for (const repo of repos) {
    let cursor: string | undefined;
    let done = false;
    for (let page = 0; page < MAX_PAGES && !done; page++) {
      const body = await ctx.taskStore.get("/block-episodes", {
        state: "open",
        repo,
        accountId,
        limit: EPISODE_PAGE,
        cursor,
      });
      const b = isRow(body) ? body : {};
      for (const e of asRows(b.episodes)) {
        if (e.subjectKind !== "pull_request") continue;
        if (typeof e.subjectId === "string" && !byPr.has(e.subjectId)) {
          byPr.set(e.subjectId, e);
        }
      }
      const next = str(b.nextCursor);
      if (next === null) done = true;
      else cursor = next;
    }
    if (!done) capped = true;
  }
  return { byPr, capped };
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

    // Blocked tasks: one unpaged response. Kept as returned, so it matches
    // tasks_list state=blocked: status `blocked`, plus open tasks with a
    // non-empty `blockedBy` (HITL or dependency-blocked).
    const taskBody = await ctx.taskStore.get("/tasks", {
      state: "blocked",
      accountId: account?.id,
      repo: args.repo,
      session: args.session,
      owner,
    });
    const tb = isRow(taskBody) ? taskBody : {};
    const tasks = asRows(tb.tasks);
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
    const index = new TaskIndex();
    const listed = new Set<string>();
    for (const t of tasks) {
      index.add(t);
      if (typeof t.id === "string") listed.add(t.id);
    }
    if (args.session) {
      const s = await sessionTasks(ctx, args.session, account?.id);
      if (s.capped) {
        truncated = true;
        notes.push(
          `Stopped reading the session's tasks after ${MAX_PAGES} pages, so some of its PRs may be missing.`,
        );
      }
      const own = new TaskIndex();
      for (const t of s.tasks) {
        own.add(t);
        index.add(t);
      }
      prs = prs.filter((p) => own.linkOf(p) !== null);
    } else {
      // Look up the linked task of each PR not matched yet, for its session
      // (and, for task-blocked PRs, its reason code and block time).
      const unmatched = prs.filter((p) => index.linkOf(p) === null);
      const lookups = unmatched.slice(0, MAX_TASK_LOOKUPS);
      const found = await Promise.all(
        lookups.map((p) =>
          typeof p.repo === "string" && typeof p.prNumber === "number"
            ? ctx.taskStore.get("/tasks", {
                repo: p.repo,
                pr: p.prNumber,
                accountId: account?.id,
                fields: LINK_FIELDS,
                limit: 100,
              })
            : Promise.resolve(null),
        ),
      );
      for (const body of found) {
        for (const t of asRows(isRow(body) ? body.tasks : undefined)) {
          index.add(t);
        }
      }
      if (unmatched.length > lookups.length) {
        truncated = true;
        notes.push(
          `Looked up the linked task of ${MAX_TASK_LOOKUPS} PRs only; ${unmatched.length - lookups.length} more are grouped under "${NO_SESSION}". Narrow with repo or session.`,
        );
      }
    }
    if (args.owner !== undefined) {
      notes.push(
        "`owner` was applied to tasks only; PRs are not filtered by owner.",
      );
    }

    const repos: (string | undefined)[] = args.repo?.length
      ? args.repo
      : [undefined];

    // A PR blocked on its own dates from its open block episode.
    const ownBlocked = (p: Row) => p.blocked !== false;
    const episodes = prs.some(ownBlocked)
      ? await openPrEpisodes(ctx, repos, account?.id)
      : { byPr: new Map<string, Row>(), capped: false };
    if (episodes.capped) {
      truncated = true;
      notes.push(
        `Stopped reading open block episodes after ${MAX_PAGES} pages, so some PR block times fall back to the PR record.`,
      );
    }

    let viaListedTask = 0;
    let staleTimes = 0;
    const prRows: Row[] = [];
    for (const p of prs) {
      const link = index.linkOf(p);
      const session = args.session ?? str(link?.session) ?? NO_SESSION;
      const row: Row = { ...pick(p, PR_FIELDS), session };
      if (ownBlocked(p)) {
        const ep = typeof p.id === "string" ? episodes.byPr.get(p.id) : null;
        if (!ep) staleTimes++;
        row.blockedAt = str(ep?.startTime) ?? row.blockedAt;
        row.blockedReasonCode =
          row.blockedReasonCode ?? str(ep?.reasonCode) ?? null;
        row.blockedVia = "pr";
      } else {
        if (link && typeof link.id === "string" && listed.has(link.id)) {
          viaListedTask++;
          continue;
        }
        row.blockedAt = link?.blockedAt ?? null;
        row.blockedReasonCode = link?.blockedReasonCode ?? null;
        row.blockedVia = "task";
      }
      prRows.push(row);
    }
    prs = prRows;
    if (viaListedTask > 0) {
      notes.push(
        `${viaListedTask} PR(s) blocked only through a linked task already listed are counted once, under the task.`,
      );
    }
    if (staleTimes > 0) {
      notes.push(
        `${staleTimes} blocked PR(s) have no open block episode, so their block time is the PR record's blockedAt, which can be stale or missing.`,
      );
    }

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

    const items = [
      ...tasks.sort(oldestFirst).map((row) => ({ kind: "task" as const, row })),
      ...prs.sort(oldestFirst).map((row) => ({ kind: "pr" as const, row })),
    ];
    const sessionOf = (i: { kind: "task" | "pr"; row: Row }) =>
      str(i.row.session) ?? NO_SESSION;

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
