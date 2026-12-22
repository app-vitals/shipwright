# Steps 2a, 2b, 2c: approval and green checks

Mechanics for `skills/merge-lean/SKILL.md`; copied unchanged from the default `merge` skill. Paths resolve from `plugins/shipwright/references/merge/`.

### 2a. Verify PR Approval

Check the PR's review status from GitHub:

```bash
gh pr view {pr} --repo {org}/{repo} --json reviewDecision,reviews \
  --jq '{decision: .reviewDecision, approvals: [.reviews[] | select(.state == "APPROVED") | .author.login]}'
```

**If `reviewDecision` is `"APPROVED"`**: Record `approval_source = "github"` and `approvers = [list]`. Proceed to Step 2b.

**If `reviewDecision` is not `"APPROVED"`**: Read `allow_self_review` DB-first,
then hardcoded default — the same order as review.md's Step 1:
```bash
ALLOW_SELF_REVIEW=$(curl -sf -H "Authorization: Bearer $SHIPWRIGHT_AGENT_API_KEY" \
  "$SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/config" | jq -r '.allowSelfReview | select(. != null)')
```
Use `select(. != null)`, **not** `// empty` — jq's `//` treats `false` as absent, so
`// empty` would silently discard a deliberately-set `allowSelfReview: false` from the DB
and fall through to the hardcoded default. Same idiom as review.md's Step 1.

If `ALLOW_SELF_REVIEW` is empty (the DB has no record yet, or the config fetch failed), use the hardcoded
`allow_self_review` default: false. If
`allow_self_review` is true, fetch the PR's
reviews from GitHub and check if any review has a clean APPROVE body — either a leading
`APPROVE` (strip any leading markdown bold markers (`**`) first, since the review skill
posts `"**APPROVE**"`) or a `Verdict: APPROVE` label anywhere in the body (the narrative
self-review convention, case-insensitive, optional `**` around either word — mirrors
`agent/src/check-helpers.ts`'s `isCleanApproveBody`, shared by `agent/src/check-merge.ts`'s
`hasSelfApproveReview` and `agent/src/check-patch.ts`'s `isSelfCleanApprove`):

```bash
gh pr view {pr} --repo {org}/{repo} --json reviews \
  --jq '[.reviews[] | .body] | any(
    (sub("^\\s*";"") | sub("^\\*+";"") | startswith("APPROVE"))
    or test("verdict\\**\\s*:\\s*\\**approve\\b"; "i")
  )'
```

A matching review is one whose stripped body `startsWith("APPROVE")` or that contains a
`Verdict: APPROVE` label. If a matching review is found: Record `approval_source =
"self_review"` and proceed to Step 2b.
Print:
```
ℹ No GitHub approval. Proceeding on clean APPROVE review.
```

If no matching review is found (or `allow_self_review` is false), release any pre-claim
(`/prs/$PRECLAIM_RECORD_ID/release`, see Step 1), then print and stop:
```
✗ Pre-flight failed: PR #{pr} is not approved.
  GitHub reviewDecision: {decision}
  No APPROVE review found on GitHub for this PR.
  Options:
    1. Have a human approve the PR on GitHub, or
    2. Run {% cmd shipwright:review %} on the PR — once an APPROVE review is posted, re-run {% cmd shipwright:merge %}.
```

### 2b. Verify All Checks Are Green

Fetch the PR's head commit, then query the Actions API directly for every workflow run at
that SHA (Actions:Read scope — works on public and private repos with a fine-grained PAT,
unlike `statusCheckRollup`, which requires the GitHub Checks permission that fine-grained
PATs cannot be granted on private repos):

```bash
HEAD_SHA=$(gh pr view {pr} --repo {org}/{repo} --json headRefOid -q '.headRefOid')
RUNS_JSON=$(gh api "repos/{org}/{repo}/actions/runs?head_sha=$HEAD_SHA" --jq '.workflow_runs')
ALL_GREEN=$(bun run "{% plugin_root %}/scripts/is-ci-green.ts" "$RUNS_JSON")
```

No workflow-name filter is applied — every run for the head SHA is fetched and handed to the
shared `is-ci-green.ts` classifier (CIG-1.1), which dedups the runs by `workflow_id` (keeping
only the highest `run_number` per workflow) so a fixed-and-rerun workflow isn't permanently
blocked by its own stale failure. This catches every required check (e.g. `pr-title-lint`, or
any other repo-specific required workflow), not just a single named CI workflow.

A run is green when its latest-per-`workflow_id` entry has `conclusion` of `success`,
`skipped`, or `neutral`. All latest-per-workflow runs must be green, and there must be at
least one run — an empty run list is not green (fail-closed).

If `ALL_GREEN` is not `"true"` (or the run list is empty), release any pre-claim
(`/prs/$PRECLAIM_RECORD_ID/release`, see Step 1), then print and stop:
```
✗ Pre-flight failed: not all checks are green on PR #{pr} head ({HEAD_SHA[0..7]}).
  Resolve check failures before merging.
```

### 2c. Pre-flight Summary

If both checks pass:
```
✓ Pre-flight passed
  Approval:    {if approval_source == "github": "GitHub — approved by: {approvers}" | if approval_source == "self_review": "Self-review — APPROVE found in GitHub review body"}
  Checks:      all green ({HEAD_SHA[0..7]})
```

