# review: findings ledger and unaddressed findings

Mechanics for the ledger writes in `skills/review/SKILL.md` (Step 5 PFL-2.1, Step 7 attestations, Step 11 PFL-5.2) and
a human-readable summary of what Step 9.5's `compute-unaddressed-findings.ts` excludes. The script and its unit tests are
the behavioral spec; this summary never overrides the script's output.

## The one POST form

Every ledger write uses the spine's single form, built with `jq -n --arg` so subagent-authored free text cannot break the
JSON. Set all four values in the same Bash call; the quoted heredoc keeps quotes and `$` in the evidence literal:

```bash
PR_RECORD_ID="{PR_RECORD_ID}"  # literal record id from the claim output
REF="{REF}"
DISPOSITION="{DISPOSITION}"
EVIDENCE=$(cat <<'EVIDENCE_END'
{EVIDENCE}
EVIDENCE_END
)
[[ $PR_RECORD_ID == [!{]* ]] || { echo "PR_RECORD_ID is empty - not sending request" >&2; exit 1; }
[[ $REF == [!{]* ]] || { echo "REF is empty - not sending request" >&2; exit 1; }
[[ $DISPOSITION == [!{]* ]] || { echo "DISPOSITION is empty - not sending request" >&2; exit 1; }
curl -sf -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  -H "Content-Type: application/json" \
  "$SHIPWRIGHT_TASK_STORE_URL/prs/${PR_RECORD_ID}/findings" \
  -d "$(jq -n --arg ref "$REF" --arg disposition "$DISPOSITION" --arg evidence "$EVIDENCE" \
        '{ref: $ref, disposition: $disposition, source: "review", evidence: $evidence}')" \
  >/dev/null 2>&1 || echo "⚠ ledger POST failed for $REF — continuing (non-fatal)"
```

A failed POST (non-2xx, timeout, any curl error) is non-fatal: log the warning and continue. Issuing it is not optional,
and every ledger POST of the pass **must complete before Step 11b's `/prs/:id/complete` call**. A ledger entry landing
after `/complete` stamps `reviewedAt` makes `agent/src/check-review.ts`'s `hasFreshLedgerFinding` (PFL-3.1) treat it as new
information and re-claim the PR on the next tick (evidence: commit `345521154`).

## Call sites

| Site | When | `REF` | `DISPOSITION` | `EVIDENCE` |
|---|---|---|---|---|
| Step 5, PFL-2.1 | A `CURRENT_USER` review before head excluded by `isSelfCleanApprove(review, CURRENT_USER)` | `reviewRef(review)` | `resolved` | `Self-review is a clean APPROVE with no blocking findings.` |
| Step 5, PFL-2.1 | Excluded by `isSupersededBySelfReview(review, allReviews, CURRENT_USER)` | `reviewRef(review)` | `superseded` | `Superseded by a later clean self-review submitted at {laterReview.submittedAt}.` |
| Step 7, PFL-2.1 | Each parsed `priorFindingsStatus[]` entry with `resolved: true` | `entry.ref` | `resolved` | `entry.evidence`, verbatim |
| Step 11, PFL-5.2 | Direct post succeeded, `SELF_REVIEW=true`, `UNADDRESSED_FINDINGS=false`, `CURRENT_PASS_HAS_BLOCKING_FINDINGS=false`, `SUBMITTED_AT` set | `${headRefOid}@${SUBMITTED_AT}` | `resolved` | `Self-review is a clean APPROVE with no blocking findings (recorded at post time, PFL-5.2).` |

The PFL-2.1 writes persist judgments already made; they do not change `priorQualifyingReviews` or any decision. Entries
with `resolved: false` are not posted. PFL-5.2 exists because a PR whose only review is a clean self-approve never gets a
later pass, so PFL-2.1 would never ledger it and `isResolvedByLedger` would stay false forever. It fires only on the
direct-post path (`{% cmd shipwright:review-staged %}` does not populate `SUBMITTED_AT`).

## Prior qualifying reviews (PVD-1.2)

