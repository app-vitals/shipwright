# Agent Readiness

Shipwright scores each repo from Level 1 to Level 5 on how ready it is for agents to deliver changes autonomously. Level 3 is the floor every repo aims for.

The model is open and versioned (catalogue version 6). The source of truth is [`plugins/shipwright/scripts/readiness-catalogue.ts`](../plugins/shipwright/scripts/readiness-catalogue.ts); a content test keeps this page in sync with it.

## How a level is computed

- Each check is a pure function of repo files, the GitHub repo settings API and the task-store run history. It returns `pass`, `fail`, `n/a` (for example a type checker for a language without one), `disabled` (its owning cron is switched off), or `unknown` when its source cannot be read (see [Check reasons and unknown results](#check-reasons-and-unknown-results)).
- `n/a` and `disabled` count as a pass.
- A repo's level is the highest N where every check at levels 1..N passes. There are no points and no partial credit. A repo failing any Level 1 check is Level 0.
- Each check has exactly one owning system cron (the owner is always a system-cron id). The scorer fixes nothing; the owner closes the gap.

## The ladder

The model is a ladder: one row per system cron, five levels, and a "joins at" level per cron. A cell below the level where a cron joins reads "not yet" and passes automatically. Each level answers a plain question:

1. Can an agent find its way around?
2. Can it build and test locally?
3. Will CI catch its mistakes?
4. Is feedback fast and the code held to a standard?
5. Does the repo keep itself healthy?

Level 3 remains the floor every repo aims for. Each cron also has its own level, by the same rule applied to its own checks; the repo level equals the lowest cron level.

## Checks

Catalogue version 6 lists 45 checks: 5, 9, 14, 8 and 9 at Levels 1 to 5. A check whose detector has not shipped yet returns `n/a` with the reason "detector not yet available", so adding a check never lowers a level.

`dependency-automation` passes only when an update bot is configured (a Dependabot or Renovate config). `cve-scan-ci` passes when a CI workflow runs a recognised dependency vulnerability scanner (for example npm audit, cargo audit, osv-scanner, Snyk or Grype), whether or not the step is allowed to fail and whether or not it is a required status check. Trivy is not recognised, because the security patrol excludes it. A scanner alone no longer satisfies `dependency-automation`.

`security-contract-present` passes when `.shipwright/security.yml` exists and validates, through the same loader the security patrol uses, so it agrees with the patrol rule `posture-security-contract-missing` (an invalid file counts as missing). `sast-scan-ci` passes when a single CI workflow file both runs a recognised SAST tool (CodeQL, Semgrep, gosec, Bandit or Brakeman) and uploads a named SARIF artifact, through the same predicate the security patrol uses, so it agrees with `posture-sast-scan-missing`. A workflow that runs a tool but uploads no named SARIF artifact fails, as does a SARIF upload from a different tool in another file.

The preview check accepts `docker compose` with any number of `-f` or `--file` options before `up`.

Declaring patterns is optional: no check scores a repo on having patterns, on running `pattern-check` in CI or on its baseline size.

Each scorer run also records how the repo uses the shipped default patterns, as run metrics that do not affect the level: `pattern_defaults_on` (applies to the repo and runs unchanged), `pattern_defaults_extended` and `pattern_defaults_disabled` (switched off with a reason). They are omitted when the repo's pattern files do not load.

`patrol-coverage` reads the latest successful `duplication-patrol` run (its `partitions_total` metric and `partition_coverage` state) and fails unless every partition was covered within the 90 days before scoring, so a patrol that stops running goes stale. It also fails when no run, partition count or coverage map is recorded. The window is 90 days because the weekly patrol surveys one partition per run. `patrol-coverage` is `n/a` when its cron is off. `no-stale-duplication-pattern` applies the same coverage rule, so a repo with no ready pattern passes only once the patrol has covered it; with complete coverage, it fails when a pattern has been `ready_to_propose` for over 30 days.

The seven `<cron>-self-maintaining` checks apply one rule per cron: the cron is enabled and in scope for the repo, its newest run of any outcome (including failed) did not fail, and it has no open finding and no open cron-origin task for the repo older than 30 days. Each failure mode has its own reason: disabled, outside scope, newest run failed, stale finding, stale task.

### Level 1 — Can an agent find its way around?

| Level | Check | Title | Cron (owner) |
|---|---|---|---|
| 1 | `readme-present` | README present | docs-freshness |
| 1 | `unit-tests-exist` | Unit tests exist | test-readiness |
| 1 | `linter-configured` | Linter configured | entropy-patrol |
| 1 | `type-checker-configured` | Type checker configured (where the language has one) | entropy-patrol |
| 1 | `formatter-configured` | Formatter configured | entropy-patrol |

### Level 2 — Can it build and test locally?

| Level | Check | Title | Cron (owner) |
|---|---|---|---|
| 2 | `agent-instructions-present` | AGENTS.md or CLAUDE.md present | docs-freshness |
| 2 | `build-test-documented` | Build and test commands documented | docs-freshness |
| 2 | `suite-passes-clean-checkout` | Test suite passes from a clean checkout with one command | test-readiness |
| 2 | `pre-commit-configured` | Pre-commit hooks meet the standard | entropy-patrol |
| 2 | `default-branch-protected` | Default branch protected and requires CI | security-patrol |
| 2 | `codeowners-present` | CODEOWNERS present | security-patrol |
| 2 | `dependencies-pinned` | Dependencies pinned (lockfile) | environments |
| 2 | `tool-versions-pinned` | Tool versions pinned (tool-version file, container or devcontainer) | environments |
| 2 | `structured-logging` | Structured logging | environments |

### Level 3 — Will CI catch its mistakes?

| Level | Check | Title | Cron (owner) |
|---|---|---|---|
| 3 | `docs-fresh` | Docs fresh (last docs-freshness run ok within 30 days) | docs-freshness |
| 3 | `ci-runs-tests` | CI runs tests | test-readiness |
| 3 | `smoke-e2e-layer-exists` | Smoke or end-to-end test layer exists | test-readiness |
| 3 | `ci-runs-lint-typecheck` | CI runs lint and type check | entropy-patrol |
| 3 | `secret-scanning-ci` | Secret scanning in CI | security-patrol |
| 3 | `dependency-automation` | Dependency update automation configured | security-patrol |
| 3 | `cve-scan-ci` | CVE scan runs in CI | security-patrol |
| 3 | `security-contract-present` | A valid .shipwright/security.yml security contract exists | security-patrol |
| 3 | `sast-scan-ci` | CI runs a recognised SAST tool and uploads a named SARIF artifact | security-patrol |
| 3 | `no-critical-security-findings` | No open critical security findings | security-patrol |
| 3 | `preview-environment` | Preview environment: the stack comes up from a PR's own source, locally and in CI, and the smoke/e2e layer runs against it | environments |
| 3 | `error-tracking-configured` | Error tracking configured | environments |
| 3 | `tracing-metrics-instrumented` | Tracing and metrics instrumented | environments |
| 3 | `no-untriaged-error-7d` | No new or regressed error untriaged over 7 days | error-patrol |

### Level 4 — Is feedback fast and the code held to a standard?

| Level | Check | Title | Cron (owner) |
|---|---|---|---|
| 4 | `docs-links-commands-ci` | Links and documented commands checked in CI | docs-freshness |
| 4 | `test-suite-speed-budget` | Test suite within its speed budget | test-readiness |
| 4 | `coverage-at-gate-target` | Coverage at the gate's target | test-readiness |
| 4 | `no-high-entropy-findings` | No high-severity entropy findings open | entropy-patrol |
| 4 | `large-files-within-limit` | Source files over 500 lines ≤ 5% | entropy-patrol |
| 4 | `no-high-security-finding-stale` | No high security finding open over 30 days | security-patrol |
| 4 | `staged-canary-deploy` | Staged or canary deploy | environments |
| 4 | `no-untriaged-error-2d` | No new or regressed error untriaged over 2 days | error-patrol |

### Level 5 — Does the repo keep itself healthy?

| Level | Check | Title | Cron (owner) |
|---|---|---|---|
| 5 | `docs-freshness-self-maintaining` | Self-maintaining: docs-freshness | docs-freshness |
| 5 | `test-readiness-self-maintaining` | Self-maintaining: test-readiness | test-readiness |
| 5 | `entropy-patrol-self-maintaining` | Self-maintaining: entropy-patrol | entropy-patrol |
| 5 | `security-patrol-self-maintaining` | Self-maintaining: security-patrol | security-patrol |
| 5 | `environments-self-maintaining` | Self-maintaining: environments | environments |
| 5 | `error-patrol-self-maintaining` | Self-maintaining: error-patrol | error-patrol |
| 5 | `no-stale-duplication-pattern` | Every duplication partition covered within 90 days and no pattern ready for over 30 days | duplication-patrol |
| 5 | `patrol-coverage` | Every duplication partition covered within 90 days | duplication-patrol |
| 5 | `duplication-patrol-self-maintaining` | Self-maintaining: duplication-patrol | duplication-patrol |

### Joins at

| Cron | Joins at |
|---|---|
| docs-freshness | 1 |
| test-readiness | 1 |
| entropy-patrol | 1 |
| security-patrol | 2 |
| environments | 2 |
| error-patrol | 3 |
| duplication-patrol | 5 |

### Owners

- **docs-freshness** — README, agent instructions, documented commands, docs freshness
- **test-readiness** — unit, CI test and smoke/e2e layers, speed budget, coverage
- **entropy-patrol** — linter, formatter, type checker, pre-commit, CI lint/type, code-health findings
- **security-patrol** — branch protection, CODEOWNERS, secret and CVE scanning, dependency automation, security findings
- **environments** — lockfile, pinned tool versions, logging, preview environment, observability, staged/canary deploy
- **error-patrol** — new or regressed errors left untriaged
- **duplication-patrol** — long-ready duplication patterns, partition coverage

The untriaged-error checks count only `open` error findings with no task, from the day each was
last opened. The error patrol holds a single burst (first and last events less than 24 hours
apart), a quiet error (no event for 14 days) and an error this repo's code cannot fix (the account
owner's, or an outside service's) as `tracking`, which is not untriaged; see
[observability.md](./observability.md#when-an-error-is-filed-and-closed).

Items these crons filed that wait for a person are worked through with `/shipwright:system-cron-triage` ([task routing](./task-store-system-crons.md)).

## Waived checks and goals met another way

The seven `environments` checks other than `environments-self-maintaining` follow the repo's `rule: environment` entries in `.shipwright/suppressions.yml`, exactly as the environments scan does ([suppressions](./suppressions.md#a-goal-met-another-way)):

| Entry | Result |
|---|---|
| active waiver (`false_positive`, or `accepted_risk` before it expires) | `n/a`, with the entry's reason |
| expired waiver | no effect |
| `met`, and its CI job holds up | `pass`, saying how the goal is met |
| `met`, but the job is gone, does not run on pull requests or failed | `fail`, naming the job |
| `met`, but the CI status cannot be read | `unknown` |

Both use one function (`plugins/shipwright/scripts/environments-decisions.ts`), and `environments-checks.ts` maps the short check ids of the file to the ids above.

Scoring applies these entries by script only; no agent judgment runs. Judgment happens before filing: when the preview check fails with no active task, `/environments-fix` reads the repo's CI workflows and compares them with the goal, "a PR that breaks the running app fails CI". A real gap files the preview task and names what is missing; a goal already met files a blocked task, for a person, to add the `met` entry, which counts once its PR is reviewed and merged; an unsure case files a blocked task with a question (`environments-preview-verdict.ts`).

## README badge

docs-freshness stamps the repo's current level into its `README.md` as an `agent readiness: Level N` badge. The level comes from the latest `agent-readiness` run; with no run, no badge is written. The code is [`plugins/shipwright/scripts/readiness-badge.ts`](../plugins/shipwright/scripts/readiness-badge.ts).

- **Images.** Six static SVGs, one per level 0 to 5, live in `plugins/shipwright/assets/readiness-badges/` (`level-N.svg`). `badgeAssets()` returns each image's plugin source path and its destination `docs/readiness-badges/level-N.svg`; docs-freshness copies any missing ones into the repo on first use. Nothing is fetched from outside the repo, and no file name or generated line carries an account or repo identifier.
- **`badgeLine(level, dashboardUrl?)`** builds `![agent readiness: Level N](docs/readiness-badges/level-N.svg)`, wrapped in a link when a non-blank dashboard URL is given.
- **`rewriteBadgeLine(readme, level, dashboardUrl?)`** is pure and idempotent. An existing badge is replaced in place (other content on its line, such as other badges, is kept) and extra copies are removed. With no badge, one is inserted after the first `# ` heading, or at the top when there is none. A `null` or `undefined` level returns the text untouched; a level that is not an integer from 0 to 5 throws. The README's line endings (LF or CRLF) are preserved.
- **Materiality.** A badge-only change never opens a docs PR by itself; it is discarded in the no-material-change branch of docs-freshness (see `skills/research-docs/SKILL.md`).

## Check reasons and unknown results

Every check in a snapshot carries a short `reason`. A check whose source cannot be read (GitHub or the task store is unreachable) is `unknown`, never `fail`. An `unknown` check records `unknownSince` and `lastResult` (its last known result, taken from the repo's previous snapshot), and keeps that result for 7 days. It counts as failing once it has been unknown for more than 7 days, or immediately when there is no previous result. The rule lives in `plugins/shipwright/scripts/readiness-unknown.ts`, shared by the scorer and the readiness summary.
