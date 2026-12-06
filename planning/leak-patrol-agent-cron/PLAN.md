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
  account filter is set. A repo filter still hides null-repo tasks (expected). `withTaskScope`
  only fixes list queries; the detail and session views have their own repo-only gates (see
  3.1 scope below).

### Tasks

| Task | Title | Depends on | Branch |
|---|---|---|---|
| leak-patrol-agent-cron-1.1 | feat: move leak-patrol to coding specialty defaults | — | feat/leak-patrol-agent-cron-move |
| leak-patrol-agent-cron-1.2 | feat: delete the account-level leak-patrol row | 1.1 (same PR) | feat/leak-patrol-agent-cron-move |
| leak-patrol-agent-cron-3.1 | fix: show repo-less assigned tasks in the admin task views | — | fix/leak-patrol-agent-cron-3-1-repoless-task-view |
| leak-patrol-agent-cron-2.1 | refactor: make leak-scan agent-scoped | 1.1, 3.1 | feat/leak-patrol-agent-cron-2-1-agent-scoped-scan |

### Task scope notes

**1.1 scope (tooltip re-home and docs/test updates).** Besides the `CODING_CRONS` add and
`DEFAULT_SYSTEM_CRONS` removal, the same PR updates:
- `admin/src/coding/system-cron-docs.ts` (drop the `leak-patrol` entry) and
  `admin/src/coding/loop-cron-docs.ts` (add it). `scripts/loop-cron-docs.unit.test.ts` requires
  every `LOOP_CRON_DOCS` entry to match a section on the site cron-jobs page, so the
  `<h2 id="leak-patrol">` section moves from `site/src/content/docs/system-crons.mdx` (line 112)
  to `site/src/content/docs/cron-jobs.mdx`; `scripts/system-crons-docs.unit.test.ts` fails
  once the cron leaves `DEFAULT_SYSTEM_CRONS` unless the old section is removed. The moved
  section must be an `<h3 id="leak-patrol">` (the test parses `<h3 id>` sections; `system-crons.mdx`
  uses h2), and its first paragraph must equal the `LOOP_CRON_DOCS` summary verbatim.
- `docs/task-store.md` (line 215: seeded count "nine" and the `leak-patrol` clause) and
  `docs/leak-patrol.md` (line 11: no longer a system cron, no "scope to one repo" advice).
- `task-store/src/system-cron-service.integration.test.ts` (~line 535-559: id list and
  schedule/description assertions for `leak-patrol`).
- Specialty-defaults tests: `admin/src/coding/coding-specialty-defaults.unit.test.ts` (names
  list, ~lines 34 and 80) and `admin/src/agent-cron-jobs.coding.integration.test.ts` (coding cron
  names, ~line 312), plus `system-cron-docs.unit.test.ts` if it enumerates ids.

Acceptance: the tests above pass; `leak-patrol` appears in the coding defaults and not in the
account seed; no docs reference it as an account-level system cron.

**1.2 scope (migration).** Add a task-store Prisma data-only migration modelled on
`task-store/prisma/migrations/20261202000000_retire_consolidation_patrol/migration.sql`.
`SystemCronTrigger.cronId` is `ON DELETE RESTRICT`, so a bare delete of the definition fails when
any trigger row exists. In order, idempotent: `DELETE FROM "SystemCronTrigger"`, `"RepoCronRun"`
and `"PatrolFinding"` `WHERE "cronId" = 'leak-patrol'`, then `DELETE FROM "SystemCronDefinition"
WHERE "id" = 'leak-patrol'`.

Acceptance criteria: the migration applies cleanly on a DB that has `leak-patrol` trigger,
`RepoCronRun` and `PatrolFinding` rows, and on one with none (idempotent); afterwards no
`SystemCronDefinition` row with id `leak-patrol` exists; `seedDefaults()` does not re-insert it
(covered by the 1.1 removal from `DEFAULT_SYSTEM_CRONS` and asserted in
`system-cron-service.integration.test.ts`).

**3.1 scope (all member repo-gated call sites, not only the list).** In
`admin/src/coding/admin-ui-coding.ts`:
- List query: use `withTaskScope` (as designed above).
- Task detail (~line 1256): `isTaskVisible(task, { agentIds: [], repos: view.repos })` must pass
  the member's agent ids so an assigned repo-less task is visible; otherwise it is listed and
  then 404s on open.
- Session task fetch post-filter (~line 1553): `t.repo && view.repos.includes(t.repo)` must also
  admit tasks whose `assignee` is in the member's agent ids (and `withRepos` at ~1547 must not
  exclude them server-side).
- Re-check the other `view.repos` sites (~1647, 1798, 1845) and note any that touch tasks.

Acceptance criteria: a member whose agent is the assignee of a `repo: null` task (1) sees it in
the task list, (2) can open `/admin/tasks/<id>` (200, not 404), (3) sees it in a session view
when it belongs to a session; a member of a different agent still gets 404 on the detail page;
add smoke tests next to `admin-ui-member-tasks.smoke.test.ts` covering both cases.

**2.1 scope (skill, script, tests).**
- `plugins/shipwright/skills/leak-scan/SKILL.md`: drop `REPO` (line 26) and every
  `--repo "$REPO"` argument: `patrol.ts` (~line 53) and `cron-run-recorder` `prior` (~line 43) and
  `record` (~line 90), change the dedup read to `?assignee=<agent>&source=leak-scan&status=...` without
  `repo=` (~line 70), create tasks with `repo: null` and `assignee`, and update the `--cron`
  fallback text (it is no longer "the seeded system cron"; lines 13 and 23 of the command and the
  matching skill text).
- `plugins/shipwright/commands/leak-scan.md`: line 13 (and line 23) describe `--cron` as falling
  back to `leak-patrol`, "the seeded system cron"; reword to the agent cron.
- `plugins/shipwright/scripts/leak-scan/patrol.ts`: remove `DEFAULT_REPO` (hardcoded
  `app-vitals/shipwright`), the `--repo` flag and `deps.repo`, and the `--repo` passed to
  `cron-run-recorder` (no `RepoCronRun`); task payload gets `repo: null`.
- Tests: `patrol.unit.test.ts`, `patrol.integration.test.ts`, and
  `skills/leak-scan/SKILL.content.test.ts`.
- Run-log lookup: `fetchLastRunAnchor` in `scripts/check-learn-dream.ts` is not reusable as is.
  It hardcodes `LEARN_DREAM_CRON_NAME` (unexported) and anchors on `completedAt`, whereas leak-scan
  needs the last completed run's `startedAt`. Decision: add a small local helper in `patrol.ts`
  with the same flow (`GET /agents/{id}/crons`, find by name, `GET .../runs?limit=N`, filter
  `outcome === "completed" && !skipped`, newest `startedAt`), returning null (full-window scan)
  on any failure. Extracting a shared parameterized helper is optional and out of scope.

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
