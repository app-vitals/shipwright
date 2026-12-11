<!-- shipwright: session=adherence-platform repos=app-vitals/shipwright,app-vitals/agent spec=0001 -->
# Command Adherence Platform — Product Specification

**Date**: 2026-12-10
**Session**: adherence-platform
**Repos**: app-vitals/shipwright, app-vitals/agent
**Status**: Draft

> **Deviations from plan** (PLAN.md is authoritative where they differ; the spec is kept as the
> original intent):
> - **Telemetry repo**: per-dispatch capture lives in `app-vitals/agent` (`runtime/run-telemetry.ts`),
>   not `app-vitals/shipwright` (PLAN task 3.1).
> - **Feature 2 / Success Criteria**: PLAN task 1.1 delivers a differently framed Design
>   Constitution section (new logic defaults to phase-owned code; promotion into
>   `loop-orchestrator.ts` needs proof of use across 2+ phases, with the gate split as the worked
>   example) rather than a "Gate Evaluation Contract" section. `review-dispatch-gate-4.3` was
>   amended directly; `-3.4` was already in progress and is left untouched (PLAN "Not Carried").
> - **Sequence**: the Feature 2, then 1, then 3 order is not enforced as a hard dependency
>   (PLAN "Not Carried"); Feature 1 is free to run in any order.

## Overview

This session generalizes Shipwright's command-adherence measurement system — built for
`dev-task` under the `dev-task-adherence` (DTA) trial series and since extended to `patch`
and `review` — into a typed, extensible framework that can eventually cover every loop phase,
migrates the three already-adopted commands onto it, documents an architectural guardrail
for the related `review-dispatch-gate` effort before its remaining loop-level tasks are
built, and extends review's own adherence capture down to the posted comment and
per-reviewer dispatch level. It is for whoever builds or reviews future phase-command changes
at App Vitals, so prompt/skill tuning stays measurable on one platform instead of each effort
inventing its own evaluation system.

## Problem Statement

The DTA series proved that measuring and A/B-trialing phase-command prompts works —
`dev-task`, `patch`, and `review` all got lean variants promoted this way — but the mechanism
it built (`AdherenceCommand`, `COMMAND_STEPS`, per-phase `required-steps/*.json`) only covers
those three commands, hardcodes a dispatch-only proof model that doesn't fit newer phases
(`plan`, `command`, `merge`), and the DTA session itself has two open items (`DTA-3.1`,
`DTA-10.8`) referencing a "deploy" command that no longer exists (superseded by `merge`).

Separately, the `review-dispatch-gate` effort is adding real enforcement on top of this
measurement layer. Its enforcement mechanics already partly comply with good separation of
concerns (`-4.1`/`-4.2`, deployed, keep phase-specific logic in `check-review.ts`/
`check-merge.ts`), but its two still-unbuilt loop-level tasks (`-3.4`, `-4.3`) are titled in a
way that risks writing phase-specific business logic (how to dismiss a review, how to compute
a block reason) directly into the shared `loop-orchestrator.ts` instead of keeping it
phase-owned, the way candidate *selection* already is.

Finally, review's own adherence currently only checks that *some* subagent dispatched
(`isDispatchStep`), not that each individually configured reviewer type did, and never checks
whether the *posted comment* itself faithfully reflects what those reviewers actually found —
the exact failure mode (`Reported by:` lines, roster, and risk details silently dropped) that
motivated `review-dispatch-gate` in the first place.

## Users & Context

App Vitals engineers (Dan, Dave) and the Shipwright agent fleet itself, which runs
`dev-task`, `patch`, `review`, `plan-session`, `dev-command`, and `merge` autonomously via
`shipwright-loop`. The audience for the adherence report is whoever is deciding whether a
prompt/skill change is safe to promote (the role the DTA trials served) and whoever is
auditing whether `review-dispatch-gate`'s enforcement is working as intended.

---

## Features

### Feature 1: Generalized, typed command-adherence framework

