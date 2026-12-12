<!-- shipwright: session=pipeline-friction repos=app-vitals/shipwright spec=0001 -->
# Pipeline Friction Recording — Product Specification

**Date**: 2026-12-12
**Session**: pipeline-friction
**Repos**: app-vitals/shipwright
**Status**: Draft

## Overview

Work in the Shipwright pipeline gets blocked, and CI fails after merge or flakes, but almost
none of that is stored as a fact. A block is a single free-text reason that is overwritten, and
a post-merge failure lives only in that text. This spec records the facts: one record per block
episode, with a coded reason, who is expected to clear it and how long it lasted, and one record
per CI workflow on a merged PR, with every attempt and a verdict on whether a failure was a flake.
It is recording and a minimal read, for operators who want to find what to automate or fix first.
It comes first because history that is not recorded cannot be rebuilt.

## Problem Statement

Operators want to build automatic unblocking and remove flaky checks, and cannot say where the
time goes:

- Only the latest block reason is kept on a task or PR record. How many times something was
  blocked, why each time and for how long cannot be recovered. The PR event log holds 73
  blocked-related events across 24 PRs, mostly skip bookkeeping.
- Reasons are free text. Existing writers use informal prefixes (`main_red:`, `ci_needs_human:`
  and others, spread across the unblock, patch and merge command docs), and about a third of recorded reasons match none.
- The `hitl` flag does not say who is expected to act. Of 109 tasks blocked at the time of
  writing, 103 have `hitl: false`, yet most wait on a person. A human wait cannot be told from
  an automation wait.
- A CI failure after merge is detected only by Shipwright's own merge step, watched for ten
  minutes. A PR merged by a person or by auto-merge is never watched, and a still-pending run at
  ten minutes becomes a block (19 PRs) instead of an observation.
- Whether a failed workflow was a flake is not recorded. Reruns are rare and the listing of
  workflow runs shows only the latest attempt of a run, so a first-attempt failure that passed on
  rerun leaves no trace.

## Users & Context

- **Operators and command authors** who decide what to automate or fix next. They need block
  minutes by reason, the split between waiting on a person and waiting on automation, and flake
  rate by workflow.
- **Later specs** (an auto-unblock or preflight action, a rerun policy, a "main stayed green"
  part of the PR quality verdict) read what this spec records. Nothing here is user-facing apart
  from the read endpoints in Feature 3.
- **Deployments differ.** In many, agents are not allowed to merge. Recording must not depend on
  Shipwright's own merge step, and the repo under watch can be any repo, not only this one.

---

## Features

### Feature 1: Block episodes with coded reasons and a resolver

**Priority**: High
**Description**: Each time a task or PR record becomes blocked, store an episode: what was
blocked, a coded reason, who is expected to clear it, when it started and ended, and how it
ended. Duration, count and the human-or-automation split follow from the episodes.

**User Stories**:
- As an operator, I want every block stored as an episode with a start, an end and a reason
  code, so that I can count blocks and sum block time by reason.
- As an operator, I want each reason to say who is expected to clear it, so that I can separate
  waiting on a person from waiting on automation.

**Requirements**:
- An episode opens when a task or PR record moves to blocked, and closes when it is no longer
  blocked. Re-blocking opens a new episode, so "how many times" is a count of episodes.
- **Blocked predicate.** A PR is blocked when its `blocked` boolean is true. A task has no
  `blocked` field; it is blocked when its `status` is `blocked` (the task audit already tracks
  `status`, `blockedReason` and `blockedAt`). A task episode opens when `status` enters `blocked`
  and closes when it leaves it. A single PATCH that moves a task from `blocked` straight to
  `cancelled` closes the episode with `endedBy` `cancelled`: the new status decides `endedBy` when
  it is terminal (`merged`, `cancelled`), otherwise the actor and method decide between `auto` and
  `human`.
- Episodes are opened and closed inside the task store, from the same code that already sees
  every change to `blocked` and `blockedReason` on tasks and PRs, so every writer (merge, patch,
  dev-task, the stale-claim reaper, the skip threshold and any future writer) is covered without
  editing each command.
- An episode stores: the subject (task or PR record) and repo, the reason code, the raw reason
  text, the check name when the reason names one, whether the record was `hitl` when it blocked,
  the start time, the end time (null while open) and how it ended.
