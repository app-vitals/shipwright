# Agent Verification Environments — Roadmap

Companion to `PRODUCT-SPEC.md` (spec 1). The spec is the contract for phase 1. This file records the whole path, the decisions behind it, and what is expected to change. **Only phase 1 is committed.** Later phases are provisional and are expected to be reworked as phase 1 teaches us things.

## Direction

Give every account a standardised, managed agent environment, and help teams get their agent development environment into a good place. The input format should be what people already know: GitHub Actions `services:`, docker and docker compose. The loop closes through the environments patrol and verification stats, so readiness is measured and guided, not guessed.

Today agents verify with lint, typecheck and unit tests, on runtimes installed per agent by mise, with no real database or cache to test against. Agents run as Kubernetes pods with no Docker daemon, and must not be able to pull and run arbitrary images.

## Phases

| Phase | Status | Outcome |
|-------|--------|---------|
| 1. Account images, service allowlist, per-agent services, verification | Committed (see spec) | An agent runs dev-task against real Postgres and Redis and the run is recorded as a `VerificationCheck` |
| 2. Repo-level environments and readiness | Provisional | Repos describe their services in the formats people already use; the environments patrol scores and fixes them; verification stats guide readiness |
| 3. Registries and images, broadened | Provisional | ECR and Google Artifact Registry, and optionally Shipwright-side image building |
| 4. Preview rework | Provisional | Preview environments and agent environments share one definition, differing only in audience and ingress |
| 5. Finer-grained lifetime | Provisional, only if phase 1 shows the need | Per-task environments, warm pools, built-container apps |

### Phase 1 (committed)

Platform track in `app-vitals/agent`, then Shipwright track in `app-vitals/shipwright`, blocked on the platform release.

1. Account agent images: registries, digest resolution, per-agent assignment, `resolveImage` order (agent image, specialty map, default).
2. Service allowlist and compose-style per-agent services, validated at save, unsafe keys failing closed.
3. Per-agent service pods: workload, Service, NetworkPolicy, ephemeral storage, limits, reconcile, env var injection.
4. Dev-task and patch verification against the services, recorded in `VerificationCheck` using existing reason categories.
5. Use mise on demand, not at startup: it stays in the base image, and caches stay on the persistent volume.

### Phase 2 (provisional): repo-level environments and readiness

- Parse a repo's `docker-compose.yml` and GitHub Actions `services:` into the same compose-shaped structure phase 1 stores per agent, and resolve it against the account allowlist. Precedence between a repo's request and an agent's configuration is decided then; the leading option is that the repo's request wins when present, restricted to the allowlist, with the agent's list as fallback.
- Extract the existing preview-environment detector (`detectPreviewEnvironment` in `plugins/shipwright/scripts/readiness-detectors.ts`) into a shared utility and reuse it.
- Extend `environments-scan` and `environments-fix`: score whether a repo's needs are covered by its agent's image and services, and propose fixes (an allowlist addition, an image bump, a services block) for human approval. Never invent configuration silently.
- Use verification stats (skip rates and reason categories for the environment check) to point at where agent environments need work.
- Optional `.shipwright/environment.yml` override, following the existing `.shipwright/` convention. Reconcile the environments waiver file location (`docs/patrols/environments-waivers.json`) with that convention at the same time.

### Phase 3 (provisional): registries and images

- Amazon ECR and Google Artifact Registry, preferring workload identity or IAM roles over long-lived keys.
- Docker Hub rate limits: authenticated pulls at minimum, a pull-through cache or mirror if needed.
- Shipwright-side image building from a declared package list, only with an in-cluster builder that has its own isolation and secrets design.
- Image vulnerability scanning at registration through the scanner interface phase 1 leaves in place (for example an in-cluster job), and a platform label enabling a derived-from-platform-image check.

### Phase 4 (provisional): preview rework

