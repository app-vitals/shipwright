/**
 * agent/src/coding/system-cron-failure-reporter.ts
 * Captures a Sentry exception when a system-cron scan task ends blocked, so a
 * failing patrol shows up in error tracking like any other agent error.
 */

import { scrubSecrets, type Task } from "./check-helpers.ts";

/** Longest block reason put in the captured message, in characters. */
const REASON_LIMIT = 300;

export interface SystemCronFailureReporterDeps {
  getTask: (taskId: string) => Promise<Task | null>;
  /** Undefined when Sentry is not configured. */
  sentryClient?: {
    captureException(error: unknown, hint?: { fingerprint: string[] }): unknown;
  };
}

/**
 * Returns a check to run once after a command dispatch. The fingerprint is per
 * cron and repo, so repeats group into one issue. Never throws.
 */
export function createSystemCronFailureReporter(
  deps: SystemCronFailureReporterDeps,
): (taskId: string) => Promise<void> {
  const { getTask, sentryClient } = deps;
  return async (taskId) => {
    if (!sentryClient) return;
    try {
      const task = await getTask(taskId);
      if (task?.status !== "blocked" || task.source !== "system-cron") return;
      const { originRef: cronId, repo } = task;
      if (!cronId || !repo) return;
      // Scrub before truncating, so a cut can't expose part of a secret.
      const reason = scrubSecrets(
        task.blockedReason || "no reason recorded",
      ).slice(0, REASON_LIMIT);
      const error = new Error(
        `system cron ${cronId} blocked for ${repo}: ${reason}`,
      );
      error.name = "SystemCronBlockedError";
      sentryClient.captureException(error, {
        fingerprint: ["system-cron-blocked", cronId, repo.toLowerCase()],
      });
    } catch (err) {
      console.warn(
        `[system-cron-failure-reporter] check failed for ${taskId}: ${err instanceof Error ? err.message : String(err)} — swallowing`,
      );
    }
  };
}
