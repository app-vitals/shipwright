# Plan: learn-dream-routing

Rework `/learn-dream` so learnings become routed task-store tasks instead of a
`LEARNINGS-REVIEW.md` for a human. Home repo: `app-vitals/shipwright`.

## Pass 1 — 2026-11-29 — specs: none (verbal brief)

### Decisions (from the planning conversation)
- The cron stays **agent-level** (no `--repo`).
- Each recurring learning is routed by destination, checked in order: shared skill/plugin, repo `CLAUDE.md`, repo `docs/*.md`, and only then truly local (agent workspace `CLAUDE.md`, local skills, `CLAUDE.local.md`). Local edits stay local and are applied without a repo task.
- Person/agent memory rows are dropped from `learning-dreamer` (the memory dream owns them).
- `learning-dreamer` runs on **opus**.
- Plugin/skill learnings need more evidence before capture (higher recurrence bar); items below the bar produce no task and no ledger.
- Obvious fix: `pending`, `hitl: false` dev task. No obvious fix: `blocked` task with `blockedReason: needs-review: <question>` (unblock via `POST /tasks/:id/unblock`).
- `RepoCronRun` is not used (it is per-repo). Run history is the agent cron job log (`GET /agents/{id}/crons/{cronId}/runs`); the precheck anchor is the last successful run's `startedAt`. No `state/` file.
- Recurrence is re-found statelessly by mining a wider window (`--since 14d`), so the cron runs weekly (`0 3 * * 0`), seeded disabled.
- Every emitted task must carry `repo` and `branch` (dev-task blocks branchless tasks). A deterministic builder script enforces it, as `entropy-baseline.ts` does for entropy. Out-of-scope repos are reported, never queued branchless.

### Design
- **Precheck** (`check-learn-dream.ts`): anchor from the agent cron log; permissive on any failure.
- **Agent** (`learning-dreamer.md`): opus; routing order; evidence bars; structured candidate output.
- **Builder** (`scripts/learn-dream-tasks.ts`): candidates in, task objects out. Stable id `learn-dream-{repo-slug}-{hash6}-{YYYY-Www}`, branch `docs/learn-dream-{slug}-{hash6}`, `originKind: cron`, `originRef: learn-dream`, dedup against active tasks, `invalid` and `unroutable` lists.
- **Command** (`learn-dream.md`): collect, dispatch, build, bulk-POST, summarize; local edits applied in the workspace; Harness TODO flush uses the same routing.
- **Seed** (`coding-specialty-defaults.ts`): `0 3 * * 0`, `/shipwright:learn-dream --since 14d`, still disabled. Operator step after release: `POST /agents/{id}/crons/reconcile`.

### Tasks
| Task | Title | Depends on | HITL |
|---|---|---|---|
| learn-dream-routing-1.1 | feat: derive learn-dream precheck anchor from the agent cron log | — | |
| learn-dream-routing-1.2 | feat: rewrite learning-dreamer to route learnings by destination | — | |
| learn-dream-routing-1.3 | feat: add learn-dream task builder with repo and branch guarantees | — | |
| learn-dream-routing-2.1 | feat: route /learn-dream output to tasks instead of a review file | 1.1, 1.2, 1.3 | |
| learn-dream-routing-2.2 | chore: seed learn-dream cron weekly with the routing prompt | 2.1 | |
| learn-dream-routing-3.1 | docs: document task-routed learn-dream and its agent-level exemption | 2.2 | |

### Dependency map
```
[START]
  ├─ 1.1 precheck anchor
  ├─ 1.2 dreamer agent
  └─ 1.3 task builder
        └─ 2.1 command (needs 1.1, 1.2, 1.3)
              └─ 2.2 seed (needs 2.1)
                    └─ 3.1 docs (needs 2.2)
```

### Breaking change safety
All tasks are safe to deploy standalone: the changed prompt/flags only take effect through the seed (2.2) and a reconcile; the cron is seeded disabled. Removing `--review`/`--apply` lands in 2.1 together with the seed change in the immediately following task; the disabled cron means no consumer runs in between.

### Decision Log
- Run-record location: agent cron log, not RepoCronRun — Dan: RepoCronRun is not for agent-level crons.
- Schedule: weekly with a 14d window — chosen by Dan over daily to avoid re-reading the same transcripts nightly on opus.
