/**
 * tools/sessions.ts
 * `sessions_list` and `session_get`: read-only views of task-store sessions.
 *
 * Modules import the registry types only (never its runtime), because the
 * registry imports this file.
 */

import { z } from "zod";
import { buildEnvelope } from "../envelope.ts";
import { UpstreamError } from "../upstream/upstream-reader.ts";
import {
  type Account,
  accountInput,
  buildFilters,
  cursorInput,
  limitInput,
  listAccounts,
  ownerInput,
  repoInput,
  resolveAccount,
  resolveOwner,
} from "./common-inputs.ts";
import { ToolInputError } from "./errors.ts";
import type { ToolContext, ToolModule } from "./tool-module.ts";

type Row = Record<string, unknown>;

const COUNTED_STATES = ["waiting", "active", "closed"] as const;
/** One upstream page of unfinished tasks and of PR detail (the routes' caps). */
const TASK_PAGE_LIMIT = 1000;
const PR_PAGE_LIMIT = 100;

const asRows = (v: unknown): Row[] => (Array.isArray(v) ? (v as Row[]) : []);
const asNum = (v: unknown): number => (typeof v === "number" ? v : 0);

/** Account id to {id, name}; falls back to the id as the name when unknown. */
async function accountNames(
  ctx: ToolContext,
  notes: string[],
): Promise<Map<string, Account>> {
  try {
    return new Map((await listAccounts(ctx)).map((a) => [a.id, a]));
  } catch {
    notes.push(
      "Account names were unavailable, so accounts show their id as the name.",
    );
    return new Map();
  }
}

const labelAccount = (names: Map<string, Account>, id: unknown): Account => {
  const key = typeof id === "string" ? id : "";
  return names.get(key) ?? { id: key, name: key };
};

// ─── sessions_list ────────────────────────────────────────────────────────────

const SESSION_ROW_FIELDS = [
  "slug",
  "title",
  "account",
  "state",
  "waitingSince",
  "lastActivityAt",
  "counts",
  "repos",
  "waitingTasks",
] as const;

const listSchema = z.object({
  ...accountInput,
  ...repoInput,
  ...ownerInput,
  state: z
    .enum(["waiting", "active", "closed", "all"])
    .optional()
    .describe(
      "waiting (needs a human or is blocked), active, closed, or all (includes archived). Omit for open sessions.",
    ),
  q: z
    .string()
    .min(1)
    .optional()
    .describe("Case-insensitive substring of the session slug or title."),
  ...limitInput,
  ...cursorInput,
});

export const sessionsList: ToolModule<typeof listSchema> = {
  name: "sessions_list",
  description:
    "List sessions (a planned body of work and its tasks), most recently active first. Use it to see what is in flight, which sessions are waiting on someone, or to find a session slug. The result opens with a count of sessions per state (waiting, active, closed) for the same filters, then one row per session. A waiting task is `hitl` (needs a human), `blocked`, or `pr_blocked`. Filter by account, repo, owner (an email, or `me`), state or text.",
  inputSchema: listSchema,
  readOnlyHint: true,
  exampleInput: { state: "waiting" },
  rowFields: SESSION_ROW_FIELDS,
  exampleQuestion: "Which sessions are waiting on someone right now?",
  handler: async (args, ctx) => {
    const account = await resolveAccount(ctx, args.account);
    const owner = resolveOwner(ctx, args.owner);
    const notes: string[] = [];

    const base = {
      accountId: account?.id,
      repo: args.repo,
      owner,
      q: args.q,
    };
    const [page, ...counted] = await Promise.all([
      ctx.taskStore.get("/sessions", {
        ...base,
        state: args.state,
        limit: args.limit,
        cursor: args.cursor,
      }) as Promise<Row | null>,
      ...COUNTED_STATES.map(
        (state) =>
          ctx.taskStore.get("/sessions", {
            ...base,
            state,
            limit: 1,
          }) as Promise<Row | null>,
      ),
    ]);

    const unavailable = [page, ...counted].some(
      (r) => r?.ownerLookup === "unavailable",
    );
    if (unavailable) {
      notes.push(
        "The owner could not be resolved, so the store matched no sessions. The empty list and zero counts are not a real answer: this owner may still have sessions.",
      );
    }

    const names = await accountNames(ctx, notes);
    const rows = asRows(page?.sessions).map((s) => ({
      slug: s.slug,
      title: s.title ?? null,
      account: labelAccount(names, s.accountId),
      state: s.state,
      waitingSince: s.waitingSince ?? null,
      lastActivityAt: s.lastActivityAt ?? null,
      counts: s.counts,
      repos: s.repos ?? [],
      waitingTasks: s.waitingTasks ?? [],
    }));

    const env = buildEnvelope({
      data: rows,
      asOf: ctx.now().toISOString(),
      total: typeof page?.total === "number" ? page.total : null,
      nextCursor: typeof page?.nextCursor === "string" ? page.nextCursor : null,
      notes,
      filters: {
        ...buildFilters({
          account,
          repo: args.repo,
          owner,
          limit: args.limit,
          cursor: args.cursor,
        }),
        ...(args.state ? { state: args.state } : {}),
        ...(args.q ? { q: args.q } : {}),
      },
    });
    const countsByState = Object.fromEntries(
      COUNTED_STATES.map((state, i) => [state, asNum(counted[i]?.total)]),
    );
    return { counts: countsByState, ...env };
  },
};

