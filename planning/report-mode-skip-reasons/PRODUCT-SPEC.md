<!-- shipwright: session=report-mode-skip-reasons repos=app-vitals/shipwright spec=0001 -->
# Skip reasons that show up in report mode — Product Specification

**Date**: 2026-12-24
**Session**: report-mode-skip-reasons
**Repos**: app-vitals/shipwright
**Status**: Draft

## Overview

In report mode the dispatch gate records that a run skipped a required step and never
blocks, retries or enforces anything. The maintainer wants to know why each skip happened,
with report mode staying exactly that passive. Runs already state a reason for most skips;
the adherence summary, trend and comparison do not read those reasons for dev-task, patch
and merge, so they report almost every skip as having no reason. This spec is reporting
only: it makes the counts read what is already recorded and closes two small recording
holes in the loop. It changes nothing about how agents follow steps.

## Problem Statement

The maintainer reads the adherence summary and sees that almost no skipped step carries a
reason. Over one week (2026-12-18 to 2026-12-24, UTC days) the dev-task trend counted 369
skipped readings of steps 5 (implementation dispatch) and 6.5 (spec compliance check) and
only 9 with a reason, all of them from a task block.

The reasons exist. The dev-task, review, patch and merge skills ask every run, in every
gate mode, to end with one `[missed-step:<id>] <reason>` line per required step it did not
do, and the loop stores those lines (on the task's gate record for dev-task, on the PR gate
record for review, on the closing-message event for patch and merge). The per-run
skipped-steps list reads them: on a two-day sample of production runs it showed 56 skipped
readings of steps 5 and 6.5, 52 of them with a self-reported reason. The summary for the
same runs counted none.

The cause is on the read side. The summary, trend and comparison use one bulk read of
task-store facts (`GET /adherence-facts`) that carries PR gate events only. Task gate
events and closing-message events are not in it, so a dev-task, patch or merge skip whose
only reason is the run's own line counts under `skippedNoReason`. The code and
`docs/metrics.md` both record this as a known gap.

Three smaller reporting problems sit behind it:

- A stated reason is attached to a dev-task or review gate record only when the gate
  outcome is a miss. On a pass or exempt outcome, or when no gate record is posted at all
  (a run with no telemetry), the line is parsed by nobody and survives only as raw text in
  the closing message.
- The summary lumps "the run was recorded and gave no reason" together with "nothing was
  recorded for the run", so the remainder cannot be told apart.
- Steps a run reports it ran (`[step-ran:<id>]` lines, for example dev-task step 7) are
  stored the same way and are not read by the summary either, so those steps read
  unmeasured in every bucket.

## Users & Context

- **Maintainer** working toward every pull request passing first time. They read the
  Quality tab's Adherence block, the adherence summary, trend and comparison (also through
  the MCP adherence tools) to see which required steps are skipped and why, so that fixes
  can go upstream into the spec, the plan or the dev-task instructions. They need the
  counts to be true before they act on them.
- **Coding agents** running dev-task, review, patch and merge. They state the reasons
  today. Nothing in this spec changes what they are asked to do, and they must never be
  blocked, retried or delayed for a reason.

---

## Features

### Feature 1: Summary reads count the reasons runs already state

**Priority**: High
**Description**: The summary, trend and comparison count a dev-task, patch or merge skip as
"with reason" when the run stated one, the same way the per-run list already does. No
backfill is needed: the reasons are already stored, so past weeks fill in as soon as this
ships.

**User Stories**:
- As a maintainer, I want the weekly adherence numbers to include the reasons runs gave, so
  that "no reason" means no reason and not "not read".

**Requirements**:
- `GET /adherence-facts` returns, with each task row, that task's gate events
  (`field = gate`, `method = recordGate`), in the same shape the PR rows already carry
  theirs.
- `GET /adherence-facts` returns, with each task row and each PR row, the closing-message
  events' `runId`, `statedReasons` and `stepsRan`, without the message text.
- The admin bulk path uses those events when it stamps skip reasons: task gate events for
  dev-task, PR closing-message events for patch and merge. Review keeps reading PR gate
  events as today.
- Reason priority per skipped step is unchanged (`skippedStepReason`): verification check,
  docs skip reason, self-reported, "no reason given" for a gate miss with no line, task
  block, "not recorded".
- A reason never changes a step's status, a run's adherent flag, a rate or a gate outcome.
- The summary, trend, comparison, the Quality tab's Adherence block, the adherence CSV
  columns and the MCP adherence tools all show the new counts with no change to their
  field names.
- An admin service talking to a task store that does not yet return the new fields behaves
  as today: no error, the reasons read as absent.
