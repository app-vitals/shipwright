<!-- shipwright: session=block-reasons repos=app-vitals/shipwright spec=0001 -->
# Block Reasons: Why Work Gets Blocked — Product Specification

**Date**: 2026-12-30
**Session**: block-reasons
**Repos**: app-vitals/shipwright
**Status**: Draft

## Overview

A block is information. Work usually blocks because the plan met something it did not expect, and
the reason says what to fix upstream. Shipwright already records when each block starts and ends,
but the reason is optional free text, and close to half of recorded blocks carry no named reason.
This spec makes the reason complete and countable, shows blocked work by category on the Quality
tab, and then makes a reason required on every block. The first four features are reporting only.
The fifth changes what agents are told and what the task store accepts, so it is kept separate
behind a switch.

## Problem Statement

Operators cannot answer "why does work get blocked" from the data today. Read at commit `9349e33`
and on one live deployment on 2026-12-30:

- **The reason is optional everywhere.** No task or PR write requires a reason or a code. A block
  with blank text is stored with code `none`.
- **No writer sends a code.** `reasonCode` is accepted by the task store, but nothing in the agent
  or the plugin sends it. Every code is guessed from the free text by a pattern table, and the
  twelve generic codes that have no pattern (`patch_no_progress`, `needs_decision`,
  `waiting_on_dependency`, `orphaned` and others) are never written. None of the 23 tasks at
  status `blocked` on the day of the read had a stored code.
- **Known writers fall through the table.** The patch no-progress block, the orphaned-PR block,
  the dev-task setup blocks (`missing_branch`, `plan_source_not_found:` and others), every
  autonomous plan-session block and the `needs-plan:` route match no pattern and are stored as
  `unclassified`.
- **The result:** in the last 30 days, 126 of 271 block episodes (46%) were `unclassified`, and
  they hold about 65% of all time spent blocked. In the last 7 days it was 13 of 74 (18%).
- **Waiting is reported as blocked.** The "what is blocked now" read returns any open task that
  waits on an earlier task or on a human step, with no reason and no block time, grouped under
  `(none)`. On the day of the read that was 83 of 106 listed tasks; only the other 23 were at
  status `blocked`. A plan whose tasks are simply queued behind one another looks blocked with no
  reason given.
- **Some blocks are never recorded.** A record created already blocked opens no episode, and
  neither does the PR side of a task gate block. A `needs-review:` task that a scan creates
  already blocked is missing from the episode data.
- **The end of an episode is unreliable.** A block set on an already merged PR is closed by the
  next unrelated write, and an unblock that lands on a merged task reads as ended by `merged`,
  not by a person.
- **Nothing is graphed.** The metrics dashboard reads no block data. The only views are two task
  store reads and an MCP tool.

## Users & Context

- **Operators and owners** who look at the Quality tab to decide what to fix upstream (the spec,
  the plan, a dev-task step, CI). They want block counts and time by category, and the list of
  reasons nobody has named yet.
- **Command authors** who own the plugin's block instructions and need to know which of their
  writers produce unnamed blocks.
- **Agents and assistants** that answer "what is blocked and why" through the MCP server. They
  need waiting told apart from blocked, so they do not report a queue as a problem.
- **Later specs** (auto-unblock, a rerun policy, block notices) that will act on these reasons.
  This spec takes no action on a block.

---

## Features

### Feature 1: Name the reasons that are written today

**Priority**: High
**Description**: Close the gaps in the reason table so every block text that a current writer
produces maps to a code, and group codes into a small set of categories. Task store only. No
instruction to any agent changes and no write is refused.

**User Stories**:
- As an operator, I want every known block text to map to a named reason, so that `unclassified`
  only holds reasons nobody anticipated.
- As an operator, I want reasons grouped into a few categories, so that I can see the shape of
  the problem before reading individual codes.

