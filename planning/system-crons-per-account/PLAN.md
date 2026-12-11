# System Crons Per Account — Plan

**Session**: system-crons-per-account
**Repo**: app-vitals/shipwright
**Spec**: `planning/system-crons-per-account/PRODUCT-SPEC.md` (spec 1, revised 2026-12-09)
**Date**: 2026-12-09

## Technical design

### Approach

A system cron is identified by account plus id. The eight built-in definitions are read
from `DEFAULT_SYSTEM_CRONS` in code; an account stores only its own state for a built-in
(`enabled`, `enabledAt`, `repoScope`, `repos`). Nothing is inserted at boot, so every account
lists every built-in, disabled, until someone enables it there. Custom crons belong to one
account and store all of their fields.

### DB

- `SystemCronDefinition`: primary key changes from `id` to `(accountId, id)`. No column is
  dropped. A built-in's row still carries `name`, `schedule`, `timezone` and the templates
  (the columns stay `NOT NULL`); they are written from the code defaults when the row is
  created and are never read back for a built-in.
- `SystemCronTrigger`: unique key changes from `(cronId, scheduledFor)` to
  `(accountId, cronId, scheduledFor)`; the foreign key to the definition becomes the
  composite `(accountId, cronId)`.
- The migration only widens keys. Every existing row satisfies the new keys because ids are
  unique today, so there is no backfill and nothing to check against live data.

### Business logic

- `task-store/src/system-cron-service.ts`
  - A pure resolver combines a built-in definition with an account's stored row (or no row)
    into the cron the API returns, with a `builtIn` flag.
  - `list` for an account returns every built-in plus the account's custom crons. Without an
    account (admin token only) it returns the resolved crons of every account that has at
    least one stored row.
  - By-id operations look a cron up by account plus id and fall back to the built-in.
    Enabling, disabling or scoping a built-in with no row creates the row.
  - `reconcileDefaults` and its boot call are removed.
  - `fire` locks on account plus cron id and checks for an open scan task within the account.
  - Task ids keep `SC-{cronId}-{slot}-{owner}-{repo}` in the bootstrap account (the
    standalone account when configured, else `default`) and include the account id elsewhere.
- `task-store/src/readiness-summary-service.ts` reads the resolved cron, so a built-in with
  no row reads as disabled.
- `admin/src/coding/system-cron-scheduler.ts` sends each cron's account on its last-trigger
  and fire calls, narrows the repo set to repos covered by a loop-enabled agent in the
  account, still claims a slot whose repo set is empty, and isolates a failed fire to its
  account.
- `task-store/src/task-data-move.ts` updates cron repo selections instead of refusing.

### APIs

- Every `/system-crons` call resolves one account: the token's account for an agent token;
  for an admin token `?accountId=`, else `422`. The list call keeps its all-accounts form.
- `PATCH` rules are unchanged (built-ins accept only `repoScope` and `repos`).
- New: `DELETE /system-crons/{id}` for custom crons (`409` for a built-in).
  `POST /system-crons` with a built-in id is `409`.
- `POST /system-crons/{id}/fire` accepts an empty `repos` list and claims the slot.
- `/metrics/system-crons` rows carry `accountId`; the bucket key is account plus cron id.

### Views/UX

- The system-crons settings page uses `resolveRoleViewScope`: platform admins keep the
  navbar account selector, account owners are fixed to their own account, everyone else
  gets 404 and no nav item.
- Cards show a built-in or custom marker and coverage warnings.
- Custom crons get create, edit and delete forms.
- A banner offers a one-click move when crons are enabled in `default` and the deployment's
  only account is a named one.
- The metrics dashboard shows the account on system-cron rows that span accounts.

### Complexity risks

- **By-id calls without an account become `422`.** Today an admin token may omit the
  account because ids are unique. The scheduler, the admin fetchers and the metrics client
  are the callers. Task 1.1 makes all of them send the account (the API already accepts it)
  before task 1.3 requires it, so no deploy order leaves the scheduler calling a store that
  rejects it.
- **Primary-key change on a table with rows.** Handled as a key-widening migration with a
  migration integration test that asserts enabled state, `enabledAt`, repo selection and
  trigger rows are unchanged.
- **Scheduler has no agent data today.** Task 2.2 adds a narrow injected dependency built
  from `buildEligibilityIndex`, filtered by account, in the pass that constructs the
  scheduler.
- **One repo may be in two accounts.** Task ids include the account outside the bootstrap
  account so two fires never collide.

