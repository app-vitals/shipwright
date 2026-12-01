<!-- shipwright: session=cron-pr-labels repos=app-vitals/shipwright spec=0001 -->
# Label cron-originated PRs — Product Specification

**Date**: 2026-11-30
**Session**: cron-pr-labels
**Repos**: app-vitals/shipwright
**Status**: Draft (revised: code-based, replaces the earlier prompt-based design)

## Overview

Every PR whose work originated from a Shipwright cron carries a `cron:<cron-name>` GitHub label, applied automatically by the agent in code. No prompt, skill or command changes: agents do nothing, so they cannot forget or word it differently.

## Problem Statement

A reviewer opening a Shipwright PR cannot tell whether a human planned the work or a cron generated it. There are many system crons and more will be added, so per-prompt labelling does not scale: every call site would need the same step and its own pinned content test.

## Users & Context

PR reviewers (humans and review agents). `Task.originKind` / `Task.originRef` already exist in the task store and are stamped on cron-filed tasks (e.g. `learn-dream-tasks.ts` stamps `originKind: "cron"`, `originRef: "learn-dream"`). The agent already runs background reconciler passes (`PeriodicPass` in `agent/src/coding/extension.ts`) with `ghJson` and scoped-repo plumbing.

---

## Features

### Feature 1: Cron-label reconciler pass

**Priority**: High
**Description**: A new periodic pass, a sibling of `pr-census.ts` / `pr-state-reconciler.ts`, adds `cron:<originRef>` to open PRs whose linked task has `originKind == "cron"` and a non-empty `originRef`. Selection is a pure function; I/O is injected.

**Requirements**:
- Per scoped repo: list open PRs (with labels), list tasks with a PR, join on `(repo, pr)`.
- A PR is labelled when its linked task has `originKind == "cron"` and non-empty `originRef`, and the PR does not already carry the label.
- Label name is `cron:<originRef>` truncated to GitHub's 50-character limit; description "Opened by the Shipwright <name> cron job".
- Labels are created with `gh label create ... --force` and applied with `gh pr edit --add-label`.
- Idempotent: already-labelled PRs are skipped, so reruns make no calls.
- Failure (no permission, non-GitHub repo, rate limit) logs a warning and continues; it never throws out of the pass or blocks anything.
- Human-planned tasks (any other `originKind`, or none) get no label.
- Existing `--label shipwright` in prompts is left unchanged.
- Covers all system-cron follow-on tasks, including the patrol fix skills (entropy, environments, consolidation, error, security), which already stamp `originKind: "cron"` with their cron id as `originRef`. Standalone `test-fix` runs (`originKind: "skill"`) stay unlabelled.

**Acceptance Criteria**:
- [ ] A pure function returns the `(prNumber, label)` list to apply given open PRs and task records, covering: cron task labelled, non-cron task not, empty `originRef` not, already-labelled skipped, 50-char truncation, PR with no linked task skipped.
- [ ] The runner applies labels via injected `gh` deps, isolates per-repo and per-PR failures, and logs a warning on failure.
- [ ] Unit tests for the above pass.

**Source Map**:
- `app-vitals/shipwright`: `agent/src/coding/pr-cron-labels.ts` — new (sibling of `pr-census.ts`)
- `app-vitals/shipwright`: `agent/src/coding/pr-cron-labels.unit.test.ts` — new

**Testing Strategy**: Layer: unit — pure selection function plus runner with injected deps; no real GitHub or task-store.

---

### Feature 2: Wire the pass and document it

**Priority**: High
**Description**: Register the pass as a `PeriodicPass` with production deps, and add a one-line note to `docs/agent-ops.md`.

**Requirements**:
- Production deps build on `ghJson`, `getScopedRepos` and the task-store client, mirroring `buildPrCensusDeps`.
- Registered in the `periodicPasses` list in `agent/src/coding/extension.ts` with its own log prefix.
- One line in `docs/agent-ops.md` describing the `cron:<name>` label and the `originKind == "cron"` rule.

**Acceptance Criteria**:
- [ ] The pass runs on the shared reconciler tick and is covered by an extension wiring test (follow the existing pass-registration tests).
- [ ] `docs/agent-ops.md` mentions the label and rule; docs checks pass.

**Source Map**:
- `app-vitals/shipwright`: `agent/src/coding/pr-cron-labels.ts` — production deps builder
- `app-vitals/shipwright`: `agent/src/coding/extension.ts` — `periodicPasses`
- `app-vitals/shipwright`: `docs/agent-ops.md`

**Testing Strategy**: Layer: unit — wiring test; existing docs lint.

---

## Technical Constraints

- Code only under `agent/` plus one docs line; no schema, API or platform change.
- Must not exhaust the shared GitHub rate limit: only open PRs, skip labelled ones, no per-PR calls for unlinked PRs.

**Out of Scope**:
- Prompt, skill or command edits (including `dev-task`, `research-docs`, `test-readiness`).
- PRs with no linked task row (e.g. direct cron PRs); they already carry `shipwright`. Branch-name matching is a possible follow-up.
- Back-labelling merged PRs.

## Priorities & Sequence

Feature 1 first; Feature 2 depends on it.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| 1. Reconciler pass | unit | pure function + injected deps |
| 2. Wiring and docs | unit | wiring test, docs lint |

## Resolved Decisions

- **Automatic, in code**: a reconciler pass, not prompt edits. — Rationale: one place, no agent action, scales to every system cron.
- **Source of truth**: linked task's `originKind == "cron"` and `originRef`. — Rationale: fields exist and are already stamped.
- **Single label**: `cron:<name>` only. — Rationale: `shipwright` is already applied where it matters.
- **Failure handling**: warn and continue. — Rationale: labels are cosmetic.
- **Latency accepted**: the label lands on the next tick, not at PR creation.

## Success Criteria

- An open PR built from a cron-originated task gets `cron:<name>` within a reconciler tick; a human-planned PR gets none.
- Reruns make no extra calls for already-labelled PRs.
- A label failure never blocks or crashes the pass.
- All new tests pass in CI.
