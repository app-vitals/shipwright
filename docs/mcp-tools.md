<!-- GENERATED FILE — do not edit by hand. -->
<!-- Produced by scripts/generate-mcp-docs.ts from mcp-server/src/generated-tools.ts -->
<!-- (itself generated from task-store/openapi.json) filtered through -->
<!-- mcp-server/src/tool-allowlist.ts. Regenerate with: bun run generate:mcp-docs -->

# MCP Server Tool Reference

> **Not the served surface.** The MCP server (`@shipwright/mcp-server`) now serves a
> hand-written registry of read-only tools (`mcp-server/src/tools/registry.ts`). That
> registry is currently empty, so `tools/list` returns `[]` (tests register only a
> fixture tool); the read tools land in later tasks. The list below is the legacy
> task-store-derived set after allowlist filtering, which the server no longer exposes.
> See [architecture.md](./architecture.md#mcp-server) for how the server is wired.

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

## `prs_update`

Update pull request fields

- **Method:** PATCH
- **Path:** `/prs/{id}`
- **Has body:** Yes
- **Parameters:** `id` (path)

## `sessions_get`

Get a session by slug

- **Method:** GET
- **Path:** `/sessions/{slug}`
- **Has body:** No
- **Parameters:** `slug` (path)

## `sessions_list`

List sessions

- **Method:** GET
- **Path:** `/sessions`
- **Has body:** No
- **Parameters:** `state` (query), `sort` (query), `agentId` (query), `repo` (query), `org` (query), `q` (query), `limit` (query)

## `tasks_bulk`

Bulk insert tasks

- **Method:** POST
- **Path:** `/tasks/bulk`
- **Has body:** Yes (JSON array body via `items`)
- **Parameters:** None

## `tasks_create`

Create a task

- **Method:** POST
- **Path:** `/tasks`
- **Has body:** Yes
- **Parameters:** None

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
- **Parameters:** `status` (query), `state` (query), `source` (query), `session` (query), `repo` (query), `org` (query), `assignee` (query), `claimedBy` (query), `branch` (query), `pr` (query), `limit` (query), `fields` (query), `ready` (query), `hitl` (query), `kind` (query), `sort` (query), `updatedSince` (query)

## `tasks_update`

Update a task

- **Method:** PATCH
- **Path:** `/tasks/{id}`
- **Has body:** Yes
- **Parameters:** `id` (path)
