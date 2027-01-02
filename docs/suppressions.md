# Finding suppressions

How a human tells Shipwright's scanners "stop reporting this finding" — and how that decision stays reviewable and, for tolerated risks, temporary.

Suppressions live in the **scanned repo**, in `.shipwright/suppressions.yml`. They are reviewed like any other change: an entry only takes effect once its PR merges. The full field-by-field schema is the plugin reference, [`suppressions-schema.md`](../plugins/shipwright/references/suppressions-schema.md); this page covers the workflow around it and does not duplicate it.

## File and entry shape

```yaml
suppressions:
  - rule: osv
    match: { cve: CVE-2024-1234, package: lodash }
    status: accepted_risk
    reason: Not reachable from our code paths
    addedBy: dave
    date: 2026-01-01
    expires: 2026-04-01
```

A missing file, an empty file and an empty `suppressions` list are all valid and mean "nothing suppressed".

## Pattern exemptions

The same file holds `patternExemptions`: single `pattern-check` occurrences a person has reviewed (a false alarm or an intended grant). Unlike `suppressions`, it does affect the [pattern gate](./patterns.md#the-pr-gate).

```yaml
patternExemptions:
  - pattern: no-raw-sql
    file: src/reports/export.ts
    snippet: "db.$queryRaw(sql)"
    status: false_positive
    reason: The statement is a constant
    addedBy: dave
    date: 2026-01-01
```

- One entry covers one occurrence, matched on pattern id, file and line text. There is no inline comment form.
- `status`, `expires` and `reason` work as for `suppressions`, without `met`. An expired entry stops exempting.
- An entry that matches nothing fails the check until it is removed.
- A person approves each entry: review reads exemptions from the base branch and raises a new or widened one as self-exemption.

Fields and the `snippet` of each detector: [patterns schema](../plugins/shipwright/references/patterns-schema.md#exemptions).

## Rules and match keys

An entry matches a finding when the `rule` is equal and every match-key field is equal. Match keys are stable identifiers and never contain line numbers (`line`/`column` under `match` is rejected), so entries survive unrelated edits.

| Rule | Match key | Comparison | Produced from scanner rule |
|---|---|---|---|
| `osv` | `cve` + `package` | advisory id case-insensitive and alias-aware (CVE, GHSA or GO id), package exact | `osv-cve` |
| `grype` | `cve` + `package` | advisory id case-insensitive and alias-aware (CVE, GHSA or GO id), package exact | `image-cve` (published-image CVEs reuse the `grype` key; one candidate per CVE + package + image). `security-scan` no longer runs a local Grype scan, so it produces no `grype-cve`; open legacy `grype-cve` records still match this key |
| `posture` | `path` | exact | `posture-*` |
| `contract` | `class` + `path` | exact | `access-control-*` and `sast-finding` (`class` is the catalog class id), and the security questions such as `secret-in-log` (`class` is the entry id in `principles.yml`, e.g. `secrets_in_logs`). Must be `accepted_risk`, because the key covers the whole file |
| `entropy` | `file` + `symbol` | exact, no wildcards | every entropy principle |
| `duplication` | `pattern` | judgment match by the duplication skills | `duplication-scan` candidates |
| `environment` | `check` | exact; an unknown check id fails `environments-scan` | `environments-scan` checks (`lockfile`, `tool-versions`, `preview-environment`, `structured-logging`, `error-tracking`, `tracing-metrics`, `staged-canary`) |

Entropy findings that report no named symbol use a fixed per-principle `symbol` convention, documented in [`entropy-scan/references/suppressions.md`](../plugins/shipwright/skills/entropy-scan/references/suppressions.md). `rule_id` is not part of the key, so one entry suppresses every principle that reports the same `file` + `symbol`.

Findings from rules with no suppression schema (Betterleaks, zizmor, `hardcoded-credential`) are not candidates and pass through unchanged. Betterleaks keeps its native `.betterleaksignore` and zizmor its `.github/zizmor.yml`; suppressions are in addition to those, not a replacement.

`.betterleaksignore` holds the SHA-256 of each false-positive value, one per line, and hides the value in every commit, file and rule. Entries already in a repo's `.gitleaksignore` (`commit:file:rule:startLine`) still count, but new ones go into `.betterleaksignore`. `security-scan` uses a repo's `.betterleaks.toml` when there is one and does not read `.gitleaks.toml`, so allowlists there have to be carried over.

## `false_positive` vs `accepted_risk`

| | `false_positive` | `accepted_risk` |
|---|---|---|
| Meaning | The scanner is wrong | The finding is real but tolerated |
| `expires` | Forbidden | Required |
| Expiry | Never | Default **90 days** from `date` (`defaultExpiry`, `DEFAULT_ACCEPTED_RISK_DAYS`); a human may choose another date, not before `date` |

The parser does not fill in a missing `expires`; it rejects the entry and suggests the 90-day date in the error. An `accepted_risk` entry is active through the whole `expires` day (UTC) and expired from `00:00:00Z` the next day.

`environment` entries and the missing dependency scan have a third status, `met`: see [A goal met another way](#a-goal-met-another-way) and [Dependency scanning done another way](#dependency-scanning-done-another-way).

## Which skills honor it

| Skill | Step | Behavior |
|---|---|---|
| `security-scan` | 5, 5.5 | Drops suppressed `osv`/`grype`/`posture`/`contract` findings before they become records: they are never recorded as PatrolFindings. Step 5 verifies a `met` entry for the missing dependency scan. |
| `entropy-scan` | 3.5 | Drops suppressed findings before `docs/patrols/entropy.md`, the handoff and the summary; they are excluded from the run record's `findings`, `high`, `medium` and `low` metrics. |
| `security-fix` | 3.5 | Re-checks surviving findings before dedup, so a stale store finding recorded before a suppression landed cannot refile a task. Prints `Skipping {rule} — suppressed in .shipwright/suppressions.yml ({status}: {reason})`. |
| `entropy-fix` | 3.5 | Same re-check for the scan handoff (`.entropy-patrol/findings.json`). |
| PR CVE gate (`cve-gate` job in `.github/workflows/ci.yml`) | — | Passes `.shipwright/suppressions.yml` from the PR head checkout to `cve-gate.ts`, so suppressed `osv`/`grype` CVEs do not fail the pull request (see [PR CVE gate](./pr-cve-gate.md)). Because it reads the PR head, an entry takes effect on the PR that adds it. |

The four skills above (not the CVE gate) call the shared script from the repo being scanned or fixed:

```bash
bun "$CLAUDE_PLUGIN_ROOT/scripts/suppressions.ts" --filter .shipwright/suppressions.yml candidates.json
```

It prints `{kept, suppressed, expired}`. If the file is invalid the script exits non-zero; the skill prints the error, treats it as "no suppressions applied" and carries on. A bad suppressions file never aborts a scan or fix run.

`environments-scan` and the [readiness score](./readiness.md#waived-checks-and-goals-met-another-way) read `rule: environment` entries (match key `check`) through one shared function, `decideEnvironmentChecks`. An active waiver means no finding, task or metric count in the scan, which lists it under `## Waived checks` in `docs/patrols/environments.md`, and `n/a` in the score. Use `false_positive` when the check does not apply and `accepted_risk` with `expires` to defer it. Unlike the skills above, the scan fails on an invalid suppressions file; the score ignores the file and says so in the reason of each failing environment check.

```yaml
suppressions:
  - rule: environment
    match: { check: staged-canary }
    status: false_positive
    reason: Docs-only repo, nothing is deployed
    addedBy: dave
    date: 2026-01-01
```

### A goal met another way

Each environment check has a goal; for `preview-environment` it is "a PR that breaks the running app fails CI". A repo that reaches the goal in its own way records that with `status: met`, one line on how, and the CI job that proves it:

```yaml
  - rule: environment
    match: { check: preview-environment }
    status: met
    reason: CI builds the app image, starts it and runs the browser tests against it
    proof: { workflow: .github/workflows/ci.yml, job: e2e }
    addedBy: dave
    date: 2026-01-01
```

The check then passes in the scan and the score, and both show how. The entry has no end date; the job is checked on every run instead. If the job is gone, no longer runs on pull requests or failed in its latest run, the check fails with a reason that names the job. `lockfile` and `tool-versions` do not accept `met`. Review the entry like any claim: a passing job that does not prove the goal is caught only there. When the preview check fails and CI already meets the goal, `/shipwright:environments-fix` files a task to add this entry instead of a preview task; that task is blocked for a person to confirm before it is worked, and the entry counts once its PR is reviewed and merged. Exact rules: [schema](../plugins/shipwright/references/suppressions-schema.md#a-goal-met-another-way).

Plugin versions that do not accept a `met` entry reject the whole file, so do not add one until every reader of the file (each agent and CI job) runs a version that accepts it.

### Dependency scanning done another way

`security-scan` reports `posture-cve-scan-missing` when a repo has no `.github/workflows/dependency-scan.yml`. A scanner that merely appears in some workflow does not waive it. A repo that scans its dependencies its own way declares the job:

```yaml
suppressions:
  - rule: posture
    match: { path: .github/workflows/dependency-scan.yml }
    status: met
    reason: CI audits the lockfiles nightly
    proof: { workflow: .github/workflows/audit.yml, job: audit }
    addedBy: dave
    date: 2026-01-01
```

The finding is waived only while the workflow has a `schedule` trigger and the job passed in its latest completed default-branch run. A pull-request-only job, a missing job or a failed run keeps the finding; unreadable CI status files nothing and resolves nothing. The scan summary names the covering job and says the patrol does not read its results, so vulnerabilities that job reports never become `osv-cve` findings. Renovate and Dependabot do not count.

When a suitable scheduled job already exists, `/shipwright:security-fix` proposes this entry, held for review, instead of queueing a second scanner; a person approves it by merging the PR. No other posture finding accepts `met`. Older plugin versions reject the whole file, including ones that understand `met` for environment checks, so upgrade every reader first.

`duplication-scan` and `duplication-fix` read this file too, for `rule: duplication` entries (match key `pattern`) that record accepted duplication debt; see [Duplication](./duplication.md).

## Expired entries resurface

Expired entries stop suppressing. Their findings stay in `kept` and are reported again like any new finding, and each scan reports them so a human can renew or drop them:

- `security-scan`: the summary prints `Expired suppressions: {N}.` The scan tracks each expired entry's rule, match key and `expires`, and its findings are reported again like any other.
- `entropy-scan`: the summary prints `Expired suppressions: {N} — see handoff.`, and the expired `entropy` entries are listed in `docs/patrols/entropy.md` and the handoff file (`.entropy-patrol/findings.json`). Expired `osv`/`grype`/`posture`/`environment` entries are not that scan's to report, so they are left out.
- `environments-scan`: the check is reported again as an open finding and leaves the `## Waived checks` list. The readiness score counts it again too.

To renew a risk, edit the entry's `expires` (and `reason` if it changed) in a PR. To retire it, delete the entry.

## How entries get added: the hitl proposal flow

`/shipwright:hitl` (Step 6b) proposes entries when a human closes a scanner-generated HITL task as a false positive or accepted risk. Nothing is written without confirmation.

1. **Gate.** hitl parses the `Rule:` trailer that `security-fix` or `entropy-fix` wrote into the task description and maps it to a suppression rule (`osv-cve` → `osv`, `grype-cve` and `image-cve` → `grype`, `posture-*` → `posture`, an entropy trailer carrying `Domain:` → `entropy`). With no trailer, an unmapped rule, or a close-out that is not a false positive or accepted risk (fixed, rotated, deferred, still deciding), the step is skipped.
2. **Ask** which disposition applies and for which findings; the close-out note supplies `reason`.
3. **Draft** the entry with a no-line-number match key, and for `accepted_risk` a default `expires` of `date` + 90 days.
4. **Confirm.** hitl prints the draft and waits for an explicit yes. On decline it revises or skips; it never opens a PR unconfirmed.
5. **Land it.** hitl creates a worktree on `chore/suppress-{TASK_ID}`, appends the entry (creating the file if absent), validates it with `bun plugins/shipwright/scripts/suppressions.ts .shipwright/suppressions.yml` until it exits 0, then opens a small `chore: suppress {false positive|accepted risk} finding ({TASK_ID})` PR. PR review is the approval step.

`gitleaks-secret` and `hardcoded-credential` findings are handled separately (Step 6a, `.betterleaksignore`), and suppression is never offered for credentials closed by rotation.

## Validating by hand

```bash
bun plugins/shipwright/scripts/suppressions.ts .shipwright/suppressions.yml
```

Prints `{file, entries, expired, patternExemptions, expiredPatternExemptions}`, or every problem of both lists (each prefixed with its entry index, e.g. `suppressions[0]: expires is required for accepted_risk`) and exits non-zero. Parsing, matching and expiry live in `plugins/shipwright/scripts/suppressions.ts` (`parseSuppressions`, `findSuppression`, `evaluateExpiry`, `filterFindings`).
