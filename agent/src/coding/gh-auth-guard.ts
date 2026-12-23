import { GhAuthError } from "@app-vitals/agent-runtime/gh-helpers";

/** Minimum gap between `[gh-auth]` warnings per process. */
export const GH_AUTH_WARN_INTERVAL_MS = 15 * 60 * 1000;

/** Backoff used when GitHub's reset time cannot be looked up. */
export const RATE_LIMIT_FALLBACK_MS = 10 * 60 * 1000;
/** Upper bound on the reset-based wait (jitter is added on top). */
export const RATE_LIMIT_MAX_BACKOFF_MS = 60 * 60 * 1000;
/** Random 0..this is added so agents sharing one GitHub user do not resume together. */
export const RATE_LIMIT_JITTER_MAX_MS = 60 * 1000;

/**
 * Builds the real GraphQL rate-limit reset lookup. `gh api rate_limit` is
 * exempt from the rate limit; `reset` is epoch seconds, returned as epoch ms.
 */
export function createGraphqlResetLookup(deps: {
  ghJson: <T>(args: string[], owner: string) => Promise<T>;
  getOwner: () => string | undefined;
}): () => Promise<number | undefined> {
  return async () => {
    const owner = deps.getOwner();
    if (!owner) return undefined;
    const res = await deps.ghJson<{
      resources?: { graphql?: { reset?: number } };
    }>(["api", "rate_limit"], owner);
    const reset = res.resources?.graphql?.reset;
    return typeof reset === "number" ? reset * 1000 : undefined;
  };
}

const RATE_LIMIT_RE = /API rate limit (already )?exceeded/i;

/** The slice of CronRunReporter the guard needs to record a skipped run. */
export interface RateLimitRunReporter {
  createRun(cronId: string, startedAt: Date): Promise<string | null>;
  skipRun(
    cronId: string,
    runId: string | null,
    completedAt: Date,
    skipReason: string,
  ): Promise<void>;
}

/** The slice of the Sentry client the guard needs to count an episode. */
export interface RateLimitMetricsClient {
  captureException?: (err: unknown) => void;
  metrics?: {
    count: (
      name: string,
      value: number,
      options?: { attributes?: Record<string, string | number> },
    ) => void;
  };
}

export interface GhAuthGuardDeps {
  agentName: string;
  agentId?: string;
  now?: () => number;
  warn?: (message: string) => void;
  /** Returns [0, 1); defaults to Math.random. */
  random?: () => number;
  /** GraphQL rate-limit reset as epoch ms, or undefined when unknown. May throw. */
  getRateLimitReset?: () => Promise<number | undefined>;
  /** GitHub owner for the metric attribute. */
  getOwner?: () => string | undefined;
  cronRunReporter?: RateLimitRunReporter;
  sentryClient?: RateLimitMetricsClient;
}

/**
 * Wrap a loop tick so a GitHub 401 (GhAuthError) logs a rate-limited
 * `[gh-auth]` warning and skips the tick instead of reaching
 * reportCronFailure/Sentry. A GitHub rate-limit error starts a backoff
 * episode: ticks return immediately (no GitHub or task-store calls) until
 * the GraphQL reset (fallback 10 min, capped at 60 min) plus 0-60s jitter,
 * reporting once per episode. Every other error rethrows unchanged.
 */
export function withGhAuthGuard(
  tick: () => Promise<void>,
  deps: GhAuthGuardDeps,
): (cronId?: string) => Promise<void> {
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? ((m: string) => console.warn(m));
  const random = deps.random ?? Math.random;
  let lastWarnAt: number | undefined;
  let skipUntil = 0;

  async function resolveResetAt(): Promise<number | undefined> {
    try {
      const at = await deps.getRateLimitReset?.();
      return typeof at === "number" && Number.isFinite(at) ? at : undefined;
    } catch {
      return undefined;
    }
  }

  async function startBackoff(err: Error, cronId?: string): Promise<void> {
    const t = now();
    const resetAt = await resolveResetAt();
    const base = Math.min(
      resetAt === undefined ? t + RATE_LIMIT_FALLBACK_MS : resetAt,
      t + RATE_LIMIT_MAX_BACKOFF_MS,
    );
    skipUntil =
      Math.max(base, t) + Math.floor(random() * RATE_LIMIT_JITTER_MAX_MS);
    const until = new Date(skipUntil).toISOString();
    const owner = deps.getOwner?.() ?? "unknown";
    const agentId = deps.agentId ?? deps.agentName;

    // Best-effort side effects: none may throw out of the guard.
    try {
      warn(
        `[gh-rate-limit] agent=${deps.agentName} GitHub rate limit hit; skipping loop ticks until ${until}: ${err.message}`,
      );
    } catch {}
    try {
      deps.sentryClient?.metrics?.count("gh_rate_limited", 1, {
        attributes: { agent_id: agentId, owner },
      });
    } catch {}
    if (deps.cronRunReporter && cronId) {
      try {
        const runId = await deps.cronRunReporter.createRun(cronId, new Date(t));
        await deps.cronRunReporter.skipRun(
          cronId,
          runId,
          new Date(t),
          `gh:rate-limited until ${until}`,
        );
      } catch {}
    }
  }

  return async (cronId?: string) => {
    if (now() < skipUntil) return;
    try {
      await tick();
    } catch (err) {
      if (err instanceof GhAuthError) {
        const t = now();
        if (
          lastWarnAt === undefined ||
          t - lastWarnAt >= GH_AUTH_WARN_INTERVAL_MS
        ) {
          lastWarnAt = t;
          warn(
            `[gh-auth] agent=${deps.agentName} GitHub auth failed (401); skipping loop tick: ${err.message}`,
          );
        }
        return;
      }
      if (err instanceof Error && RATE_LIMIT_RE.test(err.message)) {
        await startBackoff(err, cronId);
        return;
      }
      throw err;
    }
  };
}
