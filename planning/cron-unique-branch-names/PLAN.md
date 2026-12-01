# Plan: cron-unique-branch-names

Session: `cron-unique-branch-names` — home repo `app-vitals/shipwright`.

## Pass 1

### Problem

The review/merge/patch bundle gates (and the `ready.ts` same-branch exclusivity guard) look up
sibling tasks with `GET /tasks?branch=<branch>`, with no `repo` filter. Cron-created tasks use
branch names derived from the rule/finding, not the repo, so the same branch string lands on
several repos. A `blocked`/`pending`/`in_progress` task in one repo then holds up the PR in
another repo: `app-vitals/agent#373` (blocked by `security-osv-cve-vitals-os-2026-W49`) and
`app-vitals/shipwright#5768` (blocked by `security-zizmor-lint-factorymode-2026-W49`) were
skipped on every review tick with `check: "bundle-incomplete"`.

Principle: **bundling never spans repos.** A bundle is the set of tasks sharing `repo` + `branch`.

A second, smaller issue: patrol-created tasks reuse the same branch name in the same repo across
weeks (e.g. vitals-os `fix/security-osv-cve-dependency-bumps`, W33 and W49). Patrol tasks are
standalone work and must never bundle with each other.

### Design

- **Gate scoping.** Every bundle lookup and the `ready.ts` same-branch guard compare `repo` as
  well as `branch`. Task-store `GET /tasks` already accepts `repo=`; callers pass it.
  Callers: `createBundleCompleteQuery` (agent/src/coding/check-helpers.ts, used by check-review),
  `merge.md`, patch `guards-ci.md` / `patch.md`, `ready.ts`.
- **Patrol branch names.** Branch is derived from the task id (which already carries rule, repo
  slug and ISO week): `fix/{task-id-lowercased}`. Applies to security-fix, entropy-fix,
  error-fix (primary + obs companion), consolidation-fix and environments-scan. SC-* system-cron
  tasks (`systemCronTaskBranch`), and test-fix (`feat/test-{t-nnn}-{slug}`, unique per repo) are
  already unique per repo and are left alone.
- **Docs.** `references/pre-filing-verification.md` Checklist Item 4 claims branch names are
  scoped; correct it to state a bundle is repo + branch and cron tasks use per-task branches.

Out of scope: renaming branches on the already-blocked tasks (manual, by Dan).

### Tasks

| Task | Title | Depends on | HITL |
|------|-------|-----------|------|
| cron-unique-branch-names-1.1 | fix: scope bundle lookups by repo | — | |
| cron-unique-branch-names-1.2 | fix: derive patrol task branches from the task id | — | |
| cron-unique-branch-names-1.3 | docs: correct pre-filing Item 4 bundle and branch wording | 1.1, 1.2 | |

```
[START]
  ├─ cron-unique-branch-names-1.1
  ├─ cron-unique-branch-names-1.2
  └─ cron-unique-branch-names-1.3 (needs 1.1, 1.2)
```

### Breaking Change Safety

1.1 narrows lookups (fewer cross-repo matches); same-repo bundles are unchanged. 1.2 only changes
branch names for newly filed tasks; existing tasks keep theirs. Safe to deploy standalone: yes.

### Decision Log

- Keep 1.1 as a single PR (review, merge, patch, ready.ts share one rule). 
- test-fix and SC-* branches left unchanged — already unique per repo.
