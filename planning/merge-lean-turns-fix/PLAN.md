# Plan: merge-lean-turns-fix

No PRODUCT-SPEC.md — this session plans from a verbal description collected in conversation,
following up directly on `lean-merge-adherence-3.2` (abandoned 2026-12-27: its own gate requires
abandoning on a regression, and `merge-lean` regressed on turns).

## Context

`lean-merge-adherence-3.1` put a 50/50 `SHIPWRIGHT_LOOP_MERGE_ALT_COMMAND=/shipwright:merge-lean`
split live on `doc`, `maverick`, `warchild` on 2026-12-23. `lean-merge-adherence-3.2`'s gate
(`abVerdict`, `≥20` runs/arm) was checked independently by two keys on 2026-12-27:

- Fleet-wide (`GET /agents/all/cron-runs/adherence?command=merge&from=2026-12-23T00:00:00Z`,
  admin key): `turns` default 7.08 (n=101) vs alternate 8.74 (n=99) — **+23.4%, regression**
  (bar 20%, MDE 8.8%). `adherenceRate`, `patchCycles`, `contextTokens`, `costUsd` all
  `no-regression-detected-within-MDE`.
- Dan's own 3-agent scope: 54 default / 46 alternate runs, turns 6.8 vs 8.8 (+29%). Same
  conclusion, different sample.

Per `lean-merge-adherence-3.2`'s own instructions ("If it shows a regression, abandon this task
and file a follow-up fix to `merge-lean` instead"), 3.2 was cancelled and this session plans
that fix.

## Root Cause

`merge-lean`'s SKILL.md (`plugin-src/shipwright/skills/merge-lean/SKILL.md`, added in PR #6785
app-vitals/shipwright, 2026-12-22) is a short "spine" — each step's prose is a compressed summary
ending in a `Mechanics: [file].md` pointer to one of 5 reference docs under
`plugin-src/shipwright/references/merge/`:

| File | Size | Steps |
|---|---|---|
| `target-and-bundle-gate.md` | 6.7KB | 1a, 1b |
| `approval-and-checks.md` | 4.8KB | 2a, 2b |
| `claim-and-merge.md` | 9.9KB | 3a, 3b, 3c |
| `post-merge-ci.md` | 9.5KB | 4 |
| `handoff.md` | 0.5KB | closing report |

Confirmed by reading `claim-and-merge.md`: these aren't guard-only edge-case docs — they hold
the actual operable commands (exact `curl`/`jq`/`gh` invocations) the spine's prose only
summarizes, copied unchanged from the monolithic `merge.md` command (which still carries them
fully inline and was untouched by #6785). A normal successful merge run — the common case —
walks through nearly every step in order, so it reads most or all 5 files: 5 extra `Read`
tool calls (turns) that `merge.md`'s single self-contained file never needs.

This lines up with the adherence data: `contextTokens` showed **no** regression (same total
content delivered either way, ~31KB of reference material vs. `merge.md`'s larger single file)
while `turns` regressed sharply. `merge` is also a short, low-branching flow (nearly every run
takes the same path to a successful squash-merge), so a handful of extra Read calls is a much
larger fraction of its small baseline turn count than it would be for a more branchy flow —
`patch` and `dev-task`'s own lean variants split into 9-11 reference files each without a
reported turns regression, consistent with those flows having a much higher baseline turn count
to begin with.

No other command or skill depends on these 5 files (confirmed via a repo-wide search for
`references/merge/` outside `merge-lean`'s own `SKILL.md`, content test, and generated/codex
mirrors) — this is a self-contained, atomic change.

## Design

Consolidate the 5 reference docs into 2, split at the natural pre-merge/post-merge boundary
(an early exit during steps 1-2 never needed the merge-and-post content anyway):

- **`pre-merge.md`** = `target-and-bundle-gate.md` + `approval-and-checks.md` (steps 1a, 1b,
  2a, 2b) — ~11.5KB
- **`merge-and-post.md`** = `claim-and-merge.md` + `post-merge-ci.md` + `handoff.md` (steps 3a,
  3b, 3c, 4, closing report) — ~19.9KB

A full successful run now does 2 `Read` calls instead of 5 — turns should drop without any
content loss, since both new files are a straight concatenation of the existing ones (no new
prose, no trimming). `plugin-src/shipwright/skills/merge-lean/SKILL.md`'s `Mechanics:` links are
retargeted at the 2 new files; step numbering and guards are unchanged. Edits land in
`plugin-src/shipwright/` and are regenerated into `plugins/shipwright/` (+ its codex mirror) via
`bun run generate:plugins` per `docs/platform/plugin-gen.md`. The hand-maintained
`plugins/shipwright/skills/merge-lean/merge-lean.content.test.ts` (per `plugin-gen.md`,
`*.test.ts` files are untouched by the generator) is edited directly to assert the new paths and
the removal of the 5 old files.

**Decision:** going to exactly 2 files rather than 1. A single combined ~31KB file would cut
every run to 1 Read call, slightly better for the happy path, but would force an early-exit run
(not approved, bundle incomplete, not own PR — steps 1-2 only) to pull in post-merge content it
never uses, trading some of the turns win back as unnecessary tokens on that path. The 2-file
split keeps early-exit runs reading only the smaller `pre-merge.md`.

No database, API, or frontend changes. No breaking change: this only restructures files used
exclusively by `merge-lean` itself.

### Testing

`merge-lean.content.test.ts` already asserts that the SKILL.md's `Mechanics:` links resolve to
real files under `references/merge/`; this task updates those assertions to the 2 new paths and
adds assertions that the 5 old filenames no longer exist, rather than retiring and rewriting the
test's structure. Repo CI (`task ci`, includes `check-config-docs`, `check-version-sync`,
`secret-scan`) is the merge gate; `generate:plugins`' own drift check (per `plugin-gen.md`) fails
closed if the generated output and source fall out of sync.

## Task Table

| Task | Title | Repo | Layer | Hours | Complexity | Model | HITL |
|---|---|---|---|---|---|---|---|
| merge-lean-turns-fix-1.1 | refactor: consolidate merge-lean reference docs to cut turns | app-vitals/shipwright | Background | 3 | 3 | sonnet | |
| merge-lean-turns-fix-1.2 | chore: recheck merge-lean adherence gate after the turns fix | app-vitals/shipwright | Background | 1 | 1 | haiku | ⚠ HITL |

## Dependency Map

```
[START]
  └─ merge-lean-turns-fix-1.1: refactor: consolidate merge-lean reference docs (no deps)
        └─ merge-lean-turns-fix-1.2: recheck merge-lean adherence gate (needs 1.1)
```

| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| merge-lean-turns-fix-1.1 | — | 1.2 | |
| merge-lean-turns-fix-1.2 | 1.1 | — | ⚠ HITL |

## Breaking Change Safety

Both tasks: **Safe to deploy standalone: yes.** 1.1 removes and replaces 5 files used only by
`merge-lean` itself (no other consumer found); 1.2 is a data-verification task with no code
diff.

## Not Carried

- No `PRODUCT-SPEC.md` Success Criteria / Priorities & Sequence sections exist for this verbal
  session, so the Spec-Level Carry-Through check does not apply.
