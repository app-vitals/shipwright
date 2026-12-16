# Sibling Repos in Review — Plan

**Session**: review-sibling-repos
**Date**: 2026-12-16
**Spec**: [PRODUCT-SPEC.md](PRODUCT-SPEC.md) (spec 1)
**Home repo**: app-vitals/shipwright
**Repos**: app-vitals/shipwright

## Technical design

Two new plugin scripts do the work, and `/shipwright:review` calls them. Telling reviewers about sibling repos comes last, after the privacy check is running.

### Business logic

- `review-visibility.ts` (new): pure rules for which siblings a review may use and how it may describe them.
- `prepare-review-siblings.ts` (new): refreshes sibling clones in place, writes the list file, and has a second mode that reports clones whose commit moved during a review.
- `check-review-disclosure.ts` (new): rewrites private details in the built review before it is posted or staged.
- `build-review-pass-payload.ts`: carries the original text of a rewritten finding.
- `review-file-retention-sweep.ts`: also cleans up the new list file.

### Commands and contract

- `review.md`: refresh at the end of Step 5, two optional dispatch inputs in Step 7, new Step 10.4 for the privacy check, and original text for rewritten prior findings.
- `patch.md`: a rewritten finding is handed to a person, beside the existing `.claude/**` check.
- `unblock.md`: shows the original text to that person.
- The review methodology contract, `code-reviewer.md` and `finding-verifier.md` gain `siblingReposPath` and `repoVisibility`, both optional.

### API and database

- `ReviewFinding` gains a nullable `originalText`. `POST /prs/:id/review-passes` accepts it and `GET /prs/:id/review-passes` returns it. The wider reads (`GET /review-findings`, `GET /review-passes/summary`) and the MCP tools do not.

### What the code showed that the spec did not cover

- **Only a title was stored per finding.** The original text needs the new column above.
- **A later review reads earlier findings from GitHub.** With only the fixed text it could never confirm a fix, and the pull request would stay stuck. It gets the original from the review pass instead.
- **`resolveScopedRepos()` returns an empty list on failure.** That is right for choosing siblings but would switch the privacy check off, so the check uses `resolveRepoDirs()`.
- **Reviewer names can contain a private repo's name.** Roster and `Reported by:` lines are exempt; without that the rewrite would also make Step 10.6 abort the review.
- **Staged reviews write no review pass.** One is written at staging when a finding was rewritten.

### Risks

- The check matches names, paths and copied text of 40 or more characters. It does not catch a paraphrase or a short identifier. Reviewers are told to use general terms, but that is an instruction, not a guarantee.
- Private clones are on the agent's disk today whether or not this ships. The check reduces that existing risk but does not isolate them.
- If the check fails twice, every finding on that pull request is rewritten and it waits for a person.
- `review.md` is at its 150-line limit. Tasks 2.4 and 3.1 both have to move text out.

## Decisions

- **Rewritten findings and patch**: a person handles them and patch never sees the original. Chosen over checking patch's comments, because patch also writes code, which cannot be checked.
- **Check failure**: retry once, then use the fixed text for every finding.
- **Common-word repo names**: a name already present in the public repo does not trigger a rewrite.
- **Spec updated**: these are also recorded in the spec in the same pull request.

## Tasks

| Task | Title | Layer | Hours | Complexity | Model | Priority | HITL |
|---|---|---|---|---|---|---|---|
| review-sibling-repos-1.1 | feat: add visibility rules for sibling repos in review | CLI | 2 | 3 | sonnet | medium |  |
| review-sibling-repos-1.2 | feat: refresh sibling repo clones for review | CLI | 5 | 4 | sonnet | medium |  |
| review-sibling-repos-2.1 | feat: store the original text of a rewritten review finding | Database | 3 | 4 | sonnet | medium |  |
| review-sibling-repos-2.2 | feat: add a private-detail check for review text | CLI | 6 | 5 | opus | medium |  |
| review-sibling-repos-2.3 | feat: hand privacy-rewritten findings to a person in patch | CLI | 3 | 3 | sonnet | medium |  |
| review-sibling-repos-2.4 | feat: run the private-detail check before posting a review | CLI | 5 | 4 | sonnet | medium |  |
| review-sibling-repos-3.1 | feat: give reviewers current sibling repos | CLI | 5 | 4 | sonnet | medium |  |
| review-sibling-repos-4.1 | chore: replay known cross-repo bugs through the review command | CLI | 3 | 2 | haiku | medium | ⚠ HITL |

