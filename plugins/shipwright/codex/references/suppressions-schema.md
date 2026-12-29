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
    status: accepted_risk          # false_positive | accepted_risk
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
| `status` | yes | `false_positive` or `accepted_risk`. |
| `reason` | yes | Non-blank justification. |
| `addedBy` | yes | Who added the entry. |
| `date` | yes | `YYYY-MM-DD`. |
| `expires` | accepted_risk only | `YYYY-MM-DD`, not before `date`. Forbidden on `false_positive`. |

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
repo and `accepted_risk` with `expires` to defer it. `parseSuppressions` accepts any non-blank
value; `environments-scan` fails on an unknown id.

```yaml
  - rule: environment
    match: { check: staged-canary }
    status: false_positive
    reason: Docs-only repo, nothing is deployed
    addedBy: dave
    date: 2026-01-01
```

A finding matches an entry when the `rule` is equal and every key field is equal. Any
other finding fields (including `line`) are ignored.

## Expiry semantics

- `false_positive` **never expires**.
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
line-number match keys, `accepted_risk` without `expires`, `false_positive` with `expires`,
and `expires` before `date`. Validate a file with `bun scripts/suppressions.ts <path>`.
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
`date` and `expires` follow the same rules as above. Any other key, including `line` and `column`,
is rejected. There is no inline comment form.

Matching, stale and expired entries, and what `snippet` holds per detector:
[patterns-schema.md](patterns-schema.md#exemptions).

`parsePatternExemptions` validates this list; errors read `patternExemptions[0]: ...`.
`parseSuppressions` does not read it, so a bad exemption cannot break a suppression consumer.
`pattern-check` validates only this list (plus YAML syntax) and exits 2 on a problem.

A person approves an entry at review: a PR that adds or widens one is raised as self-exemption
([pattern-lens.md](review/pattern-lens.md)).

