# Plan: review-dispatch-gate

**Home repo / targets**: `app-vitals/shipwright`
**Spec**: `planning/review-dispatch-gate/PRODUCT-SPEC.md` (spec 1)

## Pass 1 — 2026-12-10 — specs 1

### Approach

Promote the lean review command to `review`, hand reviewers their inputs by file, and add a loop-side required-dispatch gate. The gate is a pure evaluator over run telemetry, with required dispatches taken from `references/required-steps/*.json`. It is report-only by default; `enforce` mode acts through new task-store gate routes and a new `PullRequest.gateHold` column.

### Design

**Business logic (loop, `agent/src/coding/`)**
- A pure `evaluateDispatchGate({phase, telemetry, markers, config, requiredSteps})` returns `pass`, `miss` (with missing types) or `exempt` (with reason). `off` computes nothing.
- Review requires one dispatch of each configured reviewer type. Dev-task requires the implementation subagent and the spec compliance agent. The docs refresh is optional when a skip reason was printed. The finding verifier is reported, never part of pass or miss.
- Exempt reasons come from the command's early exits: `[silent]`, `[skip-reason:...]`, staged or already-reviewed stop, blocked or failed task.
- `loop-orchestrator.ts` evaluates after each `review` and `dev-task` run using `runResult.telemetry` and records the outcome. Mode comes from `SHIPWRIGHT_LOOP_DISPATCH_GATE` (`off` | `report` | `enforce`, default `report`).

**Configured reviewer types (decided)**: the loop fetches `GET /agents/:id/config` (same API-client pattern as `work-queue-reporter.ts`) and reads `phaseMethodology.review`. That map is already the merge of agent-level overrides and account/deployment template items. For `review` the value may be a comma list of up to 5 entries, each `type` or `type@model`; the loop strips `@model` before matching telemetry. Unset or fetch failure falls back to `shipwright:code-reviewer`. No env var and no platform change are needed.

**APIs / task-store (decided)**: new lifecycle routes `POST /prs/:id/gate` and `POST /tasks/:id/gate`, body `{phase, outcome, missing[], mode}`. Each call, in one transaction, writes a `PullRequestEvent` / `TaskEvent` and applies the state change: set `gateHold`, set `reviewState` pending, or set `blocked` with a reason on the second consecutive miss. A pass clears `gateHold` and the miss count. `PATCH /prs/:id` stays unchanged (it writes no audit event).

**DB**: `PullRequest.gateHold` (nullable string) and a gate miss counter on `PullRequest` and `Task`; additive nullable or defaulted columns, one migration. `check-review.ts` and `check-merge.ts` skip a PR whose `gateHold` is set.

**Views/UX**: `unblock.md` shows the gate reason; the adherence report (`admin/src/coding/dev-task-adherence.ts`) adds gate outcome counts and a miss rate per phase and agent.

**Plugin**: `commands/review.md` becomes the lean spine; `references/review-lean/` becomes `references/review/`. A new script writes `pr_{pr}.diff`, a changed-file list and a `CLAUDE.md` bundle under `state/reviews/`. A pre-post check script validates saved reviewer responses and the `Reviewers:` roster. A new read-only `spec-compliance-reviewer` agent replaces the `general-purpose` dispatch in `dev-task` Step 6.5 so telemetry can tell the two apart. The reviewer model floor is prose in `step7-dispatch.md` and the contract.

### Per-layer tests

| Task area | Layer |
|---|---|
| Promote review-lean, model floor | content |
| Review-inputs builder, pre-post check, gate evaluator | unit (pure builders, injected fs / telemetry) |
| Loop recording, enforcement actions, gate routes | integration (injected GitHub and task-store clients) |
| Hold filtering in check-review / check-merge | unit |

### Breaking Change Safety

- Task 1.1 removes `review-lean.md`, `review-lean.content.test.ts`, `references/review-lean/` and the review alternate-command usage. It updates every consumer in the same PR (README, TESTING, `docs/agent-api-resources.md`, `docs/test-readiness/test-inventory.md`, `docs/configuration-agent.md`, `dev-task.content.test.ts`, loop-orchestrator test). Atomic; the generic `SHIPWRIGHT_LOOP_<PHASE>_ALT_COMMAND` mechanism stays. A `git grep review-lean` sweep is part of the AC.
- Task 3.3 adds columns only (nullable or defaulted), safe to deploy standalone. No constraint is added to existing rows.
- All other tasks are additions. Safe to deploy standalone: yes.

### Tasks

