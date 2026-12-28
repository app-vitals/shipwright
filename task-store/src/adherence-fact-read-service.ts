/**
 * task-store/src/adherence-fact-read-service.ts
 * AdherenceFactReadService: the joined facts the admin adherence report scores
 * runs against, in one paged, Principal-scoped read. It replaces four bulk
 * reads (tasks, PRs, verification checks, PR gate events) that the admin paged
 * client-side under a silent page cap.
 *
 * The page rows are tasks first, then PR records; each task carries its
 * verification checks, and each task and PR its gate events and closing-message
 * events (parsed: never the message text), joined here by id. A page
 * holds rows of ONE phase (`tasks` or `prs`), so the walk is two keyset
 * sequences on (updatedAt, id), oldest first. `nextCursor` is non-null until
 * the PR phase is exhausted, and it moves from the last task page to the start
 * of the PR phase, so following it to `null` returns every matching row and
 * nothing is dropped silently. `since` is inclusive on `updatedAt`.
 *
 * Selection: `taskIds` limits the tasks to those ids and adds the PR records
 * the tasks point at (repo + pr); `prRefs` (`org/repo#N`) adds PR records
 * directly (review and patch runs are keyed by PR ref and have no task row).
 * With neither, every task and PR record updated since `since` is returned.
 * With only `prRefs`, the task phase is empty.
 *
 * Scope: the Principal's account (a string restricts, including the empty
 * no-access sentinel; null = unrestricted) and repos (null = every repo; an
 * array restricts; [] matches nothing) apply to tasks and PR records alike.
 * Checks and events are joined only for rows already in scope.
 */

import type { Principal } from "./access-policy.ts";
import {
  CLOSING_MESSAGE_EVENT_FIELD,
  CLOSING_MESSAGE_EVENT_METHOD,
  type ClosingEvent,
  parseClosingMessageEventValue,
} from "./closing-message.ts";
import { BadRequestError } from "./errors.ts";
import { GATE_EVENT_FIELD, GATE_EVENT_METHOD } from "./gate.ts";
import type { PrismaClient } from "./index.ts";

export const DEFAULT_ADHERENCE_FACT_LIMIT = 200;
export const MAX_ADHERENCE_FACT_LIMIT = 1000;
/** Max `taskIds` / `prRefs` entries per request. */
export const MAX_ADHERENCE_FACT_SELECTORS = 500;

/** Caller identity; the service applies its account and repo scope. */
export type AdherenceFactScope = Principal;

export interface AdherenceFactFilter {
  /** ISO timestamp; only rows updated at or after it. */
  since?: string;
  taskIds?: string[];
  /** `org/repo#N` PR references. */
  prRefs?: string[];
  limit?: number;
  cursor?: string;
}

export interface AdherenceFactCheck {
  status: string;
  checkName: string;
  at: string;
  reasonCategory: string | null;
  learnedFromCategory: string | null;
}

export interface AdherenceFactGateEvent {
  id: string;
  field: string;
  method: string;
  newValue: string | null;
  at: string;
}

/** The events joined onto a task or PR row, each list oldest first. */
export interface AdherenceFactEvents {
  gateEvents: AdherenceFactGateEvent[];
  closingEvents: ClosingEvent[];
}

/** The task columns the adherence report reads, plus its joined rows. */
export interface AdherenceFactTask extends AdherenceFactEvents {
  id: string;
  repo: string | null;
  startedAt: string | null;
  pr: number | null;
  prCreatedAt: string | null;
  mergedAt: string | null;
  deployedAt: string | null;
  ciFixAttempts: number | null;
  simplifyTotal: number | null;
  docsSkipReason: string | null;
  blockedReason: string | null;
  blockedReasonCode: string | null;
  specComplianceResult: unknown;
  ciGateResult: string | null;
  checks: AdherenceFactCheck[];
}

