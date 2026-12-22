/**
 * task-store/src/claim-state.ts
 * Pure, server-computed claim freshness for Task and PullRequest reads
 * (service-layer-consolidation 26.1). Replaces the copies of this rule in
 * admin (`heartbeatFreshness`) and the agent (`isActivelyClaimed`).
 */

import { DEFAULT_CLAIM_TTL_MS } from "./claim-ttl.ts";

export type ClaimState = "fresh" | "aging" | "stale" | "none";

type Timestamp = string | Date | null | undefined;

/**
 * The store's resolved claim TTL (ms): the operator-overridable
 * `SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS`, else `DEFAULT_CLAIM_TTL_MS`. The one
 * place this resolution lives (reaper, ready set, claimNext and the read
 * `claimState` all use it).
 */
export function resolveClaimTtlMs(
  env: Record<string, string | undefined> = process.env,
): number {
  return Number(env.SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS ?? DEFAULT_CLAIM_TTL_MS);
}

/**
 * Classify a claim by the age of its freshness timestamp
 * (`heartbeatAt ?? claimedAt`) against `ttlMs`:
 *
 *   - `none`  — no (parseable) timestamp: never claimed / released.
 *   - `fresh` — age < ttl/2.
 *   - `aging` — ttl/2 <= age < ttl.
 *   - `stale` — age >= ttl.
 *
 * Boundary: age === ttl is `stale`, matching admin's `heartbeatFreshness`.
 * (The agent's `isActivelyClaimed` treats age === ttl as still active; that
 * single-millisecond difference is intentionally resolved in admin's favour.)
 *
 * `claimExpiresAt` is `(heartbeatAt ?? claimedAt) + ttl` as an ISO string, or
 * null for `none`. `now` is injected so the function stays deterministic.
 */
export function claimState(
  claimedAt: Timestamp,
  heartbeatAt: Timestamp,
  now: Date,
  ttlMs: number = resolveClaimTtlMs(),
): { claimState: ClaimState; claimExpiresAt: string | null } {
  const ts = heartbeatAt ?? claimedAt;
  const none = { claimState: "none" as const, claimExpiresAt: null };
  if (!ts) return none;
  const tsMs = new Date(ts).getTime();
  if (Number.isNaN(tsMs)) return none;
  const ageMs = now.getTime() - tsMs;
  const state: ClaimState =
    ageMs >= ttlMs ? "stale" : ageMs >= ttlMs / 2 ? "aging" : "fresh";
  return {
    claimState: state,
    claimExpiresAt: new Date(tsMs + ttlMs).toISOString(),
  };
}

/**
 * Adds `claimState` / `claimExpiresAt` to a Task or PullRequest read. A record
 * carrying neither timestamp key (a partial/projected row) is returned
 * untouched rather than misreported as `none`.
 */
export function withClaimState<
  T extends { claimedAt?: Timestamp; heartbeatAt?: Timestamp },
>(
  record: T,
  now: Date = new Date(),
  ttlMs: number = resolveClaimTtlMs(),
): T & { claimState: ClaimState; claimExpiresAt: string | null } {
  if (!("claimedAt" in record) && !("heartbeatAt" in record)) {
    return record as T & {
      claimState: ClaimState;
      claimExpiresAt: string | null;
    };
  }
  return {
    ...record,
    ...claimState(record.claimedAt, record.heartbeatAt, now, ttlMs),
  };
}
