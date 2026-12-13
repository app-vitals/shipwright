# Plan: agent-environments

Spec: [`PRODUCT-SPEC.md`](./PRODUCT-SPEC.md) (spec 1). Roadmap and decision history: [`ROADMAP.md`](./ROADMAP.md).
Task id stem: `agent-environments-N.M`. Home repo: `app-vitals/shipwright`. Task repos: `app-vitals/agent` (platform), `app-vitals/shipwright`, and, for the mise-removal consumer pairing only, `app-vitals/specialists` and `app-vitals/vitals-os`.

## Pass 1 — 2026-12-12 — specs 1

### Design

Approach: the platform repo (`app-vitals/agent`) gains account images, an allowlist and per-agent services, and its provisioner creates and reconciles service pods next to each agent. Shipwright gains a pre-ship check that uses them. Everything reuses existing paths: `resolveImage`, the provisioner's reconcile loop, the agent manifest, the free-form `checkName` on `/verification-checks`, and the closed `reasonCategory` set.

**Business logic**
- `resolveImage` order becomes agent-assigned account image, then the `SHIPWRIGHT_AGENT_IMAGES` specialty map, then the default. Agents with nothing assigned render byte-for-byte as before (parity test).
- Images run by digest. Registry credentials are platform-held, stored encrypted, turned into a per-agent pull Secret by the provisioner, and never rendered into manifests, env, API responses or logs.
- A services block is compose-style YAML (`js-yaml`), validated at save: supported keys `image`, `environment`, `ports`, `command`, `healthcheck`; `build`, host `volumes`, `privileged`, `network_mode`, `cap_add`, `devices` and unknown keys fail closed. Each image must be on the account allowlist and runs at the approved digest.
- Per-agent service pods: a Deployment, Service and ingress-only NetworkPolicy per service; non-root, no privileged, no host mounts, `emptyDir`, limits. Tenant agents (the `shipwright.dev/tenant` label) also get an egress policy to their own services. Non-tenant agents get no Egress-typed policy, since one would cut all their other egress. NetworkPolicies combine additively, so the chart's tenant policy is not weakened.
- Env vars injected from a per-agent Secret: `<SERVICE>_HOST` and `<SERVICE>_PORT` for every service, `DATABASE_URL` for Postgres and `REDIS_URL` for Redis.

**Views/UX**: admin pages for registries and images (digest, entered tag, base-version drift flag, `scanStatus` shown as "not scanned"), the service allowlist (one-step add, one-click suggestions that approve nothing, add-from-error), the per-agent services field and image selector, service readiness and a reset action.

**APIs**: additive admin API routes and OpenAPI entries (registries, images, assignment, allowlist, suggestions, agent services, readiness, reset); `lib/admin-types.ts` regenerated. A new exported interface carries the Service and NetworkPolicy client methods so `KubernetesClient` itself gains no required member.

**DB**: additive Prisma migrations only: registry, image and allowlist tables, a nullable `Agent.imageId` and a nullable `Agent.services`. `scanStatus` defaults to `not_scanned`; a small scanner interface exists but no scanner is built.

**Shipwright**: `environment-integration` check in dev-task Step 8 and patch. It waits for service readiness within a bound, creates a task-scoped database or schema, runs the integration layer, and always drops it. Outcomes use the existing statuses and reason categories (`not_configured`, `missing_dependency`, `check_timeout`, `missing_secret`); `ran_failed` carries none. Fail soft. No task-store schema change.

**Permissions**: the provisioner Role (`charts/agent-platform/templates/_agent.tpl`) today covers deployments, secrets, PVCs and ServiceAccounts only, and `KubernetesClient` has no Service or NetworkPolicy methods. This plan adds namespace-scoped `services` and `networkpolicies` to the Role and client (task 3.1). This corrects the earlier assumption that no new permission was needed.

### Tasks