/** The PR columns the adherence report reads, plus its joined events. */
export interface AdherenceFactPr extends AdherenceFactEvents {
  id: string;
  repo: string;
  prNumber: number;
  accountId: string;
  state: string;
  mergedAt: string | null;
  prCreatedAt: string | null;
  commitCount: number | null;
  commitsCiFix: number | null;
  patchCycles: number;
  reviewCycles: number;
  commitSha: string | null;
  consecutiveCiFailureCount: number;
  reviewState: string;
  reviewedCommitSha: string | null;
  agentId: string | null;
}

export interface AdherenceFactResult {
  /** Which collection this page carries. */
  phase: "tasks" | "prs";
  tasks: AdherenceFactTask[];
  prs: AdherenceFactPr[];
  nextCursor: string | null;
}

export interface AdherenceFactReadServiceLike {
  list(
    scope: AdherenceFactScope,
    filter: AdherenceFactFilter,
  ): Promise<AdherenceFactResult>;
}

export function clampAdherenceFactLimit(limit: number | undefined): number {
  return Math.min(
    Math.max(limit ?? DEFAULT_ADHERENCE_FACT_LIMIT, 1),
    MAX_ADHERENCE_FACT_LIMIT,
  );
}

type Phase = "tasks" | "prs";
interface Position {
  phase: Phase;
  /** Last row of the previous page; null = start of the phase. */
  after: { updatedAt: Date; id: string } | null;
}

function encode(pos: Position): string {
  return Buffer.from(
    JSON.stringify([
      pos.phase,
      pos.after ? pos.after.updatedAt.toISOString() : null,
      pos.after?.id ?? null,
    ]),
  ).toString("base64url");
}

function decode(raw: string): Position {
  const bad = () => new BadRequestError("invalid cursor");
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw bad();
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) throw bad();
  const [phase, ts, id] = parsed;
  if (phase !== "tasks" && phase !== "prs") throw bad();
  if (ts === null && id === null) return { phase, after: null };
  if (typeof ts !== "string" || typeof id !== "string" || id === "") {
    throw bad();
  }
  const updatedAt = new Date(ts);
  if (Number.isNaN(updatedAt.getTime())) throw bad();
  return { phase, after: { updatedAt, id } };
}

/** Parse `org/repo#N`; throws BadRequestError when malformed. */
function parsePrRef(ref: string): { repo: string; prNumber: number } {
  const m = /^(.+)#(\d+)$/.exec(ref);
  const prNumber = m ? Number(m[2]) : Number.NaN;
  if (!m || !m[1] || !Number.isSafeInteger(prNumber) || prNumber < 1) {
    throw new BadRequestError(`prRefs entry must be org/repo#N: ${ref}`);
  }
  return { repo: m[1], prNumber };
}

/** Prisma OR clause matching any of the (repo, prNumber) pairs. */
function prPairsWhere(pairs: { repo: string; prNumber: number }[]) {
  const byRepo = new Map<string, number[]>();
  for (const p of pairs) {
    const list = byRepo.get(p.repo) ?? [];
    list.push(p.prNumber);
    byRepo.set(p.repo, list);
  }
  return {
    OR: [...byRepo].map(([repo, nums]) => ({
      repo,
      prNumber: { in: nums },
    })),
  };
}

/** `where` clause selecting the event rows joinEvents() reads. */
const JOINED_EVENTS_WHERE = {
  OR: [
    { field: GATE_EVENT_FIELD, method: GATE_EVENT_METHOD },
    {
      field: CLOSING_MESSAGE_EVENT_FIELD,
      method: CLOSING_MESSAGE_EVENT_METHOD,
    },
  ],
};

/**
 * Group TaskEvent / PullRequestEvent rows by their owner, keeping their order.
 * Returns a lookup giving each owner its gate and closing events.
 */