| ID | Title | Deps | Layer | Cx | Model | HITL |
|---|---|---|---|---|---|---|
| review-dispatch-gate-1.1 | refactor: promote review-lean to review | — | CLI | 4 | sonnet | |
| review-dispatch-gate-2.1 | feat: write review inputs to files for reviewers | 1.1 | CLI | 3 | sonnet | |
| review-dispatch-gate-2.2 | feat: add pre-post reviewer check to review | 1.1, 2.1 | CLI | 3 | sonnet | |
| review-dispatch-gate-2.3 | feat: floor reviewer model at sonnet | 1.1 | CLI | 1 | haiku | |
| review-dispatch-gate-3.1 | feat: add spec-compliance-reviewer agent for dev-task | — | CLI | 2 | haiku | |
| review-dispatch-gate-3.2 | feat: add pure required-dispatch gate evaluator | 3.1 | Background | 3 | sonnet | |
| review-dispatch-gate-3.3 | feat: add task-store gate routes and gateHold column | — | Database | 5 | opus | |
| review-dispatch-gate-3.4 | feat: record dispatch gate outcomes in the loop | 3.2, 3.3 | Background | 4 | sonnet | |
| review-dispatch-gate-3.5 | feat: show gate outcomes in the adherence report | 3.3 | API | 3 | sonnet | |
| review-dispatch-gate-4.1 | feat: gate route enforce transitions | 3.3 | API | 4 | sonnet | |
| review-dispatch-gate-4.2 | feat: hold gated PRs out of review and merge | 3.3 | Background | 3 | sonnet | |
| review-dispatch-gate-4.3 | feat: enforce dispatch gate misses in the loop | 3.4, 4.1, 4.2 | Background | 4 | sonnet | |
| review-dispatch-gate-4.4 | docs: show gate reason in unblock and operator notes | 4.3 | CLI | 2 | haiku | |
| review-dispatch-gate-5.1 | chore: switch first agent to enforce mode | 4.4, 2.1, 2.2 | Shared | 1 | haiku | ⚠ HITL |

### Dependency Map

```
[START]
  ├─ 1.1 promote review-lean (no deps)
  │     ├─ 2.1 review inputs by file
  │     │     └─ 2.2 pre-post check (also needs 1.1)
  │     └─ 2.3 reviewer model floor
  ├─ 3.1 spec-compliance agent (no deps)
  │     └─ 3.2 gate evaluator
  ├─ 3.3 task-store gate routes + gateHold (no deps)
  │     ├─ 3.4 loop recording (needs 3.2, 3.3)
  │     ├─ 3.5 adherence report
  │     ├─ 4.1 enforce transitions
  │     └─ 4.2 hold filtering in check-review / check-merge
  │           └─ 4.3 loop enforcement (needs 3.4, 4.1, 4.2)
  │                 └─ 4.4 unblock + docs
  │                       └─ 5.1 HITL enable enforce (also needs 2.1, 2.2)
```

Same-file edits to `commands/review.md` (2.1, 2.2, 2.3) are not forced into an order by the spec; the ready filter serializes tasks only on a shared branch, so 2.2 depends on 2.1 and 2.3 may need a rebase.

### Spec-Level Carry-Through

- Success: one review command, loop runs it → 1.1.
- Success: every reviewer and verifier prompt references a diff file that exists → 2.1.
- Success: adherence report shows an outcome for every review and dev-task run → 3.4, 3.5.
- Success: on `enforce` agents no review counts toward merge and no dev-task PR reaches review without required dispatches → 4.1–4.3.
- Success: every multi-reviewer review carries the roster block → 2.2.
- Priority: Feature 4 follows Feature 3 → 4.x depend on 3.x. Feature 1 first → 2.x depend on 1.1.
- Priority 5 (enforce only after Features 1 and 2 are released, per agent, by a human) → 5.1 HITL depends on 2.1, 2.2, 4.4.

Not carried:
- "Two weeks after enforcement starts the miss rate is under 10% and no item needed more than one human unblock": a post-rollout operating measurement, not a deliverable; 5.1's human steps tell the operator to review it.
- "Revisit main-thread model if more than about 10% of runs still miss after Features 1 and 2": a rollout decision, recorded in the spec.
- Dependency edges are plain, not `@released`: `@released` needs confirmation that tasks in this repo get a non-null `releasedAt`; not verified, so 5.1's human steps say to confirm the release first.

### Decisions (confirmed with the requester)

- Configured reviewer types: fetch `GET /agents/:id/config`, parse the `review` value as a comma list, strip `@model`. Agent-level and account-template overrides are already merged in that response.
- Gate state and audit: new `POST /prs/:id/gate` and `POST /tasks/:id/gate` routes that write the event and apply the state change atomically.
- Mode variable: `SHIPWRIGHT_LOOP_DISPATCH_GATE` (`off` | `report` | `enforce`, default `report`).
- Spec compliance agent: `shipwright:spec-compliance-reviewer`, read-only.
