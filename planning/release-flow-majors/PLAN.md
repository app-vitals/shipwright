# Plan: release-flow-majors

## Pass 1 — 2026-12-11 — specs 1

### Approach
A change the breaking-change gate classifies as breaking ships as a semver major. The release conductor
holds a major as "waiting for adoption" and never dispatches a bump, so a consumer adoption task owns the
whole bump through dev-task, review and patch. Minor and patch releases keep auto-bumping. A repo config
lists branches that do not bundle, so adoption tasks on the shared bump branch run one at a time with one
PR each. The bump defer rule stops counting tasks that are not live.

Evidence: a pending task with unmet dependencies held the bump branch (it defers on pending, in_progress
and pr_open), and the specialists lane stayed deferred for three days; run-missing reports while a step is
deferred. The gate failed twice in the last 34 PR runs, both on the unclassified workspace template.
Renovate has no automerge, so it needs no change.

### Design by layer
- Agent repo (gate): classify workspace templates (removed or renamed template, removed required
  placeholder = breaking; other edits non-breaking). Then require `!` in the PR title or a
  `BREAKING CHANGE:` footer in the body whenever any classifier says breaking; semantic-release cuts the major.
- Shipwright (generic): `.shipwright/branches.json` `{ "unbundled": [branch, ...] }`. For a listed branch the
  task-store ready filter and dependency satisfaction treat tasks as unbundled: a same-branch `pr_open`
  dependency no longer satisfies, the exclusivity guard still serializes, and the PR block rollup, merge
  gate (1b), patch gate (6b.7) and review candidacy check only the PR's own task. Absent file = today's behavior.
- Shipwright (repo only): list `chore/platform-release`; bump defer counts a task only when it is
  in_progress, pr_open, or pending and ready.
- Conductor repo: compare the new release's major with the previous release of the same stream; a major is
  recorded as an `awaiting-adoption` step (no dispatch), alerted after a threshold, completed by the existing
  release-tag rule. Stop reporting run-missing while a step is deferred.

### Tasks
| ID | Repo | Title | Deps |
|---|---|---|---|
| release-flow-majors-1.1 | agent | feat: classify workspace templates in the breaking-change gate | — |
| release-flow-majors-1.2 | agent | feat: require a major marker when the gate classifies a PR breaking | 1.1 |
| release-flow-majors-2.1 | shipwright | feat: add a repo config for branches that do not bundle | — |
| release-flow-majors-2.2 | shipwright | feat: honor unbundled branches in the merge, patch and review gates | 2.1 |
| release-flow-majors-2.3 | shipwright | chore: list the platform bump branch as unbundled | 2.2 |
| release-flow-majors-2.4 | shipwright | fix: count only live tasks when deferring the platform bump | — |
| release-flow-majors-3.1 | conductor | feat: hold major releases as waiting for adoption | — |
| release-flow-majors-3.2 | conductor | fix: stop reporting run-missing while a step is deferred | — |
| release-flow-majors-3.3 | conductor | docs: describe adoption holds in the conductor runbook | 3.1, 3.2 |
| release-flow-majors-2.5 | shipwright | docs: describe the major adoption flow in the release docs | 2.3, 2.4, 3.1 |

### Dependency Map
```
[START]
  ├─ 1.1 ─ 1.2
  ├─ 2.1 ─ 2.2 ─ 2.3 ─┐
  ├─ 2.4 ─────────────┼─ 2.5
  ├─ 3.1 ─┬───────────┘
  │       └─ 3.3
  └─ 3.2 ─── 3.3
```

### Breaking Change Safety
All tasks are additive. Without `.shipwright/branches.json` bundling is unchanged; the gate and conductor
changes only add checks and a new step state. Safe to deploy standalone: yes for every task. The
`@released` edge is not used: no cross-repo task here needs a published version.

### Decision Log
- Who decides a major: defaulted to the conductor alone (no workflow backstop, no artifact), as agreed. A
  hand-dispatched bump of a major would still bump; accepted.
- Unbundled semantics: defaulted to serial reuse of the shared branch, one PR per task, not per-task branches.
- Renovate: defaulted to no change (no automerge configured).
- Template classification: wording edits are non-breaking; removals and renames are breaking.

## Pass 2 — 2026-12-11 — specs none (extends spec 1)

### Why
The unbundled-branch list is per repo, and the specialists lane has its own bump workflow with the same
defer rule as the shipwright one (`scripts/image/bump-defer.ts` defers on any open task on
`chore/agent-base-tag`, pending included). Pass 1 only covered shipwright and the conductor. The existing
credential-hiding adoption tasks are updated in place (branch, description, dependencies) rather than
re-planned.

### Tasks
| ID | Repo | Title | Deps |
|---|---|---|---|
| release-flow-majors-4.1 | specialists | chore: list the base-tag bump branch as unbundled | 2.2 |
| release-flow-majors-4.2 | specialists | fix: count only live tasks when deferring the base-tag bump | — |

### Dependency Map
```
2.2 ─ 4.1
4.2
```

### Breaking Change Safety
Both are additive. Safe to deploy standalone: yes.

### Decision Log
- Existing adoption tasks on own branches are PATCHed (still pending) instead of re-created, and made
  dependent on the unbundled-branch config so they cannot stack.