### Test reasoning

The spec's Testing Strategy is adopted as written: schema, migration, service and scheduler
at integration against a real database; route contracts and server-rendered pages at smoke
via in-process requests; the resolver, form parsing, coverage narrowing and detection rules
at unit. Time is injected through a `Clock`; no `mock.module()` and no global overrides.

## Tasks

| ID | Title | Layer | Hours | Complexity | Model | Depends on |
|----|-------|-------|-------|------------|-------|------------|
| system-crons-per-account-1.1 | refactor: send the account on every system-cron API call | Shared | 3 | 3 | sonnet | — |
| system-crons-per-account-1.2 | feat: key system crons and triggers by account plus id | Database | 5 | 5 | opus | — |
| system-crons-per-account-1.3 | feat: resolve built-in system crons per account and require an account on cron calls | API | 8 | 5 | opus | 1.1, 1.2 |
| system-crons-per-account-1.4 | feat: add custom system-cron delete and refuse built-in ids on create | API | 3 | 3 | sonnet | 1.3 |
| system-crons-per-account-2.1 | feat: include the account in system-cron task ids outside the bootstrap account | API | 3 | 3 | sonnet | 1.3 |
| system-crons-per-account-2.2 | feat: fire system crons only for repos a loop-enabled agent covers | Background | 6 | 4 | sonnet | 1.3 |
| system-crons-per-account-3.1 | feat: open the system-crons page to account owners and list every built-in | Frontend | 5 | 4 | sonnet | 1.3, 2.1, 2.2 |
| system-crons-per-account-3.2 | feat: warn on enabled system crons with uncovered repos | Frontend | 3 | 3 | sonnet | 2.2, 3.1 |
| system-crons-per-account-3.3 | feat: create, edit and delete custom system crons on the settings page | Frontend | 6 | 4 | sonnet | 1.4, 3.1 |
| system-crons-per-account-3.4 | feat: add the stranded system-cron banner and one-click move | Frontend | 5 | 4 | sonnet | 3.1 |
| system-crons-per-account-4.1 | feat: attribute system-cron metrics by account | API | 4 | 3 | sonnet | 1.3 |
| system-crons-per-account-4.2 | feat: update system-cron repo selections when moving a repo between accounts | CLI | 5 | 4 | sonnet | 1.3 |
| system-crons-per-account-5.1 | docs: document per-account system crons and the upgrade notes | Shared | 2 | 2 | haiku | 1.4, 2.2, 3.3 |

Every task is on its own branch (no bundles). Priority is `medium` throughout. Full
descriptions and acceptance criteria are on the tasks in the task store.

## Dependency Map

```
[START]
  ├─ 1.1: send the account on every system-cron API call (no deps)
  └─ 1.2: key system crons and triggers by account plus id (no deps)
        └─ 1.3: resolve built-ins per account, require an account, refuse second-account
              enable of any cron (built-in or custom) until 3.1 (needs 1.1, 1.2)
              ├─ 1.4: custom cron delete, refuse built-in ids on create
              │     └─ 3.3: custom crons on the settings page (needs 1.4, 3.1)
              ├─ 2.1: account in task ids outside the bootstrap account
              │     └─ 3.1 (needs 1.3, 2.1, 2.2)
              ├─ 2.2: fire only for covered repos
              │     ├─ 3.1
              │     └─ 3.2: coverage warnings (needs 2.2, 3.1)
              ├─ 3.1: page for owners, every built-in listed; lifts 1.3's second-account
              │     enable refusal (needs 1.3, 2.1, 2.2)
              │     ├─ 3.2
              │     ├─ 3.3
              │     └─ 3.4: stranded-cron banner
              ├─ 4.1: metrics by account
              └─ 4.2: move tool updates repo selections
  5.1: docs and upgrade notes (needs 1.4, 2.2, 3.3)
```

| Task | Depends on | Blocks | HITL |
|------|------------|--------|------|
| 1.1 | — | 1.3 | |
| 1.2 | — | 1.3 | |
| 1.3 | 1.1, 1.2 | 1.4, 2.1, 2.2, 4.1, 4.2 | |
| 1.4 | 1.3 | 3.3, 5.1 | |
| 2.1 | 1.3 | 3.1 | |
| 2.2 | 1.3 | 3.1, 3.2, 5.1 | |
| 3.1 | 1.3, 2.1, 2.2 | 3.2, 3.3, 3.4 | |
| 3.2 | 2.2, 3.1 | — | |
| 3.3 | 1.4, 3.1 | 5.1 | |
| 3.4 | 3.1 | — | |
| 4.1 | 1.3 | — | |
| 4.2 | 1.3 | — | |
| 5.1 | 1.4, 2.2, 3.3 | — | |

