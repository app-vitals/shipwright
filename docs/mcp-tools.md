<!-- GENERATED FILE — do not edit by hand. -->
<!-- Produced by scripts/generate-mcp-docs.ts from mcp-server/src/tools/registry.ts. -->
<!-- Regenerate with: bun run generate:mcp-docs -->

# MCP Server Tool Reference

Read-only tools served by `@shipwright/mcp-server`, taken from the tool registry
(`mcp-server/src/tools/registry.ts`). See [architecture.md](./architecture.md#mcp-server)
for how the server is wired.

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
