# Task Store

The Shipwright task store is the backing database for the plan-execute-review loop — it holds all tasks, their statuses, dependencies, and PR tracking records.

The HTTP service (artifact **D**) is the **only** backend — a Postgres-backed Hono service reached via `SHIPWRIGHT_TASK_STORE_URL` + `SHIPWRIGHT_TASK_STORE_TOKEN`. The plugin has no local file or Jira fallback and no bundled CLI script; every command and skill (`dev-task`, `review`, `patch`, `plan-session`, the `task-store` skill) talks to the HTTP API directly via `curl`. See [configuration.md](configuration.md) for env vars. For a local store, run `~/shipwright/scripts/local-store.sh` (or `task store:local`) — it boots Postgres + the task-store image, mints an unscoped token, and writes it to a file you source (`~/.shipwright/local-store.env` by default); see [quickstart.md](quickstart.md).

**Full endpoint reference** — every route, parameter, request/response shape, and status code, including behavioral nuance like atomic claim semantics and lifecycle-guard restrictions — lives in the generated [`task-store/openapi.json`](../task-store/openapi.json) spec (human-browsable summary: [`docs/mcp-tools.md`](./mcp-tools.md)). **Practical usage** — curl-based examples for auth setup, common queries, and claim/release/patch calls — lives in [`plugins/shipwright/skills/task-store/SKILL.md`](../plugins/shipwright/skills/task-store/SKILL.md).

This page covers only the cross-cutting behavioral rules that don't belong to any single endpoint.

---

## Topics

Those rules are split by topic:

- [`task-store-http-service.md`](./task-store-http-service.md) — authentication, account scope, errors, the outbound webhook, field and query validation, paging, agent repo scoping, tokens and health
- [`task-store-lifecycle.md`](./task-store-lifecycle.md) — task status, priority and kind, dependency rules, PR tracking, review passes, dispatch gates, and marking tasks deployed or released
- [`task-store-system-crons.md`](./task-store-system-crons.md) — system crons, finding routing and the system-cron contract
- [`task-store-planning.md`](./task-store-planning.md) — sessions, planning documents, task summaries, task provenance, trace links and owners
- [`task-store-local-setup.md`](./task-store-local-setup.md) — local setup and troubleshooting

## See also

- [`task-store-telemetry.md`](./task-store-telemetry.md) — coverage and readiness snapshots, repo cron runs, patrol findings, block episodes and their reads
- [`task-store-pr-tracking.md`](./task-store-pr-tracking.md) — PR origin metrics, verification checks, skip tracking, same-branch guard, session archive sweep
- [`task-store-ci-results.md`](./task-store-ci-results.md) — CI workflow results, verdicts, base-red and the list and summary reads
- [`task-store-block-episodes.md`](./task-store-block-episodes.md) — the block episode record, reason codes and how episodes are recorded
- [`task-store-quality-recording.md`](./task-store-quality-recording.md) — commits after open, linked defects, quality verdict and review passes

---

## Moved sections

Links to these headings still work; each section now lives on a topic page.

### Outbound webhook

Moved to [HTTP Service](./task-store-http-service.md#outbound-webhook).

### Sessions

Moved to [Sessions and Planning](./task-store-planning.md#sessions).

### Task priority

Moved to [Task Lifecycle, Dependencies and Gates](./task-store-lifecycle.md#task-priority).

### Dependency satisfaction rules

Moved to [Task Lifecycle, Dependencies and Gates](./task-store-lifecycle.md#dependency-satisfaction-rules).

### Per-edge status gates

Moved to [Task Lifecycle, Dependencies and Gates](./task-store-lifecycle.md#per-edge-status-gates).

### Gate modes and miss handling (operator notes)

Moved to [Task Lifecycle, Dependencies and Gates](./task-store-lifecycle.md#gate-modes-and-miss-handling-operator-notes).

### Agent repo scoping on `GET /tasks`

Moved to [HTTP Service](./task-store-http-service.md#agent-repo-scoping-on-get-tasks).

### System crons

Moved to [System Crons and Finding Routing](./task-store-system-crons.md#system-crons).

### Finding routing (auto / review / plan)

Moved to [System Crons and Finding Routing](./task-store-system-crons.md#finding-routing-auto--review--plan).

### System-cron contract

Moved to [System Crons and Finding Routing](./task-store-system-crons.md#system-cron-contract).