**Requirements**:
- Add pattern rows so these texts stop reading `unclassified`. Each row is matched before the
  looser substring rows it could collide with:

  | Text written today | Code | Resolver |
  |---|---|---|
  | starts `patch dispatch made no progress` | `patch_no_progress` (existing generic code) | either |
  | starts `orphaned --` | `orphaned` (existing generic code) | automation |
  | `missing_branch`, `missing_command`, `misrouted_needs_plan_session_not_dev_task` | `invalid_task` (existing generic code) | either |
  | starts `plan_source_not_found:` or `plan_session_autonomous_no_spec:` | `precondition_missing` (existing generic code) | either |
  | starts `plan_session_autonomous_hard_contradiction:` | `plan_contradiction` (new) | human |
  | starts `plan_session_methodology_` | `methodology_failed` (new) | either |
  | starts `needs-plan:` | `needs_plan` (new) | human |
  | dev-task non-retryable failure (`{METHOD} {endpoint} returned {status}`, `{script} failed: ...`) | `api_call_failed` (new) | either |
  | contains `Post-merge CI still pending`, `No GitHub Actions runs observed on the post-merge`, `No post-merge CI run appeared`, `Post-merge CI never triggered` | `post_merge_ci_pending` (new) | either |
  | contains `Deploy stage failed`, `Deploy stage cancelled`, `Post-merge deploy` | `post_merge_deploy_failed` (new) | human |

  The last two rows cover texts present on currently blocked records that no instruction in the
  repository writes any more. They are named so existing data reads correctly.
- The task store's own writers (the skip streak, the CI streak and the gate) already write texts
  the table matches. They are left as they are.
- **Categories.** Every code belongs to exactly one category, kept in the same module as the
  codes. Proposed set:

  | Category | Codes |
  |---|---|
  | `ci` | `main_red`, `external_ci`, `ci_flaky`, `ci_needs_human`, `ci_streak`, `ci_max_retries_exhausted`, `ci_fix_blocked` |
  | `post_merge` | `post_merge_ci_failed`, `post_merge_ci_pending`, `post_merge_deploy_failed` |
  | `review` | `review_disagreement`, `review_finding_fix_blocked`, `structurally_unfixable`, `withheld_for_privacy`, `quality_gate_failed`, `pattern_violations` |
  | `merge` | `squash_merge_failed`, `branch_protection`, `merge_conflict` |
  | `plan` (the plan no longer fits) | `requirements_not_met`, `invalid_task`, `precondition_missing`, `plan_contradiction`, `implementation_blocked` |
  | `decision` (a person has to decide) | `needs_review`, `needs_plan`, `needs_decision`, `contract_change_gate`, `policy_guard`, `access_required`, `human_in_progress` |
  | `no_progress` | `skip_spin`, `patch_no_progress` |
  | `adherence` | `gate` |
  | `tooling` | `pr_creation_failed`, `api_call_failed`, `methodology_failed` |
  | `housekeeping` | `superseded`, `orphaned` |
  | `dependency` | `waiting_on_dependency` |
  | `unnamed` | `unclassified`, `none`, and any code not in the table |

- **History is re-read, not rewritten.** An episode stored as `unclassified` is classified again
  on read from its stored raw text with the current table, so the new rows apply to the episodes
  already recorded. The stored code is not changed. The episode list, the summaries and the
  blocked-now read all use the same function.
- The episode list and summaries accept a `category` filter and return `category` on every row
  and group.

**Acceptance Criteria**:
- [ ] A unit test maps each new sample text to its code, and proves the existing 22 rows still map their samples to the same codes
- [ ] A unit test fails when any code in the pattern rows or the generic list has no category, or has more than one
- [ ] A content test reads every literal `blockedReason` text in `plugin-src/shipwright/` and the block texts in `agent/src/coding/`, and fails when one maps to `unclassified`
- [ ] An episode stored as `unclassified` whose text now matches a row is returned with the new code, its resolver and its category by the list and the summary, and its stored row is unchanged
- [ ] A skip-streak block, a CI-streak block and a gate block still classify as `skip_spin`, `ci_streak` and `gate`
- [ ] `GET /block-episodes?category=plan` returns only episodes whose code is in that category

**Technical Considerations**: `SEEDED_REASON_CODES` in `task-store/src/reason-code.ts` is the one
table; first match wins, so each new prefix row goes above the substring rows. The unit test pins
the table at 22 pattern rows and 12 generic codes and has to move with it. Promoting a generic
code to a pattern row keeps its name and resolver. The `Auto-blocked after` prefix already
separates `skip_spin` from `ci_streak`. The table matches by prefix and substring only, and the
dev-task non-retryable failure text has no fixed prefix, so that row needs either a new match
kind in the table or a fixed prefix in the instruction; the second is an instruction change and
would move that row to Feature 5. The repository is public with a private-terms check, so
samples and tests use made-up names.

