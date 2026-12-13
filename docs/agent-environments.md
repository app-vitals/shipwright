# Agent environments

Agent environments give each account a managed place for its agents to verify work: account **agent images** that carry runtimes, an account **service allowlist**, and long-lived **per-agent services** (Postgres, Redis and similar) the agent tests against before it opens a PR. Images, the allowlist and service pods are built and provisioned by the platform repo (`app-vitals/agent`) and consumed by Shipwright as a pinned release. The Shipwright side is the `environment-integration` pre-ship check in dev-task Step 8 (`plugins/shipwright/references/dev-task/pre-ship-checks.md`).

Phase 1 is committed. Later phases (repo-level service detection, environments patrol integration, ECR and Google Artifact Registry, preview rework, per-task environments) are provisional and expected to change; the roadmap and its decisions live in `planning/agent-environments/ROADMAP.md`. With no image assigned and no services configured, an agent behaves exactly as before.

## Account images and registries

An account registers agent images: pointers to images built `FROM` the Shipwright agent image, pulled from an allowed registry.

- A registered image records registry, repository, the tag the admin entered and the **digest** the platform resolved at registration. Agents run `repository@sha256:...`, never the tag.
- Allowed registries are an account-level list. Phase 1 supports GitHub Container Registry and Docker Hub. Registering an image from a registry not on the list is rejected and nothing is stored.
- Pull credentials are platform-held, read-only, stored as Kubernetes `imagePullSecrets` and referenced, never exposed in agent env, API responses or logs.
- Whether an image derives from the platform agent image is not checked in phase 1; a wrong image fails its startup probe and shows as an unready agent.
- Each agent has an optional assigned image. Image resolution order: the agent's assigned account image, then the `SHIPWRIGHT_AGENT_IMAGES` specialty map, then the default image. Changing an assignment re-patches only that agent's Deployment on the next reconcile.
- The admin flags images whose platform base version is behind the latest release.

## Service allowlist

Each account keeps an allowlist of service images agents may run. It starts **empty**; nothing is approved silently.

- Adding an entry is one step: enter a reference, the platform resolves and shows the digest, the admin approves.
- Common images (Postgres, Redis, MySQL, MongoDB, RabbitMQ) appear as one-click suggestions that approve nothing until confirmed.
- Each entry carries a `scanStatus` (`not_scanned` in phase 1). A scanner interface exists; no scanner is built yet.
- A save-time error for a non-allowlisted image includes an add-to-allowlist action.
- Services run at the digest recorded on the allowlist entry, whatever tag the agent's block names.

## Per-agent services

An agent's services are a compose-style `services:` map saved on the agent and validated against the allowlist.

```yaml
services:
  postgres:
    image: postgres:16
    environment:
      POSTGRES_DB: app
    ports:
      - "5432"
    healthcheck:
      test: ["CMD-SHELL", "pg_isready"]
  redis:
    image: redis:7
```

| Supported | Rejected at save (fail closed, key named in the error) |
|-----------|---------------------------------------------------------|
| `image`, `environment`, `ports`, `command`, `healthcheck` | `build`, host-path `volumes`, `privileged`, `network_mode`, `cap_add`, `devices`, and any unknown key |

Named volumes are treated as ephemeral storage. Service names become in-cluster DNS names. The shape stays compose-compatible so later phases can produce it from a repo's compose file or GitHub Actions `services:`.

## Injected environment variables

The provisioner injects connection details into the agent Deployment from a per-agent Secret:

| Variable | Set for |
|----------|---------|
| `<SERVICE>_HOST`, `<SERVICE>_PORT` | every service (service name upper-cased) |
| `DATABASE_URL` | a Postgres service |
| `REDIS_URL` | a Redis service |

Credentials are generated per environment and are never the agent's real credentials. They carry secrets, so tooling must not print `DATABASE_URL` or `REDIS_URL` (the `detect` helper reports only whether they are set).

## Task-scoped databases

Services are long-lived and shared by every task an agent runs, so the pre-ship check never uses the shared database directly. It creates a database named `task_<id>` (lower-case, non `[a-z0-9_]` collapsed to `_`, capped at Postgres's 63-character limit with a hash suffix when truncated), points the integration layer's `DATABASE_URL` at it with the query string preserved, and drops it on exit even when tests fail or time out. Ephemeral storage and the admin reset action bound anything left behind.

## Security model

- **No agent-chosen images.** Agents cannot name an image; only account-registered agent images and allowlisted service images run.
- **Digest pinning.** Every image that runs is pinned by digest and comes from an allowed registry.
- **Platform-held pull credentials.** They never reach agent environments, API responses or logs.
- **Isolation.** Each service gets a Kubernetes Service and an ingress-only NetworkPolicy admitting only its owning agent's pod. Tenant agents (label `shipwright.dev/tenant`) also get an egress policy to their own services; non-tenant agents get no Egress-typed policy, since that would cut their other egress.
- **Hardened pods.** Service pods run non-root, unprivileged, with no host mounts or host network, CPU and memory limits from account defaults.
- **Ephemeral storage.** Data lives in `emptyDir`. An admin **reset** restarts an agent's service pods and clears the data.
- **No Docker daemon.** Nothing requires one.

## Verification: `environment-integration`

Dev-task Step 8 records the `environment-integration` check on `/verification-checks`. It detects the injected variables, waits up to 60 s for readiness, creates the task-scoped database, runs the repo's integration layer under a 540 s budget and drops the database. It is fail-soft: no outcome blocks Step 9; CI is the arbiter. The helpers are in `plugins/shipwright/scripts/environment-check.ts`.

The outcome-to-record mapping, which is also the check-name mapping to reason categories, is tabulated in [`task-store-pr-tracking.md`](./task-store-pr-tracking.md#environment-integration-outcomes). In short: `no_services` and `no_integration_layer` skip as `not_configured`; `not_ready` and `create_failed` skip as `missing_dependency`; `missing_credential` skips as `missing_secret`; `over_budget` is `timed_out` with `check_timeout`; a genuine test failure is `ran_failed` with no reason category.

## Related

- [`task-store-pr-tracking.md`](./task-store-pr-tracking.md) — verification check statuses and the closed reason-category set.
- [`deploy-kubernetes-provisioning.md`](./deploy-kubernetes-provisioning.md) — the provisioner and RBAC the service pods extend.
- [`patrols/environments.md`](./patrols/environments.md) — the environments patrol (readiness scoring; integration with agent environments is a later phase).
- `planning/agent-environments/ROADMAP.md` — phases and decision history; later phases are provisional.
