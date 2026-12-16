<!-- shipwright: session=adherence-reasons repos=app-vitals/shipwright spec=0001 -->
# Adherence Reasons — Product Specification

**Date**: 2026-12-14
**Session**: adherence-reasons
**Repos**: app-vitals/shipwright
**Status**: Draft

## Overview

Shipwright already reports how often agent runs follow the required steps of the `dev-task`,
`review` and `patch` commands. This work makes it possible to open one task or pull request
and see which run skipped which required step, and the reason. It is for operators and for
the people who maintain the command instructions. It records and reports only.

## Problem Statement

An operator can see adherence rates but cannot look up a specific task and see which steps
its runs skipped and why. Three things stand in the way:

1. Some "skipped" readings are wrong, because the report reads a stored field that is not
   filled in yet at the time it is read, or a lookup that is not connected.
2. Reasons that are already stored (why a verification check was skipped, why a run did
   nothing, why a run was exempt, why an item was blocked) are not shown next to the skip.
3. Reasons and results the agent states during a run are discarded when the run ends, and
   the reason a required subagent was not dispatched is never stated at all.

## Users & Context

- **Operators of a Shipwright deployment**: look up a task or pull request that went badly
  to see what its runs skipped and why.
- **Maintainers of the command instructions**: read the same record to decide what to change.

People read this record. Nothing acts on it automatically, and no agent reads it or changes
its behaviour because of it.

---

## Features

### Feature 1: Trustworthy skip readings

**Priority**: High
**Description**: A step reads "skipped" only when its proof was looked for and was absent.
Two known misreadings are corrected.

**User Stories**:
- As an operator, I want a "skipped" reading to always mean the step was not done, so that I
  do not chase skips that did not happen.

**Requirements**:
- The dev-task CI gate step (step 9b) is judged from information available while the pull
  request is still open. The candidate proof is the CI-fix attempt count the run already
  writes to the task at hand-off (`ciFixAttempts`), and, once Feature 5 ships, the stored CI
  gate result. Planning must confirm the hand-off is written after the CI gate runs; if it
  is not, the step reads "unmeasured" until the Feature 5 field exists.
- The field filled in only after merge (`commitsCiFix`) is no longer the proof for this step.
- General rule for every step in every required-steps table: when the stored proof for a
  step is not available yet for that run, the step reads "unmeasured", never "skipped".
- The review posted-comment check is connected in production and judged only from what the
  task store already holds: a review pass was recorded with a verdict, by the configured
  reviewers, and its findings carry a posted comment id where they were posted.
- The parts of the posted-comment check that need the posted review's body text (wording of
  the verdict line, the reviewer roster block, the risk line) read "unmeasured".
- The report makes no request to GitHub.

**Acceptance Criteria**:
- [ ] A dev-task run whose pull request is open and whose task has a stored CI gate proof reads "ran" for step 9b
- [ ] A dev-task run whose pull request is open and whose task has no stored CI gate proof yet reads "unmeasured" for step 9b, not "skipped"
- [ ] No step evaluator returns "skipped" when the record it reads is absent; a unit test covers each evaluator with an absent record
- [ ] A review run with a recorded review pass reads "ran" for the posted-comment check without any GitHub request
- [ ] The body-format parts of the posted-comment check read "unmeasured"
- [ ] An integration test proves the adherence service makes no call outside the task store and the admin database

**Technical Considerations**: `evaluateEnrichedStep` in the adherence module holds the
per-step proofs; step 9b currently reads `e.pr?.commitsCiFix`. The service accepts an optional
`getPostedReview` fetcher that no production caller supplies; the scoring functions are pure
and live in the posted-comment module. The task store's review-pass records (`ReviewerOutcome`,
`ReviewFinding`) hold verdict, reviewer, model and posted comment id.

**Source Map**:
- `app-vitals/shipwright`: `admin/src/coding/dev-task-adherence.ts` — step proofs, unmeasured rule, posted-review lookup
- `app-vitals/shipwright`: `admin/src/coding/review-posted-comment.ts` — score from task-store records
- `app-vitals/shipwright`: `admin/src/coding/task-store-fetchers.ts` — supply the review-pass read
- `app-vitals/shipwright`: `admin/src/coding/coding-admin-extension.ts` — wire the fetcher
- `app-vitals/shipwright`: `plugins/shipwright/references/dev-task/handoff.md` — confirm when the hand-off is written