**Source Map**:
- `app-vitals/shipwright`: `task-store/src/reason-code.ts` — new rows, new codes, the category table and a read-time classify function
- `app-vitals/shipwright`: `task-store/src/reason-code.unit.test.ts` — table counts and samples
- `app-vitals/shipwright`: `task-store/src/block-episode-service.ts` — classify on read, `category` on rows, groups and the filter
- `app-vitals/shipwright`: `task-store/src/blocked-summary-service.ts` — use the same classify function
- `app-vitals/shipwright`: `task-store/src/routes/block-episodes.ts`, `task-store/src/openapi-schemas.ts`, `task-store/openapi.json` — `category` filter and field
- `app-vitals/shipwright`: `task-store/src/reason-code-unblock.content.test.ts` — extend to the writer texts
- `app-vitals/shipwright`: `docs/task-store-dispatch-guards.md` — code and category tables (the code table there omits `withheld_for_privacy` today)

**Testing Strategy**: Layer: unit — the table, categories and classify function are pure. A content test covers the writer texts. Integration for classify-on-read against stored rows.

---

### Feature 2: Count every block, and tell waiting from blocked

**Priority**: High
**Description**: Record the blocks that open no episode today, and stop reporting a task that is
only waiting its turn as blocked with no reason.

**User Stories**:
- As an operator, I want every block to have an episode, so that counts by reason are complete.
- As an operator, I want a task that waits on an earlier task shown as waiting, with what it
  waits on, so that a queued plan does not read as nine unexplained blocks.

**Requirements**:
- An episode opens when a task is created already blocked (single create, bulk create and the
  plan write), with the reason and code from the create.
- An episode opens and closes for the PR record when a task gate blocks or clears the task's PR.
- A PR `PATCH` that sets `blocked` to true stamps `blockedAt` when it was not blocked before, as
  the task `PATCH` already does. As today, the value describes the latest block and is
  overwritten by the next one.
- **Blocked versus waiting.** Each item in the blocked-now read carries a `state`:
  - `blocked`: task status is `blocked`, or the PR record's `blocked` flag is true.
  - `waiting_on_dependency`: the task is open, not blocked, and has an unmet dependency. The item
    lists the ids and statuses it waits on.
  - `waiting_on_person`: the task is open, not blocked, and is a human step (`hitl`).
- Totals and groupings are reported separately for `blocked` and for `waiting`. A waiting item
  never appears under `(none)`. `(none)` then means a real block with blank text.
- Waiting is not recorded as a block episode. It is normal queueing and is reported only in the
  blocked-now read.
- A blocked PR record that is already merged is counted on its own line (`mergedStillFlagged`) in
  the totals, so open blocked work is not inflated by it. Its flag is not cleared.
- Task reads add a derived `blockState` (`blocked`, `waiting_on_dependency`, `waiting_on_person`
  or null) with the same meanings as above. The existing `state` field is unchanged: it reports
  dependency and `hitl` waits as `blocked`.
- The MCP `blocked_overview` tool returns the new item `state` and the split totals. The MCP
  `session_get` tool returns `blockState` on its task rows, read from `/tasks`. Both
  descriptions say that waiting is not blocked.

**Acceptance Criteria**:
- [ ] Creating a task with status `blocked` leaves one open episode with the create's reason and code; a bulk create of three blocked tasks leaves three
- [ ] A task gate block on a task with a PR leaves an open episode for the PR record, and one for the task when the gate sets it to `blocked` (the second consecutive miss)
- [ ] A gate pass closes the PR record's episode, and the task's episode stays open until the task is unblocked
- [ ] A PR `PATCH` to `blocked: true` sets `blockedAt`; a second `PATCH` while blocked leaves it unchanged
- [ ] A pending task with one unmet dependency is returned with state `waiting_on_dependency` and that dependency's id and status, is counted under `waiting`, and is absent from every `blocked` grouping
- [ ] A task at status `blocked` with blank reason text is counted under `blocked` with key `(none)`
- [ ] A merged PR record with `blocked` true is counted in `mergedStillFlagged` and not in the blocked PR total
- [ ] The MCP smoke test for `blocked_overview` asserts `state` on items and separate `blocked` and `waiting` totals
- [ ] The MCP smoke test for `session_get` asserts that a task with an unmet dependency has `blockState` `waiting_on_dependency`, not `blocked`

