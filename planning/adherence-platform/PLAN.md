# Plan: Command Adherence Platform

Session: `adherence-platform` · Home repo: `app-vitals/shipwright` · Target repos: `app-vitals/shipwright`, `app-vitals/agent`

Source: `planning/adherence-platform/PRODUCT-SPEC.md` (spec 1), planned with Dan 2026-12-10.

## Approach

Generalize the `dev-task-adherence` measurement mechanism into a typed "command adherence"
schema that can eventually cover every loop phase, migrate `dev-task`/`patch`/`review` onto it,
document the architectural principle that keeps `loop-orchestrator.ts` from accumulating
phase-specific business logic, and extend review's own adherence capture down to the posted
comment and per-reviewer-type dispatch level — including the per-dispatch model, which requires
a small cross-repo change in `app-vitals/agent`.

## Design Notes (decisions reached during this planning pass)

- **Phase-first principle, not a narrow "gate" doc.** The architectural guardrail this session
  documents is general — new business logic defaults to phase-owned code and is only promoted
  into the shared `loop-orchestrator.ts` once proven useful across 2+ phases — not a
  dispatch-gate-specific rule. The required-dispatch gate's own split (generic evaluation hook
  vs. phase-owned miss-handling, from `review-dispatch-gate`'s still-unbuilt `-3.4`/`-4.3` tasks)
  is the worked example inside that principle, not the principle itself.
- **No task to amend or audit `review-dispatch-gate-3.4`.** It flipped from `pending` to
  `in_progress` mid-session — per policy, an in-progress task is never touched. `-4.3` was still
  `pending` and was amended directly (PATCH, not a task here) to require the new principle before
  it's built. Dan will review `-3.4`'s PR himself once it lands; no task-store task tracks this.
