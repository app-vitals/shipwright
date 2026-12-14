<!-- shipwright: session=agent-environments repos=app-vitals/shipwright,app-vitals/agent spec=0001 -->
# Agent Verification Environments — Product Specification

**Date**: 2026-12-12
**Session**: agent-environments
**Repos**: app-vitals/shipwright, app-vitals/agent
**Status**: Draft

## Overview

Agents verify their work today with lint, typecheck and unit tests only, running on a runtime assembled at boot by mise. Nothing gives them a real database or cache to test against, and every agent configures its own toolchain. This work gives each Shipwright account a managed, standardised agent environment: account-level agent images assigned per agent, an account service allowlist, and long-lived per-agent service pods (Postgres, Redis and similar) the agent verifies against before it opens a PR. It is the first phase of a longer path toward the setup people already expect (GitHub Actions `services:`, docker, docker compose), wired into the environments patrol and verification stats so Shipwright can help teams get their agent development environment into a good place.

## Problem Statement

Agents learn they were wrong only after a PR, review or CI round-trip, because the dev-task pre-ship step (`dev-task.md` Step 8) runs lint, typecheck and unit tests and nothing boots a real dependency. Integration tests that need Postgres or Redis cannot run in the agent pod: no Docker daemon is reachable and the agent must not pull and run arbitrary images. Runtimes (Node, Python, Java) are installed per agent by mise at startup from `workspace/mise.toml`, which is slow (the startup probe allows about 180s), non-reproducible and configured agent by agent instead of once per organisation.

## Users & Context

- **Account admins** configure what agents may run: registries, agent images, allowed service images, and which services each agent gets. They work in the admin app.
- **Coding agents** (dev-task, patch) consume the environment: they run on the assigned image and reach their services by in-cluster DNS and env vars while verifying work.
- **Repo owners and engineers** will, in later phases, expect to describe services the way they already do in GitHub Actions `services:` or a `docker-compose.yml`, and to see verification stats and environment readiness guidance.

---

## Features

### Feature 1: Account agent images

**Priority**: High
**Description**: An account registers agent images (pointers to images built `FROM` the Shipwright agent image, pulled from allowed registries) and assigns one to each agent. Replaces the deploy-config-only, per-specialty image selection with an account- and agent-level choice, keeping the old map as the fallback.

**User Stories**:
- As an account admin, I want to register our org's agent image so that our agents run with Java or Python already baked in instead of installing it with mise.
- As an account admin, I want to assign an image to an individual agent so that I can roll a new image out to one agent before the rest.

**Requirements**:
- A registered account image records registry, repository, the tag the admin entered, and the digest the platform resolved at registration. Agents run the digest, never the tag.
- Allowed registries are an account-level list. Phase 1 supports GitHub Container Registry and Docker Hub with platform-held read-only pull credentials stored as Kubernetes `imagePullSecrets` and referenced, never exposed in agent env or in API responses. Amazon ECR and Google Artifact Registry are a later phase.
- Registration rejects an image whose registry is not on the account list. Whether an image derives from the platform agent image is not checked in phase 1 (a wrong image fails its startup probe and shows as an unready agent); a platform label that enables the check is a later phase.
- An agent has an optional assigned image. `resolveImage` order: the agent's assigned account image, then the existing `SHIPWRIGHT_AGENT_IMAGES` specialty map, then the default image. With nothing assigned, behaviour is byte-for-byte unchanged.
- The admin shows each image's platform base version and flags images behind the latest platform release.
- Changing an agent's assignment re-patches that agent's Deployment through the existing reconcile path, restarting only that agent.

**Acceptance Criteria**:
- [ ] Registering an image resolves and stores a digest, and the provisioner renders the Deployment with `repository@sha256:...`.
- [ ] Registering an image from a registry not on the account's list is rejected with a clear error and nothing is stored.
- [ ] With no image assigned to an agent, the rendered Deployment manifest is identical to today's for the same specialty (render-parity test).
- [ ] Assigning an image to one agent changes only that agent's Deployment on the next reconcile.
- [ ] Pull credentials never appear in any API response, log line or agent environment variable (test asserts on serialized output).
- [ ] An image whose platform base version is behind the latest release is flagged in the admin view.

