<!-- shipwright: session=review-dispatch-gate repos=app-vitals/shipwright spec=0001 -->
# Required-dispatch gate for review and dev-task — Product Specification

**Date**: 2026-12-10
**Session**: review-dispatch-gate
**Repos**: app-vitals/shipwright
**Status**: Draft

## Overview

The `review` and `dev-task` commands tell the main thread to hand work to subagents (reviewers, an implementation subagent, a spec compliance check). In the agent loop the main thread often skips those dispatches and does the work itself, and nothing detects it. This spec makes the dispatches enforceable: the loop checks each run's recorded subagent dispatches against the required ones, reviewers get the real diff by file, and the two review commands become one so the work is done once.

## Problem Statement

Loop runs do not reliably run the subagents their command requires.

- **Review.** Some runs post a review with no reviewer subagent dispatched; the main thread reads the diff and reviews inline. Runs that do dispatch send a short pointer prompt (roughly 800 to 2,500 characters) with no diff. Reviewer agents are read-only (`Glob, Grep, LS, Read`) and cannot run `git diff`, so they infer the change from the worktree. The finding verifier, the `Reported by:` lines and the reviewer roster are dropped in the same runs.
- **Dev-task.** Runs skip the implementation subagent, the spec compliance check or both, so the thread that wrote the code also judges whether it met the spec.
- **No enforcement.** The commands describe each dispatch and print a proof line, but no code checks it. A skipped step fails nothing.
- **Two review commands.** `commands/review.md` (about 126 KB) and `commands/review-lean.md` (about 28 KB plus `references/review-lean/`) both exist, so every review change is made twice.

Evidence, 2026-12-10:

- Transcripts from three production agents: every sampled reviewer dispatch had no diff in its prompt, and several reviews were posted with no dispatch.
- The pattern goes back to at least 2026-11-16 under both review commands. Agent retrospectives counted 0 of 61 and 1 of 36 review runs dispatching a reviewer in November windows, and 14 of 26 dev-task runs with no dispatch in one window, with "the change was small" as the stated reason.
- `dev-task` has run its lean form since 2026-11-02, so shorter instructions alone did not close the gap. The lean review command raised the review dispatch rate but did not close it either.
- Two interactive runs on a larger model, one per review command, did everything right. Agent config, image, plugin version and the lean command text were ruled out.

## Users & Context

- **Operators** who run the agent loop and need to trust that a posted review was produced by the configured reviewers and that a task's PR passed an independent spec check.
- **PR authors** (human or agent) who act on review findings and approvals.
- **People running the commands by hand** in a local session, who should get the same checks without the loop.

---

## Features

### Feature 1: Promote `review-lean` to `review`

