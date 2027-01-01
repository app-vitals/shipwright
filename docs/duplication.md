# Duplication

> Automated discovery and tracking of emerging code duplication patterns. The `duplication-scan` skill identifies semantic duplicates (retries, caching layers, error handling patterns); the `duplication-fix` skill proposes extraction and refactoring via task-store tasks; and the `duplication-patrol` system cron runs them once per repo on a weekly schedule, keeping the ledger of observed patterns in the task store.

The duplication patrol is how new [patterns](./patterns.md) are found: a confirmed duplicate is merged, and becomes an enforced pattern when a rule can match it exactly.

## Overview

Code duplication is normal — patterns emerge independently across a large codebase as the team solves similar problems in different contexts. Some duplication is justified (a pattern genuinely fits two different use cases better than one abstraction), but some is accidental and worth converging. The **duplication-patrol** subsystem helps surface candidates for that latter category through a three-layer system:

1. **Detection layer** — `duplication-scan` surveys the codebase for emerging, unnamed duplicate/near-duplicate logic using semantic judgment (not a clone-detection tool like jscpd or SonarQube CPD — it catches *shape and responsibility*, not text similarity). It is report-only: no code changes.
2. **Decision layer** — a human-edited registry (`rule: duplication` entries in `.shipwright/suppressions.yml`) records specific findings that were looked at and deliberately accepted as debt, so the system stops re-flagging them.
3. **Action layer** — `duplication-fix` queues tasks for each promising candidate: one task for a small fix, or a strangler-fig chain (Build → Coexist → Eliminate) for a large or risky one.

The system is driven by the `duplication-patrol` system cron (a built-in, disabled in every account until an operator enables and scopes it).

## What `duplication-scan` does

`duplication-scan` runs a judgment-driven survey of the codebase, looking for emerging, unnamed duplicate/near-duplicate logic. It requires `--repo org/repo` (one repo per run). It loads the decisions registry as a suppression list (missing file is a graceful no-op) and the repo's prior findings from the task store to track what's been observed across runs.

Each run surveys **one partition** (a service or package): one never covered, else the one covered longest ago. The run records `partition_coverage`, which the `patrol-coverage` [readiness check](./readiness.md) reads. A **canonical-home lens** covers rule-like logic (authorization and scope, validation, classification, filtering and paging, client and auth construction): the scan names the one module that should own the rule and counts every other implementation as an occurrence.

For each new or continued candidate, it:

1. Computes a fingerprint: `sha256(normalize(responsibility) + "|" + normalize(canonical_home))`, truncated to a short hex prefix. The fingerprint is stable across runs while the responsibility and its canonical home stay the same; the file list is not part of the key.
2. Increments `occurrence_count` if the fingerprint was seen before, or creates a new ledger entry.
3. Increments `consecutive_stable_runs` if the shape is judged consistent with prior observations, or resets it to `0` if it diverges.
4. Applies the class-based promotion logic (see below: 2 occurrences and 1 stable run for rules, the Rule of Three for utilities) to decide whether the candidate is "ready to propose" for merging.
5. Drafts a `proposed_pattern` for each promoted candidate and validates it with the pattern loader. It is stored on the finding, never written to the repo; an invalid draft is dropped and the candidate stays promoted.
6. Upserts the observed candidates as `PatrolFinding` rows and records exactly one run (with metrics) through `plugins/shipwright/scripts/cron-run-recorder.ts`.
7. Writes `docs/patrols/duplication.md`, listing only open (`ready_to_propose`) patterns — tracking candidates never appear, no matter how high their `occurrence_count`. The file is validated by `check-patrol-docs.ts` (150-line cap, no count tables, no run history) and committed through a docs PR only on material change; an unchanged file opens no PR.

Supports `--summary` (skip the docs file) and `--dry-run` (write nothing, print to stdout).

## What `duplication-fix` does

`duplication-fix` requires `--repo org/repo`, reads the repo's `ready_to_propose` findings from the task store (requiring `duplication-scan` to have run first), re-validates each entry against the live decisions registry, and queues tasks per surviving pattern. A suppressed candidate queues nothing. The tasks are built by `plugins/shipwright/scripts/duplication-tasks.ts`, from the size the skill gives each candidate:

- **Small or mechanical:** one task whose PR adds the shared helper with tests, moves every call site and removes the old copies. The task names the helper and every call site.
- **Large or risky:** a chain. **Build** lands the canonical implementation with no call sites changed. **Coexist** migrates call sites one at a time (or in small, related batches), each in its own PR, with old and new passing the same tests. **Eliminate** removes the old implementation(s). Each task depends on the one before it and has its own branch, so the chain runs serially.
- **False alarm or weak rule:** one `exempt` task, blocked for a person, that proposes the `rule: duplication` suppression entry and changes no code.

A [pattern](./patterns.md) is optional and comes last. When the finding's `proposed_pattern` matches the duplication exactly (a rule that keys on a name alone does not), the final PR adds `.shipwright/patterns/<id>.yml` after the violations are gone, with an empty baseline. A rule that matches nothing also has an empty baseline, so the PR first runs it on the code from before any call site moved. If it misses a moved call site there, the baseline is not empty or the rule matches unrelated code, the PR leaves the pattern out and says why.

