<!-- shipwright: session=quality-recording repos=app-vitals/shipwright spec=0001 -->
# Quality Recording — Product Specification

**Date**: 2026-12-11
**Session**: quality-recording
**Repos**: app-vitals/shipwright
**Status**: Draft

## Overview

Shipwright wants to measure how often an agent's pull request is right the first time, and to
trace a poor result back to the review, the plan and the spec that produced it. Most of the
facts needed for that are not stored today. This spec adds the recording only: new stored
data, written for every deployment, with no dashboard or report. It is for the people who
operate Shipwright and tune its commands, and it comes first because history that is not
recorded cannot be rebuilt later.

## Problem Statement

The target is the **perfect pull request**: no commits are added after the PR is opened, CI
passes on the first run, and reviewers find nothing that needs fixing. Today that cannot be
measured, and a miss cannot be explained:

- The number of commits added after a PR is opened is not recorded. An existing commit count is
  filled for only a small share of Shipwright-opened PRs.
- Every review is done by several reviewer subagents, but nothing stores what each reviewer
  returned. The existing findings ledger records what happened to earlier review comments, not
  the findings a reviewer raises, and it has no reviewer field. A reviewer that returned no
  findings leaves no trace.
- No record says whether a merged PR met the target or which part it missed.
- A plan or spec document does not record which plugin version, model or kind of session
  produced it, so one version of the planning instructions cannot be compared with the next.
- The link from a spec back to the task that asked for it is almost never filled, and the link
  from a planned task to its spec is filled for a minority of tasks.

## Users & Context

- **Operators and command authors** who decide whether a change to a command's instructions
  improved results. They need facts per PR, per reviewer and per plan that can be compared
  before and after a change.
- **Later specs in this effort** (a quality view on the metrics dashboard, and a view of why
  PRs miss) read what this spec records. Nothing here is user-facing.
- **Deployments differ.** In many deployments agents are not allowed to merge; a person merges
  every PR. In some, people also do the review. Recording must work in all of them and must
  not depend on Shipwright's own merge step.

---

## Features

### Feature 1: Commits added after the PR is opened

**Priority**: High
**Description**: For every PR opened by Shipwright, record how many commits it had when it
was opened and how many it had when it was merged or closed. The difference is the number of
commits added after opening; the target is zero.

**User Stories**:
- As an operator, I want to know how many commits were added to an agent's PR after it was
  opened, so that I can see how often the first version was the final version.

**Requirements**:
- When a Shipwright command creates a PR, record the PR's commit count at that moment on the
  PR record, immediately after creation and before any CI wait or CI fix loop.
- When the PR is observed merged or closed, record its commit count at that moment.
- Store both raw counts. "Commits after open" is the merge count minus the open count, never
  below zero.
- Every commit counts, including a merge of the base branch into the PR and commits pushed by
  a person.
- The count at merge is recorded by the agent's background PR-state check, which already
  notices merges made outside Shipwright. The check scans only open records today, and a merge
  made by an agent PATCHes the record to merged before the check sees it, so the check must
  also visit merged records whose count at merge is still empty. It must not depend on
  Shipwright's merge step, so that a PR merged by a person, by auto-merge or by an agent is
  recorded the same way.
- A PR with no count at open (opened before this ships, or by a path that did not record it)
  has an unknown "commits after open". Unknown is never stored or reported as zero.
- No backfill of PRs opened before this ships.
- The existing four-way commit split and the sweep that fills it are left as they are.

**Acceptance Criteria**:
- [ ] A PR created by dev-task has a commit count at open stored on its PR record before the CI gate step begins
- [ ] A commit pushed by the dev-task CI fix loop after PR creation is included in the count at merge and not in the count at open
- [ ] When the background PR-state check observes a merged Shipwright PR, the PR record gains a commit count at merge, whether the merge was made by an agent, a person or auto-merge
- [ ] A PR merged by an agent, whose record is already `state:"merged"` when the check next runs, still gains a commit count at merge, and a record that already has one is not fetched again
- [ ] A PR record with no count at open returns "commits after open" as null, not 0, from the PR read API
- [ ] A PR whose count at merge is lower than its count at open returns 0 for "commits after open" and keeps both raw counts
- [ ] A unit test covers the pure "commits after open" calculation for known, unknown and lower-at-merge inputs
- [ ] The new columns are added by an additive migration with a migration integration test