- **Reason code.** A new optional `reasonCode` is accepted on the writes that set a block. When
  given it wins. Otherwise a pure function derives it from the raw text using the seeded table
  below, matching by prefix or substring. Text that matches nothing is stored as `unclassified`
  with the raw text kept; blank text is stored as `none`. Codes are open strings: a command may
  write a code that is not in the table and it is stored as given, with resolver `unknown`.
- **Resolver.** Each seeded code has an expected resolver, `human`, `automation` or `either`. An
  unseeded or unclassified code has resolver `unknown`. The resolver is stored on the episode
  when it opens.
- **Ended by.** One of `auto` (cleared without a person), `human` (cleared by an unblock or a
  person's edit), `merged`, `cancelled`, or null while open. It is derived from the actor and
  method already recorded on the change.
- A block that names a base-branch failure (`main_red`) stores the base commit and failing check
  as a group key, so one breakage of the base branch is counted once however many PRs it blocks.
- Duration is end minus start, computed on read. Time split by resolver is the sum of duration by
  stored resolver.
- The reason on the episode is the one at open. A later change of reason text while the record
  stays blocked does not open a new episode.
- A failure to write an episode logs a warning and never fails or delays the task or PR update.
- No backfill: records already blocked when this ships get no episode.

**Seeded reason codes.** Each row gives the code, its expected resolver, and the match
pattern. Matching is a case-sensitive substring test on the raw text, except where the pattern is
marked as a prefix (text must start with it). The first row that matches wins, in the order
listed, so the specific `main_red:`, `external_ci:`, `ci_flaky:` and `ci_needs_human:` prefixes are
tested before the looser substrings. The pattern text is taken from the sources named in the
last column; the plan confirms each one against the writer's current text.

| Code | Resolver | Pattern | Source |
|------|----------|---------|--------|
| `main_red` | either | prefix `main_red:` | patch.md, unblock.md |
| `external_ci` | human | prefix `external_ci:` | patch.md, unblock.md |
| `ci_flaky` | automation | prefix `ci_flaky:` | patch.md, unblock.md |
| `ci_needs_human` | human | prefix `ci_needs_human:` | patch.md, references/patch/guards-ci.md |
| `post_merge_ci_failed` | human | substring `Post-merge CI failed` | merge.md, unblock.md |
| `post_merge_ci_pending` | automation | substring `Post-merge CI still pending` | merge.md (the exact text is confirmed in the plan; no table row today) |
| `squash_merge_failed` | either | substring `Squash merge failed` | merge.md, unblock.md |
| `branch_protection` | human | substring `Merge blocked by branch protection` | merge.md, unblock.md |
| `gate` | human | prefix `gate:` | unblock.md |
| `skip_spin` | either | prefix `Auto-blocked after` and substring `consecutive skips` | unblock.md (spin detection) |
| `ci_streak` | human | prefix `Auto-blocked after` and substring `consecutive patch cycles hitting the same CI failure` | unblock.md (spin detection) |
| `needs_review` | human | prefix `needs-review:` | learn-dream-tasks.ts |
| `implementation_blocked` | human | substring `implementation_blocked_after_model_escalation` | unblock.md |
| `requirements_not_met` | human | substring `requirements_not_met` | unblock.md |
| `pr_creation_failed` | either | substring `pr_creation_failed` | unblock.md |
| `ci_max_retries_exhausted` | human | substring `ci_max_retries_exhausted` | unblock.md |
| `merge_conflict` | either | substring `merge-conflict` | unblock.md |
| `review_disagreement` | human | substring `second-round disagreement` | unblock.md |
| `structurally_unfixable` | human | substring `structurally unfixable` | unblock.md |
| `review_finding_fix_blocked` | either | substring `review-finding fix blocked` | unblock.md |
| `ci_fix_blocked` | either | substring `CI-fix blocked` | unblock.md |

New generic codes have no pattern; they are written explicitly through `reasonCode`:
`superseded` [automation], `contract_change_gate` [human], `patch_no_progress` [either],
`needs_decision` [human], `precondition_missing` [either], `access_required` [human],
`invalid_task` [either], `quality_gate_failed` [human], `policy_guard` [human],
`waiting_on_dependency` [either], `human_in_progress` [human], `orphaned` [automation]. Code
names and rules are repo-agnostic.

**Acceptance Criteria**:
- [ ] A unit test covers `deriveReasonCode` as a table: each seeded pattern row maps its sample text to its code, a text matching two rows takes the first, matching is case-sensitive; unmatched text maps to `unclassified`; blank maps to `none`; an explicit code wins over parsing
- [ ] A unit test covers the resolver lookup for a seeded code, an unseeded code and `unclassified`
- [ ] Blocking a task, then clearing it, leaves one closed episode with a start, an end and `endedBy` set from the change's actor and method
- [ ] Blocking, clearing and blocking the same PR again leaves two episodes for that PR
- [ ] A record merged or cancelled while blocked closes its episode with `merged` or `cancelled`
- [ ] A reason-text change while still blocked leaves the open episode unchanged and opens no new one
- [ ] Two PRs blocked by the same `main_red` base commit and check share one group key
- [ ] An episode write that throws leaves the task or PR update committed and logs a warning
- [ ] A record already blocked before the migration has no episode and does not break later updates
- [ ] The new table is added by an additive migration with a migration integration test

**Technical Considerations**: `task-transition-diff.ts` and `pr-transition-diff.ts` already
compute field changes for tasks and PRs, and the task service and PR service call them from every
update path, which makes them the single place to trigger episodes. Several writers set
`blocked` and `blockedReason` in one PATCH, so open and close are decided from the combined
change, not field by field. The `hitl` flag is stored as it was at block time because it is
unreliable as a "who acts" signal, which is why the resolver comes from the code. The unblock
command's pattern table covers most of the seeded list but not `ci_needs_human` (patch.md and
`references/patch/guards-ci.md`), `needs_review` (`learn-dream-tasks.ts`) or
`post_merge_ci_pending` (merge.md), and it names no codes for the spin-detection rows. The seeded
table above is therefore the starting list, built from those sources, and should be kept as one
shared table so the command and the derivation do not drift.

