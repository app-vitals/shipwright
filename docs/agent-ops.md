# Shipwright Agent — Operations

> Coding half. The platform half is the vendored snapshot [`docs/platform/agent-ops.md`](./platform/agent-ops.md), sourced from `app-vitals/agent`.

> Tool authorization/narrowing, default system crons, environment configuration, and baked marketplaces for the Shipwright agent (artifact **C**). See [agent.md](./agent.md) for the agent's architecture, HTTP surfaces, and data model.

## Default system crons

Every new agent is seeded with the system crons declared by its **specialty's defaults** — for the `coding` type the source of truth is the `crons` array in [`admin/src/coding/coding-specialty-defaults.ts`](../admin/src/coding/coding-specialty-defaults.ts) (nine crons), supplied through the coding admin extension's `specialtyDefaults()` hook; the platform consults that hook first and falls back to a specialty manifest only for types without extension defaults. The defaults are reconciled onto each agent at startup via `POST /agents/:id/crons/reconcile`. Reconciliation uses a two-pass strategy: Pass 1 creates or updates each system cron entry (preserving existing IDs for FK stability), recording each into a name → id map. Pass 2 resolves parent/child links by looking up parent cron names in the map and setting `parentCronId` on declared child crons, clearing any existing `parentCronId` back to `null` when an entry no longer declares a resolvable `parentCron` — self-healing the link on every agent boot in both directions with no manual migration. Four are **enabled by default** (`shipwright-dev-task`, `shipwright-review`, `shipwright-patch`, `shipwright-command`); the rest are opt-in (toggle in the admin UI). System crons reject modifications to `schedule`, `prompt`, and `preCheck` via the API, but enabled-only PATCH requests are allowed to toggle the cron (see `docs/platform/agent-api-ops.md`) — they are otherwise kept in sync with the specialty defaults' cron definitions via the reconciliation process. All run `silent` (they post to Slack only on a result worth surfacing, or on error). Some carry a `preCheck` script whose stdout becomes the actual prompt, so a cron only spends a Claude turn when there is real work ready.

The six pipeline crons (`shipwright-plan`, `shipwright-command`, `shipwright-dev-task`, `shipwright-review`,
`shipwright-patch`, `shipwright-merge`) are **loop-driven, item-addressed executors, not
self-discovering standalone crons.** They are linked as child crons of `shipwright-loop` (via
`parentCronId`), which is the sole supported driver for these five phases: its in-process
candidate providers (`agent/src/coding/check-plan.ts`, `check-dev-task.ts`, `check-review.ts`,
`check-patch.ts`, `check-merge.ts`) select a winning candidate each tick and
`loop-orchestrator.ts` dispatches the matching command with an explicit task id or
`org/repo#number` embedded in the prompt. None of the five commands scans for its own work —
each responds `[silent]` and exits immediately if invoked with no target.
This means a standalone pipeline cron (`shipwright-loop` disabled) is **silently inert**: its
stored prompt (e.g. `/shipwright:dev-task`) carries no target, so every tick dispatches, goes
`[silent]`, and does nothing. See [migration.md](./migration.md) for the breaking-change
note and the fix (enable `shipwright-loop`).

