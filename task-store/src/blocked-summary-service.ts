/**
 * task-store/src/blocked-summary-service.ts
 * BlockedSummaryService: what is blocked right now, in one Principal-scoped
 * read. It replaces the MCP `blocked_overview` tool's client-side work (three
 * paged reads under hard caps, up to 50 per-PR task lookups, local grouping).
 *
 * Blocked tasks come from TaskService.listBlocked (status `blocked`, or open
 * with a non-empty `blockedBy`) and blocked PRs from PullRequestService.list
 * (`blocked`), both under the caller's Principal, so scope is applied by the
 * same code as every other read. Each item carries a `state` (classifyBlockState;
 * a PR item is always `blocked`). Waiting tasks (an unmet dependency or a
 * human step) are not blocked: they are counted and grouped apart, and no
 * block episode records them. A merged PR still flagged blocked is counted
 * only in `totals.mergedStillFlagged`. PRs are normalised as the tool did:
 *  - a PR blocked on its own takes its block time from its open
 *    `pull_request` block episode (`PullRequest.blockedAt` is only written by
 *    the skip auto-block and never cleared);
 *  - a PR blocked only through a linked blocked task takes the task's reason
 *    code and block time, and is dropped when that task is already listed
 *    (counted once, under the task);
 *  - a PR's session is its linked task's session.
 *
 * Links and episodes are read in batched queries, never per PR. Nothing is
 * capped: `totals` and the groupings cover every item. The
 * `items` list is paged by an explicit keyset cursor over
 * (blockedAt, kind, id), oldest block first, rows with no `blockedAt` last.
 */

import type { Principal } from "./access-policy.ts";
import { BadRequestError } from "./errors.ts";
import type { PrismaClient } from "./index.ts";
import type { FieldsProjection } from "./lib/fields-projection.ts";
import type { OwnerLookupStatus } from "./owner-sync.ts";
import type { PullRequestServiceLike } from "./pull-request-service.ts";
import {
  categoryFor,
  classifyBlockReason,
  NONE,
  type ReasonCategory,
  type ResolverOrUnknown,
} from "./reason-code.ts";
import { loadSessionOwners, ownerForRow } from "./session-owner.ts";
import type { TaskServiceLike } from "./task-service.ts";
import { type BlockState, classifyBlockState } from "./task-state.ts";

export const DEFAULT_BLOCKED_SUMMARY_LIMIT = 100;
export const MAX_BLOCKED_SUMMARY_LIMIT = 1000;
const PR_PAGE = 500;
/**
 * Columns the blocked-PR walk reads (the PR list's field projection):
 * `createdAt` is the list's sort key; `accountId`/`repo`/`prNumber`/`blocked`
 * join PRs to tasks and derive the blocked set.
 */
export const BLOCKED_SUMMARY_PR_COLUMNS = [
  "id",
  "createdAt",
  "accountId",
  "repo",
  "prNumber",
  "title",
  "blocked",
  "blockedReason",
  "blockedReasonCode",
  "blockedAt",
  "state",
] as const;
/**
 * Columns the blocked-task read needs: those the summary items carry, plus
 * what the dependency graph (status, dependencies, branch, kind, hitl,
 * releasedAt, deployedAt), the post-filters (source, claimedBy, assignee,
 * originKind, originRef) and the session-owner lookup read.
 */
export const BLOCKED_SUMMARY_TASK_COLUMNS = [
  "id",
  "accountId",
  "title",
  "status",
  "source",
  "session",
  "repo",
  "branch",
  "dependencies",
  "pr",
  "blockedAt",
  "blockedReason",
  "blockedReasonCode",
  "assignee",
  "claimedBy",
  "hitl",
  "kind",
  "originKind",
  "originRef",
  "releasedAt",
  "deployedAt",
  "createdAt",
] as const;

const selectOf = <const C extends readonly string[]>(cols: C) =>
  Object.fromEntries(cols.map((c) => [c, true as const])) as Record<
    C[number],
    true
  >;