**Source Map**:
- `app-vitals/shipwright`: `task-store/prisma/schema.prisma` — new `BlockEpisode` model
- `app-vitals/shipwright`: `task-store/src/task-transition-diff.ts` (task `status` and `blockedReason`), `task-store/src/pr-transition-diff.ts` (PR `blocked` and `blockedReason`) — detect block open and close
- `app-vitals/shipwright`: `task-store/src/task-service.ts`, `task-store/src/pull-request-service.ts` — write episodes with the update
- `app-vitals/shipwright`: `task-store/src/` — new pure reason-code module and seeded table
- `app-vitals/shipwright`: `task-store/src/routes/tasks.ts`, `task-store/src/routes/prs.ts` — accept optional `reasonCode`
- `app-vitals/shipwright`: `task-store/src/openapi-schemas.ts`, `task-store/openapi.json` — schema
- `app-vitals/shipwright`: `plugins/shipwright/commands/unblock.md` — point at the shared code table
- `app-vitals/shipwright`: `docs/task-store.md`, `docs/task-store-pr-tracking.md` — document episodes and codes

**Testing Strategy**: Layer: unit for the reason-code and resolver tables (pure). Integration for episode open and close across task and PR updates, re-blocking and the migration (real database). Smoke for the route contract.

---

### Feature 2: CI attempt records and flake verdicts for merged PRs

**Priority**: High
**Description**: For every merged PR, whoever merged it, record each CI workflow on the PR's final
head commit and on its merge commit with every attempt's outcome, and give each failed workflow a
verdict: flake, real or unknown. Mark the PR when the base branch failed after the merge.

**User Stories**:
- As an operator, I want a failed workflow to be marked a flake only when a rerun of the same
  commit passed, so that flake rate is not inflated by real failures that a later commit fixed.
- As an operator, I want to know when a merge left the base branch red, whoever merged it.

**Requirements**:
- The agent's background PR-state check is the single writer. It covers a merge by an agent, a
  person or auto-merge. Shipwright's merge step keeps its own ten-minute watch, block and single
  infra rerun, and does not write these records.
- For each merged PR whose records are not yet complete, after a settle window following the
  merge, the check lists the workflow runs on the PR's final head commit (phase `pre_merge`) and
  on its merge commit (phase `post_merge`), and reads every attempt's conclusion for each run whose
  latest conclusion is not `success` or whose `run_attempt` is greater than 1. The listing shows
  only the latest attempt, so a run that failed and then passed on rerun is found by
  `run_attempt` greater than 1, not by its conclusion.
