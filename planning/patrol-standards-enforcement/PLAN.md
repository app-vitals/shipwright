# Plan: patrol-standards-enforcement

**Repo:** app-vitals/shipwright
**Session:** patrol-standards-enforcement

## Pass 1 — 2026-12-25 — no spec (verbal description)

### Context

The `service-layer-consolidation` session (90 tasks, 21 milestones) was a manual backfill of drift the patrols never flagged: the same access, scope, classification and filtering rules re-implemented across routes, services, MCP tools and admin renderers. Findings from reading the current patrols:

- `duplication-patrol` has run twice (2026-12-07 and 2026-12-21), each tracking one small finding; nothing has reached `ready_to_propose`.
- The promotion gate (`occurrence_count >= 3`, `consecutive_stable_runs >= 2`, weekly runs) takes at least three weeks, and the fingerprint includes the file list, so a new file resets a pattern's history.
- Churn only ranks; it never speeds promotion. The survey is one broad sample per run with no partitioning or coverage measure.
- The definition ("same responsibility implemented independently twice") misses "a second implementation of a rule that already has a canonical home" and logic in the wrong layer.
- `entropy-scan`'s `architecture_layering` only checks handler to data; `duplicated_utility` is a fixed helper list. Neither is baselined or enforced at PR time.
- The readiness check `no-stale-duplication-pattern` passes when nothing is ready, so a patrol that finds nothing scores perfectly.
- Config split: `.shipwright/` holds structured repo config (suppressions.yml, coverage.json, branches.json), while principles overrides and decisions files sit in `.claude/shipwright/` as markdown. Agents cannot write `.claude/**` in headless runs, so `--init` cannot work there, and no repo has ever created a principles override.

Research (secondary sources, not all checked against originals): architectural fitness functions with baselined violations (dependency-cruiser baseline and shrink-only mode, ArchUnit); recurring "garbage collection" agents plus golden principles (OpenAI harness engineering, per write-ups); custom ast-grep and Semgrep rules fed back to agents; GitClear data on rising duplication; SECURITY.md plus AGENTS.md as an emerging security-model convention (Chromium guidelines, Apache projects). No standard exists for an agent-facing security file.

### Design

**Patterns, gates and discovery are separate.**
- A **pattern** is structured config (YAML): id, kind (`enforce` | `exemplar`), description, canonical home, detector config, `appliesWhen` paths, severity, fix route (auto, review, hitl), optional `principle` link, baseline path. Plugin defaults are namespaced `shipwright/<id>` and ship as opinionated, overridable examples. A repo adds `.shipwright/patterns/<id>.yml`, may `extends:` a default, or disable one by id with a reason. Baselines are `.shipwright/patterns/baselines/<id>.json`.
- **Detectors** (built-in plugin runner, no new dependency): `import-boundary`, `forbidden-pattern`, `forbidden-path`, `single-home`, `required-parameter`. Matching uses file plus snippet, never line numbers. An ast-grep detector kind may be added later as an optional extra.
- **Baselines are shrink-only.** New violations fail, stale entries fail, the runner never adds entries except `--init-baseline` for a new pattern. CODEOWNERS protects patterns, suppressions and SECURITY.md.
- **Gate:** `pattern-check` runs in the existing required CI job, in the review lens and in the dev-task pre-flight and post-check. It fails only on new violations.
- **Scan and fix:** `entropy-scan` runs the patterns (a principle with a linked pattern skips its LLM `Detection`); `entropy-fix` routes obvious violations `auto` (no human step) and judgment cases `needs-review:` or `hitl` as the other patrols do, and every fix shrinks the baseline.
- **Discovery:** `duplication-scan` becomes a pattern miner: partitioned per service with a coverage metric, a canonical-home lens, 2-occurrence promotion for rule-class patterns, a responsibility-keyed fingerprint, and a `proposed_pattern` on promotion. `duplication-fix` queues the add-pattern task first, then strangler-fig tasks ending at an empty baseline.
- **Readiness:** `patterns-declared` (fails when none), `pattern-gate-in-ci`, `pattern-baselines-shrinking`, `patrol-coverage`, an adoption signal for Shipwright defaults, and `no-stale-duplication-pattern` no longer passes on silence.
- **Config location and format:** repo-side Shipwright config moves to `.shipwright/`. Rule: structured config is `.json` or `.yml`; markdown is for prose. Principles override is `.shipwright/principles.yml`, merged by id; legacy `.claude/shipwright/*.md` stays a deprecated fallback. The plugin default principles become YAML. The rule itself ships as the default pattern `shipwright/config-format`.
- **Security:** root `SECURITY.md` is the human and agent-readable security model (`## Security model`, `## Not vulnerabilities`); machine-readable allowlists live in security patterns; accepted risks stay in `suppressions.yml`. Default security patterns link to the existing security principles.

