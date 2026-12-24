# Upgrade bun to 1.5.0 across the platform

## Problem

Bun is pinned at 1.4.5 in CI and in every service image across the platform repos, and a Renovate PR proposes 1.5.0 for CI only. Merging it alone would test on 1.5.0 while the images run 1.4.5, and the mirrored `oven/bun:1.5.0-slim` image exists in the mirror (#6848). Some shipwright CI jobs also use a floating `bun-version: "1.x"`, so they already run whatever is latest. Bun 1.5.0 announces breaking changes (for example `bun test --coverage` no longer counts skipped branches as covered, async assertions need an `await`), and a past bun minor broke tests until it was pinned.

## Goals

- Every environment (CI, service images, previews) runs the same bun version, 1.5.0, after the upgrade.
- The upgrade is verified against each repo's full test suites and coverage gates before it lands.
- No floating bun versions remain in CI.

## Non-goals

- Changing the Node version used by images or tooling.
- Upgrading anything else alongside bun.

## Success criteria

- `oven/bun:1.5.0-slim` is available in the mirror by digest (landed in #6848; confirm by registry check).
- Each repo's Dockerfiles and CI pin the same bun 1.5.0 and its suites and coverage gates pass; any behaviour deltas found are recorded.
- The published agent packages and images built on 1.5.0 are adopted by their downstream consumers.