**Technical Considerations**: The agent, not the task store, talks to GitHub. The count at open
belongs in dev-task immediately after PR creation (Step 9), and in any other command that
creates a PR. The background PR-state check (`reconcilePrState`) already PATCHes `state` and
`mergedAt` for open records it finds merged and today fetches only those two fields; it is the
hook for the count at merge. It lists only `state:"open"` records, and an agent merge sets the
record to merged first, so the check needs a second pass over recently merged records whose
count at merge is null (a bounded window, paged like the open-record list); that pass fetches
the commit total and PATCHes it, then drops out of the pass because the field is set. Use the PR's commit total as reported by GitHub rather than the length of
a listed `commits` array, which is capped. The PR PATCH allowlist excludes commit fields today,
so either extend it or add a narrow write. Writes must be unconditional only when the count
was actually fetched: a missing field must not be stored as zero.

**Source Map**:
- `app-vitals/shipwright`: `task-store/prisma/schema.prisma` — new nullable columns on `PullRequest`
- `app-vitals/shipwright`: `task-store/src/pull-request-service.ts` — accept and return the counts
- `app-vitals/shipwright`: `task-store/src/routes/prs.ts` — PATCH allowlist or new write; response shape
- `app-vitals/shipwright`: `task-store/src/openapi-schemas.ts`, `task-store/openapi.json` — schema
- `app-vitals/shipwright`: `agent/src/coding/pr-state-reconciler.ts` — fetch and send the count at merge or close, including a pass over recently merged records with no count at merge (agent-merged PRs never reach the open-record scan)
- `app-vitals/shipwright`: `plugins/shipwright/commands/dev-task.md`, `plugins/shipwright/references/dev-task/push-and-ci.md` — record the count at open
- `app-vitals/shipwright`: `plugins/shipwright/commands/unblock.md` — same, where it opens a PR
- `app-vitals/shipwright`: `docs/task-store-pr-tracking.md` — document the fields

**Testing Strategy**: Layer: unit — the calculation is pure. Integration for persistence and the migration (real database). Smoke for the route contract. Content for the dev-task wording.

---

### Feature 2: Per-reviewer review outcomes and findings

**Priority**: High
**Description**: Each time a review runs, store one record per reviewer subagent and one record
per finding, so that it is known which reviewer ran, what each returned, and which reviewer
raised each finding.

**User Stories**:
- As a command author, I want to see what each reviewer returned on each review, including
  nothing, so that I can tell which reviewers earn their place and which are noisy.
- As an operator, I want a clean review to be a stored fact, so that "no findings" is not
  inferred from missing rows.

**Requirements**:
- For each review pass on a PR, store one outcome row per configured reviewer: reviewer type,
  the model it ran on, and three counts — findings it returned, findings that survived
  verification, and findings that were posted after the confidence floor and cap. Zero is
  stored as zero.
- Store the review's merged outcome: the verdict posted, and the total findings after merge and
  verification.
