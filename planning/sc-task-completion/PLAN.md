# Plan Session: sc-task-completion

**Repo:** app-vitals/shipwright (home, sole target)

## Problem

System-cron tasks (`SC-*` ids) carry a slash-command in `description` instead of a spec
(e.g. `/shipwright:agent-readiness --repo {repo}`, or the chained three-command
`/shipwright:error-scan` → `/shipwright:error-fix` → `/shipwright:error-resolve` sequence for
`error-patrol`). `dev-task.md`'s entire step sequence (Step 1 fetch → ... → Step 10 PATCH
`pr_open`) is built for code tasks that end in a PR. The only place in the whole dev-task
mechanics suite that even acknowledges `SC-*` tasks is one line in
`references/dev-task/non-retryable-failures.md`, covering the *failure* path only. There is no
terminal step for the success path: the command runs, does its job (writes a `RepoCronRun` via
the shared `cron-run-recorder.ts`), produces no diff — and dev-task has nothing left to do, so
the task stays `pending` and gets redispatched every tick.

Since PR #5917 (`fix: count no-progress dev-task dispatches toward auto-block`, 2026-12-03),
that redispatch loop is no longer silent: `loop-orchestrator.ts` now snapshots task state
(`status`/`pr`/`branch`/`claimedBy`) before and after every dev-task dispatch, and unchanged
state records `dispatch:no-progress`, feeding the same 3-strikes auto-block counter the
stale-claim reaper uses. Confirmed live in the task store: several `SC-agent-readiness-*` and
`SC-error-patrol-*` tasks auto-blocked or are actively accumulating skips with exactly this
reason.

## Design

Earlier drafts considered (a) a new `## Step 3` inside `dev-task.md` that sniffs whether
`description` starts with `/` and short-circuits, and (b) the same check keyed off an explicit
`task.kind` value instead of text-sniffing. Both were rejected: `dev-task.md` is built for one
shape (code → PR), and PRD-shaped tasks already establish the real precedent — they don't get a
branch inside dev-task, they get their own `kind` (`"prd"`), their own loop phase (`plan`), their
own candidate provider (`check-plan.ts`), and dev-task actively rejects one as misrouted if
handed one directly.

This plan mirrors that precedent exactly for command-shaped system-cron tasks: a new `kind`
(`"command"`) and a new loop phase (`command`), not a conditional branch inside dev-task.

**Task store (D):** add `"command"` to the `TaskKind` enum (Prisma + the four `kind` enum sites
in `openapi-schemas.ts`). Additive — `ready.ts`'s existing rule ("`task.kind` is unset or `"dev"`;
`initiative`, `idea` and `prd` are excluded") already excludes any new kind value for free; no
`ready.ts` change needed.

**Agent (C):** add `"command"` to `LoopPhase` and `PHASE_COMMANDS` (→ `/shipwright:dev-command`),
a new candidate provider `check-command.ts` mirroring `check-plan.ts` (queries
`?kind=command&status=pending`, pre-claims via `/tasks/{id}/claim`, dispatches
`/shipwright:dev-command {task-id}`), and a new `shipwright-command` cron in the specialty
defaults, seeded disabled per the standing "new system crons always ship disabled" rule. No
extra env-var kill switch (unlike `plan`'s `SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED`) —
this phase introduces no new autonomous capability, only closes the loop on work dev-task was
already doing; the disabled-by-default cron toggle is the only gate needed.

**Plugin (A):** a new thin command, `commands/dev-command.md` — fetch/claim the task, run the
command(s) named in `description` verbatim (no worktree, no toolchain detection, no build), apply
the *existing* `non-retryable-failures.md` guard unchanged, and on success call
`POST /tasks/{id}/complete` (status `done`) instead of falling through anything PR-shaped.

**Rollout risk (flagged, not carried by any dependency edge):** once the scheduler starts
stamping `kind: "command"`, `SC-*` tasks disappear from dev-task's queue fleet-wide — any agent
that hasn't enabled `shipwright-command` yet will have its `SC-*` tasks sit `pending` doing
nothing (not erroring, just stalled). This is an operator action across the fleet, not something
a task or a dependency edge can enforce: every agent running any system cron needs
`shipwright-command` turned on at or before the scheduler flip ships.

**Test reasoning:**
- `sc-task-completion-1.1` — unit test on the Prisma enum migration + a `kind: "command"` round-trip through the openapi-validated create/patch routes (new case alongside the existing `"dev"`/`"prd"` cases already covered).
- `sc-task-completion-2.1` — unit tests for `check-command.ts` mirroring `check-plan.ts`'s existing suite (candidate selection, pre-claim); integration test that the loop dispatches `/shipwright:dev-command` for a `command`-kind ready task.
- `sc-task-completion-2.2` — `.content.test.ts` asserting the command doc's structure (mirrors `dev-task.content.test.ts`'s pattern), plus a unit test for the non-retryable-failure branch reusing the existing guard's test fixtures.
- `sc-task-completion-3.1` — unit test asserting `system-cron-service.ts` now stamps `kind: "command"` on a new fire (replacing the existing assertion that it stamps `"dev"`).
- `sc-task-completion-3.2` — no test: one-time data migration via the task-store HTTP API, not a code change.
- `sc-task-completion-4.1` — `.content.test.ts` assertion that CLAUDE.md's Execution loop section lists `plan` before `dev-task` and includes it in the arrow chain.