**Priority**: High
**Description**: Replace the dev-task-only-shaped adherence mechanism with a typed,
extensible schema that supports non-dispatch proof kinds, and migrate the three commands
already using it (`dev-task`, `patch`, `review`) onto that schema — without wiring in any new
phase yet.

**User Stories**:
- As an engineer evaluating a prompt change, I want one consistent adherence mechanism across
  every phase command, so I don't need to learn a different ad-hoc system per phase.

**Requirements**:
- Rename the forward-facing system name from "dev-task adherence" to "command adherence" in
  new docs, types, and disclaimers, matching the existing `AdherenceCommand`/
  `ADHERENCE_COMMANDS`/`PHASE_COMMANDS` naming already in code. Do not rename historical
  `DTA-*` task IDs or the `dev-task-adherence` session slug — no value in the churn on closed
  work.
- Add a disambiguation note (code comment and/or doc glossary entry) wherever "command
  adherence" (the system) and `command` (the `LoopPhase` value for `dev-command`) appear
  adjacently in code or docs, since they are unrelated concepts that happen to share a word.
- Design a typed "proof shape" per phase (e.g. dispatch-proof, API-call-proof, task-store-state
  -proof) instead of assuming every required step is proven by a subagent dispatch. The schema
  must accommodate phases whose steps aren't dispatch-shaped at all (`merge`, `plan`,
  `command`) without those phases being wired in during this pass.
- Migrate `required-steps/dev-task.json`, `patch.json`, and `review.json`, and their
  consumption in `admin/src/coding/dev-task-adherence.ts` (`AdherenceCommand`,
  `COMMAND_STEPS`, `REQUIRED_STEPS`/`PATCH_REQUIRED_STEPS`/`REVIEW_REQUIRED_STEPS`), onto the
  new generalized schema. This is a migration, not a second schema living alongside the old
  one.
- `agent/src/coding/dispatch-gate.ts` (PR #6243, already merged but not yet wired into the
  runtime) reads `required-steps/{review,dev-task}.json` directly and its own unit tests load
  those exact files. The new schema must keep the fields it expects (`stepNumber`,
  `mandatory`, `measurable`, `proofOfRunning`) satisfiable, or `dispatch-gate.ts` and its tests
  must be updated in the same change — treat it as a second consumer contract, not something
  free to break silently.
- Do not wire `plan`, `command`, or `merge` into the framework in this pass — no required-steps
  file, no scoring, for those three yet. The schema must support them being added later without
  a second migration.

**Acceptance Criteria**:
- [ ] The required-steps tables for `dev-task`, `patch`, and `review` validate against the new
  generalized/typed schema (unit test).
- [ ] `dispatch-gate.unit.test.ts` still passes unmodified, or is updated in this same change if
  the shape it depends on changed (test run).
- [ ] The schema type supports a non-dispatch proof kind without any phase other than
  `dev-task`/`patch`/`review` having a populated required-steps file (unit test: schema accepts
  a hypothetical merge-shaped step).
- [ ] No required-steps file exists yet for `plan`, `command`, or `merge` (repo check).
- [ ] A disambiguation note exists for "command adherence" vs. the `command` phase wherever
  they appear adjacently in `dev-task-adherence.ts` and any new doc referencing both (content
  check).
- [ ] `bun test admin/src/coding/dev-task-adherence.unit.test.ts agent/src/coding/dispatch-gate.unit.test.ts`
  passes.

**Technical Considerations**: `AdherenceCommand = "dev-task" | "patch" | "review"` and
`COMMAND_STEPS: Partial<Record<AdherenceCommand, RequiredStep[]>>`
(`admin/src/coding/dev-task-adherence.ts` ~line 162-358) are the migration target.
`PHASE_CRON_NAME` already maps per-command and should extend naturally to the new schema.

**Source Map**:
- `app-vitals/shipwright`: `admin/src/coding/dev-task-adherence.ts` — `AdherenceCommand`,
  `COMMAND_STEPS`, required-steps constants, `buildRunAdherence`, `buildReport`
