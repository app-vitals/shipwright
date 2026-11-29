<!-- shipwright: session=explicit-docs-worktree repos=app-vitals/shipwright spec=0001 -->
# Explicit docs worktree for /prd and /plan-session — Product Specification

**Date**: 2026-11-29
**Session**: explicit-docs-worktree
**Repos**: app-vitals/shipwright
**Status**: Draft

## Overview

`/prd` and `/plan-session` write planning files into whatever directory they run in, then call `open-docs-pr.ts`, which builds its own throwaway worktree on `docs/plan-{session}`. This spec makes the docs worktree explicit: each command sets up one worktree for `docs/plan-{session}` at the start, using the same conventions as `dev-task`, `review` and `patch`, writes everything there, and hands its path to the script.

## Problem Statement

`open-docs-pr.ts` runs `git worktree add -B docs/plan-{session}`, which git refuses when another worktree already holds that branch. On 2026-11-29 a planning pass whose own worktree was on `docs/plan-sessions-waiting-on-human` failed this way; the script printed a warning and exited 0, so the PR had to be opened by hand. Past planning worktrees used both `docs/plan-…` and `plan/…` branch names, so the failure depends on a naming choice nobody made deliberately. Separately, `prd.md` uses `$ARGUMENTS` as the session slug throughout, so any flag (`--owner`, `--repos`, `--initiative`) or extra text becomes part of the slug, although the command documents those flags.

## Users & Context

Agents (Doc and others) and humans running `/prd` and `/plan-session`, mostly in the agent workspace where `CLAUDE.md` requires all work in `worktrees/<repo>-<branch>`, and occasionally locally with the plugin installed standalone.

---

## Features

### Feature 1: Commands set up the docs worktree explicitly

**Priority**: High
**Description**: `/prd` and `/plan-session` create or resume one worktree for `docs/plan-{session}` before touching any planning file, and read and write planning files only there.

**User Stories**:
- As an agent, I want planning files written in a worktree I set up on purpose, not in whatever directory I happen to be in.

**Requirements**:
- Branch: `docs/plan-{session}`, or the `-{n}` suffixed branch (`docs/plan-{session}-{n}`) when the existing merged-PR rule resolves one (an earlier docs PR for the session already merged). The command resolves the branch with that same rule before any setup, so setup, the Step 1.6 read and the script all agree on it.
- Path: `${SHIPWRIGHT_WORKTREE_DIR:-$HOME/worktrees}/{repo-slug}-{branch with / replaced by -}`, i.e. `{repo-slug}-docs-plan-{session}` or `{repo-slug}-docs-plan-{session}-{n}`, the same variable and naming `review` and `dev-task` use. The suffix is part of the path, so a `-{n}` pass never collides with the worktree of the already-merged branch.
- Branch on the remote (open docs PR, earlier pass): `git -C repos/{repo} worktree add {path} origin/{branch}` with tracking branch; otherwise from `origin/main` with `-b {branch}`.
- A worktree for that branch already exists (crashed or earlier run): reuse it and keep its planning files; fast-forward it from `origin` when it is clean and behind. The command never removes it.
- The existing-plan read in `plan-session` (Step 1.6) and all spec/plan writes use this worktree, not git refs or the current directory.
- A worktree that exists but is on a different branch than expected stops the command with a clear message.

