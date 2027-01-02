# CI escalations schema

`.shipwright/ci-escalations.json` in a repo declares CI failures that only a human or planning pass can
resolve. `{% cmd shipwright:patch %}` (Step 6b.9, see [guards-ci.md](patch/guards-ci.md)) reads it from the PR's
**base** branch, so a PR cannot exempt itself. It is optional: no file means current behavior.

```json
[
  {
    "check": "build",
    "logPattern": "some regex matched against the failing job's log",
    "reason": "why this needs a human and what to do"
  }
]
```

| Field | Type | Meaning |
|---|---|---|
| `check` | string | Exact name of the failing CI job. |
| `logPattern` | string | Regular expression tested against that job's failure log. |
| `reason` | string | Shown in the `ci_needs_human: {reason}` blockedReason and the PR comment. |

When a failing job named `check` has a log matching `logPattern`, patch blocks the task (or PR record)
with `blockedReason` `ci_needs_human: {reason}` and `reasonCode` `ci_needs_human`, posts one PR comment, releases the claim, skips the
CI-fix dispatch, and writes no `ci:` ledger entry. Resume with `{% cmd shipwright:unblock %}` once resolved.

Fail open: a missing, unreadable or invalid file, a non-list document, an entry missing any field, or an
invalid regex is ignored (the entry, or the whole file when it does not parse) and patch continues as if
it were not declared.

So that a mistake does not stay silent, `pattern-check` fails a file that does not match
[the JSON Schema](schemas/ci-escalations.schema.json). The schema does not test the regex.
