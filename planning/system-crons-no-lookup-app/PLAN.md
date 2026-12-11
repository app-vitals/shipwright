# Plan: system-crons-no-lookup-app

Home repo: `app-vitals/shipwright`. One PR. Design approved by Dave. No separate spec file: the request text was the spec.

## Problem
An account that cannot install the GitHub lookup App cannot use system crons. The settings page shows a warning banner with an empty repository checklist, and the scheduler skips every cron in that account and records nothing.

## Design
- **Lookup App configured:** no change.
- **Shared function:** one small `resolveAccountRepos` answers "which repositories does this account have". It is used by both the scheduler and the settings page, so they cannot disagree.
  - Lookup configured: the non-archived listing, as today.
  - Lookup not configured: `listAccountCoveredRepos` (`admin/src/coding/agent-work-queue-merge.ts`), i.e. repos of loop-enabled agents.
- **Scheduler (`system-cron-scheduler.ts`):** the `!listing.configured` branch no longer skips.
  - "all" fires on every covered repo, read fresh each tick.
  - "selected" fires on the saved list narrowed to covered repos.
  - The other lookup cases are unchanged: never synced, listing rejected, stale snapshot.
- **Settings page (`admin-ui-system-crons.ts`):**
  - Remove the `lookup-app-missing` banner and the "unavailable until configured" note.
  - Keep both scope options per cron.
  - Fill the checklist from agent repos, with a quiet line saying the list comes from this account's agents.
  - With no qualifying agent, say so in plain words in the list, not as an error.
  - A selected repo no agent covers stays visible and flagged.
  - `inScopeRepos` uses the same listing.
- **Wiring:** `coding-admin-extension.ts` passes the covered-repos dependency to the page.

## Decided
- Scope stays per cron; only the pool of repositories is account-wide.
- Only loop-enabled agents count.
- Archived repos are not filtered in the agent-sourced mode.
- No task-store or platform change.

## Behaviour change (call out in the PR)
An account with no lookup App and enabled crons is silently skipped today. After this ships it fires on its agents' repositories.

## Tasks
| Task | Depends on | HITL |
|---|---|---|
| system-crons-no-lookup-app-1.1 | none | no |

Safe to deploy standalone: yes (additive, no renames or removals).

## Decision Log
- Session slug: defaulted to `system-crons-no-lookup-app`. None was given, and the slug cannot be changed later.
