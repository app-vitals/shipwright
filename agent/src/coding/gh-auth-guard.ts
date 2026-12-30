import type { AgentConditions } from "@app-vitals/agent-runtime/agent-extension";
import {
  GhAuthError,
  GhNoTokenError,
} from "@app-vitals/agent-runtime/gh-helpers";

/** Condition types reported to the agent; each pauses only the loop. */
export const GH_LOGIN_REJECTED_CONDITION = "gh-login-rejected";
export const GH_NO_LOGIN_CONDITION = "gh-no-login";
export const GH_RATE_LIMITED_CONDITION = "gh-rate-limited";

/** How long the login must be missing before it is flagged. */
export const GH_NO_LOGIN_AFTER_MS = 10 * 60 * 1000;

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

/**
 * Builds the login probe: one `gh api rate_limit` per owner, which costs no
 * rate limit and fails like any other call on a rejected or missing login.
 * Every owner is asked, so one org's bad login is not hidden by another's good
 * one. Resolves false when there is no owner to ask for.
 */
export function createLoginProbe(deps: {
  ghJson: <T>(args: string[], owner: string) => Promise<T>;
  getOwners: () => string[];
}): () => Promise<boolean> {
  return async () => {
    const owners = deps.getOwners();
    for (const owner of owners) {
      await deps.ghJson(["api", "rate_limit"], owner);
    }
    return owners.length > 0;
  };
}

const RATE_LIMIT_RE = /API rate limit (already )?exceeded/i;

/** A tick resolves "skipped" when it returned without reaching GitHub. */
export type LoopTickResult = "skipped" | undefined;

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
  /**
   * The agent's condition list. When present the agent pauses the loop and
   * records the outage, so the guard keeps no pause timer and reports nothing.
   */
  conditions?: Pick<AgentConditions, "start" | "end" | "list">;
  /** See createLoginProbe. Only used with `conditions`. */
  probeLogin?: () => Promise<boolean>;
  /** Only used without `conditions`. */
  cronRunReporter?: RateLimitRunReporter;
  /** Only used without `conditions`. */
  sentryClient?: RateLimitMetricsClient;
}

export interface GuardedTick {
  (cronId?: string): Promise<void>;
  /**
   * Probes the login while a login problem is open, and ends what it shows to
   * be over. A no-op otherwise, during a rate limit, and without `conditions`.
   */
  checkLogin(): Promise<void>;
}

/**
 * Wrap a loop tick so GitHub problems never reach reportCronFailure/Sentry.
 *
 * With `deps.conditions` (the agent pauses the loop and records each outage):
 * - rejected login (GhAuthError): a condition with no end time. It ends when an
 *   hourly try works, or when the probe sees a rejected login start working. A
 *   probe that works without having seen the rejection ends it once per outage.
 * - no login (GhNoTokenError): the same, but only once it has lasted 10
 *   minutes, and it ends as soon as the probe or a tick finds a login.
 * - rate limit: a condition ending at the GraphQL reset (fallback 10 min,
 *   capped at 60 min) plus 0-60s jitter.
 *
 * Without it (an older runtime) the guard does the pausing itself: a 401 logs
 * a rate-limited `[gh-auth]` warning and skips the tick; a rate limit skips
 * ticks for the same wait, reporting once per episode.
 *
 * Every other error rethrows unchanged.
 */
