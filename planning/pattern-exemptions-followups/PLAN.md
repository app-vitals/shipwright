# Pattern exemptions follow-ups

Session `pattern-exemptions-followups`. Follows the review of the default security patterns (#6907).

## Problem

- Pattern baselines are meant for debt, but also hold false alarms and intended grants, with no per-entry reason.
- The metrics service accepts an optional shared token that reads every account.
- The review lens and the dev-task post-check run without the default patterns, so a repo that extends a default fails to load and both checks are skipped.

## Principle

Patrols improve the code base over time. Existing debt never blocks work, and agent readiness shows where a repo stands.

## Design

1. **Exemptions** live in `.shipwright/suppressions.yml` under `patternExemptions`: reason required, matched on file plus line text, stale entries fail, approved by a person. No inline comments, so a change cannot quietly exempt itself.
2. **Dashboard token** is removed at once, with a startup warning and a Breaking entry in `docs/migration.md`.
3. **Blocking:**

| Behaviour | Decision |
|---|---|
| dev-task marks a task blocked on a new hit | Remove |
| review withholds approval on a high-severity hit | Advisory; a verified defect can still block |
| review withholds approval on pattern or SECURITY.md changes | Keep, except for removals of baseline or allow-list entries |
| CI step fails on new or stale entries (repos that add it) | Keep |
| a newly proposed rule waits for review | Keep |
| skills stop on an invalid principles config | Keep (config error, not debt) |

dev-task and review report only what a change introduced, and the runner finds the default patterns itself.
plan-session reads patterns so requirements and needed exemptions surface during planning.
Hits are recorded by the existing paths: patrol findings, review findings and the PR body.

**Known limit:** person approval of an exemption rests on the review rule. The branch rules do not require code-owner review.

## Practice consulted

Google's static analysis guidance (block only near-zero false positives; review-time results on changed lines), GitHub delegated alert dismissal (separate requester and approver), Trivy ignore files (reason and expiry), diff-aware scanning. It recommends failing closed when a check cannot load; this plan reports the error instead, because an agent's installed plugin can lag the repo. It recommends deprecating before removal; the token is removed at once because a leftover caller fails closed.

## Tasks

| Task | Title | Hours | Complexity | Depends on |
|---|---|---|---|---|
| 1.1 | fix: remove the METRICS_DASHBOARD_TOKEN bearer token | 2 | 3 | — |
| 2.1 | feat: pattern-check reports only violations introduced since a base ref | 4 | 3 | — |
| 2.2 | fix: dev-task pattern post-check notes leftovers instead of blocking | 3 | 3 | 2.1, standards-10.2 |
| 2.3 | fix: review treats pattern hits as advisory | 4 | 3 | 2.1, standards-10.2 |
| 2.4 | fix: pattern-check loads the bundled default patterns without being told | 3 | 3 | 2.2, 2.3 |
| 3.1 | feat: reviewed pattern exemptions with reasons in suppressions.yml | 8 | 4 | 2.1, 2.3 |
| 3.2 | chore: move false alarms and intended grants out of pattern baselines | 2 | 2 | 1.1, 3.1 |
| 4.1 | feat: plan-session writes pattern rules into acceptance criteria | 3 | 3 | 2.4, 3.1 |

All tasks are model `sonnet`, priority `medium`, no human-only steps. `standards-10.2` is `patrol-standards-enforcement-10.2`.

## Dependency map

```
[PRIOR SESSION]
  standards-10.2: content tests for the patrol contract
[START]
  1.1: fix: remove the METRICS_DASHBOARD_TOKEN bearer token (no deps)
  2.1: feat: pattern-check reports only violations introduced since a base ref (no deps)
  2.2: fix: dev-task pattern post-check notes leftovers instead of blocking (needs 2.1, standards-10.2)
  2.3: fix: review treats pattern hits as advisory (needs 2.1, standards-10.2)
  2.4: fix: pattern-check loads the bundled default patterns without being told (needs 2.2, 2.3)
  3.1: feat: reviewed pattern exemptions with reasons in suppressions.yml (needs 2.1, 2.3)
  3.2: chore: move false alarms and intended grants out of pattern baselines (needs 1.1, 3.1)
  4.1: feat: plan-session writes pattern rules into acceptance criteria (needs 2.4, 3.1)
```

## Breaking change safety

- **1.1** removes a documented option: a caller of the old token gets 401. Announced in `docs/migration.md` and at startup.
- **2.4** switches the default patterns on in dev-task and review. It depends on 2.2 and 2.3, so it cannot block work.
- **3.1** adds a key older parsers ignore, so CVE suppressions keep working on an older plugin.
- **3.2** moves entries an older plugin would report again; after 2.2 and 2.3 that is advisory.
- Other tasks: safe to deploy standalone.