const PR_PROJECTION: FieldsProjection = {
  requested: BLOCKED_SUMMARY_PR_COLUMNS.filter((c) => c !== "id"),
  select: selectOf(BLOCKED_SUMMARY_PR_COLUMNS),
  derived: new Set(),
  output: BLOCKED_SUMMARY_PR_COLUMNS,
};
const IN_CHUNK = 1000;
const NO_CODE = "(none)";
const NO_SESSION = "(no session)";
const NO_REPO = "(no repo)";
/** An owner id no principal has: an unresolvable owner matches nothing. */
const NO_OWNER_MATCH = "\u0000no-owner-match";

export interface BlockedSummaryFilter {
  /** One repo or several (any match); merged and sorted by the service. */
  repo?: string | string[];
  session?: string;
  /**
   * Owner email (resolved to a principal id) or the owner's principal id via
   * `ownerId`. Owner is the session's: a task matches by its own session, a
   * PR by its linked task's session (a PR with no linked task never matches).
   */
  owner?: string;
  ownerId?: string;
  limit?: number;
  cursor?: string;
}

export interface BlockedSummaryItem {
  kind: "task" | "pr";
  state: BlockState;
  /** The unmet dependencies of a `waiting_on_dependency` item, else empty. */
  waitingOn: { id: string; status: string }[];
  id: string;
  repo: string | null;
  session: string;
  /** Task id, or the linked task's id for a PR (null when none). */
  taskId: string | null;
  prNumber: number | null;
  title: string | null;
  blockedReason: string | null;
  /**
   * The code as read (`classifyBlockReason`): a stored `unclassified`, or no
   * stored code, is derived from the text. Null when there is neither.
   */
  blockedReasonCode: string | null;
  resolver: ResolverOrUnknown;
  category: ReasonCategory;
  blockedAt: string | null;
  /** PRs: blocked on its own (`pr`) or through a linked task (`task`). */
  blockedVia: "pr" | "task" | null;
  hitl: boolean | null;
}

export interface BlockedSummaryGroup {
  key: string;
  count: number;
  tasks: number;
  prs: number;
  oldestBlockedAt: string | null;
}

export type BlockedReasonGroup = BlockedSummaryGroup & {
  category: ReasonCategory;
};

export interface BlockedSummaryResult {
  /** `tasks` and `prs` count blocked only. */
  totals: {
    tasks: number;
    prs: number;
    waiting: number;
    mergedStillFlagged: number;
  };
  /** Blocked items only, as are `bySession` and `byRepo`. */
  byReasonCode: BlockedReasonGroup[];
  bySession: BlockedSummaryGroup[];
  byRepo: BlockedSummaryGroup[];
  waiting: {
    byState: BlockedSummaryGroup[];
    bySession: BlockedSummaryGroup[];
    byRepo: BlockedSummaryGroup[];
  };
  items: BlockedSummaryItem[];
  limit: number;
  nextCursor: string | null;
  /** Present only when an `owner` filter was sent (mirrors GET /tasks). */
  ownerLookup?: OwnerLookupStatus;
}

export interface BlockedSummaryServiceLike {
  summary(
    principal: Principal,
    filter: BlockedSummaryFilter,
  ): Promise<BlockedSummaryResult>;
}

export function clampBlockedSummaryLimit(limit: number | undefined): number {
  return Math.min(
    Math.max(limit ?? DEFAULT_BLOCKED_SUMMARY_LIMIT, 1),
    MAX_BLOCKED_SUMMARY_LIMIT,
  );
}

type Db = Pick<PrismaClient, "task" | "blockEpisode" | "session">;
type Row = Record<string, unknown>;
const str = (v: unknown): string | null =>
  typeof v === "string" && v !== "" ? v : null;

function toIso(v: unknown): string | null {
  if (v instanceof Date) return v.toISOString();
  return str(v);
}