- Report mode's behaviour is unchanged: it records the outcome and does nothing else.

**Acceptance Criteria**:
- [ ] `GET /adherence-facts` returns a task's `recordGate` events on its task row, oldest first, account- and repo-scoped like the row itself (integration test)
- [ ] `GET /adherence-facts` returns closing-message events as `{ runId, statedReasons, stepsRan }` on task and PR rows, and the response contains no closing-message text
- [ ] For a dev-task run whose task gate record is a miss with a stated reason for step 5, the adherence summary returns `skippedWithReason: 1` and `skippedWithReasonBySource["self-reported"]: 1` for step 5
- [ ] The same run with no stated line returns `skippedNoReason: 1` for step 5
- [ ] A patch run whose closing-message event carries a stated reason for a skipped step counts under `skippedWithReasonBySource["self-reported"]` in the summary
- [ ] The trend and the comparison return the same counts as the summary for the same runs, and the comparison's reasons list the self-reported reason text
- [ ] On a fixture with stated reasons added, `runs`, `adherentRuns`, `rate` and every step's `followed`, `skipped` and `unmeasured` are identical to the same fixture without them
- [ ] With facts that lack the new fields, the summary returns the same body as before this change
- [ ] In report mode a dev-task gate miss posts one gate record with `mode: "report"`, queues no retry prompt, and leaves the task's status and the PR's blocked flag unchanged (test)
- [ ] `docs/metrics.md` and the adherence-summary route description no longer say that dev-task and patch reasons are not read

**Technical Considerations**: `stampSkipReasons` and `skippedStepReason` already do the
mapping; only `skipEvents` returns nothing for dev-task, patch and merge on the bulk path.
`gateEventsByPr` keys events by `repo#number`; task events need a key by task id.
`matchGateEvent` and `matchClosingEvent` already match by run id. The facts read pages
tasks then PRs and joins checks and PR gate events per page; task events join the same way
(`taskEvent` rows by `taskId`). Closing-message text is up to 6000 characters per event, so
the facts read must select only the three fields. The admin route descriptions feed the
generated `admin-types.ts`; regenerate it.

**Source Map**:
- `app-vitals/shipwright`: `task-store/src/adherence-fact-read-service.ts` — join task gate events and closing-message events
- `app-vitals/shipwright`: `task-store/src/routes/adherence-facts.ts`, `task-store/src/openapi-schemas.ts` — response shape and description
- `app-vitals/shipwright`: `admin/src/coding/task-store-fetchers.ts` — `getAdherenceFacts` keeps the new events
- `app-vitals/shipwright`: `admin/src/coding/adherence.ts` — `bulkEnrichments`, `skipEvents`, `stampSkipReasons`
- `app-vitals/shipwright`: `admin/src/coding/adherence-facts-double.ts` — test double carries the new events
- `app-vitals/shipwright`: `admin/src/coding/agents-api-coding.ts`, `admin/src/coding/admin-types.ts` — route descriptions
- `app-vitals/shipwright`: `docs/metrics.md` — drop the stated exception

**Testing Strategy**: Layer: integration for the task-store read (Postgres rows joined and
scoped); unit for the admin counts over the facts double.

---

### Feature 2: A stated reason is kept whatever the gate outcome

**Priority**: Medium
**Description**: Every run's stated reasons are stored in one place that does not depend on
the gate outcome, and the summary tells "gave no reason" apart from "nothing recorded".

**User Stories**:
- As a maintainer, I want a reason a run stated to be kept even when the gate passed, was
  exempt or was never recorded, so that the remaining "no reason" count is only runs that
  truly said nothing.

**Requirements**:
- The closing-message event carries `statedReasons` and `stepsRan` for dev-task and review
  runs too (today: patch and merge only). The gate record keeps carrying them as it does.
- For dev-task and review, a skipped step's reason is read from the run's gate record
  first and, when that has no line for the step, from the run's closing-message event.
- The per-run list and the bulk reads use the same order, so they agree.
- No plugin text, skill or prompt changes: runs already write the lines.
- The summary, trend and comparison split `skippedNoReason` into `skippedNoReasonGiven`
  (the run has a gate record or a closing-message event and no line for the step) and
  `skippedNotRecorded` (the run has neither). The two add up to `skippedNoReason`, which
  stays.
- Recording stays fail-soft: a parse or post failure never changes the dispatch result.

