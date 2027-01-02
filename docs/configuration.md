# Configuration

> Single authoritative reference for all Shipwright configuration options, organized by scope: [Plugin Config](#plugin-config), [Agent Config](#agent-config), and [Policy Config](#policy-config).

## Precedence

When the same option can be set multiple ways, resolution order is:

```
env var  >  built-in default
```

**Env vars are the only configuration path.** All Shipwright configuration is supplied via env vars — injected by the admin service for managed agents, or set in the local environment for direct plugin use.

---

## Plugin Config

Configuration for the Shipwright Claude Code plugin (`plugins/shipwright/`). These options control workspace discovery, task-store backend, and GitHub CLI integration.

### Env vars

| Name | Type | Default | Description |
|---|---|---|---|
| `SHIPWRIGHT_REPOS_DIR` | `string` | `<workspace>/repos` | Fallback repos directory for plugin scripts when workspace discovery finds no `repos/` dir. |
| `SHIPWRIGHT_REPO_DIR` | `string` | `$HOME/src` | Where the plugin commands (`dev-task`, `patch`, `deploy`, `plan-session`) look for repo clones. The provisioner injects `<AGENT_HOME>/workspace/repos` for managed agents so clones live on the PVC. |
| `SHIPWRIGHT_WORKTREE_DIR` | `string` | `$HOME/worktrees` | Where the plugin commands create git worktrees. The provisioner injects `<AGENT_HOME>/workspace/worktrees` for managed agents — `$HOME` is ephemeral overlay storage in the agent container, and worktrees there can trigger pod eviction. |
| `WORKSPACE_ROOT` | `string` | _(none)_ | Agent workspace root. `scripts/build-review-inputs.ts` writes review input files (`pr_{pr}.diff`, `pr_{pr}_files.txt`, `pr_{pr}_claude_md.md`, `pr_{pr}_principles.yml`, `pr_{pr}_security.md`) under `$WORKSPACE_ROOT/state/reviews/`; the script fails when it is unset and no `workspaceRoot` is passed. |
| `SHIPWRIGHT_ADMIN_API_KEY` | `string` | — | Bearer token `task agent-workspace-pull -- <id-or-name>` (`scripts/agent-workspace-pull.ts`) presents to the admin service to resolve the target agent via `GET /agents` and fetch its config bundle; must match an entry in the server's `SHIPWRIGHT_ADMIN_API_KEYS`. Used alongside `SHIPWRIGHT_API_URL` (see [Shipwright platform](#shipwright-platform)), set here by the operator's own shell rather than injected by the provisioner. Env-var-only (secret). |
| `SHIPWRIGHT_WORKSPACE_PULL_ROOT` | `string` | `~/.shipwright-agents` | Root directory `task agent-workspace-pull -- <id-or-name>` scaffolds the mirrored workspace under, keyed by the resolved agent's name: `<root>/<name>`. |
| `GH_CMD` | `string` | `gh` | Override the `gh` CLI executable. Useful in environments where `gh` is installed to a non-default path. |
| `AGENT_HOME` | `string` | `/data/agent-home` | Persistent storage root for workspace files, mise caches, and `~/.claude`. Set in the agent container; also used by plugin scripts for workspace discovery. |
| `WORKSPACE_PATH` | `string` | — | Direct workspace path override. Takes precedence over `AGENT_HOME`-based discovery when set. |
| `SHIPWRIGHT_TASK_STORE_URL` | `string` | — | Base URL of the Shipwright task-store HTTP service — the only task-store backend. Required (alongside `SHIPWRIGHT_TASK_STORE_TOKEN`) for `dev-task`, `review`, `patch`, `deploy`, and the `task-store` skill to function. |
| `SHIPWRIGHT_TASK_STORE_TOKEN` | `string` | — | Bearer token for task-store API access. See the [Metrics & Admin & Chat & Task-Store services](./configuration-agent.md#metrics--admin--chat--task-store-services) table below for how it's minted and injected for managed agents. Env-var-only (secret). |
| `SHIPWRIGHT_METRICS_CACHE_TTL_MS` | `integer` | `60000` | Metrics service: retention (ms) of resolved task/PR reads in the bounded (16-entry, LRU) read cache. `0` disables retention (concurrent reads still share one fetch). Invalid values fail startup. See [metrics.md](./metrics.md#environment). |
| `SHIPWRIGHT_METRICS_QUALITY_TAB_ENABLED` | `boolean` | unset (off) | Metrics service: turns on the dashboard Quality tab. Set by the chart from `metrics.qualityTab.enabled` (`true` only; the env var is omitted when the value is false). |
| `SENTRY_ORG` | `string` | — | Sentry organization slug (e.g., `acme-corp`). Required (alongside `SENTRY_AUTH_TOKEN`) for the `error-scan` and `error-resolve` skills to query the Sentry Issues API. When unset, the error-scan and error-resolve skills exit early with a skipped status. Env-var-only (secret — exposes the org name). |
| `SENTRY_AUTH_TOKEN` | `string` | — | Sentry API token for authentication. Required (alongside `SENTRY_ORG`) for the `error-scan` and `error-resolve` skills to access Sentry project data and issues. Must have permissions to query projects and issues (and mutate issue state for error-resolve) in the target org. Env-var-only (secret). |
| `SENTRY_BASE_URL` | `string` | `https://sentry.io` | Optional base URL for the Sentry-compatible API the `error-scan`, `error-fix`, and `error-resolve` skills query. Set it for self-hosted Sentry or GlitchTip (e.g., `https://glitchtip.example.com`). Env-var-only. |
| `DD_API_KEY` | `string` | — | Datadog API key for the error-patrol skills. With `DD_APP_KEY`, selects the Datadog Error Tracking provider when the Sentry credentials are not both set. Env-var-only (secret). See [Datadog provider](./observability.md#datadog-provider). |
| `DD_APP_KEY` | `string` | — | Datadog Application Key. Required (alongside `DD_API_KEY`). Scopes: `error_tracking_read` (error-scan, error-fix) and `error_tracking_write` (error-resolve). Env-var-only (secret). |
| `DD_SITE` | `string` | `datadoghq.com` | Optional Datadog site (e.g. `datadoghq.eu`). Env-var-only. |
| `GOOGLE_CLOUD_PROJECT` | `string` | — | Project id whose GKE metrics and cluster events the reliability providers read. See [reliability config](../plugins/shipwright/references/reliability-config-schema.md#google-cloud-metrics-and-cluster-events). Env-var-only. |
| `GOOGLE_MONITORING_BASE_URL` | `string` | — | Cloud Monitoring API base URL, normally a credential broker route. With `GOOGLE_CLOUD_PROJECT`, turns on reliability metrics. Env-var-only. |
| `GOOGLE_LOGGING_BASE_URL` | `string` | — | Cloud Logging API base URL, normally a credential broker route. With `GOOGLE_CLOUD_PROJECT`, turns on reliability cluster events. Env-var-only. |
| `GOOGLE_LOG_VIEW` | `string` | — | Optional full log view resource name (`projects/P/locations/L/buckets/B/views/V`) that cluster events are read through. Env-var-only. |

---

## Review Benchmark Config

Configuration for the review benchmark workspace (`benchmark/`). The judge that compares findings with labels uses the same credential. `task benchmark:judge-check` (manual, not part of `task ci`) makes one real judge call on the fixture set and prints only `pass` or `fail`.

| Name | Type | Default | Description |
|---|---|---|---|
| `SHIPWRIGHT_BENCHMARK_REPO_OVERRIDES` | `string` | — | JSON object of repository URL to the location to fetch it from instead, such as a local copy so a run stays offline. `bun benchmark/src/fixture.ts <repo-dir>` builds the fixture set's test repository and prints the value for it. `task benchmark:mirror -- {set-id}` builds local mirrors of a set's repositories and writes the value for them. |
| `SHIPWRIGHT_BENCHMARK_OAUTH_TOKEN` | `string` | — | OAuth token for the reviewer's and the judge's model calls, for example from `claude setup-token`. Handed only to each headless review or judge run, as `CLAUDE_CODE_OAUTH_TOKEN`; never put in a command line, log or record. Usage counts against the token's account. Env-var-only (secret). |
| `ANTHROPIC_API_KEY` | `string` | — | Model key the benchmark uses only when `SHIPWRIGHT_BENCHMARK_OAUTH_TOKEN` is unset; a review or judge run gets exactly one of the two. Env-var-only (secret). |

---

## Self-Serve Provisioning

Admin-service env vars (read once at startup by the `@app-vitals/agent-admin` package) controlling open signup and the tenant pod restrictions. Accounts, their pages, invites, owner settings and agent creation work the same whether the setting is on or off. Set via the Helm chart's `selfServe` values block. See [self-serve.md](./platform/self-serve.md) for the full model.

| Name | Type | Default | Description |
|---|---|---|---|
| `SHIPWRIGHT_SELF_SERVE_ENABLED` | `string` | — | Set to `enabled` to open signup (an unknown verified Google user gets a new account as its owner) and to apply the tenant pod restrictions (tenant label, NetworkPolicy selection and CPU limit) to every agent that has an account. Any other value (or unset) leaves both off: unknown users get 403, while invited users and existing account members can still sign in. No other account feature depends on it. |
| `SHIPWRIGHT_SELF_SERVE_DEFAULT_MAX_AGENTS` | `int` | `0` | Default agent quota for accounts created by signup. Must be an integer >= 0; an invalid value (negative, non-integer) logs a warning and falls back to `0`. |
| `SHIPWRIGHT_SELF_SERVE_CONTACT_EMAIL` | `string` | `dan@app-vitals.com` | Contact address shown when a user needs more quota. |

---

## Agent Config

Configuration for the Shipwright agent runtime (`agent/` and `admin/`) — moved to
[`docs/configuration-agent.md`](./configuration-agent.md) to keep this file under the
docs-freshness line-count threshold.

---

## Observability

Each of `admin`, `metrics`, `task-store`, and `agent` reads its own `SENTRY_DSN` from its own environment — there is no shared/global toggle. See [`docs/observability.md`](./observability.md) for exactly what is (and isn't) collected and how the scrub hooks work.

`SENTRY_DSN` / `SENTRY_ENVIRONMENT` are documented per-service rather than repeated here: see the `SENTRY_DSN` row under [Agent Config → Server](./configuration-agent.md#server) for the agent — including the pod-startup timing constraint, since `initSentry` runs once at module load, before the config sync loop — and the `SENTRY_DSN` row under [Agent Config → Metrics & Admin & Chat & Task-Store services](./configuration-agent.md#metrics--admin--chat--task-store-services) for `task-store`, `metrics`, and `admin`.

Admin additionally exposes pg pool diagnostics overrides, `SHIPWRIGHT_ADMIN_POOL_HOLD_THRESHOLD_MS` (default `2000`) and `SHIPWRIGHT_ADMIN_POOL_MONITOR_INTERVAL_MS` (default `30000`); see the rows under [Agent Config → Metrics & Admin & Chat & Task-Store services](./configuration-agent.md#metrics--admin--chat--task-store-services) and [Pool starvation diagnostics](./observability.md#pool-starvation-diagnostics-admin).

This is the write side (services reporting into Sentry). For the read side — the `SENTRY_ORG` / `SENTRY_AUTH_TOKEN` credentials (documented above under [Plugin Config](#plugin-config)) and how the `error-scan`, `error-fix`, and `error-resolve` skills query the Sentry Issues API — see [Read side](./observability.md#read-side) in `docs/observability.md`.

---

## Policy Config

Agent behavior is controlled by six policy fields stored on the agent record (`auto_post_reviews`, `allow_self_review`, `min_confidence`, `max_findings`, `cleanup_merged_worktrees`, `cleanup_after_days`). They are delivered to the running agent via `GET /agents/:id/config` and synced live on the agent's ~60s config-sync tick, so a change takes effect without a restart. Set them in the admin UI (Agent Policy card) or the admin API (`PATCH /agents/:id`); until the first successful sync the agent uses the hardcoded defaults below. There is no `state/agent-policy.md` file tier: new workspaces no longer seed that file, and an existing file on an agent volume is left in place but ignored.

### Fields

| Field | Type | Default | Source | Description |
|---|---|---|---|---|
| `auto_post_reviews` | `bool` | `true` | `GET /agents/:id/config` → hardcoded | Post review comments to GitHub automatically without manual approval. Set to `false` to stage reviews locally for owner approval instead. |
| `allow_self_review` | `bool` | `false` | `GET /agents/:id/config` → hardcoded | Read by `agent/src/coding/check-review.ts`'s `getReviewCandidates()` (the `shipwright-loop` cron's in-process review candidate provider) to decide whether the agent's own open PRs are review candidates. Self-review is excluded by default — the agent's own open PRs require a human reviewer. Set to `true` to opt in and let the agent review its own PRs. (Technical note: `false` is also the code-level fallback used until the first config sync lands.) **Exception (RRR-1.1, extended to the allowlist by RRA-1.1, gated by the `reviewOnRequest` policy field, default `true`; when `false` the exception does not apply):** when the agent is explicitly listed as a requested reviewer on a PR (via GitHub's "Request a reviewer" UI), the PR is included even if `allow_self_review=false` — an additive override allowing human-directed self-review — **and** even if the PR's author is excluded from the author allowlist (the `Agent.reviewAuthorAllowlist` DB field, synced via `reviewAuthorAllowlistRef`; local-dev equivalent `SHIPWRIGHT_HITL_AUTHORS`). For an already-allowlisted author this bypass has no observable effect, since `isAuthorAllowed` already includes them unconditionally; its only meaningful effect is widening eligibility for non-allowlisted authors. This is a known, accepted access-boundary loosening (confirmed with the team), not an oversight: any collaborator with repo write access can trigger an agent review by explicitly requesting one, which bypasses the allowlist for that PR. All other filters (draft status, automated-label, live-review dedup, task-store dedup, blocked, bundle-incomplete) remain unconditionally applied regardless of requested-reviewer status. Bot-authored PRs (Dependabot, Renovate) are no longer unconditionally excluded here either — DBR-3.3 removed that pre-filter, so they now fall through to the `isAuthorAllowed` gate like any other author. |
| `min_confidence` | `number` | `75` | `GET /agents/:id/config` → hardcoded | Minimum confidence score (0–100) for a finding to be included in a review. |
| `max_findings` | `number` | `5` | `GET /agents/:id/config` → hardcoded | Maximum number of findings to include in a single review. |
| `cleanup_merged_worktrees` | `bool` | `true` | `GET /agents/:id/config` → hardcoded | Read by the agent's periodic finished-PR worktree pass (`agent/src/coding/worktree-finished-pr-cleanup.ts`, via `check-helpers.ts`'s `readCleanupMergedWorktrees()`) to decide whether worktrees of merged or closed PRs are removed once unchanged for 24 hours. Setting it via the admin UI/API now takes effect on the agent's next config-sync tick (~60s), no restart required. Not read by `/shipwright:review`. |
| `cleanup_after_days` | `number` | `14` | `GET /agents/:id/config` → hardcoded | Age threshold (days) for the platform runtime's stale-worktree sweep, which is unchanged. The finished-PR pass uses its own fixed 24-hour quiet period and does not read this field. Synced via `check-helpers.ts`'s `readCleanupAfterDays()`; takes effect on the next config-sync tick (~60s). Not read by `/shipwright:review`. |

### Example

```markdown
---
auto_post_reviews: true
allow_self_review: false
min_confidence: 75
max_findings: 5
cleanup_merged_worktrees: true
cleanup_after_days: 14
---
```

---

## See also

- [architecture.md](./architecture.md) — the four-artifact A→B→C→D design.
- [agent.md](./agent.md) — Shipwright agent runtime, admin CRUD APIs, and data model.
- [quickstart.md](./quickstart.md) — how to get the full dev stack running locally.
- `CLAUDE.md` — env var namespacing convention and database env var rules.
