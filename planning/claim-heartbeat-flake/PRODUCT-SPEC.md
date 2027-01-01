# Claim heartbeat test flake

**Date:** 2027-01-01 · **Session:** claim-heartbeat-flake · **Repos:** app-vitals/shipwright

## Goal

Make the claim heartbeat unit tests reliable. One failed post-merge CI (run 53185213534: expected at least 2 renewals, got 1) on a change that did not touch the agent.

## Scope

In: both tests in `agent/src/coding/claim-heartbeat.unit.test.ts`.
Not in: product code, or any other test.

## Success Criteria

- The tests pass repeatedly, including under CPU load.
