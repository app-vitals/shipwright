<!-- shipwright: session=review-attribution-and-model repos=app-vitals/shipwright spec=0001 -->
# Review Attribution and Per-Reviewer Model — Product Specification

**Date**: 2026-12-08
**Session**: review-attribution-and-model
**Repos**: app-vitals/shipwright
**Status**: Draft

## Overview

The review phase can already run up to five reviewer subagents on one pull request, but the posted review does not say which reviewer raised which finding, and every reviewer runs on the same model. This work makes a multi-reviewer review show its sources, and lets an operator choose a model per reviewer. It is for operators who add a custom reviewer next to the built-in one and need to see what each reviewer contributes.

## Problem Statement

When more than one reviewer subagent is configured for the review phase, their findings are merged into one list and only a count of agreeing reviewers is kept in the main thread's memory. The posted GitHub review and the local review file carry no reviewer names, so nobody reading the pull request can tell which reviewer raised a comment, or that a reviewer ran and found nothing. An operator who adds a second reviewer cannot judge whether it is useful.

Separately, every reviewer is dispatched with the same model: the highest tier among the pull request's linked tasks, or `sonnet` when there is none. An operator cannot run one reviewer on a stronger or cheaper model than the others.

## Users & Context

- **Operators** configure the review phase for an agent in the admin console or through the admin API. They add reviewers, pick models, and decide whether a reviewer earns its cost.
- **Pull request authors and human reviewers** read the posted review on GitHub and want to know where each comment came from.
- **The patch and merge phases** read posted reviews mechanically. Their behaviour must not change.

---

## Features

### Feature 1: Per-reviewer model in the review setting

**Priority**: High
**Description**: An entry in the review phase setting may name the model that reviewer runs on. Entries without a model behave exactly as they do today.

**User Stories**:
- As an operator, I want to run one reviewer on a different model from the others so that I can spend more on the reviewer that needs it and less on the rest.
- As an operator, I want a mistyped model to be rejected when I save the setting so that I do not find out from failed reviews.

**Requirements**:
- A review entry has the form `subagent_type` or `subagent_type@model`, for example `shipwright:code-reviewer, acme:second-reviewer@opus`. The form is valid for a single entry as well as a list.
- Accepted model values are `haiku`, `sonnet` and `opus`, held in one constant. Any other value is rejected when the setting is saved.
- Whitespace around the entry, the subagent type and the model is trimmed. The normalized value is stored as `subagent_type@model` with no spaces.
- Duplicates are detected by subagent type, ignoring the model. The same subagent type listed twice with different models is rejected with a message that names it. The same entry listed twice identically collapses to one, as today.
- An `@model` suffix on any phase other than `review` is rejected.
- The limit of five entries for the review phase is unchanged.
- The stored value and the `phaseMethodology.review` value in the agent config response remain a single string.
- The review command resolves each reviewer's model as: the entry's model if present, otherwise the linked task tier, otherwise `sonnet`.
- A retry of a failed reviewer uses the same subagent type and the same model.
- The finding verifier keeps its current model rule and is not configurable.
- The `reviewer-failed` skip-reason marker carries the bare subagent type, without the model.
- The admin console shows the reason when saving a phase setting is rejected. Today the form handler discards the error and redirects.
- The admin console help text, tooltips and API documentation describe the `@model` form and the accepted values.

**Acceptance Criteria**:
- [ ] `PUT /agents/{id}/phase-methodology/review` with `{"subagentType": " a , b@opus "}` returns 200 and stores `a,b@opus`.
- [ ] The same request with `a@gpt` returns 400 and the error names the accepted model values.
- [ ] The same request with `a,a@opus` returns 400 and the error names `a`.
- [ ] The same request with a single entry `a@haiku` returns 200 and stores `a@haiku`.
- [ ] `PUT /agents/{id}/phase-methodology/patch` with `a@opus` returns 400.
- [ ] Six entries are rejected and five are accepted, with or without model suffixes.
- [ ] `GET /agents/{id}/config` returns `phaseMethodology.review` as the stored string, including suffixes.
- [ ] Saving an invalid value from the admin console's phase methodology card re-renders the page with the rejection message visible, and the stored value is unchanged.
- [ ] The review command's instructions state the model resolution order (entry model, linked task tier, `sonnet`) for both the single-reviewer and multi-reviewer dispatch, and a content test asserts it.
- [ ] The review command's instructions state that the skip-reason marker uses the subagent type without the model suffix, and a content test asserts it.
- [ ] Existing tests for comma-separated lists without suffixes pass unchanged.

