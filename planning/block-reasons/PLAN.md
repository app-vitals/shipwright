# Block Reasons: Plan

Session `block-reasons`, repo `app-vitals/shipwright`, spec 1 (`PRODUCT-SPEC.md`, approved with its Resolved Decisions). Planned at `4be6a7008`.

## Design

- **One table (F1).** `task-store/src/reason-code.ts` gets the new rows, the category table and one read-time classify function. Episode list, summaries and blocked-now all use it.
- **Blocked versus waiting (F2).** `state` is derived from the `blockedBy` entries the read already computes. Task reads serve the same value as a new `blockState` field, which `session_get` reads; the existing `state` field is unchanged. Creates and gate writes call the existing `fireTransition` recorder.
- **Endings (F3).** Rule change in the pure `episodeAction`, plus two nullable columns.
- **Dashboard (F4).** Category and trend groups in `block-episode-service.ts`; metrics route, export and a staged section like Perfect PR.
- **Required reason (F5).** `SHIPWRIGHT_BLOCK_REASON_REQUIRED` defaults to `report`. The `enforce` path is built and tested but not turned on anywhere.

## Gaps between the spec and the code

1. **Writers the spec's table misses** (they would stay `unclassified`, against the 100% success criterion):
   - `plan_session_account_unclear`, `plan_session_invalid_session_slug` (plan-session, named in prose, so a literal `blockedReason` scan misses them). Proposed: `precondition_missing`.
   - `repo {repo} was removed from the agent's repos` and `... because its bound GitHub user lost push access`, written by `admin/src/coding/reconcile-open-work.ts` with text from `@app-vitals/agent-admin`. Proposed: `access_required`.
2. `admin/src/coding/reconcile-open-work.ts` is also missing from Feature 5's source map. It must send a code, or `enforce` would refuse its writes.

## Decision Log

- Non-retryable failure text has no fixed prefix: add a regex match kind to the table, so no instruction changes before Feature 5.
- A task both waiting on a dependency and `hitl`: `state` is `waiting_on_dependency`.
- `totals.tasks` / `totals.prs` count blocked only; `totals.waiting` and `mergedStillFlagged` are added fields. The numbers drop; the only in-repo consumer is `mcp-server`.
- Leftover reason text: the transition passes whether the write set `blockedReason`. Comparing before and after would misread a re-block with identical text.
- Read-time classification also applies to the `reasonCode`, `resolver` and `category` filters, not only to returned rows.
- The tasks/PRs control on the dashboard needs a `subjectKind` filter on the summary.

## Tasks

All: repo `app-vitals/shipwright`, priority medium, no HITL.

### block-reasons-1.1: feat: name today's block reasons and group codes into categories
Layer Shared. 6h. Complexity 3 (sonnet). Depends: none. Branch `feat/block-reasons-1-1-name-block-reasons`.
- Every row in the spec table plus the rows in Gap 1 map a sample to its code; the existing 22 rows are unchanged.
- A unit test fails when a code has no category or more than one.
- A content test scans block texts in `plugin-src/shipwright/` (including the prose-named ones), `agent/src/coding/` and the platform repo-removal reasons, and fails on `unclassified`.
- `skip_spin`, `ci_streak` and `gate` texts classify as before.
- New rows set `inUnblock: false`, so no instruction changes here; 5.3 generates the `unblock` table.
- Code and category tables in `docs/task-store-dispatch-guards.md`, including `withheld_for_privacy`.
- Tests: unit and content added or updated; pinned table counts move; none retired.

### block-reasons-1.2: feat: re-read unclassified episodes and filter by category
Layer API. 5h. Complexity 3 (sonnet). Depends: 1.1. Branch `feat/block-reasons-1-2-reread-unclassified-episodes`.
- A stored `unclassified` episode whose text now matches is returned with new code, resolver and category by list, summary and blocked-now; the row is unchanged.
- `category`, `reasonCode` and `resolver` filters, totals and cursor paging agree with the re-read values.
- `GET /block-episodes?category=plan` returns only that category; OpenAPI regenerated.
- Tests: integration added; none retired.

