# Plan: agent-readiness

## Pass 1 — 2026-11-28 — specs 1

**Home repo**: app-vitals/shipwright (sole target). Builds on `patrol-system-crons`, which has landed (`RepoCronRun`, recorder, system-cron contract).

### Technical design

**Readiness model and scorer (Features 1, 2).** One TypeScript catalogue module in `plugins/shipwright/scripts/` is the source of truth for the 28 checks (id, level, title, one owner). A pure `computeLevel` returns the highest N where every check at levels 1..N passes (`n/a` counts as pass; 0 if a Level 1 check fails). `docs/readiness.md` lists the same checks and a content test fails on drift; a banned-word content test keeps competitor names out of every file this session adds. Detectors are pure functions of repo files, the GitHub settings API and task-store run history, and are split by what they read: file-based (checkout) and GitHub/run-history. Toolchain-aware detectors reuse plan-session/prd toolchain detection and fall back to `n/a`. The `agent-readiness` skill runs the deterministic scorer (no LLM scoring), posts one `ReadinessSnapshot` and one `RepoCronRun` (`metrics: {}`), queues no tasks and writes no repo files.

**Storage (deviation from spec, approved by Dan).** The spec put `{level, checks}` in `RepoCronRun.metrics`, but `validateMetrics` (`task-store/src/repo-cron-run-service.ts:101`) accepts only an object of finite numbers, and `machineState` is documented for small carry-over state, not run output. Readiness is a measurement of a repo at a commit, like coverage, so it gets a dedicated `ReadinessSnapshot` model modelled on `CoverageSnapshot`: one row per (account, repo, commit), upserted by commit, typed `level`/`passing`/`failing` columns, a `checks` JSON array of `{id, level, result, owner}` with a zod schema, and `POST /readiness-snapshots`, `GET /readiness-snapshots`, `GET /readiness-snapshots/latest`. `RepoCronRun` stays for run history and the system-cron contract (a failed run leaves no snapshot), with `metrics: {}` (an empty object passes validation; no contract change).

**Owners (Feature 3).** Entropy gains a fixed baseline of built-in tooling checks (linter, formatter, type checker, pre-commit, CI lint/type) in `entropy-scan`/`entropy-fix`, routed auto (add matching config, hooks, wire into CI) or review (stricter mode that may break the build); findings go in `docs/patrols/entropy.md`. A new `environments` system cron (`environments-scan` + `environments-fix`, modelled on entropy and test-readiness, seeded disabled, `0 3 * * 1`) owns lockfile, tool versions, preview environment, structured logging, error tracking, tracing/metrics and staged/canary deploy, routed auto / review / plan, with `docs/patrols/environments.md` capped at 150 lines. The plan task for a missing preview environment models Shipwright's own (`docs/preview-environment.md`).

