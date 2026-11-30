import { GhAuthError } from "@app-vitals/agent-runtime/gh-helpers";

/** Minimum gap between `[gh-auth]` warnings per process. */
export const GH_AUTH_WARN_INTERVAL_MS = 15 * 60 * 1000;

export interface GhAuthGuardDeps {
  agentName: string;
  now?: () => number;
  warn?: (message: string) => void;
}

/**
 * Wrap a loop tick so a GitHub 401 (GhAuthError) logs a rate-limited
 * `[gh-auth]` warning and skips the tick instead of reaching
 * reportCronFailure/Sentry. Every other error rethrows unchanged.
 */
export function withGhAuthGuard(
  tick: () => Promise<void>,
  deps: GhAuthGuardDeps,
): () => Promise<void> {
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? ((m: string) => console.warn(m));
  let lastWarnAt: number | undefined;
  return async () => {
    try {
      await tick();
    } catch (err) {
      if (!(err instanceof GhAuthError)) throw err;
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
    }
  };
}