function joinEvents<E extends AdherenceFactGateEvent>(
  events: E[],
  ownerOf: (event: E) => string,
): (ownerId: string) => AdherenceFactEvents {
  const byOwner = new Map<string, AdherenceFactEvents>();
  const none = (): AdherenceFactEvents => ({
    gateEvents: [],
    closingEvents: [],
  });
  for (const e of events) {
    const joined = byOwner.get(ownerOf(e)) ?? none();
    if (e.field === GATE_EVENT_FIELD) {
      joined.gateEvents.push({
        id: e.id,
        field: e.field,
        method: e.method,
        newValue: e.newValue,
        at: e.at,
      });
    } else {
      const closing = parseClosingMessageEventValue(e.newValue);
      if (closing) joined.closingEvents.push(closing);
    }
    byOwner.set(ownerOf(e), joined);
  }
  return (ownerId) => byOwner.get(ownerId) ?? none();
}

export class AdherenceFactReadService implements AdherenceFactReadServiceLike {
  constructor(private readonly prisma: PrismaClient) {}

  async list(
    scope: AdherenceFactScope,
    filter: AdherenceFactFilter,
  ): Promise<AdherenceFactResult> {
    let since: Date | undefined;
    if (filter.since) {
      since = new Date(filter.since);
      if (Number.isNaN(since.getTime())) {
        throw new BadRequestError("since must be a valid ISO timestamp");
      }
    }
    const taskIds = filter.taskIds;
    const prRefs = (filter.prRefs ?? []).map(parsePrRef);
    for (const [name, list] of [
      ["taskIds", taskIds ?? []],
      ["prRefs", prRefs],
    ] as const) {
      if (list.length > MAX_ADHERENCE_FACT_SELECTORS) {
        throw new BadRequestError(
          `${name} takes at most ${MAX_ADHERENCE_FACT_SELECTORS} entries`,
        );
      }
    }
    const pos: Position =
      filter.cursor !== undefined
        ? decode(filter.cursor)
        : { phase: "tasks", after: null };
    const limit = clampAdherenceFactLimit(filter.limit);
    const empty: AdherenceFactResult = {
      phase: pos.phase,
      tasks: [],
      prs: [],
      nextCursor: null,
    };
    if (scope.repos !== null && scope.repos.length === 0) return empty;

    const base = {
      ...(scope.accountId !== null ? { accountId: scope.accountId } : {}),
      ...(scope.repos !== null ? { repo: { in: scope.repos } } : {}),
      ...(since ? { updatedAt: { gte: since } } : {}),
    };
    const after = pos.after
      ? {
          OR: [
            { updatedAt: { gt: pos.after.updatedAt } },
            { updatedAt: pos.after.updatedAt, id: { gt: pos.after.id } },
          ],
        }
      : null;
    const hasSelector = taskIds !== undefined || prRefs.length > 0;

    if (pos.phase === "tasks") {
      const page = await this.taskPage(
        base,
        after,
        taskIds,
        prRefs.length > 0 && taskIds === undefined,
        limit,
      );
      const nextCursor = page.hasMore
        ? encode({ phase: "tasks", after: page.last })
        : encode({ phase: "prs", after: null });
      return {
        phase: "tasks",
        tasks: page.rows,
        prs: [],
        nextCursor,
      };
    }

    const pairs = [...prRefs];
    if (taskIds !== undefined && taskIds.length > 0) {
      const linked = await this.prisma.task.findMany({
        where: { ...base, updatedAt: undefined, id: { in: taskIds } },
        select: { repo: true, pr: true },
      });
      for (const t of linked) {
        if (t.repo && t.pr != null)
          pairs.push({ repo: t.repo, prNumber: t.pr });
      }
    }
    if (hasSelector && pairs.length === 0) return { ...empty, phase: "prs" };
    const prs = await this.prPage(
      base,
      after,
      hasSelector ? prPairsWhere(pairs) : null,
      limit,
    );
    return {
      phase: "prs",
      tasks: [],
      prs: prs.rows,
      nextCursor: prs.hasMore
        ? encode({ phase: "prs", after: prs.last })
        : null,
    };
  }