**Technical Considerations**: `resolveImage` already centralises image choice for `deploymentManifestFor`, the drift check (`containerSpecDrifted`) and reconcile, so the account-image lookup belongs there and nowhere else. This deliberately reverses the specialty-images plan's rule that "an image name is a deployment fact": registry paths become account data, with the deploy-config map retained as the default so existing deployments need no migration. Account and Agent models live in `app-vitals/agent` Prisma; the change is additive (nullable assignment column plus a new image table).

**Source Map**:
- `app-vitals/agent`: `admin/src/agent-image-map.ts` — `resolveImage` gains the account-image tier
- `app-vitals/agent`: `admin/src/agent-provisioner.ts` — `resolveImage` call sites, drift check, reconcile, imagePullSecrets
- `app-vitals/agent`: `admin/src/agent-manifest.ts` — digest-based image reference in the Deployment
- `app-vitals/agent`: `admin/prisma/schema/schema.prisma` — new account image and registry models, nullable agent image assignment
- `app-vitals/agent`: `admin/src/admin-boot-config.ts` — existing `parseAgentImages` stays as the fallback

**Testing Strategy**: Layer: integration — registration, assignment and reconcile cross the database and a Kubernetes client double; manifest render-parity is a unit test.

---

### Feature 2: Service allowlist and per-agent services

**Priority**: High
**Description**: Each account keeps an allowlist of service images agents may run. An agent's services are configured per agent as a compose-style `services:` block, validated against the allowlist when saved.

**User Stories**:
- As an account admin, I want to approve Postgres and Redis once so that any agent can be given them without anyone naming arbitrary images.
- As an account admin, I want to paste a compose-style services block onto an agent so that the configuration looks like what we already write elsewhere.

**Requirements**:
- The allowlist starts empty. Adding an image is one step: enter a reference, the platform resolves the digest and shows it, and the admin approves. Each entry carries a `scanStatus` (`not_scanned` in phase 1) behind a small scanner interface; no scanner is built in phase 1. Common images (Postgres, Redis, MySQL, MongoDB, RabbitMQ) appear as one-click suggestions that approve nothing by themselves.
- A save-time validation error for a non-allowlisted image includes an add-to-allowlist action.
- The per-agent services field is a compose-style `services:` map supporting `image`, `environment`, `ports`, `command` and `healthcheck`. Service names become the service DNS names.
- Unsupported keys fail closed at save time with a named reason: `build`, host `volumes`, `privileged`, `network_mode`, `cap_add` and `devices`. Named volumes are treated as ephemeral storage.
- Stored in compose-shaped form so a later phase can produce the same structure from a repo's compose file or GHA `services:` without changing the provisioner.
- Services run at the digest recorded on the allowlist entry, whatever tag the agent's block names.

**Acceptance Criteria**:
- [ ] A new account's allowlist is empty and saving any services block that names an image is rejected with an add-to-allowlist action.
- [ ] Approving `postgres:16` stores a digest and a `scanStatus` of `not_scanned` and makes that reference valid in agent services blocks.
- [ ] Saving a block containing `build`, `privileged`, `network_mode`, `cap_add`, `devices` or a host-path `volumes` entry is rejected with the key named.
- [ ] A services block whose image tag moved since approval still runs the approved digest.
- [ ] A one-click suggestion does not approve anything until the admin confirms.
- [ ] The validator accepts a services block copied from a typical `docker-compose.yml` that uses only supported keys.

**Technical Considerations**: Allowlist and services live in `app-vitals/agent` admin next to the image models. Registry credentials from Feature 1 are reused for pulls. Digest resolution shares code with Feature 1 registration. The YAML parser is `js-yaml`, already a dependency of the platform repo.

**Source Map**:
- `app-vitals/agent`: `admin/prisma/schema/schema.prisma` — allowlist model, agent services column
- `app-vitals/agent`: `admin/src/agent-provisioner.ts` — consumes the validated services list

