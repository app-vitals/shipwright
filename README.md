# Shipwright Harness -- autonomous software factory for Claude Code

![agent readiness: Level 1](docs/readiness-badges/level-1.svg)

By [App Vitals](https://app-vitals.com) · [shipwrightharness.com](https://shipwrightharness.com) · not affiliated with other projects named "Shipwright".

[![release](https://img.shields.io/github/v/release/app-vitals/shipwright?sort=semver&label=release&color=34C77B)](https://github.com/app-vitals/shipwright/releases)
[![license: MIT](https://img.shields.io/badge/license-MIT-34C77B)](./LICENSE)
[![built on Claude Code](https://img.shields.io/badge/built%20on-Claude%20Code-34C77B)](https://www.anthropic.com/claude-code)
[![live proof dashboard](https://img.shields.io/badge/proof-live%20dashboard-34C77B)](https://proof.shipwrightharness.com/public/dashboard)

**The open-source autonomous software factory for Claude Code.** A deployable cloud agent and the autonomous coding system that powers it — built on the Shipwright plugin, running on your own codebase.

<p align="center">
  <img src="assets/demo.gif" alt="Shipwright Harness in a Claude Code terminal: install the plugin, then plan → build → review one task." width="900" />
  <br />
  <em>Plan → build → review — a real run of the <a href="./docs/quickstart.md">quickstart</a>, sped up.</em>
</p>

## Try it in one prompt

**The fastest way to try Shipwright: one container on your own machine. All you need is [Docker](https://docs.docker.com/get-docker/) and [Claude Code](https://www.anthropic.com/claude-code).** No Kubernetes, no clone, no database to set up.

Paste this into Claude Code. It starts the whole stack, opens the admin console in your browser and tells you what to do next:

```text
Set up Shipwright Harness on this machine with Docker, then walk me through it.

1. Check that Docker is running:
     docker info
   If Docker is missing or not running, stop and tell me how to install or
   start it. Do not install it for me.

2. Start Shipwright. If a container named shipwright-local already exists,
   run "docker start shipwright-local" instead.
     docker run -d --name shipwright-local --platform linux/amd64 \
       --pull always -v shipwright-local-data:/data \
       -p 127.0.0.1:3001:3001 -p 127.0.0.1:3460:3460 \
       -p 127.0.0.1:3002:3002 -p 127.0.0.1:3003:3003 \
       ghcr.io/app-vitals/shipwright-local:latest
   The first run downloads about 1.3 GB, so tell me it can take 5 to 10 minutes.
   If a port is already in use, tell me which one and stop.

3. Wait until http://localhost:3001/health/ready answers. Allow 3 minutes.
   If it never answers, show me the output of:
     docker logs --tail 40 shipwright-local

4. Open http://localhost:3001/admin/dev-login in my browser
   (macOS: open, Linux: xdg-open, Windows: start).

5. Then tell me, as a short list:
   - I am signed in as a local admin. Authentication is off, so this is only
     for trying Shipwright on my own machine.
   - Next, create an agent at http://localhost:3001/admin/agents/new and fill
     in the Claude Code OAuth Token or Anthropic API Key field. I will type
     the key into the browser myself. Never ask me to paste a key into this
     conversation.
   - The agent starts by itself a few seconds later. Talk to it in the Chat tab.
   - The metrics dashboard is at http://localhost:3460/dashboard.
   - To stop it: docker stop shipwright-local
   - To remove it and its data:
     docker rm -f shipwright-local && docker volume rm shipwright-local-data
```

You get PostgreSQL, the admin console, the metrics dashboard, the task store, the chat service and the agent runtime in a single container. Create an agent in the console, give it a Claude credential, and chat with it.

> **Local trial only.** Sign-in is off, so the ports are published on `127.0.0.1` only. Never expose them to a network. No Claude Code? Run the `docker run` command yourself and open <http://localhost:3001/admin/dev-login>. Details: [`docs/local-image.md`](./docs/local-image.md).

### Which path is for me?

| I want to… | Use | Needs |
|---|---|---|
| **See Shipwright running** — the admin console, an agent to chat with, the dashboard | [Try it in one prompt](#try-it-in-one-prompt) (above) | Docker |
| **Use it in my own Claude Code**, on my own repo, and get a reviewed pull request | [Install the plugin](#install-the-plugin), then the [Quickstart](#quickstart) | Claude Code, Docker, gh, git, Bun |
| **Run it for a team** as an always-on agent | [Deploy to Kubernetes](#deploy-to-kubernetes) | A Kubernetes cluster, Helm |
| **Work on Shipwright itself** | The [full dev stack](#optional-metrics-dashboard-and-full-dev-stack) | A clone, Bun, go-task, tmux, PostgreSQL |

New here? Start with the first row. It takes one paste and nothing to configure.

**Coming from _How to Build Your Own Software Factory_?** This is the factory the lessons are built on:

- [Lesson 1: Plan, Execute, Loop](https://www.youtube.com/watch?v=c4qi_zu3vZI) → [`/shipwright:plan-session`](./plugins/shipwright/skills/plan-session/SKILL.md) + [`/shipwright:dev-task`](./plugins/shipwright/skills/dev-task/SKILL.md), the loop the agent runs on a schedule.
- [Lesson 2: A Plan That Looks First](https://www.youtube.com/watch?v=dr-JNCWH0Yc) → [`/shipwright:plan-session`](./plugins/shipwright/skills/plan-session/SKILL.md), which reads the codebase before it writes tasks.

All lessons: [the playlist](https://www.youtube.com/playlist?list=PLEtnpY4_ARns) · lesson code: [app-vitals/how-to-factory](https://github.com/app-vitals/how-to-factory)

### It builds itself, and the numbers are public

Shipwright's own delivery pipeline runs on Shipwright. Cycle time, CI first-pass rate,
review verdicts and estimation accuracy for this repository are public:

**[→ proof.shipwrightharness.com](https://proof.shipwrightharness.com/public/dashboard)**

As of 2026-10-30, trailing 30 days: **300 tasks completed, 85.8% CI
first-pass rate, ~1.4h average cycle time.** No other autonomous coding agent publishes its
own delivery metrics — you can check our work before installing anything.

## What is Shipwright Harness?

Two faces, one product:

- **The agent** — deploy it to your cloud (GitHub Actions or self-hosted). It does autonomous coding on your codebase, held to the **same review and test bar as human code**.
- **The system** — the autonomous coding system, built on the Claude Code **`shipwright` plugin**: plan · build · review · metrics. Use it interactively inside Claude Code, or let the agent run it autonomously.

It runs in **your** environment, on **your** codebase — you own it, it's MIT, and it's free.

## What it does

Shipwright turns a feature idea into shipped, reviewed code through a sequence of Claude Code commands — each stage producing a durable artifact the next stage consumes:

- **Write a PRD** for your idea — a structured product spec ready for /plan-session.
- **Plan** the spec into a queue of well-scoped, dependency-ordered tasks (tracked in the **Shipwright task store** — a shared queue any agent or contributor can query).
- **Execute** the next ready task — build, test, and open a PR.
- **Review** the PR with policy-controlled, inline feedback.
- **Ship** the merged change.

## Install the plugin

The plugin is how you use Shipwright inside your own Claude Code session. Run these one at a time inside Claude Code (pasting both together fails silently):

```text
/plugin marketplace add app-vitals/shipwright
```

```text
/plugin install shipwright@shipwright
```

Requires [Claude Code](https://www.anthropic.com/claude-code). Point it at your own repository — Shipwright is repo-agnostic.

### Install in Codex

The same plugin is also built for [Codex](https://developers.openai.com/codex). From a terminal:

```bash
codex plugin marketplace add app-vitals/shipwright
codex plugin add shipwright@shipwright
```

What differs from the Claude Code rendering:

- Skills, and the agents (rendered as skills), are generated into `plugins/shipwright/codex/` with Codex-native wording; the Claude Code files are untouched.
- Invoke a skill by mentioning it by name (for example `$shipwright:dev-task <task-id>`) or pick it from `/skills`, instead of `/shipwright:dev-task`. Skills that must only run on an explicit request set `allow_implicit_invocation: false`.
- Claude-only constructs (slash-command forms, the Agent tool, `${CLAUDE_PLUGIN_ROOT}`) are replaced per target, and a hard check fails CI if any leak into the Codex output.
- Stored prompts (cron rows, loop prompts, Slack messages) stay in the canonical `/shipwright:<name>` form; the Codex adapter translates `/plugin:skill` tokens to `$plugin:skill` at run time, so switching `SHIPWRIGHT_AGENT_RUNTIME` needs no reseed.
- Subagent dispatch uses `spawn_agent`, and the skill must call `wait_agent` on every spawned agent because `codex exec` drops live subagents when the turn ends. Task and phase-config models may be tier names or Codex slugs (e.g. `gpt-5.5`); tier names resolve through the "Model tiers" table in the agent's generated `AGENTS.md` (haiku `gpt-6-luna`, sonnet `gpt-6.2-sol`, opus `gpt-6.3-astra`).

Contributors: see [plugins/shipwright/CLAUDE.md](plugins/shipwright/CLAUDE.md) for the edit-source-then-generate workflow.

⭐ **If the approach makes sense to you, star the repo** — it's how we gauge whether to keep
investing in the open-source track.

## Deploy to Kubernetes

For running Shipwright as an always-on agent for a team. The `shipwright` Helm chart is published to a Helm repo on each chart version bump:

```bash
helm repo add shipwright https://app-vitals.github.io/shipwright
helm install my-release shipwright/shipwright --namespace shipwright --create-namespace
```

See [`docs/deploy-kubernetes.md`](./docs/deploy-kubernetes.md) for the Kubernetes deployment guide and [`docs/deploy-kubernetes-providers.md`](./docs/deploy-kubernetes-providers.md) for end-to-end per-provider walkthroughs (GKE / EKS / Traefik / cloud-native), and [`docs/helm-repo.md`](./docs/helm-repo.md) for the published-repo flow and how publishing is triggered.

**No Kubernetes cluster?** You do not need one to try Shipwright: use the [one-prompt Docker trial](#try-it-in-one-prompt) above.

## Get Shipwright in your Slack

The Shipwright agent runs as a Slack app — DMs, `@mentions`, and cron notifications, all in Socket Mode. Two ways to get there:

- **Self-host it.** Deploy the admin service with the Helm chart (see [`docs/deploy-kubernetes.md`](./docs/deploy-kubernetes.md) above), then connect Slack from the admin UI's `/admin/provision` wizard. Full step-by-step: [Slack Integration](https://shipwrightharness.com/docs/slack-integration).
- **Want us to run it for you?** [Book a discovery call](https://vitals-os.com/cal/book/discovery) — no commitment, just a conversation about your pipeline.

## Quickstart

The plugin path, end to end: from nothing to a **reviewed pull request on your own repo**. (To just see the stack running first, use the [one-prompt trial](#try-it-in-one-prompt).) Prerequisites: [Claude Code](https://www.anthropic.com/claude-code), [Docker](https://docs.docker.com/get-docker/), [gh](https://cli.github.com) (authenticated), [git](https://git-scm.com/downloads), and [Bun](https://bun.sh) (runs the `/shipwright:review` helper scripts).

1. **Start the local task store** (in your terminal), then run the `source` line it prints in the shell you will launch Claude Code from:

   ```bash
   git clone https://github.com/app-vitals/shipwright.git ~/shipwright
   ~/shipwright/scripts/local-store.sh
   ```

2. **Launch Claude Code** (in your terminal, from inside your own small repo):

   ```bash
   claude
   ```

3. **Install the plugin** (inside Claude Code). Run the two commands one at a time, the first, then the second:

   ```text
   /plugin marketplace add app-vitals/shipwright
   ```

   ```text
   /plugin install shipwright@shipwright
   ```

4. **Plan, build, review** (inside Claude Code), one command at a time. Use the task id and PR number each step prints:

   ```text
   /shipwright:plan-session first-pr
   ```

   ```text
   /shipwright:dev-task <task id>
   ```

   ```text
   /shipwright:review <PR number>
   ```

That is a planned, built, and reviewed PR. The full walkthrough, timings, and what CI does not cover are in [`docs/quickstart.md`](./docs/quickstart.md).

### Optional: metrics dashboard and full dev stack

Both of these run Shipwright **from a clone of this repository** and are meant for contributors. To try the full stack without a clone, use the [one-prompt trial](#try-it-in-one-prompt).

Want to see the **metrics dashboard** locally? It runs **offline by default** (fixtures-backed, no accounts, no database): `./scripts/quickstart.sh` from a clone, then open `http://localhost:3460/dashboard`. Needs [Bun](https://bun.sh) and [go-task](https://taskfile.dev/installation/).

**Full dev stack**

The complete local stack — metrics dashboard, admin UI, task-store, and the Shipwright agent in Docker — needs [tmux](https://github.com/tmux/tmux), [Docker](https://docs.docker.com/get-docker/), and a local [PostgreSQL](https://www.postgresql.org/) instance (port 5432). Paste this into a **Claude Code** session:

```text
Set up the full Shipwright Harness dev stack locally.

Prerequisites: tmux, Docker, PostgreSQL running on localhost:5432, Bun, go-task.

1. In a terminal, clone and set up:
     git clone https://github.com/app-vitals/shipwright.git && cd shipwright && task setup

2. Launch the full stack (6-pane tmux session):
     task stack

   First run: task stack auto-creates state/dev-agent.env from the example
   and exits — open it and set one of these, then re-run task stack:
     CLAUDE_CODE_OAUTH_TOKEN=<your token>   (run: claude /oauth-token)
     ANTHROPIC_API_KEY=<your key>           (https://console.anthropic.com/ → API Keys)

   Opens a tmux session named "shipwright" with 6 panes:
     metrics (:3460)  admin (:3001)  task-store (:3002)  chat-svc (:3003)  agent  logs

3. Open the dashboard in your browser:
     http://localhost:3460/dashboard

4. Inside a Claude Code session, run these one at a time (not pasted together):
     /plugin marketplace add app-vitals/shipwright
   then, once that finishes:
     /plugin install shipwright@shipwright

To stop: tmux kill-session -t shipwright
```

## Why Shipwright Harness

- **Free and open-source (MIT)** — the own-it alternative to closed, hosted coding agents. No rented infrastructure, no lock-in.
- **Runs in your environment, your cloud** — your code never leaves your control.
- **The same quality bar as human code** — tests land with the code, gated by a five-phase **test-readiness** pipeline, so an autonomous agent can be trusted.
- **Metrics on your own pipeline** — first-time-quality rate, estimation accuracy, and review-verdict trends, measured on your delivery.
- **Built on Claude Code** — we use it every day, and Shipwright extends it rather than replacing it.

## Components

| Component | What it does | Status |
|---|---|---|
| **Plugin (the system)** | The `shipwright` toolchain you `/plugin install` — planning, queue-based execution, review, and a test-readiness pipeline. | ✅ Available |
| **Metrics dashboard** | A stateless service that reads pipeline analytics (task throughput, CI first-pass rate, review verdicts, estimation accuracy) and renders a dashboard. Run locally with `task api` or `task ui` (offline mode, no secrets needed). | ✅ Available |
| **Shipwright agent** | A thin autonomous runner that drives the system on a schedule — pick the next ready task → build → ship a PR → forward metrics — deployable to GitHub Actions or self-hosted. | ✅ Available |

## The workflow

```
/shipwright:prd            → a product spec
/shipwright:plan-session   → a dependency-ordered task queue
/shipwright:dev-task       → build + test + open a PR for the next ready task
/shipwright:review         → policy-controlled PR review
/shipwright:patch          → address review findings / failing CI
/shipwright:merge          → merge + watch post-merge CI
```

Tasks are tracked in the Shipwright task store (see [`docs/task-store.md`](./docs/task-store.md)), so the queue is shared across every agent working the pipeline.

## Project status

**See it live** — Shipwright builds itself. The [public metrics dashboard](https://proof.shipwrightharness.com/public/dashboard) shows live pipeline data for this repo: first-time quality, cycle time, estimation accuracy, and task throughput — all generated by the same agent and plugin you're reading about.

Shipwright Harness is live — plugin, metrics dashboard, and the Shipwright agent all ship together (see the release badge above for the current version). See the [issues](https://github.com/app-vitals/shipwright/issues) for the live roadmap and upcoming improvements.

The metrics dashboard is runnable locally today — the [Quickstart](#quickstart) covers the first-PR path, and its optional section wraps the dashboard in `./scripts/quickstart.sh`. The underlying tasks:

```bash
task setup      # bun install
task api        # start metrics dashboard in offline mode → http://localhost:3460/dashboard
task dev        # dev supervisor: starts metrics + Ctrl-C kills all children
task stack      # full dev stack in a tmux session (6 panes) — requires tmux
```

`task stack` brings up a single tmux session (`shipwright`) with a 6-pane dashboard: **metrics** (SQLite, :3460), **admin** (CRUD API + UI, :3001), **task-store** (:3002), **chat-svc** (the platform-hosted chat service from `app-vitals/agent`, :3003 — see [local platform development](docs/local-platform-development.md#running-chat-task-stack)), the **agent** in Docker with the chat poll loop enabled, and a scratch **logs** shell. Chatting with the agent happens in the browser via the admin console's Chat tab (`/admin/chat`), not a REPL or an endpoint on the agent itself. It runs a Prisma `migrate deploy` preflight first so the admin service's Postgres schema is up to date; on macOS the preflight checks Postgres is reachable and offers to run the needed `brew`/`createdb` commands if it isn't. `task stack` requires `tmux`; if it isn't installed, use `task dev` (the no-tmux fallback that starts the metrics dashboard).

See [`docs/quickstart.md`](./docs/quickstart.md) for the full first-PR walkthrough and the optional dashboard section.

## Built on Claude Code

Shipwright Harness is a [Claude Code](https://www.anthropic.com/claude-code) plugin through and through — built on it, for it, and used with it daily. If you already run Claude Code, Shipwright is a `/plugin install` away.

## See it in the wild

- **Compare it** — how Shipwright's plan → queue → loop model differs from the commercial agent tier and from other Claude Code orchestrators: see the [comparison pages](https://shipwrightharness.com/compare).
- **Have us run it on your pipeline** — the [design-partner program](https://app-vitals.com/shipwright/design-partners/): the people who built Shipwright, hands-on on your codebase.
- **Join the crew**: built something real with Shipwright? [Show us](https://shipwrightharness.com/crew/). Three levels, a monthly crew call, and your build featured in our tutorials.
- **Read the full story** — [shipwrightharness.com](https://shipwrightharness.com).

## Test system

Shipwright enforces a four-layer test architecture (unit / integration / smoke / e2e) across all three components. Layer boundaries, per-component run commands, speed budgets, and the test-isolation contract are defined in [`docs/test-readiness/test-system.md`](./docs/test-readiness/test-system.md).

## Configuration

All configuration options — plugin env vars, agent env vars, and policy fields — are documented in [`docs/configuration.md`](./docs/configuration.md).

## Observability

Optional Sentry error/log reporting, disabled by default and self-host-friendly. See [`docs/observability.md`](./docs/observability.md) for exactly what is collected.

## Contributing

Issues and discussion are welcome. See [`CONTRIBUTING.md`](./CONTRIBUTING.md) for conventions and workflow, and our [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md). This repository is MIT-licensed and public — please keep contributions free of any proprietary or confidential material.

## License

[MIT](./LICENSE) © 2026 App Vitals

## Naming

> **Brand vs. package:** the project is **Shipwright Harness**; the plugin/package you install is **`shipwright`**.
