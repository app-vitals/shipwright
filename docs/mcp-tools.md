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
