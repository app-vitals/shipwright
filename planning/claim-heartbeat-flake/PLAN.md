# Claim heartbeat test flake — Plan

Session `claim-heartbeat-flake`. Implements spec 1. Test file only.

## Design

Both tests in `agent/src/coding/claim-heartbeat.unit.test.ts` sleep a fixed time (55 ms, 45 ms) and expect at least two firings of a 10 ms timer. A busy CI runner can deliver only one. Each test instead waits until the second renewal happens, with a generous time limit, then stops the timer and asserts as before. No web search was needed: this is a test-only wait on an observable condition.

## Tasks

| Task | Title | Depends on | Model | Hours | HITL |
|------|-------|------------|-------|-------|------|
| claim-heartbeat-flake-1.1 | test: make the claim heartbeat tests wait for renewals | — | haiku | 1 | |

## Dependency Map

```
[START]
  └─ 1.1 (no deps)
```

## Breaking Change Safety

No product code changes. Safe to deploy standalone: yes.