Each pattern is routed one of three ways, per the finding-routing contract in [`docs/task-store-system-crons.md`](./task-store-system-crons.md#finding-routing-auto--review--plan):
- **auto** — a clear canonical shape with existing precedent and confirmed occurrences: every task is a pending dev task. A missing pattern does not change the route.
- **review** — a human answer is needed first (multiple plausible shapes, unconfirmed occurrences): the first task is created blocked with a `needs-review:` reason and the dependency edges hold any others. Rejecting a chain means cancelling every task in it, because a cancelled dependency counts as satisfied.
- **plan** — the migration tasks cannot be written up front (more than roughly five call sites, crossing service or repo boundaries, or needing architectural sequencing): one `kind: prd`, `hitl: true` task that a human takes through `/shipwright:prd` or `/shipwright:plan-session`. This is the only task that sets `hitl: true`.

Tasks are queued to the task store (never opened as PRs directly, with `originKind: "cron"`) with id format `duplication-{fp8}-{repo-slug}-{YYYY-Www}-{step}` (ISO week), title `Duplication: {pattern description} ({step})`, and branch `fix/{task-id-lowercased}`. A pattern with an open task (pending, in-progress, blocked, `pr_open` or approved) is not queued again, but a partly filed chain is continued: when no Fix, Eliminate, Plan or Exempt task has been filed yet and not every filed task is cancelled, the builder files only the missing steps, built from the plan recorded on the filed tasks. A chain with a `pattern` step is continued pattern-first (`pattern -> build -> coexist -> eliminate`, or `pattern -> plan`). A chain is also filed in part when the cron's open-task cap (`maxOpenTasks`, see [`task-store-system-crons.md`](./task-store-system-crons.md)) leaves too few free slots; the head of the chain is filed and the rest waits for a later run. Run metrics count `auto`, `review` and `plan` per pattern, not per task (a pattern counts when one of its tasks is filed); `capped` counts the tasks held back by the cap.

Every task follows the [patrol task standard](../plugins/shipwright/references/patrol-task-standard.md).

Supports `--dry-run` (preview only) and `--pattern {fingerprint}` (queue only one candidate).

## The ledger: `PatrolFinding` rows in the task store

The ledger lives in the task store as `PatrolFinding` rows keyed by `(cronId = duplication-patrol, repo, fingerprint)`, so any agent that claims a repo's task sees the same history. Nothing is kept in agent-local `state/` files. The only readable output in the repo is `docs/patrols/duplication.md`: open patterns only, capped at 150 lines, no counts and no run history (those stay in the store).

**One-time import.** On a repo's first run the store has no prior run. If the agent still has the legacy local ledger, `cron-run-recorder.ts prior --legacy-shape consolidation-ledger` returns that file's candidates filtered to the repo, they become the first run's findings, and the file is deleted after the run is recorded successfully. This preserves the multi-week stabilization history across the cutover. After that the legacy file is never read again.

### Finding shape

Each row carries the store's `status`, `firstSeen`, `lastSeen`, `occurrenceCount` and append-only `history`. The scan keeps the rest in `detail`:

| Field | Type | Description |
|-------|------|-------------|
| `fingerprint` | string | Join key (see below). |
| `status` | `"tracking"` \| `"ready_to_propose"` | `"tracking"` until promotion criteria are met (see below); `"ready_to_propose"` once promoted. Can move back to `"tracking"` if a suppression is added after promotion. |
| `detail.description` | string | Most recently recorded pattern description. |
| `detail.files` | string[] | Most recently observed involved files/line ranges. |
| `detail.occurrence_count` | number | Effective number of runs in which this fingerprint was observed (includes an imported legacy count). Never decremented. |
| `detail.consecutive_stable_runs` | number | Most recent streak of runs judged consistent with the prior shape. Reset to `0` on any judged divergence. |
| `detail.notes`, `detail.proposed_shape` | string | Why the instances look like the same responsibility, and the proposed canonical shape. |

### Fingerprint

The fingerprint is a stable hash of the candidate's normalized **responsibility** joined with its normalized **canonical home**:

```
fingerprint = sha256(normalize(responsibility) + "|" + normalize(canonical_home))
```

The involved file list is not part of the key, so a new file re-implementing the responsibility adds an occurrence to the existing finding instead of resetting its history. Findings recorded before this scheme (keyed on description plus files) are left in place as legacy-keyed and read as `utility`.

### Promotion rule

Each candidate has a `class` in `detail`: `rule` (authorization and scope, validation, classification, filtering and paging, client and auth construction) or `utility`. A candidate's `status` becomes `"ready_to_propose"` only when the class threshold is met and it is not suppressed (re-evaluated fresh every run):

1. `rule`: `occurrence_count >= 2` and `consecutive_stable_runs >= 1`. `utility`: `occurrence_count >= 3` and `consecutive_stable_runs >= 2` (the Rule of Three).
2. Not currently suppressed by a `rule: duplication` entry in `.shipwright/suppressions.yml` (or the suppression has expired or its revisit condition has been met).

Both conditions are always re-validated; nothing is permanently promoted or suppressed independent of current ledger and suppressions-file state.

## Accepted duplication debt: `.shipwright/suppressions.yml`

Accepted duplication debt is recorded as `rule: duplication` entries in the repo's `.shipwright/suppressions.yml`, the same file the other scans use (see [Suppressions](./suppressions.md)). Both skills read only this file, never a file under `.claude/shipwright/` or `docs/`. It records specific `duplication-scan` findings that were looked at and deliberately accepted as debt, so the system stops re-flagging them.

### Who edits it and when

Humans only, not agents. Entries are added:
- During review of a `duplication-fix` PR when a proposed convergence is rejected as not worth doing right now.
- Proactively, when the team already knows a pattern is duplicated by design and wants to pre-empt the scan flagging it.

A missing file is a graceful no-op ("no suppressions configured").

### Entry format

```yaml
suppressions:
  - rule: duplication
    match: { pattern: <short, concrete pattern name> }
    status: false_positive          # or accepted_risk with expires
    reason: >-
      <what is duplicated, the decision, why it is justified, and any revisit condition>
    addedBy: <who>
    date: 2026-01-01
```

`match.pattern` is the match key; keep it concrete enough that a future reader (or `duplication-scan` itself) can tell whether a newly surveyed candidate is the same thing. The skills compare by judgment against `pattern` and `reason`, not string equality. Use `accepted_risk` with `expires` when the revisit condition is a date: the entry stops suppressing after that day and the pattern can resurface. Use `false_positive` (never expires) otherwise, and state the revisit trigger in `reason`; the skills treat a stated, met condition as lifting the suppression.

### How to add or revise an entry

1. Add or edit the `rule: duplication` entry in `.shipwright/suppressions.yml`.
2. Validate with `bun plugins/shipwright/scripts/suppressions.ts .shipwright/suppressions.yml`.
3. Commit and push as a normal PR (this is repo state, not generated).

The suppressions are always re-checked live by `duplication-scan` before promotion, never cached across runs.

## The cron: `duplication-patrol`

`duplication-patrol` is a system cron: the admin scheduler queues one task per repo (`/shipwright:duplication-scan --repo {repo}` then `/shipwright:duplication-fix --repo {repo}`) on a weekly schedule (Monday at 05:00 UTC, cron expr `0 5 * * 1`). It is **disabled** by default in every account; an operator enables it and scopes it to repos on the admin system-crons page. Each run appends one run record (outcome, commit, metrics) to the repo's run history. See the system-cron contract in [`docs/task-store-system-crons.md`](./task-store-system-crons.md#system-crons).

## Renamed from the consolidation patrol (RDY-6.1)

This patrol used to be the consolidation patrol. The cron id, the two skills and their commands, the decisions registry (now `.shipwright/suppressions.yml`, out of `.claude/`), the per-repo patrol doc (`docs/patrols/duplication.md`) and the task id prefix (`duplication-`) all changed in one release, with no forwarding stubs for the old names. See [`docs/migration.md`](./migration.md) for the full list.

- **Pattern tracking restarts from zero.** No data is backfilled: a one-time task-store migration deleted the old definition and its triggers, runs and findings, so every candidate starts again at `occurrence_count` 1 and needs fresh runs to meet its class threshold (rule: two occurrences and one stable run; utility: three occurrences and two stable runs) before it is `ready_to_propose`.
- **Enable and scope the new cron.** `duplication-patrol` is disabled by default in every account, even where the old cron was enabled. An operator must enable it and set its repo scope on the admin system-crons page.
- The legacy agent-local import shape (`--legacy-shape consolidation-ledger`) keeps its old name.

## See also

- [`plugins/shipwright/skills/duplication-scan/SKILL.md`](../plugins/shipwright/skills/duplication-scan/SKILL.md) — the scan skill
- [`plugins/shipwright/skills/duplication-fix/SKILL.md`](../plugins/shipwright/skills/duplication-fix/SKILL.md) — the fix skill
- [`plugins/shipwright/skills/duplication-scan/references/ledger-schema.md`](../plugins/shipwright/skills/duplication-scan/references/ledger-schema.md) — the finding `detail` schema and the legacy shape the one-time import reads
- [`docs/suppressions.md`](./suppressions.md) — the suppressions file that holds accepted duplication debt
- [`plugins/shipwright/references/decisions-registry.md`](../plugins/shipwright/references/decisions-registry.md) — the shared decisions-registry pattern this registry is one instance of (also consumed by test-inventory/test-fix)
- [`plugins/shipwright/scripts/cron-run-recorder.ts`](../plugins/shipwright/scripts/cron-run-recorder.ts) — the run recorder and legacy import
- [`plugins/shipwright/scripts/check-patrol-docs.ts`](../plugins/shipwright/scripts/check-patrol-docs.ts) — validates `docs/patrols/duplication.md`