A review is a prior qualifying review when ALL hold: `state` is `COMMENTED` or `CHANGES_REQUESTED`; `body` is non-empty;
`author.login === CURRENT_USER`; `commit.oid !== headRefOid` (before head — the opposite of Step 9.5's at-head filter);
and NOT excluded by `isSelfCleanApprove` or `isSupersededBySelfReview` (DRO-1.2), reused exactly as exported from
`compute-unaddressed-findings.ts`. It intentionally does not apply Step 9.5's unresolved-thread branching or
`isAddressedByAuthorReply`: the subagent makes its own resolved/not-resolved call per entry.

`ref` comes from the exported `reviewRef(review)`: the review's FULL `commit.oid` plus `submittedAt`, joined by `@`
(`${review.commit.oid}@${review.submittedAt}`) — never a short SHA, because `isResolvedByLedger` (PFL-3.2) does an exact
string match on this format.

## What Step 9.5 counts as unaddressed (summary)

A PR has unaddressed findings when either holds:

- An unresolved review thread (`isResolved == false`), unless a later PR-author reply within it addressed it (URT-1.1,
  `isThreadAddressedByAuthorReply`).
- A `COMMENTED`/`CHANGES_REQUESTED` review with a non-empty `body` at head, unless it is:
  - a clean self-APPROVE (`isCleanApproveBody`, CPF-2.1: body starts with `APPROVE` or carries a `Verdict: APPROVE` label);
  - addressed by a later PR-author PR-level comment with every inline thread resolved (CPF-2.3, author scoped to the real
    `prAuthor`, RAS-1.1);
  - an earlier self-review superseded by a later, genuinely clean self-review (DRO-1.2);
  - attested `resolved`/`superseded` in the findings ledger by a `source: "review"` entry whose `ref` matches
    (`isResolvedByLedger`, PFL-3.2; not gated on self-authorship); or
  - rejected by a patch-source ledger entry (`isRejectedByPatchLedger`, PHS-1.2: `reviewRef` for review bodies,
    `threadRef` for inline threads).

Each ledger entry is judged independently: a fresh, unrelated blocking finding elsewhere does not prevent an
already-verified resolution from being excluded (that fresh finding still forces `COMMENT` via
`currentPassHasBlockingFindings`). The gate is computed live from the Step 5.5 GraphQL data at post time; it is not
persisted as a dedup field.

## Review pass record (Step 11a)

One `POST /prs/${PR_RECORD_ID}/review-passes` per pass, sent by the script in step 4 (never a hand-built call; other calls here set the id in the same Bash call) (quality-recording-2.2). It runs once, after the review POST and
every ledger POST (so the posted comment ids exist) and before Step 11b's `/complete`. Staged reviews (`auto_post_reviews`
false) post nothing, so they write no pass, except when the private-detail check rewrote a finding
([private-detail-check.md](private-detail-check.md)). Re-sending the same commit replaces the pass (`200`), so a retry never
duplicates rows. The record is observation only: it never re-scores adherence or changes the verdict.

1. Fetch the posted comments: `gh api "/repos/{org}/{repo}/pulls/{pr}/reviews/$(jq -r .id /tmp/pr_post_{pr}.json)/comments"`
   and keep `{id, path, line}` per comment (`[]` when the fetch fails; findings then record no `commentId`).
   **Thread ids (Step 11b read):** with the comments in hand and at least one inline comment posted, make ONE GraphQL call:
   `gh api graphql -f query='query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100){nodes{id comments(first:50){nodes{databaseId}}}}}}}' -F o={org} -F r={repo} -F n={pr}`.
   Map each posted comment's `id` to the thread node `id` whose `comments.nodes[].databaseId` equals it, and add that as `threadId`
   on the matching `postedComments` entry (the script copies it onto the finding row with the same `path`/`line` match as
   `commentId`). Any failure (non-zero exit, GraphQL `errors`, malformed output) prints `Warning: review thread id read failed — continuing (non-fatal)`,
   leaves `threadId` off every entry, and the pass is still written without thread ids; it never fails the run. Findings folded
   into the review body (no file/line) have no inline comment and get no thread id. The task store keeps it as a nullable `threadId` on the finding row.
