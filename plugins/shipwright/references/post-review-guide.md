# Post-Review Guide -- Submitting Reviews via GitHub API

How to build and submit a GitHub review with inline comments. Referenced by
`review.md` Steps 9-10.

---

## Diff Against the Correct Base Branch

Always diff against the PR's actual base branch, not main. Use `origin/$base`
(the remote-tracking ref) — the local branch may be stale since worktrees only
`fetch origin`, never `pull`:

```bash
base=$(gh pr view <number> --repo <org/repo> --json baseRefName -q '.baseRefName')
git diff "origin/$base"...HEAD
```

PRs targeting feature branches will show wrong diffs if compared to main.

---

## Mapping Inline Comments to Diff Lines

GitHub's reviews API only accepts `line` numbers for lines that appear in the diff.

For each finding with a `file:line` reference:

1. Get the file-specific diff: `git diff origin/<base>...HEAD -- <file>`
2. Check if the line number falls within a diff hunk
3. If yes: include as an inline comment with `path`, `line`, `side: "RIGHT"`
4. If no: move the comment to the review body instead

For new files: any line works (the entire file is in the diff).
For modified files: only lines within `@@` hunk ranges are valid.

---

## Review JSON Format

Write to `state/reviews/pr_review_<number>.json`:

```json
{
  "commit_id": "<head_sha>",
  "body": "Verdict: APPROVE — <concise one-liner>",
  "event": "APPROVE|COMMENT",
  "comments": [
    {
      "path": "path/to/file.ts",
      "line": 123,
      "side": "RIGHT",
      "body": "Comment text"
    }
  ]
}
```

### Body Guidelines

Keep the body minimal -- inline comments carry the detail. The body MUST start with the
literal phrase `Verdict: APPROVE` or `Verdict: COMMENT` (matching the verdict), followed
by a short one-liner. A good body is:

- **APPROVE**: "Verdict: APPROVE — Looks good, approved." or "Verdict: APPROVE — Looks
  good, a few suggestions inline."
- **COMMENT**: "Verdict: COMMENT — A few issues to address before merging." + one-line
  summary of the most important finding.

When findings were withheld (below `min_confidence` or over `max_findings`), append one short
sentence after the verdict one-liner, e.g. "2 findings below the confidence floor (75) and 1 over
the cap (5) were not posted." Add nothing when both counts are zero.

Don't enumerate findings in the body -- the author sees both body and inline comments.

**This literal phrase is load-bearing, not stylistic.** `agent/src/check-patch.ts`'s
`isSelfCleanApprove` matches `Verdict: APPROVE` (case-insensitive, optional `**` markdown
bold) anywhere in a review body to recognize a clean APPROVE -- this matters because
GitHub blocks self-APPROVE via the API, so a self-review's clean approval is always
posted as `event: COMMENT`. Free-form approval prose without the literal phrase (e.g.
"Clean conversion, no blocking issues.") never matches, and the patch cron then treats
the review as an unaddressed finding forever. Always lead with the `Verdict: ...` label
-- don't paraphrase it away.

**Two cases that get confused in practice** -- both select `event: COMMENT` for entirely
different reasons, but must carry different `Verdict: ...` labels:

- **Self-authored, clean.** All findings resolved (see `review.md` Step 9.5). `event:
  COMMENT` only because GitHub blocks self-APPROVE via the API -- the body must still say
  `Verdict: APPROVE`.
- **Any author, genuine unresolved finding.** A real finding remains at head. `event:
  COMMENT`, and the body correctly says `Verdict: COMMENT`.

This exact mix-up can occur across two separate PRs (one self-authored, one not): both
posted bodies reading `Verdict: COMMENT` despite clean narratives ("No blocking issues found...
checks out clean"), when actually the first case was mislabeled as the second. See `review.md`
Step 10 for the full worked example and why the mechanical decision logic was added to
prevent this confusion.

### Reviewer Attribution (multi-reviewer reviews only)

Applies only when more than one reviewer was configured and more than one response merged;
a single-reviewer review is written exactly as above.

- **Source line.** Each inline comment ends with its own final line `Reported by: {types}`
  (the subagent types that reported the finding, comma-separated, in configured order). A
  finding moved into the body by diff-line mapping carries the same text.
- **Roster block.** The body ends its findings with a `Reviewers:` line followed by one line
  per reviewer, `- type (model, N findings|no findings)`, never joined onto one line. It
  lists every configured reviewer in configured order, placed after the lead-in label line
  and the findings and before any risk details block.
- Attribution text states only who reported what: it never contains the word `verdict`,
  never reports a reviewer's own recommendation, and never mentions config paths.

### Tone

The `PR_REVIEW_<number>.md` file is a draft written for the agent's owner. The
review JSON body is addressed to the PR author. Be direct -- no filler language
("FYI", "Note:", "Just a heads up").

---

## Submitting the Review

Write the response to a temp file — never capture in a shell variable (the response JSON
contains embedded newlines that break `echo "$var" | jq` parsing):

```bash
gh api -X POST /repos/{org}/{repo}/pulls/{number}/reviews \
  --input state/reviews/pr_review_{number}.json \
  > "/tmp/pr_post_{number}.json" 2>&1
```

Parse `html_url` from the temp file:
```bash
REVIEW_URL=$(jq -r '.html_url // empty' "/tmp/pr_post_{number}.json")
```

**Never re-execute the POST to fix a parse failure** — it submits a duplicate review
that cannot be deleted or dismissed via the API.

---

## APPROVE vs COMMENT Rule

**The event/verdict decision is mechanical, not freehand** — `skills/review/SKILL.md` Step 10
computes it by invoking `scripts/compute-review-verdict.ts` with three booleans, rather than
by narrative severity judgment:

- `selfReview` — the PR's `author.login == CURRENT_USER`
- `unaddressedFindings` — Step 9.5's hard gate: real unresolved findings from BEFORE this
  review pass (unresolved prior GitHub review threads/comments)
- `currentPassHasBlockingFindings` — `true` if Step 8's threshold-filtered `findings[]` for
  THIS review pass contains any `important` (75-89) or `critical` (90-100) severity finding

`event` is `COMMENT` whenever any of those three is `true` (GitHub rejects self-APPROVE via
the API, a prior unaddressed finding exists, or a fresh blocking finding was found this pass);
otherwise `APPROVE`. The body's `Verdict: ...` label reflects the actual quality verdict:
`COMMENT` whenever `unaddressedFindings` or `currentPassHasBlockingFindings` is `true`,
`APPROVE` otherwise — regardless of why `event` was forced to `COMMENT`. See
`skills/review/SKILL.md` Step 10's full 8-row truth table and worked example.

APPROVE means the PR is clean enough to merge: no unresolved prior findings and no
important/critical finding surfaced in this pass. If there is anything blocking or
important, COMMENT so it gets addressed before the merge phase runs.

**Never use REQUEST_CHANGES** -- it blocks the PR and requires the reviewer to
dismiss. COMMENT achieves the same signal without the hard block.