**Acceptance Criteria**:
- [ ] A dev-task run that ends with a `[missed-step:8.5]` line has that reason on its closing-message event, whatever its gate outcome
- [ ] A dev-task run with a gate outcome of pass and a stated reason for step 8.5 shows that reason as self-reported on the per-run list and in the summary
- [ ] A dev-task run with no gate record and a closing-message event carrying a reason for step 5 shows that reason as self-reported
- [ ] When the gate record and the closing-message event both carry a line for the same step, the gate record's line is used
- [ ] The summary returns `skippedNoReasonGiven` and `skippedNotRecorded` per step, and they sum to `skippedNoReason`
- [ ] The adherence CSV adds both columns
- [ ] A closing-message recorder that throws leaves the run's result and the gate record unchanged (unit test)

**Technical Considerations**: `createClosingMessageRecorder` already parses the lines and
only gates them on `phase === "patch" || phase === "merge"`. `skippedStepReason` already
accepts `statedReasons` beside `gate`; the per-run builder passes the closing event's
reasons only for patch and merge. The closing-message route and event value already accept
the two fields.

**Source Map**:
- `app-vitals/shipwright`: `agent/src/coding/closing-message-recorder.ts` — attach for all four phases
- `app-vitals/shipwright`: `admin/src/coding/adherence.ts` — `buildItemRuns`, `stampSkipReasons`, `countSkippedReasons`, summary step type
- `app-vitals/shipwright`: `admin/src/coding/adherence-reasons.ts` — fallback order, tell the two "no reason" cases apart
- `app-vitals/shipwright`: `metrics/src/schemas.ts`, `metrics/src/providers/task-store-provider.ts`, `metrics/src/dashboard/app.js` — show and export the split

**Testing Strategy**: Layer: unit — the recorder and the reason mapping are pure.

---

### Feature 3: Summary reads count the steps runs report they ran

**Priority**: Medium
**Description**: Steps proven by the run's own `[step-ran:<id>]` line read "followed" in the
summary, trend and comparison when the line was recorded, as they already do on the per-run
list.

**User Stories**:
- As a maintainer, I want every required step that has a recorded proof to show in the
  weekly numbers, so that "unmeasured" means there is no proof and not that the proof was
  not read.

**Requirements**:
- The bulk path computes stored proof from the same facts as Feature 1: the run's gate
  record for dev-task and review, the run's closing-message event for patch and merge (and for
  dev-task and review as the fallback from Feature 2).
- A self-reported step reads followed when a recorded line names it and unmeasured
  otherwise. It never reads skipped and never makes a run non-adherent, as today.
- Review step 10.4 (proven by a stored scan status on the review pass, not by a line) is
  not part of this feature and keeps reading unmeasured in the summary.
- `runs`, `adherentRuns` and `rate` do not change.

**Acceptance Criteria**:
- [ ] A dev-task run whose gate record carries `stepsRan` for step 7 counts under `followed` for step 7 in the summary and trend
- [ ] The same run without the line counts under `unmeasured` for step 7, never `skipped`
- [ ] A patch run whose closing-message event carries `stepsRan` for step 5a.7 counts under `followed` for that step
- [ ] A merge run whose closing-message event carries `stepsRan` for step 2b counts under `followed` for that step
- [ ] A review run whose PR gate record carries `stepsRan` for step 9.5 counts under `followed` for that step
- [ ] On a fixture with `stepsRan` added, `runs`, `adherentRuns` and `rate` are identical to the same fixture without them
- [ ] The summary's counts for self-reported steps equal the per-run list's for the same single-run items (unit test over one fixture)

**Technical Considerations**: `reportCommand` sets `proof` to undefined on the bulk path
("the bulk summary reads neither"); `storedStepsRan` and `applyStoredProof` are pure and
already used on the per-run path. Review's PR gate events are already in the bulk facts;
only the wiring is missing there.

**Source Map**:
- `app-vitals/shipwright`: `admin/src/coding/adherence.ts` — `reportCommand` bulk branch, `storedStepsRan`, `applyStoredProof`
- `app-vitals/shipwright`: `admin/src/coding/adherence-facts-double.ts` — fixtures with `stepsRan`
- `app-vitals/shipwright`: `docs/metrics.md` — note that self-reported steps are read in the summary

**Testing Strategy**: Layer: unit — scoring over the facts double is pure.

---

## Technical Constraints

- Reporting only. No change to plugin text, skills, prompts, required-steps tables, the
  gate's mode or its enforce-mode reactions.
- Report mode records and nothing else: no retry prompt, no follow-up run, no block, no
  change to a task, PR or review.
- A reason is display data. It never changes a step status, an adherent flag, a rate or a
  gate outcome.