**Technical Considerations**: Validation lives in `normalizeSubagentList`, which the API handler and the service both call; extend it rather than adding a second validator. The list has no character rules today, so a value containing `@` is currently stored unchanged; this feature turns that into a validated form. The review command reads the setting with `jq` and dispatches through the Agent tool; parsing the suffix is an instruction to the main thread, not code, so it is pinned by content tests. The lean review variant carries its own copy of the dispatch rules and its command file is limited to 150 lines by a test, so added detail belongs in its reference files. Generated API artifacts must be regenerated after schema description changes.

**Source Map**:
- `app-vitals/shipwright`: `admin/src/coding/agent-phase-methodology.ts` — parse and validate `@model`, duplicate rule by subagent type
- `app-vitals/shipwright`: `admin/src/coding/agents-api-coding.ts` — error responses for the new rejections
- `app-vitals/shipwright`: `admin/src/coding/openapi-schemas-coding.ts` — schema descriptions
- `app-vitals/shipwright`: `admin/src/coding/openapi.coding.json`, `admin/openapi.json`, `admin/src/coding/admin-types.ts` — regenerated
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-coding.ts` — surface save errors from the phase methodology form
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-agent-cards.ts` — card help text and error display
- `app-vitals/shipwright`: `admin/src/coding/help-catalogue.ts` — tooltips
- `app-vitals/shipwright`: `plugins/shipwright/commands/review.md` — Step 4 reviewer resolution, Step 7 dispatch model
- `app-vitals/shipwright`: `plugins/shipwright/commands/review-lean.md`, `plugins/shipwright/references/review-lean/multi-reviewer.md`, `plugins/shipwright/references/review-lean/step7-dispatch.md` — same rules in the lean variant
- `app-vitals/shipwright`: `plugins/shipwright/references/methodology-contracts/review.md` — "Multiple reviewers" section
- `app-vitals/shipwright`: `docs/agent-api-resources.md` — setting format; also correct the phase list, which names `merge` where the code has `deploy`
- `app-vitals/shipwright`: `admin/src/coding/agent-phase-methodology.integration.test.ts`, `admin/src/coding/agents-api-coding.smoke.test.ts`, `admin/src/coding/admin-ui-agent-cards.smoke.test.ts`, `plugins/shipwright/commands/review.content.test.ts`, `plugins/shipwright/commands/review-lean.content.test.ts` — tests

**Testing Strategy**: Layer: integration for the validation and storage rules (real service against the database double already used by the existing suite), smoke for the API and admin console routes, content for the review command wording.

---

### Feature 2: Reviewer attribution in multi-reviewer reviews

**Priority**: High
**Description**: When more than one reviewer ran, the posted review and the local review file show which reviewer or reviewers raised each finding, and list every reviewer that ran, including those that found nothing.

**User Stories**:
- As a pull request author, I want each review comment to name the reviewer that raised it so that I know which kind of check it came from.
- As an operator, I want the review to list every reviewer that ran, with its model and how many findings it contributed, so that I can judge whether each reviewer is worth running.

**Requirements**:
- The review command records, for every finding, the subagent types that reported it. This is held in a main-thread side map alongside the existing agreement count. The reviewer contract's output shape is unchanged.
- Merging duplicate findings keeps the union of their sources. A finding reported by one reviewer has one source.
- The verifier can still only drop findings. A dropped finding counts toward its sources' "dropped by verifier" total in the review file.
- Attribution appears only when more than one reviewer was configured and more than one response was merged. A single-reviewer review is posted exactly as it is today.
- In a multi-reviewer review:
  - Each inline comment ends with a source line on its own line: `Reported by: {subagent types, comma-separated}`. The comment still covers one issue and still leads with the fix suggestion.
  - A finding that is moved into the body because its line is outside the diff carries the same source text.
  - The body ends its findings with one roster line that lists every reviewer that ran, in configured order, each with its model and its count of posted findings, or `no findings`. Example: `Reviewers: shipwright:code-reviewer (sonnet, 2 findings), acme:second-reviewer (opus, no findings)`.
  - The body still starts with the literal verdict label. The roster line comes after the verdict line and the findings, and before the risk details block when one is present.
