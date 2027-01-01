# Private-detail check (Step 10.4) and prior-finding originals (Step 5)

Moved out of `skills/review/SKILL.md` (see [dropped-details.md](dropped-details.md)). The check rewrites any finding that
reveals a private repo's code (spec Feature 4). It is mechanical: `scripts/check-review-disclosure.ts`.

## Running the check (Step 10.4)

Runs whenever the PR repo is public, but the script scans only when the sibling mode is `report-private` or `enforce`. In `off`, `report`
(the default) and unknown modes it returns `skipped` (reason `mode`) without scanning or rewriting, so the review posts as built. The
script exits early when the workspace has no private clone, so no separate clone check is needed here:

```bash
D="$WORKSPACE_ROOT/state/reviews/pr_review_{pr}.disclosure.{headRefOid}.json"
rm -f "$D"  # every run, skipped or not: this head only, never reuse its earlier run's originals, never delete another commit's
RUN_CHECK=yes
[ "$PR_VIS" = "PRIVATE" ] || [ "$PR_VIS" = "INTERNAL" ] && RUN_CHECK=no
```

A private or internal PR repo prints `10.4 private-detail check: skipped ({reason})`, leaves the review file
and `BODY` as built, and writes no disclosure file (the `rm` above has already removed this head's earlier one). Skipping is not a missed step: never emit `[missed-step:10.4]`.

Otherwise it runs once after Step 10 has written `$WORKSPACE_ROOT/state/reviews/pr_review_{pr}.json`, for posted and staged reviews
alike. The diff goes in on stdin (it can exceed the argument limit):

```bash
F="$WORKSPACE_ROOT/state/reviews/pr_review_{pr}.json"
SIB_MODE=$(sed -n '1s/^# mode: //p' "$WORKSPACE_ROOT/state/reviews/pr_{pr}_siblings.txt" 2>/dev/null)  # empty: no mode line, so the script falls back to SHIPWRIGHT_REVIEW_SIBLINGS
ELIGIBLE=null  # report-private: JSON [{path, line}] of the inline findings from reviewers whose siblingsOpened lists a private sibling
CHECK=$(git diff "origin/$base"...HEAD | jq -Rs --slurpfile review "$F" --arg repo "{org}/{repo}" --arg root "$WORKSPACE_ROOT" --arg mode "$SIB_MODE" --argjson eligible "$ELIGIBLE" --argjson pr {pr} '{review: $review[0], repo: $repo, prNumber: $pr, workspaceRoot: $root, diff: ., eligible: $eligible} + (if $mode == "" then {} else {mode: $mode} end)' \
  | timeout 120 bun run "${CLAUDE_PLUGIN_ROOT}/scripts/check-review-disclosure.ts" 2> >(tee "$WORKSPACE_ROOT/state/reviews/pr_review_{pr}.disclosure.err" >&2)) || CHECK=""
STATUS=$(jq -r '.status // "error"' <<< "$CHECK" 2>/dev/null || echo error)
REASON=$(jq -r '.reason // "error"' <<< "$CHECK" 2>/dev/null || echo error)
DURATION_MS=$(jq -r '.durationMs // 0' <<< "$CHECK" 2>/dev/null || echo 0)
```

`mode` is the sibling mode from the siblings file's first line (`# mode: <mode>`, siblings.md). When the file or its mode line is missing, `mode` is left out of the input (never defaulted here), so the script reads `SHIPWRIGHT_REVIEW_SIBLINGS` and an `enforce` agent still scans. `eligible` matters only in `report-private`: set `ELIGIBLE` to the `[{path, line}]` of the inline findings from reviewers whose `siblingsOpened` lists a private sibling (`[]` when reviewers reported their reads and none opened one); leave it `null` when no reviewer reported its reads, so every finding is eligible on a failure.

Result: `{status, reason, durationMs, review, rewritten: [{kind, path?, line?, original}], held?: [{path, line}]}`, always exit 0. `reason` is `none`, `hit`, `timeout`, `error` or `mode` (skipped: the mode needs no scan); the search reads tracked files only (`git grep`). Stderr (including the proof line) is teed to `pr_review_{pr}.disclosure.err` (local) so a failure can be diagnosed.

The file name carries the head commit. The `rm` removes only the current head's file, and runs first every time, before the `RUN_CHECK` gate: a file left by an
earlier run of this same commit must not be read by Step 11 when this run is `unchanged`, `error` or `skipped`. Files for older commits stay,
so a later run never deletes the only copy of an earlier commit's originals.

- `rewritten` or `fallback`: save `CHECK` to `$D` (`pr_review_{pr}.disclosure.{headRefOid}.json`) (local only; it holds the originals), write
  `.review` over `pr_review_{pr}.json`, and set `BODY` to `.review.body`. Steps 10.5, 10.6 and 11 use that file and `BODY`.
  The file is the posted JSON, so it must carry the rewritten text only; the originals live in the disclosure file and
  the review pass, never in the posted JSON.
- `held` (`report-private` only): a scan hit removes the flagged findings, and a scan failure (timeout or error) removes the eligible ones. No placeholder sentence is ever written: the held count is added to the body's existing `N findings held for review.` sentence (Step 8's), or one is added after the `Verdict:` line, so the body never carries two. On a failure, unless `eligible` is `[]`, the body is also cut to the `Verdict:` label, the held sentence and the roster, and the cut body is one more `held[]` entry (`path` and `line` null). Save `CHECK` to `$D`, write `.review` over the file and `BODY`, and record every `held[]` finding with `advisory: true`, `posted: false` (siblings.md); patch never sees them, so its withheld-finding handler is unchanged, and a failed scan never blocks the PR.
- `enforce` (the only other mode that scans): a hit rewrites with the fixed sentence, a failure gives `fallback`. The fallback body keeps only the `Verdict:` label (never the summary: `fallback` runs only when the scan timed out or errored, so the summary was never checked and could name private details), then `N findings replaced.`, the fixed sentence and the roster.
- `unchanged`, `error`, an empty or unparseable `CHECK`, or a timeout: leave the file and `BODY` as built. Set `STATUS` to
  `error` when nothing parseable came back. Never abort, never retry in a loop, never stop the review, and never
  emit a `[missed-step:10.4]` line.