/** Epoch ms of a block time; unparseable or missing sorts last. */
function ms(v: string | null): number {
  const t = v === null ? Number.NaN : Date.parse(v);
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

function compare(a: BlockedSummaryItem, b: BlockedSummaryItem): number {
  const d = ms(a.blockedAt) - ms(b.blockedAt);
  if (d !== 0 && !Number.isNaN(d)) return d;
  if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function encode(item: BlockedSummaryItem): string {
  const t = ms(item.blockedAt);
  return Buffer.from(
    JSON.stringify([Number.isFinite(t) ? t : null, item.kind, item.id]),
  ).toString("base64url");
}

function decode(raw: string): BlockedSummaryItem {
  const bad = () => new BadRequestError("invalid cursor");
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw bad();
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) throw bad();
  const [t, kind, id] = parsed;
  if (kind !== "task" && kind !== "pr") throw bad();
  if (typeof id !== "string" || id === "") throw bad();
  if (t !== null && !(typeof t === "number" && Number.isFinite(t))) throw bad();
  return {
    kind,
    id,
    blockedAt: t === null ? null : new Date(t).toISOString(),
  } as BlockedSummaryItem;
}

/** An item's reason fields, read the same way for tasks and PRs. */
function reasonFields(
  storedCode: string | null,
  text: string | null,
): Pick<BlockedSummaryItem, "blockedReasonCode" | "resolver" | "category"> {
  const { code, resolver, category } = classifyBlockReason(storedCode, text);
  return {
    blockedReasonCode: code === NONE && !storedCode ? null : code,
    resolver,
    category,
  };
}

/** Grouping key for an item's reason, with `none` shown as `(none)`. */
function reasonKey(i: BlockedSummaryItem): string {
  const code = i.blockedReasonCode;
  return code === null || code === NONE ? NO_CODE : code;
}

function group(
  items: BlockedSummaryItem[],
  keyOf: (i: BlockedSummaryItem) => string,
): BlockedSummaryGroup[] {
  const groups = new Map<string, BlockedSummaryGroup>();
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
    if (
      i.blockedAt &&
      (g.oldestBlockedAt === null || ms(i.blockedAt) < ms(g.oldestBlockedAt))
    ) {
      g.oldestBlockedAt = i.blockedAt;
    }
  }
  return [...groups.values()].sort(
    (a, b) =>
      (ms(a.oldestBlockedAt) === ms(b.oldestBlockedAt)
        ? 0
        : ms(a.oldestBlockedAt) < ms(b.oldestBlockedAt)
          ? -1
          : 1) || a.key.localeCompare(b.key),
  );
}

function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

export class BlockedSummaryService implements BlockedSummaryServiceLike {
  constructor(
    private readonly prisma: Db,
    private readonly taskService: Pick<
      TaskServiceLike,
      "listBlocked" | "resolveOwner"
    >,
    private readonly prService: Pick<PullRequestServiceLike, "list">,
    private readonly options: { prPageSize?: number } = {},
  ) {}

