import { ClaudeRunError } from "@app-vitals/agent-runtime/claude";

/** Probe interval when the reset time is unparseable or more than 24h away. */
export const CLAUDE_QUOTA_FALLBACK_MS = 60 * 60 * 1000;
/** Random 0..this is added so resumed agents do not all probe together. */
export const CLAUDE_QUOTA_JITTER_MAX_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const LIMIT_RE = /hit your .*limit/i;
const RESET_RE = /resets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(UTC\)/i;

/** True for the Claude 429 weekly/usage-limit failure (VITALS-OS-65). */
export function isClaudeQuotaError(err: unknown): err is ClaudeRunError {
  return (
    err instanceof ClaudeRunError &&
    err.apiErrorStatus === 429 &&
    LIMIT_RE.test(err.message)
  );
}

/**
 * Parses "resets 8pm (UTC)" / "resets 8:30pm (UTC)" into the next occurrence
 * of that UTC time strictly after `nowMs` (epoch ms), or undefined.
 */
export function parseQuotaResetAt(
  message: string,
  nowMs: number,
): number | undefined {
  const m = RESET_RE.exec(message);
  if (!m) return undefined;
  const hour12 = Number(m[1]);
  const minute = m[2] === undefined ? 0 : Number(m[2]);
  if (hour12 < 1 || hour12 > 12 || minute > 59) return undefined;
  const hour = (hour12 % 12) + (m[3].toLowerCase() === "pm" ? 12 : 0);
  const d = new Date(nowMs);
  let at = Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate(),
    hour,
    minute,
  );
  if (at <= nowMs) at += DAY_MS;
  return at;
}

/** Resume time: parsed reset when within 24h, else now + 60 min; plus jitter. */
export function computeQuotaResumeAt(
  message: string,
  nowMs: number,
  random: () => number = Math.random,
): number {
  const reset = parseQuotaResetAt(message, nowMs);
  const base =
    reset !== undefined && reset - nowMs <= DAY_MS
      ? reset
      : nowMs + CLAUDE_QUOTA_FALLBACK_MS;
  return base + Math.floor(random() * CLAUDE_QUOTA_JITTER_MAX_MS);
}
