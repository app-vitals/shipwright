# Task Store - Quality Recording

Split out of [`task-store-pr-tracking.md`](./task-store-pr-tracking.md) to stay under the docs line-count threshold. Endpoint shapes live in [`task-store/openapi.json`](../task-store/openapi.json).

## Commits after open

`PullRequest` stores two nullable `Int` columns (quality recording): `commitsAtOpen`, the PR's total commit count right after it was opened, and `commitsAtMerge`, its total when observed merged or closed. Use the commit total GitHub reports, not the length of a listed `commits` array (that list is capped). Every commit counts, including a base-branch merge and commits pushed by a person. Both columns are added by an additive migration; existing rows read back `null` and there is no backfill.

- **Write:** `PATCH /prs/:id` accepts `commitsAtOpen` and `commitsAtMerge` as non-negative integers (anything else is `400`). A count is written only when actually supplied: a `null` or omitted value changes nothing and a stored count is never overwritten with `null`. A missing count is never stored as `0`. The census sweep does not write these fields. `commitsAtOpen` is also written by the background PR-state check when the commands did not record it (see [PR tracking](./task-store-pr-tracking.md#count-at-open-from-the-pr-state-check)).
- **Read:** `GET /prs` and `GET /prs/:id` (and the PATCH response) return both raw counts plus the derived, unstored `commitsAfterOpen`. It is `null` when either count is unknown (not `0`), otherwise `max(0, commitsAtMerge - commitsAtOpen)`, so a lower count at merge returns `0` and both raw counts are kept. With `?fields=`, `commitsAfterOpen` is returned only when both raw counts are requested.
- **Separate from the commit split:** `commitCount` and the four `commits*` split columns written by the census sweep are unchanged. The pure calculation is `commitsAfterOpen()` in `task-store/src/commits-after-open.ts`.

## Human friction

`PullRequest` stores four nullable columns (quality recording): `humanReviewComments`, `humanChangeRequests` and `approvalsDismissed` (integers), and `humanFrictionRecordedAt` (ISO 8601 time the counts were recorded). They are added by an additive migration; existing rows read back `null` and there is no backfill.

- **Write:** `PATCH /prs/:id` accepts all four together or none. A PATCH carrying some but not all of them (a count without the time, or the time without every count) returns `400` naming the missing fields, and nothing is written. Counts must be non-negative integers and the time an ISO 8601 string. A `null` value counts as not supplied and never overwrites a stored value.
- **Read:** `GET /prs`, `GET /prs/:id` and the PATCH response return all four. A PR that never had them recorded reads all four as `null`, never `0`, so a record with a time but null counts cannot exist through the API.

## Linked defects

`Task.causedByPr` (quality recording) is a nullable string in `org/repo#number` form (for example `org/repo#12`): the PR a defect traces back to. It is **not** `Task.pr`, which is the PR the task itself produces; a defect-fix task has its own `pr` and a `causedByPr` naming the earlier PR. The column is added by an additive migration, so existing rows read back `null`. Nothing infers it and no command is required to set it; a task without it simply never counts.

- **Write:** `POST /tasks`, `POST /tasks/bulk` and `PATCH /tasks/:id` accept `causedByPr`. A value that is not `org/repo#<positive integer>` is a `400` naming the expected format and nothing is written (a whole bulk batch is rejected). `null` is accepted. First write wins: once a task has a `causedByPr`, a later write to it (including `null`) is ignored and the stored value is returned unchanged, while the other fields in that PATCH still apply.
- **Read:** `GET /prs` and `GET /prs/:id` return the derived, unstored `linkedDefects`: the number of non-cancelled tasks in the same account whose `causedByPr` names that PR. A task whose own `repo` and `pr` equal the PR it names is never counted (a PR is not a defect of itself). It is `0` when nothing links to the PR, and is not returned with `?fields=` or on the PATCH response.

## Quality verdict

Each `origin=shipwright` PR gets a quality verdict when it is observed merged or closed (quality recording, Feature 3). `PullRequest` stores it in nullable columns added by an additive migration: `verdictOutcome` (`perfect` | `missed` | `closed_without_merge` | `blank`), three part results `verdictCommits` / `verdictCi` / `verdictReview` (`pass` | `miss` | `unknown`), `verdictMissedParts` (the parts that missed, in commits, ci, review order) and `verdictEvaluatedAt`. They are returned as plain columns on `GET /prs`, `GET /prs/:id` and the PATCH response (and are available to `?fields=`). Existing rows read back `null`; there is no backfill, and a PR that is not `origin=shipwright` never gets one.

- **Parts:** *commits* is `pass` when `commitsAfterOpen` is 0, `miss` above 0, `unknown` when either count is missing. *CI* looks at every task linked to the PR (same account, repo and PR number): `pass` when all have `ciFixAttempts` 0, `miss` when any has 1 or more, `unknown` when none are linked or any is unrecorded. *Review* is `pass` when Shipwright reviewed the PR and `patchCycles` is 0, `miss` when any patch cycle ran, `unknown` when it was not reviewed.
- **Outcome:** a PR closed without merging is `closed_without_merge`. Otherwise any `miss` makes it `missed` (with the parts listed), all three `pass` makes it `perfect`, and anything else (no miss but an `unknown`) is `blank`.
- **When:** `PullRequestService.update()` evaluates on the transition to `merged` or `closed`. That is the single path the merge step and the PR-state check both use, so a PR merged by a person with no merge-step call still gets a verdict. A `blank` verdict is evaluated again when a commit count (`commitsAtOpen` or `commitsAtMerge`) arrives for a terminal PR, so a late count of 0 with the other parts passing becomes `perfect`, and a late count above 0 becomes `missed` with `commits` listed.
- **Final:** `perfect`, `missed` and `closed_without_merge` are never rewritten. Later patch cycles, CI fixes, commit counts or task changes do not alter the outcome, the parts or the missed list.
- **Standalone:** until the commit counts are supplied (1.2) the commits part is `unknown`, so verdicts stay `blank`. The pure rule is `computePrVerdict()` in `task-store/src/pr-verdict.ts`.

## Outcome fields

`GET /prs` and `GET /prs/:id` return four derived, unstored outcome fields (quality recording, Feature 8), computed on read by `deriveOutcomeFields` (`task-store/src/outcome-fields.ts`) with the service clock. None is returned under `?fields=`, and none is on the PATCH response.

- **No verdict, no outcome:** a PR with no quality verdict (a non-Shipwright PR, or one not yet evaluated) or a `blank` verdict reads all four as `null`.
- **`mainGreen`:** `pass` when the recorded post-merge CI result says the default branch was not red (`ciBaseRed` false), `miss` when red, `unknown` when not recorded.
- **`held`:** `null` until 30 days after merge (and while unmerged). Then `false` when `mainGreen` is `miss` or `linkedDefects` is above 0, `true` when `linkedDefects` is 0, `null` when it is unknown.
- **`strictPerfect`:** `true` only for a `perfect` verdict with `mainGreen` `pass`, `held` true and no friction. Friction is the pre-merge workflow results whose first attempt failed (unknown until the PR's CI has been checked) plus `humanChangeRequests`. Any known failure reads `false`; otherwise unknowns read `null`.
- **`coverageLinesDelta`:** merge-commit lines coverage minus the latest earlier snapshot on the same branch, from stored `CoverageSnapshot` rows. The merge commit is the linked task's `mergeCommit`; the store keeps no repo-level default branch, so the branch is the one the merge-commit snapshot was measured on. `null` when either snapshot is missing.
- **List limit:** only `GET /prs/:id` computes `coverageLinesDelta`. `GET /prs` always returns `null` for it, so a list never does a per-row snapshot lookup; `mainGreen`, `held` and `strictPerfect` on a list come from batched queries (one for linked defects, one for CI results).

## Review passes

A review pass records what each reviewer returned on one review of a PR, including reviewers that returned nothing. Two tables hold it, both separate from the `PrFinding` findings ledger, which keeps deciding whether a PR needs another review and is never written by this path:

- `ReviewerOutcome`: one row per configured reviewer per pass: `reviewerType`, `model` (null when unknown), and three counts: `returnedCount` (findings the reviewer returned), `survivedCount` (of those, findings that survived verification) and `postedCount` (of those, findings posted after the confidence floor and cap). Zero is stored as `0`. Each row also carries the pass `verdict` (`APPROVE`, `COMMENT` or `REQUEST_CHANGES`) and `totalFindings` (after merge and verification). A single-reviewer review writes one row.
- `ReviewFinding`: one row per merged finding: `reviewers` (every reviewer that raised it, so a finding raised by two reviewers is one row naming both), `verification` (`verified`, `dropped`, or `unverified` when the verifier did not run or failed), `posted`, `file`, `line`, a short `title`, and `commentId` (the posted comment's GitHub id). `position` is its index in the pass.

`POST /prs/:id/review-passes` writes a whole pass in one request and one transaction. The pass key is the PR record plus `commitSha` (the reviewed commit), or `reviewCycle` when no commit is sent. One of the two is required, and the commit wins when both are sent. Re-sending a pass replaces its rows and returns `200`, so a retried write creates no duplicates (concurrent sends are serialised by a lock on the PR row). A new key, such as a review at a new commit, is a new pass and returns `201`. Rows take the PR's `accountId` and `repo` and are deleted with their PR. `400` on a malformed body, no key, no outcomes, a reviewer type listed twice, or a finding with no reviewers.

`GET /prs/:id/review-passes` returns `{ passes }`, oldest first. Each pass has its key, `verdict`, `totalFindings`, `outcomes` and `findings`. `?commitSha=` or `?reviewCycle=` narrow it to one pass.

`PUT /prs/:id/review-passes/:passKey/github-review-id` sets the posted review's GitHub id on an existing pass. The pass is written before the review is posted, so the id arrives in this second write. The pass is identified by the PR record and its key (`commit:<sha>` or `cycle:<n>`, URL-encoded); the body is only `{ "githubReviewId": "<id>" }` (`400` on anything else). The id is stored in the nullable `ReviewerOutcome.githubReviewId` column on every outcome row of the pass, and the pass read returns it as `githubReviewId` (`null` until set). The write is idempotent: re-sending the same id changes nothing, and a different id for a pass that already has one is ignored (the stored id is returned). `404` when the PR or the pass does not exist, with nothing written. Re-sending the whole pass with `POST` replaces its rows, which clears the id until it is set again.

**Scoping.** All three routes use the same PR lookup as the other `/prs/:id/*` routes: an agent token gets `404` for a PR outside its repos or account; admin tokens are unrestricted. None of the routes is on the public MCP tool surface (`prs_review_passes` and `prs_github_review_id` are in `mcp-server/src/tool-allowlist.ts`'s exclusion list).

### Review finding export list

`GET /review-findings` lists `ReviewFinding` rows across PRs for an export, oldest first by `createdAt` then `id`. Query: `repo`, a `createdAt` window (`from` inclusive, `to` exclusive, ISO timestamps), `limit` (default 100, at most 500) and `cursor`. The response is `{ findings, total, limit, nextCursor }`; `total` counts every match across pages. Follow `nextCursor` (pass it back as `?cursor=`) until it is `null`: the keyset on `(createdAt, id)` returns every matching finding exactly once, including findings that share a timestamp, and findings written during the walk appear at the end. `400` on a bad timestamp, `limit` or cursor.

Scoping follows the other list routes: an agent token sees only its own account's findings in its repos (a `repo` outside them returns an empty list), and an admin token is unrestricted and may narrow with `?accountId=`. The route is not on the public MCP tool surface (`review-findings_list` is in `mcp-server/src/tool-allowlist.ts`'s exclusion list). The service is `ReviewFindingReadService` (`task-store/src/review-finding-read-service.ts`).
