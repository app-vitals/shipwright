# Plan: review-attribution-and-model

Spec: `planning/review-attribution-and-model/PRODUCT-SPEC.md` (spec 1). Home repo and sole target: `app-vitals/shipwright`.

## Pass 1 — 2026-12-08 — specs 1

### Design

**Approach.** Feature 1 extends `normalizeSubagentList` (the one validator shared by the API handler and the service) to parse `subagent_type@model`; storage and `phaseMethodology.review` stay a single string. Feature 2 is instructions plus content tests in `review.md` and the lean variant, with one code change: a guard in `compute-review-verdict.ts` that rejects a body with more than one verdict label.

**Business logic (F1).** `agent-phase-methodology.ts` gets a single `REVIEW_MODELS = ["haiku","sonnet","opus"]` constant. Entries are trimmed (type and model), stored as `type@model`, duplicates keyed by subagent type (identical duplicates collapse; same type with a different model is rejected naming the type), `@model` on non-review phases rejected, 5-entry cap unchanged. The single-entry form is validated too (today a lone value containing `@` is stored unchanged).

**APIs.** `agents-api-coding.ts` returns 400 with messages naming the accepted models / the duplicated type. `GET /agents/{id}/config` is unchanged (string). Schema descriptions change, so OpenAPI artifacts and `admin-types.ts` are regenerated.

**Views/UX.** The phase-methodology form handler in `admin-ui-coding.ts` currently discards the error and redirects; it re-renders with the rejection visible instead. Card help text, tooltips and `docs/agent-api-resources.md` describe `@model` (and the doc's phase list is corrected: `deploy`, not `merge`).

**Plugin instructions.** `review.md` Step 4/7 and the lean copies resolve each reviewer's model as entry model, then linked task tier, then `sonnet`; retries reuse type and model; the `reviewer-failed` marker carries the bare type; the verifier is unchanged. For F2 the main thread keeps a per-finding side map of source subagent types (union on merge, dropped findings removed), and in multi-reviewer reviews only: a `Reported by:` last line on inline comments (and on findings moved into the body), a `Reviewers:` roster line after the verdict and findings and before the risk details, and a `## Reviewers` section plus per-issue `Reported by` bullet in the review file (not reusing the Critical/Important/Suggestion headings). Attribution text never contains "verdict" and never pairs a backticked `.claude/` path with an edit verb. The reviewer contract's output shape is unchanged.

**DB.** None. No task-store change.

**Testing.** Integration for validation and storage, smoke for API and admin routes, unit for the verdict guard, content tests for command/reference/template wording (adopting the spec's Testing Strategy). No `mock.module()` or global overrides.

### Tasks

| Task | Layer | Depends on | Title |
|------|-------|-----------|-------|
| review-attribution-and-model-1.1 | API | — | feat: parse and validate `subagent_type@model` for the review phase |
| review-attribution-and-model-1.2 | Frontend | 1.1 | feat: surface phase-setting save errors and document the `@model` form |
| review-attribution-and-model-1.3 | CLI | — | feat: resolve a model per reviewer in review and review-lean |
| review-attribution-and-model-2.1 | Shared | — | fix: reject review bodies with more than one verdict label |
| review-attribution-and-model-2.2 | CLI | 1.3, 2.1 | feat: reviewer attribution in multi-reviewer reviews |
| review-attribution-and-model-2.3 | CLI | 1.3, 2.2 | docs: attribution rules in lean references, post-review guide and contract |

### Dependency Map

```
[START]
  ├─ 1.1 (no deps)
  │     └─ 1.2 (needs 1.1)
  ├─ 1.3 (no deps)
  │     ├─ 2.2 (needs 1.3, 2.1)
  │     │     └─ 2.3 (needs 1.3, 2.2)
  └─ 2.1 (no deps)
        └─ 2.2
```

HITL: none. Priority: medium on every task.

### Breaking Change Safety

All tasks are additive or tighten validation of a previously unvalidated `@` value. A pre-existing stored review value containing `@` would now be validated on its next save (reads are unchanged). Each task: Safe to deploy standalone: yes. The guard in 2.1 applies to every review body; it only rejects bodies that already violate the "exactly one verdict label" rule patch and merge rely on.

### Not carried

- "`task ci` passes" (Success Criteria): enforced by the repo's merge gate.
- Spec 2.2's manual local-stack check with two reviewers: needs a configured stack and live reviewers; left for a human after merge, not a task.

### Decision Log

Interactive pass; no autonomous defaults applied. Design and the six-task split approved by Dave in-thread. Release/deploy `@released` gates not used.
