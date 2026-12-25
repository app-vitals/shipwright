# Duplication Ledger Schema

`duplication-scan` persists candidate patterns in the task store as `PatrolFinding`
rows keyed by `(cronId = duplication-patrol, repo, fingerprint)`. The store owns
`status`, `firstSeen`, `lastSeen`, `occurrenceCount` and the append-only `history`
(one entry per upsert); the scan owns the `detail` object described below. There is
no agent-local ledger file: the retired legacy ledger is only read once, through
`cron-run-recorder.ts ... --legacy-shape consolidation-ledger`, to seed a repo's
first run (its candidates are filtered to that repo).

## Finding `detail`

```json
{
  "class": "utility",
  "responsibility": "retry a flaky network call with backoff",
  "canonical_home": "src/lib/http",
  "description": "Retry a flaky network call with exponential backoff",
  "files": ["src/services/payments/retry.ts", "src/lib/http/fetchWithBackoff.ts"],
  "notes": "Both compute the same exponential-with-jitter delay before retrying a failed call",
  "occurrence_count": 3,
  "consecutive_stable_runs": 2,
  "proposed_shape": "One shared retryWithBackoff(fn, opts) in src/lib/http",
  "proposed_pattern": {
    "id": "single-retry-helper",
    "kind": "enforce",
    "description": "Retry with backoff lives only in src/lib/http",
    "canonical_home": "src/lib/http",
    "detector": { "type": "single-home", "symbol": "retryWithBackoff", "home": "src/lib/http/**" },
    "paths": ["src/**"]
  }
}
```

`proposed_pattern` is optional: set only on a promoted (`ready_to_propose`) finding
whose draft validates with `scripts/validate-proposed-pattern.ts` (the patterns
loader). It is a draft only; the scan never writes it to the repo.

`class` is `rule` or `utility`; `responsibility` and `canonical_home` form the
fingerprint. Legacy-keyed findings lack all three fields and are read as `utility`.

`occurrence_count` is the effective count (an imported legacy entry carries its count
here); the store's own `occurrenceCount` starts at 1 for an imported row, so use
`max(occurrenceCount, detail.occurrence_count)` as the prior count.

## Legacy shape (read by the one-time import only)

The retired local file was `{ "lastRun": ISO, "candidates": { "<fingerprint>": { description, files, occurrence_count, consecutive_stable_runs, status, firstSeen, lastSeen, history[] } } }`. The import maps each candidate to a finding with the entry as its `detail`.

---

## Fingerprint

The map key is a stable hash of the candidate's normalized **responsibility** joined
with its normalized **canonical home**:

```
fingerprint = sha256(normalize(responsibility) + "|" + normalize(canonical_home))
```

Where `normalize()` lowercases, collapses whitespace, and strips trailing
punctuation. Truncate the hash to a short hex prefix (e.g. 12 chars).

The involved file list is deliberately **not** part of the key, so a new file that
re-implements the responsibility adds an occurrence to the existing finding instead
of resetting its history.

**Legacy-keyed findings.** Findings recorded before this scheme were keyed on
description plus sorted file list. They are left in place, never re-keyed or deleted,
and noted as legacy-keyed: the scan keeps updating them under their existing
fingerprint when it recognises the same responsibility, and reads them as `utility`.

---

## Promotion rule

A candidate's `status` becomes `"ready_to_propose"` only when, as of the current
run, the class threshold is met **and** it is not suppressed:

| Class | Responsibilities | `occurrence_count` | `consecutive_stable_runs` |
|-------|------------------|--------------------|---------------------------|
| `rule` | authorization and scope, validation, classification, filtering and paging, client and auth construction | `>= 2` | `>= 1` |
| `utility` | everything else (retry, formatting, parsing, ...) | `>= 3` | `>= 2` |

Plus: not currently suppressed by a `rule: duplication` entry in
`.shipwright/suppressions.yml` (or a matching suppression's revisit condition has been met).

All conditions are re-evaluated fresh on every run — a candidate is never
"permanently" promoted or suppressed independent of the current ledger and
suppressions-file state.

---

## Resilience

- No prior findings and no prior run is a normal first run.
- Findings not observed in a given run's survey are left unchanged in the store — a
  single miss is not evidence of resolution.
- `--dry-run` writes nothing. `--summary` still upserts findings and records the run
  (only the docs file is skipped).