**Technical Considerations**: `TaskService.listBlocked` returns every open task with a
`blockedBy` entry, and `computeBlockedBy` already produces typed entries (`blocked`, `hitl`,
`dependency`), so `state` is derived from data the read already has. The episode recorder is one
after-commit callback (`fireTransition`); the create and gate paths have to call it. Episode
writes never fail the task or PR write. The task gate updates the task row only on a block, and a
pass clears only the PR record's `gate:` block. `session_get` reads `/sessions/:slug`, `/tasks`
and `/prs`, not the blocked-now read, so `blockState` is a derived `/tasks` field, computed in
`task-state.ts` and shared with the blocked-now read. The blocked-now read is cached
(`blocked-summary-cache.ts`), so the cache shape changes with the response.

**Source Map**:
- `app-vitals/shipwright`: `task-store/src/task-service.ts` — fire the transition on create, bulk create and the plan write; the gate's PR side
- `app-vitals/shipwright`: `task-store/src/pull-request-service.ts` — stamp `blockedAt` on a PATCH that blocks
- `app-vitals/shipwright`: `task-store/src/block-episode-recorder.ts`, `task-store/src/block-episode.ts` — open from a create (no before state)
- `app-vitals/shipwright`: `task-store/src/blocked-summary-service.ts`, `task-store/src/blocked-summary-cache.ts`, `task-store/src/routes/blocked-summary.ts` — `state`, split totals, `mergedStillFlagged`
- `app-vitals/shipwright`: `task-store/src/blocked-by.ts` — source of the waiting entries (read only)
- `app-vitals/shipwright`: `task-store/src/task-state.ts`, `task-store/src/task-service.ts`, `task-store/src/routes/tasks.ts` — derive `blockState` and serve it on task reads, including `?fields=`
- `app-vitals/shipwright`: `mcp-server/src/tools/blocked-overview.ts` — pass `state` and the split totals through
- `app-vitals/shipwright`: `mcp-server/src/tools/sessions.ts` — request `blockState` from `/tasks` and return it on task rows
- `app-vitals/shipwright`: `task-store/src/openapi-schemas.ts`, `task-store/openapi.json`, `docs/task-store-dispatch-guards.md`, `docs/mcp-tools.md`

**Testing Strategy**: Layer: integration — episodes and the blocked-now read are checked against real rows. Smoke for the route and MCP tool shapes.

---

### Feature 3: Episode timing and endings that can be trusted

**Priority**: Medium
**Description**: Fix the cases where an episode's end time or who ended it is wrong, so duration
and "who cleared it" can be reported.

**User Stories**:
- As an operator, I want to know whether a person or automation cleared each block, so that I can
  see how much blocked time waits on people.
- As an operator, I want a block set after merge to stay open until it is cleared, so that its
  duration is real.

**Requirements**:
- A terminal state closes an episode only on the write that moves the record into that state, or
  on a write that clears the block. A block set on a record that is already merged stays open
  through later unrelated writes.
- When an unblock clears a block, the episode ends as `human` even when the task returns to a
  terminal status such as `merged`.
- Each closed episode also stores the method and the actor of the closing write (`endedMethod`,
  `endedActor`), as new nullable columns. `endedBy` keeps its four values.
- A block that is entered with no reason text in the same write is recorded with code `none` and
  no text, even when the record still holds text from an earlier block.
- The episode summary adds a group by `endedBy`, next to reason code and resolver.

**Acceptance Criteria**:
- [ ] A PR record that is merged, then blocked, then written again without touching `blocked`, still has its episode open
- [ ] Unblocking a task blocked after merge closes its episode with `endedBy` `human` and `endedMethod` `unblock`
- [ ] A task merged while blocked closes its episode with `endedBy` `merged`, as today
- [ ] A task that was blocked with text, unblocked by a plain `PATCH`, then failed with no reason, opens an episode with code `none` and null text
- [ ] The summary returns counts and durations grouped by `endedBy`
- [ ] The two new columns are added by an additive migration with a migration integration test

**Technical Considerations**: `episodeAction` in `task-store/src/block-episode.ts` is a pure
function over the before and after states, so the rule change is unit-testable. The actor on an
agent's write is the agent id, so `human` is still only certain for the `unblock` method and for
an email actor; `endedMethod` and `endedActor` keep the raw facts for later. A task `PATCH` off
`blocked` clears the code but leaves the reason text on the record, which is why leftover text
has to be detected when the next episode opens.