- **Unit: the workflow.** One result per repo, commit and workflow name is stored: phase, the
  first-attempt conclusion, the final conclusion, the attempt count and the verdict. A workflow
  with several jobs or a matrix is one result. When its final conclusion is a failure, the names
  of the failed jobs are stored on the result (null when not read) so the failing job is not
  lost. Everything that says "check" in this spec means a workflow in this sense.
- **Verdict** for a result whose first attempt failed: `flake` when a later attempt on the same
  commit passed; `real` when a later attempt also failed; `unknown` when it was never rerun.
  A result whose first attempt passed has no verdict. A cancelled or skipped attempt is not a
  pass or a failure.
- A new optional `classification` (`infra-flake` or `real-failure`) is accepted on the write and
  stored when present. Shipwright's merge step may send what its own classifier returned; the
  check does not classify.
- The PR record gains a result for the base branch: red after merge when any `post_merge` result
  has a final failure and a verdict other than `flake`. It is provisional until every run on the
  merge commit is terminal or a time cap passes, and is then final. A PR with no runs at all
  records "no CI" and is not red.
- Defaults: the settle window is 10 minutes after the merge, and the time cap is 60 minutes
  after the merge; both are named constants in the agent pass.
- A run still pending when the cap passes is stored as pending and is not a block. The PR record
  keeps a checked-at time so a complete PR is not fetched again.
- Reads are by commit and workflow name through GitHub's run and attempt endpoints; a missing
  field is stored as null, never as a pass.
- Failure to fetch or write prints a warning and the check continues. No backfill.

**Acceptance Criteria**:
- [ ] A unit test covers the verdict as a truth table: first-attempt pass has no verdict; fail then pass is `flake`; fail then fail is `real`; fail with no rerun is `unknown`; a cancelled attempt is neither
- [ ] A PR merged by a person, with no call from Shipwright's merge step, gains results for its head and merge commits
- [ ] A check that failed on attempt 1 and passed on attempt 2 of the same commit is stored with both attempt outcomes and verdict `flake`
- [ ] A merged PR whose merge commit has a failed workflow with verdict `real` or `unknown` is marked red after merge
- [ ] A merged PR whose only failed workflow is a `flake` is not marked red after merge
- [ ] A run still pending at the 60-minute time cap is stored as pending and the PR is not blocked; a run pending before the cap leaves the PR result provisional
- [ ] A run whose latest attempt passed but whose `run_attempt` is 2 has its attempts read and, when attempt 1 failed, is stored with verdict `flake`
- [ ] A multi-job workflow with one failed job is one result carrying the failed job name
- [ ] A complete PR record is not fetched again on the next pass
- [ ] A failed GitHub fetch leaves the PR record unchanged and the check moves on to the next PR
- [ ] The new table and columns are added by an additive migration with a migration integration test

**Technical Considerations**: The listing of workflow runs returns only the latest attempt of
each run, so first-attempt failures are visible only through the per-run attempts endpoint; the
check reads attempts for runs whose latest conclusion is not `success` or whose `run_attempt` is
above 1, not for every run.
The task store has no GitHub access, so the agent fetches and sends. The existing PR-state check
already heals open records and, per spec 1 of the quality recording work, visits merged records
whose counts are missing; this adds the same kind of bounded, paged pass over merged records
with no checked-at time. A flake verdict needs a rerun, so verdicts will be mostly `unknown`
until a rerun policy exists (out of scope here). `classification` is optional so an older merge
step keeps working.

**Source Map**:
- `app-vitals/shipwright`: `task-store/prisma/schema.prisma` — new `CiCheckResult` model; checked-at and base-red columns on `PullRequest`
- `app-vitals/shipwright`: `task-store/src/pull-request-service.ts`, `task-store/src/routes/prs.ts` — accept and return results and the PR-level result
- `app-vitals/shipwright`: `task-store/src/` — new pure verdict module
- `app-vitals/shipwright`: `task-store/src/openapi-schemas.ts`, `task-store/openapi.json` — schema
- `app-vitals/shipwright`: `agent/src/coding/pr-state-reconciler.ts` — bounded paged pass over merged PRs: list runs, read attempts, send results
- `app-vitals/shipwright`: `plugins/shipwright/commands/merge.md` — send the classifier result when Step 4 ran it (optional)
- `app-vitals/shipwright`: `docs/task-store-pr-tracking.md` — document the records and the verdict