- For each finding in the pass, store one row: the reviewer or reviewers that raised it, its
  verification state (verified, dropped, or unverified when the verifier did not run or
  failed), whether it was posted, and enough of an identifier (file, line, short title, and the
  posted comment's id when posted) to match it later to a patch-step rejection.
- A review run in single-reviewer mode records one outcome row for its one reviewer.
- A review pass is identified so that a retried run does not create duplicates, and a second
  review of the same PR at a new commit is a new pass.
- These are new tables. The existing findings ledger keeps its meaning and its role in
  deciding whether a PR needs another review; it is not changed.
- The write happens once per pass, in one request, after findings are merged and verified and
  before the review is marked complete. A failed write prints a warning and never blocks the
  review.
- The new routes are not exposed through the MCP server.

**Acceptance Criteria**:
- [ ] After a multi-reviewer review, the task store holds one outcome row per configured reviewer for that pass, each with reviewer type, model and the three counts
- [ ] A reviewer that returned no findings has an outcome row with all three counts equal to 0
- [ ] After a single-reviewer review, the task store holds exactly one outcome row for that pass
- [ ] A finding raised by two reviewers is stored as one finding row naming both
- [ ] A finding the verifier dropped is stored with verification state "dropped"; when the verifier did not run, findings are stored as "unverified"
- [ ] Re-sending the same pass does not create duplicate outcome or finding rows
- [ ] A 5xx from the write route leaves the review able to complete, with a warning printed
- [ ] The existing findings-ledger routes and the unaddressed-findings check behave exactly as before (existing tests pass unchanged)
- [ ] A content test asserts the review command writes the record after verification and before completing the review

**Technical Considerations**: The data already exists in the review run and is discarded: the
merge step keeps a per-finding sources map and per-reviewer counts, each reviewer's raw
response is saved to a workspace file, and the posted comment carries a reviewer roster. A
small plugin script should build the payload from those, so the command stays a short step
with the detail in a review reference file (the review command is a size-budgeted spine).
Findings have no stable id across passes, so the pass key (PR record plus reviewed commit, or
the review cycle number) is what makes writes idempotent. The model recorded is the one the
command resolved for the dispatch. Adherence scoring of reviewer dispatch already exists and
is computed on read; this feature stores results and does not re-score adherence.

**Source Map**:
- `app-vitals/shipwright`: `task-store/prisma/schema.prisma` — two new models
- `app-vitals/shipwright`: `task-store/src/pull-request-service.ts`, `task-store/src/routes/prs.ts` — new write and read
- `app-vitals/shipwright`: `task-store/src/openapi-schemas.ts`, `task-store/openapi.json` — schema
- `app-vitals/shipwright`: `mcp-server/src/tool-allowlist.ts` — keep the routes off the MCP surface
- `app-vitals/shipwright`: `plugins/shipwright/commands/review.md` — the write step
- `app-vitals/shipwright`: `plugins/shipwright/references/review/multi-reviewer.md`, `plugins/shipwright/references/review/ledger-and-findings.md` — payload and ordering
- `app-vitals/shipwright`: `plugins/shipwright/scripts/` — new payload-builder script
- `app-vitals/shipwright`: `docs/task-store.md`, `docs/task-store-pr-tracking.md` — document the records

**Testing Strategy**: Layer: integration — the service writes several rows in one transaction and must be idempotent (real database). Unit for the payload builder. Smoke for the route contract. Content for the review command's step order.

---

### Feature 3: A quality verdict on every Shipwright PR

**Priority**: High
**Description**: When a Shipwright-opened PR is merged or closed, store whether it met the
target and which parts it missed, so the answer is a fixed fact about that PR.

**User Stories**:
- As an operator, I want every finished agent PR to carry a verdict, so that the share of
  perfect PRs can be counted without recomputing it from several tables.
- As a command author, I want to know which part a PR missed, so that I know where to look.

**Requirements**:
- Each PR has three parts, each stored as pass, miss or unknown:
  - **Commits after open**: pass when zero, miss when above zero, unknown when Feature 1 has
    no count.
  - **CI passed first time**: pass when every task linked to the PR recorded zero CI fix
    attempts; miss when any linked task recorded one or more; unknown when no task is linked
    or none recorded a value.
  - **Clean first review**: pass when the PR was reviewed by Shipwright and had no patch
    cycle; miss when it had a patch cycle; unknown when Shipwright did not review it.
- The outcome is one of: **perfect** (all three parts pass), **missed** (at least one part is
  a miss), **closed without merge**, or blank. It is blank when no part is a miss and at least
  one part is unknown. An unknown part is never counted as a pass or as a miss.
- The verdict is computed by the task store from one pure rule and stored on the PR record,
  with the list of parts missed and the time it was evaluated.
- It is evaluated when the PR is observed merged or closed, whoever merged or closed it.
- Perfect, missed and closed without merge are final: once one of them is stored, the outcome,
  the parts and the list of missed parts are not changed by later activity or later inputs.
  The list of missed parts does not grow after a first "missed".
- Blank is provisional: while the outcome is blank, the verdict is evaluated again whenever a
  missing input arrives afterwards (for example the commit count at merge), and may then become
  perfect or missed.
- Only PRs whose origin is Shipwright get a verdict.
- No backfill.

**Acceptance Criteria**:
- [ ] A unit test covers the verdict rule as a truth table: all pass → perfect; any miss → missed with the missed parts listed; no miss with any unknown → blank
- [ ] A merged Shipwright PR with zero commits after open, linked tasks with zero CI fix attempts, and a review with no patch cycle is stored as perfect
- [ ] A merged Shipwright PR with one patch cycle is stored as missed, with "review" in its list of missed parts
- [ ] A PR with two linked tasks, one of which recorded a CI fix attempt, is stored with the CI part as a miss
- [ ] A Shipwright PR closed without merging is stored with outcome "closed without merge"
- [ ] A merged Shipwright PR that Shipwright did not review and that has no miss is stored with a blank outcome and the review part as unknown
- [ ] A PR merged by a person, with no call from Shipwright's merge step, receives a verdict
- [ ] A PR whose origin is not Shipwright has no verdict
- [ ] A Shipwright PR whose verdict is first stored at merge with no commit count (so the outcome is blank) moves to perfect when a late count of zero arrives with the other parts passing, and to missed with "commits" in its list of missed parts when the late count is above zero
- [ ] After a final outcome (perfect, missed or closed without merge) is stored, a later change to the PR's review or patch counters or a late input does not change the outcome or the list of missed parts

**Technical Considerations**: Two things write the merged state today — Shipwright's merge
step and the background PR-state check — and both go through the PR update path in the task
store, which is the single place to trigger evaluation. The verdict rule should be a pure
module called from that path and from the path that stores the commit count at merge, since
the count can arrive after the merge is recorded. The PR-to-task join is by repo and PR number
within the account; several tasks can share one PR, and a task with no recorded CI value is
unknown, not zero. The CI fix count is written by dev-task and covers the CI fix attempts made
during that run only; a CI failure fixed later appears as a commit after open.

**Source Map**:
- `app-vitals/shipwright`: `task-store/prisma/schema.prisma` — verdict columns on `PullRequest`
- `app-vitals/shipwright`: `task-store/src/pull-request-service.ts` — evaluate on the merged or closed transition, and again when the count at merge arrives while the outcome is still blank
- `app-vitals/shipwright`: `task-store/src/` — new pure verdict module
- `app-vitals/shipwright`: `task-store/src/routes/prs.ts`, `task-store/src/openapi-schemas.ts`, `task-store/openapi.json` — response shape
- `app-vitals/shipwright`: `docs/task-store-pr-tracking.md` — document the verdict and its rule

**Testing Strategy**: Layer: unit — the rule is a pure truth table. Integration for stamping on the state transition with linked tasks (real database) and the migration. Smoke for the response shape.

---

### Feature 4: A stamp on every plan and spec

**Priority**: Medium
**Description**: When a spec or plan document is registered, record what produced it: the
plugin version, the model where it is known, and what kind of session ran.

**User Stories**:
- As a command author, I want each plan and spec to say which version of the planning
  instructions produced it, so that I can compare the results of one version with the next.

**Requirements**:
- Every document registered by the PRD command or the plan-session command carries:
  - the plugin version, always;
  - the model, when the environment provides it, and blank otherwise — never a guessed value;
  - who ran it, as one of three values: a person, an agent working with a person, or an agent
    running on its own.
- The first stamp is kept. Registering the same document again does not overwrite it.
- All three fields are optional on the API, so a request from an older plugin is accepted and
  stored with the fields blank.
- The stamp is recorded on both registration paths: the document route and the one-request
  plan write.

**Acceptance Criteria**:
- [ ] A spec registered by the PRD command has the plugin version stored on its document record
- [ ] A plan registered by plan-session has the plugin version stored on its document record
- [ ] A plan-session run started with the autonomous flag stores "agent running on its own"; a run with an agent identity and no autonomous flag stores "agent working with a person"; a run with no agent identity stores "a person"
- [ ] When no model is available in the environment, the model field is stored as null
- [ ] Registering an existing document a second time with a different stamp leaves the stored stamp unchanged
- [ ] A registration request that omits all three fields returns success and stores them as null
- [ ] A unit test covers the stamp script: version read, model present and absent, and the three who-ran-it cases
- [ ] Content tests assert that both commands send the stamp

**Technical Considerations**: The plugin version is in the plugin manifest, which a command can
read through the plugin root path; a small script that prints the stamp as JSON keeps the
logic testable and out of the command text. A command has no authoritative source for its own
model, which is why the field is optional. An agent identity in the environment distinguishes
an agent from a person; the autonomous flag on plan-session distinguishes an agent running on
its own. The plan write has two layers (the route's body schema and the document registration
it calls), and a field added to only one of them is silently dropped.

**Source Map**:
- `app-vitals/shipwright`: `task-store/prisma/schema.prisma` — three nullable columns on `PlanDocument`
- `app-vitals/shipwright`: `task-store/src/document-service.ts` — accept the stamp; first write wins
- `app-vitals/shipwright`: `task-store/src/routes/documents.ts` — document route
- `app-vitals/shipwright`: `task-store/src/routes/sessions.ts`, `task-store/src/session-plan-service.ts` — plan write
- `app-vitals/shipwright`: `task-store/src/openapi-schemas.ts`, `task-store/openapi.json` — schema
- `app-vitals/shipwright`: `plugins/shipwright/commands/prd.md`, `plugins/shipwright/commands/plan-session.md` — send the stamp
- `app-vitals/shipwright`: `plugins/shipwright/scripts/` — new stamp script
- `app-vitals/shipwright`: `docs/task-store.md`, `docs/mcp-tools.md` — document the fields (regenerated where generated)

**Testing Strategy**: Layer: integration — first-write-wins must hold through both registration paths (real database). Unit for the stamp script. Smoke for both routes. Content for the two commands.

---

### Feature 5: Trace links between tasks, specs and the work that asked for them

**Priority**: Medium
**Description**: Fill the two existing links that let a task be traced back to its spec, and a
spec back to the task that asked for it, wherever there is something real to link.

**User Stories**:
- As a command author, I want to trace a task that went badly back to the spec it came from,
  so that I can tell whether the spec or the plan was the cause.

**Requirements**:
- **Spec to originating task.** When a spec is written because a task asked for it — a PRD run
  started from an initiative task, or an autonomous planning pass started from a PRD task —
  the spec's document record stores that task's id. A PRD run by a person with no starting
  task has nothing to link, and the field stays blank by design.
- **Task to spec.** When a plan is written against exactly one spec, every task in that plan
  that does not name a spec is linked to it by the task store. When a plan covers several
  specs, a task is linked only where the planner named its spec. A plan with no spec links
  nothing.
- New writes only. Existing tasks and documents are not changed.
- Neither link may block a task or document write.

**Acceptance Criteria**:
- [ ] An autonomous planning pass that materialises a spec stores the originating task's id on the spec's document record
- [ ] A PRD run started with an initiative task stores that task's id on the spec's document record
- [ ] A PRD run with no starting task stores a null originating task and succeeds
- [ ] A plan written against one spec, where no task names a spec, results in every created task carrying that spec's document id
- [ ] A plan written against two specs leaves a task that names no spec without a spec link
- [ ] A task that explicitly names a spec keeps that link when the plan has one spec
- [ ] Sending the originating task from the autonomous path closes that task exactly once, with the same end state as today
- [ ] No existing task or document row is modified by the migration or the deploy

**Technical Considerations**: Both columns already exist, so no schema change is expected. The
autonomous planning pass registers its spec through its own document call and already knows
the originating task id; it does not send it today. Sending it triggers the existing close-out
of that task, so the order relative to the plan write's own close must be checked. Whether a
spec counts as planned is derived from the tasks that carry its id, so linking by default in
the one-spec case can mark a spec as planned because of a task that is only loosely related to
it; that is accepted.

**Source Map**:
- `app-vitals/shipwright`: `task-store/src/session-plan-service.ts` — default the spec link for one-spec plans
- `app-vitals/shipwright`: `task-store/src/document-service.ts` — originating-task close-out ordering
- `app-vitals/shipwright`: `task-store/src/routes/sessions.ts` — route description
- `app-vitals/shipwright`: `plugins/shipwright/commands/plan-session.md` — send the originating task on the autonomous spec registration; reminder to name the spec per task
- `app-vitals/shipwright`: `plugins/shipwright/commands/prd.md` — unchanged behaviour confirmed by test
- `app-vitals/shipwright`: `docs/task-store.md` — document the linking rules

**Testing Strategy**: Layer: integration — the linking happens inside the plan write transaction (real database). Smoke for the route contract. Content for the plan-session wording.

---

## Technical Constraints

- **Recording is always on.** Nothing in this spec is gated by a display setting. A deployment
  records the same facts whether or not any quality view is enabled.
- **Works without an agent merge.** No requirement may depend on Shipwright's merge step
  running. Merges and closes are observed by the agent's background PR-state check (open
  records it heals, plus merged records still missing a count at merge), which quality
  recording requires.