| Id | Repo | Title | Depends on | HITL | Complexity | Model |
|----|------|-------|-----------|------|-----------|-------|
| 1.1 | agent | feat: add account registry and image models | — | | 4 | sonnet |
| 1.2 | agent | feat: add registry client resolving image digests for GHCR and Docker Hub | — | | 3 | sonnet |
| 1.3 | agent | feat: add registries, images and agent-assignment API | 1.1, 1.2 | | 4 | sonnet |
| 1.4 | agent | feat: provisioner runs the assigned account image by digest with pull secrets | 1.1 | | 4 | sonnet |
| 1.5 | agent | feat: add admin UI for registries, images and agent image assignment | 1.3 | | 4 | sonnet |
| 2.1 | agent | feat: add service allowlist model and agent services column | 1.1 | | 3 | sonnet |
| 2.2 | agent | feat: add compose-style services validator | — | | 3 | sonnet |
| 2.3 | agent | feat: add allowlist and agent services API with save-time validation | 1.2, 2.1, 2.2 | | 4 | sonnet |
| 2.4 | agent | feat: add admin UI for the service allowlist and per-agent services | 2.3 | | 4 | sonnet |
| 3.1 | agent | feat: add Kubernetes client Service and NetworkPolicy methods and chart permissions | — | | 3 | sonnet |
| 3.2 | agent | feat: render service pod manifests with isolation policies | 2.2 | | 4 | sonnet |
| 3.3 | agent | feat: provisioner creates, reconciles and deletes service pods and injects env vars | 1.4, 2.1, 3.1, 3.2 | | 5 | opus |
| 3.4 | agent | feat: add service readiness to agent status with reset action and UI | 3.3, 2.4 | | 3 | sonnet |
| 4.1 | shipwright | chore: adopt the platform release with account images and services | 3.4@released, 1.5@released | | 2 | haiku |
| 4.2 | shipwright | feat: add environment-integration pre-ship check to dev-task | 4.1 | | 3 | sonnet |
| 4.3 | shipwright | feat: add environment-integration check to patch | 4.2 | | 3 | sonnet |
| 4.4 | shipwright | docs: add agent environments guide and reason-code mapping | 4.2 | | 2 | haiku |
| 4.5 | shipwright | chore: enable and verify agent environments on a pilot agent | 4.3, 6.2 | ⚠ HITL | 2 | haiku |
| 5.1 | shipwright | chore: move existing agents onto account images carrying their runtimes | 4.5 | ⚠ HITL | 2 | haiku |
| 5.2 | agent | feat!: remove mise from agent startup, the base image and the startup probe budget | 5.1 | | 5 | opus |
| 5.3 | shipwright | chore: adopt the mise-free platform release and drop the mise smoke checks | 5.2@released | | 2 | haiku |
| 5.4 | specialists | chore: adopt the mise-free agent base tag | 5.2@released | | 1 | haiku |
| 5.5 | vitals-os | chore: drop mise from image-parity smoke and provide helm without mise | 5.2@released | | 2 | haiku |

### Dependency map

```
[START]
  ├─ 1.1 models ──┬─ 1.3 API ── 1.5 UI ───────────────────────────────┐
  │               ├─ 1.4 provisioner image ─────────────┐             │
  │               └─ 2.1 allowlist model ─┐             │             │
  ├─ 1.2 registry client ─────────────────┤             │             │
  ├─ 2.2 validator ───┬─ 2.3 API ── 2.4 UI ───────┐     │             │
  │                   └─ 3.2 manifests ───────────┼─ 3.3 provisioner ─ 3.4 readiness+reset
  └─ 3.1 client + Role ───────────────────────────┘                    │
                                                                       ▼
                         4.1 adopt (3.4@released, 1.5@released) ── 4.2 dev-task ── 4.3 patch ── 4.5 pilot (HITL) ── 5.1 fleet (HITL) ── 5.2 remove mise
                                                                          └─ 4.4 docs                                                     ├─ 5.3 shipwright (@released)
                                                                                                                                          ├─ 5.4 specialists (@released)
                                                                                                                                          └─ 5.5 vitals-os (@released)
```

`@released` edges were verified: tasks in `app-vitals/agent` reach `releasedAt` (for example the most recent stamped task released 2026-11-28), and the requester confirmed the flag works for agents.

### Breaking change safety