**Testing Strategy**: Layer: unit for the compose-style validator (pure parsing and rules); integration for allowlist registration (database, digest-resolution double).

---

### Feature 3: Per-agent service pods

**Priority**: High
**Description**: The provisioner creates and reconciles each agent's configured services alongside the agent, as sibling pods reachable only from that agent, and injects connection details into the agent's environment.

**User Stories**:
- As an agent, I want Postgres and Redis already running with known connection env vars so that I can run integration tests without booting anything.
- As an account admin, I want the services locked down so that a repo's test code cannot reach the cluster or the internet through them.

**Requirements**:
- For each service on an agent: a workload, a Kubernetes Service giving the service name as in-cluster DNS, and a NetworkPolicy admitting ingress only from that agent's pod. No egress beyond what the operator allows.
- Non-root, no privileged, no host mounts or host network, ephemeral storage (`emptyDir`), CPU and memory limits from account defaults.
- Created on provision and drift-corrected on the existing reconcile pass; removed when the service is removed from the agent or the agent is deleted. No new controller or per-task API.
- Connection env vars injected into the agent Deployment: `<SERVICE>_HOST` and `<SERVICE>_PORT` for every service, plus `DATABASE_URL` for Postgres and `REDIS_URL` for Redis. Credentials are generated per environment and are never the agent's real credentials.
- A service whose pod is not ready is reported in agent status so that verification can skip with a reason.
- An admin action resets an agent's services (restart, clearing ephemeral data).

**Acceptance Criteria**:
- [ ] Provisioning an agent with `postgres` and `redis` services creates a Deployment (or Pod), a Service and a NetworkPolicy for each, and the agent Deployment carries the documented env vars.
- [ ] A manifest test asserts no service pod sets privileged, host network, host path volumes, or runs as root.
- [ ] The NetworkPolicy admits ingress from the owning agent's pod and from no other pod (asserted on the rendered policy).
- [ ] Removing a service from an agent deletes its workload, Service and NetworkPolicy on the next reconcile.
- [ ] Deleting an agent deletes all of its service resources.
- [ ] Editing a service's configuration is drift-corrected by reconcile without restarting the agent unless env vars changed.
- [ ] The reset action restarts the service pods and the data is gone afterwards.

**Technical Considerations**: The provisioner already creates Deployments, PVCs and ServiceAccounts, applies per-agent NetworkPolicy and CPU limits, and reconciles drift, so services extend those paths rather than adding a component. The admin holds Kubernetes write access already, so no new permission is introduced. Long-lived services mean data accumulates across tasks and concurrent tasks share one instance; the verification step must create a task-scoped database or schema and drop it afterwards, and ephemeral storage plus the reset action bound the damage. An agent working across several repos gets the same services for all of them in this phase.

**Source Map**:
- `app-vitals/agent`: `admin/src/agent-provisioner.ts` — provision, reconcile, delete paths
- `app-vitals/agent`: `admin/src/agent-manifest.ts` — agent Deployment env injection and new service manifests
- `app-vitals/agent`: `admin/src/agent-provisioner.ts` — existing NetworkPolicy and resource-limit handling

**Testing Strategy**: Layer: unit for manifest rendering (pure functions) and integration for provision, reconcile and delete against a Kubernetes client double; one smoke test on a real cluster in the preview or canary flow where available.

---

### Feature 4: Dev-task and patch verification against live services

**Priority**: High
**Description**: Dev-task and patch use the agent's services during verification, run integration checks against them, and record the outcome in the existing `VerificationCheck` ledger.

**User Stories**:
- As an engineer reviewing an agent's PR, I want evidence that integration tests ran against a real database so that I trust the PR before CI finishes.
- As an account admin, I want skipped or failed environment checks visible in verification stats so that I can see where agent environments need work.

