# Steps 3a, 3b, 3c: claim, squash merge, record update

Mechanics for `skills/merge-lean/SKILL.md`; copied unchanged from the default `merge` skill. Paths resolve from `plugins/shipwright/references/merge/`.

### 3a. Claim PR Record (pre-merge lock)

Before merging, claim the PR record with `phase: "merge"`. GitHub itself prevents a PR from
being double-merged, but without this claim, two overlapping merge runs can both pass Step 2's
approval/CI checks and both proceed to merge and watch post-merge CI, risking duplicate work.

```bash
HEAD_SHA_PRE_MERGE=$(gh pr view {pr} --repo {org}/{repo} --json headRefOid -q '.headRefOid')
```

**Pre-Claim Fast Path.** If a pre-claim marker was captured in Step 1, validate it against
`HEAD_SHA_PRE_MERGE` — the live head just fetched above — before trusting it; the head can
have moved since the orchestrator claimed (Step 2's pre-flight checks take time):

- **`HEAD_SHA_PRE_MERGE == PRECLAIM_COMMIT_SHA`** (marker is current): trust it. Set
  `PR_RECORD_ID = PRECLAIM_RECORD_ID` and **skip the claim call below** — the orchestrator's
  pre-claim already holds this PR under `phase: "merge"`. Proceed directly to Step 3b
  (`PR_RECORD_ID` is reused by the post-merge update in Step 3c).
- **`HEAD_SHA_PRE_MERGE != PRECLAIM_COMMIT_SHA`** (stale marker — new commits landed between
  the orchestrator's claim and now) **or no marker present**: self-claim with the call below.
  If the marker was stale, release the stale pre-claim (`/prs/$PRECLAIM_RECORD_ID/release`)
  first.

```bash
PR_CLAIM=$(curl -s -o /tmp/pr_claim_merge.json -w '%{http_code}' -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  -H "Content-Type: application/json" \
  "$SHIPWRIGHT_TASK_STORE_URL/prs/claim" \
  -d "$(jq -n --arg repo "{org}/{repo}" --argjson prNumber {pr} --arg commitSha "$HEAD_SHA_PRE_MERGE" \
        --arg authorLogin "$PR_AUTHOR" --arg headRef "$HEAD_BRANCH" \
        --arg claimedBy "${SHIPWRIGHT_AGENT_ID:-local}" \
        '{claimedBy: $claimedBy, repo: $repo, prNumber: $prNumber, commitSha: $commitSha, phase: "merge", authorLogin: $authorLogin, headRef: $headRef}')")
PR_RECORD_ID=$(jq -r '.id // empty' /tmp/pr_claim_merge.json)
```

**If `PR_CLAIM` is `409`** (another merge run already claimed this PR at phase `merge`):
do NOT merge. Print:
```
⏸ PR #{pr} is already claimed by another merge run — skipping.
```
There is no other candidate to fall back to. Stop here.

**Otherwise** (`200` or `201`): the claim succeeded. `PR_RECORD_ID` is reused by the
post-merge update in Step 3c — no second claim call is needed. Proceed to Step 3b.

### 3b. Squash Merge

Squash merge the PR — regardless of `approval_source` from Step 2a — capturing combined
output and exit code explicitly rather than trusting an unchecked exit:

```bash
MERGE_OUTPUT=$(gh pr merge {pr} --repo {org}/{repo} --squash 2>&1)
MERGE_EXIT=$?
```

This no longer forces the merge through unconditionally: the command now defers to GitHub's
branch protection natively rather than bypassing it. In practice this rarely blocks — both
maintainer accounts are configured as `bypass_actors` on the active CODEOWNERS ruleset
(`require_code_owner_review: true`, ruleset id `18495740`) enforced on `main`, and other
repos this agent merges into may have no review requirement configured at all — so the
branch-protection-block detection below is a defensive backstop for the rare case (a PR
opened under a different identity, or ruleset config drift), not the common path.

**If `MERGE_EXIT != 0`** (the merge command itself failed — nothing to poll for), check
whether the failure is a branch-protection block:

```bash
if echo "$MERGE_OUTPUT" | grep -qi "base branch policy prohibits the merge"; then
  IS_BRANCH_PROTECTION_BLOCK=true
else
  IS_BRANCH_PROTECTION_BLOCK=false
fi
```

**Branch-protection-block case** (`IS_BRANCH_PROTECTION_BLOCK=true`, per the
`auto-bump-chart.yml` PR #1084 precedent — GitHub's GraphQL error text when a required
review is missing and no bypass applies): release the pre-merge claim from Step 3a first,
then mark the PR record `blocked` (never the linked task — blocked goes on the work item this command operates on). The `blockedReason` must name the underlying gap
explicitly — a self-review APPROVE body does not satisfy GitHub's native required-review
rule, which nothing here forces past anymore:

```bash
[ -n "$PR_RECORD_ID" ] && curl -s -o /dev/null -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_RECORD_ID/release"

if [ -n "$PR_RECORD_ID" ]; then
  curl -sf -X PATCH \
    -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
    -H "Content-Type: application/json" \
    "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_RECORD_ID" \
    -d '{"blocked": true, "blockedReason": "Merge blocked by branch protection — a self-review APPROVE does not satisfy the native GitHub required-review rule; a human must add a real approval or configure this identity as a ruleset bypass actor."}' | jq .
fi
```

Print and stop:
```
✗ Merge blocked by branch protection — PR #{pr} requires a real GitHub approval.
  A self-review APPROVE does not satisfy GitHub's native required-review rule.
  A human must add a real approval, or configure this identity as a ruleset bypass actor.
```

**Generic merge-failure case** (`MERGE_EXIT != 0` but `IS_BRANCH_PROTECTION_BLOCK=false`):
release the pre-merge claim first, then mark the PR record `blocked` (never the linked task) with a reason
referencing the captured output for diagnosis. Build the JSON body with `jq -n --arg` rather
than interpolating `$MERGE_OUTPUT` directly into a quoted string — `gh`'s error output can
contain quotes or newlines that would otherwise produce invalid JSON:

```bash
[ -n "$PR_RECORD_ID" ] && curl -s -o /dev/null -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_RECORD_ID/release"

if [ -n "$PR_RECORD_ID" ]; then
  curl -sf -X PATCH \
    -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
    -H "Content-Type: application/json" \
    "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_RECORD_ID" \
    -d "$(jq -n --arg reason "Squash merge failed — $MERGE_OUTPUT" '{"blocked": true, "blockedReason": $reason}')" | jq .
fi
```

Print and stop:
```
✗ Squash merge failed on PR #{pr}.
  {MERGE_OUTPUT}
  Check the PR on GitHub — a human may need to resolve this manually.
```

**Success case** (`MERGE_EXIT == 0`): fall through to the existing poll-for-completion step
below — the merge command succeeded, but GitHub may still take a moment to reflect the
`"MERGED"` state.

Poll for the merge to complete — check `gh pr view {pr} --json state --jq '.state'` every
5 seconds, up to 60 seconds, as `for i in $(seq 1 12); do <check> && break; sleep 5; done`
(check first, sleep inside the loop body; never start a Bash command with a standalone
`sleep N` — the harness blocks it). When the state becomes `"MERGED"`, capture the squash SHA:

```bash
SQUASH_SHA=$(gh api "repos/{org}/{repo}/git/refs/heads/main" --jq '.object.sha')
```

If the state has not become `"MERGED"` after 60 seconds, release the pre-merge claim from
Step 3a so a subsequent retry is not blocked by a stale `phase: "merge"` lock — the merge
never completed, so nothing is actually in flight:

```bash
[ -n "$PR_RECORD_ID" ] && curl -s -o /dev/null -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_RECORD_ID/release"
```

Then print and stop:
```
✗ Merge did not complete within 60 seconds (last state: {state}).
  Check the PR on GitHub — it may require a human to resolve a merge conflict or branch protection issue.
```

**Do not PATCH the task to `status: "blocked"` here.** A merge conflict is routine and
self-recoverable — `check-patch.ts`'s candidate logic already detects any `DIRTY` PR
independent of task status and fixes it automatically, no human required. Marking the task
`blocked` would hide it from candidate lists that explicitly skip PRs whose linked task is
`blocked`, even after patch resolves the conflict, stranding it until a human notices and
corrects the record by hand. Leave the task's status exactly as it was.

Print:
```
✓ Merged PR #{pr} → main
  Squash SHA: {SQUASH_SHA[0..7]}
```

Mark the task (and every bundle-mate task on `TASK_IDS`) merged via the task store — skip if
in merge-only mode:

```bash
for tid in $TASK_IDS; do
  curl -sf -X PATCH \
    -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
    -H "Content-Type: application/json" \
    "$SHIPWRIGHT_TASK_STORE_URL/tasks/$tid" \
    -d "$(jq -n --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '{"status": "merged", "mergedAt": $at}')" | jq .
done
```

### 3c. Update PullRequest Record (post-merge)

The record was already claimed pre-merge in Step 3a — `PR_RECORD_ID` is already set, so
this is a plain update against the existing claim, not a redundant claim call:

```bash
if [ -n "$PR_RECORD_ID" ]; then
  curl -sf -X PATCH \
    -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
    -H "Content-Type: application/json" \
    "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_RECORD_ID" \
    -d "{\"state\": \"merged\", \"mergedAt\": \"$(date -u +%Y-%m-%dT%H:%M:%SZ)\", \"reviewState\": \"approved\", \"commitSha\": \"$SQUASH_SHA\"}" \
    > /dev/null 2>&1 || echo "⚠ PATCH /prs/$PR_RECORD_ID failed — continuing"
else
  echo "⚠ Failed to upsert PullRequest record — continuing"
fi
```

Release the claim now that the merge and record update are done, so the PR is not held
until the claim TTL (the post-merge CI watch below does not need it):

```bash
[ -n "$PR_RECORD_ID" ] && curl -s -o /dev/null -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/prs/$PR_RECORD_ID/release"
```