**Testing Strategy**: Layer: unit for the verdict (pure truth table). Integration for storing results idempotently and the migration (real database), and for the agent pass against recorded GitHub fixtures. Smoke for the route contract. Content for the merge command's optional classifier send.

---

### Feature 3: Reads for block time and flake rate

**Priority**: Medium
**Description**: Minimal read endpoints so the recorded data can be ranked without reading the
database: block time by reason and by resolver, and flake rate by workflow.

**User Stories**:
- As an operator, I want block minutes grouped by reason code and by who is expected to act, so
  that I can pick what to automate first.
- As an operator, I want flake rate by workflow, so that I can pick which check to fix first.

**Requirements**:
- A list read of block episodes, filterable by repo, reason code, resolver, open or closed, and
  a start time window; and a list read of CI workflow results, filterable by repo, workflow name,
  phase, verdict and a time window.
- A block summary grouped by reason code and by resolver: episode count, distinct group-key
  count, open count, and total, median and 90th-percentile duration. The by-resolver summary
  reports `either` and `unknown` as their own buckets and does not fold them into `human` or
  `automation`. Open episodes count their
  duration so far.
- A CI summary grouped by workflow name and phase: failed-first-attempt count, and counts of
  `flake`, `real` and `unknown`; flake rate is flakes divided by flakes plus real, and null when
  that denominator is zero. The summary returns that denominator (flakes plus real) and the
  `unknown` share (unknown over failed-first-attempt) next to the rate, so a rate built on few
  reruns is visible as such.
- The routes are scoped to the caller's account, require the existing read access and are not
  exposed through the MCP server.
- No dashboard, chart or export.

**Acceptance Criteria**:
- [ ] The block summary returns, for seeded fixture episodes, the expected counts, open count and total, median and 90th-percentile duration per reason code and per resolver
- [ ] Open episodes contribute their elapsed duration using an injected clock
- [ ] The CI summary returns flake rate as flakes over flakes plus real, and null when there are none of either, with the denominator and the `unknown` share alongside
- [ ] The by-resolver block summary reports `either` and `unknown` as separate buckets
- [ ] Each list read returns only episodes or results for the caller's account and honours each filter
- [ ] The new routes are absent from the MCP tool list
- [ ] A smoke test covers the response shape of each new route

**Technical Considerations**: Percentiles are computed over episode durations read for the
window; volume today is a few thousand PRs, so an in-process calculation is enough and no new
index design is required beyond the filter columns. Keep the grouping in one query module so a
later dashboard spec can reuse it.

**Source Map**:
- `app-vitals/shipwright`: `task-store/src/routes/` — new route file for the reads
- `app-vitals/shipwright`: `task-store/src/` — new summary query module
- `app-vitals/shipwright`: `mcp-server/src/tool-allowlist.ts` — keep the routes off the MCP surface
- `app-vitals/shipwright`: `task-store/src/openapi-schemas.ts`, `task-store/openapi.json` — schema
- `app-vitals/shipwright`: `docs/task-store.md`, `docs/task-store-pr-tracking.md` — document the reads

**Testing Strategy**: Layer: integration — summaries read real rows (real database) with an injected clock. Smoke for the route contracts.

---

## Technical Constraints

- **Recording is always on.** Nothing here is gated by a display setting.
- **Works without an agent merge.** No requirement depends on Shipwright's merge step running.
- **Unknown is not a pass.** A fact that was not observed is stored as null and reported as unknown.
- **Additive schema changes only**: new nullable columns and new tables, each with a migration integration test. No change to the meaning of an existing column or to the existing `blockedReason` text.
- **Older plugins keep working.** Every new request field is optional.
- **Recording never blocks the work.** A failed episode or result write logs a warning; the task, PR, merge or review proceeds.
- **The task store has no GitHub access.** Anything read from GitHub is fetched by the agent and sent.
- **Repo-agnostic.** Reason codes, resolvers and the verdict contain no repo-specific names; this repository is public, so tests and examples use made-up names.
- The task-store OpenAPI document and generated MCP tool reference are regenerated with each route or schema change. Docs that pass the line-count threshold are split.
- Test isolation rules apply: time through an injected clock, GitHub through recorded fixtures, no module mocks and no global overrides.