**Requirements**:
- A pre-ship sub-step in dev-task Step 8 (and the patch equivalent) detects the injected service env vars, waits for readiness within a bounded timeout, and runs the repo's integration layer against them.
- The step creates a task-scoped database or schema name and drops it when it finishes, so tasks do not see one another's data.
- Outcomes are recorded to `/verification-checks` with a new check name for the environment run, using the existing status values (`ran_passed`, `ran_failed`, `skipped`, `timed_out`) and the existing closed `reasonCategory` set: `not_configured` when the agent has no services or the repo has no integration layer, `missing_dependency` when a configured service is not ready or unreachable, `check_timeout` when the run exceeds its budget, and `missing_secret` when a required credential is absent. A `ran_failed` row never carries a reason category.
- The reason category set is extended only if a real case does not fit these. Any extension is made in one change across the task-store schema and OpenAPI enum, the admin type and label maps, and the plugin references that list the set (`pre-ship-checks.md`, `patch/lane-shared.md`).
- Fail soft: skips, failures and timeouts never block shipping a PR, consistent with Step 8's rule that CI is the arbiter.
- The admin verification views show the new check alongside the existing ones.

**Acceptance Criteria**:
- [ ] On an agent with a ready Postgres service, the step runs the integration layer with `DATABASE_URL` pointing at a task-scoped database and records `ran_passed` or `ran_failed` accordingly.
- [ ] On an agent with no services configured, the step records `skipped` with `reasonCategory: not_configured` and the task continues.
- [ ] A service that is not ready within the timeout records `skipped` with `missing_dependency` (or `timed_out` with `check_timeout` when the run itself exceeds its budget) and does not block Step 9.
- [ ] A `ran_failed` environment check is recorded without a reason category (the server rejects the combination, and a test pins it).
- [ ] The task-scoped database is dropped at the end of the step, including when tests fail.
- [ ] The new check name appears in the admin verification cards and rollups.
- [ ] A content test pins the new step text in `dev-task.md` and its reference (`pre-ship-checks.md`), as existing references are pinned.

**Technical Considerations**: `VerificationCheck` already carries the four status values and the admin renders them (`admin-ui-verification-cards.ts`); the new check reuses that model and adds no parallel ledger. Skip reasons reuse the existing closed `reasonCategory` set (`check_timeout | install_timeout | resource_limit | missing_tool | missing_secret | missing_dependency | not_configured | learned_skip`, documented in `docs/task-store-pr-tracking.md`; the schema comment already gives `missing_dependency` as "no local DB or external service reachable"). Because the set is closed and enforced server-side, any new category touches the task-store schema and OpenAPI, the admin types and labels, and the plugin references together. This feature is blocked on the platform release carrying Features 1–3 because it depends on the injected env vars and agent status.

**Source Map**:
- `app-vitals/shipwright`: `plugins/shipwright/commands/dev-task.md` — Step 8 addition
- `app-vitals/shipwright`: `plugins/shipwright/references/dev-task/pre-ship-checks.md` — mechanics for the new sub-step
- `app-vitals/shipwright`: `admin/src/coding/verification-checks.ts` — ledger access
- `app-vitals/shipwright`: `admin/src/coding/admin-ui-verification-cards.ts` — display of the new check
- `app-vitals/shipwright`: `plugins/shipwright/commands/patch.md` — patch counterpart
- `app-vitals/shipwright`: `docs/task-store-pr-tracking.md` — reason category documentation

**Testing Strategy**: Layer: unit for the check-recording and skip-reason logic and content tests for the command and reference text; the end-to-end behaviour is verified by the phase success criteria on a real agent.

---

### Feature 5: Make mise an on-demand tool and keep caches

**Priority**: Medium
**Revised**: 2026-12-14. The first version removed mise from the agent image; it now stays as an optional tool.
**Description**: Databases and caches come from per-agent services, and runtimes needed at startup come from the agent image. mise stays in the base image for repos that pin versions and for one-off tools, but the platform no longer installs anything with it at startup. Downloads and installs stay on the persistent volume.

**User Stories**:
- As an account admin, I want agents to start fast and reproducibly so that boot does not depend on network installs.
- As a developer, I want a repo's pinned tool versions to be honoured, and nothing to be downloaded again after a restart.

