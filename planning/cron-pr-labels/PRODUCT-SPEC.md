<!-- shipwright: session=cron-pr-labels repos=app-vitals/shipwright spec=0001 -->
# Label cron-originated PRs — Product Specification

**Date**: 2026-11-30
**Session**: cron-pr-labels
**Repos**: app-vitals/shipwright
**Status**: Draft

## Overview

Every PR whose work originated from a Shipwright cron should carry two GitHub labels, `shipwright` and `cron:<cron-name>`, so a reviewer can see at a glance that no human planned the task. The change is prompt-only, under `plugins/shipwright/`, with no schema, API or platform change.

## Problem Statement

A reviewer opening a Shipwright PR can't tell whether a human planned the work or a cron job generated it. Today only PRs a cron opens directly (docs refresh, test-readiness) get a `shipwright` label. PRs that `dev-task` builds from cron-filed tasks get no label, and nothing names the cron.

## Users & Context

PR reviewers (humans and review agents) triaging Shipwright PRs. `Task.originKind` / `Task.originRef` already exist in the task store, and `dev-task` loads the full task record in Step 1.

---

## Features

### Feature 1: Shared cron-PR-label reference

**Priority**: High
**Description**: A single reference, `plugins/shipwright/references/cron-pr-labels.md`, defines the label mechanics so every call site follows the same contract.

**Requirements**:
- `shipwright` label keeps its existing description ("Opened autonomously by Shipwright") and colour `1D76DB`.
- `cron:<name>` label has description "Opened by the Shipwright <name> cron job".
- `cron:<name>` is truncated to GitHub's 50-character label limit (system cron ids can be 63 characters).
- Order: open the PR first, then `gh label create ... --force || true` for each label, then `gh pr edit --add-label`.
- A label failure prints a warning and never blocks the PR (covers non-GitHub repos and tokens that cannot create labels).
- Idempotent, so safe on a reused branch or an already-open PR.

**Acceptance Criteria**:
- [ ] `references/cron-pr-labels.md` exists and states the two label names, descriptions and colour.
- [ ] It states the 50-character truncation rule for `cron:<name>`.
- [ ] It states PR-before-label order and that label failure is non-blocking (`|| true` / warning).
- [ ] A new `cron-pr-labels.content.test.ts` asserts each of the above and passes.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/references/cron-pr-labels.md` — new

**Testing Strategy**: Layer: unit — content test over a markdown prompt file, no I/O beyond reading the file.

---

### Feature 2: dev-task labels PRs from cron-originated tasks

**Priority**: High
**Description**: After `dev-task` creates the PR, or finds one already open, Step 9 applies both labels when the task's `originKind == "cron"` and `originRef` is non-empty, with the cron name = `originRef`. Any other `originKind` gets no labels. This covers follow-on tasks from `research-docs --auto`, `test-fix --origin-cron test-readiness`, the `SC-*` tasks, and `learn-dream` tasks (`learn-dream-tasks.ts` already stamps `originKind: "cron"`, `originRef: "learn-dream"`).

**Requirements**:
- `references/dev-task/push-and-ci.md` and `commands/dev-task.md` Step 9 reference `cron-pr-labels.md` and gate on `originKind == "cron"` and a non-empty `originRef`.
- Human-planned tasks (any other `originKind`, including `skill`, `document`, `human`, or none) get no labels.
- Applies on both the create path and the found-already-open path.

**Acceptance Criteria**:
- [ ] `dev-task.md` Step 9 and `push-and-ci.md` contain the `originKind == "cron"` / non-empty `originRef` gate and link `cron-pr-labels.md`.
- [ ] They state that non-cron tasks get no labels.
- [ ] `dev-task.content.test.ts` asserts the gate and the no-labels-for-non-cron rule and passes.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/commands/dev-task.md` — Step 9
- `app-vitals/shipwright`: `plugins/shipwright/references/dev-task/push-and-ci.md` — PR creation
- `app-vitals/shipwright`: `plugins/shipwright/commands/dev-task.content.test.ts` — extend (path to confirm in plan-session)

**Testing Strategy**: Layer: unit — content assertions over prompt files.

---

### Feature 3: Direct cron PRs use open-then-label

**Priority**: High
**Description**: PRs opened directly by `research-docs --auto` (`cron:docs-freshness`) and `test-readiness` (`cron:test-readiness`) switch from `gh pr create --label shipwright` to the open-then-label order, adding the second label.

**Requirements**:
- `commands/research-docs.md` (Step A7.5): open PR, then apply `shipwright` + `cron:docs-freshness` per the reference.
- `skills/test-readiness/SKILL.md`: both `gh pr create` variants (normal and partial/failed-phase) and the reused-branch path apply `shipwright` + `cron:test-readiness` after the PR exists.
- Pinned label assertions in `research-docs.unit.test.ts` and `skills/test-readiness/SKILL.content.test.ts` are updated to the new order and labels.

