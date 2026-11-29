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
- Path: `${SHIPWRIGHT_WORKTREE_DIR:-$HOME/worktrees}/{repo-slug}-docs-plan-{session}` (branch `docs/plan-{session}`, `/` becomes `-`), the same variable and naming `review` and `dev-task` use.
- Branch on the remote (open docs PR, earlier pass): `git -C repos/{repo} worktree add {path} origin/docs/plan-{session}` with tracking branch; otherwise from `origin/main` with `-b docs/plan-{session}`.
- A worktree for that branch already exists (crashed or earlier run): reuse it and keep its planning files; fast-forward it from `origin` when it is clean and behind. Never force-remove it.
- The existing-plan read in `plan-session` (Step 1.6) and all spec/plan writes use this worktree, not git refs or the current directory.
- A worktree that exists but is on a different branch than expected stops the command with a clear message.

**Acceptance Criteria**:
- [ ] `prd.md` and `plan-session.md` each have an early setup step that creates or resumes the docs worktree per the rules above, and all later file reads and writes name that path.
- [ ] Content tests assert the setup step, the path convention with `SHIPWRIGHT_WORKTREE_DIR`, the resume rule and the "never force-remove" rule in both commands.
- [ ] `plan-session` Step 1.6 reads `PLAN.md` from the docs worktree.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/commands/prd.md` — Phase 0 setup, 4/4b paths
- `app-vitals/shipwright`: `plugins/shipwright/commands/plan-session.md` — Step 0/1, Step 6a/6c paths
- `app-vitals/shipwright`: `plugins/shipwright/commands/plan-session.content.test.ts` — content assertions
- `app-vitals/shipwright`: `plugins/shipwright/references/dev-task/worktree-recovery.md` — convention being matched

**Testing Strategy**: Layer: unit — content tests over static markdown (`plan-session.content.test.ts`; a new `prd.content.test.ts`).

---

### Feature 2: `open-docs-pr.ts` uses the explicit worktree

**Priority**: High
**Description**: The script takes the docs worktree path as an argument and works in it instead of creating its own.

**Requirements**:
- New required `--worktree <path>`. The script verifies the path is a git worktree whose current branch is `docs/plan-{session}` (or the `-{n}` suffixed branch it resolved), and otherwise prints a clear warning naming what it found and exits 0 (the script's existing never-fail-the-command contract).
- It no longer runs `git worktree add` or removes anything. Staging stays plain `git add` of the specific planning files only, followed by the existing secret-pattern scan, commit, push, label, PR create or reuse, and `prUrl` PATCH.
- Files are staged from `{worktree}/planning/{session}/`; no copy step from a second checkout.
- The `-{n}` branch rule (merged or closed earlier PR means `docs/plan-{session}-2`) is kept; the commands pass the worktree for the branch they resolved.

**Acceptance Criteria**:
- [ ] With the worktree on `docs/plan-{session}` already created by the caller, the script opens or reuses the PR and records `prUrl`, with no `worktree add` call.
- [ ] A wrong-branch or non-worktree path produces a specific warning and no push.
- [ ] Unit tests cover argument parsing and branch verification; the integration test runs the script against a real git repo with a caller-created worktree, including the case that failed on 2026-11-29 (worktree already on the docs branch).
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
- [ ] A new `prd.content.test.ts` asserts both.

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
- **Script takes `--worktree` and creates nothing**: it verifies the branch and stops with a clear warning on a mismatch. — Rationale: proposed default following from the explicit-worktree decision; exit code stays 0 to keep the script's never-fail contract _(can be revisited)_.
- **`/prd` argument parsing is in scope**: first token is the session; flags parsed. — Rationale: proposed default; found while diagnosing the same failure _(can be revisited)_.

## Success Criteria

Running `/prd` or `/plan-session` from the agent workspace sets up `worktrees/…-docs-plan-{session}`, writes planning files there, and opens or reuses the docs PR with `prUrl` recorded, with no manual steps, including when the worktree or branch already exists. `/prd explicit-docs-worktree --owner x` uses `explicit-docs-worktree` as the slug. Script, command content and integration tests pass.
