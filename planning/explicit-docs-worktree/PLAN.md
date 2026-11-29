# Plan: explicit-docs-worktree

## Pass 1 — 2026-11-29 — specs 1

### Design

**Approach.** Make the docs worktree explicit. The script (`plugins/shipwright/scripts/open-docs-pr.ts`) learns to resolve the docs worktree from `--worktree`, `--branch` or just the session, finding an existing worktree before it creates one. `plan-session.md` and `prd.md` set up or resume the worktree at the start, read and write planning files only there, and pass `--worktree`. `prd.md` also stops using `$ARGUMENTS` as the slug.

**Script.** Resolution order: (1) `--worktree` when it is a git worktree on the expected branch; (2) the worktree already holding the expected branch (`git worktree list --porcelain`), with a one-line note; (3) create one at `${SHIPWRIGHT_WORKTREE_DIR:-$HOME/worktrees}/{repo-slug}-docs-plan-{session}` (resume from `origin/{branch}`, else `origin/main -b`). Expected branch: `docs/plan-{session}` or the `-{n}` branch the existing rule resolves (the command resolves it first; the `-{n}` suffix is also part of the worktree path), or `--branch`. Files staged from `{worktree}/planning/{session}/`; copied from the invoking checkout only when the script created the worktree. Removes only a worktree it created itself, never one passed in or found (integration test asserts the caller's worktree survives); unresolvable cases warn and exit 0.

**Commands.** An early setup step (matching `review`/`dev-task` conventions and `worktree-recovery.md`): existing worktree for the branch is reused with its files and fast-forwarded when clean; branch on remote is checked out tracking `origin/docs/plan-{session}`; otherwise `origin/main -b`. A worktree on a different branch stops the command.

**Testing.** Unit for argument parsing and resolution logic; integration against real git for the worktree flow (including the 2026-11-29 case); content tests for command markdown (extend the existing `prd.content.test.ts` and `plan-session.content.test.ts`).

**Breaking change safety.** Script flags are additive (`--worktree`, `--branch` optional), so old call sites keep working. All tasks safe to deploy standalone.

### Tasks

| Task | Title | Deps | Complexity | Model |
|------|-------|------|-----------|-------|
| explicit-docs-worktree-1.1 | fix: let open-docs-pr resolve the docs worktree from a path, branch or session | — | 4 | sonnet |
| explicit-docs-worktree-2.1 | fix: set up the docs worktree explicitly in plan-session | 1.1 | 3 | sonnet |
| explicit-docs-worktree-2.2 | fix: set up the docs worktree explicitly in prd | 1.1 | 3 | sonnet |
| explicit-docs-worktree-3.1 | fix: make prd take the first token as the session slug and parse its flags | 2.2 | 2 | haiku |

### Dependency Map

```
[START]
  └─ explicit-docs-worktree-1.1: open-docs-pr resolves the worktree (no deps)
        ├─ explicit-docs-worktree-2.1: plan-session sets up the docs worktree (needs 1.1)
        └─ explicit-docs-worktree-2.2: prd sets up the docs worktree (needs 1.1)
              └─ explicit-docs-worktree-3.1: prd parses its arguments (needs 2.2)
```

### Decision Log

None (interactive pass; decisions are in the spec's Resolved Decisions).