- Everything in the platform track is additive: new tables and nullable columns (squawk-clean), new routes (non-breaking OpenAPI), new exported modules and a new client interface (additive for `break-check`). No pairing is required by the breaking-change gate for tasks 1.1–3.4; the Shipwright adopt task 4.1 still depends on them with `@released`.
- Task 3.1 deliberately puts the Service and NetworkPolicy methods on a new exported interface so `KubernetesClient` gains no required member that consumers' test doubles would have to implement.
- Task 5.2 is the one breaking change (the mise binary, the seeded `mise.toml` and the startup behaviour are part of the base-image contract). It is paired with consumer tasks that each bump the pin and drop their mise expectations in the same PR: 5.3 (shipwright, consumer branch `chore/platform-release`), 5.4 (specialists, `chore/agent-base-tag`), and 5.5 (vitals-os, which the lookup does not list but whose `image-parity.ts` smoke list names mise). The PR needs a `feat!:` title and a `BREAKING CHANGE:` footer. It is gated on 5.1, the human fleet migration.
- All tasks: Safe to deploy standalone: yes, except 5.2, which must not merge before 5.1 is complete.

### Mise audit (Feature 5)

Run during this planning pass over the shipwright, agent, specialists and vitals-os checkouts.

| Where | Dependency | Disposition |
|-------|------------|-------------|
| `agent/runtime/Dockerfile` | installs the mise binary, comments name it as required by git and curl setup | removed in 5.2 |
| `agent/runtime/workspace/mise.toml.template` and `ensureAgentHome` (and `runtime/setup.integration.test.ts`) | seeds `workspace/mise.toml`, creates the mise directory | removed in 5.2 |
| `agent/admin/src/agent-manifest.ts` | startup runs `mise install`; startup probe sized for it (~180s); read-only rootfs note names mise | probe reduced in 5.2 |
| `shipwright/.github/workflows/release.yml` and `release.content.test.ts` | release smoke asserts `mise claude gh node bun` | updated in 5.3 |
| `shipwright/site/src/data/config-vars.ts` and docs | mise data directory and cache variables, workspace guidance | updated in 5.3 |
| `shipwright` dev-task fingerprints and readiness detectors | read a target repo's own `mise.toml` / `.tool-versions` | unchanged: they describe target repos, not the agent runtime |
| `specialists/image/Dockerfile` | comment lists mise among platform-base tools; `plugins/chief-of-staff` persona backup lists `mise.toml` | comment updated in 5.4; backup list is a file name, unaffected |
| `vitals-os/scripts/image/image-parity.ts` | `smokeBinaries` includes `mise` for the coding and specialists lanes | updated in 5.5 |
| `vitals-os/Dockerfile` | installs the mise CLI, tools installed at runtime on the PVC | removed in 5.5 |
| `vitals-os/mise.toml` and the helm unit tests | repo-local mise config supplies helm for the arc-warm-node and platform-warm-node tests | helm must come from the account image: part of 5.1 and 5.5 |
| each agent's PVC (`workspace/mise.toml`, installed tools) | not visible from the repos | human check in 5.1 |

The only fleet-level unknown is what individual agents have installed on their PVCs, which is why 5.1 is a human step and 5.2 depends on it.

### Not carried

- Spec Feature 1's "image must derive from the platform image" check and the "existing vulnerability scan tooling" at registration: both deferred (see the roadmap, phase 3) after the requester accepted that a label proves nothing against a malicious image and nothing in the admin service can scan an image today.
- Spec Success Criteria "mise is removed once the audit is clear": carried by 5.1 → 5.2; the audit itself is the section above.
- `task ci` passing is enforced by each repo's merge gate and is not repeated as an acceptance criterion on every task.

### Decision log (interactive pass)

- Provisioner permissions: namespace-scoped `services` and `networkpolicies` added to the Role — approved by the requester.
- Derived-image check: dropped from phase 1 — approved.
- Tenant agents get an egress policy to their own services; non-tenant agents get none — approved.
- Image scanning: deferred behind a `scanStatus` field and scanner interface — approved.
- Reason codes: reuse the existing set; no new category — from the planning conversation.
- Consumer pairing for the mise removal includes vitals-os although the downstream lookup lists only shipwright and specialists — planner's addition from the audit.

## Pass 2 — 2026-12-12 — specs none (defects found running the pilot, task 4.5)

### Design

Approach: one platform fix makes service pods work from the running admin, then Shipwright picks up the release through the standard bump workflow. No new flag: service pods are on wherever Kubernetes provisioning is on.

