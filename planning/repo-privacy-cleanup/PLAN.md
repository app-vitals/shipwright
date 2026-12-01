# Public repository text hygiene (repo-privacy-cleanup)

## Problem

Both repositories are public. Plans, code, tests, docs and change descriptions should use only generic names for deployments, customers and people. Existing automated checks do not fully cover this, including plan files.

## Design

- **Current files.** Remove obsolete plan folders and use made-up example names elsewhere, with no behavior change. Specifics are held in the task store, not here.
- **Check.** Both repos get a required-CI check against a private term list supplied as a CI secret. It covers tracked files (including plans), commit messages and PR text. It reports locations without printing terms. With no list, including on fork PRs, it says it was skipped. It never exposes the secret to untrusted code.
- **CI logs.** Logs on public repos are visible to anyone signed in to GitHub. No private term may reach them: the check redacts anything containing a term (including paths and branch names), does not rely on secret masking alone, and cannot print input on errors. Cleanup work verifies its own CI logs. Earlier logs are part of the history review.
- **Guidance.** Agent and plugin instructions require generic names in all public text.
- **Setup.** After cleanup merges, a person sets and verifies the private list.
- **History.** A person reviews history and published content. Nothing public is rewritten or deleted without approval.

Limits: the check finds only listed terms, and public text is visible before CI finishes.

## Tasks

| Task | Repo | Title | Depends on | Human |
|------|------|-------|------------|-------|
| 1.1 | shipwright | docs: remove old plans and use generic example names | none | |
| 1.2 | agent | docs: remove old plans and use generic example names | none | |
| 2.1 | shipwright | ci: add a private-list text check | none | |
| 2.2 | agent | ci: add a private-list text check | 2.1 | |
| 3.1 | shipwright | chore: set up and verify the private text check | 1.1, 1.2, 2.1, 2.2 | yes |
| 3.2 | shipwright | chore: review public history and published content | none | yes |

```
[START]
  ├─ 1.1 cleanup (shipwright) ─┐
  ├─ 1.2 cleanup (agent) ──────┤
  ├─ 2.1 check (shipwright) ───┼─ 3.1 setup (human)
  │     └─ 2.2 check (agent) ──┘
  └─ 3.2 history review (human)
```

## Breaking-change safety

All code tasks are safe to deploy standalone. The check passes with a "skipped" notice until the list is set. Required CI job names do not change.

## Decision Log

- Remove obsolete plan folders rather than editing them in place.
- Use a private term list in CI, plus writing guidance.
- Review history before deciding on any change to it.