HITL scan: no tasks require human steps.

Not carried:
- "`task ci` and the repository's CI checks pass" — the repo's merge gate already enforces it.
- "Features 1 to 3 must ship together or behind one release" — replaced by the approved
  design: task 1.1 makes every caller send the account before task 1.3 requires it, and
  task 1.3 refuses enabling any cron, built-in or custom, in any account other than the
  bootstrap account (`409`, on every path: built-in enable, custom create as enabled, custom
  `PATCH` to enabled; per-account state is stored but cannot be turned on). It also refuses
  creating or enabling a custom cron in the bootstrap account whose id is already enabled in
  another account, until 3.1, because pre-existing enabled non-bootstrap custom crons keep
  firing `SC-{id}-{slot}-{owner}-{repo}` today. Tasks 2.1 (account
  in task ids) and 2.2 (coverage narrowing) need 1.3's per-account resolution, so they cannot
  precede it; instead 3.1, which depends on both, lifts the refusal for both. This holds for every
  caller, including platform admins using the existing page or the API directly: no second
  account can enable a cron, built-in or custom, before ids are account-scoped and coverage is narrowed, so two
  accounts never fire the same `SC-...` id and uncovered repos get no tasks. No
  single-release gate is needed.

## Breaking Change Safety

- **1.1** — additive (callers send a parameter the API already accepts). Safe to deploy
  standalone: yes.
- **1.2** — key change on existing tables. It widens keys only; every existing row
  satisfies them, and the service keeps its behaviour in the same PR. Safe to deploy
  standalone: yes.
- **1.3** — changes behaviour: by-id calls without an account become `422`, and the boot
  reconcile is removed. Consumers are the scheduler's HTTP store, the admin fetchers and the
  metrics client; all are migrated in 1.1, which 1.3 depends on (add → migrate → remove).
  The task carries a call-set enumeration as an acceptance criterion. It also keeps a `409`
  refusal on enabling any cron, built-in or custom (including create as enabled and `PATCH`
  to enabled), in any account other than the bootstrap account, so no enable path can reach
  a second account before 2.1 and 2.2 land; 3.1 lifts it for both. Custom ids may repeat
  across accounts (1.2), which is why custom crons need the same gate. Custom crons already
  enabled in non-bootstrap accounts (copied built-ins under new ids) keep firing unscoped
  `SC-{id}-...` task ids, so 1.3 also refuses create/enable of a custom id in any account
  while that id is enabled in another account (until 3.1), so the bootstrap account cannot
  reuse such an id and collide on a shared repo before 2.1.
- **1.4, 2.2, 3.x, 4.1** — additive (3.1 also lifts 1.3's second-account enable refusal
  for built-in and custom crons, only after 2.1 and 2.2 are in place). Safe to deploy standalone: yes.
- **2.1** — changes the task id format for accounts other than the bootstrap account only.
  New such tasks cannot appear while 1.3's refusal blocks enabling a second account's cron;
  pre-existing enabled non-bootstrap custom crons already fire unscoped ids today, and 1.3's
  same-id refusal keeps the bootstrap account from colliding with them until 2.1 lands.
  Safe to deploy standalone: yes. It and 2.2 must land before 3.1, which lifts that
  refusal and is the first task that lets a second account enable a cron.
- **4.2** — replaces a refusal with an update and adds a receipt entry kind; older receipts
  stay readable. Safe to deploy standalone: yes.

## Decision Log

- Built-in schedules, templates and names: stay platform-owned and read-only; an account
  that wants a different schedule creates a custom cron — chosen by the session owner over
  per-account overrides, matching the behaviour that shipped after the spec's first draft.
- Rollout: callers send the account first, then the store requires it — avoids a
  single-release gate.
- Second-account enable gate: 2.1 and 2.2 depend on 1.3, so they cannot block it. 1.3
  refuses a second account's enable of any cron, built-in or custom (`409`), and refuses
  creating/enabling a custom id already enabled in another account; 3.1 lifts both once 2.1 and 2.2 have landed. Chosen over making 2.1/2.2 blockers of 1.3 (a dependency cycle) and over folding
  them into 1.3 (an oversized task).