- One environment definition, two front ends: agent verification (in-cluster only, no ingress) and human preview (same definition plus ingress and a tunnel behind the password gate).
- Rename the concept so "preview environment" is not overloaded: today it means a throwaway kind cluster of Shipwright's own stack, described in `docs/preview-environment.md`.

### Phase 5 (provisional): lifetime

Revisit only if phase 1 shows long-lived services causing data contamination or concurrency trouble: per-task environments with a TTL reaper, warm pools, apps that only run as built containers.

## Decisions

Decided in the planning conversation. Phase-1 decisions are repeated in the spec's Resolved Decisions.

| Decision | Choice | Why |
|----------|--------|-----|
| Phase 1 scope | App runs in the agent pod, services run as sibling pods; built-container apps out | Covers most web and API repos, avoids in-cluster image builds |
| Docker | Not used. Services start through the Kubernetes API; compose is only ever a parsed input format | No Docker daemon is reachable and none should be added |
| Image source | Pointers to images built from the platform agent image, from allowlisted registries, platform-held pull credentials, resolved to digests | Building needs a builder with its own security design; people already build and push images |
| Image granularity | Account-level images assigned per agent; services per agent; no repo logic yet | Simplest model that leaves room for repo-level requests later |
| Allowlist | Starts empty; one-click suggestions; add-from-error | Nothing approved silently; adding stays easy |
| Provisioning | Extend the existing admin Kubernetes provisioner and reconcile loop | Already holds the permissions and drift correction; no new component |
| Service lifetime | Long-lived per agent, ephemeral storage, reset action, task-scoped databases | No per-task boot or teardown machinery |
| Input format | Compose-style `services:` block with unsafe keys failing closed | Familiar to users and the same shape a repo parser would produce later |
| Image resolution | Agent assignment, then the specialty map, then default | Existing deployments unchanged; deliberately reverses the earlier "image names are deploy config" rule |
| mise | Keep as an on-demand tool; startup no longer installs tools with it | Agents that depend on per-repo `mise.toml` keep working, and account images carry the toolchain |
| Skip reasons | Reuse the existing `reasonCategory` set; extend only for a case that does not fit | The set is closed and server-enforced and already covers service-not-ready |
| Image scanning and derivation check | Deferred to phase 3; phase 1 stores `scanStatus` and has a scanner interface | Nothing in the admin can scan today; a label proves nothing against a malicious image |
| Isolation | Namespace-scoped `services` and `networkpolicies` permissions; ingress-only policy per service; egress policy to own services for tenant agents only | Existing permissions do not cover services; policies combine additively |
| Preview rework | Later phase | Different audience (humans over the internet); adopt the shared definition once proven |

## Security model

- No agent can name an image. Agents see service names and connection env vars only.
- Every running image, agent and service, is pinned by digest and comes from an allowlisted registry.
- Pull credentials are platform-held, read-only, and never reach agent environments, API responses or logs.
- Service pods run non-root, not privileged, with no host mounts or host network, behind a NetworkPolicy admitting only the owning agent.
- Unsafe compose keys (`build`, host `volumes`, `privileged`, `network_mode`, `cap_add`, `devices`) fail closed with a named reason.
- Service credentials are generated per environment and are never the agent's real credentials.
- Egress policy remains an operator deployment concern.

## Known risks and open items

- **Cross-repo release chain.** The provisioner and data models live in `app-vitals/agent` and reach Shipwright by package version pin, so phase 1's Shipwright track waits on a platform release. Plan the platform tasks first and make Shipwright consumers depend on them.
- **Shared long-lived services.** Concurrent tasks on one agent share one Postgres. The verification step must use task-scoped databases or schemas; revisit in phase 5 if that proves insufficient.
- **One services list per agent.** An agent working across several repos gets the same services for all of them until repo-level selection arrives in phase 2.
- **mise at startup.** Settled 2026-12-14: mise stays as an on-demand tool, so agents' per-repo `mise.toml` files keep working.
- **Agent-owned config vs repo files.** Two places to configure services for a while (agent config and the repo's compose file); phase 2 resolves this.
