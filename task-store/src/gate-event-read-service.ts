/**
 * task-store/src/gate-event-read-service.ts
 * GateEventReadService: a paged, account-scoped list of the gate events
 * (`field = gate`, `method = recordGate`) recorded on PR records, over a
 * createdAt window, each keyed to its PR by repo and number. Read-only; the
 * events are written by PullRequestService.recordGate. The admin adherence
 * summary reads it once per window instead of one events read per PR.
 *
 * Paging is keyset on (createdAt, id), oldest first, so a full walk of
 * `nextCursor` returns every event exactly once. `since` is inclusive. Scope:
 * `accountId` (a string, including the empty no-access sentinel, restricts;
 * null = unrestricted) and `repos` (null = every repo; an array restricts,
 * [] matches nothing).
 */

import type { Principal } from "./access-policy.ts";
import { BadRequestError } from "./errors.ts";
import type { PrismaClient } from "./index.ts";
import { cursorWhere, decodeCursor, encodeCursor } from "./lib/cursor.ts";

export const DEFAULT_GATE_EVENT_LIMIT = 100;
export const MAX_GATE_EVENT_LIMIT = 1000;

/** Caller identity; the service applies its account and repo scope. */
export type GateEventScope = Principal;

export interface GateEventListFilter {
  repo?: string;
  /** ISO timestamp; only events recorded at or after it. */
  since?: string;
  limit?: number;
  cursor?: string;
}

/** One gate event with the PR it belongs to. */
export interface GateEventRecord {
  id: string;
  prId: string;
  repo: string;
  prNumber: number;
  field: string;
  method: string;
  /** The gate payload as JSON: outcome, missing types, run id. */
  newValue: string | null;
  /** When the event was recorded, as the writer stamped it. */
  at: string;
  createdAt: Date;
}

export interface GateEventListResult {
  events: GateEventRecord[];
  nextCursor: string | null;
}

export interface GateEventReadServiceLike {
  list(
    scope: GateEventScope,
    filter: GateEventListFilter,
  ): Promise<GateEventListResult>;
}

export function clampGateEventLimit(limit: number | undefined): number {
  return Math.min(
    Math.max(limit ?? DEFAULT_GATE_EVENT_LIMIT, 1),
    MAX_GATE_EVENT_LIMIT,
  );
}

export class GateEventReadService implements GateEventReadServiceLike {
  constructor(private readonly prisma: PrismaClient) {}

  async list(
    scope: GateEventScope,
    filter: GateEventListFilter,
  ): Promise<GateEventListResult> {
    const empty = { events: [], nextCursor: null };
    let since: Date | undefined;
    if (filter.since) {
      since = new Date(filter.since);
      if (Number.isNaN(since.getTime())) {
        throw new BadRequestError("since must be a valid ISO timestamp");
      }
    }
    const cursor =
      filter.cursor !== undefined ? decodeCursor(filter.cursor) : undefined;
    if (scope.repos !== null) {
      if (scope.repos.length === 0) return empty;
      if (filter.repo && !scope.repos.includes(filter.repo)) return empty;
    }
    const where = {
      field: "gate",
      method: "recordGate",
      ...(since ? { createdAt: { gte: since } } : {}),
      pullRequest: {
        ...(scope.accountId !== null ? { accountId: scope.accountId } : {}),
        ...(scope.repos !== null ? { repo: { in: scope.repos } } : {}),
        ...(filter.repo ? { repo: filter.repo } : {}),
      },
    };
    const limit = clampGateEventLimit(filter.limit);
    const fetched = await this.prisma.pullRequestEvent.findMany({
      where: cursor ? { AND: [where, cursorWhere(cursor, "asc")] } : where,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: limit + 1,
      include: { pullRequest: { select: { repo: true, prNumber: true } } },
    });
    const hasMore = fetched.length > limit;
    const page = hasMore ? fetched.slice(0, limit) : fetched;
    const last = page[page.length - 1];
    return {
      events: page.map((e) => ({
        id: e.id,
        prId: e.prRecordId,
        repo: e.pullRequest.repo,
        prNumber: e.pullRequest.prNumber,
        field: e.field,
        method: e.method,
        newValue: e.newValue,
        at: e.at,
        createdAt: e.createdAt,
      })),
      nextCursor:
        hasMore && last
          ? encodeCursor({ createdAt: last.createdAt, id: last.id })
          : null,
    };
  }
}