### review-sibling-repos-1.1: feat: add visibility rules for sibling repos in review

**Branch**: `feat/review-sibling-repos-1-1-visibility-rules`

Add a small module, `plugins/shipwright/scripts/review-visibility.ts`, that decides which sibling repos a review may use and how it may describe them (spec Feature 2). Pure decision logic with injected GitHub lookups; a thin production lookup uses `gh`. Nothing calls it yet.

Inputs: the pull request repo's visibility, each sibling's visibility, and the pull request's `isCrossRepository`. A sibling counts as private unless confirmed PUBLIC. The pull request's repo counts as public unless confirmed PRIVATE or INTERNAL. A failed `isCrossRepository` lookup counts as a fork. The task store's PR `origin` field must not be used.

**Acceptance criteria**

- [ ] A table-driven unit test covers every combination of repo visibility, sibling visibility and same-repo or fork, including failed lookups
- [ ] Private pull request repo: every sibling is allowed and may be cited; public repo with a same-repo branch: every sibling is allowed and private ones are marked as general terms only; public repo with a fork or a failed lookup: private siblings are dropped
- [ ] A failed visibility lookup never results in a private sibling being marked `public`
- [ ] Test decision: unit layer only; adds `review-visibility.unit.test.ts` with injected lookups (no `mock.module()`, no global overrides). No existing tests retired. `docs/test-readiness/test-inventory.md` lists the new script

### review-sibling-repos-1.2: feat: refresh sibling repo clones for review

**Branch**: `feat/review-sibling-repos-1-2-refresh-sibling-clones`

Add `plugins/shipwright/scripts/prepare-review-siblings.ts` (spec Feature 1). It brings each sibling clone up to date in place and writes the sibling list. Nothing calls it yet.

Siblings are `resolveScopedRepos()` minus the pull request's own repo, filtered by the visibility rules from review-sibling-repos-1.1 before any output. Directories come from `resolveRepoDirs()`. For each: `git fetch origin <default branch> --no-tags` with prompts disabled, then `git merge --ff-only origin/<default branch>`, only when the clone is on its default branch with no changes to tracked files. Never use plain `git fetch origin` or `git pull`, and never create a worktree or a copy. Anything else is left as it is and marked `stale` with the commit on disk and its date; a clone that cannot be read is `unavailable`. Limits: 30 s per repo, 60 s total, in parallel; stop work still running at the limit. Always exit 0 and print one JSON object.

Write `state/reviews/pr_{pr}_siblings.txt`, one line per sibling: `org/repo`, absolute path, visibility, commit, commit date, status. Unavailable siblings have no path. Add a second mode that compares each listed commit with the one on disk now and reports the ones that moved; review uses it after the reviewers return. Follow the shape of `build-review-inputs.ts`: pure logic with injected IO and a thin CLI.

**Acceptance criteria**

- [ ] With two local fixture remotes ahead of their clones, both clones are fast-forwarded to the newest default-branch commit, and a large commit on a non-default branch is not downloaded
- [ ] A clone with a modified tracked file, on another branch, diverged, or with a held git lock is left untouched and marked `stale` with the commit on disk, without waiting; no worktree or directory is created
- [ ] A remote that hangs is stopped at the per-repo limit, the whole run ends within 60 seconds, and the script exits 0; any unexpected error gives an empty list and a warning
- [ ] The pull request's own repo is never listed, a failed agent config lookup gives an empty list, and for a public pull request from a fork no private sibling appears in the file or the output
- [ ] Test decision: integration tests with real git against local fixture remotes for refresh, stale, hang and lock cases and the moved-commit mode; unit tests for selection, limits and line format. No existing tests retired. `docs/test-readiness/test-inventory.md` lists the new script