2. Assemble the input from main-thread data. Pass `commitSha` (`headRefOid`), `verdict`
   (`verdictLabel`), `reviewers` (configured entries, `type[@model]`), `fallbackModel` (the model the command resolved for
   dispatch, per step7-dispatch.md), `verifierRan`, `findings[]` and `postedComments`. Each `findings[]` entry is
   `{title, file, line, sources, posted, substantiated}`: every merged finding including those the verifier dropped, `sources`
   from the merge `sources` side map (a single reviewer: its own type), `posted` true when Step 8 kept it, and
   `substantiated` the verifier's verdict (`null` when none). Also pass `severity`, `category` and `confidence` per finding, taken from the MERGED finding (multi-reviewer.md: the highest `severity` in the group, that member's `category`, the group's maximum `confidence`), including findings held advisory; the script passes them through, omits any that is missing or invalid (`severity` must be `critical|important|suggestion`, `confidence` a number 0-100, `category` a non-blank string, stored as given), and the task store keeps them as nullable columns on the finding row. Also pass `criteriaCoverage` per finding from the verifier's verdict (`named`, `not_named` or `no_task`, a judgment of whether the linked task's text named the finding; the script omits any other value). For a PR with no linked task the verifier is told there is none and returns `no_task`, so record `no_task`; set top-level `linkedTask: false` when the PR has no linked task and the script records `no_task` on every finding that has no verifier judgment, even when the verifier did not run; otherwise, when the verifier did not run, omit the field. Optionally add `siblingsRelied` (the merged union of the
   finding's `siblingRepos`) per finding, and a top-level `siblingsOpened` map of reviewer type to the siblings that reviewer
   opened. A finding held per siblings.md also carries `advisory: true` with `posted: false` (the script then records `advisory: true`, forces `posted` false and gives it no `commentId`; it is omitted otherwise, including in `enforce`); the script emits `siblingsRelied` per finding row and `siblingsOpened` per outcome only when non-empty. `verifierRan` is true only when the verifier returned
   verdicts; skipped (single reviewer, one surviving response) or failed means every finding records `unverified`.
3. The script counts each reviewer's `returnedCount` as the merged findings naming it in `sources`, so `survivedCount`
   (of those, not dropped) and `postedCount` (of those, posted) share its unit. It emits one outcome per configured
   reviewer (zero counts as `0`), the merged `totalFindings` (verifier drops
   excluded), and one finding row each with `reviewers`, `verification` (`verified|dropped|unverified`), `posted` and
   `commentId` (matched by `path` and `line`; null for findings folded into the body).
3a. **Run stamp.** `write-review-pass.ts` adds the run stamp itself (`pluginVersion` from the plugin manifest, `stampModel` from the run's model; a null is omitted). `stampModel` is the run's model; the per-reviewer `model` on each outcome is unchanged. The store keeps the first stamp of a pass. A failed stamp sends the payload without one: it never fails the pass write or the review.
4. Write the pass with ONE command: `bun run "{% plugin_root %}/scripts/write-review-pass.ts" --pr-record-id "{PR_RECORD_ID}" '<input JSON>'` (or the JSON on stdin). Write the record id value from the claim step into the command (or into the input as `prRecordId`): each Bash call is a fresh shell, so an unexported `PR_RECORD_ID` never reaches the script, which would then only print the missing-id warning. The input is the step 2 input plus `siblingMode` (the pass's sibling mode, omitted when unknown) and `scan` (`{status, reason, durationMs}`). The script builds the payload (`build-review-pass-payload.ts`), merges the stamp, and POSTs it to `$SHIPWRIGHT_TASK_STORE_URL/prs/${PR_RECORD_ID}/review-passes` with `$SHIPWRIGHT_TASK_STORE_TOKEN`. It prints one line: `Review pass recorded ...` on success, or on a real failure `Warning: review pass write failed — continuing (non-fatal): {exact reason}` (the build error, the non-2xx status code, or a missing `PR_RECORD_ID`). It always exits 0, and any failure goes on to 11b.