export function withGhAuthGuard(
  tick: () => Promise<LoopTickResult> | Promise<void>,
  deps: GhAuthGuardDeps,
): GuardedTick {
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? ((m: string) => console.warn(m));
  const random = deps.random ?? Math.random;
  const { conditions } = deps;
  // Fallback state (no conditions).
  let lastWarnAt: number | undefined;
  let skipUntil = 0;
  // Condition state.
  let noLoginSince: number | undefined;
  /** The probe has failed since the rejected-login condition started. */
  let probeSawRejection = false;
  /**
   * This outage's one early retry is used: a probe that never saw the
   * rejection ended the condition. Reset only when a tick proves the login.
   */
  let earlyRetryUsed = false;
  let probing: Promise<void> | undefined;

  const isCurrent = (type: string) =>
    conditions?.list().some((c) => c.type === type) ?? false;

  function endNoLogin(): void {
    noLoginSince = undefined;
    conditions?.end(GH_NO_LOGIN_CONDITION);
  }

  function endRejected(): void {
    probeSawRejection = false;
    conditions?.end(GH_LOGIN_REJECTED_CONDITION);
  }

  /** A tick reached GitHub with an accepted login, so any outage is over. */
  function loginAccepted(): void {
    earlyRetryUsed = false;
    endNoLogin();
    endRejected();
  }

  function onNoLogin(): void {
    noLoginSince ??= now();
    if (now() - noLoginSince < GH_NO_LOGIN_AFTER_MS) return;
    // The rejected login is gone, so that condition is over.
    endRejected();
    conditions?.start({
      type: GH_NO_LOGIN_CONDITION,
      pauses: "loop",
      reason: "No GitHub login is available.",
    });
  }

  async function onRejected(): Promise<void> {
    endNoLogin();
    const isNew = !isCurrent(GH_LOGIN_REJECTED_CONDITION);
    if (isNew) probeSawRejection = false;
    conditions?.start({
      type: GH_LOGIN_REJECTED_CONDITION,
      pauses: "loop",
      reason: "GitHub rejected the login.",
    });
    // Baseline: does the probe see this rejection at all?
    if (isNew) await checkLogin();
  }

  async function probe(run: () => Promise<boolean>): Promise<void> {
    try {
      if (!(await run())) return;
      endNoLogin();
      if (!isCurrent(GH_LOGIN_REJECTED_CONDITION)) return;
      // A probe that never failed cannot tell a brief 401 from a rejection it
      // does not see. Let one tick find out; if that is rejected too, wait for
      // the hourly try, or the condition would restart on every tick.
      if (!probeSawRejection) {
        if (earlyRetryUsed) return;
        earlyRetryUsed = true;
      }
      endRejected();
    } catch (err) {
      if (err instanceof GhAuthError) {
        endNoLogin();
        probeSawRejection = true;
      } else if (err instanceof GhNoTokenError) {
        probeSawRejection = true;
        if (noLoginSince !== undefined) onNoLogin();
      }
      // Anything else says nothing about the login.
    }
  }

  function checkLogin(): Promise<void> {
    const run = deps.probeLogin;
    if (!conditions || !run || isCurrent(GH_RATE_LIMITED_CONDITION)) {
      return Promise.resolve();
    }
    const open =
      noLoginSince !== undefined ||
      isCurrent(GH_NO_LOGIN_CONDITION) ||
      isCurrent(GH_LOGIN_REJECTED_CONDITION);
    if (!open) return Promise.resolve();
    probing ??= probe(run).finally(() => {
      probing = undefined;
    });
    return probing;
  }

  async function resolveResetAt(): Promise<number | undefined> {
    try {
      const at = await deps.getRateLimitReset?.();
      return typeof at === "number" && Number.isFinite(at) ? at : undefined;
    } catch {
      return undefined;
    }
  }

  /** Epoch ms at which the loop may call GitHub again, counted from `t`. */
  async function resumeAt(t: number): Promise<number> {
    const resetAt = await resolveResetAt();
    const base = Math.min(
      resetAt === undefined ? t + RATE_LIMIT_FALLBACK_MS : resetAt,
      t + RATE_LIMIT_MAX_BACKOFF_MS,
    );
    return Math.max(base, t) + Math.floor(random() * RATE_LIMIT_JITTER_MAX_MS);
  }

  async function startBackoff(err: Error, cronId?: string): Promise<void> {
    const t = now();
    skipUntil = await resumeAt(t);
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

  async function startRateLimited(): Promise<void> {
    // GitHub answered with a limit, so the login itself was accepted.
    loginAccepted();
    const endsAt = new Date(await resumeAt(now()));
    conditions?.start({
      type: GH_RATE_LIMITED_CONDITION,
      pauses: "loop",
      reason: `GitHub rate limit hit; the loop waits until ${endsAt.toISOString()}.`,
      endsAt,
    });
  }

  function warnRejected(err: Error): void {
    const t = now();
    if (lastWarnAt !== undefined && t - lastWarnAt < GH_AUTH_WARN_INTERVAL_MS) {
      return;
    }
    lastWarnAt = t;
    warn(
      `[gh-auth] agent=${deps.agentName} GitHub auth failed (401); skipping loop tick: ${err.message}`,
    );
  }

  const guarded = async (cronId?: string) => {
    // "Run now" bypasses the pause, but must not call GitHub during the wait.
    if (now() < skipUntil || isCurrent(GH_RATE_LIMITED_CONDITION)) return;
    try {
      if ((await tick()) !== "skipped") loginAccepted();
    } catch (err) {
      if (err instanceof GhAuthError) {
        if (conditions) await onRejected();
        else warnRejected(err);
        return;
      }
      if (conditions && err instanceof GhNoTokenError) {
        onNoLogin();
        return;
      }
      if (err instanceof Error && RATE_LIMIT_RE.test(err.message)) {
        if (conditions) await startRateLimited();
        else await startBackoff(err, cronId);
        return;
      }
      throw err;
    }
  };
  return Object.assign(guarded, { checkLogin });
}