### review-sibling-repos-2.1: feat: store the original text of a rewritten review finding

**Branch**: `feat/review-sibling-repos-2-1-store-original-text`

Let a review pass record keep a finding's original text when the posted text was rewritten for privacy. Today `ReviewFinding` stores only a title. Add a nullable `originalText` column with a migration, accept it as an optional field per finding on `POST /prs/:id/review-passes` with a sensible size cap, and return it from `GET /prs/:id/review-passes`.

It can hold private code, so keep it out of every wider read: do not return it from `GET /review-findings` or `GET /review-passes/summary`, and keep the routes off the MCP tool surface as they are now. Never log it. Regenerate the OpenAPI spec.

**Acceptance criteria**

- [ ] A pass posted with `originalText` returns it from `GET /prs/:id/review-passes`, and a pass posted without it returns `null` and otherwise behaves as before
- [ ] `GET /review-findings` and `GET /review-passes/summary` never include `originalText`, and the MCP tool allowlist is unchanged
- [ ] An agent token still gets `404` for a pull request outside its repos or account
- [ ] The migration only adds a nullable column
- [ ] Test decision: integration test for the service write and read; smoke tests for both routes, including that the export list omits the field. No existing tests retired. `docs/task-store-quality-recording.md` describes the field

### review-sibling-repos-2.2: feat: add a private-detail check for review text

**Branch**: `feat/review-sibling-repos-2-2-private-detail-check`

Add `plugins/shipwright/scripts/check-review-disclosure.ts` (spec Feature 4). It reads a built review JSON (body and inline comments) and rewrites anything that reveals a private repo. Nothing calls it yet.

It does nothing when the pull request's repo is confirmed private, using the visibility lookup from review-sibling-repos-1.1. Otherwise it covers every private clone found by `resolveRepoDirs()`, not `resolveScopedRepos()`: that one returns an empty list on a failed lookup, which would silently skip the check. For each private clone it looks for the repo's name (`org/repo`, or the bare name as a whole word), file paths that exist there but not in the pull request's repo, and any run of 40 or more characters copied from one of its lines that is not in the pull request's repo or diff. A name or path that already exists in the pull request's own repo does not count. The search starts from the review text and never compares whole repos.

On a match, replace the inline comment, or the affected sentence of the body, with the fixed text from the spec. Keep the comment's file and line. Never change the leading `Verdict:` line, the `Reviewers:` roster or `Reported by:` lines: they hold configured reviewer names, which may contain a private repo's name, and Step 10.6 rejects a body without its roster. Return the original text of each rewritten finding separately. On an error or a 30 s timeout, retry once; if that fails, replace the text of every finding and reduce the body to the verdict, the fixed text and the roster. Always exit 0 with a usable review. Export the fixed text as a constant so patch can recognise it.

**Acceptance criteria**

- [ ] A body or comment containing a private clone's name, path or copied line is rewritten with its file and line kept, and the verdict does not change
- [ ] A review with no private detail, and any review of a private pull request, comes back byte for byte unchanged; names and paths that also exist in the pull request's repo do not trigger a rewrite
- [ ] The check covers a private clone that was not listed for the review, including when the agent config lookup fails
- [ ] The `Verdict:` line, roster and `Reported by:` lines survive every rewrite, and the rewritten body passes `compute-review-verdict.ts` and `check-review-prepost.ts`
- [ ] A second error or timeout gives a usable review with the fixed text for every finding and exit code 0; a review that matches nothing finishes within the limit on a large generated fixture repo
- [ ] Test decision: unit tests for matching, rewriting and fallback; one integration test of the CLI against a fixture private clone, including the time limit. Fixtures use made-up names only. No existing tests retired. `docs/test-readiness/test-inventory.md` lists the new script

### review-sibling-repos-2.3: feat: hand privacy-rewritten findings to a person in patch

**Branch**: `feat/review-sibling-repos-2-3-hand-rewritten-findings`

When a review finding was rewritten for privacy, the patch agent cannot act on it and must not see the original, because patch writes public comments, commits and code.

