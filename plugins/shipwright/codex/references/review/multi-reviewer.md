# review: multiple reviewers (MPS-2.1, MPS-2.2, MPS-2.3)

Read this when `REVIEW_SUBAGENT_TYPE` contains a comma (`skills/review/SKILL.md` Step 7). The spine keeps the four
must-run rules: dispatch all reviewers in one parallel call, merge before any Step 8 threshold, verify with
`shipwright:finding-verifier` when more than one response survives, and verifier failure is non-fatal.

## List parsing

`REVIEW_SUBAGENT_TYPE` may hold a comma-separated list of `agent-type` names (the API accepts up to 5 entries for the
review phase). Split it on commas into `REVIEWERS`, trim whitespace around each entry, and ignore empty entries. If
`REVIEWERS` has exactly one entry (including a list that resolves to one entry after trimming, such as
`"shipwright:code-reviewer,"`), follow the single-reviewer path unchanged — everything below applies only when `REVIEWERS`
has more than one entry.

## Parallel dispatch

Dispatch every reviewer in ONE parallel fan-out of `spawn_agent` calls in one turn: a single message containing one `spawn_agent` tool (this skill instructs you to spawn the agent, so the tool accepts the call; begin its `message` with the qualified `$shipwright:<name>` mention of the agent type, with no mention for `general-purpose`, and accept a leading `$` on a configured type; set `model` to a slug, where a tier name is looked up in the Model tiers section of AGENTS.md and a slug passes through; for parallel fan-out make several `spawn_agent` calls in one turn) use per entry in
`REVIEWERS`, each with `agent-type` set to that entry, that entry's resolved `model` (the entry's model, else `TASK_MODEL` raised to `'sonnet'` when it is `haiku`, else
`'sonnet'`; see step7-dispatch.md),
`wait_agent` on the spawned agent (for a fan-out, one `wait_agent` on all targets; re-wait on a timeout until every agent is final; the child's final message is its result), and the identical prompt block and contract inputs. The fan-out is still synchronous and
blocking; there is no wakeup or poll step. Each response is parsed independently.

## Per-reviewer failure

A reviewer whose response is malformed, or whose dispatch itself fails, is retried once by re-dispatching the same
`agent-type` and model with a reminder of the schema. If the retry also fails, that reviewer fails the whole review: print one
line naming it, release the claim (`POST "$SHIPWRIGHT_TASK_STORE_URL/prs/${PR_RECORD_ID}/release"`), emit
`[skip-reason:review:reviewer-failed:{agent-type}:{pr}]` (bare subagent type, no model suffix) immediately before `[silent]`, and stop (no file, post or
PATCH, no later steps). Survivors are not merged and no built-in reviewer is substituted.

## Merge (MPS-2.2)

With more than one surviving response, merge them into ONE response before Step 8; a single surviving response skips the
merge. Merge BEFORE applying any policy threshold.

- **Duplicate rule.** Two findings are duplicates when ALL of: (1) identical `file`; (2) lines within a 3-line window
  (`abs(a.line - b.line) <= 3`; a `null` line matches only another `null` line on the same file); (3) title similarity —
  after lowercasing and stripping punctuation, one title contains the other, or the token sets share Jaccard overlap
  >= 0.6. Group transitively (if A~B and B~C, all three are one group).
- **Collapse each group** into one finding: keep the member with the highest `severity` (`critical` > `important` >
  `suggestion`), breaking ties by highest `confidence`, and use that member's `title`, `file`, `line`, `category`,
  `description`, and `suggestion`. Set the merged `confidence` to the group's maximum. Severities never average.
- **Agreement count.** Record `agreement` = the number of DISTINCT reviewers that reported a member of the group, in a
  main-thread side map keyed by the merged finding. It is NOT added to the finding object; use it only to break ties when
  Step 8 applies the `max_findings` cap (higher `agreement` kept first among equal severity and `confidence`).
- **Source types.** In a second main-thread `sources` side map keyed by the merged finding, record the source subagent
  types: the `agent-type` of every reviewer that reported a member of the group, in configured order. On merge keep the
  union of the subagent types of all group members (never only the winning member's). Like `agreement`, it is not added to
  the finding object, so the review contract output shape is unchanged.
- **Sibling repos relied on.** In a third main-thread side map keyed by the merged finding, keep the UNION of the
  `siblingRepos` of every member of the group (deduplicated, first-seen order), not only the winning member's. Like
  `sources`, it is not added to the finding object. Also keep, keyed by reviewer type, the union of each reviewer's
  `siblingsOpened` (a `siblingsOpened` side map; reviewers that omit it contribute nothing).
- **Held outside `enforce`.** A merged finding whose `siblingRepos` union is non-empty is held as advisory in `report` and `report-private` (Step 8, siblings.md): it still goes into the pass payload with `advisory: true`, `posted: false` and its `siblingsRelied`.
- **Non-duplicates** pass through unchanged, with `agreement` = 1 and `sources` = the one reviewer that reported it.
- **`priorFindingsStatus[]`.** Merge conservatively, per `ref`: `resolved: true` only if EVERY surviving reviewer that
  returned an entry for that `ref` attested `resolved: true`; if any said `false`, the merged entry is `resolved: false`
  with `evidence` from a `resolved: false` reviewer. A reviewer that omitted the `ref` does not count as attesting
  resolved. Emit exactly one entry per input `ref`.
- **`riskAssessment` (RSK-2.1).** Keep each surviving reviewer's `riskAssessment` in `RISK_ASSESSMENTS` and take the union
  of their `factors[]` (`compute-risk-rating.ts` de-duplicates and raises the level itself). Not added to findings.
- **Other fields.** `strengths[]` is the de-duplicated union; `recommendation` is `COMMENT` if any surviving reviewer said
  `COMMENT`, else `APPROVE`; `summary` and `recommendation_reason` come from the reviewer that supplied the
  highest-severity finding (else the first surviving reviewer).

The merged object conforms to the unchanged review contract shape, so Steps 8-11 consume it exactly as a single
reviewer's response.

## Verify (MPS-2.3)

Runs only when `REVIEWERS` had more than one entry AND more than one surviving response was merged; after the Merge and
BEFORE any policy threshold. The verifier is a fixed built-in: dispatch `shipwright:finding-verifier` — never read from
config, no `phaseMethodology` key — with `model: TASK_MODEL ?? 'sonnet'` (unchanged: the verifier does not use per-reviewer models) and `wait_agent` on the spawned agent (for a fan-out, one `wait_agent` on all targets; re-wait on a timeout until every agent is final; the child's final message is its result), passing the `diffPath`, `filesPath` and `claudeMdPath` (paths only, never the pasted diff) and the same `siblingReposPath` (when set) and `repoVisibility` as the reviewers, the same `dependencySourcesPath` (when set) with its rules ([dependencies.md](dependencies.md)), the linked task's description and acceptance criteria as `taskText` (the same text the reviewers got as `acceptanceCriteria`; omit it when the PR maps to no task, and the verifier then returns `no_task`), and the merged `findings[]` each tagged with its `index`. It returns
`{"verdicts": [{"index", "substantiated", "evidence", "criteriaCoverage"}]}`. `criteriaCoverage` (`named`, `not_named` or `no_task`) is a judgment of whether the task text named the finding's concern; it never changes `substantiated` or what is dropped.

- Drop every merged finding whose verdict is `substantiated: false`, and remove it from the `agreement` side map and from the
  `sources` side map. Count each dropped finding toward the dropped by verifier total of every reviewer in its `sources`
  entry before removing it. Findings with `substantiated: true`, or with no verdict, are kept.
  A dropped finding does not settle a pattern hit: the main thread still decides it ([pattern-lens.md](pattern-lens.md) "Settle every hit"). A finding it
  writes itself has empty `sources` and carries no `Reported by` line.
- The verifier can only drop findings: it never adds findings or alters `severity`, `confidence`, or any other field.
- **Non-fatal failure.** If the dispatch fails or the output is malformed (no retry), keep the merged findings unverified
  and print `finding verifier failed; using unverified merged findings`. Verifier failure never blocks Step 8.

## Reviewer attribution (Step 8-10)

Only when more than one reviewer was configured and more than one response merged; a single-reviewer review is unchanged
and omits all of this.

- **Per-reviewer counts (Step 8).** Tally for each reviewer from the `sources` side map: returned (findings that reviewer
  reported before merging), posted (kept findings whose `sources` entry names it), withheld (removed by the confidence floor
  or the cap), and dropped by verifier. The review file's `## Reviewers` section and the roster block read these counts.
- **Reported by line.** Each entry in `comments[]` ends with its own final line `Reported by: {types}`, listing the
  subagent types from that finding's `sources` entry, comma-separated in configured order. A finding moved into the body by
  diff-line mapping carries the same `Reported by: {types}` text.
- **Roster block.** The body ends its findings with a roster block: a `Reviewers:` line followed by one line per reviewer,
  `- type (model, N findings|no findings)`, never joined onto one line. It lists every configured reviewer in configured
  order, where N is that reviewer's posted count (`no findings` when it is zero). It goes after the lead-in label line and
  the findings, and before the risk details block when one is present. Example:

  ```
  Reviewers:
  - shipwright:code-reviewer (sonnet, no findings)
  - security:reviewer (opus, 1 finding)
  ```
  `scripts/compute-review-roster.ts` builds this text (Step 10.3); do not write it by hand. Command: `ROSTER=$(bun run "../../../scripts/compute-review-roster.ts" "$(jq -n --argjson reviewers "$ROSTER_REVIEWERS" --argjson sources "$MERGED_SOURCES" '{reviewers: $reviewers, sources: $sources}')" | jq -r .roster)` (`ROSTER_REVIEWERS` = configured order as `[{type, model}]` with each resolved model; `MERGED_SOURCES` = the merged `sources` map of the posted findings). Append `ROSTER` to `BODY` and the review file after the findings and before the risk details block.
- **Pre-post check (Step 10.6).** `scripts/check-review-prepost.ts` rejects a multi-reviewer body whose roster block is
  absent or lacks a line for any configured reviewer. Single reviewer: no roster.
- **Wording.** Attribution text states only who reported what. It must not contain the word `verdict`, never reports a
  reviewer's own recommendation, and never mentions config paths. Staged reviews (`auto_post_reviews` false) carry the
  attribution through the same review JSON, so nothing extra is stored.

## Review pass record (Step 11a)

The pass payload reads the data this file defines: the configured roster (each entry's resolved `model`) and the merged `sources` side map for
each finding's `reviewers`, which also gives the per-reviewer returned counts (merged findings naming the reviewer). The sibling side maps feed the payload's per-finding `siblingsRelied` and per-reviewer `siblingsOpened`. Keep verifier-dropped findings long enough to hand to the builder with `substantiated: false`.
Mechanics: [ledger-and-findings.md](ledger-and-findings.md).