// ─── session_get ──────────────────────────────────────────────────────────────

const getSchema = z.object({
  slug: z.string().min(1).describe("The session slug."),
  ...accountInput,
});

const TASK_FIELDS = [
  "title",
  "status",
  "kind",
  "assignee",
  "hitl",
  "repo",
  "pr",
  "prUrl",
  "blockedAt",
  "blockedReason",
  "blockedReasonCode",
  "blockedBy",
  "blockState",
].join(",");

function taskView(t: Row): Row {
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    assignee: t.assignee ?? null,
    hitl: t.hitl ?? false,
    repo: t.repo ?? null,
    blockedReason: t.blockedReason ?? null,
    blockedReasonCode: t.blockedReasonCode ?? null,
    blockedAt: t.blockedAt ?? null,
    blockedBy: t.blockedBy ?? [],
    blockState: t.blockState ?? null,
    pr: t.pr ?? null,
    prUrl: t.prUrl ?? null,
  };
}

/** One page of the session's unfinished tasks; a note says when there is more. */
async function fetchOpenTasks(
  ctx: ToolContext,
  slug: string,
  accountId: string | undefined,
  notes: string[],
): Promise<Row[]> {
  const body = (await ctx.taskStore.get("/tasks", {
    session: slug,
    accountId,
    state: "open",
    fields: TASK_FIELDS,
    limit: TASK_PAGE_LIMIT,
  })) as Row | null;
  if (typeof body?.nextCursor === "string") {
    notes.push(
      `Only the first ${TASK_PAGE_LIMIT} unfinished tasks are listed; use tasks_list with this session for the rest.`,
    );
  }
  return asRows(body?.tasks);
}

/**
 * PR rows: the verdict fields come from the session read (`session.prs`);
 * review state and block detail come from one `/prs` page, joined by repo and
 * number.
 */
async function sessionPrs(
  ctx: ToolContext,
  session: Row,
  slug: string,
  accountId: string | undefined,
  notes: string[],
) {
  const body = (await ctx.taskStore.get("/prs", {
    session: slug,
    accountId,
    sort: "asc",
    limit: PR_PAGE_LIMIT,
  })) as Row | null;
  if (typeof body?.nextCursor === "string") {
    notes.push(
      `PR review detail covers the first ${PR_PAGE_LIMIT} PRs only; use prs_list with this session for the rest.`,
    );
  }
  const detail = new Map(
    asRows(body?.prs).map((pr) => [`${pr.repo}#${pr.prNumber}`, pr]),
  );
  return asRows(session.prs).map((pr) => {
    const d = detail.get(`${pr.repo}#${pr.prNumber}`) ?? {};
    return {
      number: pr.prNumber,
      repo: pr.repo,
      state: pr.state,
      reviewState: d.reviewState ?? null,
      blocked: d.blocked ?? false,
      blockedReason: d.blockedReason ?? null,
      blockedReasonCode: d.blockedReasonCode ?? null,
      perfectPr: pr.perfectPr ?? null,
      strictPerfect: pr.strictPerfect ?? null,
      missedParts: pr.missedParts ?? [],
    };
  });
}

