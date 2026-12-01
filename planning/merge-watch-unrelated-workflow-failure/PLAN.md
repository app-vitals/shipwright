# Plan: merge-watch-unrelated-workflow-failure

## Pass 1 — 2026-12-01 — no spec (described in chat)

### Background
Task `admin-user-timezone-5.1` (shipwright#5801, a one-file test change) was blocked by the merge phase's post-merge CI watch ("Post-merge CI failed — run ID 46580828718"). That run was **Platform Release Retry**, not the PR's CI; CI and Chart Release were green on the same merge commit. The retry job's `Select retry action` step died on `GraphQL: API rate limit already exceeded` (shared 5,000/hr quota) under `bash -e`.

The watcher was right to treat a red run as a signal; the defect is a workflow that fails on something that is not a real problem. Decision: do not add an ignore list or scope the watch. Remove the workflow instead.

### Why remove `platform-release-retry.yml`
- Added in #4712 (2026-11-01) for the 0.16.2 stall (#4693): a bump PR went red, a shipwright fix merged, nothing retried. Four follow-ups (XPF-1.3, XPF-1.4, PBF-1.1, #4762) grew it into a selector script, branch guard, marker comments and in-flight checks.
- It fires on every push to main and almost always does nothing, but spends `gh` calls each time.
- It re-dispatches the **legacy** `platform-release.yml`, not `bump-agent.yml`.
- Since ADR 0003 (vitals-os, 2026-11-19) the release conductor dispatches `bump-agent.yml` and tracks the run. The runbook states a failed run never dispatches or retries anything; a human fixes the PR and the step recovers late.
- `bump-agent.yml` already covers: conflict rebuild (re-dispatch once, cap 2), the non-bot-commit branch guard, and the check-wait plus admin merge via `platform-bump-gate.sh`.

### Why remove `platform-release.yml`
- Its only automatic trigger (the agent-side `repository_dispatch`) was retired: RCN-7.2 is released; every run since 2026-11-19 is a manual `workflow_dispatch`.
- `bump-agent.yml` does the same work and reuses the same scripts.
- RCN-9.12 (referenced in `bump-agent.yml`'s header) was not found in the task store; treated as unblocked because 7.2 is done.

### Gap found: conductor shows no PR link for the shipwright bump
In `release-conductor/src/components.ts` only the two vitals-os image lanes set a bump `branch`. The `shipwright` stream's `bump` has none, so `findBumpPr` (reconcile.ts) returns null and a stalled shipwright bump gets no red / green-waiting PR link (watchdog enrichment has the same dependency). Removing the retry job makes that signal matter more, so the branch goes in first.

### Tasks
| Task | Repo | Depends on |
|------|------|------------|
| 1.1 name `chore/platform-release` as the shipwright bump branch in the conductor | app-vitals/vitals-os | — |
| 1.2 remove `platform-release.yml` and `platform-release-retry.yml` | app-vitals/shipwright | 1.1 |

```
[START]
  └─ 1.1 conductor bump branch (vitals-os)
        └─ 1.2 remove legacy + retry workflows (shipwright)
```

Both tasks: Safe to deploy standalone: yes (1.1 is additive; 1.2 removes workflows nothing triggers).

### 1.2 footprint
- Delete `.github/workflows/platform-release.yml`, `platform-release-retry.yml`, `scripts/platform-bump-retry.ts` and its unit test.
- `platform-release.content.test.ts`: remove legacy-workflow assertions; port any not already in `bump-agent.content.test.ts` (self-merge PLD-2.3, conflict rebuild PBP-1.2, PBF-1.1 gate checks). No silent coverage loss.
- `bump-agent.content.test.ts` (~line 152): drop the retry-workflow block; keep a check that the bump branch is `chore/platform-release`.
- `.github/zizmor.yml` lines 15-16: drop both exceptions.
- `bump-agent.yml`: update header comments (lines 8, 19-21); keep the `platform-release` concurrency group name.
- Docs/comments: `docs/release-gate.md` (lines 52, 60 → bump-agent.yml / Sentry + conductor PR link), `docs/platform-manifest.md`, `docs/test-readiness/test-inventory.md` rows 226-234, header comments in `platform-bump-gate.sh`, `platform-bump-branch-guard.ts`, `platform-docs-snapshot.ts`, `platform-docs-guard.ts`.
- Keep shared scripts used by `bump-agent.yml`: `platform-release-bump.ts`, `platform-bump-gate.sh`, `platform-bump-branch-guard.ts`, `platform-docs-snapshot.ts`, `check-platform-pin.sh`.

### Out of scope
Rate-limit handling in the merge watch classifier (dropped: the failing workflow goes away). Not verified live: that a stalled run appears in the conductor UI (JSON API disabled).

## Decision Log
- Scope of the fix: removal over ignore-list or required-checks scoping — ignoring a failure hides signal; fix the cause.
- Single PR for both workflow deletions: retry re-dispatches the legacy workflow and both share content tests.
- Ordering: conductor branch (1.1) before removal (1.2) so stalled bumps stay visible throughout.