In `/shipwright:patch`, add a check beside Step 5a.6b that runs before 5b: if an unresolved review thread or a qualifying review body contains the fixed text exported by `check-review-disclosure.ts`, do not dispatch. Escalate through the existing `escalation-pattern.md` sequence, as the `.claude/**` check does, using the one blocking mechanism (no new hold state). The `blockedReason` and the public comment say only that a finding was withheld for privacy and a person needs to look. Patch must not read review passes.

In `/shipwright:unblock`, recognise that reason as a patch block and show the original text from `GET /prs/:id/review-passes` for the reviewed commit, with file and line. When none is stored, say so. Never post it. This must land before review starts rewriting; otherwise patch would reject the fixed text as a wrong finding and close the thread.

**Acceptance criteria**

- [ ] A pull request with an unresolved rewritten finding is blocked with a distinct `blockedReason`, with no fix dispatch and no rebuttal
- [ ] Neither the comment nor the `blockedReason` contains the original text, and no patch instruction reads it
- [ ] `/shipwright:unblock` maps the new reason to patch and shows the original text with file and line, or says none is stored
- [ ] Reviews without the fixed text go through patch exactly as before
- [ ] Test decision: content tests in `patch.content.test.ts` and `unblock.content.test.ts` for the trigger, its order before 5b, the neutral strings and the lookup; a test ties the phrase in the docs to the exported constant. No existing tests retired

### review-sibling-repos-2.4: feat: run the private-detail check before posting a review

**Branch**: `feat/review-sibling-repos-2-4-run-private-check`

Call `check-review-disclosure.ts` from `/shipwright:review` as Step 10.4, after the review JSON is built and before Steps 10.5 and 10.6, for posted and staged reviews. Later steps use the rewritten file and body. It has its own **Proof:** line, an entry in `required-steps/review.json` and its id in `stated-reasons.md`. It never aborts and never emits a skip reason.

Keep the original text: the local review file keeps it, and `build-review-pass-payload.ts` passes it as `originalText` (review-sibling-repos-2.1). A staged review writes no pass today; when one had a finding rewritten, write the pass at staging time so the original is not lost.

Give later reviews the original: in Step 5, when a prior qualifying review body or thread contains the fixed text, read the original from that commit's review pass and pass it in the prior-findings input. Without this a reviewer can never confirm the problem is fixed and the pull request stays stuck. Later output goes through the same check.

`review.md` is at its 150-line limit, so move text into `references/review/` and record the move in `dropped-details.md`.

**Acceptance criteria**

- [ ] `review.md` runs the check after Step 10 and before 10.5 and 10.6 for posted and staged reviews, and Steps 10.5, 10.6 and 11 use the rewritten text
- [ ] A rewrite, error or timeout in the check never aborts or skips the review
- [ ] The original text of each rewritten finding reaches the review pass record, including for a staged review, and never reaches the posted JSON
- [ ] A later review gets the original text for a rewritten prior finding; if it cannot be read, the review continues with the posted text
- [ ] `review.md` stays within its 150-line and 40 KB limits
- [ ] Test decision: content tests for step order, the proof line and the prior-findings lookup; unit tests for `originalText` in `build-review-pass-payload.ts`. The expected step list in `review.content.test.ts` gains 10.4. No existing tests retired

### review-sibling-repos-3.1: feat: give reviewers current sibling repos

**Branch**: `feat/review-sibling-repos-3-1-give-reviewers-siblings`

Turn the feature on (spec Feature 3). In `/shipwright:review`, run `prepare-review-siblings.ts` right after the claim heartbeat at the end of Step 5, then pass two optional inputs to every reviewer and to the finding verifier: `siblingReposPath` (omitted when there are no siblings) and `repoVisibility`.

The prompt block states the four rules from the spec: siblings are for reference and findings must be about this pull request; a finding that relies on a sibling cites the listed commit unless the visibility rule withholds it; a mismatch that relies on a `stale` sibling says so; and which visibility rule applies. After the reviewers return, use the script's second mode to compare commits. If one moved, record both commits in the review file and have the verifier re-check the findings that rely on that sibling. The single-reviewer path has no verifier today, so run it there only in this case. Record stale or unavailable siblings in the local review file and add one sentence to the posted body, naming the repo only when allowed.