**Requirements**:
- Cache and data directories are set on the persistent volume by their own startup step, independent of mise, including tools that default to the home directory.
- Startup does not run `mise install` and no `mise.toml` is seeded. Existing files and installed tools are left untouched.
- mise stays in the image with its data directory, shims and shell activation; a declared tool that is missing is installed on demand, never silently absent.
- The startup probe budget is reduced.

**Acceptance Criteria**:
- [ ] After a restart, a repeated dependency install and an installed mise tool are served from the volume.
- [ ] Agent startup does not run `mise install` and the startup probe budget is reduced.
- [ ] A tool declared in a `mise.toml` can be installed and used without any platform change.
- [ ] Runtime guidance says where tools come from and when to use mise.

**Technical Considerations**: the cache directories are currently set inside the startup mise step (`runMiseStartup`), so they must be split out before the boot install is removed. Content baked into the image must stay visible.

**Source Map**:
- `app-vitals/agent`: `admin/src/agent-manifest.ts` — startupProbe and read-only rootfs notes
- `app-vitals/agent`: `runtime/setup.integration.test.ts` — mise seeding tests
- `app-vitals/agent`: `runtime/Dockerfile` — mise and base tools
- `app-vitals/shipwright`: `agent/Dockerfile` — derived image layers
- `app-vitals/shipwright`: `docs/` — agent runtime documentation

**Testing Strategy**: Layer: unit for setup and manifest changes (existing tests updated); the audit itself is a document, not code.

---

## Technical Constraints

- Agents run as Kubernetes pods and no Docker daemon is reachable; nothing in this work may require one, and agents must not be able to pull or run arbitrary images.
- Every image that runs (agent image and service images) is pinned by digest and comes from an allowlisted registry.
- Pull credentials are held by the platform and never reach agent environments, API responses or logs.
- Changes to models and the provisioner ship from `app-vitals/agent` as a platform release that Shipwright consumes by version pin (`@app-vitals/agent-admin`); Shipwright-repo work depends on that release.
- With no image assigned and no services configured, existing agents and deployments behave exactly as before.
- Features must remain usable by self-hosters: nothing may depend on Shipwright-managed infrastructure.

## Scope

**In Scope**:
- Account agent images, registry allowlist and pull credentials (GHCR and Docker Hub), per-agent image assignment
- Account service allowlist and compose-style per-agent services with save-time validation
- Long-lived per-agent service pods with NetworkPolicy, limits and reconcile
- Dev-task and patch verification against those services, recorded in `VerificationCheck`
- mise on demand instead of at startup, with caches kept on the persistent volume

**Out of Scope** (later phases; expect rework as phase 1 teaches us things):
- Repo-level service detection and parsing of `docker-compose.yml` or GHA `services:`, and repo-to-service mapping
- Integration with `environments-scan` and `environments-fix`, and verification-stat-driven readiness guidance
- Reworking preview environments onto a shared environment definition
- ECR and Google Artifact Registry support, and Shipwright-side image building
- Per-task environments, warm pools, and apps that only run as built containers
- Exposing environments over the internet for manual testing

## Priorities & Sequence

Features 1, 2 and 3 are the platform track in `app-vitals/agent` and land first. Feature 2 needs the registration and digest-resolution code from Feature 1. Feature 3 needs Features 1 and 2. Feature 4 is the Shipwright track and is blocked on the platform release containing Features 1–3. Feature 5 comes last and is gated on Feature 1. The first phase ends when Features 1–4 work together on a real agent.

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| Feature 1: Account agent images | integration | Database, registry resolution double and Kubernetes client double; manifest parity is unit |
| Feature 2: Service allowlist and per-agent services | unit / integration | Validator is pure; allowlist registration touches the database |
| Feature 3: Per-agent service pods | unit / integration | Manifest rendering is pure; provision and reconcile use a Kubernetes client double |
| Feature 4: Verification against live services | unit | Check-recording logic and content tests; end-to-end proven by phase criteria |
| Feature 5: mise on demand | unit / integration | Setup, cache directory and manifest tests |

## Resolved Decisions