- `app-vitals/shipwright`: `plugins/shipwright/references/required-steps/dev-task.json`,
  `patch.json`, `review.json`
- `app-vitals/shipwright`: `agent/src/coding/dispatch-gate.ts` — second consumer, must stay
  compatible
- `app-vitals/shipwright`: `agent/src/coding/dispatch-gate.unit.test.ts`
- `app-vitals/shipwright`: `admin/src/coding/dev-task-adherence.unit.test.ts`

**Testing Strategy**: Layer: unit — pure schema/typing and scoring logic over fixture data, no
I/O.

---

### Feature 2: Gate Evaluation Contract and review-dispatch-gate task amendments

**Priority**: High (cheap, prevents a specific anti-pattern before it ships)
**Description**: Document, in `plugins/shipwright/CLAUDE.md`'s Design Constitution, the rule
that exactly one generic, phase-agnostic post-run hook belongs in `loop-orchestrator.ts`, and
that deciding what to do about a miss is phase-owned business logic. Amend
`review-dispatch-gate`'s two still-unbuilt loop-level tasks now, before implementation, to
require this shape.

**User Stories**:
- As whoever builds `review-dispatch-gate-3.4`/`-4.3` next, I want the task description to
  already say where the logic belongs, so I don't default to writing it inline in the shared
  orchestrator.

**Requirements**:
- Add a new "Gate Evaluation Contract" section to `plugins/shipwright/CLAUDE.md`'s Design
  Constitution, placed immediately after the existing "Candidate Selection Contract" section,
  mirroring its rule structure:
  - Exactly one generic, phase-agnostic post-run hook belongs in `loop-orchestrator.ts`:
    evaluate a finished gated run's telemetry against its phase's required-steps table and
    record `pass`/`miss`/`exempt`.
  - Deciding what a miss means and what action to take (dismiss a review, hold a PR, mark
    blocked) is phase-owned business logic. It must live in phase-owned modules
    (`check-review.ts`, `check-merge.ts`, or a dedicated phase-owned reaction module) — never
    written inline into `loop-orchestrator.ts`.
  - A rule mirroring the existing "provider is authoritative / command re-validates, does not
    requalify" structure: the orchestrator's gate hook is authoritative on whether a run
    passed; it is not authoritative on what happens to a miss.
