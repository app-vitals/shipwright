# Skip reasons that show up in report mode — Plan

Session `report-mode-skip-reasons`. Implements spec 1 (`PRODUCT-SPEC.md`). All work is in `app-vitals/shipwright`.

Reporting only. No task changes plugin text, skills, prompts, required-steps tables, gate mode or gate reactions. A reason is display data: it never changes a step status, an adherent flag, a rate or a gate outcome.

## Design

### Where the gap is

The summary, trend and comparison read one joined bulk read, `GET /adherence-facts`. It carries PR gate events only. In `admin/src/coding/adherence.ts`, `skipEvents` returns nothing for dev-task and patch on the bulk path, and `reportCommand` sets `proof` to `undefined` there.

### Task store (API)

`AdherenceFactReadService` joins two more sets of events per page, the same way it joins PR gate events today:

- task rows gain `gateEvents` (`field = gate`, `method = recordGate`) and `closingEvents`;
- PR rows gain `closingEvents`;
- a closing event is `{ runId, statedReasons, stepsRan }`, parsed from the stored JSON on the server. The message text never leaves the task store. Events with no stated line are still returned, because they separate "gave none" from "nothing recorded".

No schema or migration change.

### Admin (business logic)

- `getAdherenceFacts` keeps the new events. Task events are keyed by task id, PR events by `repo#number`.
- `matchClosingEvent` requires a non-empty `message` today, so it would reject every bulk event. It must accept message-less events for reasons and proof, while per-run `closingMessage` output stays the same.
- Reason order per skipped step is unchanged (`skippedStepReason`). For dev-task and review the gate record is read first and the closing event second.
- "No reason" splits into gave none (a matched gate record or closing event exists, no line for the step) and nothing recorded (neither). A reason that ranks higher today, such as a task block, still wins.
- Bulk stored proof is built from `stepsRan` only. It makes no per-run reads, so review step 10.4 stays unmeasured.

### Agent (recording)

`createClosingMessageRecorder` attaches `statedReasons` and `stepsRan` for all four phases, not only patch and merge. The route and event value already accept both fields.

### Metrics (views)

The two new counts reach the Quality tab's Adherence block and the adherence CSV. They are optional fields, so an older admin service still works.

## Where the spec and the code differ

- The comparison has no `skippedNoReason` field. It gains `noReasonGiven` and `notRecorded` beside `reasons.noReason`, which stays. (Confirmed at plan review.)
- The default summary and trend cover dev-task, review and patch, not merge. The summary has no command filter, so merge's reported steps show in the trend with `command=merge`. Merge is not added to the default set.

## Known limit

There is no backfill of parsed lines. A dev-task or review run from before 2.1 that stated a reason on a passing gate keeps that line only as message text, so after 2.2 it reads "gave none". 2.1 has no dependency so that this window closes early.

## Tasks

All `medium` priority. No human-only steps.

| Task | Title | Depends on | Model | Hours |
|------|-------|------------|-------|-------|
| 1.1 | feat: return task gate and closing-message events in adherence facts | — | sonnet | 3 |
| 1.2 | fix: count stated dev-task and patch skip reasons in summary reads | 1.1 | sonnet | 5 |
| 2.1 | feat: store stated reasons on dev-task and review closing messages | — | haiku | 2 |
| 2.2 | feat: fall back to closing-message reasons and split the no-reason count | 1.2 | sonnet | 4 |
| 2.3 | feat: show the no-reason split in the Quality tab and CSV | 2.2 | sonnet | 3 |
| 3.1 | feat: count reported steps in adherence summary reads | 2.2 | sonnet | 3 |

Task ids are prefixed `report-mode-skip-reasons-`.

## Dependency Map

```
[START]
  ├─ 1.1: facts read returns the events (no deps)
  │    └─ 1.2: admin counts stated reasons (needs 1.1)
  │         └─ 2.2: fallback order and split (needs 1.2)
  │              ├─ 2.3: Quality tab and CSV (needs 2.2)
  │              └─ 3.1: reported steps (needs 2.2)
  └─ 2.1: recorder stores lines for all phases (no deps)
```

| Task | Depends on | Blocks | HITL |
|------|------------|--------|------|
| 1.1 | — | 1.2 | |
| 1.2 | 1.1 | 2.2 | |
| 2.1 | — | — | |
| 2.2 | 1.2 | 2.3, 3.1 | |
| 2.3 | 2.2 | — | |
| 3.1 | 2.2 | — | |