## Task Table

| ID | Title | Repo | Layer | Branch | Hours | Complexity | Model | HITL |
|---|---|---|---|---|---|---|---|---|
| sc-task-completion-1.1 | feat: add `command` to the TaskKind enum | app-vitals/shipwright | Database | feat/sc-task-completion-1-1-add-command | 2 | 3 | sonnet | |
| sc-task-completion-2.1 | feat: wire the command loop phase and candidate provider | app-vitals/shipwright | Background | feat/sc-task-completion-2-1-command-phase | 4 | 4 | sonnet | |
| sc-task-completion-2.2 | feat: add the dev-command plugin command | app-vitals/shipwright | CLI | feat/sc-task-completion-2-2-dev-command | 3 | 3 | sonnet | |
| sc-task-completion-3.1 | feat: stamp new system-cron tasks with kind command | app-vitals/shipwright | Shared | feat/sc-task-completion-3-1-stamp-command-kind | 1 | 2 | sonnet | |
| sc-task-completion-3.2 | chore: migrate stuck legacy SC- tasks to kind command | app-vitals/shipwright | Shared | chore/sc-task-completion-3-2-migrate-old-sc-tasks | 1 | 1 | haiku | ⚠ HITL |
| sc-task-completion-4.1 | docs: fix CLAUDE.md execution-loop phase order | app-vitals/shipwright | Shared | docs/sc-task-completion-4-1-fix-phase-order | 1 | 1 | haiku | |

## Dependency Map

```
[START]
  ├─ sc-task-completion-1.1 (no deps)
  └─ sc-task-completion-4.1 (no deps)

sc-task-completion-1.1
  ├─ sc-task-completion-2.1
  └─ sc-task-completion-2.2
        └─ (together, merged)
              ├─ sc-task-completion-3.1 (needs 2.1, 2.2)
              └─ sc-task-completion-3.2 (needs 2.1, 2.2) ⚠ HITL
```

| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| sc-task-completion-1.1 | — | 2.1, 2.2 | |
| sc-task-completion-2.1 | 1.1 | 3.1, 3.2 | |
| sc-task-completion-2.2 | 1.1 | 3.1, 3.2 | |
| sc-task-completion-3.1 | 2.1, 2.2 | — | |
| sc-task-completion-3.2 | 2.1, 2.2 | — | ⚠ HITL |
| sc-task-completion-4.1 | — | — | |

**`@deployed`/`@released` dropped to plain edges.** First-pass verification only checked that
*some* `app-vitals/shipwright` tasks have ever carried a non-null `deployedAt` (true, but from a
single bulk timestamp on 2026-09-15 — a one-time backfill, not a live mechanism). A closer check
(prompted by a direct question, not caught up front) found **zero** `app-vitals/shipwright` tasks
have reached `released` ever, and none have reached `deployed` since that one-time backfill —
while `merged` is clearly live and current (tasks merging as recently as 2026-11-28). This
matches the repo's direct deploy model (Helm + GHCR-pinned tags, no staging→canary→promote
phase): there is no separate deploy step that would ever advance a task past `merged`. Both
edges now gate on `merged` instead, the only status this repo's tasks actually reach.

## Breaking Change Safety

- **1.1** — purely additive enum value. Safe to deploy standalone: yes.
- **2.1** — new phase, new cron seeded disabled; inert until enabled. Safe to deploy standalone: yes.
- **2.2** — new command, unreferenced until the `command` phase dispatches it. Safe to deploy standalone: yes.
- **3.1** — behavior flip (see Rollout risk above). Gated on 2.1/2.2 being merged (the only terminal status this repo's tasks actually reach — see Dependency Map note). The remaining risk (per-agent cron enablement) is an operator action, called out explicitly above — not something this task list can enforce.
- **3.2** — one-time HITL data migration of pre-existing `SC-*` tasks (`pending`/`blocked`/`hitl: true`) to `kind: "command"`, unblocking only the ones blocked by this bug (the `dispatch:no-progress` auto-block, or a non-retryable-failure block whose reason is actually the command's own documented no-op/precondition-skip message) — not a genuine external-call failure, which stays blocked for separate triage. Safe to deploy standalone: yes (read/patch only, reversible).
- **4.1** — docs-only correction of an already-true fact. Safe to deploy standalone: yes.

## Not carried

- Per-agent enablement of `shipwright-command` is not enforced by any task or dependency edge — it is an operator rollout step across the fleet, noted above and in 3.1's description rather than mechanically gated.
