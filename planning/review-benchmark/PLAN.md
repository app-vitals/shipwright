# Review benchmark, phase one: technical plan

Spec: `planning/review-benchmark/PRODUCT-SPEC.md`. Repo: `app-vitals/shipwright`. Phase one only; no task comes from the spec's phase two section.

## Design

One new Bun workspace, `benchmark/`, run through `task benchmark:*`. The plugin package gains no code; no reviewer, prompt, threshold or review step changes.

| Area | Design |
|---|---|
| Format | `set.json` plus one JSON file per case, JSON Schemas inside the workspace, following `plugins/shipwright/scripts/config-schemas.ts`. A head or base is a commit, a commit with paths from another commit, or a commit plus a published patch link. |
| Checkout | git through an injected runner with a clean, credential-free config. Base and head are written as two new commits with one fixed message, base first, so the three-dot diff live review uses works for every case. |
| Inputs | Reuse `buildReviewInputs` from `plugins/shipwright/scripts/build-review-inputs.ts`. |
| Run | One fresh headless run per unit, not in bare mode, hardened by flags and environment, read-only tools, no web, confined to a temporary folder. Launch mode and confinement are settled by a real trial before the runner is built. |
| Credential | `SHIPWRIGHT_BENCHMARK_OAUTH_TOKEN` (passed as `CLAUDE_CODE_OAUTH_TOKEN`), else `ANTHROPIC_API_KEY`; exactly one, handed only to the headless run. |
| Import | Java: defect head is the fixed commit plus its published patch. Python: defect base is the buggy commit plus its published patch. Clean cases mirror defect cases, so both change source files only. |
| Score and report | Pure functions over stored records; a blind judge behind the same launcher. The public view is computed from publishable reviewers' records alone. |

Test fixtures: a script builds a small made-up git repository with stable commit ids, with a repository-location override so tests stay offline. Importer fixtures are made up in each source's format rather than copied from it.

Test layers follow the spec's Testing Strategy: unit for schemas, argv builders, matching, scoring and rendering; integration for git, import and harness with injected doubles; content tests for committed files and the guide. CI makes no model or network call. Real-model checks are manual.

## Decisions

- Java cases use the set's own buggy version. The published patch applied to the real buggy commit for only 10 of 22 sampled bugs; see the [set's description of its bugs](https://github.com/rjust/defects4j#the-bugs).
- Clean cases mirror defect cases. A sample of 12 Python fix commits all changed tests, which would have told the two kinds apart.
- No hidden slice in phase one. When tuning starts, unused bugs are imported as a fresh set.
- The trial and smoke runs use an OAuth token on the same account as other work, not a separate spend-capped key. There is no account-side cap for the benchmark; each run is limited by `--max-budget-usd`. [Bare mode](https://code.claude.com/docs/en/headless) is not used, since it does not read an OAuth token.
- Nothing the benchmark produces is published for now. Imported sets, run records, scores and reports stay in git-ignored or outside directories; only made-up fixtures are committed.
- The import built in tasks 3.1 and 3.2 accepts any `--sets-dir`. Task 2.4 adds its refusal of a directory inside the repository that git does not ignore (spec Feature 2), with an integration test.
- BugsInPy has no license file and is approved for private scoring only, with no republishing or redistribution.
- The spec's other proposed defaults are accepted as written. All tasks are medium priority.

## Risks

- The Python set's repository shows no license file, so its data stays private.
- Cloning an outside public repository through the building agent's default git setup was refused. The benchmark's own git uses no credentials and is expected to fetch directly; this is not yet verified.
- OAuth token sign-in worked in one minimal hardened run with no tools or plugin. The full reviewer argv and confinement with a real model are not yet verified. Task 1.4 blocks if either cannot be met.
- A token in the building agent's environment is readable by every command that agent runs.
- Cost under an OAuth token is the client's estimate, not a bill.
- Some Java projects in the research set are not in public git and are skipped.

## Tasks

| Task | Title | Depends on | Hours | Model | Person |
|---|---|---|---|---|---|
| 1.1 | build: add the benchmark workspace | - | 2 | sonnet |  |
| 1.2 | feat: add benchmark case and set format with validation | 1.1 | 6 | sonnet |  |
| 1.4 | feat: trial how the benchmark launches a reviewer | 1.1 | 4 | sonnet |  |
| 2.1 | feat: prepare an isolated checkout and review inputs per case | 1.2 | 6 | sonnet |  |
| 2.2 | feat: add benchmark reviewer registry, baseline and prompt version | 1.2, 1.4 | 4 | sonnet |  |
| 2.3 | feat: run one isolated review and record it | 2.1, 2.2 | 8 | opus |  |
| 2.4 | feat: plan, run, pilot and resume a benchmark matrix | 2.3 | 6 | sonnet |  |
| 2.5 | feat: add reviewer contract check and the benchmark guide | 2.4 | 4 | sonnet |  |
| 3.1 | feat: import Java research bugs into benchmark cases | 2.1 | 8 | sonnet |  |
| 3.2 | feat: import Python research bugs into benchmark cases | 3.1 | 4 | sonnet |  |
| 3.3 | chore: confirm the Python bug set's license | - | 1 | haiku | ⚠ HITL |
| 3.4 | feat: build the proof-of-concept sets locally | 3.2, 3.3 | 4 | sonnet |  |
| 4.1 | feat: match findings to labels with a blind judge | 2.4 | 6 | sonnet |  |
| 4.2 | feat: score benchmark runs per reviewer and model | 4.1 | 6 | sonnet |  |
| 5.1 | feat: render benchmark reports | 4.2 | 6 | sonnet |  |
| 5.2 | feat: list and compare benchmark runs | 4.2 | 4 | sonnet |  |
| 6.1 | chore: produce the first private benchmark report | 2.5, 3.4, 5.1 | 3 | haiku | ⚠ HITL |

## Dependency map

```
[START]
  ├─ 1.1
  │   ├─ 1.2 ─ 2.1 ─ 3.1 ─ 3.2 ─ 3.4   (3.4 also needs 3.3)
  │   └─ 1.4 ─ 2.2 (also needs 1.2) ─ 2.3 (also needs 2.1) ─ 2.4
  │                                                          ├─ 2.5
  │                                                          └─ 4.1 ─ 4.2 ─┬─ 5.1
  │                                                                        └─ 5.2
  └─ 3.3  (person)

6.1 (person) needs 2.5, 3.4, 5.1
```

## Breaking change safety

Everything is new code under `benchmark/` except adding the workspace, which task 1.1 handles in one PR. Consumers that list workspaces:

| Consumer | Where | Change |
|---|---|---|
| admin image | `admin/Dockerfile:43` (frozen install at 46) | copy the new manifest |
| task-store image | `task-store/Dockerfile:25` (28) | copy the new manifest |
| metrics image | `metrics/Dockerfile:35` (38) | copy the new manifest |
| mcp-server image | `mcp-server/Dockerfile:27` (30) | copy the new manifest |
| local image | `local/Dockerfile:34-35` | copies the whole tree; no edit expected |
| agent image | `agent/Dockerfile` | runs no frozen workspace install; no edit expected |
| workspace preload test | `scripts/test-env-preload.integration.test.ts:31` | add the workspace |
| config-docs check | `scripts/check-config-docs.ts:234` | scan `benchmark/src` |

No database, API or contract changes.

## Not carried

- "No reviewer, prompt, threshold or review step changed": no task does this; each PR's review enforces it.
- "`task ci` passes": the repo's merge gate already enforces it.