/** The accounts holding this slug, for the ambiguous-slug error. */
async function ambiguousAccounts(
  ctx: ToolContext,
  slug: string,
): Promise<string> {
  const body = (await ctx.taskStore.get("/sessions", {
    q: slug,
    state: "all",
    limit: 100,
  })) as Row | null;
  const ids = [
    ...new Set(
      asRows(body?.sessions)
        .filter((s) => s.slug === slug)
        .map((s) => s.accountId as string),
    ),
  ];
  const names = await accountNames(ctx, []);
  const list = ids.map((id) => `"${labelAccount(names, id).name}"`).join(", ");
  return `Session "${slug}" exists in several accounts (${list || "unknown"}). Pass \`account\` to choose one.`;
}

export const sessionGet: ToolModule<typeof getSchema> = {
  name: "session_get",
  description:
    "Get one session in full: its rollup (state, waiting since, repos), the number of tasks per status, every task that is not finished with its block reason, reason code, blocked-since and what it is blocked by, the waiting tasks (hitl, blocked or pr_blocked) with their reasons, its PRs with review state and the Perfect PR verdict once merged, and its planning documents. Each task row has a `blockState` (blocked, waiting_on_dependency, waiting_on_person or null): waiting is not blocked. Use it to answer why a session is waiting or blocked. If the slug exists in several accounts, pass `account`.",
  inputSchema: getSchema,
  readOnlyHint: true,
  exampleInput: { slug: "my-session" },
  exampleQuestion: "Why is the my-session session blocked?",
  handler: async (args, ctx) => {
    const account = await resolveAccount(ctx, args.account);
    const notes: string[] = [];

    let session: Row;
    try {
      session = ((await ctx.taskStore.get(
        `/sessions/${encodeURIComponent(args.slug)}`,
        { accountId: account?.id },
      )) ?? {}) as Row;
    } catch (err) {
      if (err instanceof UpstreamError && err.status === 422) {
        throw new ToolInputError(await ambiguousAccounts(ctx, args.slug));
      }
      if (err instanceof UpstreamError && err.status === 404) {
        throw new ToolInputError(
          `No session "${args.slug}" was found${account ? ` in account "${account.name}"` : ""}.`,
        );
      }
      throw err;
    }

    const accountId =
      typeof session.accountId === "string" ? session.accountId : account?.id;
    // `/prs?session=` matches the slug case-sensitively, unlike
    // `/sessions/:slug` and `/tasks?session=`, so pass the stored slug.
    const slug = typeof session.slug === "string" ? session.slug : args.slug;
    // The session read carries `taskCounts` and the PR verdicts; the
    // unfinished tasks are one page.
    const [openTasks, prs, names] = await Promise.all([
      fetchOpenTasks(ctx, args.slug, accountId, notes),
      sessionPrs(ctx, session, slug, accountId, notes),
      accountNames(ctx, notes),
    ]);

    const byId = new Map(openTasks.map((t) => [t.id, t]));
    const waitingTasks = asRows(session.waitingTasks).map((w) => {
      const t = byId.get(w.id);
      return {
        ...(t ? taskView(t) : { id: w.id, title: w.title }),
        kind: w.kind,
      };
    });

    const data = {
      slug,
      title: session.title ?? null,
      account: labelAccount(names, accountId),
      state: session.state,
      waitingSince: session.waitingSince ?? null,
      lastActivityAt: session.lastActivityAt ?? null,
      counts: session.counts,
      repos: session.repos ?? [],
      taskCounts: session.taskCounts ?? {},
      waitingTasks,
      unfinishedTasks: openTasks.map(taskView),
      prs,
      documents: asRows(session.documents).map((d) => ({
        kind: d.kind,
        number: d.number,
        repo: d.repo,
        path: d.path,
        prState: d.prState ?? null,
        planned: d.planned ?? null,
        createdAt: d.createdAt ?? null,
        updatedAt: d.updatedAt ?? null,
      })),
    };
    return buildEnvelope({
      data,
      asOf: ctx.now().toISOString(),
      notes,
      filters: buildFilters({ account }),
    });
  },
};
