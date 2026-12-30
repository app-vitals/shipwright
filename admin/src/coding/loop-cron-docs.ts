/**
 * admin/src/coding/loop-cron-docs.ts
 * Plain-English catalogue of the agent's own crons (the loop, its phases and
 * the maintenance crons), shown in the info tooltip beside each row of the
 * Cron Jobs card on the agent detail page. Keys are the cron names seeded by
 * coding-specialty-defaults.ts. Every seeded cron has an entry; the drift guard
 * fails when one is added without it.
 *
 * Each summary is also the first paragraph of that cron's section on the docs
 * page, word for word (scripts/loop-cron-docs.unit.test.ts keeps them equal).
 */

/** Base URL of the cron-jobs docs page; the single definition. */
export const LOOP_CRON_DOCS_URL =
  "https://shipwrightharness.com/docs/cron-jobs/";

export interface LoopCronDoc {
  /** One or two sentences, at most 280 characters. */
  summary: string;
  /** Fragment on LOOP_CRON_DOCS_URL; equals the cron name. */
  docsAnchor: string;
}

export const LOOP_CRON_DOCS: Readonly<Record<string, LoopCronDoc>> = {
  "shipwright-loop": {
    summary:
      "The master switch for autonomous work: every minute it picks the oldest ready task or pull request across the enabled phases, runs that phase, and repeats until nothing is left. Turn it off and no phase runs.",
    docsAnchor: "shipwright-loop",
  },
  "shipwright-dev-task": {
    summary:
      "Builds the next ready task the loop selects and opens a pull request for it: code and tests, a cleanup pass, checks against the acceptance criteria, then CI. Turn it off to stop the agent starting new tasks.",
    docsAnchor: "shipwright-dev-task",
  },
  "shipwright-review": {
    summary:
      "Reviews the open pull request the loop selects: reads the change in context, keeps only findings above your confidence threshold, and posts an approval or comments to GitHub. Turn it off to review pull requests yourself.",
    docsAnchor: "shipwright-review",
  },
  "shipwright-patch": {
    summary:
      "Fixes the pull request the loop selects: resolves merge conflicts, answers review findings with a fix or a written rebuttal, and repairs failing CI. Turn it off to handle review feedback and broken builds yourself.",
    docsAnchor: "shipwright-patch",
  },
  "shipwright-merge": {
    summary:
      "Squash-merges the pull request the loop selects once it is approved and every check is green, marks its tasks merged, then watches CI on the merge commit. Turn it off to merge pull requests yourself.",
    docsAnchor: "shipwright-merge",
  },
  "shipwright-plan": {
    summary:
      "Turns the spec task the loop selects into a plan and a queue of tasks with no one in the loop: sensible defaults are logged, real contradictions stop for a person. Off by default, and it also needs an agent environment setting.",
    docsAnchor: "shipwright-plan",
  },
  "shipwright-command": {
    summary:
      "Runs the command task the loop selects: executes the command the task describes and reports the result back on the task. On by default for new agents; turn it off to stop the agent working through queued command tasks.",
    docsAnchor: "shipwright-command",
  },
  "learn-dream": {
    summary:
      "Once a week, reads the agent's recent session transcripts for patterns that recurred across sessions and queues each durable learning as a task, so nothing changes in a repo without a pull request. Runs on its own schedule, not through the loop.",
    docsAnchor: "learn-dream",
  },
  "leak-patrol": {
    summary:
      "Each night, scans the agent's own session transcripts for the exact values of its credential environment variables and files one task for a person to rotate each leaked key. Off by default; while it is off, no transcript is checked.",
    docsAnchor: "leak-patrol",
  },
};

/** The catalogue entry for a cron name, or undefined when it has none. */
export function loopCronDocs(name: string): LoopCronDoc | undefined {
  return Object.hasOwn(LOOP_CRON_DOCS, name) ? LOOP_CRON_DOCS[name] : undefined;
}

/** Tooltip help for a cron name in the shape the platform's cron defaults take. */
export function loopCronHelp(
  name: string,
): { summary: string; docsHref: string } | undefined {
  const doc = loopCronDocs(name);
  if (!doc) return undefined;
  return {
    summary: doc.summary,
    docsHref: `${LOOP_CRON_DOCS_URL}#${doc.docsAnchor}`,
  };
}