**Acceptance Criteria**:
- [ ] `prd.md` and `plan-session.md` each have an early setup step that creates or resumes the docs worktree per the rules above, and all later file reads and writes name that path.
- [ ] Content tests assert the setup step, the path convention with `SHIPWRIGHT_WORKTREE_DIR`, the `-{n}` branch/path rule, the resume rule and the "never removes" rule in both commands.
- [ ] `plan-session` Step 1.6 reads `PLAN.md` from the docs worktree.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/commands/prd.md` — Phase 0 setup, 4/4b paths
- `app-vitals/shipwright`: `plugins/shipwright/commands/plan-session.md` — Step 0/1, Step 6a/6c paths
- `app-vitals/shipwright`: `plugins/shipwright/commands/plan-session.content.test.ts` — content assertions
- `app-vitals/shipwright`: `plugins/shipwright/references/dev-task/worktree-recovery.md` — convention being matched

**Testing Strategy**: Layer: unit — content tests over static markdown (`plan-session.content.test.ts`; the existing `prd.content.test.ts`, extended).

---

### Feature 2: `open-docs-pr.ts` uses the explicit worktree

**Priority**: High
**Description**: The script is easy for a command to call and forgiving about what it is handed. It resolves the docs worktree from a path, a branch, or just the session, and finds an existing worktree before it ever creates one.

**Requirements**:
- Inputs, all optional beyond `--session`: `--worktree <path>` and `--branch <name>`. The command normally passes `--worktree` (the one it set up in Feature 1); passing only `--branch`, or nothing, must also work.
- Resolution order: (1) `--worktree` when it is a git worktree on the expected docs branch; (2) otherwise the worktree that already holds the expected branch, found with `git worktree list --porcelain` (a path that is wrong, stale or on another branch is corrected this way, with a one-line note saying what was used); (3) otherwise create one at `${SHIPWRIGHT_WORKTREE_DIR:-$HOME/worktrees}/{repo-slug}-docs-plan-{session}` using the Feature 1 rules (resume from `origin/{branch}`, else from `origin/main` with `-b`).
- The expected branch is `docs/plan-{session}` (or the `-{n}` suffixed branch the existing merged-PR rule resolves, which the command has already resolved and passes as `--branch`/`--worktree`), or `--branch` when given. Step 3 uses the branch-suffixed path from Feature 1, so a `-{n}` branch never targets the path of the merged branch's worktree.
- The script removes only a worktree it created itself (step 3), as cleanup of its own temporary worktree. It never removes one passed via `--worktree` or found via `git worktree list`, so the caller's worktree and its unpushed files survive. The existing unconditional `worktree remove --force` in the `finally` block must become conditional on the script having created the worktree. Staging stays plain `git add` of the specific planning files only, followed by the existing secret-pattern scan, commit, push, label, PR create or reuse, and `prUrl` PATCH.
- Planning files are staged from `{worktree}/planning/{session}/`. Only when the script had to create the worktree itself (step 3) does it copy them in from the invoking checkout's `planning/{session}/`, as it does today.
- It never fails the command: a case it still cannot resolve prints a specific warning (what it was given, what it found) and exits 0.

**Acceptance Criteria**:
- [ ] With the worktree on `docs/plan-{session}` already created by the caller and passed as `--worktree`, the script opens or reuses the PR and records `prUrl`, with no `worktree add` call.
- [ ] Given only `--branch`, only `--session`, or a wrong `--worktree` path, the script finds the existing worktree for the branch and still succeeds, noting what it used.
- [ ] With no worktree for the branch anywhere, it creates one at the convention path and succeeds.
- [ ] A case it cannot resolve produces a specific warning, no push, and exit 0.
- [ ] Unit tests cover argument parsing and branch verification; the integration test runs the script against a real git repo with a caller-created worktree, including the case that failed on 2026-11-29 (worktree already on the docs branch), and asserts the caller's worktree (and an uncommitted file in it) still exists after the script runs.
- [ ] Existing secret-scan and label behavior tests still pass.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/scripts/open-docs-pr.ts` — `parseArgs`, worktree block, staging
- `app-vitals/shipwright`: `plugins/shipwright/scripts/open-docs-pr.unit.test.ts`
- `app-vitals/shipwright`: `plugins/shipwright/scripts/open-docs-pr.integration.test.ts`
- `app-vitals/shipwright`: `plugins/shipwright/commands/prd.md`, `plan-session.md` — call sites pass `--worktree`
- `app-vitals/shipwright`: `plugins/shipwright/TESTING.md` — row 46 description

