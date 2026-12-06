/**
 * admin/src/coding/system-cron-docs.ts
 * Plain-English catalogue of the default system crons (SCU-2.1), shown in the
 * info tooltip on each cron card on /admin/settings/system-crons. Keys are the
 * cron ids seeded by DEFAULT_SYSTEM_CRONS in task-store/src/system-cron-service.ts.
 * Unknown (operator-created) ids simply have no entry.
 */

/** Base URL of the system-crons docs page; the single definition. */
export const SYSTEM_CRONS_DOCS_URL =
  "https://shipwrightharness.com/docs/system-crons/";

export interface SystemCronDoc {
  summary: string;
  /** Fragment on SYSTEM_CRONS_DOCS_URL; equals the cron id. */
  docsAnchor: string;
}

export const SYSTEM_CRON_DOCS: Readonly<Record<string, SystemCronDoc>> = {
  "docs-freshness": {
    summary:
      "Checks that a repo's docs still match its code, opens a pull request refreshing what has gone stale, and queues tasks for docs that are missing. While it is off, which is the default, no check is queued for any repo.",
    docsAnchor: "docs-freshness",
  },
  "test-readiness": {
    summary:
      "Works out what a repo should test, designs the target test system, and queues tasks to close the gaps. Turn it off to stop the daily runs; tasks already queued stay in the queue.",
    docsAnchor: "test-readiness",
  },
  "entropy-patrol": {
    summary:
      "Scans a repo against its golden principles and a built-in tooling baseline, then queues one task for each violated rule that is worth a pull request. While it is off, the repo is not scanned and no entropy tasks are queued.",
    docsAnchor: "entropy-patrol",
  },
  environments: {
    summary:
      "Checks a repo for seven environment basics, from a committed lockfile to a staged or canary deploy, and queues one task per gap. While it is off, the default, no scan runs and nothing is queued.",
    docsAnchor: "environments",
  },
  "agent-readiness": {
    summary:
      "Scores a repo from Level 0 to 5 against the agent-readiness catalogue and records a readiness snapshot, without creating tasks or editing files. Turned off, repos are no longer scored and their readiness reading goes stale after 7 days.",
    docsAnchor: "agent-readiness",
  },
  "security-patrol": {
    summary:
      "Scans a repo for leaked secrets, vulnerable dependencies and images, and risky patterns, then queues fix tasks, one per rule, and routes leaked credentials to a person. While it is off, which is the default, the repo is not scanned and nothing is queued.",
    docsAnchor: "security-patrol",
  },
  "duplication-patrol": {
    summary:
      "Finds the same logic written independently in more than one place in a repo, watches each pattern across weekly runs, and queues a task to merge it once it has recurred in a stable shape. Turn it off and no new scans are queued.",
    docsAnchor: "duplication-patrol",
  },
  "error-patrol": {
    summary:
      "Each day, records the new and regressed Sentry errors that map to a repo, queues a fix task for each one that has no task yet, and resolves each Sentry issue once its fix is deployed. Turn it off and the schedule stops queuing patrol runs; it is off by default.",
    docsAnchor: "error-patrol",
  },
};

/** The catalogue entry for a cron id, or undefined when it has none. */
export function systemCronDocs(id: string): SystemCronDoc | undefined {
  return Object.hasOwn(SYSTEM_CRON_DOCS, id) ? SYSTEM_CRON_DOCS[id] : undefined;
}
