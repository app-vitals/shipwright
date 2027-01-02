# Shipwright

A structured dev pipeline plugin for Claude Code. Write specs, plan them into tasks, build, review and merge them, and keep track of the work — for any software project.

A shipwright builds ships. This one ships software.

## Installation

Inside Claude Code, run these one at a time (pasting both together fails silently):

```
/plugin marketplace add app-vitals/shipwright
```

```
/plugin install shipwright@shipwright
```

The plugin and marketplace manifests carry no `version`, so Claude Code versions
the plugin by git commit SHA: every commit to `main` is an update that
`claude plugin update` detects and pulls.

## How it works

Shipwright has two concerns: the **Shipwright loop**, which is how work gets built, and **agent operations**, which is how the work is going and how to improve it. A session-start hook ([`hooks/hooks.json`](./hooks/hooks.json)) loads this overview into every Claude Code session.

Each step is a skill in this plugin: run one, or ask an agent to. Skills are namespaced as `/shipwright:<name>`; this README uses the short form.

## The Shipwright Loop

```mermaid
flowchart LR
    PRD["/prd"] -->|"spec or roadmap"| PS["/plan-session"]
    PS -->|"tasks"| DT["/dev-task"]
    DT -->|"pull request"| RV["/review"]
    RV <-->|"findings"| PA["/patch"]
    RV -->|"approved"| MG["/merge (opt-in)"]
```

- New features start with `/prd`, which ends in a spec or a roadmap.
- All new work goes through `/plan-session`, which creates the tasks. Build tasks are not filed directly.
- The loop then runs `/dev-task`, `/review`, `/patch` and `/merge`. Merge is opt-in.
- Running `/plan-session` inside the loop is experimental.

On a Shipwright agent, the `shipwright-loop` cron drives the loop. It picks the next waiting task or PR and runs the matching skill with that task id or PR. `/dev-task`, `/review`, `/patch` and `/merge` never look for work on their own: run without a target, they do nothing.

| Command | Description |
|---------|-------------|
| `/prd {session} [--repos a,b]` | Interactive requirements session that produces a numbered spec, or a `ROADMAP.md` for work too big for one spec |
| `/plan-session {session} [--repos a,b]` (alias: `/plan-sesh`) | Reads the spec, explores the codebase, agrees a design with you and creates the tasks. With a roadmap, plans one phase per run |
| `/dev-task {task-id}` | Claims the task, builds it in a worktree, verifies it and opens a PR |
| `/review {org/repo#number}` | Deep review of one PR with inline comments, posted or staged according to policy. Approvals include a Low/Medium/High [risk rating](../../docs/review-risk-rating.md) |
| `/review-staged` | Walk through staged reviews and decide what to post |
| `/patch {org/repo#number}` | Fixes review findings, merge conflicts and failing CI on your own PR |
| `/merge {org/repo#number}` | Merges an approved, CI-green PR and watches CI after the merge |
| `/hitl {task-id}` | Helps a person carry out a human-in-the-loop task, then marks it done |
| `/dev-command {task-id}` | Runs a command task as written and marks it done |

### What `/dev-task` does

1. Fetches the task from the task store, checks its dependencies and claims it
2. Creates a worktree for the task's branch
3. Implements the task test-first in a subagent, then simplifies the diff
4. Checks the acceptance criteria and runs lint, typecheck, tests and coverage
5. Refreshes affected docs, opens the PR and fixes CI failures
6. Marks the task `pr_open`; review and merge are separate steps

### Planning folder

Each session has one `planning/{session}/` directory in its home repo:

```
planning/workspace-switcher/
├── ROADMAP.md          # Only for roadmap sessions
├── PRODUCT-SPEC.md     # Spec 1, from /prd
├── SPEC-0002.md        # Later specs are numbered
└── PLAN.md             # Design and task table, written by /plan-session
```

`/plan-session` creates the tasks in the task store and opens a docs PR (branch `docs/plan-{session}`) with these files. Each task's `source` points back to `PLAN.md`. Later planning passes append to the same file.

## Agent Operations

| Need | Command | Description |
|------|---------|-------------|
| Progress | `/task-store` | Query and update tasks, including what is waiting or blocked |
| Progress | `/pull-requests` | Query tracked PRs and their review state |
| Blocked | `/unblock [task-id \| org/repo#N \| repo ...]` | Triage blocked tasks and PRs: retry, redirect or abandon each one |
| Stuck | `/investigate-stuck {org/repo#N \| task-id}` | Find out why one task or PR did not proceed |
| Patrol tasks waiting for a person | `/system-cron-triage` | Check each one, then release, close, hold or hand it on |
| Learnings | `/learn [insight]` | Save a durable learning to its permanent home |
| Learnings | `/learn-dream [--since 7d]` | Extract learnings from past session transcripts |

## Research and Docs

| Command | Description |
|---------|-------------|
| `/research {task}` | Load relevant project docs and web research for a task |
| `/research-docs [module-or-topic]` | Audit, generate or update project docs. `--auto --repo org/repo` runs unattended |

## Patrols

Patrols are scheduled checks of one repo. Scans record what they find, and the matching fix skills queue tasks for the loop. `/leak-scan` works differently: it scans one agent's own transcripts rather than a repo, has no fix skill, and files rotation tasks for a person.