**Testing Strategy**: Layer: unit for the step evaluators and scoring; integration for the
service against a task-store double.

---

### Feature 2: Run id on the skip record

**Priority**: High
**Description**: Every gate record names the run that produced it, so a skip, its reason and
its run line up exactly.

**User Stories**:
- As an operator, I want each skip record tied to one run, so that I can tell which attempt
  on a task skipped the step.

**Requirements**:
- The gate record accepts and stores an optional run id alongside its existing fields.
- The loop sends the run id of the dispatch with every gate record it writes.
- Records written before this ships have no run id and stay valid.
- The gate's report-mode behaviour is unchanged: the event row is still the only write.

**Acceptance Criteria**:
- [ ] `POST /tasks/{id}/gate` and `POST /prs/{id}/gate` accept a `runId` and store it in the event value
- [ ] A gate call without `runId` is still accepted
- [ ] The loop's gate recorder sends the dispatch's run id; an integration test asserts it on the posted body
- [ ] A failure to record the gate still never fails or delays the run (existing behaviour, covered by test)
- [ ] The generated API description and MCP tool reference include the new field

**Technical Considerations**: The loop already holds the run id for the dispatch and passes it
to the cron-run reporter. Gate records are event rows with `field: "gate"`; the value is JSON,
so no schema migration is needed.

**Source Map**:
- `app-vitals/shipwright`: `task-store/src/gate.ts` — input type and event value
- `app-vitals/shipwright`: `task-store/src/app.ts` — route body schema
- `app-vitals/shipwright`: `agent/src/coding/dispatch-gate-recorder.ts` — include the run id
- `app-vitals/shipwright`: `agent/src/coding/loop-orchestrator.ts` — pass the run id to the recorder
- `app-vitals/shipwright`: `task-store/openapi.json`, `docs/mcp-tools.md` — regenerated

**Testing Strategy**: Layer: smoke for the two routes; integration for the recorder.

---

### Feature 3: Per-task lookup and CSV rows

**Priority**: High
**Description**: Given a task or pull request id, return every run on it with the required
steps each run skipped. The same rows are available as CSV.

**User Stories**:
- As an operator, I want to give a task id and get its runs and their skipped steps, so that
  I can see what happened on that task without reading logs.

**Requirements**:
- The existing detailed adherence route accepts an item id (task id or pull request record id)
  and returns only the runs on that item.
- Each run row carries: run id, command, start time, the pull request it worked on when known,
  each required step with its reading (ran, skipped, unmeasured), and for each skipped step a
  reason entry (Feature 4 onward) or an explicit "not recorded".
- Runs that did nothing and runs marked exempt are listed with a state of "did nothing" or
  "exempt" and their stored reason. They are not counted in any adherence rate.
- The summary route and every existing adherence figure are unchanged by this feature.
- The metrics service exposes the per-run rows as a CSV export, one row per run and skipped
  step, using the existing export conventions and the same account scoping and range.
- Access follows the existing rules for the detailed route and the exports. No new screen.

**Acceptance Criteria**:
- [ ] The detailed route with an item id returns only that item's runs, oldest first
- [ ] A task with a run that skipped a required step returns that step as "skipped" on that run's row
- [ ] A run that did nothing appears with state "did nothing" and its stored skip reason, and the adherence rate for the same range is identical with and without that run
- [ ] An item id that belongs to another account returns no rows for an account-scoped caller
- [ ] The CSV export returns `text/csv` with a header row and one row per run and skipped step
- [ ] The CSV export answers 404 while the Quality tab is off, matching the other quality exports

**Technical Considerations**: The detailed route already returns per-run rows keyed by item id
and is recomputed on each request; nothing is persisted. The adherence scope today excludes
skipped runs, so listing them needs a separate, uncounted path. The metrics service reads the
admin service through its admin client and already has one adherence export.