| Cron | Schedule (cron expr) | Default | What it does |
|---|---|---|---|
| `shipwright-plan` | `* * * * *` (every minute) | off | Runs an autonomous planning session for the PRD task `shipwright-loop` selects (dispatched as `/shipwright:plan-session {repo} {session} --autonomous {task-id}`). Candidates come from `agent/src/coding/check-plan.ts` — task-store tasks recorded as `kind: "prd"` and still `pending`, carrying both `repo` and `session` (a PRD task missing either is dropped). The spec is read from `planning/{session}/PRODUCT-SPEC.md` in the worktree, or materialized there from the task's `description` when the file is absent (plan-session Step 1 `--autonomous` Mode). **Double-gated:** this cron toggle AND the `SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED` env var must both be on; with the env var unset the loop never collects or dispatches a plan candidate. Standalone (loop disabled): inert — see above. |
| `shipwright-dev-task` | `* * * * *` (every minute) | **on** | Builds and ships a PR for the task `shipwright-loop` selects (dispatched with an explicit task id). Standalone (loop disabled): inert — see above. |
| `shipwright-review` | `* * * * *` (every minute) | **on** | Reviews the PR `shipwright-loop` selects (dispatched with an explicit `org/repo#number`). Standalone (loop disabled): inert — see above. |
| `shipwright-patch` | `* * * * *` (every minute) | **on** | Patches the PR `shipwright-loop` selects (dispatched with an explicit `org/repo#number`). Standalone (loop disabled): inert — see above. |
| `shipwright-merge` | `* * * * *` (every minute) | off | Merges the PR `shipwright-loop` selects (dispatched with an explicit `org/repo#number`). Standalone (loop disabled): inert — see above. |
| `shipwright-command` | `* * * * *` (every minute) | **on** | Runs the `kind: "command"` task `shipwright-loop` selects (dispatched as `/shipwright:dev-command {task-id}`). Candidates come from `agent/src/coding/check-command.ts` — `?kind=command&status=pending`, hitl/blocked tasks dropped; the orchestrator pre-claims the winner via `POST /tasks/{id}/claim`. Gated by this cron toggle alone (no env kill switch). Standalone (loop disabled): inert — see above. |
| `shipwright-loop` | `* * * * *` (every minute) | off | Internal: dispatches enabled pipeline phases (dev-task, plan, command, review, patch, merge — `plan` additionally requires `SHIPWRIGHT_AGENT_AUTONOMOUS_PLAN_SESSION_ENABLED`, see its row above) in a single multi-step drain-until-dry run. Orchestrates phase toggling and claim/retry logic; requires explicit enablement alongside per-phase cron toggling. Implemented by the `loop-orchestrator.ts` module — drain-until-dry through all phases on every tick, strict age-based FIFO work selection, per-dispatch run reporting, spin detection (warns via `console.warn` when the same item is dispatched 3+ times consecutively, signaling a potential infinite loop for Sentry alerting), busy-stall escalation (LPF-7.2: when a prior tick has been draining for >35 minutes — well past the 30-minute runner() timeout ceiling — it's wedged somewhere before dispatch and cannot self-recover, so escalates to `console.error` instead of routine `console.warn` for Sentry visibility), unreachable task-store ticks (a tick whose task-store reads get no HTTP response on every retry is recorded as a skipped run with reason `task-store:unreachable (N in a row)`, and the third consecutive one raises so the run is reported as failed), and reason-aware skip tracking (SRB-1.1): when a dispatch returns a `[silent]` marker (found nothing to do), records a skip with its skip reason via the task store; the task store tracks **consecutive occurrences of the same skip reason** (stored in `lastSkipReason`) — when a different reason is encountered, the streak resets to 1; when `skipCount` crosses threshold (3) for the same reason, the task store auto-blocks the item (task `status:"blocked"` + `blockedReason`, or PR record `blocked:true` — HSR-1.1 split the old shared `hitl` flag into these two fields) to halt further re-dispatches without human review. This reason-aware approach prevents legitimate but repeated deferrals (e.g., "waiting for dependency") from triggering a false auto-block — as long as each retry's reason changes — while still catching genuine stuck loops where the same reason repeats 3x in a row. **No skip-reason category is exempt from counting (SRB-1.1):** every `[skip-reason:...]` marker (including `deferred`-category and same-branch-sibling-busy markers) is forwarded to the task store as-is; the prior `isDeferredCategory`/`isSameBranchSiblingBusy` exemption block that bypassed counting for those categories has been removed — reason-aware streak semantics alone are what prevent false auto-blocks now. A `[silent]`-marker dispatch also reports its `AgentCronRun.skipReason` from the dispatched command's own `[skip-reason:text]` marker when present (DBV-1.1) — e.g. a Step 2b gate emits `[skip-reason:phase:deferred:reason-details]` alongside `[silent]` so the skipped run's reason is visible in the admin cron-logs UI instead of the generic `command:no-work` fallback used when no command-specific reason is tagged. |
| `learn-dream` | `0 3 * * 0` (weekly, Sunday 03:00) | off | Mines the last 14 days of session transcripts for durable learnings and queues each as a task-store task (`auto` or `review`), not a review file. |

The entropy, error, security and duplication patrols are no longer agent-level crons (PCR-6.1): they are admin system crons that queue one task per repo, like docs freshness and test-readiness. Enable them on the admin system-crons settings page. Reconciliation deletes the four previously seeded `*-patrol-maintenance` rows from existing coding agents; each repo's legacy `state/*-patrol-*.json` ledgers are imported once, on its first run. See [migration.md](./migration.md).

`shipwright-site-docs-freshness` is not part of the default coding manifest above — its precheck (`check-site-docs-freshness.ts`) and downstream command are scoped to this one repo's own marketing site rather than being generically applicable to every agent's repo, so it isn't seeded by default. It's available to wire in per-agent as a [custom cron](./extending.md#custom-cron-jobs-for-scheduled-automation) using the schedule/prompt/preCheck documented in [`docs/site-docs-freshness.md`](./site-docs-freshness.md).

## Start-up claim release

When an agent pod is replaced (Recreate rollout), the in-progress run dies but its task or PR claim stays held until the stale-claim reaper frees it (about an hour, counting a skip). `agent/src/coding/startup-claim-release.ts` removes that wait: once per process, before the first `shipwright-loop` dispatch, the coding extension releases every claim this agent still holds from before the process started.

- **Selection rule** (`isOrphanedClaim`): `claimedBy` is this agent's id (`SHIPWRIGHT_AGENT_ID`); a task is `in_progress` (a PR record just needs a claim); and `claimedAt` and `heartbeatAt` are both earlier than the process start time. A claim taken or heartbeated after start, and any claim held by another agent, is never touched. The record is re-read just before releasing.
- **Lookup**: tasks via `GET /tasks?claimedBy=<agent>&status=in_progress`; PRs via `GET /prs?repo=<repo>&state=open` per scoped repo, filtered client-side (`GET /prs` has no `claimedBy` filter).
- **Release**: `POST /tasks/{id}/release` and `POST /prs/{id}/release`. These clear only the claim fields (an `in_progress` task goes to `pending`; a PR's `reviewState` goes to `pending` unless it is `posted`/`approved`, which is kept). `skipCount`, `lastSkipReason`, `branch` and `pr` are unchanged, so a release is not a skip, and the saved `dev-task:{taskId}` session is kept so the next dispatch on this agent resumes it.
- **Bounded and fail-soft**: the pass runs once (later ticks reuse the same result) and the first dispatch waits at most 20 seconds. Errors and timeouts are logged as `[startup-claim-release]` and never stop the agent from starting or dispatching.

Out of scope: a platform shutdown hook, closing the interrupted cron-run record, and the claim TTL or reaper.

## GitHub problems pause the loop

`agent/src/coding/gh-auth-guard.ts` wraps each `shipwright-loop` tick and reports GitHub problems to the agent's [condition list](./platform/agent-runtime.md#conditions-pausing-scheduled-runs). Each condition pauses only the loop; other scheduled runs still start. The runtime records one skipped run (`condition:paused:<type>`) and one `agent_condition_paused` metric per outage, when the condition first pauses a run.

| Type | Starts when | Ends when |
|---|---|---|
| `gh-login-rejected` | A tick's GitHub call is rejected (401). | The login starts working again (checked when the condition starts and after each config sync), or the hourly try works. |
| `gh-no-login` | No GitHub login has been available for 10 minutes. Shorter gaps are silent. | A login is available (checked after each config sync). |
| `gh-rate-limited` | A tick hits the rate limit. | At its end time: the GraphQL reset (10 minutes if unknown, at most 60) plus 0-60s of random delay. |

The check after a config sync runs `gh api rate_limit`, which costs no rate limit, once per scoped org. All of them must succeed, so with one org permanently without a working login, a condition ends at the hourly try instead. If the check succeeds without ever having seen the rejection (a brief 401, or a rejection the check cannot see), it ends `gh-login-rejected` once per outage so the next tick can retry; if that tick is rejected too, the loop waits for the hourly try. "Run now" skips conditions, but while the rate-limit condition is current the guard itself skips the tick, so no GitHub call is made. A rate limit that ends before the next scheduled loop run leaves no record. A failure that candidate collection logs and skips for a single repo never reaches the guard. On a runtime without conditions the guard skips the ticks itself.

## Multi-repo scoping via `resolveScopedRepos`

Docs freshness and test-readiness are no longer agent-level crons (SCR-1.5): the admin system-cron scheduler queues one task per repo. Both skills now **require** `--repo org/repo` (`/shipwright:research-docs --auto --repo org/repo`, `/shipwright:test-readiness --repo org/repo`) and print a usage message without it; there is no `repos/` scan or precheck fallback. The clone is found under `repos/` or cloned; each skill's own freshness gate still applies, so a fresh repo is a no-op. Each definition carries a `repoScope` (`all` or `selected` with a `repos` list, CRS-1.3) that narrows which repos the scheduler fans out to; see [task-store-system-crons.md](./task-store-system-crons.md#system-crons) and the admin system-crons settings page. Reconciliation deletes the previously seeded `shipwright-docs-freshness` and `shipwright-test-readiness` cron rows from existing coding agents.

The `resolveScopedRepos` helper (defined in `plugins/shipwright/scripts/check-helpers.ts`) filters a filesystem-scanned repo list down to the agent's configured `repos[]`. A repo cloned locally but absent from the agent's configuration is **excluded from output**, even if it would otherwise qualify (e.g., it matches a configured scope).

`resolveScopedRepos` resolves this intersection by:

1. Fetching the agent's config via `GET /agents/{id}/config` (requires `SHIPWRIGHT_API_URL`, `SHIPWRIGHT_AGENT_ID`, `SHIPWRIGHT_AGENT_API_KEY` env vars; on a managed agent the key is a broker placeholder and the runtime substitutes the real token on the outbound request).
2. Reading the `repos[]` field from the response.
3. Intersecting it with the filesystem-scanned repo list (local clones in `repos/` or `SHIPWRIGHT_REPOS_DIR`).
4. Returning only repos present in both lists.

**Fail-closed behavior:** If any of the three env vars are unset, or if the config fetch fails, `resolveScopedRepos` returns an empty list. This surfaces as the precheck's existing "no work this tick" result (exit 1, no output) rather than crashing or silently falling back to the unfiltered scan. The assumption is that an agent cannot qualify work until it can confirm its own identity and scoping — missing config is safer to treat as having nothing to do than to guess.

## PR origin census sweep

POM-4.1's repo-wide merged-PR origin census (`agent/src/coding/pr-census.ts`, `runPrCensus`) is not a standalone cron — it's a fifth independent pass on the existing PR-state-reconciler's tick (see `SHIPWRIGHT_PR_STATE_RECONCILER_INTERVAL_MS` in [configuration-agent.md](./configuration-agent.md#metrics--admin--chat--task-store-services)), reinstating visibility into merged PRs the pipeline never claims directly — e.g. a human merging their own PR without ever invoking `/shipwright:review`, or a dependency-bot PR merged untouched.

Each tick, per scoped repo, the sweep reads the repo's incremental search-window cursor (`GET /prs/census/cursor`, POM-1.1 — the max `mergedAt` among rows with a non-null `origin`). **A `null` cursor (the repo's first run) issues zero `gh`/task-store calls for that repo**, rather than backfilling full PR history — full backfill for historical PRs before origin-tracking was deployed is handled separately by POB-1.1's `agent/scripts/backfill-pr-origin.ts` CLI script. The cursor is derived server-side, not written explicitly, so the very next tick after the first shipwright-origin PR lands for that repo naturally sees a real cursor.

Otherwise, the sweep issues exactly **one `gh pr list --state merged --search "merged:>=<cursor>"` call per scoped repo per tick** — GitHub's Search API (30 req/min, distinct from the general 5000/hr REST limit) — classifies each result via the `classifyPrOrigin()` precedence (including the `is_bot` and label signals) (see [metrics-api.md](./metrics-api.md#origin-classification-rules)), and `POST`s the classified batch to `/prs/census` in chunks of at most 200 entries. A per-repo failure is caught, logged, and does not stop the other scoped repos in the same tick.

Configured via `SHIPWRIGHT_AGENT_PR_CENSUS_ENABLED` (kill switch) and `SHIPWRIGHT_AGENT_PR_CENSUS_INTERVAL_MS` (optional additional throttle beyond the shared reconciler tick cadence) — see [configuration-agent.md](./configuration-agent.md#metrics--admin--chat--task-store-services) for the full reference; not duplicated here.

## PR CI results pass

The CI-results pass (`recordCiResults` in `agent/src/coding/pr-state-reconciler.ts`, pure rules in `pr-ci-results.ts`) runs on the shared PR-state tick right after the merge-count backfill. It is not a system cron. For each recently merged PR with no CI checked-at time, once 10 minutes have passed since merge (and no more than 3 days), it lists the workflow runs on the PR's final head commit (`pre_merge`) and its merge commit (`post_merge`), reads every attempt for runs whose latest conclusion is not `success` or whose `run_attempt` is above 1 (the listing shows only the latest attempt), and sends the results with `PATCH /prs/:id`. A pending run keeps the PR provisional; from 60 minutes after merge the pass sends `ciFinalize` and the run is stored as pending without blocking the PR. A PR the store marks complete drops out of the listing and is not fetched again; a failed fetch or write logs a warning and the pass moves on. Bounded at 4 pages per repo per tick. Configure with `SHIPWRIGHT_AGENT_PR_CI_RESULTS_ENABLED` (kill switch; false makes no GitHub or task-store calls) and `SHIPWRIGHT_AGENT_PR_CI_RESULTS_INTERVAL_MS` (optional throttle) — see [configuration-agent.md](./configuration-agent.md#shipwright-platform).

## PR human-friction pass

The human-friction pass (`recordHumanFriction` in `agent/src/coding/pr-state-reconciler.ts`, pure rules in `pr-human-friction.ts`) runs on the shared PR-state tick right after the CI-results pass. It is not a system cron. For each merged PR updated in the last 48 hours with no `humanFrictionRecordedAt`, it lists the PR's reviews and inline review comments from GitHub (all pages) and stores three counts with `PATCH /prs/:id`, together with the recorded-at time: human comments (inline comments plus non-empty review bodies), human change requests (`CHANGES_REQUESTED` reviews) and dismissed approvals (`DISMISSED` reviews; GitHub reports a dismissed review only as dismissed). Excluded: comments whose id is a recorded posted-comment id, reviews whose id is a recorded review id (both read from `GET /prs/:id/review-passes`), Bot and `[bot]` accounts, and the agent's own runtime login (the same cached per-owner lookup the review-id derivation uses; compared canonically, so App and token identities count alike). If that lookup fails, nothing is recorded for the PR that tick and a warning is logged. `SHIPWRIGHT_AGENT_GITHUB_LOGINS` is no longer read; a value an operator still sets is ignored. A PR nobody reviewed stores 0, 0, 0. A failed fetch logs a warning and leaves the counts null so the PR is retried next tick; a recorded PR is not fetched again. Bounded at 4 pages per repo per tick. Configure with `SHIPWRIGHT_AGENT_PR_HUMAN_FRICTION_ENABLED` (kill switch; false makes no GitHub or task-store calls) — see [configuration-agent.md](./configuration-agent.md#shipwright-platform).

## Cron PR labels

`agent/src/coding/pr-cron-labels.ts` (`runPrCronLabels`) is another pass on the shared reconciler tick. Every open PR, and every PR merged in the last 24 hours, linked to a task-store task (join on repo + PR number, any `originKind`, including none) gets the `shipwright` label (colour `4F8EF7`, "Opened by a Shipwright agent"); PRs whose linked task has `originKind == "cron"` and a non-empty `originRef` additionally get a `cron:<originRef>` label (truncated to GitHub's 50-char limit, fixed colour) so humans can see which cron job opened the PR. PRs with no linked task are left untouched. Stale-label removal applies to open PRs only. Each needed label is upserted (`gh label create --force` with an explicit colour) at most once per repo per sweep, and only when a PR in that repo needs it; a PR already carrying its labels causes no `gh` write calls.

## Dispatch gate rollout

The loop checks that each `review` and `dev-task` run made its required subagent dispatches. Set `SHIPWRIGHT_LOOP_DISPATCH_GATE` per agent: `off` (skip), `report` (default; record only) or `enforce` (act on misses). Details and the state changes are in [task-store-lifecycle.md](./task-store-lifecycle.md#gate-modes-and-miss-handling-operator-notes).

- **Report first.** Leave a new agent on `report`, check the gate miss rate by phase and agent in the adherence report, then switch that one agent to `enforce`.
- **First miss:** the work is retried once (review withdrawn, or a dev-task hold plus a retry prompt naming the missing dispatch).
- **Second consecutive miss:** the item is blocked with a `gate: ...` reason and left for a human; `/shipwright:unblock` shows the phase and missing types.
- **Back out:** set the variable to `report` (or `off`). The value is read on each run, so it takes effect without a restart; items already blocked stay blocked until unblocked.

## Environment

| Variable | Required | Purpose |
|---|---|---|
| `GOOGLE_CLIENT_ID` | admin UI (OAuth) | Google OAuth 2.0 client ID. Required for the admin login flow (optional when using Okta). |
| `GOOGLE_CLIENT_SECRET` | admin UI (OAuth) | Google OAuth 2.0 client secret. Required for the admin login flow (optional when using Okta). |
| `OKTA_ISSUER` | admin UI (OIDC) | Okta OIDC issuer URL (e.g. `https://your-org.okta.com/oauth2/default`). Required to enable the `/admin/auth/okta` login flow — when unset, those routes redirect to the login page with `error=server_error` and Google login is unaffected. The login page shows only the configured providers; with neither Google nor Okta configured it shows a misconfiguration notice and no buttons. |
| `OKTA_CLIENT_ID` | admin UI (OIDC) | Okta OIDC client ID. Required for the admin UI Okta login flow. |
| `OKTA_CLIENT_SECRET` | admin UI (OIDC) | Okta OIDC client secret. Required for the admin UI Okta login flow. |

## Codex runtime

When the agent runs on Codex, stored prompts (cron rows, loop prompts, Slack messages) stay in the canonical `/shipwright:<name>` form and the Codex adapter translates them to the `$shipwright:<name>` form at run time, so no reseed is needed. Subagent skills must call `wait_agent` on every spawned agent, because `codex exec` drops live subagents when the turn ends. Phase-config models may be tier names or Codex slugs (e.g. `gpt-5.5`); tier names resolve through the "Model tiers" table in the agent's generated `AGENTS.md`.
