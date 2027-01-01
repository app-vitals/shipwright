# Task Store — Task Lifecycle, Dependencies and Gates

Split out of [`task-store.md`](./task-store.md) to stay under the docs line-count threshold.

## Task status lifecycle

```
pending → in_progress → pr_open → approved → merged → deployed
                                                    ↘ released
                                                    ↘ done
```

Terminal statuses (closed): `merged`, `done`, `deployed`, `released`, `cancelled`.
`released` (with its `releasedAt` stamp) mirrors `deployed`/`deployedAt` for changes that ship on a
release cadence rather than a direct deploy.
Paused status: `blocked` (returned to `pending` on retry).

Shipwright's own pipeline ends at `merged`, which is a closed status. `released` and `deployed` are optional and are recorded by each repo's own release tooling via `PATCH /tasks/by-pr` (see [Marking merged tasks deployed or released by PR](#marking-merged-tasks-deployed-or-released-by-pr)). A task that stays at `merged` is not stuck, but if nothing records the release or deploy, an `ID@released` or `ID@deployed` dependency on it is never satisfied (see [Per-edge status gates](#per-edge-status-gates)).

**Single blocking mechanism.** A task or PR has exactly one way to be stopped from dispatch: a task is `status: blocked` and a PR is `blocked=true`, each with a `blockedReason`, cleared via `/unblock`. No feature may add a parallel hold or pause state. `hitl` is a separate concept (work that needs a human to execute it), not a second blocking mechanism. The required-dispatch gate is the worked example: a gate miss blocks through `blocked` with a `gate:` reason.

**Which flag, which record.** `hitl` is intentional, human-executed work and exists only on a task. `blocked` means the automation cannot move forward; it goes on a task or a PR, whichever work item the command or skill is operating on: patch, merge and review block the PR; dev-task, plan-session and dev-command block the task.

**Create-as-blocked.** `POST /tasks` and `POST /tasks/bulk` accept `status: blocked` with a `blockedReason`, so a task can land blocked in a single call and is never briefly ready (it is absent from `?ready=true`). The server stamps `blockedAt` on create when none is supplied; a supplied `blockedAt` wins. `POST /tasks/:id/unblock` returns it to `pending`, clears `blockedReason`/`blockedAt`, and it then appears in `?ready=true`.

**Block time.** Every path that moves a task into `blocked` stamps `blockedAt`: create-as-blocked, `PATCH /tasks/:id` with `status: blocked` (a supplied `blockedAt` wins), `/fail`, the skip-streak auto-block from `/skip` and the stale-claim reaper, and the dispatch gate. A task that is already blocked keeps its `blockedAt`; one that left `blocked` and is blocked again gets a fresh time. `PATCH /prs/:id` with `blocked: true` on a PR that is not blocked stamps the PR's `blockedAt` the same way.

## Task priority

`Task.priority` is one of `low`, `medium`, or `high`; a new task without one defaults to `medium`. The column is a plain string (no DB enum) and the values are validated by the shared module `task-store/src/priority.ts`. Legacy values are normalized to the enum (`urgent`/`critical`/`high` → `high`, `low` → `low`, everything else → `medium`).

**Who sets it.** Patrol fix skills and `test-fix` write `low`, since a coverage or entropy finding is not urgent. `plan-session` stamps the session's default (`medium`) onto its tasks and sets `high` only when the engineer asks for it. Priority lives on the task, not the session.

**PR inheritance.** A pull request has no priority column. `GET /prs?ready=true` derives it on read as the highest priority among the tasks linked to the PR; a PR with no linked task counts as `medium`.

**Ranking.** The loop orders ready work by priority (`high` > `medium` > `low`), then oldest first. See `agent/src/coding/work-selector.ts`.

**Low aging.** A `low` item at least 7 days old competes as `medium`, so low-priority work cannot starve. `high` never ages. Set `SHIPWRIGHT_PRIORITY_LOW_AGING_DAYS` to change the threshold; an invalid or negative value falls back to 7.

## Task kind

`Task.kind` is a `TaskKind` enum — `dev` (the default), `prd`, `initiative`, `idea`, or `command` — recording what a task *is*, as
opposed to what state it's in:

| `kind` | Meaning | Dispatched as |
|---|---|---|
| `dev` | An ordinary work item. The default, and what every row created before the enum existed was backfilled to. | `/shipwright:dev-task {id}` |
| `prd` | A product spec awaiting an autonomous planning pass. Never part of the `?ready=true` set — a PRD task has no dependency graph to resolve and must not be picked up as dev work. | `/shipwright:plan-session {repo} {session} --autonomous {id}` |
| `initiative` | Early-stage idea or initiative not yet ready for planning. Never part of the `?ready=true` set and never executed as regular work. Can be closed out after planning via `--initiative`. | `/shipwright:plan-session {repo} {session} --initiative {id}` or `/shipwright:prd {session} --initiative {id}` (close-out only) |
| `idea` | Brainstorm or concept pending review and scoping. Never part of the `?ready=true` set and never executed as regular work. Can be closed out after planning via `--initiative`. | `/shipwright:plan-session {repo} {session} --initiative {id}` or `/shipwright:prd {session} --initiative {id}` (close-out only) |
| `command` | A system cron's command-style work. Never part of the `?ready=true` set and never goes through `pr_open`; closed via `POST /tasks/{id}/complete` or `POST /tasks/{id}/fail` (see the **Command tasks** note in the [system-cron contract](./task-store-system-crons.md#system-cron-contract)). | `/shipwright:dev-command {id}` (dispatched by the `shipwright-command` cron through `shipwright-loop`) |

Filter on it with `?kind=dev` / `?kind=prd` / `?kind=initiative` / `?kind=idea` / `?kind=command`; `agent/src/coding/check-plan.ts` collects the plan phase's
candidates with `?kind=prd&status=pending`. A PRD task is deliberately excluded from `?ready=true` —
it has no dependency graph to resolve and must not be picked up as dev work. Initiative and idea tasks
are also excluded from `?ready=true` as they are not yet planned work.
An initiative or idea task can be closed out by the plan that fulfils it: `/shipwright:plan-session {repo} {session} --initiative {id}` PATCHes it to `done` (with `source: planning/{session}/PLAN.md` and `planDocumentId` set to the plan document) after the bulk task write succeeds. When the initiative is already closed (for example `/prd` closed it first), plan-session leaves `status` and `source` alone and still sets `planDocumentId`. `/shipwright:prd {session} --initiative {id}` does the same after the spec is finalized (with `source: planning/{session}/SPEC-{NNNN}.md`, or `planning/{session}/PRODUCT-SPEC.md` for spec 1, and `specDocumentId` linking the registered spec document). Wrong kind, already-closed, missing, or failed PATCH only warns — it never fails the session.

`autonomousPlanSession` was a boolean predecessor to `kind` (TKD-1.1 introduced `kind` alongside it
for a transition window; TKD-1.3 dropped the legacy column, field, and query filter once every
writer — squadron (TKD-1.2) included — moved onto `kind`). `kind: "prd"` is now the only spelling;
there is no dual-accept normalization and `?autonomousPlanSession=` is no longer a recognized
filter.

## Dependency satisfaction rules

When `GET /tasks?ready=true` evaluates whether a task is eligible to run, it checks whether all of the task's dependencies are "satisfied." A task's dependencies are specified in its `dependencies` array (a list of task IDs). An entry may carry a per-edge status gate, `ID@released` or `ID@deployed` (see [per-edge gates](#per-edge-status-gates)); an unflagged entry is satisfied when its task meets one of these conditions:

1. **Terminal status** — the dependency's `status` is `merged`, `done`, `deployed`, `released`, or `cancelled`. These statuses indicate the dependency is complete and no longer blocking.

2. **Same-branch bundled** — the dependency has `status = pr_open` or `status = approved` AND its `branch` field equals the requesting task's `branch` AND its `repo` equals the requesting task's `repo`. This indicates both tasks are part of the same feature branch and their PRs are bundled together in the queue (reviewed/approved as a unit). Not applied when the branch is listed as `unbundled` in the repo's `.shipwright/branches.json` — see [Unbundled branches](./task-store-dispatch-guards.md#unbundled-branches-shipwrightbranchesjson); there the dependency must be merged, as in rule 3.

3. **Cross-branch merged PR** — the dependency has `status = pr_open` AND its `pr` field is set (not null) AND the referenced GitHub PR number is merged in the repository. This indicates a dependency from another branch whose work has landed.

4. **Any other status is not satisfied.** If a dependency does not match one of the three rules above (e.g., it has `status = pending`, `status = blocked`, or is `pr_open` on a different branch with no PR link), the task cannot run — the dependency is unsatisfied and the task is excluded from `?ready=true` results.

### Per-edge status gates

An edge can require a specific deployment stage instead of the default rules above. Write the dependency entry as `ID@released` or `ID@deployed`:

- The edge is satisfied only when the dependency's `status` is exactly the flagged status, or is `done` or `cancelled`.
- A flagged edge bypasses rules 1–3 above, including same-branch bundling and the cross-branch merged-PR check. A dependency at `merged` with no `releasedAt` / `deployedAt` does not satisfy `ID@released` or `ID@deployed`.
- The gates key off timestamps, not the exact status. `releasedAt` means the change shipped in a release; `deployedAt` means it is running in the deployed environment. `ID@released` is satisfied when the dependency's status is closed (`released`, `deployed`, `done` or `merged`) and `releasedAt` is set; `ID@deployed` likewise needs `deployedAt`. A `deployed` task has shipped, so it satisfies `@released` whether or not `releasedAt` is set (and `@deployed` as well), a `released` task with no `deployedAt` satisfies only `@released`, and a `merged` task with neither timestamp satisfies neither. For compatibility, a dependency whose status equals the gate satisfies it even if its timestamp was never stamped (rows from before this rule), and `done` / `cancelled` satisfy every flagged edge.
- Moving a task to `deployed` (PATCH, `PATCH /tasks/by-pr`, or unblock) keeps any `releasedAt`; a task that skips `released` gets both `releasedAt` and `deployedAt` stamped. A timestamp supplied in the request wins. The ready filter, `blockedBy`, the session rollup and the admin mirror (`admin/src/coding/parse-dependency.ts`, checked by a parity test) all apply this one rule.
- Only the suffixes `@released` and `@deployed` are recognized. Any other `@` suffix is treated as part of the id, so the entry resolves to an unknown dependency and blocks the task.
- Consumers parse entries with `parseDependency()` in `task-store/src/dependency.ts` (the admin UI mirrors it in `admin/src/coding/parse-dependency.ts`). Blocked-by reporting emits the same `dependency` entries for flagged edges as for unflagged ones.

## PR tracking & dispatch guards

PR origin metrics and verification checks are documented in [`task-store-pr-tracking.md`](./task-store-pr-tracking.md), review passes in [`task-store-quality-recording.md`](./task-store-quality-recording.md#review-passes), and skip tracking (reason-aware auto-block), the same-branch exclusivity guard, and the session archive sweep in [`task-store-dispatch-guards.md`](./task-store-dispatch-guards.md).

`GET /verification-checks/summary?from=&to=` returns verification checks counted by check name and status in one request: `{ from, to, checks: [{ checkName, status, count }] }` over `at` in `[from, to)`. Both bounds are required ISO timestamps (`400` if malformed or inverted). Agent tokens see only their account and token repos; admin tokens may narrow with `?accountId=`. It is off the MCP surface.

## Review passes

`POST /prs/:id/review-passes` records one review pass on a PR in one transaction: a `ReviewerOutcome` row per configured reviewer (`reviewerType`, `model`, and `returnedCount` / `survivedCount` / `postedCount`, zero stored as `0`, plus the pass `verdict` and `totalFindings`) and a `ReviewFinding` row per merged finding (`reviewers`, `verification` of `verified` / `dropped` / `unverified`, `posted`, `file`, `line`, `title`, `commentId`). The pass is keyed by the PR record plus the reviewed `commitSha`, or `reviewCycle` when no commit is sent: re-sending a pass replaces it (no duplicates, `200`), a new commit is a new pass (`201`). `GET /prs/:id/review-passes` reads them back. These tables are separate from the `PrFinding` findings ledger, which this path never writes, and both routes are off the MCP surface. `GET /review-findings` lists the finding rows for an export; it takes optional `severity`, `category`, `reviewer` and `verification` filters (the summary's group values, e.g. `not recorded`, `verified, not posted`), ANDed, with `total` counting the filtered set. `GET /gate-events` lists PR gate events with their PR's repo and number. `GET /adherence-facts` returns the tasks and PR records the admin adherence report scores, with each task's verification checks and each PR's gate events joined server-side, paged by an explicit cursor. Details in [`task-store-quality-recording.md`](./task-store-quality-recording.md#review-passes).

## Required-dispatch gate outcomes

After a gated `review` or `dev-task` run, the loop records whether the run made every required subagent dispatch. `POST /prs/:id/gate` records it on the PR record (review runs) and `POST /tasks/:id/gate` on the task (dev-task runs).

Request body: `{ "phase": "review" | "dev-task", "outcome": "pass" | "miss" | "exempt", "missing"?: ["<agent type>"], "mode"?: "report" | "enforce", "reason"?: "<text>" }`.

- A `miss` must name at least one `missing` type; `pass` and `exempt` must name none. `missing` defaults to `[]`. `reason` says why an `exempt` run was exempt (for example `silent`).
- An unknown `phase`, `outcome` or `mode`, or `missing` types that don't fit the outcome, is a `400`. An unknown id is a `404`, as is a record in another account or outside an agent token's repo scope.
- Each call appends one event row (`PullRequestEvent` or `TaskEvent`) with `field: "gate"`, `method: "recordGate"`, the caller as `actor` (the agent id, or `system` for an admin token) and the outcome as JSON in `newValue`, e.g. `{"phase":"review","outcome":"miss","missing":["shipwright:code-reviewer"],"mode":"report"}`. Read them back with `GET /prs/:id/events` or `GET /tasks/:id/events`.
- `mode` is `report` (the default) or `enforce`. In report mode the event is the only write: `blocked`, `blockedReason`, `reviewState` and the task's `status` are never changed. The response is the record as it stands.
- In `enforce` mode the call also updates state through the regular blocking columns, in the same transaction as the event writes. There is no miss-counter column: the consecutive-miss count is derived from the record's own gate events (trailing `miss` events since the last `pass`; `exempt` events are ignored), counting only events before the current call. `PullRequestEvent` rows for `/prs/:id/gate`, `TaskEvent` rows for `/tasks/:id/gate`:
  - `pass`: clears a PR block (`blocked`, `blockedReason`, `blockedAt`) only when its `blockedReason` starts with `gate:`; a block set by anything else (skips, CI failures, a human) is left alone. `exempt`: nothing changes.
  - First `miss` (no earlier misses): a `review` miss on a PR sets `reviewState` to `pending`, withdrawing the review so it is re-run. A `dev-task` miss sets `blocked=true`, `blockedReason` `gate: dev-task missing <types>` and `blockedAt` on the PR (it does not overwrite an existing block). On `/tasks/:id/gate` this is written to the task's PullRequest (matched by account, `repo` and `pr`); the task itself keeps its status. A task with no PR yet has nowhere to block, so only the events change. A `review` miss on `/tasks/:id/gate` has no task-level state; use the PR route for review gates.
  - Second consecutive `miss` (later misses stay blocked): the record is blocked with a reason naming the phase and missing types (`gate: <phase> missing <types> (<n> consecutive misses; no further automatic attempt)`). A PR gets `blocked=true`, `blockedReason` and `blockedAt`. A task gets `status: blocked`, `blockedReason` and `blockedAt` (a task already in a closed status keeps its status), and its PR is blocked the same way. A blocked record is not re-dispatched, so there is no third automatic attempt; a human clears it with `unblock`. Because the count comes from events, `unblock` does not reset it: one further miss re-blocks the item until a `pass` is recorded.
  - A pass on `/tasks/:id/gate` also clears a `gate:` block on the task's PR. A dev-task pass on `/prs/:id/gate` clears a `gate:` block on that PR.
  - History: besides the `gate` event (its JSON `mode` is `enforce`), each changed column gets its own event row with `method: "recordGate"` and the old and new value, for example `reviewState` `posted` to `pending`, `blocked`, `blockedReason`, `blockedAt` (and `status` for a task). `GET /prs/:id/events` therefore shows why a review was withdrawn.
  - Concurrent enforce calls on one record serialize on a row lock (`SELECT ... FOR UPDATE`), so each sees the earlier call's event and no miss is lost.
  - Response: the record, with `gateMissCount` set to the derived consecutive-miss count after this call (`1` on a first miss, `2`+ on later misses, `0` after a `pass`; an `exempt` keeps the prior count). The agent's first-miss reaction (review dismiss/comment, dev-task retry prompt) acts only when it is `1`.
  - Enforce mode needs no migration; it only drives columns that already exist. The legacy hold and miss-counter columns are no longer read or written (an enforce-mode gate response overrides `gateMissCount` with the derived count, as above).

## Gate modes and miss handling (operator notes)

The loop's gate mode is the `SHIPWRIGHT_LOOP_DISPATCH_GATE` env var on the agent ([configuration-agent.md](./configuration-agent.md)); the route's `mode` field carries it.

| Mode | Effect |
|---|---|
| `off` | Nothing is evaluated or recorded. |
| `report` (default) | Records a `pass`/`miss`/`exempt` event only; no PR or task state changes. |
| `enforce` | Also acts on a miss, as below. |

- **Roll out report-first.** Run an agent in `report` and read the miss rate in the adherence report's `gate` block before switching it to `enforce`.
- **First miss:** a review run withdraws the review (`reviewState` back to `pending`); a dev-task run blocks the PR (`blocked: true`, `blockedReason` `gate: dev-task missing <types>`) and the next dispatch carries a retry prompt. A passing run clears a `gate:` block.
- **Second consecutive miss:** the task (`status: blocked`) or PR (`blocked: true`) gets `blockedReason` `gate: <phase> missing <types> (...)`. No third automatic attempt; `/shipwright:unblock` shows the phase and missing types, and a human retries or abandons.
- **Switch an agent's mode:** set `SHIPWRIGHT_LOOP_DISPATCH_GATE` to `off`, `report` or `enforce` in that agent's environment. It is read on every run, so no restart is needed; an unset or unknown value is `report`.

## Marking merged tasks deployed or released by PR

`PATCH /tasks/by-pr` is for external deployment/release automation that knows PR numbers, not task ids.

Request body: `{ "repo": "org/repo", "prNumbers": [101, 102], "status": "deployed" | "released", "at"?: "<ISO timestamp>" }`.

- `prNumbers` must hold 1 to 100 positive integers; an empty list, an over-large batch, a non-integer entry, an unknown `status` (only `deployed` and `released` are accepted), a malformed `repo` or an unparseable `at` is a `400`.
- Every task of `repo` whose `pr` is listed is considered. Only tasks currently `merged` transition: they get the requested `status` and `deployedAt` / `releasedAt` set to `at` (default: now), with TaskEvent audit rows.
- Idempotent: a task already at the requested `status` is reported under `unchanged` and left untouched, so repeating a call is safe.
- Tasks in any other status (`pr_open`, `approved`, `blocked`, `done`, ...) are never modified and are reported under `skipped` with their current status. Note that a task already `deployed` is `skipped` (not `unchanged`) when `released` is requested, and vice versa.
- Everything runs in one transaction (including the single `task.write` webhook dispatch): a bundle of tasks on one PR is updated all-or-nothing. A task changing status concurrently aborts the call with `409`; retry.
- Scope: agent tokens may only target a `repo` in their repo scope (`403` otherwise) and only see tasks of their own account; admin tokens are unrestricted or narrowed with `?accountId=`.

Response: `{ "updated": ["<id>"], "unchanged": ["<id>"], "skipped": [{ "id": "<id>", "status": "pr_open" }] }`.

The manual two-request alternative is `GET /tasks?pr=<n>&repo=<org/repo>` to find the task ids, then `PATCH /tasks/:id` with `{ "status": "deployed", "deployedAt": "<ISO>" }` (or `released` / `releasedAt`) per task; `PATCH /tasks/by-pr` replaces that with one atomic request.
