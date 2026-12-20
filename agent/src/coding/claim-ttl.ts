import { DEFAULT_CLAUDE_TIMEOUT_MS } from "@app-vitals/agent-lib/claude-timeout";

/** Extra headroom added on top of the session timeout (5min). */
export const CLAIM_TTL_BUFFER_MS = 300_000;

/**
 * Default claim TTL: how long a claim (Task or PR review/patch/deploy) remains
 * valid without a heartbeat before it's eligible for reaping. Must exceed
 * DEFAULT_CLAUDE_TIMEOUT_MS so a claim isn't reaped mid-session.
 */
export const DEFAULT_CLAIM_TTL_MS =
  DEFAULT_CLAUDE_TIMEOUT_MS + CLAIM_TTL_BUFFER_MS;

/**
 * Resolve the effective claim TTL: SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS when set,
 * otherwise DEFAULT_CLAIM_TTL_MS. Parsed with `Number(...)` (unset → default).
 */
export function resolveClaimTtlMs(
  env: Record<string, string | undefined> = process.env,
): number {
  return Number(env.SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS ?? DEFAULT_CLAIM_TTL_MS);
}