**Source Map**:
- `app-vitals/shipwright`: `admin/src/coding/agents-api-coding.ts` — item id parameter on the detailed route
- `app-vitals/shipwright`: `admin/src/coding/dev-task-adherence.ts` — per-item rows, uncounted run states
- `app-vitals/shipwright`: `admin/src/coding/admin-types.ts` — row shape
- `app-vitals/shipwright`: `metrics/src/lib/admin-metrics-client.ts` — detailed read
- `app-vitals/shipwright`: `metrics/src/providers/task-store-provider.ts`, `metrics/src/metrics-provider.ts` — provider method
- `app-vitals/shipwright`: `metrics/src/api.ts`, `metrics/src/export-routes.ts` — CSV route
- `app-vitals/shipwright`: `docs/metrics.md`, `docs/platform/agent-api-ops.md` — documentation

**Testing Strategy**: Layer: smoke for the admin route and the CSV route; integration for the
service's per-item rows.

---

### Feature 4: Stored reasons attached to the skip

**Priority**: High
**Description**: Where a reason is already stored, the lookup shows it next to the skipped
step. No new information is recorded by this feature.

**User Stories**:
- As an operator, I want the reason shown with the skip when the system already knows it, so
  that I do not have to look in several places.

**Requirements**:
- Each reason entry carries the reason text or code and a `source` naming where it was read
  from. Sources in this feature:
  - a skipped verification step: the reason category of the run's skipped verification checks
  - a missed required dispatch: the list of required subagent types the gate record names
  - an exempt run: the gate record's exempt reason
  - a run that did nothing: the run's skip reason, and the item's last skip reason
  - a run on an item that was blocked: the item's blocked reason and block-episode reason code
- When no stored reason applies, the entry reads "not recorded".
- Nothing is written by this feature; every reason is read from its existing location.

**Acceptance Criteria**:
- [ ] A run whose verification step was skipped with a stored reason category returns that category with its source
- [ ] A run with a gate miss returns the missing subagent types on the matching step
- [ ] An exempt run returns the gate record's reason
- [ ] A run that did nothing returns its stored skip reason
- [ ] A skipped step with no stored reason returns "not recorded"
- [ ] An integration test asserts the service performs no write

**Technical Considerations**: The service reads only `outcome` and `phase` from gate events
today; `missing` and `reason` are in the same stored value. Verification checks, block
episodes and the task's last skip reason are already served by the task store; the run's skip
reason is in the admin database. The run-to-gate-record match uses the run id from Feature 2,
and falls back to item and time for older records.

**Source Map**:
- `app-vitals/shipwright`: `admin/src/coding/dev-task-adherence.ts` — reason entries per step
- `app-vitals/shipwright`: `admin/src/coding/task-store-types.ts` — gate event and check shapes
- `app-vitals/shipwright`: `admin/src/coding/task-store-fetchers.ts` — block-episode read if not already present
- `app-vitals/shipwright`: `docs/task-store-pr-tracking.md` — reference for the stored fields

**Testing Strategy**: Layer: unit for the mapping from stored fields to reason entries;
integration for the service.

---

### Feature 5: Keep what the run already reports

**Priority**: Medium
**Description**: Three results the dev-task run already produces, and the closing message of
every run, are saved instead of discarded.

**User Stories**:
- As an instruction maintainer, I want the results the agent already printed kept with the
  task, so that I can see what the run concluded without its transcript.

**Requirements**:
- The dev-task hand-off (the write the run already makes when it opens the pull request)
  also carries three short fields: the docs-refresher skip reason, the spec-compliance result
  per criterion (met, partial, not met), and the CI gate result.
- The task store accepts and stores the three fields on the task. They are optional; a
  hand-off without them is accepted.
- The loop saves the closing message of each dev-task, review and patch run on the item's
  existing event log, with the run id, capped in length. A run with no closing message saves
  nothing.
- The closing message passes through the existing secret-pattern scrub before it is saved.
- A failure to save any of these never fails, blocks or delays the run.
- The lookup (Feature 3) returns these values on the run's row.
- The agent makes no additional call: the three fields travel on the existing hand-off, and
  the loop saves the closing message.
- The transcript is not stored or copied.

**Acceptance Criteria**:
- [ ] The dev-task hand-off instructions include the three fields; a content test asserts their presence
- [ ] The task update accepts the three fields and returns them on read; a hand-off without them succeeds
- [ ] After a dispatch ends, the loop writes one event with the run id and the capped closing message; an integration test asserts it
- [ ] A closing message longer than the cap is truncated and marked as truncated
- [ ] A task-store error on that write is logged and swallowed; the dispatch result is unchanged
- [ ] The lookup returns the three fields and the closing message for a run that has them, and "not recorded" for a run that does not