Not carried:

- "`task ci` passes": the merge gate already enforces it.
- "Feature 2 follows Feature 1": overridden for 2.1, which only records data (confirmed at plan review). 2.2 still follows 1.2.

## Breaking Change Safety

Every change is additive. `skippedNoReason` and `reasons.noReason` keep their names and meaning. New CSV columns are appended after the existing ones. Admin, task store and metrics deploy separately, and each reads absent fields as "none".

Safe to deploy standalone: yes, for all six tasks.

## Pass 2 — 2026-12-28 — specs 2

Reporting only. No task changes plugin text, skills, prompts, required-steps tables, gate mode or gate reactions.

### Design

**Trend drops retried tasks.** `foldRunGroup` in `admin/src/coding/adherence.ts` builds the merged row without `startedAt` or `completedAt`, and the trend skips runs with no start. The merged row keeps the first row's `startedAt` and the latest row's `completedAt`, so a retried task is bucketed by when it began.

**Cut-off runs.** Skill usage is written when a run completes. The runtime already tracks dispatches as the stream arrives, and the run update route already upserts `skillUsage` without a completion, so no schema or route change is needed.

- Platform runtime: the progress callback gains an optional telemetry snapshot and fires when a new skill or agent dispatch appears; `recordProgress` gains an optional `skillUsage` argument. Both additive.
- Loop orchestrator: passes the snapshot on, and pushes a new dispatch at once instead of waiting out the debounce.
- Admin scoring, which must land first: today a record counts as lost only when a run has no completion and no usage. A partial record would otherwise be read as complete, and steps not yet reached as skipped. New rule: recorded dispatches count as ran. Missing dispatch-proven steps on an item whose latest run never completed read unmeasured. Once a later run completes, missing steps are judged as usual.

Known limit: a push that fails is swallowed, so a dispatch made just before a cut-off can still be missed.

**Step 10.** `ciGateResult` is written only by the Step 10 hand-off. A stored value reads ran; no value reads unmeasured, never skipped, like the other task-record proofs. Rates do not move.

**Skipped-steps list.** It reads task, PR, check and event data one item at a time. It moves to one bulk facts read. The bulk facts drop each check's `reasonCategory` and `learnedFromCategory`, so step 8 reasons from verification checks are missing from the summary today; the facts read adds both fields first. The CSV export of the same list uses the slow all-runs read, so it moves to the paged skipped-steps read. A one-day range is allowed for this list, its MCP tool and its CSV export only.

No web search was needed: each choice follows an existing repo pattern or is confirmed at plan review.

### Tasks

All `medium` priority. No human-only steps. Ids are prefixed `report-mode-skip-reasons-`.

| Task | Repo | Title | Depends on | Model | Hours |
|------|------|-------|------------|-------|-------|
| 4.1 | shipwright | fix: keep the start time when adherence merges a task's runs | — | haiku | 1 |
| 5.1 | agent | feat: report skill usage while a run is still going | — | sonnet | 4 |
| 5.2 | shipwright | fix: judge cut-off runs from the dispatches they recorded | 4.1 | sonnet | 4 |
| 5.3 | shipwright | feat: record loop run dispatches as they happen | 5.1@released, 5.2@deployed | sonnet | 3 |
| 6.1 | shipwright | feat: prove dev-task step 10 from the task store | — | haiku | 2 |
| 7.1 | shipwright | fix: return check skip categories in adherence facts | — | haiku | 2 |
| 7.2 | shipwright | perf: read the skipped-steps list from bulk adherence facts | 7.1 | sonnet | 5 |
| 7.3 | shipwright | fix: allow a one-day skipped-steps range and page its CSV export | 7.2 | sonnet | 3 |

### Dependency Map

```
[START]
  ├─ 4.1 ─ 5.2 (scoring ready) ─┐
  ├─ 5.1 (runtime, released) ───┴─ 5.3
  ├─ 6.1
  └─ 7.1 ─ 7.2 ─ 7.3
```

`5.1@released` covers the new package exports; the release conductor owns the pin, and 5.3 runs on `chore/platform-release`. The changed surface is additive and only this repo's loop uses it, so no other consumer task is planned.

Not carried: "No agent instruction changes" is a scope limit, held by the line at the top of this pass.

### Breaking Change Safety

Every change is additive. 5.2 lands and deploys before any partial record is written (5.3 depends on it). Safe to deploy standalone: yes, for all eight tasks.
