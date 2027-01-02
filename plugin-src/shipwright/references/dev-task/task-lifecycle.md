# Task lifecycle mechanics (Steps 1–2)

Mechanics for `skills/dev-task/SKILL.md`. Auth header on all calls: `Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN`.

## Fetch
`curl -sf -H "$AUTH" "$SHIPWRIGHT_TASK_STORE_URL/tasks/{task-id}"`. Task ids are global, not per-repo.

## PRD-shaped guard
Block when ANY holds: id matches `^prd-`; description opens with
`Commit as PRODUCT-SPEC.md and run {% cmd shipwright:plan-session %}`; `branch == "main"` with empty `acceptanceCriteria`.
`PATCH /tasks/{id}` `{"status":"blocked","blockedReason":"misrouted_needs_plan_session_not_dev_task","reasonCode":"invalid_task"}`; stop.

## Dependency check (pending only)
Satisfied when dep status ∈ {merged, done, deployed, released, cancelled}; or same-branch dep in
{pr_open, approved}; or `pr_open` dep whose PR GitHub reports merged. Otherwise emit
`[skip-reason:dev-task:deferred:dependency-unsatisfied:{dep-id}]` then `[silent]`, without claiming.
The tagged reason keeps the loop orchestrator from counting the defer toward `SKIP_BLOCK_THRESHOLD`.

## Missing branch
PATCH `{"status":"blocked","blockedReason":"missing_branch","reasonCode":"invalid_task"}` and print the PATCH command to set `branch` (`feat/{id-lowercase}`); stop.

## Same-branch sibling check
`GET /tasks?branch={branch}&status=in_progress&repo={repo}` (the `repo` filter is required: agent-scoped
tokens span several repos and an unscoped query can match a same-named branch elsewhere). Exclude own id.
A sibling is fresh if `heartbeatAt` (or, when null, `claimedAt`) is within 65 minutes (`DEFAULT_CLAIM_TTL_MS`
in `task-store/src/claim-ttl.ts`). Any fresh sibling → `POST /tasks/{id}/release`, print the deferral, emit
`[skip-reason:dev-task:deferred:same-branch-sibling-busy:{branch}]` then `[silent]`. Stale siblings are
ignored; the Reality Check handles their abandoned branch.

## Toolchain detection
Compute the fingerprint and read `state/toolchain-cache/{repo-slug}.json` (see `toolchain-patterns.md`,
"Caching Across Runs"). Hit → reuse. Miss → docs-first discovery ({% context_file %}, `docs/*.md`), then config-file
fallback. Store validate/test/tests/lint/`lintScoped`/typecheck/build; omit `lintScoped` rather than writing
`null`. Results go only to the cache, never into the project's docs.

## Claim
```bash
CLAIMED_BY="${SHIPWRIGHT_AGENT_ID:-local}"   # see references/claimed-by.md
CLAIM_CODE=$(curl -s -o /tmp/task_claim.json -w '%{http_code}' -X POST -H "$AUTH" -H 'Content-Type: application/json' \
  -d "$(jq -n --arg claimedBy "$CLAIMED_BY" '{claimedBy: $claimedBy}')" "$SHIPWRIGHT_TASK_STORE_URL/tasks/{id}/claim")
```
Always send the `claimedBy` body: an agent token pins `claimedBy` server-side and ignores it, while a
non-agent token (e.g. from `scripts/local-store.sh`, `SHIPWRIGHT_AGENT_ID` unset) gets `400 claimedBy is
required` without it. Heartbeat/release/complete take no `claimedBy` — the server matches by task id.
Claim sets `claimedAt`/`heartbeatAt`/`startedAt` atomically.

## Already-satisfied check
After the task is claimed and before any worktree or build, `git fetch origin` and read the files the task
touches on `origin/main` (`git show origin/main:{path}`, `git grep` on `origin/main`). Judge each acceptance
criterion against that state only, never against a branch or PR.
- **Every criterion already met:** `POST /tasks/{id}/complete`, then `PATCH /tasks/{id}` with a `note`
  naming the evidence (file and what satisfies each criterion). Print the note, emit
  `[skip-reason:dev-task:already-satisfied]` (the dispatch gate treats a tagged exit as exempt), open no PR,
  create no worktree, and stop.
- **Any criterion unmet, partial or unclear:** continue with the normal flow. When in doubt, build.
