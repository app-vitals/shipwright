# Sibling repos in reviews: rollout modes and promotion

Reviewers can read the agent's other cloned repos ("siblings") to check the other side of an interface a diff touches. A single setting, `SHIPWRIGHT_REVIEW_SIBLINGS`, controls how far that goes. This page is for the operator who decides when to move up the ladder. Reviewer mechanics live in [`plugins/shipwright/references/review/siblings.md`](../plugins/shipwright/references/review/siblings.md).

## Modes

Unset or unknown means `report`. Move up one rung at a time; only `enforce` posts sibling-based findings.

| Mode | Siblings offered | Sibling-based findings | Private-detail scan | On a scan hit or failure |
|---|---|---|---|---|
| `off` | none | none | no (recorded `skipped`) | nothing rewritten; the review posts as built |
| `report` (default) | private PR: any sibling. Public PR: public siblings only | advisory: stored, not posted | no (recorded `skipped`) | nothing rewritten; the review posts as built |
| `report-private` | a public PR also gets private siblings | advisory: stored, not posted | yes, on a public PR | affected findings held as advisory; never blocks |
| `enforce` | same as `report-private` | posted as normal findings | yes, on a public PR | finding rewritten to a fixed sentence (failure: fallback body); patch escalates the PR |

A fork PR never gets a private sibling in any mode. The private-detail scan (Step 10.4) runs on every public PR only in the modes that offer private siblings to it, `report-private` and `enforce`; there it checks every private clone under `repos/`, not only offered siblings. In `off` and `report` (and an unknown value) the script returns `skipped` (reason `mode`) without scanning, because a public PR is offered no private sibling in those modes. It is skipped on a private or internal PR in every mode. Only `report-private` holds scan hits instead of rewriting them, so it is the one scanning mode where a scan hit or failure never blocks a PR.

## What each mode records

- **Every mode with siblings:** the review pass stores the mode, the siblings offered and the siblings each reviewer opened.
- **`report`, `report-private`:** a finding that relies on a sibling is held. It is recorded with `advisory: true`, `posted: false` and `siblingsRelied`. The posted review carries only a generic count such as `2 findings held for review.` with no repo name, path or finding text. Patch never sees held findings.
- **Every mode, every PR:** the review pass carries a scan status (`privateScanStatus`, with `privateScanReason` and `privateScanMs` when known). On a public PR it is the check's own result; in `off` and `report` that is `skipped` (reason `mode`). A private or internal PR is not scanned and reads `skipped` (reason `not_public`). A pass with no result to take reads `not_recorded` (the check did not run or save, or a lookup failed). The usefulness view counts `skipped` and `not_recorded` but leaves their durations out of p50 and p95.
- **`enforce`:** the same findings are posted like any other finding. `siblingsRelied` is still recorded, without the advisory marker.

## Reading the data

- **Advisory list.** The task store's `GET /review-findings/advisory-siblings` lists held findings across PRs, oldest first. Filter by `repo`, `since`, `until`, `siblingRepo` and `verification` (`verified`, `dropped`, `unverified`); follow `nextCursor` until it is `null`. Each row carries the pass's sibling usage and scan fields. It never returns the finding text; read that per PR with `GET /prs/:id/review-passes`.
- **Usefulness view.** The metrics service's `GET /metrics/quality/sibling-usefulness` summarizes the same data per repo and in total for a date range: reviews with siblings offered and opened, advisory findings, how many the verifier substantiated (`verifiedShare`), advisory findings no same-repo reviewer raised, and scan status counts with p50 and p95 duration. It needs the Quality tab switch on. Field details: [Metrics API](./metrics-api.md).

## Setting the mode per agent

Set `SHIPWRIGHT_REVIEW_SIBLINGS` as an env var on the reviewing agent: `PATCH /agents/:id/envs` changes one key without touching the others (see [Agent API](./platform/agent-api.md)). It is read on each review, so no restart is needed once the agent's config syncs. Only agents running the new plugin honour the modes. Reference: [Agent configuration](./configuration-agent.md).

## Promotion and demotion criteria

These defaults are proposals. The owner decides, and may change any threshold.

**`report` to `report-private`** (offers private siblings to public PRs, and holds scan hits instead of rewriting them), once all hold:

- At least 30 reviews with a sibling opened.
- At least 60% of advisory sibling findings substantiated by the verifier.
- At least 3 advisory findings no same-repo reviewer raised.
- No scan health check here: `report` passes record `skipped`, not a scan. Scan duration and status are first measured after the move, so watch them on the first `report-private` agent (Safe order, step 2) and demote on repeated timeouts or errors.

**`report-private` to `enforce`** (sibling findings start to post and can escalate): the same three measures over a fresh window that began after the move to `report-private`, plus a spot check of held findings for false positives and no scan hit that was a real leak left unexplained.

**Demote one rung** when any of these happens:

- The substantiated share falls below the threshold over a new window.
- The scan times out or errors repeatedly.
- A finding exposes private detail on a public PR (go straight to `report`, or `off` while investigating).

## Safe order

1. Leave the mode at `report` and read the advisory list and usefulness view until the thresholds above are met.
2. Move to `report-private` on one agent first; watch scan status, duration and held findings.
3. Move to `enforce` on that agent only after a clean window; widen to the other agents afterwards.
4. Use `off` as the emergency stop. Moving down is always safe: held findings stay stored.
