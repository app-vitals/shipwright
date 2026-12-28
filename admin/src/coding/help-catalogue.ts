/**
 * admin/src/coding/help-catalogue.ts
 * Plain-English catalogue for the admin console's help tooltips. Each entry's
 * summary is the first paragraph of the matching section on the glossary page
 * (site/src/content/docs/admin-console-glossary.mdx), verbatim; the drift guard
 * in scripts/help-catalogue-docs.unit.test.ts enforces that. Keys are the
 * kebab-case anchors of the glossary sections. The site docs are never imported.
 */

import { renderInfoTip } from "@app-vitals/agent-admin/ui";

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
      "Shows the work queue each agent last reported and what its scheduled jobs recently did, for one agent or for all of them. Upcoming is that reported queue, so it only changes while the agent's shipwright-loop is switched on.",
    anchor: "queue-activity",
  },
  "tasks-overview": {
    summary:
      "The work your agents draw from, shown as a board of what is being planned, queued, in progress and blocked. The board holds open tasks only; switch to Table view to filter by state and to find closed ones.",
    anchor: "tasks-overview",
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
  "queue-upcoming": {
    summary:
      "The ranked list of work the agent will pick up next, highest priority first, then oldest first. A low-priority item older than 7 days ranks as medium (SHIPWRIGHT_PRIORITY_LOW_AGING_DAYS).",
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
  "queue-col-priority": {
    summary:
      "The priority set on the task, or on a pull request's linked task; medium when none is set. A low-priority item that has waited long enough still shows low here but is ranked as medium.",
    anchor: "queue-col-priority",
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
      "When the run last reported progress; a dash means it never reported one. A run that stopped reporting may be stalled or have crashed.",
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
      "Limits the run history to the selected outcomes; hold Ctrl or Cmd to pick several. Skipped runs are hidden until you select skipped.",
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
  "task-detail-layer": {
    summary:
      "The part of the system the task changes, such as Frontend or Backend. It tells the planner which kind of agent and tests the work needs.",
    anchor: "task-detail-layer",
  },
  "task-detail-agent-hint": {
    summary:
      "The agent the planner suggests for this task. It is only a preference: any eligible agent can still claim the task.",
    anchor: "task-detail-agent-hint",
  },
  "task-detail-claimed-by": {
    summary:
      "The agent that currently holds the task. Nobody else can pick it up until the agent finishes, or the claim expires or is released.",
    anchor: "task-detail-claimed-by",
  },
  "task-detail-complexity": {
    summary:
      "The planner's estimate of how hard the task is, on a 1 to 5 scale. Higher scores usually mean a more capable model and more review.",
    anchor: "task-detail-complexity",
  },
  "task-detail-skip-count": {
    summary:
      "How many times an agent looked at this task and passed on it. A rising count suggests the task is stuck or not workable as written.",
    anchor: "task-detail-skip-count",
  },
  "task-detail-dependencies": {
    summary:
      "Tasks that must finish before this one can start. A plain entry waits for the task to merge; @released waits until it has shipped in a release, and @deployed until the change is live.",
    anchor: "task-detail-dependencies",
  },
  "sessions-overview": {
    summary:
      "Each session is one batch of work: a set of tasks tracked together until every task has finished. Start with Waiting on you, where at least one open task needs a person.",
    anchor: "sessions-overview",
  },
  "sessions-pager": {
    summary:
      "The sessions list loads one page at a time. Use the pager to move between pages; totals and filters apply to the whole list, not just the page on screen.",
    anchor: "sessions-pager",
  },
  "sessions-section-waiting": {
    summary:
      "Sessions with at least one task that needs a person, such as a human-in-the-loop step or a blocked task or pull request. Work on these cannot move until someone acts.",
    anchor: "sessions-section-waiting",
  },
  "sessions-section-active": {
    summary:
      "Sessions whose tasks are still moving, with work in progress or ready to be picked up and nothing waiting on a person.",
    anchor: "sessions-section-active",
  },
  "sessions-section-closed": {
    summary:
      "Sessions where every task has finished. They stay listed for reference.",
    anchor: "sessions-section-closed",
  },
  "sessions-open-total": {
    summary:
      "How many of the session's tasks are still open, out of all its tasks.",
    anchor: "sessions-open-total",
  },
  "sessions-waiting-since": {
    summary:
      "When the session first started waiting on a person. It is blank for sessions that are not waiting.",
    anchor: "sessions-waiting-since",
  },
  "sessions-waiting-status": {
    summary:
      "Why the session is waiting. Blocked means a task or pull request is blocked, and wins when both apply; HITL means a task needs a human step.",
    anchor: "sessions-waiting-status",
  },
  "sessions-owner-view": {
    summary:
      "Mine lists only sessions you own. All lists every session you have access to.",
    anchor: "sessions-owner-view",
  },
  "sessions-archived": {
    summary:
      "Sessions you have archived are hidden from the main list. Use this view to find them again.",
    anchor: "sessions-archived",
  },
  "session-state": {
    summary:
      "Where the session stands: Waiting needs a person, Active has work moving, Closed has every task finished, and Empty has no tasks yet.",
    anchor: "session-state",
  },
  "session-needs-you": {
    summary:
      "The tasks in this session that are waiting on a person before the agents can continue.",
    anchor: "session-needs-you",
  },
  "session-needs-you-kind": {
    summary:
      "Why the task is waiting: HITL needs a human to do a step, Blocked is held by a blocker, and PR blocked means its pull request is stuck.",
    anchor: "session-needs-you-kind",
  },
  "session-needs-you-command": {
    summary:
      "The command to run in your agent session to deal with the task. Use Copy to paste it.",
    anchor: "session-needs-you-command",
  },
  "session-est-hours": {
    summary:
      "The planner's estimate of effort, added up across every task in the session.",
    anchor: "session-est-hours",
  },
  "session-layers": {
    summary:
      "How many distinct parts of the system, such as Frontend or Backend, the session's tasks touch.",
    anchor: "session-layers",
  },
  "session-dependency-graph": {
    summary:
      "Shows which tasks must finish before others can start, so you can see what is blocking what.",
    anchor: "session-dependency-graph",
  },
  "session-assign-to-me": {
    summary:
      "Makes you the owner of this session, so it appears under Mine in the sessions list.",
    anchor: "session-assign-to-me",
  },
  "session-documents-kind": {
    summary:
      "The type of planning document attached to the session, such as a product spec or a plan.",
    anchor: "session-documents-kind",
  },
  "session-documents-pr-status": {
    summary:
      "Whether the pull request that adds or changes the document is open, merged, or closed. Blank means no pull request is tracked.",
    anchor: "session-documents-pr-status",
  },
  "prs-overview": {
    summary:
      "The pull requests your agents are tracking, with where each one stands in review and which agent is working on it. The pages are read-only: open a row for its full record, then follow its links to GitHub, the task or the agent to act.",
    anchor: "prs-overview",
  },
  "pr-review-state": {
    summary:
      "Where a pull request stands in review: pending (waiting for a review), in progress (a review is being written), posted (reviewed, findings posted), or approved.",
    anchor: "pr-review-state",
  },
  "prs-tab-open": {
    summary:
      "Pull requests that are still open on GitHub: not yet merged or closed.",
    anchor: "prs-tab-open",
  },
  "prs-tab-merged": {
    summary: "Pull requests that have been merged into their base branch.",
    anchor: "prs-tab-merged",
  },
  "prs-tab-blocked": {
    summary:
      "Open pull requests the agents are holding back, for example while waiting on a person or another change. The reason is shown on the pull request.",
    anchor: "prs-tab-blocked",
  },
  "pr-state": {
    summary:
      "Where the pull request is on GitHub: open while it is still under review or checks, merged once it has landed, closed if it was dropped.",
    anchor: "pr-state",
  },
  "pr-claim-heartbeat": {
    summary:
      "The agent currently working on this pull request. The dot shows how recently it reported progress: fresh, aging after about half the claim time limit, or stale once the limit passes and the claim can be taken over.",
    anchor: "pr-claim-heartbeat",
  },
  "pr-staged": {
    summary:
      "Whether the agent's review is staged: written and saved but not yet posted to GitHub, waiting for a person to post it.",
    anchor: "pr-staged",
  },
  "pr-skip-count": {
    summary:
      "How many times an agent looked at this pull request and passed on it. A rising count suggests it is stuck or cannot be worked as it stands.",
    anchor: "pr-skip-count",
  },
  "pr-claimed-by": {
    summary:
      "The agent holding the pull request right now. Other agents leave it alone until the claim is released or goes stale.",
    anchor: "pr-claimed-by",
  },
  "pr-agent-id": {
    summary:
      "The agent that opened or last handled the pull request. Unlike Claimed By, it stays set after the claim is released.",
    anchor: "pr-agent-id",
  },
  "pr-last-heartbeat": {
    summary:
      "When the agent holding the claim last reported progress. A claim with an old heartbeat may be stalled and can be taken over.",
    anchor: "pr-last-heartbeat",
  },
  "verification-status-passed": {
    summary: "The check ran and succeeded.",
    anchor: "verification-status-passed",
  },
  "verification-status-failed": {
    summary:
      "The check ran and found a problem, such as a failing test or a lint error.",
    anchor: "verification-status-failed",
  },
  "verification-status-skipped": {
    summary:
      "The check did not run, usually because something it needs was missing. The reason is recorded with it.",
    anchor: "verification-status-skipped",
  },
  "verification-status-timed-out": {
    summary:
      "The check started but did not finish within its time limit, so there is no pass or fail result.",
    anchor: "verification-status-timed-out",
  },
  "verification-environmental-issues": {
    summary:
      "Why checks were skipped or timed out because of the environment rather than the code. A check that ran and found a real problem is never counted here.",
    anchor: "verification-environmental-issues",
  },
  "verification-reason-missing-tool": {
    summary:
      "A program the check needs was not installed in the agent's environment.",
    anchor: "verification-reason-missing-tool",
  },
  "verification-reason-missing-secret": {
    summary: "A credential or token the check needs was not available.",
    anchor: "verification-reason-missing-secret",
  },
  "verification-reason-missing-dependency": {
    summary:
      "A package or service the check relies on was not installed or reachable.",
    anchor: "verification-reason-missing-dependency",
  },
  "verification-reason-not-configured": {
    summary:
      "The repository has no setup for this kind of check, so there was nothing to run.",
    anchor: "verification-reason-not-configured",
  },
  "verification-reason-check-timeout": {
    summary: "The check itself ran past its time limit.",
    anchor: "verification-reason-check-timeout",
  },
  "verification-reason-install-timeout": {
    summary:
      "Installing what the check needs ran past its time limit, so the check never started.",
    anchor: "verification-reason-install-timeout",
  },
  "verification-reason-resource-limit": {
    summary:
      "The check ran out of memory, disk, or another resource in the agent's environment.",
    anchor: "verification-reason-resource-limit",
  },
  "verification-reason-learned-skip": {
    summary:
      "The agent skipped the check on purpose because the same check kept hitting environment problems on earlier runs.",
    anchor: "verification-reason-learned-skip",
  },
  "verification-by-repo": {
    summary:
      "The same status counts split by repository, shown when recent activity spans more than one.",
    anchor: "verification-by-repo",
  },
  "verification-checks": {
    summary:
      "The outcome of each local check an agent ran on a task or pull request before pushing, such as install, lint, typecheck and tests. Passed and failed mean the check ran to a result; skipped and timed out mean it did not, and any reason recorded with it says why.",
    anchor: "verification-checks",
  },
  "system-crons": {
    summary:
      "The settings page where an admin or account owner turns per-repo system crons on or off, adds custom ones, picks the repositories each covers, and checks what its recent runs did. The default crons start disabled, and each time one fires it queues one task per covered repository.",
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
  "settings-overview": {
    summary:
      "Settings groups your own preferences, your account's members and invites, and platform-wide configuration in a sidebar of three sections: Personal, Account and Platform. It lists only the pages your role may open, so a member sees fewer than an owner or a platform admin.",
    anchor: "settings-overview",
  },
  "cron-stranded": {
    summary:
      "These crons are switched on in the default account, which no agent can see, so the tasks they file go unseen. Moving them switches each one on in your account and off in the default account.",
    anchor: "cron-stranded",
  },
  "cron-schedule": {
    summary:
      "When the job fires: a cron expression (minute, hour, day, month, weekday) read in the timezone shown next to it, so the same expression fires at different absolute times in different zones.",
    anchor: "cron-schedule",
  },
  "cron-scope": {
    summary:
      "A one-line summary of which repositories the job covers: all of them, or the number of repositories picked.",
    anchor: "cron-scope",
  },
  "cron-repositories": {
    summary:
      "Whether the job runs against every repository this account has, including ones added later, or only the repositories you tick. Without the GitHub lookup App, they come from this account's agents; with it, archived ones are skipped.",
    anchor: "cron-repositories",
  },
  "cron-max-open-tasks": {
    summary:
      "The most unfinished tasks this cron should have open per repository, counting ones waiting on a person; the default is 3. Further findings wait for a later run, but critical and high security findings are filed regardless.",
    anchor: "cron-max-open-tasks",
  },
  "cron-title-template": {
    summary:
      "The title given to each task the job creates. The repo placeholder is replaced with the organisation and repository name; nothing else in the template is evaluated.",
    anchor: "cron-title-template",
  },
  "cron-description-template": {
    summary:
      "The body given to each task the job creates. The repo placeholder is replaced with the organisation and repository name; nothing else in the template is evaluated.",
    anchor: "cron-description-template",
  },
  "cron-built-in": {
    summary:
      "A cron the platform ships and keeps current for every account. Its name, schedule and templates come from the platform and cannot be edited; the account only chooses whether it is enabled and which repositories it covers.",
    anchor: "cron-built-in",
  },
  "cron-custom": {
    summary:
      "A cron created for this account alone, rather than shipped by the platform. It starts disabled, and you can edit its name, schedule and templates, or delete it.",
    anchor: "cron-custom",
  },
  "cron-add": {
    summary:
      "Creates a custom cron for this account. It starts disabled, so nothing fires until you enable it, and its schedule is read in UTC.",
    anchor: "cron-add",
  },
  "cron-id": {
    summary:
      "The permanent identifier of a custom cron: lowercase letters, digits and hyphens, unique in the account. It becomes part of the ID of every task the cron files, so it cannot be changed later.",
    anchor: "cron-id",
  },
  "cron-name": {
    summary:
      "The name shown on the cron's card. You can change it on a custom cron; built-in names come from the platform.",
    anchor: "cron-name",
  },
  "cron-delete": {
    summary:
      "Removes a custom cron and its record of past fires after you confirm. Tasks it already filed stay in the queue; built-in crons cannot be deleted, only disabled.",
    anchor: "cron-delete",
  },
  "cron-repo-archived": {
    summary:
      "The repository is archived on GitHub, so it is read-only. Archived repositories are left out when a job covers all repositories.",
    anchor: "cron-repo-archived",
  },
  "cron-repo-not-listed": {
    summary:
      "The repository is selected but missing from the latest repository listing, for example because it was renamed, deleted, or the App lost access. It stays selected so saving does not silently drop it.",
    anchor: "cron-repo-not-listed",
  },
  "cron-recent-runs": {
    summary:
      "The latest times this job fired, with when each was scheduled. It is empty until the job has fired for the first time.",
    anchor: "cron-recent-runs",
  },
  "cron-run-outcome": {
    summary:
      "The result of the job's last run on a repository: ran, no-op when there was nothing to do, or failed. Repositories that have never been run say so.",
    anchor: "cron-run-outcome",
  },
  "cron-run-commit": {
    summary:
      "The short commit ID the job recorded for its last run on the repository.",
    anchor: "cron-run-commit",
  },
  "cron-run-metrics": {
    summary:
      "Counts the job recorded on its last run for the repository, such as items scanned or tasks filed. Only the first few are shown, with the rest summarised as more.",
    anchor: "cron-run-metrics",
  },
  "agent-detail-overview": {
    summary:
      "The page for one agent, split into six tabs: Overview, Automation, Environment & repos, Integrations, Access & identity and Policy. Platform admins, account owners and the agent's members can configure it; creating and deleting agents stays with owners and admins.",
    anchor: "agent-detail-overview",
  },
  "github-installation-in-scope": {
    summary:
      "The agent's GitHub App is installed on this owner and the owner is within the agent's scope, so its repositories can be worked on.",
    anchor: "github-installation-in-scope",
  },
  "github-installation-not-in-scope": {
    summary:
      "The agent found the App installed on this owner, but it is not part of the agent's configured scope, so its repositories are not worked on.",
    anchor: "github-installation-not-in-scope",
  },
  "github-installation-broken": {
    summary:
      "The agent could not use this installation, for example because it could not get an access token. The last error column says why.",
    anchor: "github-installation-broken",
  },
  "github-installation-pinned": {
    summary:
      "This installation is fixed in the agent's configuration, so it is used as set instead of being discovered automatically.",
    anchor: "github-installation-pinned",
  },
  "new-agent-overview": {
    summary:
      "The form that creates an agent: name it, pick its specialty and choose where it runs. The Slack and GitHub connections, repositories and allowlists are optional here and can be added later from the agent's page.",
    anchor: "new-agent-overview",
  },
  "phase-methodology-phase": {
    summary:
      "One step of the agent's delivery pipeline, such as planning, building, or review. Each phase can have its own subagent type.",
    anchor: "phase-methodology-phase",
  },
  "phase-methodology-subagent-type": {
    summary:
      "The kind of helper agent that handles the phase; Default means the built-in choice. Use subagent_type, or subagent_type@model (haiku, sonnet, opus or a Codex slug such as gpt-5.5) on review, which also accepts up to five.",
    anchor: "phase-methodology-subagent-type",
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
