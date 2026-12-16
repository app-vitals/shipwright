<!-- shipwright: session=review-sibling-repos repos=app-vitals/shipwright spec=0001 -->
# Sibling Repos in Review — Product Specification

**Date**: 2026-12-15
**Session**: review-sibling-repos
**Repos**: app-vitals/shipwright
**Status**: Draft

## Overview

Before `/shipwright:review` dispatches its reviewers, it brings the agent's clones of its other repos up to date and tells every reviewer where they are. Reviewers can then check whether both sides of an interface agree when the other side lives in another repo. Private code never reaches a public review, and a failed refresh never blocks one.

## Problem Statement

An agent often works on several repos that depend on each other. The runtime already keeps a clone of each one under `repos/`, but a review makes no use of them. Two things are missing:

- **They are stale.** Each repo is cloned once. `review.md` Step 4 fetches only the pull request's own repo.
- **Reviewers are not told about them.** The dispatch prompt never mentions the other clones.

A reviewer therefore either ignores the other side of a cross-repo interface or reads a checkout that may be weeks old.

We measured the effect on nine merged pull requests that had each introduced a mismatch with code in another repo. Each was replayed at its merge commit with the built-in `shipwright:code-reviewer` on opus, one run per pull request:

| Sibling repos readable | Known bugs found |
|---|---|
| No | 3 of 9 |
| Yes, as of the merge date | 6 of 9 |

Without access, two of the three were reported as a suspicion to confirm; with access, both were stated as fact with the other side's code as evidence. The sample is small and each case was run once, so treat the size of the gain as approximate. The replay changed two things at once: reviewers were told where the siblings were, and the code was current. It does not show how much each contributes.

Sharing sibling code also creates a risk that does not exist today: the pull request can be public while a sibling is private, and reviews are posted on the pull request.

## Users & Context

- **Reviewer agents** (the built-in reviewer, configured reviewers and the finding verifier) need the current code on the other side of an interface.
- **Pull request authors, human or agent,** get cross-repo mismatches before merge instead of as a follow-up fix.
- **Operators** need reviews to keep flowing: the loop blocks a pull request after three consecutive skipped reviews, so this work must never cause a skip.
- **Owners of private repos** need certainty that their code does not appear in a public review.

---

## Features

### Feature 1: Refresh sibling clones

**Priority**: High
**Description**: A script that brings each sibling's clone under `repos/` up to date on its default branch, so reviewers can read it in place.

**User Stories**:
- As a reviewer, I want the current code of related repos so that I compare against what is really there.
- As an operator, I want this to be safe to fail so that a network problem never stops a review.

**Requirements**:
- Siblings are the repos from `resolveScopedRepos()` minus the pull request's own repo. That helper returns an empty list on any lookup failure, which means no siblings and a review like today's. Clone directories come from `resolveRepoDirs()`.
- This keeps the existing split: `repos/` holds default-branch clones and `worktrees/` holds branches. No worktree or other copy is created.
- Each sibling is fetched with `git fetch origin <default branch> --no-tags` and git prompts disabled, then fast-forwarded with `git merge --ff-only origin/<default branch>`.
- Plain `git fetch origin` and `git pull` are not used, because both download every branch. In a repo with a published-site branch that ran for more than ten minutes, against about ten seconds without that branch.
- The clone is fast-forwarded only when it is on its default branch and has no changes to tracked files. Otherwise it is left exactly as it is.
- If the clone is not eligible, or the fetch or fast-forward fails, times out or finds a git lock held, the script does not wait or retry. It marks the entry `stale`, with the commit actually on disk and its date. A clone that cannot be read is `unavailable`.
- Limits: 30 seconds per repo and 60 seconds in total, run in parallel. Work still running at the limit is stopped.
- The script always exits 0 and prints one JSON object. Any unexpected error yields an empty sibling list and a warning.

**Acceptance Criteria**:
- [ ] With two local fixture remotes ahead of their clones, each clone is fast-forwarded to its remote's newest default-branch commit
- [ ] A clone with a modified tracked file is untouched and marked `stale` with the commit on disk
- [ ] A clone on another branch, or one that has diverged, is untouched and marked `stale`
- [ ] A large commit on a non-default branch of the remote is not downloaded
- [ ] A remote that hangs is stopped at the per-repo limit, its entry is `stale`, and the script exits 0
- [ ] A held git lock yields a `stale` entry without waiting
- [ ] No worktree or directory is created
- [ ] A failed agent config lookup yields an empty sibling list
- [ ] The pull request's own repo is never in the list

