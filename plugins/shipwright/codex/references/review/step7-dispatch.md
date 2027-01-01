# review: Step 7 dispatch details

Mechanics for `skills/review/SKILL.md` Step 7. The spine keeps the dispatch, the full input list, the failure
summary and the multi-reviewer trigger; this file holds the output shape and the abort steps. Read it when the
subagent response is malformed or fails.

## Inputs (full wording)

- **`diffPath`, `filesPath`, `claudeMdPath`** — absolute paths written by `scripts/build-review-inputs.ts` under
  `$WORKSPACE_ROOT/state/reviews/` (`pr_{pr}.diff`, `pr_{pr}_files.txt`, `pr_{pr}_claude_md.md`). Passed to every reviewer
  and to the finding verifier in place of the pasted diff, file list and AGENTS.md contents. A reviewer that cannot read
  the diff file stops with an error result, which the failure chain below treats as a failed dispatch.
- **`principlesPath`, `securityContextPath`** — written by the same script (`pr_{pr}_principles.yml`, `pr_{pr}_security.md`)
  from `origin/$base`, never from the PR head: the effective principles (with the base branch's override applied), and
  `.shipwright/security.yml` plus `SECURITY.md`. A PR that adds a public route, a sweep test or a disabled principle therefore
  cannot hide its own problem. A base branch without a file is stated in the output; an invalid base file is reported there and
  counts as absent. Passed to every reviewer. The security questions and what makes a confirmed problem block are Rule 8 of
  `agents/code-reviewer.md`.

- **`testReadinessContext`** — contents of `docs/test-readiness/test-system.md` plus the Testing section of the repo's
  AGENTS.md (gathered in Step 5.7); omit the field entirely when no test-readiness content was gathered. The subagent then
  falls back to the universal baseline in the testing-domain entries of the project's principles source, the file at
  `principlesPath`: a project-level override on the base branch at `.shipwright/principles.yml` (merged by id over the default), then the deprecated `.codex/shipwright/principles.md`, then `references/principles.yml` (relative to the plugin root); see `references/principles-pattern.md` "Resolution".
- **`Prior Findings — Requires Resolution Check`** (PVD-1.2) — only when `priorQualifyingReviews` is non-empty: each prior
  qualifying review's `ref` and full `body`. Instruct the subagent that, for each entry, it must explicitly assess whether
  the issue that review originally described is still present in the current diff, and return one `priorFindingsStatus[]`
  entry per input `ref` (see the Output Format section of `agents/code-reviewer.md`). Omitted, never passed empty — the
  same rule as `acceptanceCriteria` and `testReadinessContext`.
  When an entry carries `originalText` (its posted text was the privacy-rewritten fixed sentence), pass it as that entry's
  private original and tell the subagent to judge the original, not the fixed sentence; it must not be quoted in the
  review (Step 10.4 rewrites any finding that does).
  When an entry carries `originalUnavailable: true`, tell the subagent its original could not be read: it must not judge it
  against the diff or match it to any other finding, and returns `resolved: false` with `evidence` starting `Original unavailable`.
- **`siblingReposPath`** (optional) and **`repoVisibility`** — see [siblings.md](siblings.md). `siblingReposPath` is the
  absolute path of `pr_{pr}_siblings.txt`, omitted when there are no siblings; `repoVisibility` is always passed. Both go to
  every reviewer and to the finding verifier.
- **`dependencySourcesPath`** (optional) — see [dependencies.md](dependencies.md). The absolute path of
  `pr_{pr}_dependencies.txt`, omitted when the prepare step returned no file. Passed, with that file's reviewer rules, to every
  reviewer and to the finding verifier.
- **`patternLens`** (optional) — Step 5.9's lens, with its reviewer rules (self-exemption, pattern-hit severity, second
  implementation, Security model, silence) in [pattern-lens.md](pattern-lens.md) "Reviewer inputs". Passed to every reviewer when
  the lens applied or `selfExemption` is non-empty; omitted otherwise.

## Output shape

