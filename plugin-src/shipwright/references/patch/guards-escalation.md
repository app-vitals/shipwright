# patch: findings-lane escalation guards (CDH-1.2, RPF-1.3)

Mechanics for `skills/patch/SKILL.md` Steps 5a.6b, 5a.6c and 5a.7. Both run after the 5a.6 claim and before
the 5b dispatch, in that order. The trigger checks and stop rules are in the spine; this file holds
the matching fine print, exact strings and the thread-resolution mutation. Both escalate through
[escalation-pattern.md](../escalation-pattern.md)'s shared PATCH/comment/release
sequence (which blocks the PR record, not the task), sending that step's `reasonCode`, using `PR_TASK_ID` from Step 2.1 for model resolution and `PR_RECORD_ID` from the 5a.6 claim, with the
"resolve all unresolved threads" step inserted at that sequence's site-specific hook (step 3, between
the comment and the claim release).

## Shared: resolve all unresolved inline threads

Run for the Thread ID of **every** thread in Step 3a's `reviewThreads.nodes[]` with
`isResolved == false` — not only the matching ones. Step 3a's query has no field linking a thread to
the review that raised it, and leaving any thread unresolved would re-qualify the PR for List A next
cycle and re-fire the same escalation forever. The escalation comment already tells the human
everything was escalated, so there is no silent-dismissal risk. None unresolved → nothing to do.

**Exception:** skip every thread in `WITHHELD_ITEMS` (set by 5a.6c). A withheld thread stays unresolved so
the person sees it; 5a.6c's escalation already covers it, so it cannot loop silently.

```bash
gh api graphql -f query='
mutation {
  resolveReviewThread(input: {threadId: "{thread.id}"}) {
    thread { isResolved }
  }
}'
```

## Step 5a.6b: `{% include config-root %}/**` path escalation (CDH-1.2)