**Technical Considerations**: A fetch alone is not enough. It moves `origin/<default branch>` but leaves the clone's files as they were, and the review subagents can only read files on disk. Follow the shape of `build-review-inputs.ts`: pure logic with injected IO, a thin CLI at the bottom.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/scripts/check-helpers.ts` — reuse `resolveScopedRepos()` and `resolveRepoDirs()`
- `app-vitals/shipwright`: `plugins/shipwright/scripts/build-review-inputs.ts` — pattern to follow
- `app-vitals/shipwright`: `plugins/shipwright/scripts/prepare-review-siblings.ts` — new

**Testing Strategy**: Layer: integration — real git against local fixture remotes, with unit tests for selection and limits.

---

### Feature 2: Visibility rules

**Priority**: High
**Description**: Decide which siblings a review may use, and how it may talk about them, from each repo's real visibility.

**User Stories**:
- As the owner of a private repo, I want its code kept out of public reviews.

**Requirements**:
- Look up the visibility of the pull request's repo and of each sibling from GitHub. Anything other than a confirmed `PUBLIC` counts as private for a sibling. Anything other than a confirmed `PRIVATE` or `INTERNAL` counts as public for the pull request's repo. A failed lookup therefore takes the stricter side both ways.
- Pull request repo is private: all siblings are available and may be cited by name, path and line.
- Pull request repo is public and its branch is in the same repo (GitHub's `isCrossRepository` is false): all siblings are available, but private ones must be described in general terms only. Pushing a branch to the repo needs write access, so this covers the team and the agents.
- Pull request repo is public and the pull request comes from a fork, or that lookup fails: private siblings are not prepared, listed or mentioned.
- Nothing else decides trust. In particular, the task store's PR `origin` field is not used: it is also set from a label or a linked task, so it does not show who opened the pull request.

**Acceptance Criteria**:
- [ ] A table-driven unit test covers every combination of repo visibility, sibling visibility and same-repo or fork, including failed lookups
- [ ] For a public pull request from a fork, no private sibling appears in the list file, the prompt or the script's output
- [ ] A failed visibility lookup never results in a private sibling being marked `public`

**Technical Considerations**: The fork rule exists because a diff is untrusted input. Text in it could try to steer a reviewer into copying private code into a public comment, and an instruction in a prompt is not a sufficient defence. Leaving private siblings out of the prompt removes the pointer, but it is not isolation: the clones are still on the agent's disk, as they are today. Feature 4 is the control that covers this, so it runs on every review of a public pull request.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/scripts/prepare-review-siblings.ts` — new

**Testing Strategy**: Layer: unit — pure decision logic with injected lookups.

---

### Feature 3: Tell every reviewer

**Priority**: High
**Description**: Pass the sibling list to all reviewers and the finding verifier as optional inputs of the reviewer contract.

**User Stories**:
- As a reviewer, I want to know which repos I can read, how fresh they are and whether I may name them.

**Requirements**:
- Write the list to `state/reviews/pr_{pr}_siblings.txt`, one sibling per line: `org/repo`, absolute path, visibility (`public` or `private`), commit, commit date and status (`fresh` or `stale`). Unavailable siblings are listed with that status and no path.
- Add two optional inputs to the dispatch prompt: `siblingReposPath` and `repoVisibility`. Omit `siblingReposPath` when there are no siblings.
- The prompt block states four rules: siblings are for reference and findings must be about this pull request; a finding that relies on a sibling must cite the listed commit, unless the visibility rule withholds it; a mismatch that relies on a `stale` sibling must say so; and the visibility rule that applies to this review.
- Clones are shared, so another job can move one during a review. After the reviewers return, the main thread compares each sibling's commit with the listed one. If it changed, the review file records both commits and the finding verifier re-checks the findings that rely on that sibling.
- Give the finding verifier the same two inputs, so it can check the other side of a finding instead of failing to find it.
- Reviewers that ignore the new inputs keep working unchanged.
- When a sibling was stale or unavailable, record it in the local review file. Add one sentence to the posted body, naming the repo only when the visibility rule allows it.

**Acceptance Criteria**:
- [ ] The review contract documents both inputs as optional
- [ ] Content tests assert that `review.md` runs the script before dispatch and passes both inputs to the reviewers and the verifier
- [ ] When a sibling's commit changes during the review, the review file shows both commits and the review is still posted
- [ ] With an empty sibling list, the dispatch prompt is the same as today's apart from `repoVisibility`
- [ ] `review.md` stays within its existing 150-line and 40 KB limits

**Technical Considerations**: `review.md` is already at its 150-line limit, so lines must move out to a new reference file to make room for one call and one proof line. Run the script right after the claim heartbeat at the end of Step 5 so the claim does not go stale.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/commands/review.md` — call the script, pass the inputs
- `app-vitals/shipwright`: `plugins/shipwright/references/review/step7-dispatch.md` — input wording
- `app-vitals/shipwright`: `plugins/shipwright/references/review/multi-reviewer.md` — verifier inputs
- `app-vitals/shipwright`: `plugins/shipwright/references/methodology-contracts/review.md` — optional inputs
- `app-vitals/shipwright`: `plugins/shipwright/agents/code-reviewer.md` — read siblings when given
- `app-vitals/shipwright`: `plugins/shipwright/agents/finding-verifier.md` — check the other side when given
- `app-vitals/shipwright`: `agent/src/coding/review-file-retention-sweep.ts` — add `pr_{pr}_siblings.txt` to the existing pattern list
- `app-vitals/shipwright`: `plugins/shipwright/commands/review.content.test.ts` — assertions

**Testing Strategy**: Layer: unit — content tests on the command and contract files, as for existing review inputs.

---

### Feature 4: Private-detail check before posting

**Priority**: High
**Description**: A mechanical check on the final review text, so privacy does not depend on a model following an instruction.

**User Stories**:
- As the owner of a private repo, I want a check that does not rely on the reviewer behaving.

**Requirements**:
- Runs on every review of a public pull request when the agent has any private repo cloned, whether or not it was listed for this review. It covers the body and every inline comment, for posted and staged reviews, before either happens.
- It looks for each private sibling's name, for file paths that exist in that sibling but not in the pull request's repo, and for any run of 40 or more characters copied from a line of that sibling that is not in the pull request's repo or diff.
- The search starts from the review text: only strings that appear in the body or comments are looked up in the private clones. It never compares whole repos. It has a 30-second limit.
- On a match it rewrites, never aborts. The affected comment, or the affected sentence of the body, is replaced by a fixed text: `This change does not match code in another repository. Details are in the private review record.` The comment keeps its own file and line.
- The verdict is not changed by a rewrite.
- The original text is kept in the local review file and the review pass record in the task store, which are not public. The pass record stores only a title per finding today, so it gains an optional field for the original text.
- A later review of the same pull request gets the original text of its earlier findings, so it can tell when one is fixed. Its output goes through this same check.
- The patch agent never gets the original text. When a finding was rewritten, patch makes no change, posts no private detail and hands the pull request to a person as blocked. `/shipwright:unblock` shows that person the original.
- Configured reviewer names in the roster and `Reported by:` lines are never rewritten; they are posted today.
- If the check fails or runs out of time, it is retried once. If it fails again, the text of every finding is replaced by the fixed text, keeping its file and line, and the body is reduced to the verdict, the fixed text and the reviewer roster. The review is still posted.

**Acceptance Criteria**:
- [ ] A body or comment containing a private sibling's name, path or copied line is rewritten before posting
- [ ] A review with no private detail is posted unchanged, byte for byte
- [ ] Names and paths that also exist in the pull request's own repo do not trigger a rewrite
- [ ] A review of a private pull request is never rewritten
- [ ] The check runs, and can rewrite, when a private repo is cloned but was not listed for the review
- [ ] A pull request with a rewritten finding is blocked for a person by patch, with no private detail in the comment or the blocked reason
- [ ] A second error or timeout inside the check results in a posted review with the fixed text for every finding, not a skipped review
- [ ] A review whose text matches nothing finishes the check within the limit on the largest private clone available to the test

**Technical Considerations**: It is a separate script from `check-review-prepost.ts` because the two fail in opposite ways: Step 10.6 aborts the review when a reviewer response or roster line is missing, while this check must rewrite the text and let the review go out. It runs before Steps 10.5 and 10.6, so those validate the final body, and it has its own `Proof:` line. The patch phase reads posted comments, so it must recognise the fixed text and stop instead of rejecting the finding.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/scripts/check-review-disclosure.ts` — new
- `app-vitals/shipwright`: `plugins/shipwright/commands/review.md` — run it before post or stage
- `app-vitals/shipwright`: `plugins/shipwright/scripts/build-review-pass-payload.ts` — keep the original text
- `app-vitals/shipwright`: `plugins/shipwright/commands/patch.md` — hand a rewritten finding to a person
- `app-vitals/shipwright`: `plugins/shipwright/commands/unblock.md` — show the original finding
- `app-vitals/shipwright`: `task-store/src/review-pass-service.ts` and the Prisma schema — store the original text

**Testing Strategy**: Layer: unit — text in, text out, with an integration test of the CLI against a fixture sibling.

---

## Technical Constraints

- Nothing in this work may emit a review skip reason, hold a claim past its time limit, or stop a review from being posted.
- Clones under `repos/` are shared with other phases. The only permitted writes to them are a fetch and a fast-forward of a clean clone on its default branch.
- The reviewer contract changes are additive. Custom reviewers need no update.
- This repository is public: no private repo names in code, tests, fixtures or docs.

## Scope

**In Scope**:
- Sibling refresh, visibility rules, reviewer inputs and the pre-post check for `/shipwright:review`

**Out of Scope**:
- Any new reviewer, or a change to which reviewers or models an agent uses
- Cloning repos the agent is not configured for
- Reading a sibling's open pull requests or unmerged branches
- Using siblings in dev-task, patch or plan-session

## Priorities & Sequence

Features 1 and 2 come first and ship unused. Feature 4 must be merged before Feature 3 is, because Feature 3 is what first gives reviewers private code. Feature 3 is last and turns the behaviour on.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| Refresh sibling clones | integration | Git behaviour against real local remotes; unit tests for selection and limits |
| Visibility rules | unit | Pure decision table with an injected lookup |
| Tell every reviewer | unit | Content assertions on command and contract files |
| Private-detail check | unit | Text transformation; one integration test of the CLI |

## Resolved Decisions

- **Failure behaviour**: Continue without the sibling and say so. — Rationale: three consecutive skips block a pull request, and a review without siblings is what happens today.
- **Busy clone**: Use what is on disk instead of waiting. — Rationale: another phase may hold the lock for minutes.
- **How reviewers read a sibling**: In place, from the fast-forwarded clone under `repos/`. — Rationale: keeps the existing split between `repos/` and `worktrees/`, and creates nothing that needs cleaning up. A clone with local changes stays `stale` until someone cleans it, and the review says so.
- **Privacy check failure**: Replace the text of every finding. — Rationale: matching on repo names would miss copied code, so without the check there is no safe way to tell which findings are clean.
- **Which repos**: `resolveScopedRepos()`, the agent's configured repos that are already cloned. — Rationale: the operator already chose that list, the helper exists, and it fails closed.
- **Who is trusted on a public repo**: Pull requests whose branch is in the repo, not a fork. — Rationale: GitHub enforces write access for that, and it needs no list of agents or logins to maintain.
- **Privacy check as its own script**: Separate from `check-review-prepost.ts`. — Rationale: that one aborts; this one must never abort.
- **Unknown visibility**: Take the stricter side. — Rationale: a missed citation costs little; a leak is permanent.
- **Fork pull requests on public repos**: No private siblings at all. — Rationale: the diff is untrusted input, so an instruction alone is not a safe control.
- **Leak found before posting**: Rewrite, do not abort. — Rationale: aborting would turn a privacy control into a blocked pull request.
- **Rewritten findings and patch**: A person handles them; patch never sees the original. — Rationale: patch writes public comments, commits and code, and code cannot be checked for private details. Rewrites should be rare, because reviewers are already told to describe private siblings in general terms.
- **Limits (30 s per repo, 60 s in total, 30 s for the privacy check, 40 characters)**: Chosen as defaults. — Rationale: starting values, not measured. _(Can be revisited before plan-session.)_
- **Off switch**: None; an agent with one repo sees no change. — Rationale: every failure already falls back to today's behaviour. _(Can be revisited before plan-session.)_

## Success Criteria

- A review on an agent with several repos gives every reviewer a current copy of the others, within 60 seconds.
- No review is skipped because of this feature. The only pull requests it blocks are those with a finding that was rewritten for privacy, which wait for a person.
- No private repo name, path or code appears in a review of a public pull request.
- Replaying the same nine pull requests through `/shipwright:review` with this feature finds at least 5 of the known bugs, against 3 without it.