**Source Map**:
- `app-vitals/shipwright`: `task-store/src/block-episode.ts`, `task-store/src/block-episode.unit.test.ts` — close rules
- `app-vitals/shipwright`: `task-store/src/block-episode-recorder.ts`, `task-store/src/block-episode-service.ts` — store method and actor, leftover-text rule, `endedBy` grouping
- `app-vitals/shipwright`: `task-store/prisma/schema.prisma` — two nullable columns on `BlockEpisode`
- `app-vitals/shipwright`: `task-store/src/openapi-schemas.ts`, `task-store/openapi.json`, `docs/task-store-dispatch-guards.md`

**Testing Strategy**: Layer: unit for the close rules (pure). Integration for the stored method and actor and the migration.

---

### Feature 4: Blocked work on the Quality tab

**Priority**: High
**Description**: A "Blocked work" section on the Quality tab: how much work blocked, and why, by
category. It reads Features 1 to 3 and adds no recording.

**User Stories**:
- As an owner, I want a graph of blocked work and its reasons by category, so that I can see
  where plans stop matching reality.
- As an operator, I want to open a category and see its reason codes with counts and time
  blocked, so that I can pick what to fix first.
- As a command author, I want the list of unnamed reason texts, so that I can name them.

**Requirements**:
- **Task store.** The episode summary adds a group by category and a `trend`: one bucket per
  week of the window, each with episodes started and time blocked per category. Weeks follow the
  reporting time zone already used by the metrics reads.
- **Metrics route.** `GET /metrics/quality/blocks` takes the same range, account and repo
  parameters as the other Quality routes and returns the headline, the category groups, the
  codes inside each category, the weekly trend and the top unnamed texts. It is authenticated
  only, returns `404` while the Quality tab is off, and is never served on the public dashboard,
  because raw reason text can hold private detail.