Found while running task 4.5 (tasks 3.x were deployed, but no service pod could be created):

- `buildProvisioner` never passes `serviceEnvironment`, and no `ServiceCredentialGenerator` implementation exists.
- `managedReconcileTargets`, the other reconcile and provision call sites omit the agent's stored `services`; saving a services block does not reconcile.
- A service with no `ports` renders a ClusterIP Service with no ports, which Kubernetes rejects.
- Under the pod's read-only root and non-root uid, `postgres:16` exits at startup (data and socket directories are read-only) and `redis:7` refuses writes after its first failed snapshot. Both ran normally with writable directories. Checked locally with Docker.

**Business logic**
- A cryptographically random, URL-safe credential generator; `buildProvisioner` passes `serviceEnvironment` with the same Kubernetes client used for Deployments. An optional client injection point makes the boot wiring testable (additive).
- Stored services are converted to the normalized list and carried on every provision and full reconcile path; null becomes an empty list so clearing removes pods.
- Saving a services block reconciles that agent immediately; a failure returns a warning, as the specialty change does.
- A service with no ports gets 5432 (postgres) or 6379 (redis); any other portless service gets a headless Service.
- Postgres and Redis get `emptyDir` mounts for their data (and Postgres socket) directories; non-root and read-only root stay.

**DB / Views**: no schema or UI changes.

### Tasks

| Id | Repo | Title | Depends on | HITL | Complexity | Model |
|----|------|-------|-----------|------|-----------|-------|
| 6.1 | agent | fix: create agent service pods from the running admin | — | | 4 | sonnet |
| 6.2 | shipwright | chore: wait for the fixed @app-vitals/agent release in shipwright | 6.1@released | | 1 | haiku |

Task 4.5 now also depends on 6.2 (its Depends on column lists `4.3, 6.2`).

### Dependency map

```
[PRIOR PASS]
  └─ 4.3 (deployed) ──────────────┐
[START]                           ├─ 4.5 pilot (HITL)
  └─ 6.1 fix ─@released─ 6.2 release gate ─┘
```

### Breaking change safety

Additive only (optional parameter, new implementation, rendering fixes). No renames, removals or constraints. Both tasks are safe to deploy standalone. 6.1 keeps the wiring and the manifest fixes in one PR so that wiring never ships while the pods cannot start.

### Decision log

- Saving a services block applies immediately and may restart the agent mid-task — chosen by the requester over waiting for the next deploy or sync.
- No feature flag — approved with the task list.

### Amendment to Pass 2

Task 6.2 (the release gate) is cancelled. Task 4.5 depends on `agent-environments-6.1@released` instead: the Shipwright version bump is automatic, and the person running the pilot checks that it has rolled out.

## Pass 3 — 2026-12-12 — specs none (more defects found running the pilot, task 4.5)

### Design

Two small independent fixes.

- The `environment-integration` check creates and drops its task database with `psql`, which standard agents do not have, so it can only record `create_failed`. The check's helper script gains create and drop commands that use Bun's built-in SQL client; dev-task and patch call them.
- A `postgres` service with no `PGDATA` crash-loops: the image cannot change permissions on the root of its `emptyDir` mount. The platform sets `PGDATA` to a subdirectory when the services block does not. The pilot works around this by setting it.

No DB schema, API or UI changes.

### Tasks

| Id | Repo | Title | Depends on | HITL | Complexity | Model |
|----|------|-------|-----------|------|-----------|-------|
| 7.1 | shipwright | fix: create the environment check task database without psql | — | | 2 | haiku |
| 7.2 | agent | fix: default PGDATA to a subdirectory for postgres services | — | | 1 | haiku |

Task 4.5 now also depends on `agent-environments-7.1@released`.

### Dependency map

```
[START]
  ├─ 7.1 check without psql ── 4.5 pilot (HITL)
  └─ 7.2 PGDATA default
```

### Breaking change safety

Additive or behaviour fixes only. A services block that already sets `PGDATA` is unchanged. Both tasks are safe to deploy standalone.

### Decision log

- 7.2 does not block the pilot: the pilot's services block already sets `PGDATA` — approved by the requester.

## Pass 4 — 2026-12-13 — specs none (integration check against repos with their own database setup)

### Design