- The local review file gains a `## Reviewers` section with one row per reviewer: subagent type, model, findings returned, findings posted, findings withheld, findings dropped by the verifier. Each issue in the file gains a `Reported by` bullet. The re-review update block lists sources for new issues the same way.
- Attribution text never contains the word `verdict` and never reports a reviewer's own approve-or-comment recommendation.
- Attribution text never places a backticked path beginning with `.claude/` in the same sentence as an edit verb.
- The pre-post validation fails when a review body contains more than one verdict label, with an error that says so. This applies to every review, not only multi-reviewer ones.
- A staged review carries the same attribution, because it is written into the review JSON before staging.
- The same rules are stated in the lean review variant.

**Acceptance Criteria**:
- [ ] `compute-review-verdict.ts` in validation mode returns `valid: false` for a body that contains two verdict labels (for example a leading `Verdict: COMMENT` and a later `verdict: approve`), and `valid: true` for a body with one label followed by a `Reviewers:` roster line. Unit tests cover both.
- [ ] The existing validation cases (missing label, mismatched label, matching label) still pass.
- [ ] The review command's multi-reviewer instructions require recording the source subagent types per finding, keeping the union on merge, and removing dropped findings from the side map; a content test asserts each.
- [ ] The review command's Step 10 instructions specify the `Reported by:` line on inline comments, the roster line format and its position in the body, and that both are omitted for a single-reviewer review; a content test asserts each.
- [ ] The review command's instructions state that attribution text must not contain the word `verdict`; a content test asserts it.
- [ ] The review file template contains the `## Reviewers` section and the per-issue `Reported by` bullet; a content test asserts both.
- [ ] The lean variant's reference files contain the same attribution rules, and `review-lean.md` remains within its line limit.
- [ ] The post-review guide and the review methodology contract describe the roster line and the source line.
- [ ] The existing content tests that pin the single-reviewer path, the merge rule, the agreement ordering and the verdict-first body pass, updated only where their pinned wording is deliberately changed.
- [ ] Manual check on a local stack with two reviewers configured: the posted review has exactly one verdict label, a source line on every inline comment, and a roster naming both reviewers with models; the same pull request reviewed with one reviewer produces a body with no roster and comments with no source line.

**Technical Considerations**: The merge of reviewer findings is carried out by the main thread following the command's instructions; there is no executable merge code. Attribution is therefore added as instructions and pinned by content tests, plus one mechanical guard in the verdict script. Checks in the agent and in the plugin scripts match the verdict label anywhere in a review body, not only at the start, and the approve pattern is tested first; a stray "verdict: approve" in attribution text inside a comment review would be read as a clean approval by patch and merge candidacy. Inline comment text is not parsed by any code and the patch phase reads it as prose. The review-staged skill reads finding counts from the review file's Critical, Important and Suggestion headings, so the new section must not reuse those headings. The reviewer contract's content test checks named output fields only, so leaving the output shape unchanged keeps custom reviewers compatible.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/commands/review.md` — Step 7 merge and verify, Step 8 counts, Step 9 review file, Step 10 body and inline comments, Review Quality Rules
- `app-vitals/shipwright`: `plugins/shipwright/scripts/compute-review-verdict.ts` — reject bodies with more than one verdict label
- `app-vitals/shipwright`: `plugins/shipwright/scripts/compute-review-verdict.unit.test.ts` — new cases
- `app-vitals/shipwright`: `plugins/shipwright/references/review-lean/multi-reviewer.md`, `verdict-folding.md`, `review-file-template.md` — lean copies
- `app-vitals/shipwright`: `plugins/shipwright/commands/review-lean.md` — pointer only, within the line limit
- `app-vitals/shipwright`: `plugins/shipwright/references/post-review-guide.md` — body and inline comment format
- `app-vitals/shipwright`: `plugins/shipwright/references/methodology-contracts/review.md` — "Multiple reviewers" section
- `app-vitals/shipwright`: `plugins/shipwright/commands/review.content.test.ts`, `plugins/shipwright/commands/review-lean.content.test.ts`, `plugins/shipwright/references/post-review-guide.unit.test.ts` — content tests

**Testing Strategy**: Layer: unit for the verdict-label guard (pure function), content for the command, reference and template wording.

---

## Technical Constraints

