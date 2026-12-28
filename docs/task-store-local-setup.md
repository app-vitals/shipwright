# Task Store — Local Setup and Troubleshooting

Split out of [`task-store.md`](./task-store.md) to stay under the docs line-count threshold.

## Local setup

For local development or HITL execution, run the setup script from a clone of [app-vitals/shipwright](https://github.com/app-vitals/shipwright) (requires only Docker + curl; idempotent). Run `./scripts/doctor.sh` first to check the other prerequisites (bun, `gh` sign-in, a GitHub remote, git identity); `local-store.sh` runs it for you with `--skip-task-store`, because the task-store env vars do not exist until the store is up.

```bash
./scripts/local-store.sh
```

This script:
1. Boots a local Postgres + task-store container stack
2. Mints an unscoped token (reused on re-run)
3. Writes the env var exports to a file (`~/.shipwright/local-store.env` by default, mode 600) and prints the `source` line to run

Use the exports directly:

```bash
export SHIPWRIGHT_TASK_STORE_URL=http://localhost:3002
export SHIPWRIGHT_TASK_STORE_TOKEN=<token>
```

Or in one command:

```bash
eval "$(./scripts/local-store.sh)"
```

To tear down:

```bash
./scripts/local-store.sh --down
```

---

## Troubleshooting

### `?ready=true` returns empty

If `GET /tasks?ready=true` returns `{ tasks: [], total: 0 }` even though tasks exist, check in order: (1) an unfiltered `?assignee=` query can still exclude tasks assigned elsewhere — use an admin token or drop the filter; (2) `hitl: true` (Type A — requires direct human execution) or (3) `kind` may exclude the task — `kind: "prd"` (a product spec awaiting an autonomous plan session), `kind: "initiative"` (early-stage idea not yet ready for planning), or `kind: "idea"` (brainstorm pending review) are not part of `?ready=true` — query `?status=pending` to check; (4) a same-branch sibling may hold the [exclusivity guard](./task-store-dispatch-guards.md#same-branch-exclusivity-guard) — query `?status=in_progress` to check, and note a stale claim (>65 min, no heartbeat) is reaped automatically (three consecutive reaps auto-block the task); (5) [dependencies](./task-store-lifecycle.md#dependency-satisfaction-rules) may be unsatisfied; (6) the queue may simply be empty — confirm with `?status=pending`.

### 401 Unauthorized

The bearer token is missing, malformed, or revoked. Verify `SHIPWRIGHT_TASK_STORE_TOKEN` is set and hasn't been revoked via `DELETE /tokens/:id`. Mint a fresh token with `POST /tokens` (admin token required).

### 400 on writes to a task or PR

Agent tokens are repo-scoped — a write to a task or PR outside the token's configured `repos` is rejected with `400` (`POST /prs/claim`), `403` (`POST /prs/census`, `GET /prs/census/cursor`), or `404` (`/prs/:id/*` routes, indistinguishable from a missing PR). Check the agent's `repos` array (`GET /agents/:id` on the admin service) against the task's `repo` field.

### Tasks not appearing after creation

- **Duplicate `id`** — `POST /tasks/bulk` fails the *entire* batch with `409` when any task's `id` already exists (atomic, all-or-nothing); confirm none of the tasks in the batch already exist under their ID, or drop/rename the colliding one and retry. `POST /tasks` (singular) has no dedicated collision handling — an existing `id` surfaces as an unhandled error, not a clean `409`.
- **Missing `repo` key** — `repo` must be present on every task (`null` is a valid value for unscoped tasks, but the key itself is required).
- **Missing or invalid `status`** — `POST /tasks/bulk` also requires a valid `status` on every task (e.g. `"pending"`); a missing or unrecognized value fails the whole batch with `400`.