## Scope

**In Scope**:
- Block episodes with coded reasons, a resolver, hitl at block time, durations and how each ended.
- CI attempt records, flake verdicts and a base-branch-red result for merged PRs, for every merge path.
- Minimal reads: lists and summaries for block time and flake rate.
- Documentation of every new field, record and rule.

**Out of Scope**:
- Any dashboard, tab, chart, report or export.
- Any action on the data: auto-unblock, preflight checks for missing configuration, or changing the ten-minute merge watch.
- A deliberate rerun policy for failed workflows. Flake verdicts are `unknown` where no rerun happens.
- A "main stayed green" part of the PR quality verdict, which belongs to the quality recording work.
- Backfilling blocks, results or verdicts for anything that already exists.
- Changing the existing `blockedReason` text, the unblock command's behaviour or the patch and merge decisions.
- Pre-merge CI on commits that are not a PR's final head.
- Cost and token data.

## Priorities & Sequence

Features 1 and 2 are the priority and are independent of each other and can ship in either order;
each week they are not shipped is history that cannot be recovered. Feature 3 reads what both
record and follows them. The flake verdict is part of Feature 2, since it needs the same attempt
data.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| Block episodes with coded reasons and a resolver | unit | Reason-code and resolver tables are pure; open and close across updates covered by integration, the route by smoke |
| CI attempt records and flake verdicts | unit | The verdict is a pure truth table; persistence and the agent pass covered by integration with recorded fixtures |
| Reads for block time and flake rate | integration | Summaries read real rows with an injected clock |

## Resolved Decisions

- **Where episodes are derived**: Inside the task store, from the transition diffs that already see every change to `blocked` and `blockedReason`. — Rationale: one trigger covers every writer; editing each command would miss future ones.
- **Reason codes are open strings**: A seeded table gives codes and resolvers; unmatched text is `unclassified` with raw text kept; a command may write any new code. — Rationale: lets custom failure types appear without a schema change and shows what to name next.
- **Resolver comes from the code, not `hitl`**: Each seeded code has an expected resolver. — Rationale: 103 of 109 currently blocked tasks have `hitl: false` though most wait on a person.
- **Reason at open wins**: A later text change while blocked does not open a new episode. — Rationale: avoids counting one block as many when a writer refines its text.
- **Base-branch breakage counted once**: A group key of base commit and check is stored for `main_red`. — Rationale: one red base would otherwise inflate the count by every PR it blocks.
- **Single writer for CI results**: The agent's background PR-state check, for every merge path; the merge step keeps its watch and may send its classifier result. — Rationale: one path for every merge; two writers risk disagreement.
- **Flake means a rerun of the same commit passed**: `real` means a rerun also failed; `unknown` means no rerun. — Rationale: counting every failure as a flake would badly overstate it; most failures are real failures fixed by a new commit.
- **Pending is not a block**: A run still pending at the time cap is stored as pending. — Rationale: the ten-minute cutoff produced 19 blocks that were only slow runs.
- **Duration is wall-clock, split by stored resolver**: How an episode ended is recorded alongside. — Rationale: the split by who is expected to act can be derived without recording waits separately.
- **Reads stay off the MCP server**: Same as the quality recording work. — Rationale: no demand yet, and it keeps the tool surface small.
- **Backfill**: None. — Rationale: the data needed was not stored; recording starts from the ship date.
- **Repos**: This repository only. — Rationale: the task store, agent and merge command all live here; no feature needs a change to the agent platform packages.

## Success Criteria

- For any task or PR blocked after this ships, the task store can answer how many times it was blocked, the reason code each time, whether a person or automation was expected to clear it, and how long each block lasted.
- Block minutes can be summed by reason code and by expected resolver for any time window.
- For any PR merged after this ships by anyone, the task store can answer whether each CI workflow failed on its first attempt, whether a rerun of the same commit passed, and whether the base branch was left red.
- Flake rate by workflow can be read from stored verdicts without recomputing from GitHub.
- A custom reason code written by a new command is stored and appears in the summaries with no schema change.
- Existing merge, patch, dev-task and unblock behaviour is unchanged: existing test suites pass without modification other than added cases, and `task ci` passes.