{% include config-root-guard-lead %}, so a fix
subagent can never make such an edit; without this check the PR loops through 5b every cycle
(rooted in app-vitals/shipwright#3366). It fires on the **first** round — a `{% include config-root %}/**` write is
structurally unfixable, so there is no reason to wait for 5a.7's second round.

Scan every finding contributing to List A membership (unresolved `reviewThreads.nodes[]` and the
qualifying COMMENTED/CHANGES_REQUESTED review bodies):

- **Inline thread finding**: the thread's first comment `path` starts with `{% include config-root %}/`. This is the
  reliable signal.
- **Review-body fallback** (no inline thread): the body mentions a `{% include config-root %}/`-rooted path **inside an
  inline code span** (backtick-delimited, contents starting with `{% include config-root %}/`) **and** that span is in
  the **same sentence** as a remediation verb — `edit`, `update`, `change`, `modify`, `rewrite`,
  `add`, `remove`, `delete`, `fix`, in any inflection (`edits`/`editing`/`edited`, ...). A sentence is
  the text between sentence-ending punctuation *followed by whitespace* (`. `, `! `, `? `) or a line
  break; the dot inside `{% include config-root %}/` is never a boundary. A bare `{% include config-root %}/` substring is **not** enough —
  review agents cite `{% include config-root %}/` files as *context* for ordinary fixes. Genuinely ambiguous → **do not
  match** (a false negative only runs the normal fix; a false positive strands a fixable PR in HITL).

**No match** → print `5a.6b {% include config-root %}/** check: no match` and continue to 5a.7.

**Match** → do not dispatch this cycle; skip 5a.7 and 5b. Escalate:

- **`{blockedReason}`**: `"structurally unfixable — finding requires a write under {% include config-root %}/**, which {% include config-root-blocker %} — blocked"`
  (**`{reasonCode}`**: `structurally_unfixable`)
- **`{comment_body}`**: "This finding requires editing a file under `{% include config-root %}/**`, which {% include config-root-blocker-wrapped %} in automated runs — no automated fix is possible here. Flagging for a
  human to make the change directly instead of looping on a fix attempt that can never succeed."
- **`{temp_file_slug}`**: `claude-dir` (temp file: `/tmp/shipwright-patch-claude-dir-{pr}.txt`)
- **Hook step**: resolve all unresolved inline threads (above), before releasing the 5a.6 claim.

After releasing the claim, print:

```
⏸ PR #{pr} — finding requires a {% include config-root %}/** write, which the CLI cannot make — escalating to
HITL (task {PR_TASK_ID or "none"}). Skipping fix dispatch for this cycle.
```

Then end the findings lane (continue to Step 6).

## Step 5a.6c: withheld-finding hand-off

When review rewrote a finding for privacy, the posted text is the fixed sentence exported as `FIXED_TEXT`
by `scripts/check-review-disclosure.ts`: "This change does not match code in another repository. Details
are in the private review record." Patch writes public comments, commits and code, so it must never see
the original and cannot act on the fixed text. Without this check the fixed text would be rejected as a
wrong finding and its thread closed.

Scan the unresolved `reviewThreads.nodes[]` comment bodies and the qualifying COMMENTED/CHANGES_REQUESTED
review bodies for that exact sentence (whitespace-normalized). Skip a review body whose ref
`{review.commit.oid}@{review.submittedAt}` has a `resolved` entry in Step 3a's `PR_FINDINGS_JSON`:
`{% cmd shipwright:unblock %}` writes that entry when a person has handled it, since a review body has no thread
to resolve. Do not call `GET /prs/:id/review-passes`
or read any review pass: the original is for a human, through `{% cmd shipwright:unblock %}`.

**No match** → print `5a.6c withheld-finding check: no match` and continue to 5a.7; the findings lane
runs exactly as before.

**Match** → record the matched threads (thread id and path) and review-body refs as `WITHHELD_ITEMS`, and
take them out of the lane's inputs: they are not findings, so they never reach 5a.7, the 5b prompt, a
rebuttal, a resolve mutation or the ledger. Then branch on what is left:

- **Other findings remain** (any unresolved List A thread or qualifying review body that is not in
  `WITHHELD_ITEMS`) → the lane keeps going: continue to 5a.7 and 5b over those findings only. Once 5c and
  5c.5 have settled them, escalate for `WITHHELD_ITEMS` alone with the strings below. The withheld threads
  stay unresolved, and the hand-off print names only them.
  If 5a.7 escalates (`SAME_FINDING`) or 5b reports BLOCKED (`blocked-5c`) instead, that escalation is the
  only one for this cycle: one block and one claim release, never a second set for `WITHHELD_ITEMS`. Append
  `; finding withheld for privacy` to that block's `blockedReason` so `{% cmd shipwright:unblock %}` runs its
  withheld flow (it selects on that substring). The
  appended 5b block then sends `reasonCode` `withheld_for_privacy`; a 5a.7 block keeps `review_disagreement`. Its
  hook step leaves the `WITHHELD_ITEMS` threads unresolved, and before its claim release post the
  withheld `{comment_body}` below (with the post-once check) and add the `WITHHELD_ITEMS` thread ids and
  paths to its hand-off print.
- **Nothing else remains** → do not dispatch; skip 5a.7 and 5b, post no rebuttal and record no ledger
  entry. Escalate with the strings below, then end the findings lane.

Escalate:

- **`{blockedReason}`**: `"finding withheld for privacy — a person needs to look — blocked"`
  (**`{reasonCode}`**: `withheld_for_privacy`)
- **`{comment_body}`**: "A review finding on this pull request was withheld for privacy, so no automated
  fix is possible. A person needs to look at it."
- **`{temp_file_slug}`**: `withheld` (temp file: `/tmp/shipwright-patch-withheld-{pr}.txt`)
- **Post once per PR**: before posting `{comment_body}`, list the PR's issue comments
  (`gh api repos/{org}/{repo}/issues/{pr}/comments --paginate`) and look for one whose author is this agent
  and whose whitespace-normalized body equals `{comment_body}`. If one exists, skip the `gh pr comment`
  post and the temp file; the block, the claim release and the hand-off print below are unchanged.
- **Hook step**: none. Leave the threads unresolved so the finding stays visible to the person. The
  person resolves each withheld thread once it is handled; until then a retry matches it again and
  blocks again, so `{% cmd shipwright:unblock %}` tells them to resolve the threads before retrying. For a
  matched review body, `{% cmd shipwright:unblock %}` writes the `resolved` ledger entry on retry instead.

Neither string may quote, summarize or hint at the original; neither names a finding that was worked.
After releasing the claim, print the line below. When other findings were worked, replace the second line
with `Fixes for the other findings were handled; withheld: {thread ids and paths of WITHHELD_ITEMS only}.`

```
⏸ PR #{pr} — a review finding was withheld for privacy — escalating to HITL
(task {PR_TASK_ID or "none"}). Skipping fix dispatch for this cycle.
```

Then end the findings lane (continue to Step 6).

## Step 5a.7: second-round escalation (RPF-1.3)

A REJECTed finding gets a rebuttal comment and a `rejected` ledger entry (5c.5), which
`check-review.ts`'s `hasFreshLedgerFinding` (PFL-3.1) treats as new information, re-triggering review.
If the fresh review still raises the same issue, another rebuttal would loop forever — a genuine
human-judgment deadlock.

**Step 1 — cheap timestamp pre-filter.** For each qualifying review (`state == "COMMENTED"` or
`"CHANGES_REQUESTED"`, contributing to List A), look in Step 3a's `comments.nodes` for a comment with
`author.login == PR_AUTHOR` (from Step 2, so an allowlisted PR's real author counts — not a hardcoded
`CURRENT_USER`) and `createdAt` **before** that review's `submittedAt`. These are only **candidates**.

**Anti-pattern:** a reply predating the review is not sufficient by itself to classify a second round
or to escalate — a timestamp alone never escalates (RPF-1.5 rewrote this step after an unrelated
earlier rebuttal caused a false escalation that recurred when the HITL flag was cleared).

**Step 2 — content-correlation judgment, printed for each candidate:**

```
Candidate reply ({createdAt}): "{reply body, or a representative excerpt}"
Current finding ({review submittedAt}): "{finding text, or a representative excerpt}"
Judgment: SAME_FINDING | DIFFERENT_FINDING
Justification: {one or two sentences — what specifically makes this the same issue
  recurring, or a different issue that happens to share a timestamp ordering}
```

"Current finding's text": the qualifying review's `body` for a review-body finding; for an inline
thread finding prefer the thread's anchor — first comment's `path` and `line`, plus `body` — over
freeform prose matching. If the candidate is itself a reply in that thread, correlate on `path`/`line`
first and text second. `SAME_FINDING` = a rebuttal of the same issue the reviewer is raising again
after reading it. `DIFFERENT_FINDING` = unrelated content that merely predates the review.

No candidates → print `5a.7 second-round check: no candidate replies`.

**Any candidate judged `SAME_FINDING`** → skip the rest of Step 5: no dispatch, no new rebuttal, no
`reviewState` reset. Escalate:

- **`{blockedReason}`**: `"second-round disagreement between reviewer and automated fix — blocked"`
  (**`{reasonCode}`**: `review_disagreement`)
- **`{comment_body}`**: "This finding was already rebutted once and the review still disagrees after
  re-evaluating that rebuttal — this looks like a genuine disagreement between the reviewer and the
  automated fix, not something another automated pass will resolve. Flagging for a human decision
  instead of rebutting again."
- **`{temp_file_slug}`**: `escalation` (temp file: `/tmp/shipwright-patch-escalation-{pr}.txt` — not
  `blocked-5a7`, since it fires before dispatch rather than after a BLOCKED report)
- **Hook step**: resolve all unresolved inline threads (above) except those in `WITHHELD_ITEMS`, before
  releasing the 5a.6 claim. When `WITHHELD_ITEMS` is non-empty, this escalation also covers them: post
  5a.6c's withheld comment too (no second block or release — see 5a.6c).

After releasing the claim, print:

```
⏸ PR #{pr} — second-round disagreement detected, escalating to HITL (task {PR_TASK_ID or "none"}). Skipping rebuttal/reset for this cycle.
```

Then end the findings lane (continue to Step 6).

**Otherwise** (no candidates, or every candidate `DIFFERENT_FINDING`): a first-round finding —
proceed to 5b. RPF-1.1/1.2 behavior applies as before.

## Related: lane-6 escalation check

Step 6b.6 (CFE-1.1) reads the `blocked` state these escalations leave behind, so the CI lane does not
dispatch against a recorded HITL decision. Its mechanics are in [guards-ci.md](guards-ci.md).