  private async taskPage(
    base: Record<string, unknown>,
    after: Record<string, unknown> | null,
    taskIds: string[] | undefined,
    skip: boolean,
    limit: number,
  ) {
    const none = {
      rows: [] as AdherenceFactTask[],
      hasMore: false,
      last: null,
    };
    if (skip || (taskIds !== undefined && taskIds.length === 0)) return none;
    const where = {
      ...base,
      ...(taskIds !== undefined ? { id: { in: taskIds } } : {}),
    };
    const fetched = await this.prisma.task.findMany({
      where: after ? { AND: [where, after] } : where,
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      take: limit + 1,
    });
    const hasMore = fetched.length > limit;
    const page = hasMore ? fetched.slice(0, limit) : fetched;
    const checks = page.length
      ? await this.prisma.verificationCheck.findMany({
          where: { taskId: { in: page.map((t) => t.id) } },
          orderBy: [{ at: "asc" }, { id: "asc" }],
        })
      : [];
    const byTask = new Map<string, AdherenceFactCheck[]>();
    for (const c of checks) {
      if (!c.taskId) continue;
      const list = byTask.get(c.taskId) ?? [];
      list.push({
        status: c.status,
        checkName: c.checkName,
        at: c.at,
        reasonCategory: c.reasonCategory ?? null,
        learnedFromCategory: c.learnedFromCategory ?? null,
      });
      byTask.set(c.taskId, list);
    }
    const events = page.length
      ? await this.prisma.taskEvent.findMany({
          where: {
            taskId: { in: page.map((t) => t.id) },
            ...JOINED_EVENTS_WHERE,
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        })
      : [];
    const eventsOf = joinEvents(events, (e) => e.taskId);
    const lastRow = page[page.length - 1];
    return {
      rows: page.map(
        (t): AdherenceFactTask => ({
          id: t.id,
          repo: t.repo,
          startedAt: t.startedAt,
          pr: t.pr,
          prCreatedAt: t.prCreatedAt,
          mergedAt: t.mergedAt,
          deployedAt: t.deployedAt,
          ciFixAttempts: t.ciFixAttempts,
          simplifyTotal: t.simplifyTotal,
          docsSkipReason: t.docsSkipReason,
          blockedReason: t.blockedReason,
          blockedReasonCode: t.blockedReasonCode,
          specComplianceResult: t.specComplianceResult,
          ciGateResult: t.ciGateResult,
          checks: byTask.get(t.id) ?? [],
          ...eventsOf(t.id),
        }),
      ),
      hasMore,
      last: lastRow ? { updatedAt: lastRow.updatedAt, id: lastRow.id } : null,
    };
  }

  private async prPage(
    base: Record<string, unknown>,
    after: Record<string, unknown> | null,
    selector: Record<string, unknown> | null,
    limit: number,
  ) {
    const and = [
      base,
      ...(selector ? [selector] : []),
      ...(after ? [after] : []),
    ];
    const fetched = await this.prisma.pullRequest.findMany({
      where: { AND: and },
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      take: limit + 1,
    });
    const hasMore = fetched.length > limit;
    const page = hasMore ? fetched.slice(0, limit) : fetched;
    const events = page.length
      ? await this.prisma.pullRequestEvent.findMany({
          where: {
            prRecordId: { in: page.map((p) => p.id) },
            ...JOINED_EVENTS_WHERE,
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        })
      : [];
    const eventsOf = joinEvents(events, (e) => e.prRecordId);
    const lastRow = page[page.length - 1];
    return {
      rows: page.map(
        (p): AdherenceFactPr => ({
          id: p.id,
          repo: p.repo,
          prNumber: p.prNumber,
          accountId: p.accountId,
          state: p.state,
          mergedAt: p.mergedAt,
          prCreatedAt: p.prCreatedAt,
          commitCount: p.commitCount,
          commitsCiFix: p.commitsCiFix,
          patchCycles: p.patchCycles,
          reviewCycles: p.reviewCycles,
          commitSha: p.commitSha,
          consecutiveCiFailureCount: p.consecutiveCiFailureCount,
          reviewState: p.reviewState,
          reviewedCommitSha: p.reviewedCommitSha,
          agentId: p.agentId,
          ...eventsOf(p.id),
        }),
      ),
      hasMore,
      last: lastRow ? { updatedAt: lastRow.updatedAt, id: lastRow.id } : null,
    };
  }
}