**Testing Strategy**: Layer: unit for parsing and verification; integration for the real-git worktree flow (the script shells out to git and gh through injected exec).

---

### Feature 3: `/prd` parses its arguments

**Priority**: Medium
**Description**: `prd.md` takes the first token of its arguments as the session slug and parses `--repos`, `--owner` and `--initiative`, instead of using the whole `$ARGUMENTS` string as the slug.

**Requirements**:
- Define `{session}` once from the first token and use it in place of every `$ARGUMENTS` use, including the script call and the document POST.
- Reject a first token that is not a valid slug (`^[a-z][a-z0-9-]{0,63}$`), as `plan-session` already does, with a message to re-run.

**Acceptance Criteria**:
- [ ] `prd.md` contains no remaining `$ARGUMENTS` used as a slug, and defines `{session}` from the first token.
- [ ] The slug validation rule and message match `plan-session`.
- [ ] The existing `plugins/shipwright/commands/prd.content.test.ts` is extended to assert both.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/commands/prd.md` — 17 `$ARGUMENTS` uses
- `app-vitals/shipwright`: `plugins/shipwright/commands/plan-session.md` — slug validation to mirror (Step 0.2a)

**Testing Strategy**: Layer: unit — content test.

---

## Technical Constraints
- The script stays self-contained (no `@app-vitals/*` imports) and never fails the command.
- Stage specific files only, never `git add -A`.
- Match the existing worktree conventions of `review`, `patch` and `dev-task` rather than inventing new ones.

## Scope

**In Scope**:
- `prd.md`, `plan-session.md`, `open-docs-pr.ts` and their tests.

**Out of Scope**:
- Other commands' worktree handling.
- The agent workspace `CLAUDE.md`.
- Changing the `docs/plan-{session}` branch naming.

## Priorities & Sequence

Feature 2 (script) before Feature 1 (commands pass `--worktree`). Feature 3 is independent but edits `prd.md`, so it goes after Feature 1's `prd.md` changes to avoid conflicts.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| 1 Explicit worktree setup | unit | static markdown content tests |
| 2 Script uses given worktree | unit + integration | parsing and checks are pure; the worktree flow needs real git |
| 3 prd argument parsing | unit | static markdown content test |

## Resolved Decisions

- **Explicit worktree at the start**: `/prd` and `/plan-session` set up the docs worktree first and write only there. — Rationale: owner's direction; no writing in arbitrary directories.
- **Follow existing conventions**: path `${SHIPWRIGHT_WORKTREE_DIR:-$HOME/worktrees}/{repo-slug}-docs-plan-{session}`, same variable and naming as `review`/`dev-task`. — Rationale: owner's direction; one convention.
- **Resume, don't wipe**: an existing worktree for the branch is reused with its files, fast-forwarded when clean. — Rationale: owner's direction (`dev-task` resumes prior work); a crashed run's unpushed planning files must survive.
- **Script is easy to call and forgiving**: it accepts a worktree path, a branch, or just the session, finds an existing worktree for the branch before creating one, and corrects an imperfect path instead of failing. — Rationale: owner's direction (make it easy for the command; it can pass a branch or worktree if it is not perfect). Exit code stays 0 with a specific warning when truly unresolvable, keeping the never-fail contract _(can be revisited)_.
- **`/prd` argument parsing is in scope**: first token is the session; flags parsed. — Rationale: proposed default; found while diagnosing the same failure _(can be revisited)_.

## Success Criteria

Running `/prd` or `/plan-session` from the agent workspace sets up `worktrees/…-docs-plan-{session}`, writes planning files there, and opens or reuses the docs PR with `prUrl` recorded, with no manual steps, including when the worktree or branch already exists. `/prd explicit-docs-worktree --owner x` uses `explicit-docs-worktree` as the slug. Script, command content and integration tests pass.
