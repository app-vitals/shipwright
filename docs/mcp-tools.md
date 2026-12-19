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

## `whoami`

Say who you are signed in as (email, admin flag), which accounts can be read, the server version, and which optional data is available. email and isAdmin are null until the server can identify the calling user (see notes); accounts are those the server's service credential can read, or null if they could not be fetched (see notes). optionalData.qualityMetrics is true when the Quality metrics are switched on; optionalData.oneShotEvidence is true when pull requests carry the one-shot-evidence `verdictOutcome` field. A null value means it could not be determined (see notes). Call this first to learn what other tools can answer.

- **Inputs:** None
- **Row fields:** `email`, `isAdmin`, `accounts`, `serverVersion`, `optionalData.qualityMetrics`, `optionalData.oneShotEvidence`
- **Example question:** Who am I signed in as, and what can I ask about?
