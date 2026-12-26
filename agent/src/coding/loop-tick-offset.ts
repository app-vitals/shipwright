/**
 * agent/src/coding/loop-tick-offset.ts
 *
 * Stable per-agent delay applied before each loop tick. Every agent's loop
 * cron fires at the top of the minute, so without it all agents hit the
 * task-store in the same second. The offset is a pure function of the agent
 * id: each agent's cadence is unchanged, only shifted, and agents spread
 * across the window.
 */

/** Exclusive upper bound of the offset. */
export const LOOP_TICK_OFFSET_WINDOW_MS = 20_000;

/** FNV-1a 32-bit hash. */
function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/** Deterministic offset in [0, 20000) ms for an agent id; 0 when the id is missing. */
export function loopTickOffsetMs(agentId: string | undefined): number {
  if (!agentId) return 0;
  return fnv1a(agentId) % LOOP_TICK_OFFSET_WINDOW_MS;
}