**Priority**: High
**Description**: Make the lean review command the only review command, the same way `dev-task-lean` (PR #4763) and `patch-lean` (PR #5201) were promoted.

**User Stories**:
- As a maintainer, I want one review command so that a review change is made and tested once.

**Requirements**:
- The lean spine becomes `plugins/shipwright/commands/review.md`; the old file and `review-lean.md` no longer exist.
- `references/review-lean/` moves to `references/review/`, with links updated.
- The lean content suite becomes the review content suite. Old-file assertions are dropped wholesale, not reconciled one by one; only references that actually break are fixed. Comments that merely cite old step numbers are left alone unless a test reads them.
- The loop dispatches `/shipwright:review` with no alternate-command configuration for review. The generic `SHIPWRIGHT_LOOP_<PHASE>_ALT_COMMAND` mechanism stays; only its review usage, docs mentions and test cases go.
- Still supported: `--reviewers`, PR URL targets, the `[preclaim:...]` marker, staged reviews, and every guard listed as kept in `dropped-details.md`.
- `dropped-details.md` is kept as a short history note under the new directory.
- Docs that name `review-lean` are updated (plugin README command table and tree, TESTING, `docs/agent-api-resources.md`, `docs/test-readiness/test-inventory.md`).

**Acceptance Criteria**:
- [ ] `plugins/shipwright/commands/review-lean.md` and `review-lean.content.test.ts` do not exist; `commands/review.md` is under 40 KB.
- [ ] `git grep -n "review-lean"` returns hits only under `planning/` and in the history note.
- [ ] `bun test plugins/shipwright` passes, including the review content suite and `references/required-steps/review.unit.test.ts`.
- [ ] `/shipwright:review org/repo#N --reviewers a,b@opus` and a PR URL target both parse as they do today (content test).
- [ ] The loop-orchestrator unit tests pass with no review alternate-command case.

**Technical Considerations**: Mirror the file shape of commits `74f3666e2` and `f2a1d7291`. Check `spc-*.unit.test.ts`, `principles-wiring.unit.test.ts`, `methodology-contracts/review.content.test.ts` and the command list loop in `dev-task.content.test.ts`. `references/post-review-guide.md` cites old step numbers and a truth table; fix only what a test or a link depends on.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/commands/review.md` — replaced by the lean spine
- `app-vitals/shipwright`: `plugins/shipwright/commands/review-lean.md` — removed
- `app-vitals/shipwright`: `plugins/shipwright/commands/review.content.test.ts` — replaced by the lean suite
- `app-vitals/shipwright`: `plugins/shipwright/commands/review-lean.content.test.ts` — removed
- `app-vitals/shipwright`: `plugins/shipwright/references/review-lean/` — renamed to `references/review/`
- `app-vitals/shipwright`: `plugins/shipwright/references/post-review-guide.md` — link and step-number fixes
- `app-vitals/shipwright`: `plugins/shipwright/commands/dev-task.content.test.ts` — command list loop
- `app-vitals/shipwright`: `plugins/shipwright/README.md`, `plugins/shipwright/TESTING.md` — command table, tree, parity row
- `app-vitals/shipwright`: `docs/agent-api-resources.md`, `docs/test-readiness/test-inventory.md`, `docs/configuration-agent.md` — mentions
- `app-vitals/shipwright`: `agent/src/coding/loop-orchestrator.unit.test.ts` — review alternate-command case

**Testing Strategy**: Layer: content — the change is command text and references; the existing content suites and required-steps unit test own it.

---

### Feature 2: Review inputs handed over by file

**Priority**: High
**Description**: A script writes the diff, the changed-file list and the relevant `CLAUDE.md` blocks to files, and reviewers read them. The main thread no longer has to paste a large diff into a prompt.

**User Stories**:
- As a reviewer subagent, I want the exact diff under review so that I review the change, not my guess at it.

**Requirements**:
- A plugin script takes the worktree, base ref and PR number, writes `pr_{pr}.diff`, a changed-file list and a `CLAUDE.md` bundle under `$WORKSPACE_ROOT/state/reviews/`, and prints their paths and the changed-file count as JSON.
- The wrong-merge-base sanity check (changed files about 2x or more the PR metadata count) runs in the script and fails it.
- The review dispatch step passes those paths to every reviewer and to the finding verifier. It may still add PR metadata and policy thresholds inline.
- `agents/code-reviewer.md` and `agents/finding-verifier.md` say to read the diff file first and to stop with an error result if it is missing.
- The reviewer contract (`methodology-contracts/review.md`) documents the path inputs so third-party reviewers can rely on them.
- The files follow the existing review-file lifecycle in `state/reviews/`.

**Acceptance Criteria**:
- [ ] Given a repo fixture with a two-file change, the script's pure builder returns the diff text, exactly those two paths and the nearest `CLAUDE.md` contents (unit test).
- [ ] The script exits non-zero with a message naming the counts when the changed-file count is at least twice the supplied metadata count (unit test).
- [ ] The review command's dispatch step names the three paths and no longer instructs the main thread to paste the full diff (content test).
- [ ] `code-reviewer.md` and `finding-verifier.md` contain the read-the-diff-file-first rule (unit test on agent definitions).
- [ ] A manual run of `/shipwright:review` on a PR shows each reviewer's first tool call reading the diff file.

**Technical Considerations**: Existing scripts are invoked as `bun run "${CLAUDE_PLUGIN_ROOT}/scripts/X.ts" "$(jq -n ...)"` with a JSON argument and have sibling unit tests. Plugin unit tests do no I/O, so split a pure builder from an injected writer. The plugin has no integration layer; do not add one.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/commands/review.md` — diff and dispatch steps
- `app-vitals/shipwright`: `plugins/shipwright/references/review/step7-dispatch.md`, `multi-reviewer.md` — prompt block inputs
- `app-vitals/shipwright`: `plugins/shipwright/agents/code-reviewer.md`, `finding-verifier.md` — read-first rule
- `app-vitals/shipwright`: `plugins/shipwright/references/methodology-contracts/review.md` — path inputs
- `app-vitals/shipwright`: `plugins/shipwright/scripts/` — new script beside `compute-pr-risk-signals.ts`

**Testing Strategy**: Layer: unit — a pure builder with an injected filesystem; content tests cover the command wording.

---

### Feature 3: Required-dispatch gate in the loop, report-only

**Priority**: High
**Description**: After every `review` and `dev-task` run, the loop compares the subagent dispatches recorded for the run against the ones the command requires, and records the result. In this mode it changes nothing else.

**User Stories**:
- As an operator, I want to see which runs skipped a required subagent so that I know the real miss rate before anything is enforced.

**Requirements**:
- The gate lives in the loop code in this repo and reads the per-run telemetry the loop already receives (subagent rows by `subagent_type`). No model-run step is involved.
- **Review requires** one dispatch of each configured reviewer type: the agent's `phaseMethodology.review` setting, or `shipwright:code-reviewer` when unset. `agent/src` has no reader for `phaseMethodology` today; it reaches the runtime in the config bundle from `GET /agents/:id/config`. The loop must obtain the configured types from that bundle (or from a new env var the harness sets from it). Which of the two works, and whether the bundle can carry more than one type per phase, is settled in plan-session.
- **Dev-task requires** the implementation subagent (the configured `dev-task` type, default `general-purpose`) and the spec compliance check.
- The spec compliance check is dispatched as a dedicated named agent so telemetry can tell it from the implementation subagent.
- The docs refresh may be absent when the run printed a skip reason.
- No size exemption. A run is exempt only when it ended in one of the command's existing early exits before producing a review or a PR (`[silent]`, a `[skip-reason:...]` marker, a staged or already-reviewed stop, a blocked or failed task).
- The mode is set per agent by one environment variable with values `off`, `report` and `enforce`; the default is `report`.
- Every gated run records an outcome (`pass`, `miss` with the missing types, or `exempt` with the reason). Within this repo the outcome is stored as a gate event on the PR record (review) or the task (dev-task) in the task store, which the adherence report reads. Putting it on the cron-run record needs a new field in the `@app-vitals/agent-runtime` cron-run payload; that is a separate platform item, planned in `app-vitals/agent`, and is not required for this feature.
- The adherence report shows gate outcomes per phase and per agent, with a miss rate.
- The finding verifier is reported (ran or not, for runs with more than one reviewer) but is not part of pass or miss.

**Acceptance Criteria**:
- [ ] A review run whose telemetry lacks a configured reviewer type is recorded as `miss` naming that type; one with all types is `pass` (unit test with telemetry fixtures).
- [ ] A dev-task run with only the implementation dispatch is `miss` naming the spec compliance agent (unit test).
- [ ] A run ending in `[silent]` or a skip-reason marker is `exempt` with the reason (unit test).
- [ ] With the mode `off`, no outcome is computed or recorded (unit test).
- [ ] In `report` mode a `miss` changes no PR record, task or GitHub state (integration test with injected clients).
- [ ] The adherence report returns gate outcome counts and a miss rate per phase (integration test).

**Technical Considerations**: `runResult.telemetry` is already passed to the cron-run reporter in `loop-orchestrator.ts`. `admin/src/coding/dev-task-adherence.ts` already reads subagent rows and the required-steps tables; keep one source of truth for which dispatches are required, in `references/required-steps/*.json`. The existing note there that two `general-purpose` dispatches cannot be told apart is why the spec compliance check gets its own agent name. The mode variable follows the existing `SHIPWRIGHT_LOOP_*` naming and is documented in `docs/configuration-agent.md`. No runtime package code is changed by this feature. The two optional platform items (a multi-type `phaseMethodology` in the config bundle, and a gate outcome field on the cron-run payload) are planned separately in `app-vitals/agent` and the feature works without them.

**Source Map**:
- `app-vitals/shipwright`: `agent/src/coding/loop-orchestrator.ts` — post-run evaluation and recording
- `app-vitals/shipwright`: `plugins/shipwright/references/required-steps/review.json`, `dev-task.json` — required dispatches
- `app-vitals/shipwright`: `plugins/shipwright/commands/dev-task.md` — spec compliance dispatch uses the named agent
- `app-vitals/shipwright`: `plugins/shipwright/agents/` — new spec compliance agent definition
- `app-vitals/shipwright`: `admin/src/coding/dev-task-adherence.ts` — gate outcomes in the report
- `app-vitals/shipwright`: `docs/configuration-agent.md`, `docs/agent-key-files.md` — mode variable and file notes

**Testing Strategy**: Layer: unit — the evaluation is a pure function over telemetry, markers and config; integration covers recording through injected clients.

---

### Feature 4: Enforcement

**Priority**: High
**Description**: In `enforce` mode a miss undoes the handoff and retries once; a second miss blocks the item for a human.

**User Stories**:
- As an operator, I want a review that skipped its reviewers to stop counting so that it cannot unlock a merge.
- As an operator, I want a repeat offender surfaced to me instead of looping.

**Requirements**:
- **Review, first miss.** If the posted review is an approval, the loop dismisses it with a message naming the missing reviewers. Otherwise it posts one follow-up comment saying the review ran without its required reviewers and a re-review is queued. The PR record returns to pending review so the next cycle reviews it again.
- **Dev-task, first miss.** The code and PR stay. The PR is held out of review and merge by a new `gateHold` field on the PR record (a nullable reason string, distinct from `blocked`, which stays reserved for the second miss), and the next cycle runs the missing step (the spec compliance check, and the docs refresh if it was missing without a reason) against the existing branch. A missing implementation dispatch is treated the same way: the independent spec compliance check must pass before the hold lifts.
- **Second miss on the same PR or task.** The PR record is set `blocked` with a reason naming the phase and missing types, so it appears in `/shipwright:unblock`. No third automatic attempt.
- The retry prompt tells the agent which dispatch was missing.
- Gate actions are recorded as PR events so the history shows why a review was withdrawn.
- A miss count resets when a later run on the same item passes.

**Acceptance Criteria**:
- [ ] In `enforce` mode, a `miss` on a review run whose review is an approval dismisses that review and sets the record to pending (integration test with an injected GitHub client).
- [ ] The same case with a comment-type review posts exactly one follow-up comment and dismisses nothing (integration test).
- [ ] A dev-task `miss` leaves the PR open and the review candidate provider does not return it until a passing run is recorded (unit test on the provider).
- [ ] The merge candidate provider (`check-merge.ts`) does not return a PR whose `gateHold` is set, and returns it again once the hold is cleared (unit test).
- [ ] A passing run clears `gateHold` (unit test).
- [ ] A second consecutive `miss` sets `blocked=true` with a reason containing the phase and the missing type, and no further dispatch happens for that item (integration test).
- [ ] A `pass` after one `miss` clears the miss count (unit test).

**Technical Considerations**: GitHub dismisses approvals and change requests only; comment-type reviews cannot be dismissed, hence the follow-up comment. No existing PR record field can hold a PR out of review and merge without being `blocked` (the record has `blocked`, `blockedReason`, `blockedHeadSha`, `blockedReviewId`, `staged` and `reviewState` only), so `gateHold` is a new column in `task-store/prisma/schema.prisma` with a migration. PR records already carry `blocked` and `blockedReason`, auto-block patterns exist for skips and CI spin, and `/prs/:id/release` returns a record to pending. Review candidacy is decided in `agent/src/coding/check-review.ts`.

**Source Map**:
- `app-vitals/shipwright`: `agent/src/coding/loop-orchestrator.ts` — enforcement actions
- `app-vitals/shipwright`: `agent/src/coding/check-review.ts`, `check-helpers.ts`, `check-merge.ts` — hold a gated dev-task PR out of review and merge
- `app-vitals/shipwright`: `task-store/src/routes/prs.ts`, `task-store/prisma/schema.prisma` — `gateHold` field, block reason and events for gate actions
- `app-vitals/shipwright`: `plugins/shipwright/commands/unblock.md` and its content test — show the gate reason
- `app-vitals/shipwright`: `docs/task-store.md`, `docs/agent-ops.md` — operator notes

**Testing Strategy**: Layer: integration — the actions call GitHub and the task store through injected clients; pure decision logic stays in unit tests.

---

### Feature 5: Pre-post check in the review command

**Priority**: Medium
**Description**: A check script the review command runs before posting. It catches a missing dispatch or a missing roster early, and it covers runs outside the loop.

**User Stories**:
- As someone running a review by hand, I want the command to stop before posting if a reviewer did not run.

**Requirements**:
- Each reviewer response and the verifier response is saved to the review state directory as it returns, named by subagent type.
- Before posting, a script checks that a saved, well-formed response exists for every configured reviewer.
- With more than one reviewer, the script also checks that the body carries the `Reviewers:` block with one line per configured reviewer.
- A failure aborts the post with a message naming what is missing, as the verdict validation does today.
- This is an early warning. The loop gate in Feature 3 stays the authority.

**Acceptance Criteria**:
- [ ] The script returns invalid, naming the type, when a configured reviewer has no saved response (unit test).
- [ ] The script returns invalid when two reviewers are configured and the body has no `Reviewers:` block or omits one of them (unit test).
- [ ] The script returns valid for a single-reviewer review with no roster (unit test).
- [ ] The review command invokes the script before the POST and aborts on invalid (content test).

**Technical Considerations**: Follow `scripts/compute-review-verdict.ts`: structured `{valid, error}`, never throws. Reviewers are read-only, so the main thread saves the responses.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/commands/review.md` — save responses, call the check before posting
- `app-vitals/shipwright`: `plugins/shipwright/references/review/multi-reviewer.md`, `verdict-folding.md` — roster block rule
- `app-vitals/shipwright`: `plugins/shipwright/scripts/` — new script beside `compute-review-verdict.ts`
- `app-vitals/shipwright`: `plugins/shipwright/references/required-steps/review.json` — proof line for the new check

**Testing Strategy**: Layer: unit — a pure validation function; content tests cover the command wording.

---

### Feature 6: Reviewer model floor

**Priority**: Medium
**Description**: A reviewer with no model of its own still inherits the linked task's model, but never runs below Sonnet.

**User Stories**:
- As an operator, I want every review to run on at least Sonnet so that a cheap task does not get a weak review.

**Requirements**:
- Model resolution for a reviewer is: the entry's own model, else the task's model raised to Sonnet when it is Haiku, else Sonnet.
- An entry that names Haiku explicitly is honored.
- The finding verifier's model rule is unchanged.

**Acceptance Criteria**:
- [ ] The dispatch reference states the floor and the explicit-entry exception (content test).
- [ ] The methodology contract documents the same rule (content test).

**Technical Considerations**: The rule is prose in the dispatch reference; there is no resolver script today.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/references/review/step7-dispatch.md` — model resolution
- `app-vitals/shipwright`: `plugins/shipwright/commands/review.md` — one-line rule in the spine
- `app-vitals/shipwright`: `plugins/shipwright/references/methodology-contracts/review.md`, `docs/agent-api-resources.md` — documentation

**Testing Strategy**: Layer: content — the rule is command text.

---

## Technical Constraints

- This repository is public. Specs, plans, tasks, code and tests use generic names: no agent names, no private repository or plugin names.
- Runtime, admin and shared-library package code lives outside this repo and is consumed as pinned packages. Nothing in this spec changes it; the gate uses the telemetry and PR record fields already available here.
- Plugin tests are unit or content only. Unit tests do no I/O.
- Anything that must run goes in a command's spine, not only in a reference file; references are loaded in a minority of runs.
- The review contract's output shape is unchanged, so existing third-party reviewer agents keep working.
- The generic `SHIPWRIGHT_LOOP_<PHASE>_ALT_COMMAND` mechanism stays.
- Conventional Commits; `task ci` is the merge gate.

## Scope

**In Scope**:
- One review command.
- Review inputs by file.
- A loop gate for `review` and `dev-task` dispatches, report-only by default, with per-agent enforcement.
- Enforcement actions: dismiss or annotate, re-queue, hold, block after a second miss.
- A pre-post check script for review.
- The reviewer model floor.
- Gate outcomes in the adherence report.

**Out of Scope**:
- Changing what reviewers look for.
- Changing the loop's main-thread model.
- Gating `patch`, `merge` or `plan-session`.
- A runtime that posts reviews on the agent's behalf.
- Merging the duplicated risk-factor rows when two reviewers each return a risk assessment.
- Enforcing the finding verifier (reported only).

## Priorities & Sequence

1. Feature 1 first, so every later review change lands in one file.
2. Features 2, 5 and 6 next, in any order; they all edit the promoted command.
3. Feature 3 can start in parallel with Feature 1, since it is loop code.
4. Feature 4 follows Feature 3.
5. Rollout: all agents run in `report` mode. Once Features 1 and 2 are released and the report shows the miss rate, enforcement is switched on for one agent, then the rest. Switching modes is a human step per agent.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| 1. Promote `review-lean` | content | Command text and references; existing content suites own it |
| 2. Review inputs by file | unit | Pure builder with injected filesystem; content test for wording |
| 3. Gate, report-only | unit | Pure evaluation over telemetry and markers; integration for recording |
| 4. Enforcement | integration | Calls GitHub and the task store through injected clients |
| 5. Pre-post check | unit | Pure validation, same shape as the verdict validator |
| 6. Reviewer model floor | content | Rule is command text |

## Resolved Decisions

- **Scope includes dev-task**: Both `review` and `dev-task` are gated in this spec. — Rationale: same root cause, long-tracked dev-task adherence problem, and one mechanism covers both.
- **Where the gate lives**: The loop checks recorded dispatches after each run; a plugin check script is an early warning on top. — Rationale: the loop's telemetry cannot be skipped by the model, and the script also covers manual runs.
- **Failed gate**: Retry once, then block with the reason. — Rationale: blocking immediately would flood the blocked queue at today's miss rate; unlimited retries would loop silently.
- **Withdrawing a review**: Dismiss approvals; post a follow-up comment on comment-type reviews. — Rationale: GitHub cannot dismiss comment-type reviews, and a bad approval must not unlock a merge.
- **Rollout**: Report-only on every agent first, then enforce per agent, one agent first. — Rationale: a meaningful share of runs would fail today; numbers before enforcement.
- **Skip reasons**: No size exemption; only the commands' existing early exits and the docs-refresh skip reason. — Rationale: "small change" is the judgment that caused the gap.
- **Main-thread model**: Unchanged. Revisit if more than about 10% of runs still miss after Features 1 and 2 ship. — Rationale: the gate measures whether the current model can comply before cost is raised.
- **Reviewer model**: Inherit the task's model but never below Sonnet; explicit entries are honored. — Rationale: a review ran its default reviewer on the smallest model because of a task tag, and its findings fell below the confidence floor.
- **Promotion approach**: Minimal test carry-over; drop old-file assertions wholesale. — Rationale: reconciling two suites line by line is the bulk of the cost and adds little.
- **Mode switch**: One per-agent environment variable (`off`, `report`, `enforce`), default `report`. — Rationale: matches the existing `SHIPWRIGHT_LOOP_*` variables and needs no schema change outside this repo. _(Default chosen during drafting; can be revisited before plan-session.)_
- **Spec compliance agent**: The dev-task spec compliance check gets a dedicated named agent. — Rationale: telemetry cannot tell two `general-purpose` dispatches apart. _(Default chosen during drafting; can be revisited before plan-session.)_
- **Finding verifier**: Reported, not enforced. — Rationale: whether it must run depends on merged findings, which the loop cannot see from telemetry. _(Default chosen during drafting; can be revisited before plan-session.)_
- **Repos**: This repo only. — Rationale: research showed the loop here already receives the dispatch telemetry.

## Success Criteria

- The plugin has one review command, and the loop runs it.
- Every reviewer and verifier prompt in the loop references a diff file that exists.
- The adherence report shows a gate outcome for every `review` and `dev-task` run on every agent.
- On agents in `enforce` mode, no review counts toward merge and no dev-task PR reaches review without its required dispatches or a recorded exemption.
- Two weeks after enforcement starts on the first agent, its miss rate is under 10% and no item has needed more than one human unblock for a gate reason.
- Every multi-reviewer review carries the roster block.