**Technical Considerations**: The loop parses the run's final message for markers and then
drops it; the text is in hand at that point. The hand-off write already carries the CI-fix
count and simplify counts. A run that ends before the hand-off saves none of the three fields;
this is accepted. Adding the fields raises the size of the command instructions slightly;
keep the additions to the hand-off reference, not the command spine.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/references/dev-task/handoff.md` — three fields on the hand-off
- `app-vitals/shipwright`: `plugins/shipwright/commands/dev-task.md` — hand-off field list
- `app-vitals/shipwright`: `task-store/prisma/schema.prisma`, `task-store/src/task-service.ts`, `task-store/src/app.ts` — store the fields and the run-output event
- `app-vitals/shipwright`: `plugins/shipwright/skills/task-store/references/task-schema.md` — field reference
- `app-vitals/shipwright`: `agent/src/coding/loop-orchestrator.ts`, `agent/src/coding/check-helpers.ts` — save the closing message
- `app-vitals/shipwright`: `admin/src/coding/dev-task-adherence.ts` — return the values on the run row

**Testing Strategy**: Layer: content for the command text; smoke for the task-store routes;
integration for the loop write.

---

### Feature 6: The agent's stated reason for a skipped step

**Priority**: Medium
**Description**: The one piece of new information. When a run does not do a required step, it
states a one-line reason in its closing message, and that line is saved on the skip record.

**User Stories**:
- As an instruction maintainer, I want the agent's own account of why it skipped a required
  step, so that I can tell an unclear instruction from an ignored one.

**Requirements**:
- The dev-task, review and patch instructions ask the run to end with one tagged line per
  required step it did not do: the step identifier and a short reason.
- The loop reads those lines from the closing message itself and saves them on the gate
  record for that run; for a run with no gate record (patch) they are saved with the
  closing-message event from Feature 5.
- The line is parsed in the Shipwright loop. No change to the platform's marker parser.
- A recorded miss with no stated line is saved and shown as "no reason given".
- Every stated reason is labelled "self-reported" wherever it is returned.
- The stated reason is capped in length and passes through the same scrub as the closing message.
- Stating or not stating a reason never changes the gate outcome, and nothing blocks, holds
  or retries a run because a reason is missing.

**Acceptance Criteria**:
- [ ] The three command instructions contain the stated-reason instruction; a content test asserts it
- [ ] A closing message with a stated-reason line for a missed dispatch produces a gate record carrying that reason
- [ ] A miss with no stated-reason line produces a gate record whose reason reads "no reason given" in the lookup
- [ ] A malformed stated-reason line is ignored and the gate record is still written
- [ ] The gate outcome for a given run is identical with and without a stated-reason line (unit test)
- [ ] The lookup and CSV return the stated reason with source "self-reported"

**Technical Considerations**: The gate record already has an optional `reason` used for exempt
runs; stated reasons need their own field so the two are not confused. The gate recorder is
built in the loop from the dispatch result, where the closing message is available.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/commands/dev-task.md`, `plugins/shipwright/commands/review.md`, `plugins/shipwright/commands/patch.md` — stated-reason instruction
- `app-vitals/shipwright`: `agent/src/coding/dispatch-gate-recorder.ts` — parse and attach stated reasons
- `app-vitals/shipwright`: `agent/src/coding/loop-orchestrator.ts` — pass the closing message to the recorder
- `app-vitals/shipwright`: `task-store/src/gate.ts`, `task-store/src/app.ts` — stated-reason field on the gate record
- `app-vitals/shipwright`: `admin/src/coding/dev-task-adherence.ts` — return stated reasons

**Testing Strategy**: Layer: unit for the line parser; integration for the recorder; content
for the command text; smoke for the gate route.

---

## Technical Constraints

- **Report only.** Nothing in this work blocks, holds, delays or retries a task, a pull
  request or a run. The dispatch gate's mode is not changed by this work.
- **Recording never fails a run.** Every new write is best-effort: errors are logged and swallowed.
- **No new information where it exists.** A reason is read from where it is already stored.
  The only new stored values are the run id on the gate record, the three hand-off fields,
  the closing message, and the stated reason.