- The reviewer contract's input and output shapes do not change. A custom reviewer written against the current contract keeps working.
- `phaseMethodology` values stay strings in storage and in the agent config response. No database migration and no change to the platform packages this repo consumes.
- No task-store schema or API change.
- The posted review body must start with the literal verdict label and contain exactly one such label.
- Single-reviewer reviews are unchanged in posted format, dispatch and model.
- The review command stays explicit-target-only and idempotent, per the plugin's design constitution.
- `review-lean.md` stays within its 150-line limit.
- Tests land with the code at the correct layer. No `mock.module()` and no global overrides.
- The plugin stays repo-agnostic. Examples use generic names.

## Scope

**In Scope**:
- `subagent_type@model` entries for the review phase: validation, storage, admin console, documentation.
- Model resolution per reviewer in the review command and its lean variant.
- Source lines on inline comments, a reviewer roster in the body, and a reviewers section in the local review file, for multi-reviewer reviews.
- A validation guard against more than one verdict label in a review body.
- Showing save errors on the admin console's phase methodology card.

**Out of Scope**:
- A separate GitHub review per reviewer.
- Storing per-reviewer results in the task store, the metrics service or the admin database.
- Attribution on single-reviewer reviews.
- A model override for phases other than review, or for the finding verifier.
- Full model identifiers or any model value outside the three accepted names.
- Honouring the `model` line in a subagent's own definition file.
- Changes to the patch phase's rebuttal comment.
- Splitting token-usage telemetry by reviewer and model; usage stays recorded per subagent type.
- Adding any new reviewer subagent to the plugin. The built-in reviewer stays the only one shipped.

## Priorities & Sequence

Feature 1 comes first: the roster line in Feature 2 shows each reviewer's model, so the review command must already resolve a model per reviewer. Within Feature 1, the admin validation and the review command changes can be built in parallel. Within Feature 2, the verdict-label guard has no dependencies and can be built at any time.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| Per-reviewer model: validation and storage | integration | Service behaviour against the store, extending the existing phase-methodology suite |
| Per-reviewer model: API and admin console | smoke | HTTP route contracts via in-process requests |
| Per-reviewer model: review command wording | content | Dispatch rules are instructions, asserted as static content |
| Attribution: verdict-label guard | unit | Pure function with no I/O |
| Attribution: command, references, template | content | Instructions and templates, asserted as static content |

## Resolved Decisions

- **Shape of the posted review**: One GitHub review with one verdict; inline comments name their sources; duplicates are still merged and list every source. — Rationale: Dedup, the verdict gate, patch and merge all assume one review per pass; separate reviews per reviewer would be a much larger change.
- **Where the model is set**: In the review phase setting, per entry. — Rationale: Changeable per agent from the admin console, and the stored value stays a string so no migration or platform release is needed.
- **Accepted model values**: `haiku`, `sonnet`, `opus` only. — Rationale: These are the values the task model tier already uses; a typo is caught at save time instead of through failed reviews, which block a pull request record after three skips.
- **Single-reviewer reviews**: Unchanged; no roster and no source line. — Rationale: Existing installs see no change, and the behaviour is testable as identical to today.
- **Persistence**: Posted review and local review file only. — Rationale: Enough to judge a reviewer by reading its comments; avoids a schema change.
- **Same reviewer twice with different models**: Rejected. — Rationale: Sources are keyed by subagent type; two entries with the same type could not be told apart in attribution or telemetry.
- **Source line placement**: Last line of each inline comment. — Rationale: The existing rule that a comment leads with the fix suggestion stays true.
- **Roster count**: Counts posted findings per reviewer; a merged finding counts for each of its sources. Withheld and verifier-dropped counts appear only in the local review file. — Rationale: The posted body stays short; the full breakdown is available to the operator.
- **Per-reviewer recommendation**: Not shown anywhere in posted text. — Rationale: It is not an input to the verdict, and printing it risks a false match on the verdict label.
- **Finding verifier model**: Unchanged. — Rationale: It is a fixed built-in with no configuration by design.
- **Admin console save errors**: Fixed as part of Feature 1. — Rationale: Without it, a rejected `@model` value would fail silently from the console.

## Success Criteria

An operator can set the review phase to two reviewers, one with a model suffix, from the admin console, and is told immediately if the value is invalid. A pull request reviewed under that setting gets one GitHub review whose comments each name their source, and whose body lists both reviewers with their models and finding counts. The patch and merge phases treat that review exactly as they treat reviews today. A pull request reviewed by a single reviewer gets a review identical in format to the current one. `task ci` passes.
