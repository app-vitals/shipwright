# Plan: test-readiness-fixes

## Design

Small changes to the test-readiness skills so generated work stops getting stuck. No spec document; the brief came from the planning conversation.

Problems seen: required checks recommended per job without covering path filters; branch protection tasks filed as blocked and then handed to agents; a separate coverage settings lifecycle; new testing approaches blocked one task at a time; conversation resolution still listed in one skill.

## Decision Log

- One required `CI` check; job-level skips are allowed but not preferred over running everything.
- Settings changes are hitl tasks with no coding.
- Rising coverage minimum inside CI; 90% line target.
- New layers or approaches wait until their proposal merges; the normal review and merge process is the approval, including agent merges.
- Start with one test job; split only on a measured speed need.
- No change for missing-coverage lessons or missing coverage scripts: existing behavior covers them.
- Approval counts, bypass users, auto-merge and merge scripts are left to a later session.

## Tasks

### test-readiness-fixes-1.1: feat: recommend one CI check and one test job by default
Branch: `feat/test-readiness-fixes-1-1-one-ci-check` · Deps: none · 4h · complexity 3 (sonnet)

Update skills/repo-config and skills/test-design (and speed-budgets, test-migration, test-roadmap or templates where they say otherwise).

Required checks:
- Recommend one required check named `CI`. Other checks (for example secret scanning) may stay separate only if they report on every PR. Later test jobs join `CI` without a settings change.
- Safe skips: the workflow starts on every PR and default-branch push, with no workflow-level path filter. A change-detection job decides which tests are affected, and optional jobs use job-level `if:`. The `CI` job uses `if: always()` and needs change detection and every test and coverage job. It fails when change detection does not succeed or give valid choices, or any needed job fails or is cancelled. Only intentional skips pass. Require `CI`, not the optional jobs: a job skipped because an earlier job failed must not let a PR through. Include a YAML example.
- Never require a workflow that may not start: its check stays pending and blocks the PR.
- Prefer running all tests. Warn that path rules can skip tests affected by a change; include shared code, dependencies and build settings, and run tests when unsure.
- Warn that `CI` is reported after the jobs it needs: custom automation that watches checks and merges with --admin must wait for the whole workflow run first (scripts/platform-bump-gate.sh is an example).
- Remove conversation resolution from the test-design protection list. Keep the repo-config advice against it and against up-to-date branches. Leave approvals, bypass users and auto-merge advice unchanged.

CI shape:
- Default to ONE test job for unit, integration and smoke, replacing the one-job-per-layer default. In-process test workers are still fine. E2E and canary placement is unchanged.
- Keep the speed measurement: 15-minute budget, per-layer measurement when over 50% twice. That trigger prompts investigation and does not by itself justify a split.
- Split jobs only when CI is taking too long against the 15-minute budget and measurements show a split saves meaningful time (keep the existing overhead test). Remove flake or slowness history as a reason on its own; fix those tests first.
- Split jobs follow the safe-skip rules and the all-layer coverage contract (references/coverage-output.md).
- Repos that already have separate jobs need not merge them.
Follow plugins/shipwright/CLAUDE.md. Update the SKILL.content.test.ts files that pin the changed text. This changes guidance for future runs; do not rewrite existing tasks.

Acceptance criteria:
- Guidance recommends one required `CI` check with the safe-skip rules and a YAML example, and warns about path rules and late-reported checks
- No guidance asks for conversation resolution
- One test job is the default; splitting requires a measured speed need
- Tests: update repo-config, test-design and related content tests; retire assertions for the per-layer-job default and old split reasons

### test-readiness-fixes-1.2: fix: file branch protection changes as hitl tasks
Branch: `fix/test-readiness-fixes-1-2-hitl-protection-tasks` · Deps: test-readiness-fixes-1.1 · 3h · complexity 3 (sonnet)

Change the pairing rule in skills/repo-config, skills/test-roadmap step 6 and skills/test-fix route (b).
- Emit a settings task only when a repo first sets up, or switches to, the required `CI` check. Adding later jobs to `CI` emits none.
- The settings task is `hitl: true`, `status: pending`, contains no coding, has a `## Human steps` section, and depends on the task that adds `CI`. Steps: confirm `CI` passed, then change the required checks. Only work that needs the new rule depends on it.
- Reason: today it is filed as blocked, and unblocking hands it to an agent that may lack permission to read or change branch protection.
Update the routing contract to allow this as a second human-only dev task: docs/task-store.md, skills/task-store, skills/test-fix, and plugins/shipwright/test/test-readiness-contract.content.test.ts. Other skills' routing is unchanged; check whether any shared test or code enforces the old rule. Secret setup keeps its current handling.
Follow plugins/shipwright/CLAUDE.md. Update the SKILL.content.test.ts files that pin the changed text. This changes guidance for future runs; do not rewrite existing tasks.