The check creates one empty database and passes it as `DATABASE_URL`. A repo may need other variable names, more than one database and migrations. The plugin stays generic; each repo owns its setup.

- **Plugin:** the contract is "`DATABASE_URL` points at an empty scratch database on a server you may create databases on". The check runs the command the repo documents for that contract (in `CLAUDE.md` or its docs), else the normal integration command. If the tests need variables `DATABASE_URL` does not cover and the repo documents no way, record `skipped` + `not_configured`, not a failure.
- **Each repo:** one script, `test:integration:env`, that derives its sibling databases from `DATABASE_URL`, creates and migrates them, sets its own variable names, runs the integration tests and drops what it created. It also works against a developer's local Postgres. `CLAUDE.md` names it.

No new config format.

### Tasks

| Id | Repo | Title | Depends on | HITL | Complexity | Model |
|----|------|-------|-----------|------|-----------|-------|
| 8.1 | shipwright | fix: run the repo's documented command in the environment integration check | — | | 2 | haiku |
| 8.2 | shipwright | test: add an integration test command that works from DATABASE_URL | — | | 3 | sonnet |
| 8.3 | agent | test: add an integration test command that works from DATABASE_URL | — | | 3 | sonnet |

Task 4.5 now also depends on `8.1@released` and `8.3`.

### Dependency map

```
[START]
  ├─ 8.1 plugin rule ──┬─ 4.5 pilot (HITL)
  ├─ 8.3 agent script ─┘
  └─ 8.2 shipwright script
```

### Breaking change safety

Additive: new scripts and a plugin instruction. All tasks are safe to deploy standalone.

### Decision log

- Repo-specific setup lives in each repo's script and docs, never in the plugin — from the requester.
- A documented script was chosen over a new config file or having the agent read the CI workflow.

## Pass 5 — 2026-12-13 — specs none (CI uses the same integration test script)

### Design

Tasks 8.2 and 8.3 add a `test:integration:env` script per repo but leave CI's own database setup in place, so there would be two copies. Each repo's CI integration tests run through its script instead. Repo-specific only: no plugin change. The script passes extra test arguments through so CI keeps its coverage flags.

### Tasks

| Id | Repo | Title | Depends on | HITL | Complexity | Model |
|----|------|-------|-----------|------|-----------|-------|
| 8.4 | shipwright | ci: run integration tests through the test:integration:env script | 8.2 | | 3 | sonnet |
| 8.5 | agent | ci: run integration tests through the test:integration:env script | 8.3 | | 3 | sonnet |

Task 4.5 does not depend on either.

### Dependency map

```
[PRIOR PASS]
  ├─ 8.2 ── 8.4
  └─ 8.3 ── 8.5
```

### Breaking change safety

CI changes only. Both tasks are safe to deploy standalone.

### Decision log

- Separate follow-up tasks, so the script tasks and the pilot run are not disturbed — approved by the requester.

## Pass 6 — 2026-12-13 — specs none (assigned image not applied, found running the pilot, task 4.5)

### Design

`PATCH /agents/{id}` stores `imageId` but never reconciles the workload, so an assigned or cleared image waits for some other change to the agent. Reconcile when `imageId` changes, the same way account, specialty, services and pod service account changes already do. The provisioner already handles the image and its pull Secret, both set and cleared; only the trigger is missing.

- Add `reconcileAgentAfterImageChange` beside the other helpers in `admin/src/agent-account-assignment.ts`.
- Call it from the PATCH handler in `admin/src/agents-api.ts` only when the stored value changed. A failure is returned as a warning, as for the other fields.
- A PATCH that changes several of these fields reconciles the workload once.

### Tasks

| Id | Repo | Title | Depends on | HITL | Complexity | Model |
|----|------|-------|-----------|------|-----------|-------|
| 9.1 | agent | fix: apply an assigned agent image when it is saved | — | | 3 | sonnet |

Task 4.5 now also depends on `9.1@released`. The release reaches `shipwright` through the automatic version bump.

### Dependency map

```
[START]
  └─ 9.1 reconcile on image change ── 4.5 pilot (HITL)
```

### Breaking change safety

No interface change. Safe to deploy standalone.

### Decision log

- Re-resolving an image's tag still does not restart agents assigned to it: that is a separate, explicit action.