  async summary(
    principal: Principal,
    filter: BlockedSummaryFilter,
  ): Promise<BlockedSummaryResult> {
    const limit = clampBlockedSummaryLimit(filter.limit);
    const after = filter.cursor !== undefined ? decode(filter.cursor) : null;

    const repo = filter.repo === undefined ? undefined : [filter.repo].flat();
    const { ownerId, ownerLookup } = await this.resolveOwnerId(filter);
    const tasks = await this.taskService.listBlocked(
      principal,
      "asc",
      { session: filter.session, repo, ownerId },
      selectOf(BLOCKED_SUMMARY_TASK_COLUMNS),
    );
    let prs = await this.blockedPrs(principal, { ...filter, repo });
    const listedTaskIds = new Set<string>(tasks.map((t) => t.id));

    const links = await this.linkedTasks(prs);
    if (ownerId !== undefined) prs = await this.ownedPrs(prs, links, ownerId);
    const episodes = await this.openEpisodes(prs);

    const items: BlockedSummaryItem[] = tasks.map((t) => {
      // listBlocked returns only held tasks, so the state is never null.
      const state = classifyBlockState(t) ?? "blocked";
      return {
        kind: "task",
        state,
        waitingOn:
          state === "waiting_on_dependency"
            ? t.blockedBy.flatMap((b) =>
                b.type === "dependency"
                  ? [{ id: b.id, status: b.status }]
                  : [],
              )
            : [],
        id: t.id,
      repo: t.repo ?? null,
      session: t.session ?? NO_SESSION,
      taskId: t.id,
      prNumber: t.pr ?? null,
      title: t.title ?? null,
      blockedReason: t.blockedReason ?? null,
      ...reasonFields(t.blockedReasonCode ?? null, t.blockedReason ?? null),
      blockedAt: toIso(t.blockedAt),
      blockedVia: null,
        hitl: t.hitl ?? null,
      };
    });
    let mergedStillFlagged = 0;
    for (const p of prs) {
      if (p.blocked === true && p.state === "merged") {
        mergedStillFlagged++;
        continue;
      }
      const link = links.get(`${p.accountId}|${p.repo}#${p.prNumber}`) ?? null;
      const session = filter.session ?? str(link?.session) ?? NO_SESSION;
      const base = {
        kind: "pr" as const,
        state: "blocked" as const,
        waitingOn: [],
        id: p.id,
        repo: p.repo,
        session,
        taskId: str(link?.id),
        prNumber: p.prNumber,
        title: p.title ?? null,
        hitl: null,
      };
      if (p.blocked === true) {
        const ep = episodes.get(p.id);
        items.push({
          ...base,
          blockedReason: p.blockedReason ?? null,
          ...reasonFields(
            p.blockedReasonCode ?? str(ep?.reasonCode),
            str(p.blockedReason) ?? str(ep?.reasonText),
          ),
          blockedAt: toIso(ep?.startTime) ?? toIso(p.blockedAt),
          blockedVia: "pr",
        });
        continue;
      }
      // Blocked only through a linked task: counted once, under the task.
      if (link && listedTaskIds.has(String(link.id))) continue;
      items.push({
        ...base,
        blockedReason: str(link?.blockedReason),
        ...reasonFields(str(link?.blockedReasonCode), str(link?.blockedReason)),
        blockedAt: toIso(link?.blockedAt),
        blockedVia: "task",
      });
    }
    items.sort(compare);

    const start = after ? items.findIndex((i) => compare(i, after) > 0) : 0;
    const from = start === -1 ? items.length : start;
    const page = items.slice(from, from + limit);
    const more = from + limit < items.length;
    const last = page[page.length - 1];
    const blocked = items.filter((i) => i.state === "blocked");
    const waiting = items.filter((i) => i.state !== "blocked");
    const repoKey = (i: BlockedSummaryItem) => i.repo ?? NO_REPO;
    return {
      totals: {
        tasks: blocked.filter((i) => i.kind === "task").length,
        prs: blocked.filter((i) => i.kind === "pr").length,
        waiting: waiting.length,
        mergedStillFlagged,
      },
      byReasonCode: group(blocked, reasonKey).map((g) => ({
        ...g,
        category: categoryFor(g.key),
      })),
      bySession: group(blocked, (i) => i.session),
      byRepo: group(blocked, repoKey),
      waiting: {
        byState: group(waiting, (i) => i.state),
        bySession: group(waiting, (i) => i.session),
        byRepo: group(waiting, repoKey),
      },
      items: page,
      limit,
      nextCursor: more && last ? encode(last) : null,
      ...(ownerLookup !== undefined ? { ownerLookup } : {}),
    };
  }

  /** The principal id an `owner` email / `ownerId` filter asks for, if any, plus the lookup outcome. */
  private async resolveOwnerId(filter: BlockedSummaryFilter): Promise<{
    ownerId?: string;
    ownerLookup?: OwnerLookupStatus;
  }> {
    const status: { ownerLookup?: OwnerLookupStatus } =
      filter.owner !== undefined && filter.ownerId !== undefined
        ? { ownerLookup: "ok" }
        : {};
    if (filter.ownerId !== undefined) {
      return { ownerId: filter.ownerId, ...status };
    }
    if (filter.owner === undefined) return {};
    const resolved = await this.taskService.resolveOwner?.({
      owner: filter.owner,
    });
    // No resolver wired: nothing can match, rather than every owner.
    return {
      ownerId: resolved?.filters.ownerId ?? NO_OWNER_MATCH,
      ownerLookup: resolved?.ownerLookup ?? "unavailable",
    };
  }

