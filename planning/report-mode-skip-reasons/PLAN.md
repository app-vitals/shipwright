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