**Acceptance Criteria**:
- [ ] Neither file uses `gh pr create --label shipwright` any more; both reference `cron-pr-labels.md`.
- [ ] test-readiness covers both create variants and the reused-branch path.
- [ ] Updated `research-docs.unit.test.ts` and `test-readiness/SKILL.content.test.ts` pass.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/commands/research-docs.md` — Step A7.5 (lines ~203-215)
- `app-vitals/shipwright`: `plugins/shipwright/skills/test-readiness/SKILL.md` — lines ~305-350
- `app-vitals/shipwright`: `research-docs.unit.test.ts`, `skills/test-readiness/SKILL.content.test.ts` — update

**Testing Strategy**: Layer: unit — content assertions over prompt files.

---

### Feature 4: learn-dream coverage assertion

**Priority**: Medium
**Description**: `learn-dream` never opens a PR itself (`agents/learning-dreamer.md` emits JSON candidates; `learn-dream-tasks.ts` files tasks with `originKind: "cron"`, `originRef: "learn-dream"`). Its PRs are labelled through Feature 2. This feature pins that contract.

**Requirements**:
- No change to `agents/learning-dreamer.md` (it has no PR step to edit).
- A test asserts `learn-dream-tasks.ts` output carries `originKind: "cron"` and `originRef: "learn-dream"` (add only if no existing test already does).

**Acceptance Criteria**:
- [ ] An automated test fails if `learn-dream-tasks.ts` stops stamping `originKind: "cron"` / `originRef: "learn-dream"`.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/scripts/learn-dream-tasks.ts` — read only
- `app-vitals/shipwright`: `plugins/shipwright/scripts/learn-dream-tasks.test.ts` — extend if needed (path to confirm)

**Testing Strategy**: Layer: unit — pure function output.

---

### Feature 5: Docs and manual check

**Priority**: Medium
**Description**: Short notes and a manual verification step.

**Requirements**:
- Short notes in `docs/task-store-pr-tracking.md` and `docs/agent-ops.md`.
- A manual check in `plugins/shipwright/TESTING.md`: a cron follow-on `dev-task` PR carries both labels; a human-planned one carries none; a repo where label creation fails still gets its PR.

**Acceptance Criteria**:
- [ ] Both docs mention the `shipwright` + `cron:<name>` labels and the `originKind == "cron"` rule.
- [ ] `TESTING.md` contains the manual check.
- [ ] Repo docs checks (lint / docs tests) still pass.

**Source Map**:
- `app-vitals/shipwright`: `docs/task-store-pr-tracking.md`, `docs/agent-ops.md`, `plugins/shipwright/TESTING.md`

**Testing Strategy**: Layer: unit — existing docs lint and content checks.

---

## Technical Constraints

- Prompt-only; changes live under `plugins/shipwright/` plus the docs files above.
- No schema, API or platform change; `PullRequest.origin` and the metrics dashboard stay unchanged.
- Label creation must never block PR delivery.
- Tests ship in the same PR.

## Scope

**In Scope**:
- Crons `docs-freshness`, `test-readiness`, `learn-dream`.
- Shared reference, `dev-task` Step 9, `research-docs`, `test-readiness`, tests and docs listed above.

**Out of Scope**:
- The five patrol crons (entropy, error, security, consolidation, prompt-audit). Their tasks record `originKind: skill` and the cron name cannot reach the fix skill because the precheck output replaces the cron prompt. Follow-up: first confirm at runtime what prompt the precheck-gated crons receive.
- `plan-session.md` and `prd.md` (their PRs are not cron-originated).
- Back-labelling already-open PRs.
- Stale label docs (`CONTRIBUTING.md`, `CLAUDE.md`, `task-schema.md`, a comment in `pr-census.ts`) and about 85 dead issue labels on the GitHub repo.

## Priorities & Sequence

Feature 1 first (the other features reference it). Features 2, 3 and 4 can then proceed in parallel. Feature 5 last.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| 1. Shared reference | unit | content test over a markdown file |
| 2. dev-task gate | unit | content assertions over prompt files |
| 3. Direct cron PRs | unit | content assertions over prompt files |
| 4. learn-dream coverage | unit | pure function output |
| 5. Docs and manual check | unit | existing docs lint |

## Resolved Decisions

- **Label name format**: `cron:<name>` prefix (`cron:docs-freshness`, `cron:test-readiness`, `cron:learn-dream`). — Rationale: groups cron labels and avoids collisions with existing labels.
- **Which PRs are labelled**: only cron-originated PRs; human-planned `dev-task` PRs stay unlabelled. — Rationale: the label's value is the contrast.
- **Cron name source for dev-task**: `Task.originRef` when `originKind == "cron"`. — Rationale: fields already exist; no platform change.
- **Label failure handling**: warn and continue (`|| true`). — Rationale: labels are cosmetic; the PR must still land on non-GitHub repos or limited tokens.
- **learn-dream coverage path**: labelled via `dev-task` and the existing `originKind: "cron"` stamp, not via `learning-dreamer.md`. — Rationale: the agent never opens PRs (the plan's Step 3 edit to it has nothing to attach to). Drops the planned `learning-dreamer.md` change and its test, replaced by Feature 4's assertion.
- **Patrol crons**: deferred. — Rationale: cron name does not reach the fix skill today.
- **Known limitations accepted**: a manual run of `research-docs --auto`, `test-readiness --publish` or `learn-dream` gets the same `cron:` label (the prompt cannot tell cron from manual); already-open PRs are not back-labelled.

## Success Criteria

- The next docs-freshness and test-readiness PRs carry both labels.
- A `dev-task` PR built from a cron follow-on task (including learn-dream) carries both labels; a human-planned `dev-task` PR carries none.
- A repo where label creation fails still gets its PR.
- All new and updated tests pass in CI.