- Recording is fail-soft end to end: nothing here throws into the loop.
- Stated reasons keep their caps and secret scrubbing (300 characters, 20 entries).
- The facts read stays one paged walk; it must not return closing-message text.
- Existing response fields keep their names and meaning; new fields are additive.
- The admin and task-store deploy separately: each must work against the other's previous
  version.
- The repository is public: no private names, client names or internal identifiers in
  code, tests, fixtures or docs.
- `task ci` passes, including the coverage gate.

## Scope

**In Scope**:
- Counting already-recorded self-reported reasons for dev-task, patch and merge in the
  summary, trend, comparison, Quality tab and MCP adherence tools.
- Storing stated reasons on the closing-message event for dev-task and review.
- Splitting the "no reason" count into "gave none" and "nothing recorded".
- Counting recorded `[step-ran]` lines in the summary reads.

**Out of Scope**:
- Any change to how agents follow steps: instructions, prompts, required steps, gate mode,
  retry, follow-up question or enforcement. Decisions on adherence come after reporting is
  complete.
- Asking agents to word reasons differently (for example a fixed cause word so reasons can
  be grouped). It would change agent instructions; a later decision.
- Runs that did not finish and lost their record. Their dispatches are written only when a
  run completes, in the platform runtime package, so there is nothing stored to read. They
  keep reading unmeasured and not judged. A separate spec for that package.
- Steps with no stored proof today: dev-task step 10 always, steps 6 and 8 when the task
  holds no record. They keep reading unmeasured.
- Review step 10.4 in the summary (needs the review-pass read, not these events).
- The trend's day buckets are UTC while the per-run list's dates follow the reporting time
  zone, so "today" can differ between the two.
- The per-run skipped-steps list timing out on week-long windows and refusing a one-day
  range. It reads task-store data one item at a time; Feature 1's facts would let it read
  in bulk, but that change is not part of this spec.

## Priorities & Sequence

Feature 1 first: it is the fix for the numbers and depends on nothing. Feature 2 extends
the same read with the closing-message fallback, so it follows Feature 1. Feature 3 uses
Feature 1's facts and Feature 2's fallback, so it comes last.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| 1. Summary reads count stated reasons | integration + unit | task-store read joins Postgres rows; admin counts are pure over the facts double |
| 2. Reason kept whatever the gate outcome | unit | recorder and reason mapping are pure |
| 3. Summary reads count reported steps | unit | scoring over the facts double is pure |

## Resolved Decisions

- **Reporting only**: no adherence change of any kind in this spec. — Rationale: the
  maintainer's words: get reporting correct first, then decide.
- **How a reason is captured in report mode**: the run's own closing line, as today; no
  follow-up question after the run. — Rationale: the instruction already exists in every
  gate mode, and on the sample about nine in ten skips of steps 5 and 6.5 already carry a
  line; a follow-up question would be a second dispatch, which the maintainer ruled out.
- **Which commands**: dev-task, patch and merge get the read fix; dev-task and review get
  the closing-message storage; all get the reported-steps read. — Rationale: review's
  reviewer-dispatch reasons are already counted from PR gate events.
- **Where the events travel**: on the existing joined facts read, not a new route. —
  Rationale: one walk already feeds the summary; a second read per window would double the
  calls. _(Can be revisited before plan-session.)_
- **Reported steps in the summary (Feature 3)**: included. — Rationale: same stored lines,
  same read gap, and it cannot lower a rate. _(Can be revisited before plan-session:
  dropping it leaves those steps unmeasured in the summary.)_
- **Backfill**: none. — Rationale: reasons are computed on read from events already stored,
  so past weeks fill in once Feature 1 ships.
- **Complexity accepted: larger facts pages**: task events add rows to each page. —
  Rationale: only gate events and three fields of closing-message events are returned;
  page size and the existing `truncated` flag are unchanged.
- **Complexity accepted: mixed versions during rollout**: absent fields read as "no
  events". — Rationale: admin and task store deploy separately.
- **Lost-record runs**: unchanged, unmeasured. — Rationale: nothing is stored to read a
  reason from; the capture lives in another package.

## Success Criteria

- For a week of dev-task runs, the share of skipped readings of steps 5 and 6.5 that the
  summary counts "with reason" matches the per-run list for the same runs, apart from
  items the two reads judge differently (merged retries).
- The Quality tab's Adherence block shows self-reported reasons for dev-task and patch
  skips.
- Every remaining "no reason" skip reads as either "gave none" or "nothing recorded".
- Dev-task step 7 and the other self-reported steps read followed in the summary whenever
  the run recorded its line.
- Rates, adherent counts and gate outcomes are the same before and after, and no agent
  instruction changed.