Acceptance criteria:
- A settings task is filed only when setting up or switching to `CI`
- It is hitl, pending, has human steps and no coding, and depends on the CI task
- Routing docs allow this case; other routes are unchanged
- Tests: update the contract and content tests that forbid a hitl dev task, keeping the rule for other cases

### test-readiness-fixes-1.3: feat: enforce a rising coverage minimum inside CI
Branch: `feat/test-readiness-fixes-1-3-rising-coverage-minimum` · Deps: test-readiness-fixes-1.2 · 4h · complexity 3 (sonnet)

Update skills/repo-config, skills/test-design (and its template) and skills/test-roadmap.
- Order: publish coverage first, then add tests until line coverage reaches 90%. Change the test-design line floor from 80% to 90%. Leave branch and other coverage rules unchanged.
- Enforce a rising minimum: start at current coverage, fail below it, and have tasks that add coverage raise it until it reaches 90%.
- Check it where all layer reports come together. With one test job, in that job. With split jobs, in a coverage-check job on PRs and the default branch that `CI` needs.
- Follow references/coverage-output.md: all layers, lcov combined by (file, line) rather than summed, and the same .shipwright/coverage.json exclusions as the published figure.
- On the default branch, always run every coverage layer and publish a complete report. On PRs, either run every coverage layer, or skip all layers and the check together for a change that clearly cannot affect them. Never compare partial coverage with the full minimum. A missing or failed report fails the check. Update coverage-output.md if its examples conflict.
- Remove the separate never-decrease settings task, the three-stage lifecycle and test-roadmap step 9's automatic 90% promotion task. Keep step 9b (publish the coverage artifact) and the line-coverage filler rules.
Follow plugins/shipwright/CLAUDE.md. Update the SKILL.content.test.ts files that pin the changed text. This changes guidance for future runs; do not rewrite existing tasks.

Acceptance criteria:
- The line target is 90% everywhere in these skills
- The rising minimum is checked on complete all-layer results inside `CI`, with no separate settings task
- The never-decrease task and automatic promotion task are gone
- Skip rules never compare partial coverage, and default-branch runs publish complete reports
- Tests: update content tests; retire three-stage lifecycle and promotion assertions

### test-readiness-fixes-1.4: feat: hold new test approaches until the plan merges
Branch: `feat/test-readiness-fixes-1-4-hold-new-approaches` · Deps: test-readiness-fixes-1.3 · 5h · complexity 4 (sonnet)

Update skills/test-fix and skills/test-readiness for scheduled runs (`--origin-cron test-readiness`). Standalone test-fix runs are unchanged.
- Rows that follow existing patterns are queued right away. A test layer or approach is existing if code on the default branch already uses it, or the blueprint merged into the default branch includes it. An unmerged proposal does not count.
- Rows needing a new layer or approach, and rows that depend on them, are not filed until the proposal is on the default branch. This applies to the first run and to any later run that proposes something new. In the normal flow that is when the PR's task reaches merged, deployed or released. Approval uses the repo's normal review and merge process; add no human hold, even where agents may approve and merge. Adding the CI job itself is not a new test approach.
- Check for waiting work even when all artifacts are fresh. Today the run exits early, so approved rows would never be filed. Without --publish it stays a dry run. Existing duplicate checks apply. Approval is judged against the default branch, including when an earlier refresh PR is still open.
- List waiting rows in the PR body and the run report.
- Remove test-fix review rule (d) (no precedent blocks the task); the plan approval covers it. Other review rules and the plan route are unchanged.
Follow plugins/shipwright/CLAUDE.md. Update the SKILL.content.test.ts files that pin the changed text. This changes guidance for future runs; do not rewrite existing tasks.

Acceptance criteria:
- Existing-pattern rows queue on the first run; new-layer or new-approach rows and their dependents do not
- Held rows are filed on a later run once the proposal is on the default branch, even with fresh artifacts, without duplicates
- Waiting rows are listed in the PR body and run report
- No human hold is added to the PR, and the no-precedent review block is removed
- Tests: add content tests for the approval rule and fresh-run filing; retire rule (d) assertions

## Dependency Map

```
1.1 -> 1.2 -> 1.3 -> 1.4
```

| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| 1.1 | none | 1.2 | |
| 1.2 | 1.1 | 1.3 | |
| 1.3 | 1.2 | 1.4 | |
| 1.4 | 1.3 | none | |

## Breaking Change Safety

- 1.2 changes the routing contract; its docs, skills and tests change in the same task.
- 1.3 removes a roadmap step; existing filed tasks are not rewritten.
- Each task is safe to deploy standalone, in order.