**Summary API and display (Features 4, 5).** `GET /readiness/summary` reads `ReadinessSnapshot`: `percentAtOrAboveFloor` (Level 3+), `repoCount`, `levelDistribution` (0-5), per-repo latest level + failing checks with owner + `scoredAt`, and a 12-week `trend` (each week's latest snapshot per repo). Repos whose latest snapshot is over 7 days old are `stale` and excluded from the percentage. Agent tokens see only their repos; admin sees all. Each failing check carries `ownerRunning`, computed server-side from the system-cron table (owner disabled or not scoped to the repo = false), so the metrics service does not fetch cron config. **Deviation from spec (approved by Dan):** the display is a "Readiness by repo" section on the metrics dashboard next to "Coverage by repo", fed by a new `/metrics/readiness` route over the task-store summary, instead of a new admin page. Flagged checks show "no owner running"; the section is authenticated-only.

**Breaking change scan.** Everything is additive (new table, routes, skills, seeds, docs, dashboard section). No renames or removals; every task is safe to deploy standalone. Seeds only insert missing ids and ship disabled.

**Testing.** Unit for catalogue/level/detectors/renderer; content for doc sync, banned words and skill contracts; integration for the scorer, the new table/trend aggregation and cron routing against fixture repos; smoke for the routes and the dashboard section.

### Tasks

| Task | Title | Layer | Model | Complexity | Depends on |
|------|-------|-------|-------|-----------|------------|
| RDY-1.1 | feat: add readiness catalogue, level calculation and docs page | Shared | sonnet | 3 | — |
| RDY-1.2 | feat: add ReadinessSnapshot model and routes | Database | sonnet | 4 | — |
| RDY-2.1 | feat: add file-based readiness detectors | Shared | sonnet | 4 | 1.1 |
| RDY-2.2 | feat: add GitHub-settings and run-history readiness detectors | Shared | sonnet | 4 | 1.1 |
| RDY-2.3 | feat: add agent-readiness scorer, skill and seeded cron | CLI | sonnet | 4 | 1.2, 2.1, 2.2 |
| RDY-3.1 | feat: add built-in tooling checks to entropy scan and fix | CLI | sonnet | 3 | 1.1 |
| RDY-3.2 | feat: add environments-scan skill, doc renderer and seeded cron | CLI | sonnet | 4 | 1.1 |
| RDY-3.3 | feat: add environments-fix skill | CLI | sonnet | 3 | 3.2 |
| RDY-4.1 | feat: add GET /readiness/summary | API | sonnet | 4 | 1.2, 2.3 |
| RDY-5.1 | feat: add readiness section to metrics dashboard | Frontend | sonnet | 3 | 4.1 |

### Dependency Map

```
[START]
  ├─ RDY-1.1: catalogue + level calc + docs (no deps)
  │     ├─ RDY-2.1: file-based detectors
  │     ├─ RDY-2.2: GitHub/run-history detectors
  │     ├─ RDY-3.1: entropy tooling checks
  │     └─ RDY-3.2: environments-scan + seed
  │           └─ RDY-3.3: environments-fix
  └─ RDY-1.2: ReadinessSnapshot model + routes (no deps)
RDY-1.2 + 2.1 + 2.2 ── RDY-2.3: scorer, skill, seed
RDY-1.2 + 2.3 ── RDY-4.1: summary API
RDY-4.1 ── RDY-5.1: dashboard section
```

| Task | Depends on | Blocks | HITL |
|------|-----------|--------|------|
| RDY-1.1 | — | 2.1, 2.2, 3.1, 3.2 | |
| RDY-1.2 | — | 2.3, 4.1 | |
| RDY-2.1 | 1.1 | 2.3 | |
| RDY-2.2 | 1.1 | 2.3 | |
| RDY-2.3 | 1.2, 2.1, 2.2 | 4.1 | |
| RDY-3.1 | 1.1 | — | |
| RDY-3.2 | 1.1 | 3.3 | |
| RDY-3.3 | 3.2 | — | |
| RDY-4.1 | 1.2, 2.3 | 5.1 | |
| RDY-5.1 | 4.1 | — | |

HITL scan: no tasks require human steps. All tasks are `Safe to deploy standalone: yes`.

Not carried: `task ci` green (the merge gate enforces it); "owners fix a failing repo and its next score rises" (depends on an operator enabling the crons, not a task).

## Decision Log

- Storage: `ReadinessSnapshot` table instead of `RepoCronRun.metrics` — numbers-only validator, `machineState` documented for carry-over state (Dan).
- `RepoCronRun`: kept, `metrics: {}`, for run history and the system-cron contract (Dan).
- Display: metrics dashboard section instead of a new admin page (Dan). `ownerRunning` computed in the task-store summary so the metrics service needs no cron config.
- Task prefix `RDY` (`AGR` taken). Owner left as the spec's owner.

## Pass 2 — 2026-12-02 — specs 2

**Scope**: SPEC-0002 phases 1 and 2 only (Features 7, 1, 4, 2, 3). Phases 3 to 5 (Features 5, 6, 8, 9, 11, 10, 12) are planned in later passes once these merge. Task ids continue the `RDY` stem from milestone 6. SCU-1.1, 1.2, 2.1 and 2.2 are already deployed, so nothing in phases 1 and 2 waits on them.

### Technical design

**Naming (Feature 7).** One atomic task renames the consolidation patrol to `duplication-patrol` everywhere (seed, skills, commands, catalogue owner, detector ids, fixtures, OpenAPI examples and generated types, admin docs catalogue, docs, site) with a migration that deletes the old definition and its trigger, run and finding rows. It lands first because Feature 1 requires every catalogue owner to equal a seeded cron id. The decisions registry moves from `.claude/shipwright/` to `docs/duplication-decisions.md`; the leftover legacy file is removed by a small HITL task because the CLI blocks agent writes under `.claude/**`.

**Scorer correctness (Feature 1).** Four slices: owners become cron ids and the summary reads the catalogue (7.1); reasons, the `unknown` result and one shared 7-day helper, with the enum changed together across snapshot schema, OpenAPI and generated types (7.2); branch protection read from the branch and rules endpoints (7.3); the run record linked to its task and slot with flat metrics and a `no_op` skip for unscoped repos (7.4). The `checks` column is JSON, so there is no schema migration.

**One set of detectors (Feature 4).** A pure refactor first (8.1, output pinned by existing integration tests), then the two tightened rules (8.2), so a detection change never rides along with a code move.

**Ladder (Feature 2).** Catalogue version 2 with 42 checks, joins-at, per-cron levels, the new result values and interim `n/a` for unbuilt detectors (9.1), then scoring: `level_<cron_id>` metrics, the cron-off rule and version-1 snapshot staleness (9.2).

**New checks and data (Feature 3).** The producer (`test-readiness` metrics, 10.1) precedes its consumer (10.2). Error-triage and finding-age (10.3), self-maintaining (10.4) and the docs-in-CI detector (10.5) are independent after 9.2. Features 5 and 6 checks stay interim `n/a` until phase 3.

**Breaking change scan.** The rename and the owner change are the only renames. Both are atomic: every caller moves in the same task (6.1 for the cron id and skill names, 7.1 for owner names). The enum additions are additive. Task 6.1 deletes rows keyed on the old cron id by design (no backfill, per the spec).

**Testing.** Integration for the migration, scorer, patrol/scorer agreement and summary; unit for detectors, the 7-day helper, catalogue counts and level math; content for skill text and the docs mirror; smoke for the snapshot and summary routes.

### Tasks

| Task | Title | Layer | Model | Complexity | Depends on |
|------|-------|-------|-------|-----------|------------|
| RDY-6.1 | refactor: rename consolidation patrol to duplication patrol | Shared | opus | 5 | — |
| RDY-6.2 | chore: remove legacy consolidation decisions file | CLI | haiku | 1 | 6.1 |
| RDY-7.1 | fix: make catalogue owners cron ids and read them in the summary | Shared | sonnet | 3 | 6.1 |
| RDY-7.2 | feat: add check reasons, unknown result and shared 7-day helper | Shared | sonnet | 4 | 7.1 |
| RDY-7.3 | fix: read branch protection from the branch and rules endpoints | Shared | sonnet | 3 | 7.2 |
| RDY-7.4 | feat: link the scorer run to its task and slot, record metrics, skip unscoped repos | CLI | sonnet | 4 | 7.2 |
| RDY-8.1 | refactor: patrols call the shared readiness detectors | Shared | sonnet | 4 | 7.2 |
| RDY-8.2 | fix: tighten staged-or-canary and preview-environment detectors | Shared | sonnet | 3 | 8.1 |
| RDY-9.1 | feat: add catalogue version 2 ladder, level math and docs mirror | Shared | sonnet | 4 | 7.4, 8.2 |
| RDY-9.2 | feat: score per-cron levels, cron-off rule and version-1 staleness | API | sonnet | 4 | 9.1 |
| RDY-10.1 | feat: record suite and coverage metrics in test-readiness runs | CLI | sonnet | 3 | — |
| RDY-10.2 | feat: add speed, clean-checkout and coverage readiness detectors | Shared | sonnet | 3 | 9.2, 10.1 |
| RDY-10.3 | feat: add error-triage and high-finding-age readiness detectors | Shared | sonnet | 4 | 9.2 |
| RDY-10.4 | feat: add self-maintaining readiness detectors | Shared | sonnet | 4 | 9.2 |
| RDY-10.5 | feat: add links-and-commands-in-CI readiness detector | Shared | haiku | 2 | 9.2 |

### Dependency Map

```
[START]
  ├─ RDY-6.1: rename to duplication-patrol (no deps)
  │     ├─ RDY-6.2: remove legacy decisions file (⚠ HITL)
  │     └─ RDY-7.1: owners = cron ids
  │           └─ RDY-7.2: reasons, unknown, 7-day helper
  │                 ├─ RDY-7.3: branch protection reads
  │                 ├─ RDY-7.4: run record, metrics, no_op skip
  │                 └─ RDY-8.1: shared detectors refactor
  │                       └─ RDY-8.2: tighten deploy detectors
  │   RDY-7.4 + 8.2 ── RDY-9.1: catalogue v2 ladder
  │                       └─ RDY-9.2: per-cron levels, cron-off, v1 staleness
  │                             ├─ RDY-10.3, 10.4, 10.5 (detectors)
  │                             └─ RDY-10.2 (also needs 10.1)
  └─ RDY-10.1: test-readiness metrics (no deps)
```

| Task | Depends on | Blocks | HITL |
|------|-----------|--------|------|
| RDY-6.1 | — | 6.2, 7.1 | |
| RDY-6.2 | 6.1 | — | ⚠ HITL |
| RDY-7.1 | 6.1 | 7.2 | |
| RDY-7.2 | 7.1 | 7.3, 7.4, 8.1 | |
| RDY-7.3 | 7.2 | — | |
| RDY-7.4 | 7.2 | 9.1 | |
| RDY-8.1 | 7.2 | 8.2 | |
| RDY-8.2 | 8.1 | 9.1 | |
| RDY-9.1 | 7.4, 8.2 | 9.2 | |
| RDY-9.2 | 9.1 | 10.2, 10.3, 10.4, 10.5 | |
| RDY-10.1 | — | 10.2 | |
| RDY-10.2 | 9.2, 10.1 | — | |
| RDY-10.3 | 9.2 | — | |
| RDY-10.4 | 9.2 | — | |
| RDY-10.5 | 9.2 | — | |

HITL scan: RDY-6.2 (Type A, `.claude/**` write blocked by the CLI). All other tasks are `Safe to deploy standalone: yes`.

Not carried: spec Success Criteria and the phase 3 to 5 sequencing statements (planned in later passes); "tests land with the code" and `task ci` green (the merge gate enforces them).

## Pass 2 Decision Log

- Rename shape: one atomic task, not two (Dan). A split would leave the skills and the cron id disagreeing between PRs.
- Deviation from spec: no forwarding stubs for the old skill and command names (Dan). The migration deletes the old cron definition and its rows, so a task queued under the old name has nothing to run against anyway. The "old command name runs the new skill" criterion is dropped.
- Deviation from spec: the decisions registry moves out of `.claude/shipwright/` to `docs/duplication-decisions.md` (Dan), because agent writes under `.claude/**` are blocked. 6.1 copies the content and re-points the skills; 6.2 is a HITL `git rm` of the legacy file. `test-readiness-decisions.md` also lives in `.claude/shipwright/` and is out of scope for this pass.
- Feature 1 split into four tasks and Feature 2 into catalogue and scoring halves, to keep each PR reviewable.
- Task 10.1 has no dependency edges: it only changes the `test-readiness` skill text, and the spec asks for producers before consumers, which the 10.2 edge enforces.
- No `@released` or `@deployed` edges: nothing here needs an upstream change to be live.

## Pass 3 — 2026-12-02 — specs 2

**Scope**: SPEC-0002 phase 3 only (Features 5 and 6). Phases 1 and 2 are deployed (RDY-6.1 to RDY-10.5, except the HITL cleanup task RDY-6.2). Phases 4 and 5 (Features 8, 9, 11, 10, 12) stay unplanned. SPEC-0002 is already marked planned in the store, because planned-ness is derived from tasks that reference it; this pass uses it as the explicit input and its tasks reference spec number 2. Task ids continue the `RDY` stem from milestone 11.

### Technical design

**Pre-commit standard (Feature 5).** `pre-commit-configured` already exists and is shared by the scorer and the entropy baseline. Make it content-aware (11.1): it passes only when the hook configuration runs a lint or format command and a secret scanner, across the four accepted forms, with a reason that names what is missing; the secret-scanner list is shared with the CI secret-scanning detector. Then the entropy fix task prescribes the Lefthook standard instead of generic text (11.2); the fix stays `auto`.

**CVE scan check (Feature 6).** Split the combined dependency check (12.1): `dependency-automation` becomes update-bot-only, and `cve-scan-ci`, which today shows the interim `n/a`, gets a detector that passes on a recognised scanner in CI whether or not it can fail the build. Trivy leaves the recognised list because the security patrol deliberately excludes it; Grype stays so image-scan-only repos pass.

**Artifact-driven dependency scanning (deviation from the spec, approved by Dan).** The spec had `security-patrol` turn vulnerabilities into fix tasks "from its own scan". Instead the patrol follows the image-scan-patrol model: a scheduled CI workflow runs a pinned osv-scanner and uploads a `dependency-scan-report` artifact; `security-scan` reads it and records `osv-cve` findings, with no fallback scan of its own. A template and contract document (12.2), this repo's own workflow (12.3), the artifact reader plus a `posture-cve-scan-missing` finding (12.4), the `security-fix` auto route that queues one add-the-workflow task per repo (12.5), and finally removal of the checkout scan (12.6) land in that order. Findings keep the `osv-cve` rule id and fingerprints, so existing ones dedupe.

**Breaking change scan.** The only removal is the checkout osv-scanner pass in `security-scan` (12.6). It follows add, migrate, remove: the reader (12.4), this repo's workflow (12.3) and the fix route (12.5) land first. The narrowing of `dependency-automation` (12.1) and the content-aware pre-commit detector (11.1) change scores for real repos by design; both callers share one detector. Everything else is additive.

**Coverage gap (accepted).** After 12.6, a repo with no dependency scan workflow has no `osv-cve` findings until its add-the-workflow task merges. `posture-cve-scan-missing` queues that task on the next scan, so the gap closes itself.

**Testing.** Unit for the two detectors over fixture trees; integration for the entropy fix text and the scorer and patrol agreement; content tests for the template, the `security-scan` and `security-fix` skills and the entropy-fix skill.

### Tasks

| Task | Title | Layer | Model | Complexity | Depends on |
|------|-------|-------|-------|-----------|------------|
| RDY-11.1 | feat: make the pre-commit readiness detector content-aware | Shared | sonnet | 3 | — |
| RDY-11.2 | feat: prescribe the Lefthook standard in the pre-commit fix task | CLI | sonnet | 3 | 11.1 |
| RDY-12.1 | feat: split the CVE scan check from dependency-update automation | Shared | sonnet | 3 | — |
| RDY-12.2 | docs: add the dependency scan workflow template and artifact contract | Shared | haiku | 2 | — |
| RDY-12.3 | ci: add the scheduled dependency scan workflow to this repo | Shared | haiku | 2 | 12.2 |
| RDY-12.4 | feat: security-scan reads the dependency scan artifact | CLI | sonnet | 4 | 12.2 |
| RDY-12.5 | feat: route the missing-scan posture finding in security-fix | CLI | haiku | 2 | 12.4 |
| RDY-12.6 | refactor: remove security-scan's own dependency lockfile scan | CLI | sonnet | 3 | 12.3, 12.4, 12.5 |

### Dependency Map

```
[START]
  ├─ RDY-11.1: content-aware pre-commit detector (no deps)
  │     └─ RDY-11.2: fix task prescribes Lefthook standard
  ├─ RDY-12.1: split CVE check from dependency automation (no deps)
  └─ RDY-12.2: dependency scan template + artifact contract (no deps)
        ├─ RDY-12.3: scan workflow in this repo
        └─ RDY-12.4: security-scan reads the artifact
              ├─ RDY-12.5: security-fix routes the missing-scan finding
              └─ (12.3 + 12.4 + 12.5) ── RDY-12.6: remove the checkout scan
```

| Task | Depends on | Blocks | HITL |
|------|-----------|--------|------|
| RDY-11.1 | — | 11.2 | |
| RDY-11.2 | 11.1 | — | |
| RDY-12.1 | — | — | |
| RDY-12.2 | — | 12.3, 12.4 | |
| RDY-12.3 | 12.2 | 12.6 | |
| RDY-12.4 | 12.2 | 12.5, 12.6 | |
| RDY-12.5 | 12.4 | 12.6 | |
| RDY-12.6 | 12.3, 12.4, 12.5 | — | |

HITL scan: no tasks require human steps. The new workflow uses no repository secrets. All tasks are `Safe to deploy standalone: yes` (12.6 once its dependencies have merged).

Not carried: spec Success Criteria and the phase 4 and 5 sequencing statements (planned in later passes); "tests land with the code" and `task ci` green (the merge gate enforces them).

## Pass 3 Decision Log

- Deviation from spec: `security-patrol` reads a CI-produced `dependency-scan-report` artifact and keeps no scan of its own (Dan), instead of the spec's "from its own scan". This follows image-scan-patrol, gives one scan and one answer, and runs the scanner where the lockfile tooling and network are.
- Staged as add, reader, route, remove (12.2 to 12.6) so the checkout scan goes only after the reader exists.
- `security-fix` learns of a missing scan through a posture finding (`posture-cve-scan-missing`), the pattern image-scan-patrol used, not by reading the readiness snapshot.
- Trivy dropped from the recognised scanner list (the patrol excludes it); Grype kept so an image-scan-only repo still passes `cve-scan-ci`. Logged as defaults.
- The stale-scan posture finding is recorded but not routed, like the other posture rules that are not a single mechanical fix.
- No `@released` or `@deployed` edges.

## Pass 4 — 2026-12-08 — specs 2

**Scope**: SPEC-0002 phases 4 and 5 without Feature 8: Features 9, 11, 10 and 12. Feature 8 (per-account and per-repo check settings) is excluded by decision and stays unplanned. Phases 1 to 3 are deployed (RDY-6.1 to RDY-12.6), as are SCU-1.1, SCU-1.2, SCU-2.1 and SCU-2.2. Feature 11 is partly built already (cards collapse by default and the edited card reopens on a validation error), so only its remaining behaviours are planned. Task ids continue the `RDY` stem from milestone 13.

### Technical design

**Shared text (Feature 9).** The cron summaries in `admin/src/coding/system-cron-docs.ts` move to a new module in the plugin directory beside `readiness-catalogue.ts` (13.1), and gain one description per owning cron per level, including the "not yet" cells below a cron's joins-at level. The move is atomic: the admin page, its smoke test, the drift guard and `site/docs-source-map.json` switch to the new module in the same pull request and the old file is deleted. The task store serves the ladder, check titles, summaries, anchors and per-level descriptions from one read endpoint, `GET /readiness/catalogue` (13.2). The public system-crons page gains a sub-section and anchor per level under each cron, and the drift guard is extended to the per-level text (13.3).

**System-crons page (Feature 11, remaining).** Cron cards share one exclusive group so opening one closes the others; `?cron=<id>` opens that card; save, enable and disable redirect back with the edited card open; the collapsible wrapper around run history is removed while the counts line, the filter controls and the hidden never-run rows stay; the closed card also shows schedule and scope (14.1).

**Readiness by repo (Feature 10).** `GET /readiness/summary` gains additive fields (15.1): per repo, a level change over a caller-chosen window and whether any owning cron covers the repo; per repo and cron, its level, level change, whether the cron is off or out of scope, open and waiting task counts and the cron's session slug; per failing check, its title and reason. The metrics service passes these through, forwards the change window from the page's date range, exposes the catalogue, and tells the client script whether the viewer is an admin (15.2). The dashboard section becomes one row per repo with a level bar on a fixed 0 to 5 scale, a change arrow and a stale marker, expanding to one row per cron with its level and exactly one status link (15.3). The collapsed "What's holding this repo back" table and the per-cell popovers follow (15.4).

**README badge (Feature 12).** Six static badge images and a pure README badge-line rewrite script live in the plugin (16.1). `docs-freshness` runs the badge step only inside a docs pull request it is already opening, after the material-change decision, and adds the badge files to both the staged set and the discard path (16.2).

**Breaking change scan.** One move: `admin/src/coding/system-cron-docs.ts` (13.1), updated atomically with every importer. One consumer cannot be updated by an agent: the repo's own feature-help skill and workflow under `.claude/` name the old path, so a human step follows (13.4). The dashboard drops the percentage headline and trend chart from the page only; the API keeps `percentAtOrAboveFloor` and `trend`. Every other change is additive. No `@app-vitals/agent-*` export is needed, so there is no cross-repo producer task and no release gate.

**Testing.** Unit for the catalogue module, the drift guard, the status and row builders and the badge rewrite; integration against a real database for the summary's new fields; smoke for the catalogue route, the metrics routes and the system-crons page markup; e2e for the dashboard expand, collapse and admin-only link; a site test for anchors; a content test for the docs-freshness badge step.

### Tasks

| Task | Title | Layer | Model | Complexity | Depends on | HITL |
|------|-------|-------|-------|-----------|------------|------|
| RDY-13.1 | refactor: move system cron summaries beside the readiness catalogue and add per-level descriptions | Shared | sonnet | 3 | — | |
| RDY-13.2 | feat: add GET /readiness/catalogue | API | sonnet | 3 | 13.1 | |
| RDY-13.3 | docs: add per-level sections to the system crons page and extend the drift guard | Shared | sonnet | 3 | 13.1 | |
| RDY-13.4 | chore: point the feature-help skill at the moved catalogue | Shared | haiku | 1 | 13.1 | ⚠ HITL |
| RDY-14.1 | feat: open one system cron card at a time, open by link, show run history inline | Frontend | sonnet | 3 | 13.1 | |
| RDY-15.1 | feat: add per-cron status inputs and level change to the readiness summary | API | sonnet | 4 | — | |
| RDY-15.2 | feat: pass readiness status fields, catalogue and viewer role to the dashboard | API | sonnet | 3 | 13.2, 15.1 | |
| RDY-15.3 | feat: show readiness by repo as level bars with a row per cron | Frontend | sonnet | 4 | 14.1, 15.2 | |
| RDY-15.4 | feat: add the "what's holding this repo back" table and level popovers | Frontend | sonnet | 3 | 15.3 | |
| RDY-16.1 | feat: add readiness badge images and the README badge line script | Shared | sonnet | 3 | — | |
| RDY-16.2 | feat: docs-freshness updates the readiness badge inside its docs pull request | CLI | sonnet | 3 | 16.1 | |

### Dependency Map

```
[START]
  ├─ RDY-13.1 shared summaries and per-level descriptions
  │     ├─ RDY-13.2 catalogue endpoint
  │     ├─ RDY-13.3 docs page per-level sections and drift guard
  │     ├─ RDY-13.4 feature-help skill path (HITL)
  │     └─ RDY-14.1 system-crons page: exclusive cards, open by link
  ├─ RDY-15.1 summary: per-cron status inputs and level change
  │     └─ RDY-15.2 metrics pass-through, catalogue, viewer role (needs 13.2, 15.1)
  │           └─ RDY-15.3 level bars and per-cron rows (needs 14.1, 15.2)
  │                 └─ RDY-15.4 detail table and popovers
  └─ RDY-16.1 badge images and rewrite script
        └─ RDY-16.2 docs-freshness badge step
```

| Task | Depends on | Blocks | HITL |
|------|-----------|--------|------|
| RDY-13.1 | — | 13.2, 13.3, 13.4, 14.1 | |
| RDY-13.2 | 13.1 | 15.2 | |
| RDY-13.3 | 13.1 | — | |
| RDY-13.4 | 13.1 | — | ⚠ HITL |
| RDY-14.1 | 13.1 | 15.3 | |
| RDY-15.1 | — | 15.2 | |
| RDY-15.2 | 13.2, 15.1 | 15.3 | |
| RDY-15.3 | 14.1, 15.2 | 15.4 | |
| RDY-15.4 | 15.3 | — | |
| RDY-16.1 | — | 16.2 | |
| RDY-16.2 | 16.1 | — | |

Not carried:
- Feature 8 and everything that depends on it: the settings model, routes and page, the `checks_disabled` run metric, the "Turned off for this account" state and the rule that the badge reflects an account's own settings. Excluded by decision.
- "Feature 11, then Features 10 and 12": kept for Feature 10 (15.3 depends on 14.1). Not kept for Feature 12, which shares no code with Feature 11.
- "Task SCU-1.2 is rewritten before it starts": SCU-1.2 is already deployed; 14.1 moves its controls out of the inner collapse instead.

## Pass 4 Decision Log

- Deviation from spec: the level change arrow follows the dashboard's date range (1, 7, 30 or 90 days) instead of a fixed 30 days. The summary takes the window as a parameter and defaults to 30.
- Deviation from spec: the admin system-crons page imports the shared summaries directly from the plugin directory instead of reading the catalogue endpoint, so its tooltips need no network call. The dashboard reads the endpoint. There is still one copy of the text.
- The dashboard gets its own small popover instead of reusing the admin one, which lives in a platform package the metrics service does not depend on. This avoids a cross-repo task and a release gate.
- The percentage headline and the 12-week trend chart are removed from the page as the spec says; the API fields stay.
- Status is derived in the dashboard script from inputs the summary provides, as the spec's source map lays out, so the five statuses are unit-tested from fixtures.
- 14.1 depends on 13.1 only because both edit the system-crons page and its smoke test.
- No `@released` or `@deployed` edges.