| Area | Commands |
|------|----------|
| Golden principles | `/entropy-scan`, `/entropy-fix` |
| Duplicated code | `/duplication-scan`, `/duplication-fix` |
| Security | `/security-scan`, `/security-fix` |
| Errors | `/error-scan`, `/error-fix`, `/error-resolve` |
| Environments | `/environments-scan`, `/environments-fix` |
| Agent readiness | `/agent-readiness` |
| Leaked secrets in transcripts | `/leak-scan` |

Pipeline analytics (cycle time, first-time quality, CI gate, cost) come from the metrics service's JSON endpoints and dashboard (see [docs/metrics.md](../../docs/metrics.md)).

## Test Readiness Pipeline

A five-phase pipeline that audits whether a codebase's tests can be trusted by an autonomous agent. Phases 1–4 are read-only on source; Phase 5 queues task-store tasks. `/test-readiness --repo org/repo --full --publish` runs all five in order and queues the tasks; without `--full` it starts at the first stale phase, and without `--publish` Phase 5 is a dry run. Output lands in `docs/test-readiness/` — the same location `/research-docs` digests into `docs/testing.md`.

| Command | Phase | Description |
|---------|-------|-------------|
| `/test-inventory [path]` | 1 | Classify every meaningful code unit and prescribe its canonical test layer (unit/integration/smoke/E2E), ranked by criticality and tagged for canary eligibility |
| `/test-design [path]` | 2 | Design the ideal test system greenfield — frameworks, local substitutes, canary contract, CI shape, coverage targets, speed budgets |
| `/test-migration [path]` | 3 | Reconcile existing tests against the blueprint, bucketing each into reuse / promote / rebuild / trim / net-new |
| `/test-roadmap [path]` | 4 | Synthesize the prior artifacts into a single executable roadmap with five sequenced milestones and an agent-runnable task list |
| `/test-fix [--dry-run]` | 5 | Queue the roadmap's tasks to the Shipwright Task Store, one task per `T-NNN` row with dependency edges; `dev-task` (or `/shipwright:hitl` for HITL tasks) picks them up automatically |
| `/test-debt [path]` | post | Compute the corrective-commit ratio per milestone from git history and flag under-specified milestones as planning debt |

Three cross-cutting contracts back the pipeline: **canary-execution** (dual-mode local/`TEST_TARGET_URL` runner), **speed-budgets** (per-layer 95p targets and hard caps), and **repo-config** (branch protection that makes "tests pass" a real gate).

## Toolchain Support

Shipwright auto-detects your project's toolchain and adapts all commands accordingly:

| Ecosystem | Detection | Build | Test | Lint |
|-----------|-----------|-------|------|------|
| Node.js | `package.json` + lockfile | from scripts | from scripts | from scripts |
| Rust | `Cargo.toml` | `cargo build` | `cargo test` | `cargo clippy` |
| Go | `go.mod` | `go build ./...` | `go test ./...` | `golangci-lint run` |
| Python | `pyproject.toml` | varies | `pytest` | `ruff check` |
| Ruby | `Gemfile` | — | `rspec` | `rubocop` |
| Make | `Makefile` | `make build` | `make test` | `make lint` |

Multi-ecosystem projects (e.g., Node.js + Rust) are fully supported — validation runs for each detected ecosystem.

Monorepo detection: pnpm workspaces, npm/yarn workspaces, Lerna, Nx, Turborepo, Cargo workspaces, Go workspaces.

## Configuration

- **Repo settings** live in the repo's `.shipwright/` directory, such as [enforced patterns](../../docs/patterns.md) and [coverage exclusions](./references/coverage-output.md#path-exclusions-shipwrightcoveragejson).
- **Agent policy** (review posting, self-review, finding limits) is set on the agent record. See [docs/configuration.md](../../docs/configuration.md).

## Dependencies

The plugin needs no other plugin, with one exception: `/investigate-stuck` hands transcript analysis to the `agent-platform` plugin.

## Task Store

Shipwright uses an HTTP task store service for task persistence. The service exposes a REST API; agents call it directly via curl.

**Required env vars:**

| Var | Description |
|-----|-------------|
| `SHIPWRIGHT_TASK_STORE_URL` | Base URL of the task store service |
| `SHIPWRIGHT_TASK_STORE_TOKEN` | Bearer token for this agent |

### Quickstart (Local)

For local development or HITL execution, from a clone of [app-vitals/shipwright](https://github.com/app-vitals/shipwright):

```bash
eval "$(./scripts/local-store.sh)"
```

This boots a local task-store container stack and exports the required env vars. The setup is idempotent — re-running the script reuses an existing stack. To tear down:

```bash
./scripts/local-store.sh --down
```

### Managed / Deployed

On managed Shipwright agents, both env vars are provisioned automatically by the agent harness at deployment time and set via the Shipwright admin UI.

See the `task-store` skill for the full API reference and lifecycle commands.

---

## Architecture

```
plugins/shipwright/
├── .claude-plugin/     # Claude Code plugin manifest
├── .codex-plugin/      # Codex package manifest
├── agents/             # Sub-agents: researcher, code reviewer, docs refresher, and others
├── skills/<name>/      # One SKILL.md per command
├── references/         # Shared contracts, step mechanics and templates
├── hooks/hooks.json    # Session-start hook that loads the overview
├── scripts/            # Deterministic helpers the skills call
└── codex/              # Generated Codex rendering of skills and references
```

Markdown under `agents/`, `skills/`, `references/` and `codex/` is generated from [`plugin-src/shipwright/`](../../plugin-src/shipwright/): edit it there and run `bun run generate:plugin`.