- **`app-vitals/agent` is a real second target repo, not an afterthought.** The per-dispatch
  `model` needed for Feature 3 can only be captured where the live Claude stream is actually read
  (`RunTelemetryAccumulator` in `runtime/run-telemetry.ts`, `app-vitals/agent`), and persisted via
  a new column on `AgentCronRunSkillUsage` (same repo's Prisma schema). The adherence *report*
  stays entirely in `app-vitals/shipwright`'s `admin/src/coding/dev-task-adherence.ts` — only the
  upstream capture is cross-repo.
- **"Result" (finding count) needs no new telemetry.** Unlike `model`, finding counts are already
  visible in the posted PR review (inline comments, review state) via existing task-store/GitHub
  data — Feature 3 reads that directly rather than teaching `agent-runtime` anything
  review-specific. Keeps the generic telemetry layer generic, same principle as above.
- **Dependency gate is `@released`, not `@deployed`.** `app-vitals/agent` publishes
  `@app-vitals/agent-runtime` as a versioned package — its lifecycle terminal state is "released"
  (published), not "deployed" (that's the running agent service, a different thing). Per Dan,
  override of this plan's own verification attempt, which found no task in that repo with
  `releasedAt` populated in the task store — noted, not blocking.
- **DTA-3.1/DTA-10.8 closure and the `-4.3` amendment are already done**, directly via the task
  store, before this plan was written — not tasks in this queue.

## Tasks

| ID | Title | Repo | Depends on | Hours | Complexity | Model |
|---|---|---|---|---|---|---|
| adherence-platform-1.1 | docs: add phase-first, promote-when-proven principle to Design Constitution | app-vitals/shipwright | — | 2 | 2 | haiku |
| adherence-platform-2.1 | feat: generalize required-steps schema with typed proof kinds, rename to command adherence | app-vitals/shipwright | — | 5 | 4 | sonnet |
| adherence-platform-3.1 | feat: capture per-dispatch model in run-telemetry and persist it | app-vitals/agent | — | 4 | 5 | opus |
| adherence-platform-3.2 | chore: bump @app-vitals/agent-runtime to consume per-dispatch model telemetry | app-vitals/shipwright | 3.1@released | 1 | 2 | haiku |
| adherence-platform-3.3 | feat: score per-configured-reviewer-type dispatch adherence for review | app-vitals/shipwright | 2.1 | 4 | 3 | sonnet |
| adherence-platform-3.4 | feat: add posted-comment adherence checks and a report table for review | app-vitals/shipwright | 3.2, 3.3 | 6 | 4 | sonnet |

### adherence-platform-1.1

**Description**: Add a new section to `plugins/shipwright/CLAUDE.md`'s Design Constitution,
placed after the existing "Candidate Selection Contract" section: new business logic defaults to
living in phase-owned code (phase commands, `check-*.ts` candidate providers, or a dedicated
phase-owned module) — not the shared `loop-orchestrator.ts`. Logic is only promoted into
`loop-orchestrator.ts` once it is proven useful across two or more phases — a generic,
phase-agnostic capability, not a phase-specific decision. Use the required-dispatch gate's split
as the worked example: the generic post-run evaluation hook (telemetry → pass/miss/exempt) is a
legitimate shared capability since every gated phase needs the same evaluation; but deciding what
a miss means and what to do about it (dismiss a review, hold a PR, mark blocked) is phase-specific
and stays in `check-review.ts`/`check-merge.ts` or a dedicated phase-owned reaction module, never
written inline into `loop-orchestrator.ts`.

**Acceptance Criteria**:
- [ ] `plugins/shipwright/CLAUDE.md` has a new section after "Candidate Selection Contract"
  stating: logic defaults to phase-owned code; promotion into `loop-orchestrator.ts` requires
  proof of use across 2+ phases.
- [ ] The section includes the required-dispatch gate split (generic evaluation hook vs.
  phase-owned miss-handling) as a worked example.
- [ ] Test decision: docs-only change, no test layer — reviewed for clarity and consistency with
  the existing Design Constitution's tone; no existing tests retired.

**Source Map**: `plugins/shipwright/CLAUDE.md`
**Safe to deploy standalone**: yes (docs only).

### adherence-platform-2.1

**Description**: Add a typed `proofKind` field (`"dispatch" | "apiCall" | "taskStoreState" |
"unmeasured"`) to the required-steps schema (the `RequiredStep` type and
`dev-task.json`/`patch.json`/`review.json`) alongside the existing `proofOfRunning`/`measurable`
fields, so phases whose steps aren't subagent dispatches (future: `merge`, `plan`, `command`) can
be expressed without changing the shape again. Migrate `dev-task`/`patch`/`review`'s existing
required-steps data onto the new field (`proofKind: "dispatch"` for dispatch-proven steps,
`"unmeasured"` for the ones currently `measurable: false`). Do not add required-steps files for
`merge`/`plan`/`command` in this task — only prove the schema accepts a non-dispatch-shaped step
via a unit test fixture. Rename the forward-facing system name from "dev-task adherence" to
"command adherence" in exported constants/disclaimers/doc comments in
`admin/src/coding/dev-task-adherence.ts` (`AdherenceCommand`, `ADHERENCE_COMMANDS`,
`ADHERENCE_DISCLAIMER` and surrounding comments) — do not rename historical `DTA-*` task IDs or
the `dev-task-adherence` session slug anywhere. Add a disambiguation code comment next to
`AdherenceCommand`/`ADHERENCE_COMMANDS` noting that "command adherence" (this system) and the
`command` `LoopPhase` value (`dev-command`) are unrelated despite the shared word. Keep
`agent/src/coding/dispatch-gate.ts`'s consumed fields (`stepNumber`, `mandatory`, `measurable`,
`proofOfRunning`) valid under the new schema — it is a second, already-merged consumer of these
exact files and is not itself touched by this task.

**Acceptance Criteria**:
- [ ] `RequiredStep` (or equivalent) includes a `proofKind` field; `dev-task.json`, `patch.json`,
  `review.json` are migrated to populate it (unit test).
- [ ] A unit test fixture proves the schema accepts a non-dispatch-shaped step (e.g.
  `proofKind: "taskStoreState"`) without any required-steps file existing yet for
  `merge`/`plan`/`command`.
- [ ] `bun test agent/src/coding/dispatch-gate.unit.test.ts` passes unmodified against the
  migrated JSON files.
- [ ] A disambiguation comment exists adjacent to `AdherenceCommand`/`ADHERENCE_COMMANDS` in
  `dev-task-adherence.ts`.
- [ ] Test decision: unit tests only (pure schema/typing, fixture data, no I/O) — extend
  `admin/src/coding/dev-task-adherence.unit.test.ts` with cases for the new `proofKind` field and
  the non-dispatch fixture; no existing tests retired, `dispatch-gate.unit.test.ts` re-run as a
  regression check rather than modified.

**Source Map**:
- `admin/src/coding/dev-task-adherence.ts` — `AdherenceCommand`, `COMMAND_STEPS`, required-steps
  constants
- `plugins/shipwright/references/required-steps/dev-task.json`, `patch.json`, `review.json`
- `agent/src/coding/dispatch-gate.ts` — second consumer, verified compatible, not modified
- `admin/src/coding/dev-task-adherence.unit.test.ts`

**Safe to deploy standalone**: yes (additive field; no rename/removal of existing fields).

### adherence-platform-3.1 (repo: app-vitals/agent)

**Description**: Extend `RunTelemetryAccumulator.observeContent()` in `runtime/run-telemetry.ts`
to also read the `model` field from an Agent/Task tool_use block's input (alongside the existing
`subagent_type` read) and store it on that bucket's `SkillUsageRow`. Add a nullable `model` column
to `AgentCronRunSkillUsage` via a new Prisma migration (`admin/prisma/schema/schema.prisma`) and
update the ingestion path that persists `skillUsage` entries from `PatchAgentCronRunInput` so the
new field is written through. This is additive only — no existing column is renamed or removed,
and the new column is nullable, so no backfill is required.

