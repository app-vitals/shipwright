/**
 * task-store/src/blocked-summary-cache.ts
 * CachedBlockedSummaryService: a short-lived, single-flight cache in front of
 * BlockedSummaryService. The summary walks every blocked task and PR, so
 * identical calls arriving together (a dashboard and an agent, a retry) share
 * one computation, and a result is reused for a few seconds.
 *
 * The key holds everything the result depends on: the Principal's account,
 * agent and repo scope, and every filter field including limit and cursor. A
 * different account, agent, scope or filter never shares an entry. Failures
 * are not cached. The cached result is shared by reference and must be
 * treated as read-only (the route only serialises it).
 */

import type { Principal } from "./access-policy.ts";
import {
  type BlockedSummaryFilter,
  type BlockedSummaryResult,
  type BlockedSummaryServiceLike,
  clampBlockedSummaryLimit,
} from "./blocked-summary-service.ts";
import { SingleFlightCache } from "./lib/single-flight-cache.ts";

export const BLOCKED_SUMMARY_CACHE_TTL_MS = 15_000;
export const BLOCKED_SUMMARY_CACHE_MAX_ENTRIES = 200;

/** Order-insensitive, JSON-encoded (so field boundaries cannot collide). */
export function blockedSummaryCacheKey(
  principal: Principal,
  filter: BlockedSummaryFilter,
): string {
  const sorted = (l: string[] | null | undefined) =>
    l == null ? null : [...new Set(l)].sort();
  return JSON.stringify([
    principal.accountId,
    principal.agentId,
    sorted(principal.repos),
    filter.repo === undefined ? null : sorted([filter.repo].flat()),
    filter.session ?? null,
    filter.owner ?? null,
    filter.ownerId ?? null,
    clampBlockedSummaryLimit(filter.limit),
    filter.cursor ?? null,
  ]);
}

export class CachedBlockedSummaryService implements BlockedSummaryServiceLike {
  private readonly cache: SingleFlightCache<BlockedSummaryResult>;

  constructor(
    private readonly inner: BlockedSummaryServiceLike,
    options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {},
  ) {
    this.cache = new SingleFlightCache<BlockedSummaryResult>({
      ttlMs: options.ttlMs ?? BLOCKED_SUMMARY_CACHE_TTL_MS,
      maxEntries: options.maxEntries ?? BLOCKED_SUMMARY_CACHE_MAX_ENTRIES,
      now: options.now,
    });
  }

  summary(
    principal: Principal,
    filter: BlockedSummaryFilter,
  ): Promise<BlockedSummaryResult> {
    return this.cache.get(blockedSummaryCacheKey(principal, filter), () =>
      this.inner.summary(principal, filter),
    );
  }
}