- **Phase 1 scope**: The app under test runs in the agent pod; services run as sibling pods. Apps that only run as built containers are out. — Rationale: covers most web and API repos and avoids in-cluster image builds.
- **Image source**: Pointers to images built from the platform agent image, from allowlisted registries, with platform-held pull credentials; no Shipwright-side building. GHCR and Docker Hub first, ECR and GCP later. — Rationale: building needs an in-cluster builder with its own security design; people already build and push images.
- **Image granularity**: Images are account-level and assigned per agent; services are configured per agent. Repo-level logic is deferred. — Rationale: simplest model; the provisioner accepts a services list from any source, so repo-level requests can be layered on later.
- **Allowlist**: Starts empty, with one-click suggestions and add-from-error. — Rationale: nothing is approved silently, and adding an image stays easy.
- **Provisioning**: Extend the existing admin Kubernetes provisioner and reconcile loop; no new controller or service account. — Rationale: it already holds the permissions and the drift-correction loop.
- **Service lifetime**: Long-lived per agent, provisioned with the agent, on ephemeral storage. Per-task environments are not built. — Rationale: no per-task boot cost or teardown machinery; data hygiene handled by task-scoped databases, ephemeral storage and a reset action.
- **Input format**: A compose-style `services:` block, validated at save, with unsafe keys failing closed. — Rationale: matches what people already write and keeps the data shape ready for repo-level parsing later.
- **Image resolution order**: Agent assignment, then the `SHIPWRIGHT_AGENT_IMAGES` specialty map, then the default image. — Rationale: existing deployments keep working unchanged; this deliberately reverses the earlier rule that image names are purely deploy config.
- **mise**: Kept in the base image as an on-demand tool; not used to assemble the runtime at startup (revised 2026-12-14). — Rationale: developers expect pinned versions to be honoured; images and services cover what every run needs.
- **Image scanning**: Deferred. Each image and allowlist entry carries a `scanStatus` and a scanner interface exists; no scanner is built in phase 1. — Rationale: nothing in the admin service can scan an image today, and a real scanner needs its own in-cluster job and security design.
- **Derived-image check**: Not done in phase 1. — Rationale: a label proves nothing against a malicious image, the real controls are the registry allowlist and digest pinning, and baking a label touches the base-image contract and needs paired consumer tasks.
- **Permissions and isolation**: The provisioner Role gains namespace-scoped `services` and `networkpolicies`; each service gets an ingress-only policy admitting its agent, and tenant agents also get an egress policy to their own services. — Rationale: the existing Role and client cover only deployments, secrets, PVCs and ServiceAccounts; NetworkPolicies combine additively so tenant restrictions are not weakened.
- **Preview rework**: Deferred to a later phase. — Rationale: preview serves human testers over the internet and is a different audience; it can adopt the shared definition once proven.
- **Skip reasons**: Reuse the existing `reasonCategory` set (`not_configured`, `missing_dependency`, `check_timeout`, `missing_secret`); extend it only for a case that does not fit. — Rationale: the set is closed and server-enforced, and the existing categories already cover service-not-ready.
- **Roadmap**: Phases and the decisions behind them are kept in `ROADMAP.md` in this directory; later phases are provisional. — Rationale: phase 1 will teach us things, and the plan should be reworked rather than defended.
- **Delivery shape**: Platform track first, Shipwright track blocked on the platform release; the whole is phased and later phases are provisional. — Rationale: the provisioner and models live in `app-vitals/agent`, consumed by version pin.

## Success Criteria

An account admin registers an agent image and approves Postgres and Redis, assigns the image and a compose-style services block to an agent, and the agent's provisioner creates the services in-cluster. That agent runs dev-task on a repo with an integration layer, connects to Postgres and Redis over the injected env vars, and the run appears as a `VerificationCheck` in the admin verification views with a real pass or fail. No image outside the allowlist is ever pulled, no service is reachable from anything but its owning agent, pull credentials appear nowhere an agent can read, and agents with no image or services assigned behave exactly as they did before. mise stays available on demand and startup no longer installs tools with it.
