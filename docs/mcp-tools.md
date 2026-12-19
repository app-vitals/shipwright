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

## `pr_get`

Get one pull request in depth by `org/repo#number`: the PR, its linked task and session, the verdict with its commits, CI and review parts and when it was evaluated, commits at open and at merge, review passes per reviewer, the review findings (severity, category, confidence and outcome when recorded), CI results (first and final conclusion, attempts, flake or real, failed jobs) and the ordered events. Use it to explain why a PR missed a perfect verdict; use prs_list to find PRs. If the PR exists in several accounts, pass `account`.

- **Inputs:** 
  - `pr` (string, required): The pull request as org/repo#number, e.g. acme/app#42.
  - `account` (string, optional): Account id or exact account name (case-insensitive). Omit for every account you may see.
- **Row fields:** Not documented
- **Example question:** Why did org/repo#42 miss a perfect verdict?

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

## `whoami`

Say who you are signed in as (email, admin flag), which accounts can be read, the server version, and which optional data is available. email and isAdmin are null until the server can identify the calling user (see notes); accounts are those the server's service credential can read, or null if they could not be fetched (see notes). optionalData.qualityMetrics is true when the Quality metrics are switched on; optionalData.oneShotEvidence is true when pull requests carry the one-shot-evidence `verdictOutcome` field. A null value means it could not be determined (see notes). Call this first to learn what other tools can answer.

- **Inputs:** None
- **Row fields:** `email`, `isAdmin`, `accounts`, `serverVersion`, `optionalData.qualityMetrics`, `optionalData.oneShotEvidence`
- **Example question:** Who am I signed in as, and what can I ask about?
