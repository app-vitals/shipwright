# Plan: leak-patrol-agent-cron

Move `leak-patrol` from the account-level `DEFAULT_SYSTEM_CRONS` (task-store) to the
coding specialty defaults, so it runs on every agent. Remove the `repo` parameter from
leak-scan entirely.

## Pass 1

### Design

**Cron move.** Add `leak-patrol` to `CODING_CRONS` in
`admin/src/coding/coding-specialty-defaults.ts`, after `learn-dream`: schedule `0 2 * * *`,
prompt `/shipwright:leak-scan --cron leak-patrol`, `silent: true`, `enabled: false`. Remove the
entry from `DEFAULT_SYSTEM_CRONS` (`task-store/src/system-cron-service.ts`) and its tooltip from
`system-cron-docs.ts` (re-homed in `loop-cron-docs.ts`, which feeds `withHelp`). `seedDefaults()`
only inserts missing ids, so a migration deletes the existing `SystemCronDefinition` row
`leak-patrol` (never enabled). It ships on the same branch as the seed removal.

**No repo.** The scan is per-agent. The repo was only used to satisfy the task `repo` field and
the `RepoCronRun` ledger:
- `POST /tasks/bulk` accepts `repo: null` (key required, null valid; `validateRepo` returns early).
- `RepoCronRun` is dropped for leak-scan. `scannedUntil` is the `startedAt` of the cron's last
  completed run in the agent cron run log (`GET /agents/{id}/crons/{cronId}/runs`); the cron id is
  resolved by name from `GET /agents/{id}/crons`. The previous window is re-scanned; dedup makes
  that harmless and a failed run does not advance the window.

**Visibility of repo-less tasks.**
- Agent token: sees a task only if `assignee === agentId` or its repo is in scope
  (`task-service.ts` agentScope). Leak tasks are created with `assignee = $SHIPWRIGHT_AGENT_ID`
  and dedup queries `?assignee=<agent>&source=leak-scan&status=...`. `hitl: true` keeps them out
  of the ready set.
- Admin UI: members are narrowed by `repo=` only (`admin-ui-coding.ts`), so repo-less assigned
  tasks are hidden. Task 3.1 switches the member views to the existing `withTaskScope`
  (`scopeAgentIds` OR `scopeRepos`), owners see their whole account, admins see all unless an
  account filter is set. A repo filter still hides null-repo tasks (expected).

### Tasks

| Task | Title | Depends on | Branch |
|---|---|---|---|
| leak-patrol-agent-cron-1.1 | feat: move leak-patrol to coding specialty defaults | — | feat/leak-patrol-agent-cron-move |
| leak-patrol-agent-cron-1.2 | feat: delete the account-level leak-patrol row | 1.1 (same PR) | feat/leak-patrol-agent-cron-move |
| leak-patrol-agent-cron-3.1 | fix: show repo-less assigned tasks in the admin task views | — | fix/leak-patrol-agent-cron-3-1-repoless-task-view |
| leak-patrol-agent-cron-2.1 | refactor: make leak-scan agent-scoped | 1.1, 3.1 | feat/leak-patrol-agent-cron-2-1-agent-scoped-scan |

```
[START]
  ├─ 1.1 move cron ──┬─ 1.2 delete row (same branch)
  │                  └─ 2.1 agent-scoped leak-scan (needs 1.1, 3.1)
  └─ 3.1 admin view patch ─┘
```

### Breaking Change Safety

- 1.1 + 1.2 bundled: removing the seed without deleting the row (or the reverse) leaves a
  stale or re-seeded account cron. They ship in one PR.
- 2.1 depends on 1.1 so the agent-level cron exists before the skill drops `--repo`, and on 3.1 so
  repo-less leak tasks are visible in the admin UI when they start being created.
- No published-package contract changes. Safe to deploy standalone: 3.1 yes; 1.1/1.2 as a bundle;
  2.1 after its dependencies.

### Decision Log (human-approved, Dan)

- Cron name/`--cron` id stays `leak-patrol`, default disabled, placed next to `learn-dream`.
- Existing account-level row is deleted (never enabled).
- Run state lives in the agent cron run log, not `RepoCronRun`.
- Tasks have `repo: null` and `assignee = agent`.
