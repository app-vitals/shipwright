# Task Store — CI Workflow Results

Split out of [`task-store-pr-tracking.md`](./task-store-pr-tracking.md) to stay under the docs line-count threshold. Endpoint shapes live in [`task-store/openapi.json`](../task-store/openapi.json).

---

## Stored results and base-red

`CiCheckResult` stores one row per account, repo, commit and workflow name (a multi-job or matrix
workflow is one result). The agent's PR-state pass sends them with `PATCH /prs/:id` `ciResults`
(at most 200 per call); a resend upserts the same row, so it never duplicates. Each result carries
`phase` (`pre_merge` = final head commit, `post_merge` = merge commit), `firstConclusion`,
`finalConclusion` (null = the run is still pending), `attemptCount`, optional `classification`
(`infra-flake` | `real-failure`, stored as sent), and `failedJobNames` (kept only when the final
conclusion is a failure; null when not read). Optional `attemptConclusions` gives every attempt
for the verdict. Every field is optional on the request: a caller sending none of them is
unaffected. `GET /prs/:id/ci-results` lists a PR's rows.

The verdict is derived server-side by `workflowVerdict` (`task-store/src/ci-verdict.ts`): none
when attempt 1 did not fail; `flake` when a later attempt passed; `real` when a later attempt
failed; `unknown` when never rerun (cancelled/skipped/pending reruns do not count).

The same write sets two PR columns from the PR's stored results via `baseRedAfterMerge`:
`ciBaseRed` is `true` when a `post_merge` result failed with a verdict other than `flake`, `false`
when green, flaky only, or no runs (`ciResults: []` records no CI), and `null` (provisional) while
a `post_merge` run is pending. `ciCheckedAt` is stamped once no result is pending, or when the
caller sends `ciFinalize: true` (the time cap passed: pending runs stay stored as pending and do
not count toward red). `GET /prs?state=merged&ciChecked=false` lists merged PRs still needing a
check; a complete PR drops out of it.

## Reading results

Two reads cover the stored results across PRs. Both are scoped to the caller's account (an agent token also sees only its own repos; an admin token is unrestricted and may narrow with `?accountId=`) and both are kept off the public MCP tool surface (`ci-results_list` and `ci-results_summary` are in `mcp-server/src/tool-allowlist.ts`'s exclusion list).

`GET /ci-results` lists results newest first by `createdAt` (when the result was first stored) and returns `{ results, total, limit, nextCursor }`. Filters, all optional: `repo`, `workflowName`, `phase` (`pre_merge` | `post_merge`), `verdict` (`flake` | `real` | `unknown`), and a time window `since` (inclusive) / `until` (exclusive) as ISO timestamps. `limit` defaults to 50 (at most 200); pass `nextCursor` back as `?cursor=` for the next page. A bad `phase`, `verdict`, timestamp or cursor is a `400`.

`GET /ci-results/summary` returns `{ groups }`, one per workflow name and phase (ordered by name, then phase), for the same filters except `verdict`. Each group has:

- `failedFirstAttempt`: results whose first attempt failed (those with a verdict), equal to `flake + real + unknown`. Results whose first attempt passed are not counted.
- `flake`, `real`, `unknown`: how many of those had each verdict.
- `denominator`: `flake + real`, the reruns the rate rests on.
- `flakeRate`: `flake / (flake + real)`, `null` when the denominator is 0 (no flakes and no real failures).
- `unknownShare`: `unknown / failedFirstAttempt`, `null` when no first attempt failed.

`denominator` and `unknownShare` sit beside the rate so a rate built on few reruns, or on mostly unreadable ones, is visible as such: a `flakeRate` of `1` with a `denominator` of 1 and an `unknownShare` of 0.9 is weak evidence.