- **Unknown is not zero.** A fact that was not observed is stored as null and reported as
  unknown.
- **Additive schema changes only**: new nullable columns and new tables, each with a migration
  integration test. No change to the meaning of an existing column.
- **Older plugins keep working.** Every new request field is optional.
- **Recording never blocks the work.** A failed quality write prints a warning; the review,
  PR creation or plan write proceeds.
- **The task store has no GitHub access.** Anything read from GitHub is fetched by the agent
  or the command and sent to the task store.
- **The plugin stays repo-agnostic**, and this repository is public: tests and examples use
  made-up names.
- The task-store OpenAPI document and generated MCP tool reference are regenerated with each
  route or schema change. Docs that pass the line-count threshold are split.
- Test isolation rules apply: time through an injected clock, external clients through
  recorded fixtures, no module mocks and no global overrides.

## Scope

**In Scope**:
- Commit counts at open and at merge or close, for Shipwright-opened PRs.
- Per-reviewer outcome records and per-finding records for every review pass.
- A stored quality verdict, with parts and outcome, on every Shipwright-opened PR.
- A stamp on every spec and plan document.
- Filling the spec-to-task and task-to-spec links on new writes.
- Documentation of every new field, record and rule.

**Out of Scope**:
- Any dashboard, tab, chart, report or export. Reading this data for display belongs to later specs.
- The cause of a miss: CI failure types, finding categories, and the mapping of causes to stages.
- Adherence additions: skip reasons, proof that a test was written first, and required-steps tables for more commands.
- Backfilling anything recorded here for PRs, reviews, plans, specs or tasks that already exist.
- Capturing reviews done by people on GitHub.
- Changing the existing findings ledger, the existing four-way commit split, or the sweep that fills it.
- Cost and token data.
- Linking a task to an individual requirement inside a spec.