### block-reasons-2.1: feat: record an episode for every block
Layer API. 5h. Complexity 3 (sonnet). Depends: none. Branch `feat/block-reasons-2-1-record-every-block`.
- Single create, bulk create (three blocked leaves three) and plan write open an episode with the create's reason and code.
- A task gate block opens a PR episode, and a task episode when it sets the task to `blocked` (second consecutive miss); a pass closes the PR episode, and the task episode stays open until the task is unblocked.
- A PR `PATCH` to `blocked: true` sets `blockedAt`; a second leaves it unchanged.
- A failed episode write never fails the task or PR write.
- Tests: integration added; none retired.

### block-reasons-2.2: feat: report waiting separately from blocked
Layer API. 7h. Complexity 4 (sonnet). Depends: 1.2. Branch `feat/block-reasons-2-2-report-waiting-separately`.
- Items carry `state`; a pending task with an unmet dependency lists its id and status, counts under `waiting`, and appears in no blocked grouping.
- Blank-text `blocked` task counts under `(none)`; merged blocked PR counts only in `mergedStillFlagged`.
- Task reads add a derived `blockState` (`blocked`, `waiting_on_dependency`, `waiting_on_person` or null), also selectable with `?fields=`; the existing `state` is unchanged.
- MCP `blocked_overview` passes item `state` and the split totals through; `session_get` requests `blockState` from `/tasks` and returns it on task rows; both say waiting is not blocked.
- Tests: integration plus route and MCP smoke; update assertions that count waiting as blocked.

### block-reasons-3.1: fix: keep block episodes open and record who ended them
Layer Database. 7h. Complexity 4 (sonnet). Depends: 1.2, 2.1. Branch `feat/block-reasons-3-1-keep-block-episodes`.
- A PR merged, then blocked, then written again keeps its episode open.
- Unblock after merge ends `human` / `unblock`; merge while blocked ends `merged`.
- A re-block with no reason records `none` and null text.
- Summary groups by `endedBy`; `endedMethod` and `endedActor` added by an additive migration with a migration integration test.
- Tests: unit (close rules) and integration added; replace unit cases that assert the old terminal rule.

### block-reasons-4.1: feat: summarise blocks by category and week
Layer API. 5h. Complexity 3 (sonnet). Depends: 1.2, 3.1. Branch `feat/block-reasons-4-1-summarise-blocks-by`.
- Category groups and weekly `trend` (count and time blocked per category) for fixtures, week boundary in the reporting time zone, injected clock.
- Summary accepts `subjectKind`; OpenAPI regenerated.
- Tests: integration added; none retired.

### block-reasons-4.2: feat: add the blocked-work metrics route and export
Layer API. 7h. Complexity 4 (sonnet). Depends: 2.2, 4.1. Branch `feat/block-reasons-4-2-blocked-work-route`.
- `GET /metrics/quality/blocks` returns headline (named over total, open now), categories, codes, trend, top ten unnamed texts and waiting count; `404` when Quality is off.
- Digits and commit ids collapse (`... at abc1234` and `... at def5678` count as one).
- Covered by the auth sweep; absent from the public app.
- `GET /metrics/export/quality/blocks` returns one line per episode with the spec's columns.
- Tests: smoke and unit added; none retired.

### block-reasons-4.3: feat: show blocked work on the Quality tab
Layer Frontend. 8h. Complexity 4 (sonnet). Depends: 4.2. Branch `feat/block-reasons-4-3-blocked-work-section`.
- Section after Perfect PR only; both charts as inline SVG with data tables, readable without colour.
- Category bars descending; time measure reorders them; categories expand to codes; tasks/PRs/both filter; waiting line.
- Empty state; failed read shows "Blocked work: not available." with Retry while other sections render.
- MCP catalog `block-episodes` lists category and is marked graphed.
- Tests: unit chart model and page test added; none retired.

### block-reasons-5.1: feat: record how each block reason arrived
Layer Database. 6h. Complexity 4 (sonnet). Depends: 4.3. Branch `feat/block-reasons-5-1-record-reason-source`.
- `SHIPWRIGHT_BLOCK_REASON_REQUIRED` takes `off`, `report`, `enforce`; unset is `report`; passed through chart values.
- `report` stores `reasonSource` (`sent`, `parsed`, `missing`) and the writing method; `off` stores none; nothing is refused.
- Additive migration with a migration integration test.
- Tests: integration added; none retired.

