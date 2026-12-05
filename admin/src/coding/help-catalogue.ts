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