## Priorities & Sequence

Feature 1 must be complete before Feature 3 can produce a non-blank verdict, since the commit
part comes from it. Feature 3 uses the existing review and patch counters, so it does not wait
for Feature 2. Features 2, 4 and 5 are independent of the others and of each other. Features
1, 2 and 3 are the priority; each week they are not shipped is a week of history that cannot be
recovered.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| Commits added after the PR is opened | unit | The calculation is pure; persistence and migration covered by integration, the route by smoke |
| Per-reviewer review outcomes and findings | integration | Several rows in one idempotent transaction against a real database |
| A quality verdict on every Shipwright PR | unit | The rule is a pure truth table; stamping on the state transition covered by integration |
| A stamp on every plan and spec | integration | First-write-wins must hold through two registration paths |
| Trace links | integration | Linking happens inside the plan write transaction |

## Resolved Decisions

- **How commits after open are measured**: Record the commit count when the PR opens and again at merge, and subtract. — Rationale: Counting by commit timestamp gives wrong answers after a rebase or force-push; two counts and a subtraction is the simplest reliable method.
- **Which commits count**: All of them, including merges of the base branch and commits pushed by a person. — Rationale: The simplest rule was chosen. Both raw counts are stored, so the rule can be tightened later without losing data.
- **Lower count at merge than at open**: Reported as zero. — Rationale: A squash can reduce the count; a negative value has no meaning. Known limit: a fix squashed into an earlier commit is not seen.
- **Who records the count at merge and triggers the verdict**: The agent's background PR-state check, for every PR, whoever merged it. — Rationale: In many deployments agents cannot merge, so Shipwright's merge step cannot be the path. One path for every merge avoids two writers. The check scans only open records, so it also visits recently merged records with no count at merge; that is how agent-merged PRs, already marked merged by the merge step, get a count.
- **PRs closed without merging**: Stored as their own outcome. — Rationale: Where people decide what merges, a closed PR is rejected work and should not be mixed with merged PRs that missed a part.
- **Unknown parts**: A part that could not be observed is unknown. A PR with any miss is "missed" even if another part is unknown; a PR with no miss and an unknown part has a blank outcome. Blank is provisional and is re-evaluated when a missing input arrives; perfect, missed and closed without merge are final, and the list of missed parts does not grow after a first "missed". — Rationale: A known miss is enough to say a PR was not perfect; an unknown must never be read as a pass.
- **Name of the CI part**: "CI passed first time". — Rationale: Kept for continuity. It reflects the CI fix attempts recorded by the dev-task run; later CI fixes are caught by the commit part.
- **The review part**: Reviewed by Shipwright with no patch cycle. — Rationale: Approved as the measure for now. Per-reviewer records from Feature 2 allow a stricter measure later.
- **Where reviewer findings are stored**: Two new tables, separate from the existing findings ledger. — Rationale: The ledger records the fate of earlier review comments and drives re-review decisions; changing its meaning risks review loops.
- **What "number of findings" means**: Three counts are stored per reviewer — returned, survived verification, posted — and "survived verification" is the one to report by default. — Rationale: Each answers a different question, and storing all three avoids choosing too early.
- **The model in the stamp**: Stored where the environment provides it, blank otherwise. — Rationale: A command has no authoritative source for its own model; a blank is better than a guess. No platform change is required.
- **Who ran the session**: Three values — a person, an agent working with a person, an agent running on its own. — Rationale: "Person or agent" does not say where a chat-driven agent session belongs.
- **Re-registering a document**: The first stamp is kept. — Rationale: The stamp describes what produced the document, not what last touched it.
- **A spec with no originating task**: The link stays blank. — Rationale: Creating a task only to have something to link adds a record with no other purpose.
- **Task-to-spec default**: Filled by the task store when a plan has exactly one spec. — Rationale: It is the only case where the link can be inferred safely. The risk that a loosely related task marks a spec as planned is accepted.
- **Backfill**: None, for any feature. — Rationale: Decided by the owner; recording starts from the ship date.
- **Required-steps tables for plan-session and merge**: Not in this spec. — Rationale: They are adherence work and belong with the spec that covers why PRs miss.
- **Repos**: This repository only. — Rationale: The pull-request tracking, review command, document routes and background PR-state check all live here; no feature needs a change to the agent platform packages.

## Success Criteria

- For a PR opened by Shipwright after this ships and later merged by anyone, the task store can
  answer from stored fields alone: how many commits were added after it opened, whether it was
  perfect, and if not, which parts it missed.
- For any review run after this ships, the task store can answer which reviewers ran, what
  each returned, and which reviewer raised each finding, including reviewers that returned
  nothing.
- For any spec or plan registered after this ships, the task store can answer which plugin
  version produced it and what kind of session ran.
- A task created by a one-spec plan after this ships can be followed to its spec, and a spec
  written from a task can be followed to that task.
- All of the above holds in a deployment where agents never merge and no quality view is
  enabled.
- Existing review, patch, merge and planning behaviour is unchanged: the existing test suites
  pass without modification other than added cases, and `task ci` passes.