- **Section layout**, placed after Perfect PR:
  - Headline: blocks started in the range, open now, and the share with a named reason (for
    example `61/74 (82%) named`). Every ratio shows its numerator and denominator.
  - **Chart 1, blocked work over time:** blocks started per week, with the unnamed share drawn as
    a second series.
  - **Chart 2, why by category:** one horizontal bar per category, longest first, labelled with
    its count and its share. A control switches the measure between number of blocks and time
    blocked.
  - Category table: each category with blocks, open now, median and 90th-percentile duration and
    total time blocked. A category expands to its reason codes with the same columns and the
    expected resolver.
  - Unnamed reasons: the ten most frequent raw texts among `unclassified` episodes in the range,
    with digits and commit ids collapsed so near-identical texts count together.
  - A control filters the whole section to tasks, PR records or both. Both is the default.
  - Waiting tasks are not part of this section. A one-line count ("N tasks are waiting on an
    earlier task") links the reader to the blocked-now read's meaning.
- The charts follow the Perfect PR chart's rules: inline SVG, series told apart without colour,
  palette colours only, and a collapsible data table listing every plotted value.
- An empty range shows an empty state. A failed read shows "Blocked work: not available." with a
  Retry button and leaves the rest of the tab intact. The section loads as a staged section.
- **Export.** `GET /metrics/export/quality/blocks` returns one line per episode: subject kind and
  id, repo, category, code, resolver, start, end, duration, ended by and the raw reason text. It
  sits behind the same authentication as the other Quality exports.
- **MCP.** The `block-episodes` catalog entry lists category as a bucket and is marked graphed.

**Acceptance Criteria**:
- [ ] The task store summary returns, for fixture episodes, the expected count and total time per category and per week, with a week boundary taken in the reporting time zone
- [ ] `GET /metrics/quality/blocks` returns the headline with named over total, the category groups and the trend for a fixture range, and `404` when the Quality tab is off
- [ ] The route is covered by the route authentication sweep and is absent from the public app
- [ ] The dashboard page test finds the "Blocked work" section on the Quality tab, after Perfect PR, and not on the Operations tab or the public page
- [ ] The dashboard unit test renders both charts from a fixture model, with one bar per category in descending order and a data table listing every value
- [ ] Switching the measure to time blocked reorders the bars by total duration
- [ ] The unnamed-reasons list counts `patch dispatch made no progress at abc1234` and `... at def5678` as one text
- [ ] A failed read shows the not-available message with Retry and the other Quality sections still render
- [ ] The export returns one line per episode with the columns above

**Technical Considerations**: The metrics service reads the task store through
`metrics/src/lib/task-store-client.ts` and a provider method, as the Reviewers section does
(`reviewPassSummary`). The task store summary computes percentiles in process over the window's
rows, which is fine at today's volume (a few hundred episodes a month). The earlier recording
spec asked for the grouping to stay in one module so a dashboard could reuse it; the category and
trend groups belong in that module. The dashboard bundles its chart script locally and loads no
external script.

**Source Map**:
- `app-vitals/shipwright`: `task-store/src/block-episode-service.ts`, `task-store/src/routes/block-episodes.ts` — category group and weekly trend
- `app-vitals/shipwright`: `metrics/src/lib/task-store-client.ts`, `metrics/src/metrics-provider.ts`, `metrics/src/providers/task-store-provider.ts` — read the summary
- `app-vitals/shipwright`: `metrics/src/api.ts`, `metrics/src/schemas.ts`, `metrics/src/export-routes.ts` — the route, its schema and the export
- `app-vitals/shipwright`: `metrics/src/dashboard/dashboard-page.ts`, `metrics/src/dashboard/app.js`, `metrics/src/dashboard/styles.css` — the section and its charts
- `app-vitals/shipwright`: `mcp-server/src/catalog/entries.ts` — catalog entry
- `app-vitals/shipwright`: `docs/metrics-dashboard.md`, `docs/metrics-api.md`, `docs/metrics-api-responses.md`, `docs/mcp-tools.md`

**Testing Strategy**: Layer: integration for the task store summary (real rows, injected clock). Smoke for the metrics route contract and the auth sweep. Unit for the chart model and the text collapsing.

---

### Feature 5: A reason is required on every block

**Priority**: High, delivered last
**Description**: Make the why mandatory. Every write that blocks a task or a PR record must carry
reason text and a reason code. **This is the one feature that changes behaviour**: it changes the
instructions agents follow, and in its strict mode the task store refuses a block that has no
reason. It ships behind a switch so the owner decides when it turns strict.

**User Stories**:
- As an owner, I want no block without a why, so that every stop tells me something.
- As a command author, I want to see which writer blocked without a reason before anything is
  refused, so that I can fix the instruction first.

**Requirements**:
- **Instructions.** Every block instruction in the plugin sends `reasonCode` next to
  `blockedReason`, using a code from the table. This covers dev-task, dev-command, plan-session,
  patch, merge, the fix skills, the scan scripts that create blocked tasks, the task-store skill's
  block template and the patrol reopen script, which today re-blocks with no reason at all.
- **Free-form escape.** A writer with a reason the table does not cover sends code `other` with
  reason text of at least 20 characters. `other` is its own code in category `unnamed`, so it
  shows what to name next.
- **Switch.** `SHIPWRIGHT_BLOCK_REASON_REQUIRED` on the task store takes `off`, `report` or
  `enforce`. The default is `report`.
  - `report`: every block is accepted as today. Each episode stores how its reason arrived
    (`reasonSource`: `sent` when the writer sent a code, `parsed` when the code came from the
    text, `missing` when the text was blank or matched nothing) and the writing method.
  - `enforce`: a write that would block with blank reason text, or with no code and text that
    matches nothing, is refused with `422` and a body that lists the valid codes and the `other`
    rule. Nothing is written. The task store's own writers always comply.
  - `off`: no `reasonSource` is stored and nothing is refused.
- The Blocked work section shows the share of blocks whose reason was `sent`, `parsed` and
  `missing`, and the `missing` count by writing method.
- A refused write never leaves a record half blocked: status, flag, reason and code are written
  together or not at all.
- The `unblock` command's table is generated from the same code table, so it cannot drift.

**Acceptance Criteria**:
- [ ] A content test fails when a block instruction in `plugin-src/shipwright/` or a block write in `plugins/shipwright/scripts/` sets a block without a `reasonCode`
- [ ] In `report` mode a block with blank text is accepted and its episode has `reasonSource` `missing`; a block with a sent code has `sent`; a block whose text matches a pattern has `parsed`
- [ ] In `enforce` mode, `PATCH /tasks/:id` to `blocked` with no reason returns `422`, lists the valid codes, and leaves the task's status unchanged
- [ ] In `enforce` mode, `POST /tasks/:id/fail`, `POST /tasks` with status `blocked`, a bulk create and `PATCH /prs/:id` with `blocked: true` are each refused without a reason and accepted with one
- [ ] In `enforce` mode a skip-streak block, a CI-streak block and a gate block still succeed
- [ ] Code `other` with 19 characters of text is refused in `enforce` mode and accepted with 20
- [ ] With the switch unset the task store behaves as `report`
- [ ] The Quality route returns the `sent`, `parsed` and `missing` counts and `missing` by method
- [ ] A content test proves the `unblock` table matches the code table

**Technical Considerations**: This reverses a constraint of the earlier recording spec ("Older
plugins keep working. Every new request field is optional"), and a smoke test asserts that
`reasonCode` stays optional. `report` keeps that promise; `enforce` breaks it on purpose, so a
deployment turns it on only after every agent runs a plugin version that sends codes. Writers are
agents following markdown, so an instruction change is a change in agent behaviour even in
`report` mode: it adds one field to each block write and changes no decision about when to
block. In `enforce` mode an agent whose block is refused must send it again with a reason; the
instructions say so, and if it does not, the existing skip streak still blocks the item (with
`skip_spin`), so nothing loops forever. Plugin markdown is authored in `plugin-src/shipwright/`
and generated into `plugins/shipwright/`. The switch follows the dispatch gate's
`off | report | enforce` pattern and is passed through the chart values.

**Source Map**:
- `app-vitals/shipwright`: `plugin-src/shipwright/skills/dev-task/SKILL.md`, `plugin-src/shipwright/skills/dev-command/SKILL.md`, `plugin-src/shipwright/skills/plan-session/SKILL.md`, `plugin-src/shipwright/skills/merge/SKILL.md`, `plugin-src/shipwright/skills/error-fix/SKILL.md` and the other fix skills, `plugin-src/shipwright/skills/task-store/SKILL.md`, `plugin-src/shipwright/skills/unblock/SKILL.md` — send a code with every block
- `app-vitals/shipwright`: `plugin-src/shipwright/references/dev-task/task-lifecycle.md`, `worktree-recovery.md`, `non-retryable-failures.md`, `push-and-ci.md`, `implementation-dispatch.md`; `plugin-src/shipwright/references/patch/guards-ci.md`, `lane-shared.md`, `guards-escalation.md`; `plugin-src/shipwright/references/merge/merge-and-post.md`
- `app-vitals/shipwright`: `plugins/shipwright/scripts/patrol-close.ts` and the scan scripts that create `needs-review:` tasks — send a code
- `app-vitals/shipwright`: `agent/src/coding/patch-outcome-check.ts`, `agent/src/coding/check-helpers.ts`, `agent/src/coding/pr-state-reconciler.ts` — send `patch_no_progress` and `orphaned`
- `app-vitals/shipwright`: `task-store/src/routes/reason-code-field.ts`, `task-store/src/task-service.ts`, `task-store/src/pull-request-service.ts`, `task-store/src/routes/tasks.ts`, `task-store/src/routes/prs.ts` — the switch and the refusal
- `app-vitals/shipwright`: `task-store/prisma/schema.prisma` — `reasonSource` and the writing method on `BlockEpisode`
- `app-vitals/shipwright`: `task-store/src/reason-code-field.smoke.test.ts`, `task-store/src/reason-code-unblock.content.test.ts` — update
- `app-vitals/shipwright`: `charts/shipwright/values.yaml`, `plugins/shipwright/CLAUDE.md` ("Single Blocking Mechanism"), `docs/task-store-dispatch-guards.md`

**Testing Strategy**: Layer: integration — the refusal and `reasonSource` are checked on real writes in each mode. Content tests cover the instructions and the `unblock` table. Smoke for the `422` body.

---

## Technical Constraints

- **Features 1 to 4 change no decision and refuse no write.** They add classification, episodes,
  fields and a dashboard section. No agent instruction changes in them.
- **Feature 5 is the only behaviour change** and is isolated behind
  `SHIPWRIGHT_BLOCK_REASON_REQUIRED`. Its default mode refuses nothing.
- **Additive schema changes only**: new nullable columns, each with a migration integration test.
  Stored codes and reason text are never rewritten.
- **Recording never blocks the work.** A failed episode write logs a warning; the task or PR
  write proceeds.
- **No action on a block.** Nothing here unblocks, retries, notifies or re-runs.
- **Repo-agnostic and public.** Codes, categories and tests contain no repo-specific or private
  names. Raw reason text stays behind authentication and off the public dashboard.
- **One table.** Codes, resolvers and categories live in one module; the docs table and the
  `unblock` table are checked against it.
- The task-store OpenAPI document and the generated MCP tool reference are regenerated with each
  route or schema change. Docs that pass the line-count threshold are split.
- Test isolation rules apply: time through an injected clock, no module mocks, no global
  overrides.

## Scope

**In Scope**:
- Naming the block reasons written today, and grouping codes into categories.
- Episodes for blocks that are not recorded today, and a clear split between blocked and waiting.
- Correct episode endings and who ended them.
- A Blocked work section on the Quality tab with two charts, tables and an export.
- A required reason on every block, behind a switch.

**Out of Scope**:
- Auto-unblock, re-checking a block's cause, a rerun policy or any other action on a block.
- Notices when something blocks.
- Changing when a command decides to block, or the post-merge CI watch.
- Clearing the `blocked` flag left on merged PR records.
- Recording dependency waits as episodes, or measuring time spent waiting.
- The public dashboard.
- Backfill for blocks older than the episode table.
- Linking a block to the spec, plan or task step that caused it. That needs the category data
  first and belongs to a later spec.

## Priorities & Sequence

1. Feature 1, then Feature 2. Feature 3 can run alongside them.
2. Feature 4 needs the categories from Feature 1 and the split from Feature 2. It reads the
   `endedBy` group from Feature 3 when present.
3. Feature 5 comes last, in `report` mode. Turning it to `enforce` is a configuration change the
   owner makes after the Blocked work section shows `missing` at zero for the plugin's writers.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| Name the reasons that are written today | unit | The table, categories and classify function are pure; a content test checks the writer texts |
| Count every block, and tell waiting from blocked | integration | Episodes and the blocked-now read are checked against real rows |
| Episode timing and endings that can be trusted | unit | The close rules are a pure function; integration for the stored columns |
| Blocked work on the Quality tab | integration | The summary reads real rows; smoke covers the route contract and auth |
| A reason is required on every block | integration | Refusal and `reasonSource` are checked on real writes in each mode |

## Resolved Decisions

Every item below is a default proposed from the request and the code. None has been confirmed by
the owner, and each can be changed before plan-session.

- **Reporting first, the mandatory reason last and switched**: Features 1 to 4 are reporting only; Feature 5 defaults to `report`. — Rationale: the owner's standing rule is that reporting is completed before behaviour changes, and the mandatory reason is the one part that changes behaviour. _(Can be revisited before plan-session.)_
- **What "mandatory" means in strict mode**: the write is refused with `422`. — Rationale: accepting the block and tagging it `missing` is what `report` mode already does; a requirement that never refuses is not mandatory. _(Can be revisited: the alternative is to never refuse and only report.)_
- **Tasks and PR records both count**: the section shows both by default, with a filter. — Rationale: patch, merge and review block the PR record, not the task, so tasks alone would hide most blocks (201 PR records against 106 tasks listed on the day of the read). _(Can be revisited.)_
- **Waiting is not blocked**: a task that waits on an earlier task or a human step is shown as waiting and gets no episode. — Rationale: queueing is how a plan runs; counting it as a block with no reason is what made a healthy plan look stuck. _(Can be revisited.)_
- **Old episodes are re-read, not rewritten**: `unclassified` episodes are classified on read from their stored text. — Rationale: the new rows then apply to a month of history with no data migration and nothing lost. _(Can be revisited.)_
- **Category set**: the twelve categories in Feature 1. — Rationale: they follow where in the pipeline the stop happens, and `plan` isolates the "plan no longer fits" blocks the owner wants to study. _(Can be revisited.)_
- **Charts**: a weekly line of blocks started, and horizontal bars by category. — Rationale: bars with direct labels read without colour, which the Quality tab's chart rules require; a stacked chart of twelve categories would not. _(Can be revisited.)_
- **Signed-in Quality tab only**: nothing on the public dashboard. — Rationale: reason text can carry private detail and the repository's public page shows no other operator-only section.
- **Session name**: `block-reasons`. — Rationale: short, and distinct from the existing `blocked-hygiene`, `pipeline-friction` and `unblock-unify` sessions. _(Can be revisited.)_

## Success Criteria

- The share of block episodes with a named reason is shown on the Quality tab, and for the
  writers in this repository it is 100%: no text they write maps to `unclassified`.
- A plan whose tasks are queued behind one another shows those tasks as waiting, with what they
  wait on, and none of them as blocked.
- Every block has an episode with a start, an end, a category and who ended it.
- An owner can open the Quality tab and read, for any range, how much work blocked, the split by
  category, the time blocked per category and the reasons still unnamed.
- With the switch at `enforce`, no task or PR record can become blocked without reason text and a
  code.