**Acceptance Criteria**:
- [ ] `observeContent()` populates `model` on the bucket for an Agent/Task tool_use block that
  carries one; a block with no `model` field leaves it `null` (unit test).
- [ ] `AgentCronRunSkillUsage` has a new nullable `model String?` column (migration applied).
- [ ] A run report carrying `skillUsage[].model` persists it on the corresponding row
  (integration test against the ingestion route).
- [ ] Test decision: unit test for the accumulator's new field extraction; integration test for
  the ingestion/persistence path (real migration applied in this repo's existing test DB setup);
  no existing tests retired — pure field addition.

**Source Map**: `runtime/run-telemetry.ts`, `admin/prisma/schema/schema.prisma`, the
`AgentCronRun`/`skillUsage` ingestion route.
**Safe to deploy standalone**: yes (new nullable column, no breaking change).

### adherence-platform-3.2

**Description**: Bump the `@app-vitals/agent-runtime` dependency version in `agent/package.json`,
the root `package.json`, and `plugins/shipwright/package.json` to the release that includes
`adherence-platform-3.1`'s `model` field, once that release is published. No code changes beyond
the version bump are required by this task; `adherence-platform-3.3`/`3.4` consume the new field.

**Acceptance Criteria**:
- [ ] `agent/package.json`, `package.json`, and `plugins/shipwright/package.json` all pin the same
  new `@app-vitals/agent-runtime` version that includes the `model` field.
- [ ] `bun install` resolves cleanly with the bumped version; existing `agent/src` tests pass
  unmodified against the new package version.
- [ ] Test decision: no new tests — dependency version bump; existing suite is the regression
  check, nothing retired.

**Source Map**: `agent/package.json`, `package.json`, `plugins/shipwright/package.json`.
**Safe to deploy standalone**: yes (consumes an additive, backward-compatible field).

### adherence-platform-3.3

**Description**: Extend review's required-steps proof
(`references/required-steps/review.json` step 7) and its scoring in
`admin/src/coding/dev-task-adherence.ts` so a run is scored against each individually configured
reviewer type dispatching (the agent's `phaseMethodology.review` types, or the default
`shipwright:code-reviewer` when unset) rather than "any Agent/Task dispatch" (today's
`isDispatchStep` check). A run missing any configured type is scored as a miss naming that type,
for both the default single-reviewer case and multi-reviewer configurations. Builds on
`adherence-platform-2.1`'s generalized schema (`proofKind`) for the updated step definition.

**Acceptance Criteria**:
- [ ] A review run with 2 configured reviewer types where only 1 dispatched is scored as a miss
  naming the missing type (unit test with telemetry fixtures).
- [ ] A single-reviewer (zero-config) review run with its one configured type dispatched scores
  as adherent (unit test).
- [ ] A review run with no reviewer-type configuration falls back to `shipwright:code-reviewer` as
  the required type (unit test).
- [ ] Test decision: unit tests over telemetry fixtures (pure scoring logic, no I/O) added to
  `dev-task-adherence.unit.test.ts`; the existing "any dispatch" assertion for review step 7 is
  replaced (superseded by the per-type check), not left alongside it.

**Source Map**: `admin/src/coding/dev-task-adherence.ts`,
`plugins/shipwright/references/required-steps/review.json`.
**Safe to deploy standalone**: yes (scoring logic change, no API/schema contract change; some
historical runs may re-score as `miss` under the sharper check — expected and intended).

### adherence-platform-3.4

**Description**: Add adherence checks on review's posted comment: the `Verdict:
APPROVE|COMMENT` lead-in matches `review.md` step 10.5's hard-gate output; the `Reviewers:`
roster block (`multi-reviewer.md` format) is present and lists every configured reviewer with
model and finding count when multi-reviewer is configured; the Risk line/rating is present when
`RISK_RATING` was set and the verdict is APPROVE. For single-reviewer (default) mode, reconstruct
reviewer identity and model from run telemetry (`adherence-platform-3.2`'s new `model` field)
rather than the posted comment, since single-reviewer mode never posts a roster block; derive the
"result" signal (finding count) from the posted PR's inline review data (task-store PR enrichment
/ GitHub review state) rather than new telemetry, for both single- and multi-reviewer runs.
Surface all of this as a new table in the adherence report alongside the existing per-step rows.

**Acceptance Criteria**:
- [ ] A posted review body missing the `Verdict:` lead-in, a required roster line
  (multi-reviewer), or an expected risk line is each flagged separately in the adherence report
  (unit test per case, fixture bodies).
- [ ] A single-reviewer run's reviewer type and model are captured and scored without relying on a
  posted `Reviewers:` block (unit test using the new telemetry `model` field).
- [ ] The adherence report returns a new table of per-run posted-comment/dispatch adherence
  covering both single- and multi-reviewer runs (integration test against task-store/telemetry
  via injected clients).
- [ ] Test decision: unit tests for the parsing/scoring logic over fixture bodies and telemetry;
  integration test for the report's new table end-to-end; no existing tests retired.

**Source Map**: `admin/src/coding/dev-task-adherence.ts`,
`plugins/shipwright/references/review/multi-reviewer.md`, `plugins/shipwright/commands/review.md`.
**Safe to deploy standalone**: yes (additive checks and a new report table).

## Dependency Map

```
[PRIOR SESSIONS]
  └─ review-dispatch-gate-3.4: record dispatch gate outcomes in the loop [in_progress]  (session: review-dispatch-gate)
  └─ review-dispatch-gate-4.3: enforce dispatch gate misses in the loop [pending, amended directly outside this plan]  (session: review-dispatch-gate)

[START]
  ├─ adherence-platform-1.1: phase-first principle doc (no deps)
  ├─ adherence-platform-2.1: generalized schema + command adherence rename (no deps)
  └─ adherence-platform-3.1: per-dispatch model telemetry, app-vitals/agent (no deps)
        └─ adherence-platform-3.2: bump agent-runtime dep (needs 3.1@released)
              └─ adherence-platform-3.4: posted-comment adherence + report table (needs 3.2, 3.3)
        adherence-platform-2.1
              └─ adherence-platform-3.3: per-reviewer-type dispatch scoring (needs 2.1)
                    └─ adherence-platform-3.4 (needs 3.2, 3.3)
```

| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| adherence-platform-1.1 | — | — | |
| adherence-platform-2.1 | — | 3.3 | |
| adherence-platform-3.1 | — | 3.2 | |
| adherence-platform-3.2 | 3.1@released | 3.4 | |
| adherence-platform-3.3 | 2.1 | 3.4 | |
| adherence-platform-3.4 | 3.2, 3.3 | — | |

## Breaking Change Safety

Every task is additive — new fields, a new nullable column, new checks, a new report table, a
version bump, and a doc section. No task renames or removes an existing field, endpoint, or
column. `adherence-platform-3.3`'s scoring change tightens what counts as adherent for review
(replacing "any dispatch" with "each configured type"), which may re-score some historical runs
— this is an intended product change, not a breaking technical change (no consumer contract is
broken).

## Not Carried

- **Success Criterion (a)** "`DTA-3.1`/`DTA-10.8` resolved" — not carried as a task. Both were
  resolved directly via the task store (PATCHed to `done` with closing notes) before this plan was
  written, per the spec's own "Out of Scope" note.
- **Success Criterion (d)**'s `review-dispatch-gate-3.4`/`-4.3` task amendments — `-4.3` was
  amended directly (PATCH) before this plan was written, since it was still `pending`. `-3.4` was
  already `in_progress` by the time this session reached it — per policy, in-progress tasks are
  never touched; Dan will review its PR directly once it lands. No task in this queue tracks
  either.
- **Priorities & Sequence** ("Feature 2 first, Feature 1 next, Feature 3 last") — not enforced as
  a hard dependency edge beyond what `adherence-platform-3.3`'s edge on `2.1` already requires.
  `adherence-platform-1.1` has no edges to the others since nothing in Feature 2/3 actually reads
  its output; it is free to run in any order, which already satisfies "can run first."
