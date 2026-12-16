<!-- GENERATED FILE — do not edit by hand. -->
<!-- Produced by scripts/generate-mcp-docs.ts from mcp-server/src/generated-tools.ts -->
<!-- (itself generated from task-store/openapi.json) filtered through -->
<!-- mcp-server/src/tool-allowlist.ts. Regenerate with: bun run generate:mcp-docs -->

# MCP Server Tool Reference

This is the public tool surface exposed by the MCP server (`@shipwright/mcp-server`)
after allowlist filtering. See [architecture.md](./architecture.md#mcp-server) for
how the server is generated, wired, and executed.

## `coverage-snapshots_create`

Record (upsert) a coverage snapshot for a commit

- **Method:** POST
- **Path:** `/coverage-snapshots`
- **Has body:** Yes
- **Parameters:** None

## `coverage-snapshots_latest`

Latest coverage snapshot per repo

- **Method:** GET
- **Path:** `/coverage-snapshots/latest`
- **Has body:** No
- **Parameters:** `accountId` (query)

## `coverage-snapshots_list`

List coverage snapshots, newest first

- **Method:** GET
- **Path:** `/coverage-snapshots`
- **Has body:** No
- **Parameters:** `repo` (query), `since` (query), `limit` (query), `accountId` (query), `cursor` (query)

## `cron-runs_create`

Append a per-repo cron run record

- **Method:** POST
- **Path:** `/cron-runs`
- **Has body:** Yes
- **Parameters:** None

## `cron-runs_latest`

Latest successful run for a cron + repo

- **Method:** GET
- **Path:** `/cron-runs/latest`
- **Has body:** No
- **Parameters:** `cronId` (query), `repo` (query), `accountId` (query)

## `cron-runs_latest_by_repo`

Latest run per repo for a cron

- **Method:** GET
- **Path:** `/cron-runs/latest-by-repo`
- **Has body:** No
- **Parameters:** `cronId` (query), `repos` (query), `accountId` (query)

## `cron-runs_list`

List cron runs, newest first

- **Method:** GET
- **Path:** `/cron-runs`
- **Has body:** No
- **Parameters:** `cronId` (query), `repo` (query), `includeDetail` (query), `limit` (query), `accountId` (query), `cursor` (query)

## `documents_list`

List planning documents

- **Method:** GET
- **Path:** `/documents`
- **Has body:** No
- **Parameters:** `session` (query), `kind` (query), `planned` (query), `accountId` (query)

## `patrol-findings_batch`

Batch-upsert patrol findings for one cron + repo

- **Method:** POST
- **Path:** `/patrol-findings/batch`
- **Has body:** Yes
- **Parameters:** None

## `patrol-findings_list`

List patrol findings, most recently seen first

- **Method:** GET
- **Path:** `/patrol-findings`
- **Has body:** No
- **Parameters:** `cronId` (query), `repo` (query), `status` (query), `limit` (query), `accountId` (query), `cursor` (query)

## `prs_closing_message`

Record a run's closing message as one PullRequestEvent — no other state changes

- **Method:** POST
- **Path:** `/prs/{id}/closing-message`
- **Has body:** Yes
- **Parameters:** `id` (path)

## `prs_cursor`

Get the census incremental-search-window cursor for a repo

- **Method:** GET
- **Path:** `/prs/census/cursor`
- **Has body:** No
- **Parameters:** `repo` (query)

## `prs_get`

Fetch a single pull request

- **Method:** GET
- **Path:** `/prs/{id}`
- **Has body:** No
- **Parameters:** `id` (path)

## `prs_list`

List pull requests

- **Method:** GET
- **Path:** `/prs`
- **Has body:** No
- **Parameters:** `repo` (query), `repos` (query), `org` (query), `prNumber` (query), `state` (query), `reviewState` (query), `staged` (query), `limit` (query), `ciChecked` (query), `ready` (query), `blocked` (query), `fields` (query), `sort` (query), `updatedSince` (query), `origin` (query), `cursor` (query)

## `prs_unblock`

Unblock a blocked PR — atomically resets blocked, blockedReason, blockedHeadSha, skip tracking and the CI-failure streak

- **Method:** POST
- **Path:** `/prs/{id}/unblock`
- **Has body:** No
- **Parameters:** `id` (path)

## `prs_update`

Update pull request fields

- **Method:** PATCH
- **Path:** `/prs/{id}`
- **Has body:** Yes
- **Parameters:** `id` (path)

## `readiness_catalogue`

Agent-readiness catalogue

- **Method:** GET
- **Path:** `/readiness/catalogue`
- **Has body:** No
- **Parameters:** None

## `readiness_summary`

Fleet agent-readiness summary

- **Method:** GET
- **Path:** `/readiness/summary`
- **Has body:** No
- **Parameters:** `accountId` (query), `changeWindowDays` (query)

## `readiness-snapshots_create`

Record (upsert) a readiness snapshot for a commit

- **Method:** POST
- **Path:** `/readiness-snapshots`
- **Has body:** Yes
- **Parameters:** None

## `readiness-snapshots_latest`

Latest readiness snapshot per repo

- **Method:** GET
- **Path:** `/readiness-snapshots/latest`
- **Has body:** No
- **Parameters:** `repo` (query), `accountId` (query)

## `readiness-snapshots_list`

List readiness snapshots, newest first

- **Method:** GET
- **Path:** `/readiness-snapshots`
- **Has body:** No
- **Parameters:** `repo` (query), `since` (query), `limit` (query), `accountId` (query), `cursor` (query)

## `sessions_get`

Get a session by slug

- **Method:** GET
- **Path:** `/sessions/{slug}`
- **Has body:** No
- **Parameters:** `slug` (path), `accountId` (query)

## `sessions_list`

List sessions

- **Method:** GET
- **Path:** `/sessions`
- **Has body:** No
- **Parameters:** `state` (query), `sort` (query), `agentId` (query), `repo` (query), `org` (query), `repos` (query), `q` (query), `owner` (query), `ownerId` (query), `accountId` (query), `limit` (query), `cursor` (query)

## `sessions_lock`

Acquire the session planning lock

- **Method:** POST
- **Path:** `/sessions/{slug}/lock`
- **Has body:** Yes
- **Parameters:** `slug` (path), `accountId` (query)

## `sessions_lock`

Release the session planning lock

- **Method:** DELETE
- **Path:** `/sessions/{slug}/lock`
- **Has body:** Yes
- **Parameters:** `slug` (path), `accountId` (query)

## `sessions_scope`

Scope preflight for a list of repos

- **Method:** GET
- **Path:** `/sessions/preflight/scope`
- **Has body:** No
- **Parameters:** `repo` (query)

## `system-crons_create`

Create a system-cron definition — admin-only

- **Method:** POST
- **Path:** `/system-crons`
- **Has body:** Yes
- **Parameters:** `accountId` (query)

## `system-crons_delete`

Delete a custom system-cron definition — admin-only

- **Method:** DELETE
- **Path:** `/system-crons/{id}`
- **Has body:** No
- **Parameters:** `id` (path), `accountId` (query)

## `system-crons_disable`

Disable a system-cron definition — admin-only

- **Method:** POST
- **Path:** `/system-crons/{id}/disable`
- **Has body:** No
- **Parameters:** `id` (path), `accountId` (query)

## `system-crons_enable`

Enable a system-cron definition — admin-only

- **Method:** POST
- **Path:** `/system-crons/{id}/enable`
- **Has body:** No
- **Parameters:** `id` (path), `accountId` (query)

## `system-crons_fire`

Fire one slot of a system cron, exactly once — admin-only

- **Method:** POST
- **Path:** `/system-crons/{id}/fire`
- **Has body:** Yes
- **Parameters:** `id` (path), `accountId` (query)

## `system-crons_last_trigger`

Most recent claimed slot of a system cron

- **Method:** GET
- **Path:** `/system-crons/{id}/last-trigger`
- **Has body:** No
- **Parameters:** `id` (path), `accountId` (query)

## `system-crons_list`

List system-cron definitions

- **Method:** GET
- **Path:** `/system-crons`
- **Has body:** No
- **Parameters:** `enabled` (query), `accountId` (query)

## `system-crons_triggers`

Recent claimed slots of a system cron

- **Method:** GET
- **Path:** `/system-crons/{id}/triggers`
- **Has body:** No
- **Parameters:** `id` (path), `accountId` (query), `limit` (query), `cursor` (query)

## `system-crons_update`

Update a system-cron definition — admin-only

- **Method:** PATCH
- **Path:** `/system-crons/{id}`
- **Has body:** Yes
- **Parameters:** `id` (path), `accountId` (query)

## `tasks_bulk`

Bulk insert tasks

- **Method:** POST
- **Path:** `/tasks/bulk`
- **Has body:** Yes (JSON array body via `items`)
- **Parameters:** `accountId` (query)

## `tasks_by_pr`

Mark merged tasks deployed or released by PR number

- **Method:** PATCH
- **Path:** `/tasks/by-pr`
- **Has body:** Yes
- **Parameters:** None

## `tasks_closing_message`

Record a run's closing message as one TaskEvent — no other state changes

- **Method:** POST
- **Path:** `/tasks/{id}/closing-message`
- **Has body:** Yes
- **Parameters:** `id` (path)

## `tasks_create`

Create a task

- **Method:** POST
- **Path:** `/tasks`
- **Has body:** Yes
- **Parameters:** `accountId` (query)

## `tasks_distinct`

Get distinct session and repo values

- **Method:** GET
- **Path:** `/tasks/distinct`
- **Has body:** No
- **Parameters:** None

## `tasks_get`

Get a task by ID

- **Method:** GET
- **Path:** `/tasks/{id}`
- **Has body:** No
- **Parameters:** `id` (path)

## `tasks_list`

List tasks

- **Method:** GET
- **Path:** `/tasks`
- **Has body:** No
- **Parameters:** `status` (query), `state` (query), `source` (query), `session` (query), `repo` (query), `org` (query), `assignee` (query), `owner` (query), `ownerId` (query), `originKind` (query), `originRef` (query), `claimedBy` (query), `branch` (query), `pr` (query), `limit` (query), `column` (query), `cursor` (query), `fields` (query), `ready` (query), `accountId` (query), `hitl` (query), `kind` (query), `scopeAgentIds` (query), `repos` (query), `scopeRepos` (query), `sort` (query), `updatedSince` (query), `createdFrom` (query), `createdTo` (query)

## `tasks_update`

Update a task

- **Method:** PATCH
- **Path:** `/tasks/{id}`
- **Has body:** Yes
- **Parameters:** `id` (path)

## `verification-checks_create`

Record a single per-check verification outcome

- **Method:** POST
- **Path:** `/verification-checks`
- **Has body:** Yes
- **Parameters:** None

## `verification-checks_list`

List verification checks for a task, a PR, a repo+checkName pair, or a time window

- **Method:** GET
- **Path:** `/verification-checks`
- **Has body:** No
- **Parameters:** `taskId` (query), `prId` (query), `repo` (query), `checkName` (query), `since` (query), `limit` (query), `cursor` (query)
