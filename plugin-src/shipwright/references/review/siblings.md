# Sibling repos for reviewers (Step 5 prepare, Step 7 dispatch)

Moved out of `skills/review/SKILL.md` (see [dropped-details.md](dropped-details.md)). Siblings are the agent's other cloned
repos, kept current by `scripts/prepare-review-siblings.ts` (review-sibling-repos spec, Features 1-3). A failure anywhere in
this file is non-fatal: it never skips, delays or fails the review, and a failed prepare is treated as an empty sibling list.

## Rollout mode (`SHIPWRIGHT_REVIEW_SIBLINGS`)

The prepare script reads `SHIPWRIGHT_REVIEW_SIBLINGS`; an unset or unknown value behaves as `report`. The mode is returned as
`mode` in the prepare output and written as the first line of the siblings file (`# mode: <mode>`).

| Mode | Siblings offered |
|---|---|
| `off` | none |
| `report` | a private PR: any sibling. A public PR: public siblings only; a private sibling is not offered, even on a non-fork PR |
| `report-private` | as `report`, plus a private sibling on a public non-fork PR (general terms only) |
| `enforce` | same offer rule as `report-private` |

A fork PR never gets a private sibling in any mode. The modes differ only in what is offered here; later steps decide what a
sibling-based finding does.

## Prepare (end of Step 5, right after the claim heartbeat)

```bash
PR_VIS=$(timeout 20 gh repo view {org}/{repo} --json visibility -q '.visibility' 2>/dev/null || echo "")
SIBLINGS_JSON=$(timeout 90 bun run "{% plugin_root %}/scripts/prepare-review-siblings.ts" "$(jq -n --argjson pr {pr} --arg repo "{org}/{repo}" --arg root "$WORKSPACE_ROOT" '{mode: "prepare", pr: $pr, repo: $repo, workspaceRoot: $root}')" 2>/dev/null) || SIBLINGS_JSON='{"siblings":[],"warnings":["prepare-review-siblings failed"]}'
SIBLINGS_COUNT=$(jq -r '(.siblings // []) | length' <<< "$SIBLINGS_JSON" 2>/dev/null || echo 0)
```

It writes `$WORKSPACE_ROOT/state/reviews/pr_{pr}_siblings.txt` (first line `# mode: <mode>`, then tab separated: `org/repo`, path or `-`, visibility, commit,
commit date, status `fresh|stale|unavailable`). A sibling the visibility rules disallow is absent from the file. Print any
`warnings` on one line and continue. `SIBLINGS_COUNT` of 0 (or any failure) means no siblings.

## Dispatch inputs (Step 7, every reviewer and the finding verifier)

- `siblingReposPath` — the absolute path of `pr_{pr}_siblings.txt`. **Omitted** when `SIBLINGS_COUNT` is 0, so the prompt is
  then the same as before apart from `repoVisibility`.
- `repoVisibility` — always passed. `PR_VIS` of `PRIVATE` or `INTERNAL` → `private`; anything else, including an empty
  lookup → `public` (the stricter side). State the rule that applies:
  - `private`: the PR repo is private, so any listed sibling may be named and cited.
  - `public`: the PR repo is public, so a `public` sibling may be named and cited, while a `private` sibling may be read but
    must be described only in general terms: no repo name, path, commit, file name or quoted code.

The prompt block states four rules: (1) siblings are for reference and every finding must be about this pull request, not
about a sibling; (2) a finding that relies on a sibling cites the listed commit, unless the `repoVisibility` rule withholds
it; (3) a mismatch that relies on a `stale` sibling says the sibling was stale; (4) which `repoVisibility` rule applies.
Reviewers that ignore the inputs keep working unchanged.

## After the reviewers return (moved check)

Clones are shared, so another job can move one during the review. After every reviewer has returned, before the verifier:

```bash
MOVED_JSON=$(timeout 30 bun run "{% plugin_root %}/scripts/prepare-review-siblings.ts" "$(jq -n --argjson pr {pr} --arg root "$WORKSPACE_ROOT" '{mode: "moved", pr: $pr, workspaceRoot: $root}')" 2>/dev/null | jq -c '.moved // []' 2>/dev/null) || MOVED_JSON='[]'
```

Skip it when `SIBLINGS_COUNT` is 0. Each `{repo, listed, now}` entry means that sibling's commit changed: record both commits
(`listed` and `now`, `now` may be null when the clone is unreadable) under the review file's `## Sibling repos` section, and
have `{% include agent-finding-verifier %}` re-check the findings that rely on that sibling, passing the same two inputs plus `taskText` (the same task text the
reviewers got as `acceptanceCriteria`, omitted when the PR maps to no task, so a PR with a linked task never records `no_task`). Pass
`dependencySourcesPath` (when set) and its rules ([dependencies.md](dependencies.md)) to this re-check too. The
single-reviewer path has no verifier otherwise; run it there only when something moved. The verifier's usual rules and its
non-fatal failure handling apply, and the review is still posted.

## Recording stale and unavailable siblings

- **Review file** (Step 9): a `## Sibling repos` section listing every sibling with status `stale` or `unavailable` and every
  moved sibling with both commits. Omit the section when there is nothing to record.
- **Posted body**: when any sibling was `stale` or `unavailable`, append one sentence after the `Verdict:` label (same place
  as the Step 8 withheld-findings sentence), e.g. `Sibling repo org/repo was stale during this review.` Name the repo only
  when the `repoVisibility` rule allows it; otherwise write `A related repo was stale or unavailable during this review.`

## Held sibling-based findings (Steps 8 and 11a)

Mode comes from the siblings file's first line (`# mode: <mode>`; unset or unknown = `report`). A merged finding "reports
siblings" when its merged `siblingRepos` union (multi-reviewer.md) is non-empty.

- **`report` and `report-private`:** every such finding is HELD. It is not posted (no inline comment, no body text), is left
  out of the verdict, the `min_confidence` floor count, the `max_findings` cap and `CURRENT_PASS_HAS_BLOCKING_FINDINGS`, and
  is never shown to patch. It is recorded in the review pass with `advisory: true`, `posted: false` and its `siblingsRelied`.
  The posted body gets one generic sentence after the `Verdict:` label, e.g. `2 findings held for review.`, with the count
  only: no repo name, path or finding text.
- **`enforce`:** the same findings are scored and posted as normal findings; `siblingsRelied` is still recorded, with no
  `advisory` marker.
- **`off`:** no siblings are offered, so nothing is held.
- **Scan hit or failure in `report-private`:** the private-detail scan (Step 10.4) holds the findings it flags the same way: removed with no placeholder, recorded `advisory: true`, `posted: false`, counted in the generic held sentence. On a scan timeout or error it holds every finding from a reviewer that opened a private sibling (all findings when no reviewer reported its reads) and cuts the body to the `Verdict:` label, the held sentence and the roster. In `enforce` a hit keeps the fixed-sentence rewrite and a failure the fallback body.
