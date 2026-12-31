# Suppressions Schema (`.shipwright/suppressions.yml`)

The file holds two lists: `suppressions` (scanner findings, this page down to "Validation") and
`patternExemptions` ([Pattern exemptions](#pattern-exemptions)).

Shared reference for recording scanner findings a human has judged to be false positives
or accepted risks, so scans stop re-reporting them. The file lives in the **scanned
repo** at `.shipwright/suppressions.yml`. Parsing, matching and expiry are implemented in
`scripts/suppressions.ts` (`parseSuppressions`, `findSuppression`, `evaluateExpiry`).
`pattern-check` also checks both lists against [the JSON Schema](schemas/suppressions.schema.json).

## File shape

```yaml
suppressions:
  - rule: osv                      # osv | grype | entropy | posture | duplication | contract | environment
    match: { cve: CVE-2024-1234, package: lodash }
    status: accepted_risk          # false_positive | accepted_risk | met (see below)
    reason: Not reachable from our code paths
    addedBy: dave
    date: 2026-01-01               # YYYY-MM-DD, when the entry was added
    expires: 2026-04-01            # required for accepted_risk
  - rule: entropy
    match: { file: src/billing/invoice.ts, symbol: buildInvoice }
    status: false_positive
    reason: Intentional duplication, covered by ADR-12
    addedBy: dan
    date: 2026-01-03
```

An empty file or an empty `suppressions` list is valid.

## Fields

| Field | Required | Notes |
|---|---|---|
| `rule` | yes | One of `osv`, `grype`, `entropy`, `posture`, `duplication`, `contract`, `environment`. |
| `match` | yes | Stable match key; fields depend on `rule` (below). |
| `status` | yes | `false_positive` or `accepted_risk`; also `met` for `environment` and the missing dependency scan ([below](#a-goal-met-another-way)). |
| `reason` | yes | Non-blank justification. One line for `met`. |
| `addedBy` | yes | Who added the entry. |
| `date` | yes | `YYYY-MM-DD`. |
| `expires` | accepted_risk only | `YYYY-MM-DD`, not before `date`. Forbidden on `false_positive` and `met`. |
| `proof` | met only | The CI job that proves the goal: `workflow` and `job`. |

## Match keys per rule

Match keys are **stable identifiers and never contain line numbers** (`line` or `column`
under `match` is rejected), so entries survive unrelated edits to the file.

| Rule | Match key fields | Comparison |
|---|---|---|
| `osv` | `cve` + `package` | advisory id case-insensitive and alias-aware, package exact |
| `grype` | `cve` + `package` | advisory id case-insensitive and alias-aware, package exact |
| `entropy` | `file` + `symbol` | exact |
| `posture` | `path` | exact |
| `contract` | `class` + `path` | exact |
| `duplication` | `pattern` | judgment by the duplication skills (see below); exact in `findSuppression` |
| `environment` | `check` | exact |

`cve` accepts any advisory id (`CVE-*`, `GHSA-*`, `GO-*`). Matching is alias-aware for
`osv` and `grype`: a finding carries its `cve` plus an optional `aliases` list, and an entry
matches when its `cve` equals (case-insensitive) the finding's `cve` or any alias. So an entry
keyed on a CVE id hides the same advisory when the scanner reports it as a GHSA or GO id, and
the reverse. A finding without `aliases` matches on its single id. Aliases never relax
`package`, which stays exact.

`contract` entries record an accepted risk or false positive for a contract-driven finding
(`access-control-*` and `sast-finding` records) or for a problem found by a security question.
`match.class` is the catalog class id (for example `access-control-gap`), or the security entry id
from `references/principles.yml` (for example `secrets_in_logs`), and `match.path` is the route-source file or scanned path the
finding names, never a line number. One entry covers every finding of that class in that file,
including later, different findings (every `access-control-*` subtype shares `access-control-gap`,
and `sast-unmapped` covers every unmapped SAST result). So `contract` entries **must** be
`status: accepted_risk` with `expires`; `false_positive` is rejected for this rule, so a file-wide
entry always comes back for review instead of hiding new findings forever.

```yaml
  - rule: contract
    match: { class: access-control-gap, path: src/routes/reports.ts }
    status: accepted_risk
    reason: Internal-only route behind the network boundary
    addedBy: dave
    date: 2026-01-01
    expires: 2026-04-01
```

`duplication` entries are the registry of accepted duplication debt (replacing the old
`docs/` decisions file). `match.pattern` is a short, concrete pattern name; `reason` carries the
rationale and, for `false_positive` entries, any revisit condition in prose. Use `accepted_risk`
with `expires` when the revisit is a date. `duplication-scan` and `duplication-fix` compare a
candidate's description against each active entry's `pattern` and `reason` by judgment (the
fingerprint is not stable enough for string equality), skipping expired entries.

`environment` entries waive a check of the environments patrol. `match.check` is the check id:
`lockfile`, `tool-versions`, `preview-environment`, `structured-logging`, `error-tracking`,
`tracing-metrics` or `staged-canary`. Use `false_positive` when the check does not apply to the
repo, `accepted_risk` with `expires` to defer it, and `met` when the repo reaches the goal another
way. For a waiver `parseSuppressions` accepts any non-blank value; `environments-scan` fails on an
unknown id, and the readiness score then ignores the file and says so.

```yaml
  - rule: environment
    match: { check: staged-canary }
    status: false_positive
    reason: Docs-only repo, nothing is deployed
    addedBy: dave
    date: 2026-01-01
```

### A goal met another way

`status: met` says that the repo reaches a goal in a way Shipwright does not recognise. It is
accepted for environment checks and for the [missing dependency scan](#dependency-scanning-done-another-way).
`reason` says how, in one line, and `proof` names the CI job that proves it:

```yaml
  - rule: environment
    match: { check: preview-environment }
    status: met
    reason: CI builds the app image, starts it and runs the browser tests against it
    proof: { workflow: .github/workflows/ci.yml, job: e2e }   # file path, and the key under jobs:
    addedBy: dave
    date: 2026-01-01
```

It is rejected for every other rule and finding, and for `lockfile` and `tool-versions`, where the
method is the point. It never expires by date. An environment entry counts only while all of this holds:

- the job exists in the workflow file, and the workflow runs on `pull_request`
- the job passed in its latest completed run on the default branch, or, if it does not run there,
  in its latest completed run on a merged pull request. Only this job counts, not the rest of the
  workflow; runs where it was skipped or cancelled are passed over, up to 10 back

Otherwise the check fails and the reason names the job. If the CI status cannot be read, the score
reports `unknown` and the scan files nothing for the check. The scan and the score share these rules
(`scripts/environments-decisions.ts`, proof in `scripts/ci-proof.ts`). A `met` entry is never a
suppression: `findSuppression` and `filterFindings` pass over it. Plugin versions that do not accept
an entry reject the whole file, so do not add one until every agent and CI job that reads the file
runs a version that accepts it.

#### Dependency scanning done another way

`security-scan` reports `posture-cve-scan-missing` when a repo has no
`.github/workflows/dependency-scan.yml`. A repo that scans its dependencies in a scheduled job of
its own records that on the finding's path, the only `posture` path that accepts `met`:

```yaml
  - rule: posture
    match: { path: .github/workflows/dependency-scan.yml }
    status: met
    reason: CI audits the lockfiles nightly
    proof: { workflow: .github/workflows/audit.yml, job: audit }
    addedBy: dave
    date: 2026-01-01
```

The finding is waived only while all of this holds:

- the job exists in the workflow file, and the workflow has a `schedule` trigger
- the job passed in its latest completed default-branch run (runs where it was skipped or cancelled
  are passed over, up to 10 back). Pull request runs do not count

Otherwise the finding comes back and its description names the job. If the CI status cannot be read,
the scan files nothing and resolves nothing. The patrol does not read the job's results, and the
scan summary says so. Renovate and Dependabot are not scans and cannot be named. The check is
`scripts/dependency-scan-proof.ts`.

A finding matches an entry when the `rule` is equal and every key field is equal. Any
other finding fields (including `line`) are ignored.

## Expiry semantics

- `false_positive` and `met` **never expire**.
- `accepted_risk` **requires `expires`**. The default window is **90 days** from `date`
  (`defaultExpiry(date)`); the parser does not fill it in, it rejects a missing value and
  suggests the default date in the error.
- An entry is active through the **entire `expires` day (UTC)** and expired from
  `00:00:00Z` on the next day. Expired entries no longer suppress findings (they resurface
  in scans) unless `includeExpired` is passed.
- Time comes from the injectable `Clock` in `scripts/clock.ts`.

## Validation

`parseSuppressions` throws `SuppressionsError` listing every problem, each prefixed with
its entry index, e.g. `suppressions[0]: expires is required for accepted_risk`. Rejected:
unknown `rule`/`status`, missing or blank `reason`/`addedBy`, bad dates, incomplete or
line-number match keys, `accepted_risk` without `expires`, `false_positive` or `met` with
`expires`, `expires` before `date`, and `met` on another rule or posture path, on a strict check, without a valid
`proof` or with a `reason` over several lines. Validate a file with `bun scripts/suppressions.ts <path>`.
The CLI validates both lists.

## Pattern exemptions

`patternExemptions` records single `pattern-check` occurrences that a person has reviewed: a false
alarm or an intended grant, which a baseline (debt) should not hold. It is a separate top-level key
because older parsers read only `suppressions` and ignore it.

```yaml
patternExemptions:
  - pattern: no-raw-sql            # pattern id
    file: src/reports/export.ts    # repo-relative, forward slashes
    snippet: "db.$queryRaw(sql)"   # line text as pattern-check reports it
    status: accepted_risk          # false_positive | accepted_risk
    reason: The statement is a constant built at compile time
    addedBy: dave
    date: 2026-01-01
    expires: 2026-04-01            # required for accepted_risk
```

`pattern`, `file`, `snippet`, `status`, `reason`, `addedBy` and `date` are required. `status`,
`date` and `expires` follow the same rules as above, except that `met` is not allowed. Any other key, including `line` and `column`,
is rejected. There is no inline comment form.

Matching, stale and expired entries, and what `snippet` holds per detector:
[patterns-schema.md](patterns-schema.md#exemptions).

`parsePatternExemptions` validates this list; errors read `patternExemptions[0]: ...`.
`parseSuppressions` does not read it, so a bad exemption cannot break a suppression consumer.
`pattern-check` validates only this list (plus YAML syntax) and exits 2 on a problem.

A person approves an entry at review: a PR that adds or widens one is raised as self-exemption
([pattern-lens.md](review/pattern-lens.md)).

