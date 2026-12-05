/**
 * admin/src/coding/help-catalogue.ts
 * Plain-English catalogue for the admin console's help tooltips. Each entry's
 * summary is the first paragraph of the matching section on the glossary page
 * (site/src/content/docs/admin-console-glossary.mdx), verbatim; the drift guard
 * in scripts/help-catalogue-docs.unit.test.ts enforces that. Keys are the
 * kebab-case anchors of the glossary sections. The site docs are never imported.
 */

import { renderInfoTip } from "@app-vitals/agent-admin/admin-ui-info-tip";

export interface HelpEntry {
  summary: string;
  /** Fragment on the glossary page; equals the entry id. */
  anchor: string;
}

/** Base URL of the glossary page; the single definition. */
export const HELP_GLOSSARY_URL =
  "https://shipwrightharness.com/docs/admin-console-glossary/";

export const HELP_CATALOGUE: Readonly<Record<string, HelpEntry>> = {
  "queue-activity": {
    summary:
      "The per-agent view of what the agent is working on now, what is waiting, and what its scheduled jobs recently did.",
    anchor: "queue-activity",
  },
  "queue-upcoming": {
    summary:
      "The ranked list of work the agent will pick up next, highest priority first.",
    anchor: "queue-upcoming",
  },
  "queue-past": {
    summary:
      "The history of the agent's scheduled job runs, newest first, with what each run did and how it ended.",
    anchor: "queue-past",
  },
  "queue-last-computed": {
    summary:
      "When the agent last reported its ranked work queue. If this is old, the list below may be out of date.",
    anchor: "queue-last-computed",
  },
  "queue-col-type": {
    summary:
      "Whether a queued item is a task from the task store or a pull request.",
    anchor: "queue-col-type",
  },
  "queue-col-phase": {
    summary:
      "The step of the delivery loop the item is waiting for: dev-task (build the task), plan (plan a session), review (review a pull request), patch (fix review findings or failing checks), or merge (merge an approved pull request).",
    anchor: "queue-col-phase",
  },
  "queue-col-age": {
    summary: "How long the item has been waiting.",
    anchor: "queue-col-age",
  },
  "queue-col-eligible-agents": {
    summary:
      "The agents that are allowed to work this item, based on their repos and settings.",
    anchor: "queue-col-eligible-agents",
  },
  "queue-col-queued-by": {
    summary:
      "The agents that currently have this item in their own queue. The same item is shown once even when several agents queued it.",
    anchor: "queue-col-queued-by",
  },
  "queue-col-outcome": {
    summary:
      "How the run ended: completed, skipped (nothing to do), failed, or unknown (no result was recorded). Skipped runs are hidden by default; select skipped in the Outcome filter to see them.",
    anchor: "queue-col-outcome",
  },
  "queue-col-duration": {
    summary:
      "How long the run took. A leading ~ means the run has no completion time, so the figure is approximate: it runs until the last heartbeat instead.",
    anchor: "queue-col-duration",
  },
  "queue-col-last-heartbeat": {
    summary:
      "When the run last reported progress. A run that stopped reporting may be stalled or have crashed. A dash means it never reported one.",
    anchor: "queue-col-last-heartbeat",
  },
  "queue-col-tokens": {
    summary:
      "Input and output tokens the run used, summed across all models. A dash means no usage was recorded.",
    anchor: "queue-col-tokens",
  },
  "queue-col-model": {
    summary: "The AI models the run used, with the cost of each in US dollars.",
    anchor: "queue-col-model",
  },
  "queue-col-session": {
    summary:
      "The first eight characters of the run's session id; hover for the full id. A dash means the run had no session.",
    anchor: "queue-col-session",
  },
  "queue-filter-cron": {
    summary:
      "Limits the run history to one scheduled job. Leave it on Any to see runs from every job.",
    anchor: "queue-filter-cron",
  },
  "queue-filter-outcome": {
    summary:
      "Limits the run history to the selected outcomes. Hold Ctrl or Cmd to pick several. Skipped runs are hidden until you select skipped.",
    anchor: "queue-filter-outcome",
  },
  "review-cycles": {
    summary:
      "How many times a task's pull request has gone through a review pass. A high count usually means the reviewer keeps finding new issues after each update.",
    anchor: "review-cycles",
  },
  "patch-cycles": {
    summary:
      "How many times the agent has pushed fixes to a task's pull request in response to review findings, conflicts, or failing checks. It resets nothing; it only counts up.",
    anchor: "patch-cycles",
  },
  "sessions-pager": {
    summary:
      "The sessions list loads one page at a time. Use the pager to move between pages; totals and filters apply to the whole list, not just the page on screen.",
    anchor: "sessions-pager",
  },
  "pr-review-state": {
    summary:
      "Where a pull request stands in review: waiting for a review, reviewed with findings, or approved.",
    anchor: "pr-review-state",
  },
  "verification-checks": {
    summary:
      "The lint, typecheck, test, and coverage results an agent records for a task before opening its pull request.",
    anchor: "verification-checks",
  },
  "system-crons": {
    summary:
      "Built-in scheduled jobs that the platform runs for every agent, such as the work-queue loop. You can enable or disable them in settings.",
    anchor: "system-crons",
  },
  notifications: {
    summary:
      "Alerts the console raises when a session or task needs a person, such as a blocked task waiting for a decision.",
    anchor: "notifications",
  },
  "agent-members": {
    summary:
      "People who can see a specific agent in the console without being full admins.",
    anchor: "agent-members",
  },
  "admin-allowlist": {
    summary:
      "The list of email addresses allowed to sign in as full admins of the console.",
    anchor: "admin-allowlist",
  },
};

/** Look up a help entry; unknown ids and prototype keys (e.g. 'constructor') return undefined. */
export function lookupHelp(id: string): HelpEntry | undefined {
  return Object.hasOwn(HELP_CATALOGUE, id) ? HELP_CATALOGUE[id] : undefined;
}

/**
 * Render the shared info tooltip for a catalogue id (popover id `help-${id}`),
 * linking to the glossary section. `summary` overrides the catalogue text for
 * a page-specific variant. Unknown ids render nothing so a stale reference
 * never breaks a page.
 */
export function renderHelpTip(
  id: string,
  label: string,
  opts: { align?: "start" | "end"; summary?: string } = {},
): string {
  const entry = lookupHelp(id);
  if (!entry) return "";
  return renderInfoTip({
    id: `help-${id}`,
    label,
    summary: opts.summary ?? entry.summary,
    docsHref: `${HELP_GLOSSARY_URL}#${entry.anchor}`,
    align: opts.align,
  });
}
