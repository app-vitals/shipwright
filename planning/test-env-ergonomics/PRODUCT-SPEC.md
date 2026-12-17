# Test environment ergonomics

## Problem
Agent sessions skip DB-backed integration tests and verifications that CI runs, because the local path is not obvious or not safe:
- `gitleaks` is missing from the agent image, so the pre-commit scan is skipped and two `audit-extraction` integration tests fail.
- `bun run test:integration:env` derives fixed database names (`<db>_admin`, `<db>_ts`) from `DATABASE_URL`, so two sessions sharing one Postgres collide, and the script refuses to run when the names already exist.
- One integration test (`ReviewFindingReadService`) fails on a shared database because its reset leaves `PullRequestEvent` rows behind.
- How to run tests locally is spread across several docs and is not stated in one place.

## Goals
1. gitleaks ships in the base agent image (`app-vitals/agent`, `runtime/Dockerfile`), pinned and checksum-verified, so the account images inherit it.
2. `test:integration:env` is safe to run from several sessions at once against one Postgres, and cleans up its scratch databases after itself on success, failure, SIGINT and SIGTERM.
3. The `ReviewFindingReadService` integration test passes on a database other tests have used.
4. One canonical place (`docs/testing.md`) says how to run every layer locally; other docs link to it instead of restating it. The docs-refresh plugin keeps it current.
5. Optional follow-up: leak-scan gains a gitleaks sweep over transcripts.

## Non-goals
- No change to `dev-task`; it stays generic and finds the commands in the repo docs.
- No new test layer, and no change to CI database provisioning.