  /** PRs whose linked task's session is owned by `ownerId` (one session read). */
  private async ownedPrs<
    P extends { accountId: string; repo: string; prNumber: number },
  >(prs: P[], links: Map<string, Row>, ownerId: string): Promise<P[]> {
    const linkOf = (p: P) =>
      links.get(`${p.accountId}|${p.repo}#${p.prNumber}`);
    const refs = prs.flatMap((p) => {
      const link = linkOf(p);
      return link
        ? [{ accountId: p.accountId, session: str(link.session) }]
        : [];
    });
    const owners = await loadSessionOwners(this.prisma, refs);
    return prs.filter((p) => {
      const link = linkOf(p);
      if (!link) return false;
      return (
        ownerForRow(owners, {
          accountId: p.accountId,
          session: str(link.session),
        }).ownerId === ownerId
      );
    });
  }

  /** Every blocked PR in scope, following the service's own cursor to the end. */
  private async blockedPrs(principal: Principal, filter: BlockedSummaryFilter) {
    const out: Awaited<ReturnType<PullRequestServiceLike["list"]>>["prs"] = [];
    let cursor: string | undefined;
    do {
      const page = await this.prService.list(principal, {
        blocked: true,
        repo: filter.repo,
        session: filter.session,
        sort: "asc",
        limit: this.options.prPageSize ?? PR_PAGE,
        cursor,
        fields: PR_PROJECTION,
        skipTotal: true,
      });
      out.push(...page.prs);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return out;
  }

  /** Linked tasks by `account|repo#pr`, one batched read; a blocked task wins. */
  private async linkedTasks(
    prs: { accountId: string; repo: string; prNumber: number }[],
  ): Promise<Map<string, Row>> {
    const byKey = new Map<string, Row>();
    const pairs = new Map<
      string,
      { accountId: string; repo: string; nums: number[] }
    >();
    for (const p of prs) {
      const k = `${p.accountId}|${p.repo}`;
      const e = pairs.get(k) ?? {
        accountId: p.accountId,
        repo: p.repo,
        nums: [],
      };
      e.nums.push(p.prNumber);
      pairs.set(k, e);
    }
    const flat = [...pairs.values()].flatMap((e) =>
      chunks(e.nums, IN_CHUNK).map((nums) => ({ ...e, nums })),
    );
    for (const batch of chunks(flat, 100)) {
      const rows = (await this.prisma.task.findMany({
        where: {
          OR: batch.map((e) => ({
            accountId: e.accountId,
            repo: e.repo,
            pr: { in: e.nums },
          })),
        },
        select: {
          id: true,
          accountId: true,
          repo: true,
          pr: true,
          session: true,
          status: true,
          blockedReason: true,
          blockedReasonCode: true,
          blockedAt: true,
          createdAt: true,
        },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      })) as Row[];
      for (const t of rows) {
        const key = `${t.accountId}|${t.repo}#${t.pr}`;
        const prev = byKey.get(key);
        // A blocked task wins the ref: it is the one that blocks the PR.
        if (!prev || (prev.status !== "blocked" && t.status === "blocked")) {
          byKey.set(key, t);
        }
      }
    }
    return byKey;
  }

  /** Open `pull_request` block episodes by PR record id, batched. */
  private async openEpisodes(
    prs: { id: string; blocked?: boolean | null }[],
  ): Promise<Map<string, Row>> {
    const byPr = new Map<string, Row>();
    const ids = prs.filter((p) => p.blocked === true).map((p) => p.id);
    for (const batch of chunks(ids, IN_CHUNK)) {
      const rows = (await this.prisma.blockEpisode.findMany({
        where: {
          subjectKind: "pull_request",
          subjectId: { in: batch },
          endTime: null,
        },
        select: {
          id: true,
          subjectId: true,
          reasonCode: true,
          reasonText: true,
          startTime: true,
        },
        orderBy: [{ startTime: "asc" }, { id: "asc" }],
      })) as Row[];
      for (const e of rows) {
        const id = String(e.subjectId);
        if (!byPr.has(id)) byPr.set(id, e);
      }
    }
    return byPr;
  }
}
