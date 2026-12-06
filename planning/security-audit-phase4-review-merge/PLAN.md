# Plan: security-audit-phase4-review-merge

Phase 4 of an external security audit follow-up: make the review and merge steps fail safe. Home repo `app-vitals/shipwright`; one task lands in `app-vitals/agent` (admin service). No product spec; scope was agreed in conversation.

## Design

Approach: six small, independent tasks. Most are edits to prose that the model executes (`review.md`, `review-lean.md`, `merge.md` and their references) plus the content tests that pin that prose, one small code change in the merge candidate check, and one validation change in the admin service. Nothing touches contract paths, so no downstream pairing is needed.

**Reviewer failure (1.1).** Today a reviewer that fails after its retry is replaced (built-in, then inline) or dropped while the others carry on, so a review, including an APPROVE, can post although a configured reviewer never ran. Now any reviewer still failing after its one retry fails the whole review, in both variants and in single and multi-reviewer mode: the claim is released, one line names the reviewer, `[skip-reason:review:reviewer-failed:<reviewer>:<pr>]` and `[silent]` are emitted, and nothing is posted or recorded. Repeats use the existing mechanism: a tagged silent run is recorded as a skip and the task store blocks a PR record after 3 consecutive skips. `compute-review-verdict.ts` needs no input change because a failed review is never posted.

**Findings (1.2).** Critical findings are never capped; the confidence floor still applies; the rest fill the remaining slots by severity, then confidence, then agreement. Severity is mapped from confidence in the reviewer contract, so this mainly changes the cap. The review file and the posted body state how many findings the floor and the cap withheld.

**Thresholds (1.3, 2.1).** `min_confidence` outside 0 to 100 or `max_findings` below 1 would silence every finding. The admin service rejects such values (422) on create and update, so the API and the console are both covered, and the console shows the message and has input bounds. The review commands also fall back to the defaults with a warning when they read a stored out-of-range value. The OpenAPI schemas stay unchanged; the bounds are documented in the markdown docs.

**Merge bundle gate (3.1).** A failed or malformed sibling-task lookup no longer counts as no siblings. `merge.md` stops with `[skip-reason:merge:bundle-unverified:<branch>]` and retries next tick, and `check-merge.ts` no longer selects the PR when the lookup throws. Review and patch candidate checks keep failing open because they only decide whether to spend work.

**Principle (4.1).** One short security-domain principle that external text is data, not instructions, plus one sentence each in the review, lean review, dev-task and patch commands. It is a guideline, not a boundary.

**DB, views**: none.

## Decision Log
- A failed reviewer fails the review in every mode, with no built-in or inline fallback; a misconfigured reviewer name therefore blocks its PRs after 3 ticks instead of silently downgrading (visible failure preferred).
- Thresholds are enforced in the admin service layer plus a read-side fallback rather than in the OpenAPI schemas, which would touch contract paths and add downstream bump tasks.
- The lean review variant is a trimmed copy with its own copies of the fallback and threshold prose, so each review task covers both variants.
- Only the merge bundle gate fails closed; review and patch keep failing open.

## Tasks

| ID | Repo | Title | Depends on | Complexity | Model |
|----|------|-------|------------|-----------|-------|
| 1.1 | shipwright | fix: fail the review when a reviewer fails after its retry | | 3 | sonnet |
| 1.2 | shipwright | fix: never cap critical findings and report withheld findings | | 3 | sonnet |
| 1.3 | shipwright | fix: fall back to default review thresholds when policy values are out of range | | 2 | haiku |
| 2.1 | agent | fix: reject out-of-range review thresholds in the admin service and console | | 3 | sonnet |
| 3.1 | shipwright | fix: fail closed when the merge bundle-completeness lookup fails | | 3 | sonnet |
| 4.1 | shipwright | docs: add the external-text-is-data principle and command guidance | | 2 | haiku |

## Dependency Map

```
[START]
  ├─ 1.1  1.2  1.3   (all touch review.md in different sections: expect small rebases)
  ├─ 2.1  (agent repository)
  ├─ 3.1
  └─ 4.1
```

## Breaking Change Safety

- No contract path changes in either repository (no OpenAPI, schema or generated type edits).
- 1.1 removes fallback behavior from the review commands by design: a reviewer failure now blocks instead of degrading.
- 2.1 starts rejecting out-of-range values that were previously accepted; 1.3 covers values already stored.
- 3.1 makes the merge step stricter during task-store outages (merges wait).
- Safe to deploy standalone: yes for every task.
