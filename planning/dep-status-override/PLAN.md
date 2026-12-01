# Plan: dep-status-override

## Pass 1 — 2026-12-01 — no spec (design agreed in Slack)

### Design (3 lines)
A task's `dependencies` entry may carry an optional suffix `@released` or `@deployed` (e.g. `B@released`). A flagged edge is satisfied only when the dependency is at exactly that status (no ordering between deployed/released), or is `done`/`cancelled`. Unflagged entries keep today's rule (any CLOSED_STATUSES). `CLOSED_STATUSES` is unchanged; no schema migration (`dependencies` stays `string[]`).

### Layers
- **Business logic**: new shared `parseDependency()` helper; `computeBlockedBy` (task-store/src/blocked-by.ts) and `resolveReadyTasks` (task-store/src/ready.ts) use it. A flagged edge bypasses ready.ts's "cross-branch pr_open + merged PR" rule and the same-branch bundling rule.
- **Consumers of raw entries (must all parse)**: task-service.ts (dependency id lookups ~862, 913, 1206), session-service.ts (~345, 380), session-rollup.ts (via computeBlockedBy), admin-ui-work-item-pages.ts (dependency list ~1440, graph `dependsOn` ~2017), blocked-by-type-parity check.
- **Validation**: reject `@` in task ids at create; reject suffixes other than released/deployed at dependency write time (create, PATCH, bulk, plan POST).
- **Docs/skills**: plan-session becomes generic (syntax + required verification that the dependency's repo really reaches the flagged status; otherwise a plain edge, noted in the plan). Repo-specific guidance lives in each repo's CLAUDE.md; shipwright gets the `@app-vitals/agent` producer→consumer section.
- **Out of scope**: the legacy release-gate runbook, `scripts/check-platform-pin.sh` and already-created gate tasks stay and keep working. No migration of existing sessions.

### Risks
- A flagged dependency that CI/CD never stamps blocks dependents indefinitely (blocked entry shows dependency + status). Mitigated by the plan-session verification step.
- Existing task ids contain no `@` (4297 checked 2026-12-01).
- Tasks 1.1-1.4 use plain dependency edges: a flagged edge cannot resolve until 1.1 is deployed.

### Tasks
| Task | Depends on | Blocks | HITL |
|------|-----------|--------|------|
| dep-status-override-1.1 | — | 1.2 | |
| dep-status-override-1.2 | 1.1 | 1.3 | |
| dep-status-override-1.3 | 1.2 | 1.4 | |
| dep-status-override-1.4 | 1.3 | — | |

```
[START]
  └─ 1.1 parseDependency + flagged-edge rule + consumers
        └─ 1.2 write-time validation
              └─ 1.3 generic plan-session guidance
                    └─ 1.4 shipwright CLAUDE.md agent-dependency guidance
```

Safe to deploy standalone: yes for all four (additive; flagged edges are not emitted until 1.3).

## Decision Log
- Per-edge (not per-repo/per-task) flag: Dan's direction.
- Suffix form over object form: no migration; every consumer parses via one helper.
- `done`/`cancelled` satisfy a flagged edge: Dan confirmed.