**Views/UX.** None. **DB.** None. **APIs.** None (run-record metrics only).

**Plugin source.** Skills, references and agents are authored in `plugin-src/shipwright/` and generated into `plugins/shipwright/` with `bun run generate:plugin`; every task touching them edits `plugin-src/`, regenerates and commits both.

**Tests.** Unit tests per detector, loader and baseline; integration test for the CLI and the default pattern set; content tests for each skill and reference land in the same task that changes it; doc-contract tests for the guide and patrol contract land with 10.1; the readiness-patrol-agreement test is updated alongside catalogue changes.

### Sequencing

1. Milestone 1 (engine) first; 5.1, 5.5, 8.1 (needs 1.1) and 9.2 have little or no dependency and can start early.
2. 2.x seeds and baselines the repo; the PR gate (3.1) lands only after 2.2 so main is green. Tasks that remove a baselined violation (5.5, 8.2, 8.3, any fix) shrink the baseline in the same PR.
3. 4.x, 5.2 to 5.4 and 6.x follow the engine. 10.1 docs and doc-contract tests last.
4. vitals-os is a later pilot pass, not part of this one.

### Breaking Change Safety

- The `.claude/shipwright/*.md` override paths stay readable as a deprecated fallback (8.1) before anything is removed; no repo has created one today. Converting the plugin default principles (8.3) keeps a markdown read path.
- The duplication fingerprint change (5.2) leaves the two existing tracking findings in place as legacy-keyed.
- Folding `docs/duplication-decisions.md` (5.5) migrates entries before deleting the file.
- The new CI step (3.1) lands after baselines exist (2.2), so main stays green.
- Same-PR shrink rule: any task that removes or moves a baselined violation shrinks that baseline in the same PR, because stale entries fail the gate. This covers 5.5 (deletes `docs/duplication-decisions.md`), 8.2 and 8.3 (move or convert config that `shipwright/config-format` may baseline), which have no dependency on 2.2/3.1: if they land before 2.2 there is nothing to shrink, and if after, the PR edits the baseline. A PR branched before 2.2 or 3.1 merged rebases and re-checks before merge.
- Safe to deploy standalone: yes for every task, given the same-PR shrink rule.

### Tasks

