# Shipwright Harness — Documentation

Shipwright Harness is the open-source autonomous delivery system in your own environment: a deployable cloud agent and the autonomous coding system that powers it, built on the `shipwright` plugin.

> 🚧 **Early development.** These docs grow as the toolchain becomes runnable. Start with the [README](../README.md) for the overview and install command.

As you read on, you'll run into two categorically different systems. The **delivery lifecycle** is the five-beat story any engineer already recognizes — plan → task → PR → review/patch → deploy — covered in [Quickstart](./quickstart.md) and the Plugin section of [Architecture](./architecture.md). The **fleet-operations layer** is the machinery that runs that lifecycle unattended across many autonomous agents — crons, the `shipwright-loop`, agent config/provisioning, and the task/PR queues — covered in [Shipwright agent](./agent.md) and the Agent API docs ([core](./platform/agent-api.md), [operations](./platform/agent-api-ops.md), [agent resources](./agent-api-resources.md)). The docs list below spans both, so know which kind of concept you're clicking into.

## Contents

- **[Quickstart](./quickstart.md)** — prerequisites, plugin install, local task store, and a first plan → build → review PR on your own repo; the metrics dashboard and full dev stack are optional extras.
- **[Local all-in-one image](./local-image.md)** — the preferred way to try Shipwright without Kubernetes: one Docker container, one Claude Code prompt.
- **[Architecture](./architecture.md)** — the four-artifact design (plugin → metrics → agent → task-store), supporting surfaces, and workspace layout.
- **[Testing](./testing.md)** — the five-layer test model (unit / integration / smoke / e2e / content), run commands, speed budgets, and the isolation contract.
- **[Metrics dashboard](./metrics.md)** — the provider-agnostic metrics service (fixtures / task-store): JSON endpoints, dashboard, auth, and environment, with companion docs for the [API](./metrics-api.md), [response shapes](./metrics-api-responses.md) and [dashboard UI](./metrics-dashboard.md).
- **[Shipwright agent](./agent.md)** — the autonomous runner: runtime + admin APIs, data model, and environment.
- **[Deploying to Kubernetes](./deploy-kubernetes.md)** — the Helm chart's auth modes, with companion docs for the [networking model](./deploy-kubernetes-networking.md) and [agent provisioning model](./deploy-kubernetes-provisioning.md); see [Cloud provider guides](./deploy-kubernetes-providers.md) for the GKE (Gateway API + cert-manager), EKS (ALB), Traefik, and cloud-native walkthroughs, and [Optional add-ons](./deploy-kubernetes-addons.md) for agent voice (STT/TTS), Web Push notifications, bring-your-own-PostgreSQL, and the bundled ingress-controller/cert-manager subcharts.
- **[Anthropic usage by agent (IT runbook)](./platform/anthropic-usage-by-agent.md)** — split the Anthropic usage report by per-agent service account (perAgent identity mode) and map each `svac_…` ID to its agent name and owner.
- **[Self-serve provisioning](./platform/self-serve.md)** — Accounts, open signup setting and tenant pod restrictions, Google sign-in and invites, quota and trials, roles, tenant isolation model and known limits.
- **[Multi-org GitHub App](./platform/github-multi-org.md)** — one App installed on several orgs: discovery, per-owner token routing, setup, status card, troubleshooting.
- **[Enterprise GitHub apps](./platform/github-enterprise-apps.md)** — optional installer and lookup Apps: permissions, setup, isolation exception, key storage, admin settings page.
- **[Test system](./test-readiness/test-system.md)** — the full authoritative test blueprint (source for [Testing](./testing.md)).
- **[Platform manifest](./platform-manifest.md)** — pointer: the platform lives in app-vitals/agent and the copy-paste-readiness gate moved with it; how Shipwright consumes it.
- **[Local cross-repo development](./local-platform-development.md)** — link a local app-vitals/agent checkout into Shipwright (`bun link`) for `task dev`, hitl and seed-dev-agent
- **[Release gate runbook](./release-gate.md)** — the cross-repo release chain a RELEASE GATE task waits on, `scripts/check-platform-pin.sh` behavior and stages, watch list and failure playbook.
- **[Sibling repos rollout](./review-siblings-rollout.md)** — the `SHIPWRIGHT_REVIEW_SIBLINGS` modes, what each records, reading the advisory list and usefulness view, setting the mode per agent, and the promotion and demotion criteria.
- **[Review benchmark](./review-benchmark.md)** — the local harness that scores code reviewers on labeled cases: registering a reviewer, checking it meets the review contract, and running it on a set.
- **[Review risk rating](./review-risk-rating.md)** — how `/shipwright:review` scores a PR Low/Medium/High: factor categories, the points-to-level threshold table, the raise-only subagent merge rule, APPROVE-only posting, and the exclusion of author-based signals.
- **[Leak patrol](./leak-patrol.md)** — what the per-agent transcript scan detects, the `rotate-leaked-key` flow, MCP/proxy-first guidance for keeping keys away from the agent, and the future auto-rotation seam.
- **[CI escalations](../plugins/shipwright/references/ci-escalations-schema.md)** — `.shipwright/ci-escalations.json`: repo-declared CI failures patch blocks on for a human instead of dispatching a CI-fix subagent.
- **[Patterns and patrols](./patterns.md)** — repo rules a script checks: default patterns, shrink-only baselines, the PR gate, `.shipwright/` config and the patrol contract.
- **[Finding suppressions](./suppressions.md)** — `.shipwright/suppressions.yml`: match keys, `false_positive` vs `accepted_risk` expiry, which scan/fix skills honor it, and the hitl proposal flow.
- **[PR CVE gate](./pr-cve-gate.md)** — the `cve-gate` CI job: when it runs, what blocks (new fixable High/Critical), what it skips, scanner-error policy, and how to respond.
- **[Image mirror](./mirror.md)** — third-party images copied to GHCR with digests preserved: when the sync runs, PR mode for dependency-bot bumps, and how to add an image.
- **[Preview environment](./preview-environment.md)** — the automatic stack test and the label-triggered, password-gated public preview: one-time GitHub setup, requesting and ending a preview, how the password is protected, limits and troubleshooting.
- **[Configuration](./configuration.md)** — all configuration options: plugin env vars, agent env vars, and policy fields.

## Command reference

The plugin's commands (`prd`, `plan-session`, `dev-task`, `review`, `patch`, `deploy`, the five-phase test-readiness pipeline, and more) are documented at their source: see [`plugins/shipwright/README.md`](../plugins/shipwright/README.md) and [`plugins/shipwright/CLAUDE.md`](../plugins/shipwright/CLAUDE.md).

## Coming as the toolchain matures

- **Getting started** — install, configure the task store, point Shipwright at your repo.
- **Deploying the agent** — running Shipwright autonomously on GitHub Actions or self-hosted.

Track progress on the [`shipwright-oss` milestone](https://github.com/app-vitals/shipwright/milestones).