The subagent returns a JSON object with `summary`, `findings[]`, `strengths[]`, `recommendation`,
`recommendation_reason`, and — whenever the `Prior Findings — Requires Resolution Check` input was passed —
`priorFindingsStatus[]`, an array of `{ ref, resolved, evidence }` entries, one per prior qualifying review passed in.
`ref` identifies which prior review the entry addresses (matching the `ref` passed in), `resolved` is a boolean, and
`evidence` (required in both the `resolved: true` and `resolved: false` cases) is a `file:line` reference or diff excerpt
proving the fix, or explaining why the issue is not resolved. Parse the full response and carry the data into Step 8 and
Step 9 (Step 9's "Prior Findings Resolution" table is populated from `priorFindingsStatus[]`).

`PRIOR_FINDINGS_STATUS_JSON` is that parsed array as compact JSON (`[]` when the field is absent); Step 9.5 passes it to
`compute-unaddressed-findings.ts` as `priorFindingsStatus`.

**Sibling usage.** A finding may carry an optional `siblingRepos` (`org/repo` strings: the siblings it relied on) and the
response an optional `siblingsOpened` (the siblings the reviewer opened). Keep them with the parsed response for the merge
and the Step 11a pass payload. A reviewer that omits them (or returns them malformed) contributes nothing; absence is never
an error and never triggers a retry.

**`riskAssessment` (RSK-2.1).** Each response may carry an optional top-level `riskAssessment` (`{level, factors[]}`, see
`agents/code-reviewer.md`). Append every response's `riskAssessment` to `RISK_ASSESSMENTS` (a list). A reviewer that omits
it (or returns a malformed one) contributes nothing; absence is never an error and never triggers a retry.
`RISK_RATING` from `compute-risk-rating.ts` is `{level, heuristicLevel, factors, table, reason}`; if `RISK_SIGNALS` is
empty, `RISK_ASSESSMENTS` is not valid JSON, or the script errors, leave `RISK_RATING` empty and omit the Risk line and Risk
section — it never blocks Steps 8-11.

## Reviewer model resolution

Each reviewer's `model` is, in order: the entry's own `model` when it carries one (an entry naming `haiku` explicitly is
honored); otherwise `TASK_MODEL`, raised to `'sonnet'` when it is `haiku`; otherwise `'sonnet'`. The floor is therefore
`sonnet` for every reviewer except one whose entry names a model explicitly. This holds for the single-reviewer path and
for every reviewer in the multi-reviewer fan-out. A Codex slug such as `gpt-5.5` is passed through as the model. A retry reuses the same subagent type and model. The finding verifier
keeps its current model rule.

## Malformed or failed response (RVM-1.2)

If the subagent returns malformed JSON, retry once with a reminder of the schema. Treat an outright failure of the `spawn_agent` tool (this skill instructs you to spawn the agent, so the tool accepts the call; begin its `message` with the qualified `$shipwright:<name>` mention of the agent type, with no mention for `general-purpose`, and accept a leading `$` on a configured type; set `model` to a slug, where a tier name is looked up in the Model tiers section of AGENTS.md and a slug passes through; for parallel fan-out make several `spawn_agent` calls in one turn)
dispatch itself (dispatched with `wait_agent` on the spawned agent (for a fan-out, one `wait_agent` on all targets; re-wait on a timeout until every agent is final; the child's final message is its result); it errors, or `REVIEW_SUBAGENT_TYPE` names an invalid/nonexistent `agent-type` from a
misconfigured override) identically. The retry re-dispatches the exact same `REVIEW_SUBAGENT_TYPE` (same model) that failed.

If the retry still fails, the review fails: any reviewer (configured or built-in) still failing after its one retry
fails the whole review. There is no substitute reviewer and no main-thread fallback. Abort:

1. Print one line naming the reviewer.
2. Release the claim:
   ```bash
   PR_RECORD_ID="{PR_RECORD_ID}"  # literal record id from the claim output
   [[ $PR_RECORD_ID == [!{]* ]] || { echo "PR_RECORD_ID is empty - not sending request" >&2; exit 1; }
   curl -s -o /dev/null -X POST -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
     "$SHIPWRIGHT_TASK_STORE_URL/prs/${PR_RECORD_ID}/release"
   ```
3. Emit `[skip-reason:review:reviewer-failed:{agent-type}:{pr}]` (bare subagent type, no model suffix) immediately before `[silent]` and stop: no review
   file, no post, no PATCH of `reviewState` or `reviewedCommitSha`, no later steps.

Repeats need no new mechanism: the loop records a tagged silent run as a skip, and the task store blocks a PR record
after 3 consecutive skips (`SKIP_BLOCK_THRESHOLD` in `task-store/src/pull-request-service.ts`).
