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
  "tasks-state-ready": {
    summary:
      "Tasks that are waiting to be picked up and have nothing blocking them.",
    anchor: "tasks-state-ready",
  },
  "tasks-state-in-progress": {
    summary:
      "Tasks an agent has claimed or that have an open pull request still moving through review.",
    anchor: "tasks-state-in-progress",
  },
  "tasks-state-blocked": {
    summary:
      "Tasks that cannot move forward: they wait on another task, on a person (HITL), or are marked blocked.",
    anchor: "tasks-state-blocked",
  },
  "tasks-state-closed": {
    summary:
      "Tasks that are finished: merged, done, deployed, released or cancelled.",
    anchor: "tasks-state-closed",
  },
  "tasks-board-planning": {
    summary:
      "Initiatives: larger pieces of work that are still being planned into tasks.",
    anchor: "tasks-board-planning",
  },
  "tasks-board-queued": {
    summary:
      "Ready tasks that no one has started yet, waiting for an agent to pick them up.",
    anchor: "tasks-board-queued",
  },
  "tasks-board-in-progress": {
    summary:
      "Tasks an agent is working on, or whose pull request is open or approved but not yet merged.",
    anchor: "tasks-board-in-progress",
  },
  "tasks-board-blocked-hitl": {
    summary:
      "Tasks that are stuck: blocked by another task, waiting on a human (HITL), or whose pull request is blocked.",
    anchor: "tasks-board-blocked-hitl",
  },
  "tasks-board-ideas": {
    summary:
      "Rough ideas that have not been turned into initiatives yet. This column only shows when Show ideas is ticked.",
    anchor: "tasks-board-ideas",
  },
  "tasks-filter-hitl": {
    summary:
      "Human in the loop. Yes shows only tasks that need a person to act; No hides them.",
    anchor: "tasks-filter-hitl",
  },
  "tasks-filter-status": {
    summary:
      "The task's stage: merged means its pull request landed on main, done means the work is finished, deployed means the change is live, and released means it shipped in a release.",
    anchor: "tasks-filter-status",
  },
  "tasks-filter-kind": {
    summary:
      "The type of task: Dev (code work), PRD (a product spec), Initiative (a larger planned effort) or Idea (an unplanned suggestion).",
    anchor: "tasks-filter-kind",
  },
  "tasks-filter-source": {
    summary:
      "Limits the list to tasks created from one source, such as a plan, a spec or a person.",
    anchor: "tasks-filter-source",
  },
  "tasks-filter-session": {
    summary:
      "Limits the list to tasks that belong to one planning session. Enter the session id.",
    anchor: "tasks-filter-session",
  },
  "tasks-col-assignee": {
    summary:
      "The agent working on the task, or the one it is assigned to. Not the same as Owner.",
    anchor: "tasks-col-assignee",
  },
  "tasks-col-owner": {
    summary:
      "The person responsible for the task. Agents do the work; the owner is who answers for it.",
    anchor: "tasks-col-owner",
  },
  "tasks-col-source": {
    summary:
      "Where the task came from, for example a plan or spec. A link opens the session's documents.",
    anchor: "tasks-col-source",
  },
  "tasks-col-origin": {
    summary:
      "What prompted the task: the kind of thing it came from and a reference to it.",
    anchor: "tasks-col-origin",
  },
  "tasks-action-release": {
    summary:
      "Gives a task an agent has claimed back to the queue so another agent can pick it up.",
    anchor: "tasks-action-release",
  },
  "tasks-action-promote": {
    summary:
      "Turns an idea into an initiative so it can be planned into tasks.",
    anchor: "tasks-action-promote",
  },
  "tasks-quick-add-kind": {
    summary:
      "Whether the new item is an Initiative (a larger effort to plan) or an Idea (a rough suggestion to revisit later).",
    anchor: "tasks-quick-add-kind",
  },
  "tasks-quick-add-account": {
    summary:
      "Which account the new task belongs to. Auto (by repo) picks the account that owns the repo, and asks you to choose if it cannot tell.",
    anchor: "tasks-quick-add-account",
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