- The script prints `10.4 private-detail check: {STATUS} ({REASON}, {DURATION_MS} ms)` itself (stderr) when it runs, so do not print it again; `skipped` (reason `mode`: the mode is not `report-private` or `enforce`) leaves the file and `BODY` as built. Print `10.4 private-detail check: skipped ({reason})` when the conditions above do not hold.

## Keeping the original

The local disclosure file keeps every original. The review pass gets them as `originalText`: pass the disclosure file's
`rewritten[]` to `write-review-pass.ts` as `rewritten`; it pairs each comment original with the finding at the
same `file` and `line`, and a body original with a finding folded into the body. `originalText` appears only on rewritten
finding rows.

- Scan record: pass `{status, reason, durationMs}` from the check as `scan` to `write-review-pass.ts`; it is stored as `privateScanStatus`, `privateScanReason` and `privateScanDurationMs` on the pass. A `skipped` or `not_recorded` pass has no scan time, so the usefulness view leaves its duration out of the p50/p95.
- Every pass has a status. The check also saves `{status, reason, durationMs}` (never review text or originals) to `~/.shipwright/scan-results/{org}__{repo}_{pr}_{headRefOid}.json`. When no `scan` is passed, `write-review-pass.ts` uses that saved result for this PR and head, else records `skipped` (reason `not_public`) for a private or internal PR repo, else `not_recorded`.
- Posted review: Step 11a as usual.
- Staged review: no pass is written today, so when the current head's disclosure file lists rewrites, write the pass at staging time
  (`POST /prs/${PR_RECORD_ID}/review-passes` through `write-review-pass.ts`, never a hand-built call in another Bash call; `commitSha` = `headRefOid`, `staged: true`, no `postedComments`) before the
  staging PATCH. `staged: true` records every finding `posted: false`, so the posted-comment scorer never reads the
  staged pass as a posted review with missing comment ids.
  The warning `Warning: review pass write failed — continuing (non-fatal)` prints only on a real failure (build exits non-zero, POST non-2xx, no `PR_RECORD_ID`); a failed build skips the POST. A staged review with no rewrites writes no pass.

## Prior findings that hold the fixed text (Step 5)

When a prior qualifying review body, or an unresolved thread comment, contains `FIXED_TEXT` (exported by
`check-review-disclosure.ts`; whitespace-normalized match), the reviewer cannot confirm the problem is fixed from the
fixed sentence. Read the original:

1. `GET $SHIPWRIGHT_TASK_STORE_URL/prs/${PR_RECORD_ID}/review-passes?commitSha={review.commit.oid}` (the commit the prior
   review was made on), with the id set in the same Bash call:
   ```bash
   PR_RECORD_ID="{PR_RECORD_ID}"  # literal record id from the claim output
   [[ $PR_RECORD_ID == [!{]* ]] || { echo "PR_RECORD_ID is empty - not sending request" >&2; exit 1; }
   curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
     "$SHIPWRIGHT_TASK_STORE_URL/prs/${PR_RECORD_ID}/review-passes?commitSha={review.commit.oid}"
   ```
2. For a thread, take the `findings[]` row whose `file` and `line` match the thread's `path` and `line`; for a review
   body, take every row of that pass with a non-null `originalText`.
3. Add the result as `originalText` on that entry of `priorQualifyingReviews` (a thread becomes an entry with its
   `threadRef` and comment body). Step 7 passes it to the reviewer next to `body` ([step7-dispatch.md](step7-dispatch.md)).

If any part cannot be read (non-2xx, no pass, no matching row, null `originalText`, no `PR_RECORD_ID`), never fail or
skip the review and never guess: the entry has no readable original, so mark it `originalUnavailable: true` and continue
with the posted text as a label only (the fixed sentence says nothing about the problem). The prior-finding status for
that entry says `Original unavailable`: the review carries the finding forward as unknown. It is never resolved, never
marked addressed or not addressed, and never matched to a different current finding, whatever the diff now shows. Later
output goes through Step 10.4 like any other, so the original never reaches the posted JSON.