- Amend task-store tasks `review-dispatch-gate-3.4` ("record dispatch gate outcomes in the
  loop") and `review-dispatch-gate-4.3` ("enforce dispatch gate misses in the loop"): append a
  reference to the Gate Evaluation Contract to each description, and add an acceptance
  criterion requiring the miss-handling/action logic to live outside `loop-orchestrator.ts`.
- No change to `review-dispatch-gate-4.1`, `-4.2` (already deployed, already compliant — hold
  logic already lives in `check-review.ts`/`check-merge.ts`), `-3.3`, or `-3.5` (task-store
  routes and report plumbing, not inline orchestrator business logic) — verified compliant,
  not touched.

**Acceptance Criteria**:
- [ ] `plugins/shipwright/CLAUDE.md` has a "Gate Evaluation Contract" section after "Candidate
  Selection Contract" stating the one-generic-hook rule and the phase-owned-reaction rule
  (content check).
- [ ] `GET /tasks/review-dispatch-gate-3.4` shows a description referencing the Gate Evaluation
  Contract and an acceptance criterion scoping it to outcome recording only.
- [ ] `GET /tasks/review-dispatch-gate-4.3` shows a description referencing the Gate Evaluation
  Contract and an acceptance criterion requiring action logic to live in a phase-owned module.
- [ ] No code or task changes made to `review-dispatch-gate-4.1`, `-4.2`, `-3.3`, or `-3.5`.

**Technical Considerations**: Primarily a docs + task-metadata change, not application code —
low engineering risk, high leverage. Mirror the existing "Candidate Selection Contract"
section's structure and tone exactly so it reads as one consistent constitution.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/CLAUDE.md` — new "Gate Evaluation Contract"
  section
- `app-vitals/shipwright`: task store task `review-dispatch-gate-3.4` — description/acceptance
  criteria amendment
- `app-vitals/shipwright`: task store task `review-dispatch-gate-4.3` — description/acceptance
  criteria amendment

**Testing Strategy**: Layer: content — a doc-presence check for the new section; task-store
amendments are verified via a direct API read, not a test file.

---

### Feature 3: Review posted-comment and per-reviewer dispatch adherence capture

**Priority**: Medium
**Description**: Extend review's adherence scoring to measure that each individually
*configured* reviewer type dispatched (not merely that some dispatch happened), and that the
posted comment itself faithfully carries the verdict, reviewer roster, and risk rating —
covering both the multi-reviewer and the default zero-config single-reviewer case.

**User Stories**:
- As an operator, I want to know when a configured reviewer silently didn't run, or when its
  result got dropped from the posted comment, for every review run — not just multi-reviewer
  ones.

**Requirements**:
- Extend review's required-steps/adherence scoring so a run is scored against each
  individually configured reviewer type dispatching, not just "any Agent/Task dispatch"
  (today's `review.json` step 7 proof via `isDispatchStep`).
- Add new telemetry capture for per-dispatch model and outcome. This data does not exist today
  — `SkillUsageRow` (`admin/src/coding/dev-task-adherence.ts`) has only `kind`, `name`,
  `invocations`, with no model or result field. This is real, in-scope platform work, not
  something to design around with a weaker signal.
- Add adherence checks on the posted comment itself:
  - Verdict line present and matching the `Verdict: APPROVE|COMMENT` lead-in the hard-gate
    already enforces (`review.md` step 10.5) — measuring that the enforced shape held, not
    re-implementing the gate.
  - Reviewer roster block present and correct when multi-reviewer is configured (`Reviewers:`
    line plus one `- type (model, N findings|no findings)` line per configured reviewer, per
    `multi-reviewer.md`).
  - Risk line/rating present when expected (`RISK_RATING` set and verdict is APPROVE, per
    `review.md` step 10).
- For single-reviewer (default, zero-config) mode, reconstruct reviewer identity/model/result
  from the new per-dispatch telemetry rather than relying on posted-comment text, since
  single-reviewer mode is specified to never post a roster block.
- Surface all of the above as a new table in the adherence report, covering both single- and
  multi-reviewer configurations equally.

**Acceptance Criteria**:
- [ ] A review run with 2 configured reviewer types where only 1 dispatched is scored as a
  miss naming the missing type (unit test with telemetry fixtures).
- [ ] A single-reviewer (zero-config) review run has its reviewer's type, model, and result
  captured and scored without relying on a posted `Reviewers:` block (unit test).
- [ ] A posted review body missing the `Verdict:` lead-in, a required roster line
  (multi-reviewer), or an expected risk line is each flagged separately in the adherence
  report (unit test per case).
- [ ] The adherence report returns a new table of per-run review posted-comment/dispatch
  adherence, covering both single- and multi-reviewer runs (integration test).
- [ ] `bun test admin/src/coding/dev-task-adherence.unit.test.ts` (extended) and the new
  telemetry capture's unit tests pass.

**Technical Considerations**: Builds directly on Feature 1's generalized schema (review's
required-steps table gains per-configured-type dispatch proof) and on the new telemetry
fields this feature adds. Reuse `multi-reviewer.md`'s existing roster format and `review.md`
step 10's verdict/risk-line format as the parsing targets — do not invent a new posted-comment
format to check against.

**Source Map**:
- `app-vitals/shipwright`: `admin/src/coding/dev-task-adherence.ts` — review scoring
  extension, new table
- `app-vitals/shipwright`: `plugins/shipwright/references/required-steps/review.json` —
  per-configured-type dispatch proof
- `app-vitals/agent`: `runtime/run-telemetry.ts` — new per-dispatch model/outcome capture
  (`RunTelemetryAccumulator.observeContent()`, plus a nullable `model` column on
  `AgentCronRunSkillUsage`; PLAN task 3.1)
- `app-vitals/shipwright`: `plugins/shipwright/references/review/multi-reviewer.md` — roster
  format reference
- `app-vitals/shipwright`: `plugins/shipwright/commands/review.md` — verdict/risk-line format
  reference

**Testing Strategy**: Layer: unit for scoring/parsing logic over fixtures; integration for the
report's new table (reads task-store/telemetry via injected clients).

---

## Technical Constraints

- No new admin schema/migration beyond what Feature 3's telemetry capture and Feature 1's
  schema migration actually require — no speculative fields.
- Default (zero-config, single-reviewer) setups must get adherence coverage equivalent to
  multi-reviewer setups, not a degraded second-class path.
- "Command adherence" naming must carry a disambiguation note wherever it appears near the
  `command` `LoopPhase` value.
- No wiring of `merge`, `plan`, or `command` phases into the framework in this pass — the
  schema must support them later without a second migration.
- No changes to `compute-review-verdict.ts`'s hard-gate logic itself — Feature 3 measures the
  enforced shape, it does not change what is enforced.
- Do not modify `review-dispatch-gate`'s already-open PRs (`-2.1`, `-3.2`) directly — only
  their not-yet-built task descriptions (`-3.4`, `-4.3`) are amended.
- Historical `DTA-*` task IDs and the `dev-task-adherence` session slug are not renamed.

## Scope

**In Scope**:
- A generalized, typed command-adherence schema, with `dev-task`/`patch`/`review` migrated
  onto it.
- A documented Gate Evaluation Contract in `plugins/shipwright/CLAUDE.md`, and amendments to
  `review-dispatch-gate-3.4`/`-4.3`'s task descriptions.
- Review posted-comment and per-configured-reviewer dispatch adherence, including new
  telemetry capture, covering both single- and multi-reviewer setups.

**Out of Scope**:
- Wiring `plan`/`command`/`merge` required-steps tables — future, incremental work.
- Orchestrator-owned deterministic mandatory sub-dispatch, bypassing prompt-based dispatch
  entirely — considered and explicitly set aside as moving too far from agent autonomy for
  now.
- Rewriting already-deployed `review-dispatch-gate-4.1`/`-4.2` — verified already compliant.
- A retrospective summary doc for the whole DTA trial series.
- Resolving `DTA-3.1`/`DTA-10.8` themselves — handled directly via the task store after this
  spec, not as a tracked feature here.

## Priorities & Sequence

Feature 2 (Gate Evaluation Contract + task amendments) first — it is cheap, standalone, and
prevents a specific anti-pattern from landing in `review-dispatch-gate`'s still-pending
`-3.4`/`-4.3` before they are picked up. Feature 1 (generalized schema + migration) next —
Feature 3 depends on it, since review's per-configured-type scoring needs the generalized
proof-shape model. Feature 3 last.

Resolving `DTA-3.1`/`DTA-10.8` (closing the `dev-task-adherence` session) is not sequenced
here — it happens directly after this plan session, independent of the above.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| Generalized command-adherence framework | unit | Pure schema/typing and scoring logic over fixture data, no I/O. |
| Gate Evaluation Contract + task amendments | content | Doc-presence check plus task-store metadata; no application code. |
| Review posted-comment & dispatch adherence | unit + integration | Scoring/parsing is pure/unit; the report's new table reads task-store/telemetry via injected clients. |

## Resolved Decisions

- **Session scope**: This session covers generalizing the command-adherence framework and
  extending review's adherence capture; closing the `dev-task-adherence` session is a direct
  task-store action afterward, not a tracked feature. — Rationale: `DTA-3.1`/`DTA-10.8` either
  have no real work left (deploy scope is dead) or should just be completed directly; routing
  housekeeping through a new plan-session is process overhead.
- **Naming**: The forward-facing system name becomes "command adherence," matching existing
  `AdherenceCommand`/`ADHERENCE_COMMANDS`/`PHASE_COMMANDS` code; historical `DTA-*` task IDs
  and the `dev-task-adherence` session slug are not renamed. — Rationale: consistency with
  existing code outweighs "prompt"/"skill" alternatives; renaming closed historical records is
  pure churn with no value.
- **Naming collision**: "Command adherence" (the system) and `command` (the `dev-command`
  `LoopPhase`) will coexist; a disambiguation note is required wherever they appear
  adjacently. — Rationale: no type-level collision exists, but the English-language overlap is
  a real readability risk for future contributors.
- **Framework scope**: Build the generalized, typed proof-shape schema and migrate
  `dev-task`/`patch`/`review` onto it now; do not wire `plan`/`command`/`merge` in yet. —
  Rationale: proves the framework on real, already-adopted commands without taking on the
  added design work of three phases whose steps aren't dispatch-shaped; keeps scope bounded.
- **"One system, not two" is verified, not new work**: `review-dispatch-gate`'s own spec
  already commits to reusing `dev-task-adherence.ts`/`required-steps/*.json`, and its only
  merged code (`dispatch-gate.ts`, PR #6243) does so in practice. No structural guard was
  added; the narrower, real risk is addressed by the Gate Evaluation Contract decision below.
  — Rationale: confirmed by reading the actual merged diff, not just the stated intent.
- **Gate Evaluation Contract**: A new Design Constitution section formalizes that exactly one
  generic, phase-agnostic post-run hook belongs in `loop-orchestrator.ts`; deciding what a miss
  means and what to do about it is phase-owned business logic.
  `review-dispatch-gate-3.4`/`-4.3` (still unbuilt) get their task descriptions amended to
  require this now, before implementation; `-4.1`/`-4.2` already comply and are untouched. —
  Rationale: those two tasks' own titles ("...in the loop") risked exactly the anti-pattern
  being guarded against; cheaper to fix the task description now than clean up shipped code
  later.
- **Default setup coverage**: Feature 3's reviewer-launch and comment-fidelity checks must
  work for the zero-config single-reviewer default, not just multi-reviewer setups. —
  Rationale: most agents run in default mode; adherence that only covers an opt-in
  configuration would miss most real runs.
- **New telemetry capture is in scope**: Per-dispatch model and outcome aren't recorded
  anywhere today; Feature 3 includes adding this capture rather than working around its
  absence with a weaker signal. — Rationale: explicit call to keep full fidelity rather than
  settle for config-derived model or ran-only result.
- **Schema/consumer compatibility**: Feature 1's schema migration must keep `dispatch-gate.ts`
  (already merged, not yet wired into the runtime) working, either by preserving its expected
  field shape or updating it in the same change. — Rationale: it is a second, already-shipped
  consumer of the required-steps JSON files; breaking it silently would not be caught by any
  currently-running test, since it isn't called by the runtime yet.
- **Orchestrator-owned deterministic sub-dispatch**: Considered (bypassing prompt-based
  dispatch for mandatory steps entirely, having the orchestrator call them directly) and
  explicitly set aside for this session. — Rationale: moves too far from giving agents
  freedom; a bigger, separate architectural question for later, not blocking this scope.
  _(Can be revisited later.)_

## Success Criteria

- `DTA-3.1` and `DTA-10.8` are resolved (done, cancelled, or completed) with no open
  deploy-trial loose end — handled directly, not via a task in this session.
- `dev-task`, `patch`, and `review` are migrated onto the new generalized, typed
  command-adherence schema; the schema additionally supports (without requiring) `plan`,
  `command`, and `merge` proof shapes.
- Review's posted-comment adherence (verdict, reviewer roster with name/model/result, risk) is
  measured and shown in the report for both single- and multi-reviewer setups, including new
  telemetry capture where needed.
- The Gate Evaluation Contract is documented in `plugins/shipwright/CLAUDE.md`, and
  `review-dispatch-gate-3.4`/`-4.3` task descriptions are amended to require it.
