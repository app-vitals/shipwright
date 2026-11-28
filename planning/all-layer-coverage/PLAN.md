# Plan: all-layer-coverage

Keep the `shipwright-coverage` artifact an all-layer measurement across repos, and make test-readiness steer repos toward that.

## Pass 1 — 2026-11-28 — no spec (planned from a verbal description)

### Problem
`app-vitals/agent` line coverage fell from 94.5% (37,430/39,588 lines, 271 files, `168f949`) to 60.8% (21,783/35,827, 237 files, `2a74b34`) on 2026-11-25. Two test-readiness roadmap tasks caused it: T-002 made the default `bun test` ignore `*.integration.test.ts` / `*.smoke.test.ts`, and T-003 split CI so only the unit job emits lcov. Integration and smoke coverage (mostly `admin/src`) stopped being measured. The mandatory M1 naming/runner-exclusion task in `test-roadmap` tells each runner to exclude the other layers' files and says nothing about coverage still spanning all layers.

The reader (`plugins/shipwright/scripts/coverage/normalize.ts`) sums `LF`/`LH` across every uploaded lcov file with no per-file union, and `coverage-output.md` says multiple report files "are summed". So uploading per-layer lcov files today would double-count any file two layers touch (a 100-line file with 50 disjoint lines covered per layer reads 100/200, not 100/100).

### Approach
Follow the established practice (Codecov flags, Coveralls and Qlty parallel jobs): each layer uploads its own report, and reports are merged at line level into one project total.
1. **Reader** unions lcov reports by `(SF, DA line)` (and function/branch records where present) so any CI layout yields the right total. A single file unions to itself, so repos with one `lcov.info` are unchanged.
2. **Contract and skills** (`coverage-output.md`, `test-design` Step 7, `test-roadmap` M1 task and CI shape) require an all-layer artifact and say a layer split must not shrink the measured set.
3. **Guard**: the Coverage Gate flags a sharp file-count or line drop between consecutive default-branch artifacts.
4. **agent CI** emits per-layer lcov and a final job uploads them as one `shipwright-coverage` artifact.

vitals-os, factorymode and specialists already run a single all-layer pass in CI, so they need no change; the contract and the drop guard protect them from repeating this.

No backfill of the historical 11/25 snapshots: the drop is real recorded history. The requirement is that snapshots are correct going forward.

### Tasks

| Task | Repo | Title | Depends on | Complexity / model |
|---|---|---|---|---|
| all-layer-coverage-1.1 | app-vitals/shipwright | feat: union lcov reports by file and line in the coverage reader | — | 3 / sonnet |
| all-layer-coverage-1.2 | app-vitals/shipwright | docs: require all-layer coverage in coverage-output.md | 1.1 | 2 / haiku |
| all-layer-coverage-1.3 | app-vitals/shipwright | docs: steer test-design and test-roadmap to keep all-layer coverage when splitting layers | 1.2 | 3 / sonnet |
| all-layer-coverage-1.4 | app-vitals/shipwright | feat: flag a sharp file-count or line drop between coverage artifacts in the Coverage Gate | 1.1 | 3 / sonnet |
| all-layer-coverage-2.1 | app-vitals/agent | ci: emit per-layer lcov and publish one all-layer shipwright-coverage artifact | 1.1 | 3 / sonnet |

### Dependency Map
```
[START]
  └─ 1.1 union lcov in reader
        ├─ 1.2 docs: coverage-output.md
        │     └─ 1.3 docs: test-design / test-roadmap
        ├─ 1.4 drop guard in Coverage Gate
        └─ 2.1 agent CI per-layer lcov (cross-repo)
```

### Breaking Change Safety
- 1.1 is additive: single-file input unions to itself, so existing repos' totals are unchanged (pinned by a unit test). Safe to deploy standalone: yes.
- 2.1 must not merge before 1.1 is live, otherwise the reader would sum overlapping per-layer files and record a wrong snapshot. That ordering is the dependency edge. Safe to deploy standalone: no (needs 1.1).
- 1.2–1.4 are docs/guard changes. Safe to deploy standalone: yes.

### Decision Log
- Merge location: reader-side union rather than a CI merge job — correct for any repo CI layout, matches how hosted coverage tools behave.
- Other repos: no one-time alignment needed beyond agent; verified each uploads a single all-layer `lcov.info`.
- Owner left empty — none resolved for this session.