- **No added model calls, no transcript storage, no GitHub reads** for the report.
- **One repo.** All work is in this repository; nothing depends on a platform release.
- **Existing figures stay put.** Adherence rates change only as a result of Feature 1.
- **Account scoping.** Every new read honours the existing account scoping.
- **Public repository.** Plans, tasks, tests and pull requests use generic names and made-up data.
- Tests follow the repository's layer naming and isolation rules (injected clock, recorded
  fixtures, no module or global mocks).

## Scope

**In Scope**:
- Correcting the two misread steps and the unmeasured rule
- Run id on gate records
- Per-item lookup on the detailed adherence route, and a CSV export of the same rows
- Showing stored reasons next to skips
- Saving three hand-off results and the closing message
- The agent's stated reason for a skipped required step

**Out of Scope**:
- Automatic suggestions, analysis or grouping of reasons
- Any enforcement, and any change to the dispatch gate's mode
- A weekly quality review, and comparing adherence against outcomes
- Changes to the Quality tab or the admin console screens
- Causes for CI failures, and categories on review findings
- Required-steps tables for plan-session and merge
- Proof of test-first working
- Storing, copying or serving transcripts
- Backfilling any new field for past runs
- Changes to the platform repository

## Priorities & Sequence

1. Features 1 and 2 first. They are independent of each other and of the rest.
2. Features 3 and 4 next. Feature 3 depends on Feature 2 for exact run matching; Feature 4
   depends on Feature 3 for the row it adds reasons to.
3. Features 5 and 6 last, Feature 5 before Feature 6 (Feature 6 reuses the closing-message
   handling). Both surface through the lookup from Feature 3.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| Trustworthy skip readings | unit + integration | pure step proofs; service read against a task-store double |
| Run id on the skip record | smoke + integration | route contract; recorder posts through an injected client |
| Per-task lookup and CSV rows | smoke + integration | route contracts in admin and metrics; per-item rows from the service |
| Stored reasons attached to the skip | unit + integration | pure mapping; service read |
| Keep what the run already reports | content + smoke + integration | command text; task-store routes; loop write |
| The agent's stated reason | unit + integration + content + smoke | line parser; recorder; command text; gate route |

## Resolved Decisions

- **Purpose**: Recording and reading only. — Rationale: the owner wants the information in place before anything acts on it.
- **Where the lookup is surfaced**: the existing detailed adherence route and a CSV export; no new screen. — Rationale: smallest work that makes the information available.
- **Source of the reason for a missed dispatch**: the agent states it in its closing message; stored as self-reported. — Rationale: no added model calls and no dependence on transcripts; the label makes its limits clear.
- **Where kept outputs are stored**: in the task store, with the run id. — Rationale: keeps all work in one repository and next to the gate records.
- **Mid-run results**: carried on the existing dev-task hand-off rather than saved separately as they happen. — Rationale: no new call for the agent; a run that ends before hand-off losing them is accepted.
- **Stated-reason parsing**: in the Shipwright loop, not the platform's marker parser. — Rationale: avoids a platform change and release.
- **Review posted-comment check**: judged from task-store records only; body-format parts read "unmeasured". — Rationale: the report must not read from GitHub.
- **Runs that did nothing and exempt runs**: listed in the lookup, not counted in any rate. — Rationale: complete run history without moving existing figures.
- **Past runs**: no backfill; new fields read "not recorded". — Rationale: backfill would need a transcript pass, which is excluded.
- **Transcripts**: not stored. — Rationale: an earlier stored copy was removed from the platform and the reason is not known; nothing here needs it.
- **CI gate proof**: the hand-off's CI-fix count is the candidate, to be confirmed during planning; the fallback is "unmeasured" until the Feature 5 field exists. — Rationale: the timing of the hand-off relative to the CI gate was not verified in this session. _(Planning confirms.)_

## Success Criteria

- Given a task or pull request id, the detailed route and the CSV return every run on it, the
  required steps each run skipped, and for each skip a reason, "no reason given" or "not recorded".
- A step reads "skipped" only when its proof was looked for and absent; the CI gate step and
  the review posted-comment check read correctly on open pull requests.
- No task, pull request or run is blocked, held or delayed by this work; existing adherence
  figures move only because of the two corrected readings; no run makes an added model call.
