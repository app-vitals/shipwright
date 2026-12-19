<!-- GENERATED FILE — do not edit by hand. -->
<!-- Produced by scripts/generate-mcp-docs.ts from mcp-server/src/tools/registry.ts. -->
<!-- Regenerate with: bun run generate:mcp-docs -->

# MCP Server Tool Reference

Read-only tools served by `@shipwright/mcp-server`, taken from the tool registry
(`mcp-server/src/tools/registry.ts`). See [architecture.md](./architecture.md#mcp-server)
for how the server is wired.

## `accounts_list`

List the accounts you may see, with id and name. Use the id or exact name as the `account` input of other tools.

- **Inputs:** None
- **Row fields:** `id`, `name`
- **Example question:** Which accounts can I look at?

## `prs_list`

List pull requests tracked by Shipwright, newest first. Filter by account, repo, session, state, reviewState, blocked, origin, verdict (perfect or missed) and updatedSince. Each row carries the verdict outcome and which parts were missed (commits, ci, review). Use it to find missed or blocked PRs; use pr_get for one PR in depth.

- **Inputs:** 
  - `account` (string, optional): Account id or exact account name (case-insensitive). Omit for every account you may see.
  - `repo` (array, optional): One or more repositories as org/repo.
  - `session` (string, optional): Only PRs of this session's tasks (filtered on the MCP side).
  - `state` (string, optional, one of `open`, `merged`, `closed`): PR state.
  - `reviewState` (string, optional, one of `pending`, `in_progress`, `posted`, `approved`): Review state.
  - `blocked` (boolean, optional): true: only blocked PRs (the PR is blocked or its linked task is). false: only PRs that are not.
  - `origin` (array, optional): Only PRs with one of these origins.
  - `verdict` (string, optional, one of `perfect`, `missed`): Only PRs whose verdict outcome is this (filtered on the MCP side).
  - `updatedSince` (string, optional): Only PRs updated at or after this ISO timestamp.
  - `limit` (integer, optional, default `25`): Page size (default 25, at most 100).
  - `cursor` (string, optional): Opaque cursor from a previous result's nextCursor.
- **Row fields:** `id`, `repo`, `prNumber`, `title`, `state`, `reviewState`, `blocked`, `blockedReason`, `origin`, `authorLogin`, `taskId`, `prCreatedAt`, `mergedAt`, `verdictOutcome`, `verdictMissedParts`, `verdictEvaluatedAt`, `patchPluginVersion`, `patchStampModel`
- **Example question:** Which PRs in this repo missed a perfect verdict this month?

## `review_findings`

Counts of review findings grouped by severity, category, reviewer, verification or repo (default severity), optionally per day or week, for a period. Findings from before severity/category/reviewer were recorded appear as the group `not recorded`, and a note names the first date severity is recorded when such findings fall in the range. Set `listGroup` to a value of the (single) groupBy dimension to also page through the findings in that group (title, file, PR, reviewers, severity, category, outcome). Use for questions like which kinds of problems reviewers find and how many are fixed.

- **Inputs:** 
  - `account` (string, optional): Account id or exact account name (case-insensitive). Omit for every account you may see.
  - `repo` (array, optional): One or more repositories as org/repo.
  - `period` (string, optional, one of `today`, `7d`, `30d`, `90d`): Preset window ending today: today, 7d, 30d or 90d. Mutually exclusive with from/to.
  - `from` (string, optional): Start date (YYYY-MM-DD, reporting time zone). Use with `to`.
  - `to` (string, optional): End date (YYYY-MM-DD, reporting time zone). Use with `from`.
  - `groupBy` (string, optional, one of `severity`, `category`, `reviewer`, `verification`, `repo`, default `severity`): Dimension to count by (default severity).
  - `bucket` (string, optional, one of `day`, `week`): Also split the counts per day or ISO week (UTC).
  - `listGroup` (string, optional): A group value of `groupBy` (for example `important`, or `not recorded`): also list the findings in it, oldest first.
  - `limit` (integer, optional, default `25`): Page size (default 25, at most 100).
  - `cursor` (string, optional): Opaque cursor from a previous result's nextCursor.
- **Row fields:** `summary.groups[].key`, `summary.groups[].bucket`, `summary.groups[].count`, `summary.total`, `findings[].title`, `findings[].file`, `findings[].pr`, `findings[].reviewers`, `findings[].severity`, `findings[].category`, `findings[].outcome`
- **Example question:** How many review findings were there by severity this month?

## `session_get`

Get one session in full: its rollup (state, waiting since, repos), the number of tasks per status, every task that is not finished with its block reason, reason code, blocked-since and what it is blocked by, the waiting tasks (hitl, blocked or pr_blocked) with their reasons, its PRs with review state and the Perfect PR verdict once merged, and its planning documents. Use it to answer why a session is waiting or blocked. If the slug exists in several accounts, pass `account`.

- **Inputs:** 
  - `slug` (string, required): The session slug.
  - `account` (string, optional): Account id or exact account name (case-insensitive). Omit for every account you may see.
- **Row fields:** Not documented
- **Example question:** Why is the my-session session blocked?

## `sessions_list`

List sessions (a planned body of work and its tasks), most recently active first. Use it to see what is in flight, which sessions are waiting on someone, or to find a session slug. The result opens with a count of sessions per state (waiting, active, closed) for the same filters, then one row per session. A waiting task is `hitl` (needs a human), `blocked`, or `pr_blocked`. Filter by account, repo, owner (an email, or `me`), state or text.

- **Inputs:** 
  - `account` (string, optional): Account id or exact account name (case-insensitive). Omit for every account you may see.
  - `repo` (array, optional): One or more repositories as org/repo.
  - `owner` (string, optional): An owner's email address, or `me` for the signed-in user.
  - `state` (string, optional, one of `waiting`, `active`, `closed`, `all`): waiting (needs a human or is blocked), active, closed, or all (includes archived). Omit for open sessions.
  - `q` (string, optional): Case-insensitive substring of the session slug or title.
  - `limit` (integer, optional, default `25`): Page size (default 25, at most 100).
  - `cursor` (string, optional): Opaque cursor from a previous result's nextCursor.
- **Row fields:** `slug`, `title`, `account`, `state`, `waitingSince`, `lastActivityAt`, `counts`, `repos`, `waitingTasks`
- **Example question:** Which sessions are waiting on someone right now?

## `task_get`

Get one task by id: the task itself, its events in order (oldest first), its block episodes (when and why it was blocked, and for how long), its dependencies, what currently blocks it (blockers), and its linked PR. Use it to explain why a task is stuck or how it got to its current state.

- **Inputs:** 
  - `id` (string, required): The task id.
- **Row fields:** Not documented
- **Example question:** Why is task t1 blocked and since when?

## `tasks_list`

List tasks (work items) with their status, block reason and linked PR. Use it to answer what is blocked, what is in flight in a session or repo, or what changed recently. Rows carry id, title, session, repo, status, hitl, blockedReason, blockedReasonCode, blockedAt, pr, prUrl, branch, assignee and updatedAt. Follows the task store's pages itself. When a note says the result is truncated, narrow the filters or pass nextCursor.

- **Inputs:** 
  - `session` (string, optional): Only tasks in this session (slug).
  - `account` (string, optional): Account id or exact account name (case-insensitive). Omit for every account you may see.
  - `repo` (array, optional): One or more repositories as org/repo.
  - `owner` (string, optional): An owner's email address, or `me` for the signed-in user.
  - `state` (string, optional, one of `open`, `in_progress`, `ready`, `blocked`, `closed`): Task state group: open, in_progress, ready, blocked or closed. Omit for every task.
  - `status` (string, optional, one of `pending`, `in_progress`, `pr_open`, `approved`, `merged`, `done`, `deployed`, `released`, `blocked`, `cancelled`): Exact task status, for example pr_open.
  - `hitl` (boolean, optional): true for tasks waiting on a human, false for the rest.
  - `blockedReasonCode` (string, optional): Only tasks blocked with this reason code. Applied by the server after paging, so a rare code may need several pages.
  - `updatedSince` (string, optional): ISO timestamp; only tasks updated at or after it.
  - `limit` (integer, optional, default `25`): Page size (default 25, at most 100).
  - `cursor` (string, optional): Opaque cursor from a previous result's nextCursor.
- **Row fields:** `id`, `title`, `session`, `repo`, `status`, `hitl`, `blockedReason`, `blockedReasonCode`, `blockedAt`, `pr`, `prUrl`, `branch`, `assignee`, `updatedAt`
- **Example question:** Which tasks in session onboarding are blocked, and why?

## `whoami`

Say who you are signed in as (email, admin flag), which accounts can be read, the server version, and which optional data is available. email and isAdmin are null until the server can identify the calling user (see notes); accounts are those the server's service credential can read, or null if they could not be fetched (see notes). optionalData.qualityMetrics is true when the Quality metrics are switched on; optionalData.oneShotEvidence is true when pull requests carry the one-shot-evidence `verdictOutcome` field. A null value means it could not be determined (see notes). Call this first to learn what other tools can answer.

- **Inputs:** None
- **Row fields:** `email`, `isAdmin`, `accounts`, `serverVersion`, `optionalData.qualityMetrics`, `optionalData.oneShotEvidence`
- **Example question:** Who am I signed in as, and what can I ask about?
