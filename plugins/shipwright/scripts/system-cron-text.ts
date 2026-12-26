/**
 * plugins/shipwright/scripts/system-cron-text.ts
 * Plain-English catalogue of the default system crons, shown in the info
 * tooltip on each cron card on /admin/settings/system-crons, plus one short
 * description per owning cron per readiness level. Lives beside
 * readiness-catalogue.ts so the admin app and the plugin share one source.
 * Keys are the cron ids seeded by DEFAULT_SYSTEM_CRONS in
 * task-store/src/system-cron-service.ts. Unknown (operator-created) ids
 * simply have no entry.
 */

import {
  CRON_JOINS_AT,
  READINESS_OWNERS,
  type ReadinessLevel,
  type ReadinessOwner,
} from "./readiness-catalogue.ts";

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

export interface CronLevelDoc {
  /** One or two sentences naming what the cron checks at this level. */
  description: string;
  /** Fragment on SYSTEM_CRONS_DOCS_URL: `<cron-id>-level-<n>`. */
  docsAnchor: string;
  /** True below the cron's CRON_JOINS_AT level: it has no checks here yet. */
  notYet: boolean;
}

const LEVELS: readonly ReadinessLevel[] = [1, 2, 3, 4, 5];

const NOT_YET = (level: ReadinessLevel): string =>
  `Not yet: this cron joins the ladder at Level ${level}, so nothing is checked here and the level passes automatically.`;

const LEVEL_TEXT: Readonly<
  Record<ReadinessOwner, Partial<Record<ReadinessLevel, string>>>
> = {
  "docs-freshness": {
    1: "Checks that the repo has a README.",
    2: "Checks that agent instructions exist and that the build and test commands are documented.",
    3: "Checks that the docs were refreshed by a successful run within the last two weeks.",
    4: "Checks that CI verifies the docs' links and the commands they document.",
    5: "Checks that the docs-freshness cron is switched on for the repo and keeps running, so the docs maintain themselves.",
  },
  "test-readiness": {
    1: "Checks that the repo has unit tests.",
    2: "Checks that the test suite passes from a clean checkout with a single command.",
    3: "Checks that CI runs the tests and that a smoke or end-to-end test layer exists.",
    4: "Checks that the test suite stays within its speed budget and that coverage reaches the gate's target.",
    5: "Checks that the test-readiness cron is switched on for the repo and keeps running, so the tests maintain themselves.",
  },
  "entropy-patrol": {
    1: "Checks that a linter, a type checker (where the language has one) and a formatter are configured.",
    2: "Checks that pre-commit hooks meet the standard.",
    3: "Checks that CI runs the linter and the type checker.",
    4: "Checks that the repo declares a pattern and CI runs the pattern check, that no high-severity entropy finding is open, that few source files exceed the size limit and that pattern baselines are not growing.",
    5: "Checks that the entropy-patrol cron is switched on for the repo and keeps running, so code quality maintains itself.",
  },
  "security-patrol": {
    2: "Checks that the default branch is protected and requires CI, and that a CODEOWNERS file is present.",
    3: "Checks that CI scans for secrets, known vulnerabilities and static-analysis findings, that a security contract is present, that dependency updates are automated, and that no critical finding is open.",
    4: "Checks that no high-severity security finding has stayed open beyond the allowed number of days.",
    5: "Checks that the security-patrol cron is switched on for the repo and keeps running, so security maintains itself.",
  },
  environments: {
    2: "Checks that dependencies are pinned in a lockfile, tool versions are pinned, and logging is structured.",
    3: "Checks that a preview environment comes up from a pull request's own source, and that error tracking, tracing and metrics are in place.",
    4: "Checks that the repo ships through a staged or canary deploy.",
    5: "Checks that the environments cron is switched on for the repo and keeps running, so the environment basics maintain themselves.",
  },
  "error-patrol": {
    3: "Checks that no new or regressed production error has gone untriaged for a week.",
    4: "Checks that no new or regressed production error has gone untriaged for two days.",
    5: "Checks that the error-patrol cron is switched on for the repo and keeps running, so error triage maintains itself.",
  },
  "duplication-patrol": {
    5: "Checks that no duplication pattern has stayed ready to merge for too long, that every partition has been surveyed recently, and that the duplication-patrol cron keeps running.",
  },
};

function buildLevelDocs(): Readonly<
  Record<ReadinessOwner, Readonly<Record<ReadinessLevel, CronLevelDoc>>>
> {
  const out = {} as Record<
    ReadinessOwner,
    Record<ReadinessLevel, CronLevelDoc>
  >;
  for (const cron of READINESS_OWNERS) {
    const joinsAt = CRON_JOINS_AT[cron];
    const row = {} as Record<ReadinessLevel, CronLevelDoc>;
    for (const level of LEVELS) {
      const notYet = level < joinsAt;
      row[level] = {
        description: notYet
          ? NOT_YET(joinsAt)
          : (LEVEL_TEXT[cron][level] as string),
        docsAnchor: `${cron}-level-${level}`,
        notYet,
      };
    }
    out[cron] = row;
  }
  return out;
}

/** Per owning cron and level: what the cron checks there (or "not yet"). */
export const SYSTEM_CRON_LEVEL_DOCS = buildLevelDocs();