| ID | Title | Layer | Hours | Cx | Model | Deps |
|---|---|---|---|---|---|---|
| 1.1 | feat: pattern schema and loader with plugin defaults and repo overrides | Shared | 6 | 4 | sonnet | — |
| 1.2 | feat: import-boundary, forbidden-pattern and forbidden-path detectors | Shared | 6 | 4 | sonnet | 1.1 |
| 1.3 | feat: single-home and required-parameter detectors | Shared | 6 | 4 | sonnet | 1.1 |
| 1.4 | feat: shrink-only baselines | Shared | 5 | 3 | sonnet | 1.1 |
| 1.5 | feat: pattern-check CLI with JSON output, exit codes and run metrics | CLI | 5 | 3 | sonnet | 1.2, 1.3, 1.4 |
| 2.1 | feat: opinionated default patterns shipped as examples | Shared | 6 | 3 | sonnet | 1.5 |
| 2.2 | feat: shipwright's own patterns and baselines | Shared | 6 | 4 | sonnet | 2.1 |
| 3.1 | ci: run pattern-check on pull requests and fail on new violations | CLI | 3 | 2 | haiku | 2.2 |
| 3.2 | feat: review lens for patterns, open candidates and the security model, with its content test | Shared | 5 | 3 | sonnet | 1.5 |
| 3.3 | feat: dev-task pre-flight and post-check against patterns, with its content test | Shared | 4 | 3 | sonnet | 1.5 |
| 4.1 | feat: entropy-scan runs patterns and skips LLM detection for linked principles, with its content test | Shared | 5 | 3 | sonnet | 2.1 |
| 4.2 | feat: entropy-fix routes pattern violations and shrinks the baseline, with its content test | Shared | 6 | 4 | sonnet | 4.1 |
| 5.1 | refactor: partitioned duplication scan with coverage metric, with its content test | Shared | 5 | 3 | sonnet | — |
| 5.2 | feat: canonical-home lens, rule-class promotion and responsibility-keyed fingerprint, with its content test | Shared | 6 | 4 | sonnet | 5.1 |
| 5.3 | feat: duplication-scan emits a proposed pattern on promotion, with its content test | Shared | 4 | 3 | sonnet | 5.2, 1.5 |
| 5.4 | refactor: duplication-fix queues the add-pattern task first, with its content test | Shared | 6 | 4 | sonnet | 5.3 |
| 5.5 | refactor: fold duplication-decisions into suppressions.yml | Shared | 5 | 3 | sonnet | — |
| 6.1 | feat: readiness checks patterns-declared and pattern-gate-in-ci | API | 5 | 3 | sonnet | 3.1, 4.1 |
| 6.2 | feat: readiness checks pattern-baselines-shrinking and patrol-coverage | API | 5 | 3 | sonnet | 4.1, 5.1 |
| 6.3 | refactor: no-stale-duplication-pattern stops passing on silence, with its content test | API | 4 | 3 | sonnet | 6.2 |
| 8.1 | refactor: loaders read .shipwright config with merge by id | Shared | 6 | 4 | sonnet | 1.1 |
| 8.2 | chore: move test-readiness-decisions out of .claude ⚠ HITL | Shared | 1 | 1 | haiku | 8.1 |
| 8.3 | refactor: convert the plugin default principles to YAML | Shared | 6 | 4 | sonnet | 8.1 |
| 9.1 | feat: default security patterns, baselined in the same PR via --init-baseline | Shared | 6 | 4 | sonnet | 2.2 |
| 9.2 | feat: SECURITY.md security model template and posture check | Shared | 5 | 3 | sonnet | — |
| 9.3 | docs: shipwright's SECURITY.md security model | CLI | 3 | 2 | haiku | 9.2 |
| 9.4 | chore: CODEOWNERS for the ratchet files | CLI | 2 | 1 | haiku | 2.2 |
| 10.1 | docs: patterns guide and patrol contract, with doc-contract tests | CLI | 5 | 2 | sonnet | 2.2, 4.2, 5.4, 6.3, 8.1 |

Task ids carry the `patrol-standards-enforcement-` prefix. Milestone 7 was folded into milestone 10, so numbering skips it. Priority is medium on every task.

### Dependency graph

```
1.1 ─┬─ 1.2 ─┐
     ├─ 1.3 ─┼─ 1.5 ─┬─ 2.1 ─┬─ 2.2 ─┬─ 3.1 ─┐
     └─ 1.4 ─┘       │       │       └─ 9.4  ├─ 6.1
                     │       ├─ 4.1 ─────────┘
                     │       │    └─ 4.2
                     ├─ 3.2  └─ 9.1 (from 2.2)
                     ├─ 3.3
                     └─ 5.3 (also 5.2)
5.1 ─ 5.2 ─ 5.3 ─ 5.4          5.1 + 4.1 ─ 6.2 ─ 6.3
5.5 (none)   9.2 ─ 9.3
1.1 ─ 8.1 ─┬─ 8.2 (HITL)
           └─ 8.3
10.1 (2.2, 4.2, 5.4, 6.3, 8.1)
```

### Decision Log

- Detector engine: Dan chose the built-in plugin runner over ast-grep.
- Rule location: patterns and baselines live in the repo under `.shipwright/`; the plugin and cron ship opinionated defaults as examples (Dan).
- `docs/duplication-decisions.md` folds into `.shipwright/suppressions.yml` (Dan chose to migrate).
- Routing: obvious fixes go `auto` with no human step; judgment cases follow the other patrols' `needs-review:` or hitl conventions (Dan).
- Security: root `SECURITY.md` carries the security model; no separate `.shipwright/security.md` (Dan chose SECURITY.md).
- Format rule: structured config is `.json` or `.yml`, prose is markdown (Dan). It ships as the default pattern `shipwright/config-format`, so repos adopting Shipwright inherit it and stay tied to it by namespace.
- Milestone 8 (config out of `.claude/`) approved by Dan in the final task list.
- Session slug `patrol-standards-enforcement`: derived from the request.
- Not carried: the four existing `layering-guard.ts` files stay as they are (folding them into patterns is a later pass); vitals-os pilot is a later pass; an ast-grep detector kind is deferred.