### block-reasons-5.2: feat: send a reason code with every block from code
Layer Background. 5h. Complexity 3 (sonnet). Depends: 5.1. Branch `feat/block-reasons-5-2-code-writers-send`.
- `agent/src/coding` writers, `admin/src/coding/reconcile-open-work.ts`, `patrol-close.ts` (reason and code) and the scan scripts send `reasonCode`.
- A content test fails when a script block write has none.
- Tests: unit and content updated; none retired.

### block-reasons-5.3: feat: send a reason code from every block instruction
Layer CLI. 7h. Complexity 4 (sonnet). Depends: 5.1. Branch `feat/block-reasons-5-3-instructions-send-code`.
- Every block instruction in `plugin-src/shipwright/` sends `reasonCode`, with `other` plus 20 characters as the escape; `other` is in `unnamed`. Generated output updated.
- A content test fails on an instruction without a code. No decision about when to block changes.
- The `unblock` table is generated from the code table, with a test that they match.
- `plugins/shipwright/CLAUDE.md` "Single Blocking Mechanism" updated.
- Tests: content added and updated; the hand-edit sync test is replaced by the generated-table check.

### block-reasons-5.4: feat: refuse blocks without a reason in enforce mode
Layer API. 6h. Complexity 4 (sonnet). Depends: 5.2, 5.3. Branch `feat/block-reasons-5-4-enforce-mode-refusal`.
- `enforce` returns `422` with valid codes and the `other` rule for task PATCH, fail, create, bulk and PR PATCH; nothing is written.
- Skip-streak, CI-streak and gate blocks still succeed; `other` is refused at 19 characters, accepted at 20.
- The default stays `report`; no deployment config sets `enforce`.
- Tests: integration and smoke added; `reasonCode` stays optional outside `enforce`.

### block-reasons-5.5: feat: show how block reasons arrived on the Quality tab
Layer Frontend. 5h. Complexity 3 (sonnet). Depends: 5.1, 4.3. Branch `feat/block-reasons-5-5-show-reason-source`.
- Route and section show `sent`, `parsed`, `missing` shares with numerator and denominator, and `missing` by method.
- Tests: integration, smoke and unit added; none retired.

## Repo pattern rules (add to matching tasks)

- `handler-layering` (1.2, 4.1, 4.2): routes and metrics handlers call services, no data client imports. Canonical home: `services/`.
- `read-service-scope-required` (2.2, 4.2): a declared `scope` argument is required. Canonical home: `task-store/src/account-scope.ts`.
- `mcp-tools-no-filter-or-page` (2.2): MCP tools do not filter or page API results.
- `task-state-classify-single-home` (2.2): import `classifyTaskState`. Canonical home: `task-store/src/task-state.ts`.

## Dependency map

```
1.1 ─ 1.2 ─┬─ 2.2 ──────────┐
2.1 ───────┴─ 3.1 ─ 4.1 ─ 4.2 ─ 4.3 ─ 5.1 ─┬─ 5.2 ─┐
(3.1 needs 1.2 and 2.1)                     ├─ 5.3 ─┴─ 5.4
                                            └─ 5.5
```

## Breaking change safety

1.x to 4.x and 5.1 to 5.3 are additive and safe to deploy standalone (2.2 changes what the totals count, as above). 5.4 refuses writes only when a deployment sets `enforce`.

## Not carried

- Switching to `enforce`: the owner's configuration change, after `missing` reads zero.

## Change 2027-01-01: report only

Owner decision after queueing: nothing is refused, blocked or enforced. This overrides the text above and the spec wherever they describe `enforce`.

- `block-reasons-5.4` (enforce-mode refusal) is cancelled. No other task depended on it.
- `SHIPWRIGHT_BLOCK_REASON_REQUIRED` takes `off` or `report` only (5.1). No `422` refusal is built.
- 5.3 instructions carry no resend-if-refused step.
- Spec Feature 5 acceptance criteria for `enforce` (the `422` cases and the 19/20 character limit) are not carried. The success criterion that assumes `enforce` is not carried either.
