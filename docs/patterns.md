# Patterns and patrols

A **pattern** is one repo rule written as config, so a script can check it. An `enforce` pattern is checked. A `candidate` pattern is for a rule a simple detector cannot decide: its hits are listed apart for the agent to judge and never fail the check, and it has no baseline. An `exemplar` pattern names the implementation to copy and is never checked.

Field-by-field detail, detector options and the CLI are in the [patterns schema](../plugins/shipwright/references/patterns-schema.md).

## Where config lives

**Markdown under `docs/` and at the repo root (`SECURITY.md`, `CLAUDE.md`, ...) is for prose. Structured Shipwright config lives in `.shipwright/` as JSON or YAML (`.json` or `.yml`), and each file has a JSON Schema that is checked automatically.**

| Path | Holds | Schema | Read by |
|---|---|---|---|
| `.shipwright/patterns/<id>.yml` | Repo patterns, one per file. Only `.yml` files are read. | [`pattern`](../plugins/shipwright/references/schemas/pattern.schema.json) | `scripts/patterns.ts` |
| `.shipwright/patterns/baselines/<id>.json` | Known violations of each pattern (nested directories included) | [`pattern-baseline`](../plugins/shipwright/references/schemas/pattern-baseline.schema.json) | `scripts/baselines.ts` |
| `.shipwright/principles.yml` | Principle overrides, merged by id ([principles pattern](../plugins/shipwright/references/principles-pattern.md)) | [`principles`](../plugins/shipwright/references/schemas/principles.schema.json) | `scripts/principles.ts` |
| `.shipwright/security-principles.yml` | The same, for `security-scan` | [`principles`](../plugins/shipwright/references/schemas/principles.schema.json) | `scripts/principles.ts` |
| `.shipwright/suppressions.yml` | False positives, accepted risks and pattern exemptions ([suppressions](./suppressions.md)) | [`suppressions`](../plugins/shipwright/references/schemas/suppressions.schema.json) | `scripts/suppressions.ts` |
| `.shipwright/security.yml` | The [security contract](../plugins/shipwright/references/security-contract-schema.md) | [`security`](../plugins/shipwright/references/schemas/security.schema.json) | `scripts/security-contract.ts` |
| `.shipwright/test-readiness-decisions.yml` | Recorded test-coverage decisions | [`test-readiness-decisions`](../plugins/shipwright/references/schemas/test-readiness-decisions.schema.json) | `scripts/principles.ts`, `test-inventory`, `test-fix` |
| `.shipwright/coverage.json` | [Coverage path exclusions](../plugins/shipwright/references/coverage-output.md#path-exclusions-shipwrightcoveragejson) | [`coverage`](../plugins/shipwright/references/schemas/coverage.schema.json) | `scripts/coverage/exclusions.ts` |
| `.shipwright/branches.json` | Branches that do not bundle their tasks | [`branches`](../plugins/shipwright/references/schemas/branches.schema.json) | `task-store/src/branches-config.ts`, `agent/src/coding/check-helpers.ts`, `merge`, `patch`, `plan-session` |
| `.shipwright/ci-escalations.json` | [CI failures only a human can fix](../plugins/shipwright/references/ci-escalations-schema.md) | [`ci-escalations`](../plugins/shipwright/references/schemas/ci-escalations.schema.json) | `patch` |
| `.shipwright/contract.json` | Contract paths that need paired downstream tasks | [`contract`](../plugins/shipwright/references/schemas/contract.schema.json) | `plan-session` |
| `SECURITY.md` (repo root) | The security model, as prose: `## Security model` and `## Not vulnerabilities` | None (prose) | Security scans, review |

`scripts/...` paths are under `plugins/shipwright/`.

The schema check is part of `pattern-check`, so the [PR gate](#the-pr-gate) runs it. It reads the files present in the repo, and names the file and field of each problem without printing any value. A repo with none of these files passes, and other files are ignored. It covers shape only: rules that span fields or files (an expiry before its date, a duplicate id, an unknown default) stay with the reader.

The older markdown files under `.claude/shipwright/` are a deprecated fallback. Do not add new ones.

## Schema in brief

```yaml
# .shipwright/patterns/task-state-single-home.yml
id: task-state-single-home
kind: enforce
description: Task state is classified in one place.
canonical_home: src/task-state.ts
detector:
  type: single-home
  symbol: classifyTaskState
paths: ["src/**/*.ts"]
severity: high        # low | medium (default) | high | critical
route: review         # fix route: auto | review (default) | hitl
```

Other fields: `applies_when` (the pattern is inert unless some file matches), `principle` (the principle it implements) and `baseline` (path override).

Detector types: `import-boundary`, `forbidden-pattern`, `forbidden-path`, `single-home`, `required-parameter`, `route-auth`, `secret-comparison`, `secret-logging`. All are built in and need no new dependency.

## Default patterns

The plugin ships these in the `shipwright/` namespace. Each is an opinionated example with an `applies_when` guard, so it stays quiet on a repo without that layout. The ones that read code skip test files and test folders, and a folder inside a top-level `services/` counts as a whole service, not a service layer ([what the defaults read](../plugins/shipwright/references/patterns-schema.md#what-the-defaults-read)).

| Default | Rule |
|---|---|
| [`shipwright/layering`](../plugins/shipwright/references/patterns/layering.yml) | Routes and handlers do not import the data layer |
| [`shipwright/authz-in-service`](../plugins/shipwright/references/patterns/authz-in-service.yml) | Permission-helper calls live in services |
| [`shipwright/role-comparisons`](../plugins/shipwright/references/patterns/role-comparisons.yml) | Candidate: an inline `.role` comparison in a handler |
| [`shipwright/client-factory`](../plugins/shipwright/references/patterns/client-factory.yml) | Candidate: inline client or auth-header construction |
| [`shipwright/no-client-side-filtering`](../plugins/shipwright/references/patterns/no-client-side-filtering.yml) | Tools and clients do not re-filter API rows |
| [`shipwright/required-scope-argument`](../plugins/shipwright/references/patterns/required-scope-argument.yml) | Read methods require a `scope` argument |
| [`shipwright/config-format`](../plugins/shipwright/references/patterns/config-format.yml) | No markdown under `.shipwright/`, no Shipwright config under `docs/patrols/` (the standard above) |
| [`shipwright/default-deny-routes`](../plugins/shipwright/references/patterns/default-deny-routes.yml) | Every route is guarded, declared public, or in a file a [route sweep test](../plugins/shipwright/references/security-contract-schema.md#route-sweep-tests) covers. The sweep is then what protects that file, so it must enumerate the app's routes |
| [`shipwright/constant-time-secrets`](../plugins/shipwright/references/patterns/constant-time-secrets.yml) | Candidate: a secret compared with `==` or `===` |
| [`shipwright/no-secrets-in-logs`](../plugins/shipwright/references/patterns/no-secrets-in-logs.yml) | Log calls never receive secrets |
| [`shipwright/least-privilege-tokens`](../plugins/shipwright/references/patterns/least-privilege-tokens.yml) | No wildcard or owner-level grants in workflow and infrastructure files |
| [`shipwright/privileged-role-names`](../plugins/shipwright/references/patterns/privileged-role-names.yml) | Candidate: a wildcard scope or privileged role named in application code |

Rows marked candidate have `kind: candidate`; an override can set `kind: enforce` to make one fail again.

To change a default, add a repo pattern that `extends` it. It takes the default's fields, changes only what you set, and replaces the default. A `detector` list you set adds to the default's list; name it in `detector.replace` to replace it instead ([merge rules](../plugins/shipwright/references/patterns-schema.md#merge-rules)).

```yaml
id: route-default-deny
extends: shipwright/default-deny-routes
detector:
  public: ["POST /webhooks/*"]
```

To turn one off, give its id and a reason, and nothing else:

```yaml
id: shipwright/layering
disabled: This repo has no service layer yet.
```

## Baselines only shrink

A baseline lists the violations that already existed. Entries match on file plus snippet, never line number.

| Violation | Meaning | Result |
|---|---|---|
| new | Not in the baseline | Fail |
| known | In the baseline | Pass |
| stale | Baseline entry whose violation is gone | Fail until removed |

- `--init-baseline` creates a baseline only for an enforced pattern that has none.
- `--update-baseline` removes stale entries. It never adds one.
- A PR that fixes a baselined violation removes the entry in the same PR.
- The runner cannot stop a hand edit that adds an entry. Put `.shipwright/patterns/**`, `.shipwright/suppressions.yml` and `SECURITY.md` under CODEOWNERS.
- The `suppressions` list does not affect the gate. It only hides patrol findings.
- The `patternExemptions` list does: it leaves out single reviewed occurrences (false alarms and intended grants), each with a reason ([pattern exemptions](./suppressions.md#pattern-exemptions)). An entry that matches nothing fails.

## The PR gate

Run the check in a required CI job:

```bash
bun <plugin-root>/scripts/pattern-check.ts --repo . --defaults <plugin-root>/references/patterns
```

Candidate hits are listed under `candidates` and never change the exit code. Exit `0` is clean, `1` means new or stale violations, a stale exemption or an invalid config file, `2` means a usage, pattern, exemption or baseline error, or a `--base` ref that does not resolve to a commit. The plugin's default patterns are loaded even when `--defaults` is omitted. **With `--no-defaults` none is loaded**, and a repo file that `extends` or disables one then fails to load.

To adopt it, run once with `--init-baseline`, commit the baselines, then add the CI step.

| Where | Defaults loaded | What happens |
|---|---|---|
| CI step (this repo: `scripts/pattern-check-ci.ts`) | Yes | New or stale violations, stale exemptions, invalid config and load errors fail the job |
| `entropy-scan` | Yes | Each pattern with entries is one finding, baselined entries included |
| `review` [pattern lens](../plugins/shipwright/references/review/pattern-lens.md) | Yes | Every hit the PR introduces, enforced or candidate, becomes a blocking finding or is dismissed with a reason; the review does not approve until all are settled (below). Also reads covered patterns, open duplication candidates and the security model from the base branch |
| `plan-session` [repo patterns](../plugins/shipwright/skills/plan-session/SKILL.md) | Yes | Writes applicable rules into task acceptance criteria and raises a needed exemption as a decision; never blocks planning |
| `dev-task` [pre-flight and post-check](../plugins/shipwright/references/dev-task/pattern-enforcement.md) | Yes | Shows matching patterns to the builder; new violations it cannot fix are listed in the PR body and do not block |

CI is the gate to rely on. See [Known gaps](#known-gaps).

## Scan and fix flow

1. [`entropy-scan`](../plugins/shipwright/skills/entropy-scan/SKILL.md) runs the patterns and judges each `candidate` hit before anything is filed (below). A principle named by an applicable pattern's `principle` field is not also scanned from its `detection` text.
2. [`entropy-fix`](../plugins/shipwright/skills/entropy-fix/SKILL.md) queues one task per pattern, routed by `route` (`auto`, `review`, or `hitl` for a planning task). Its acceptance criteria require the baseline to shrink.
3. [`duplication-scan`](../plugins/shipwright/skills/duplication-scan/SKILL.md) finds rules implemented more than once and drafts a `proposed_pattern` for each one it promotes.
4. [`duplication-fix`](../plugins/shipwright/skills/duplication-fix/SKILL.md) queues the add-pattern task first, then the migration until the baseline is empty. See [duplication](./duplication.md).

**Judging candidates.** The agent reads each hit and decides: real, or dismissed with a reason. [`candidate-judgments.ts`](../plugins/shipwright/scripts/candidate-judgments.ts) saves a dismissal in the task store's [patrol findings](./task-store-telemetry.md#patrol-findings), keyed by a hash of rule, file and line text. The hit is judged again when its line changes, another copy of the line appears in the file, or 90 days pass. A real hit becomes a task: an obvious fix is queued for the loop, an unclear one waits for a review answer, and a change to access, a new feature or anything that may block other work goes to planning. Every run report lists what was dismissed and why. If the store cannot be read or written, the hits are reported as not settled and no earlier task for that pattern is closed.

**Settling hits in review.** The review decides every hit a pull request introduces. A real one is an `important` finding to fix in the pull request; a harmless one is dismissed with a reason. [`review-pattern-gate.ts`](../plugins/shipwright/scripts/review-pattern-gate.ts) checks the list and saves dismissals in the same patrol findings, so the patrol does not ask again. The review cannot approve while a hit is undecided or the check cannot run. If the patterns do not load, the review names the error and carries on. A dismissal is not an exemption: an `enforce` hit still fails CI.

**Resolving a hit.** Fix it, improve or retire the rule, or as a last resort add an exemption that a person approves.

## The patrol contract

Every patrol and system cron should have these five parts:

1. **A specific goal.** One thing it keeps true.
2. **Scan.** Finds where it is not true. Changes no code.
3. **Fix.** Queues routed tasks that make it true.
4. **A ratchet metric.** A number that may only move one way, so backsliding shows.
5. **A readiness check.** A pass/fail line in the [readiness catalogue](./readiness.md) that the cron owns.

This says what a patrol is for. How a cron runs (one task per repo, one run record, finding routing) is the [system-cron contract](./task-store-system-crons.md#system-cron-contract).

### Where the shipped crons stand

Not every cron meets all five. "None" means the part does not exist today.

| Cron and goal | Scan | Fix | Ratchet metric | Readiness checks (examples) |
|---|---|---|---|---|
| `entropy-patrol`: code follows the repo's principles and patterns | `entropy-scan` | `entropy-fix` | `patternBaselineTotal` | `pattern-baselines-shrinking`, `patterns-declared`, `pattern-gate-in-ci`, `no-high-entropy-findings` |
| `duplication-patrol`: each rule has one home | `duplication-scan` | `duplication-fix` | None | `patrol-coverage`, `no-stale-duplication-pattern` |
| `security-patrol`: no open secrets, vulnerabilities or posture gaps | `security-scan` | `security-fix` | None | `no-critical-security-findings`, `no-high-security-finding-stale` |
| `docs-freshness`: docs match the code | `research-docs --auto` | Same command | None | `docs-fresh`, `readme-present` |
| `test-readiness`: code is tested at the right layer | `test-readiness` phases 1 to 4 | Phase 5 (`test-fix`) | None | `coverage-at-gate-target`, `test-suite-speed-budget` |
| `environments`: agents can build, run and observe the repo | `environments-scan` | `environments-fix` | None | `dependencies-pinned`, `preview-environment` |
| `error-patrol`: new and regressed errors are triaged | `error-scan` | `error-fix`, `error-resolve` | None | `no-untriaged-error-7d`, `no-untriaged-error-2d` |
| `agent-readiness`: score the repo (a scorer, not a patrol) | `agent-readiness` | None | None | None of its own; it evaluates the others' |
| `leak-patrol` ([agent cron](./leak-patrol.md)): no agent secret left in transcripts | `leak-scan` | Files human rotation tasks | None | None |

The seven patrols above `agent-readiness` also own a `<cron>-self-maintaining` check (for example `entropy-patrol-self-maintaining`).

Several crons record counts in their run metrics. Only `patternBaselineTotal` is compared with earlier runs. Checks such as `coverage-at-gate-target` compare with a fixed target, not with the last run.

`pattern-baselines-shrinking` fails when the newest total is above the lowest of the last five recorded runs. Adding a pattern with existing violations raises the total, so the check can fail for a few runs after adoption.

The security default patterns run in `entropy-patrol`, not `security-patrol`.

## Known gaps

- `duplication-fix`'s pattern task runs `--init-baseline` with `--no-defaults`, so that no baseline is created for a default. In a repo whose patterns `extends` or disable a default, that run fails to load.
- The principles the security defaults name have no `detection` text, so linking them skips nothing today. `shipwright/layering` names no principle, so `architecture_layering` is still scanned alongside it.