Document both inputs as optional in the review methodology contract, and use them in `code-reviewer.md` and `finding-verifier.md`. Add `pr_{pr}_siblings.txt` to `agent/src/coding/review-file-retention-sweep.ts`. Must not merge before review-sibling-repos-2.4: this is what first points reviewers at private code.

**Acceptance criteria**

- [ ] `review.md` runs the script before dispatch and passes both inputs to the reviewers and the verifier; the contract documents both as optional
- [ ] With an empty sibling list the dispatch prompt is the same as today's apart from `repoVisibility`, and a script failure never skips or delays the review past its limits
- [ ] When a sibling's commit changes during the review, the review file shows both commits and the review is still posted
- [ ] The retention sweep deletes old `pr_{pr}_siblings.txt` files
- [ ] `review.md` stays within its 150-line and 40 KB limits
- [ ] Test decision: content tests on `review.md`, the contract and both agent files; the retention sweep's unit and content tests gain the new file name. No existing tests retired

### review-sibling-repos-4.1: chore: replay known cross-repo bugs through the review command

**Branch**: `chore/review-sibling-repos-4-1-replay-known-bugs`

Check the result against the spec's success criteria once the released version is running on the agents. No code change.

**Human steps**
Requires: the private replay set (kept outside this repository), the agents running a plugin version that includes review-sibling-repos-3.1, and the task-store version that includes review-sibling-repos-2.1. Confirm both versions first; the dependency only proves the code merged.
Action: replay the same nine pull requests through `/shipwright:review` with posting turned off, on a machine with the sibling repos cloned. Count the known bugs found. Then read several recent reviews on public pull requests and look for private names, paths or code. Compare skipped reviews before and after the release.
Record totals only in this task. Never put private repo names or findings in this repository.

**Acceptance criteria**

- [ ] At least 5 of the 9 known bugs are found, against 3 without the feature
- [ ] No private repo name, path or code appears in the sampled public reviews
- [ ] The sibling refresh finishes within 60 seconds and no review was skipped because of it
- [ ] Test decision: no test change, because this is a manual check of released behaviour against data that cannot be in a public repo

## Dependency Map

```
[START]
  ├─ 1.1 visibility rules
  │    ├─ 1.2 refresh sibling clones ───────────────┐
  │    └─ 2.2 private-detail check ─┐               │
  └─ 2.1 store original text ───────┤               │
                                    └─ 2.3 patch hand-off
                                         └─ 2.4 run the check before posting
                                              └─ 3.1 give reviewers siblings (also needs 1.2)
                                                   └─ 4.1 replay ⚠ HITL
```

| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| 1.1 | — | 1.2, 2.2 |  |
| 1.2 | 1.1 | 3.1 |  |
| 2.1 | — | 2.3, 2.4 |  |
| 2.2 | 1.1 | 2.3, 2.4 |  |
| 2.3 | 2.1, 2.2 | 2.4 |  |
| 2.4 | 2.1, 2.2, 2.3 | 3.1 |  |
| 3.1 | 1.2, 2.4 | 4.1 |  |
| 4.1 | 3.1 | — | ⚠ HITL |

Edges are plain, not `@deployed`: recent merged tasks in this repo have no deploy timestamp, so a gated edge would never clear. If 2.4 reaches an agent before the task store has the new column, the field is ignored and only the stored original is lost. Task 4.1 confirms both versions first.

Not carried: "`task ci` passes" and similar, because the merge gate already enforces them.

## Breaking Change Safety

- **2.1** adds one nullable column and one optional field. Safe to deploy standalone: yes.
- **3.1** adds optional contract inputs; custom reviewers need no change. Safe to deploy standalone: yes, once 2.4 has merged.
- **1.1, 1.2, 2.2** ship unused. **2.3** does nothing until a finding is rewritten. **2.4** adds a review step. Safe to deploy standalone: yes.
- No renames, removals or new constraints.
