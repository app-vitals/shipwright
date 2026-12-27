# shipwright Helm chart

Deploys **Shipwright Harness** — the open-source autonomous software factory for
Claude Code — onto Kubernetes. The chart packages the Shipwright services
(admin, metrics, task-store, chat), runtime agent provisioning, and an optional
bundled PostgreSQL, with defaults sized for a small cluster.

> **Agents are not a Deployment in this chart.** The admin service provisions
> agent workloads at runtime via the Kubernetes API (`agent.provisioning.enabled`),
> so you create agents from the admin console rather than from values.

License: **MIT**.

## No Kubernetes cluster?

You do not need one to try Shipwright. The all-in-one Docker image runs the
whole stack in a single container with one command. See
[`docs/local-image.md`](https://github.com/app-vitals/shipwright/blob/main/docs/local-image.md).
This chart is for deploying to a real cluster.

**Sizing.** The agent pod dominates: 500m CPU / 2Gi memory requests, 8Gi limit.
A node with 4 CPU / 8Gi is the floor for the platform plus one agent; 6 CPU /
12Gi is comfortable for an agent doing real work. Below 4 CPU / 6Gi the agent
pod schedules and then thrashes.

After the install, create your first agent in the admin console at
`/admin/agents/new` and set its Claude credential (`ANTHROPIC_API_KEY` or
`CLAUDE_CODE_OAUTH_TOKEN`) there — the chart does not provision a
deployment-wide credential.

## Helm Repository

The chart is published to a [GitHub Pages](https://pages.github.com/) Helm repository on every release (see Versioning). The [`chart-release.yml`](../../.github/workflows/chart-release.yml) workflow packages the chart and commits the `.tgz` plus a merged `index.yaml` directly to the `gh-pages` branch root — no GitHub Releases are created. See [docs/helm-repo.md](../../docs/helm-repo.md) for the full mechanism.

**Add the repo:**

```bash
helm repo add shipwright https://app-vitals.github.io/shipwright
helm repo update
helm install my-release shipwright/shipwright
```

**GitHub Pages publish path:** On each service release tag, `agent/Dockerfile` platform pin change or chart change on `main`, `chart-release.yml` derives the version, stamps the image pins into a scratch copy, packages it, merges it into the `gh-pages` `index.yaml` (with `--url https://app-vitals.github.io/shipwright`), and commits the `.tgz` + `index.yaml` to the `gh-pages` root. The `gh-pages` branch must exist and GitHub Pages must be serving from it (**Settings → Pages → gh-pages branch → / (root)**) — see [docs/helm-repo.md](../../docs/helm-repo.md) for the one-time setup.

**Fallback — direct .tgz download:** If the Helm repo is not yet available (before the first release lands), you can install directly from the published `.tgz` on GitHub Pages:

```bash
helm install my-release https://app-vitals.github.io/shipwright/shipwright-1.0.0.tgz
```

## Versioning

This chart follows [Semantic Versioning](https://semver.org). The published
version is **derived at publish time** by
[`chart-release.yml`](../../.github/workflows/chart-release.yml) (ADR
[0001](../../docs/adr/0001-derive-chart-version-at-publish-time.md)), with no
bump commit or PR: `MAJOR.MINOR` comes from the `version` in `Chart.yaml`,
which is only a **floor** (`MAJOR.MINOR.0`, edited by hand for a deliberate
minor or major), and the patch is one more than the highest patch already
published for that line. `appVersion` is not used by the default install: each
service's `image.tag` (`admin`, `metrics`, `agent`, `taskStore`, `chat`) is
**stamped at package time** with that service's latest released tag, so a
default install of a published chart version always runs the exact per-service
tags pinned at that version with no overrides required. The `image.tag`
defaults and `version` committed in git therefore do not reflect what was
published. Templates still fall back to `appVersion` if an `image.tag`
override is cleared; `appVersion` is a static placeholder (`"0.1.0"`), so
don't rely on that fallback for a real deploy.

Every publish also creates an annotated git tag `chart-<version>` on the source
commit; its message records the version, source SHA, stamped pins and library
pin. **Changing the chart needs no version bump, CHANGELOG entry or
`artifacthub.io/changes` edit.** `CHANGELOG.md` is historical (last entry
1.32.313).

## Quick start

```bash
# Resolve the pinned PostgreSQL subchart and write Chart.lock + charts/*.tgz
helm dependency build charts/shipwright

# Lint and preview the rendered manifests with default values
helm lint charts/shipwright
helm template my-release charts/shipwright

# Install
helm install my-release charts/shipwright --namespace shipwright --create-namespace
```

The chart ships **no** default PostgreSQL password: `postgresql.auth.password` is
empty, so the Bitnami subchart auto-generates a random one on install (retrieve it
via the `kubectl get secret ... | base64 -d` command printed in NOTES). A generated
password is **not** stable across `helm upgrade` — for any persistent or production
environment, set `postgresql.auth.existingSecret` to a pre-created Secret (or set
`postgresql.auth.password` explicitly to a value you manage).

## Values

| Key | Default | Description |
|-----|---------|-------------|
| `global.imageRegistry` | `""` | Override the registry for **all** images (chart + subcharts). Point at a mirror if Bitnami's default registry tags disappear. Images that already name a registry host (the `ghcr.io/...` service and whisper defaults) are not re-prefixed; only bare repository names are. |
| `global.imagePullSecrets` | `[]` | Global image pull secret names. |
| `global.storageClass` | `""` | Global StorageClass for PVCs. |
| `imagePullPolicy` | `IfNotPresent` | Default pull policy for shipwright service images. |
| `nameOverride` / `fullnameOverride` | `""` | Naming overrides. |
| `networking.type` | `ClusterIP` | Service exposure: `ClusterIP` \| `NodePort` \| `LoadBalancer`. ClusterIP is the default. |
| `serviceAccount.create` | `true` | Whether to create a ServiceAccount. |
| `serviceAccount.name` | `""` | ServiceAccount name (generated if empty). |
| `serviceAccount.annotations` | `{}` | Annotations for the ServiceAccount. |
| `admin.enabled` | `true` | Toggle the admin service (port **3001**). |
| `admin.image.repository` | `ghcr.io/app-vitals/shipwright-admin` | Admin image repo (fully-qualified GHCR default). |
| `admin.image.tag` | pinned per release | Admin image tag, rewritten on every chart release. |
| `admin.service.port` | `3001` | Admin service port. |
| `admin.replicas` | `1` | Admin replica count. |
| `admin.appBaseUrl` | `""` | Public base URL for the admin service (`SHIPWRIGHT_ADMIN_APP_BASE_URL`, used for OAuth redirect URIs). An explicit value always wins; when empty and `networking.type` is `ingress` or `gateway`, it's auto-derived as `<scheme>://<public host>` from the active networking config (`https` when TLS is on); otherwise (`ClusterIP`/`NodePort`/`LoadBalancer`) the env var is omitted. |
| `admin.ask.enabled` | `false` | Toggle the agent ask feature (`SHIPWRIGHT_AGENT_ASK_ENABLED`). |
| `admin.ask.allowlist` | `[]` | Ask feature allowlist: array of `fromAgentId>toAgentId` pairs matching pattern `^[^,>]+>[^,>]+$` (comma-joined in env). Empty means no agent may ask any agent. |
| `admin.chatCredentialMint.enabled` | `false` | Toggle chat credential minting (`SHIPWRIGHT_CHAT_TOKEN_MINT_ENABLED`). |
| `admin.doc.enabled` | `false` | Toggle the admin documentation feature (`SHIPWRIGHT_ADMIN_DOC_ENABLED`). |
| `admin.podServiceAccount.enabled` | `false` | Toggle the pod ServiceAccount flag (`SHIPWRIGHT_K8S_AGENT_POD_SERVICE_ACCOUNT_ENABLED`). |
| `admin.cronRunNow.enabled` | `false` | Toggle the cron run-now route (`SHIPWRIGHT_CRON_RUN_NOW_ENABLED`). |
| `admin.templateSeed` | `{}` | Default marketplaces and plugins seeded on each admin boot (`SHIPWRIGHT_TEMPLATE_SEED`, JSON). Keys: `marketplaces` (list of `{name, source, ref?}`) and `plugins` (list of `plugin@marketplace` strings). An explicit empty list clears seeded items; the empty default renders nothing. |
| `admin.repoAccessCheck.enabled` | `false` | Toggle the agent repo-access check (`SHIPWRIGHT_AGENT_REPO_ACCESS_CHECK_ENABLED`). |
| `metrics.enabled` | `true` | Toggle the metrics dashboard (port **3460**). |
| `metrics.image.repository` | `ghcr.io/app-vitals/shipwright-metrics` | Metrics image repo (fully-qualified GHCR default). |
| `metrics.image.tag` | pinned per release | Metrics image tag, rewritten on every chart release. |
| `metrics.service.port` | `3460` | Metrics service port. |
| `metrics.replicas` | `1` | Metrics replica count. |
| `metrics.resources` | `100m`/`128Mi` requests, `1000m`/`512Mi` limits | Metrics container resources. |
| `metrics.livenessProbe.*` | `initialDelaySeconds: 10`, `periodSeconds: 15`, `timeoutSeconds: 5`, `failureThreshold: 6` | Liveness probe timings (path and port are set by the template). |
| `metrics.readinessProbe.*` | `initialDelaySeconds: 5`, `periodSeconds: 10`, `timeoutSeconds: 5`, `failureThreshold: 3` | Readiness probe timings (path and port are set by the template). |
| `metrics.sessionSecret.existingSecret` | `""` | Source the metrics `SHIPWRIGHT_SESSION_SECRET` from a pre-created Secret. Point at the admin's Secret so admin-minted dashboard JWTs validate (a mismatch 401s the dashboard). Empty = chart-generated. |
| `metrics.qualityTab.enabled` | `false` | Enable the dashboard Quality tab (`SHIPWRIGHT_METRICS_QUALITY_TAB_ENABLED=true`). The env var is omitted when false. |
| `agent.enabled` | `true` | Toggle the agent service (port **3000**). |
| `agent.image.repository` | `ghcr.io/app-vitals/shipwright-agent` | Agent image repo (fully-qualified GHCR default). |
| `agent.image.tag` | pinned per release | Agent image tag, rewritten on every chart release. |
| `agent.service.port` | `3000` | Agent service port. |
| `agent.replicas` | `1` | Agent replica count. |
| `agent.provisioning.persistence.enabled` | `true` | Create a PVC for the agent home (`AGENT_HOME`). |
| `agent.provisioning.persistence.size` | `2Gi` | Agent PVC size. |
| `agent.provisioning.persistence.storageClass` | `""` | Agent PVC StorageClass (cluster default if empty). |
| `agent.provisioning.homePath` | `/data/agent-home` | Mount path for the agent persistent home. |
| `agent.provisioning.anthropicFederation.enabled` | `false` | Anthropic Workload Identity Federation for provisioned agent pods. Injects `SHIPWRIGHT_K8S_AGENT_SERVICE_ACCOUNT` (the agent ServiceAccount) and `SHIPWRIGHT_K8S_AGENT_ANTHROPIC_FEDERATION_*` into admin. Requires `agent.provisioning.enabled`, the three IDs below, and an agent ServiceAccount (`serviceAccount.create=true` or a non-empty `serviceAccount.name`). |
| `agent.provisioning.anthropicFederation.federationRuleId` | `""` | Anthropic federation rule ID. Required when enabled. |
| `agent.provisioning.anthropicFederation.organizationId` | `""` | Anthropic organization ID. Required when enabled. |
| `agent.provisioning.anthropicFederation.serviceAccountId` | `""` | Anthropic service account ID. Required when enabled. |
| `agent.provisioning.anthropicFederation.workspaceId` | `""` | Optional Anthropic workspace ID (env omitted when empty). |
| `agent.provisioning.anthropicFederation.audience` | `https://api.anthropic.com` | Audience of the projected service-account token. |
| `agent.provisioning.anthropicFederation.tokenExpirationSeconds` | `600` | Projected token lifetime in seconds, 600 to 3600. |
| `agent.provisioning.anthropicFederation.identityMode` | `shared` | `shared` (one identity for all agents) or `perAgent` (each agent gets its own). perAgent requires `provisioning.enabled`, `organizationId`, `issuerId` and `adminFederation.*`; it does not need `federationRuleId`, `serviceAccountId` or an agent ServiceAccount, and mounts a projected token plus `ANTHROPIC_*` env into the admin pod. |
| `agent.provisioning.anthropicFederation.issuerId` | `""` | perAgent only: Anthropic issuer ID of this cluster's OIDC issuer. Required in perAgent mode. |
| `agent.provisioning.anthropicFederation.nameSuffix` | `""` | perAgent only: suffix for per-agent resource names (`^[a-z0-9-]*$`). |
| `agent.provisioning.anthropicFederation.adminFederation.ruleId` | `""` | perAgent only: org:admin bootstrap federation rule ID for the admin pod. Required in perAgent mode. |
| `agent.provisioning.anthropicFederation.adminFederation.serviceAccountId` | `""` | perAgent only: Anthropic service account ID the bootstrap rule is bound to. Required in perAgent mode. |
| `agent.voice.enabled` | `false` | Master switch for agent voice (STT/TTS). Off = no Whisper pod/Service/Secret and no voice env (provisioned agents keep the 3 base vars). |
| `agent.voice.provider` | `whisper` | STT provider: `whisper` (self-hosted ASR pod) \| `groq` (Groq cloud STT). TTS is Piper (self-hosted, in-image) unless `agent.voice.elevenlabs.apiKey` is set, in which case ElevenLabs is used instead for both providers. |
| `agent.voice.whisper.image` | `ghcr.io/app-vitals/mirror/onerahmet/openai-whisper-asr-webservice:v2.0.1@sha256:fd36d1c44e4509720b0c4c578e62b62d72b76be194a79a680958b2a548d4070b` | Whisper ASR image (exposes `POST /asr`). Already pinned to a tested tag — do not float to `:latest`. |
| `agent.voice.whisper.service.port` | `9000` | In-cluster Whisper Service port → `WHISPER_SERVICE_URL`. |
| `agent.voice.whisper.model` | `""` | ASR model name → `ASR_MODEL` (e.g. `tiny`, `base`, `small`, `medium`, `large-v3`, `tiny.en`). Empty = no env var set, image default model is used. |
| `agent.voice.whisper.resources` | `{}` | Whisper container resources (empty = no limits). |
| `agent.voice.elevenlabs.apiKey` | `""` | ElevenLabs TTS key → `ELEVENLABS_API_KEY` (voice Secret). Empty = in-pod Piper TTS fallback. |
| `agent.voice.elevenlabs.voiceId` | `""` | Optional ElevenLabs voice id → `ELEVENLABS_VOICE_ID`. |
| `agent.voice.groq.apiKey` | `""` | Groq STT key → `GROQ_API_KEY` (voice Secret); used only when `provider=groq`. |
| `auth.mode` | `open` | Admin auth: `open` (dev auth, **no OAuth — insecure, do not expose publicly**) \| `google` (Google OAuth, `NODE_ENV=production`) \| `okta` (Okta OIDC env plumbing only, `NODE_ENV=production` — **not yet backed by an admin-app login path, see warning below**). One deployment runs exactly one provider at a time. |
| `auth.google.clientId` | `""` | Google OAuth client ID (used when `auth.mode=google`). |
| `auth.google.clientSecret` | `""` | Google OAuth client secret (kept in the chart-managed admin Secret). |
| `auth.google.allowedEmails` | `""` | Comma-separated allow-list of emails permitted to sign in. |
| `auth.okta.issuer` | `""` | Okta OIDC issuer URL, e.g. `https://dev-123456.okta.com` (used when `auth.mode=okta`; chart-only today, see warning below). |
| `auth.okta.clientId` | `""` | Okta OIDC client ID (used when `auth.mode=okta`; chart-only today, see warning below). |
| `auth.okta.clientSecret` | `""` | Okta OIDC client secret (kept in the chart-managed admin Secret). |
| `auth.okta.allowedEmails` | `""` | Comma-separated allow-list of emails permitted to sign in. |

To reconcile existing agents on admin startup, set
`SHIPWRIGHT_K8S_AGENT_STARTUP_RECONCILE=full` via `admin.extraEnv` (shared identity
mode only, platform >= 1.215.0). Changed agents restart, so upgrade in an idle window.
In `perAgent` mode run `POST /agents/reconcile` after each upgrade. See
[docs/deploy-kubernetes-provisioning.md](../../docs/deploy-kubernetes-provisioning.md).

> ⚠️ **`auth.mode=okta` is chart-only today — do not deploy it expecting a working login.**
> This chart wires `OKTA_ISSUER`/`OKTA_CLIENT_ID`/`OKTA_CLIENT_SECRET`/
> `SHIPWRIGHT_ADMIN_ALLOWED_EMAILS` into the admin Deployment and sets
> `NODE_ENV=production`, but the admin application (`admin/src/`) has no Okta
> OIDC client implementation yet — only `auth.mode=google` has a working login
> path in the app today. Deploying with `auth.mode=okta` sets
> `NODE_ENV=production` (which blocks the `auth.mode=open` dev-auth escape)
> with no functioning login route, locking you out of the admin UI. Use
> `auth.mode=google` or `auth.mode=open` (non-public only) until Okta app
> support ships.
| `admin.service.type` | `ClusterIP` | Admin Service type. |
| `admin.serviceAccount.create` | `true` | Whether to create the admin ServiceAccount. |
| `admin.serviceAccount.name` | `""` | Admin ServiceAccount name (generated if empty). |
| `admin.resources` | `50m/64Mi → 250m/256Mi` | Admin container resource requests/limits. |
| `admin.podAnnotations` / `taskStore.podAnnotations` / `chat.podAnnotations` | `{}` | Extra annotations for the pod template (`spec.template.metadata.annotations`) — **not** the ServiceAccount. See [Protecting single-replica services from voluntary eviction](#protecting-single-replica-services-from-voluntary-eviction) below. |
| `admin.podLabels` / `taskStore.podLabels` / `chat.podLabels` | `{}` | Extra labels for the pod template (`spec.template.metadata.labels`) — purely additive. The chart's own `app.kubernetes.io/*` selector labels always win. See [Opting a workload into a label-selecting cluster policy](#opting-a-workload-into-a-label-selecting-cluster-policy) below. |
| `admin.podDisruptionBudget` / `taskStore.podDisruptionBudget` / `chat.podDisruptionBudget` | `{enabled: false, minAvailable: 1}` | Optional PodDisruptionBudget for the workload. Off by default — purely additive. See below. |
| `postgresql.enabled` | `true` | Deploy the bundled Bitnami PostgreSQL subchart. |
| `postgresql.image.registry` | `ghcr.io` | PostgreSQL image registry (repoint to a mirror — see below). |
| `postgresql.image.repository` | `app-vitals/mirror/bitnami/postgresql` | PostgreSQL image repository. |
| `postgresql.auth.database` | `shipwright_admin` | Default database created on first boot. |
| `postgresql.auth.username` | `shipwright` | Default application user. |
| `postgresql.auth.password` | `shipwright` | Default password — **change for any non-throwaway env**, or use `existingSecret`. |
| `postgresql.auth.existingSecret` | `""` | Source DB credentials from a pre-created Secret. |
| `postgresql.primary.persistence.enabled` | `true` | Toggle PostgreSQL persistence (set `false` for throwaway clusters). |
| `postgresql.primary.persistence.size` | `1Gi` | PostgreSQL PVC size. |
| `postgresql.primary.resources` | `100m/128Mi → 500m/512Mi` | Modest small-cluster resource requests/limits. |
| `ingress-nginx.enabled` | `false` | Deploy the bundled ingress-nginx subchart as the cluster's ingress controller. Mutually exclusive with `traefik.enabled`. |
| `traefik.enabled` | `false` | Deploy the bundled Traefik subchart as the cluster's ingress controller. Mutually exclusive with `ingress-nginx.enabled`. Independent of `networking.ingress.controller: traefik` (set both to fully bundle and use Traefik). |
| `cert-manager.enabled` | `false` | Deploy the bundled cert-manager subchart (controller + CRDs). Pairs with `tls.certManager.enabled` for the chart's own Issuer/Certificate wiring. |
| `awsSecurityGroupPolicy.enabled` | `false` | Render an AWS VPC CNI `SecurityGroupPolicy` so matching pods get a branch ENI carrying `groupIds` (EKS only, requires the `vpcresources.k8s.aws` CRD). Off = nothing rendered. See [add-ons](../docs/deploy-kubernetes-addons.md#aws-pod-security-groups-eks-optional). |
| `awsSecurityGroupPolicy.groupIds` | `[]` | Security group IDs attached to matching pods. Required once enabled (at least one). Include the cluster's **node** security group — a branch ENI carries only these groups, so omitting it costs the pod cluster networking and DNS. |
| `awsSecurityGroupPolicy.podSelector.matchLabels` | `{}` | Labels a pod must carry to receive those groups. Empty = the chart's own selector labels (every pod this chart renders, but not bundled subchart pods such as the bundled PostgreSQL). |
| `awsSecurityGroupPolicy.nameOverride` | `""` | Name for the rendered `SecurityGroupPolicy` (empty = chart fullname). |
| `awsSecurityGroupPolicy.extraLabels` | `{}` | Extra labels merged into the resource metadata on top of the chart's common labels. |

### MCP server chat tools

Settings of the opt-in MCP server (`mcpServer.enabled`) that let a signed-in person
chat with agents. Setup, including the chat key Secret:
[MCP chat tools](../../docs/deploy-kubernetes-networking.md#mcp-chat-tools-opt-in).

| Key | Default | Description |
|-----|---------|-------------|
| `mcpServer.chat.enabled` | `false` | Turn the chat tools on. The render fails, naming the setting, unless `admin.enabled`, `chat.enabled`, an `admin.extraEnv` entry named `SHIPWRIGHT_ADMIN_API_KEYS` and `mcpServer.chat.adminUrl` are set. With `networkPolicy.services.enabled` the admin policy admits the MCP server. |
| `mcpServer.chat.adminUrl` | `""` | In-cluster base URL of the admin service, e.g. `http://<release fullname>-admin:3001`. |
| `mcpServer.chat.chatKey.existingSecret` | `""` | Secret holding the chat key; empty uses `mcpServer.auth.existingSecret`. The key is never a plain value. |
| `mcpServer.chat.chatKey.key` | `SHIPWRIGHT_MCP_SERVER_CHAT_KEY` | Key within that Secret. |
| `mcpServer.chat.maxWaitSeconds` | `null` | Longest reply wait, 1 to 180 seconds; `null` keeps the app default (45). |
| `mcpServer.chat.maxFileBytes` | `null` | Largest inline file, 1 to 10485760 bytes; `null` keeps the app default (1048576). |
| `mcpServer.memberSignIn` | `false` | Let account owners and members sign in, limited to the chat tools (sets `SHIPWRIGHT_MCP_SERVER_MEMBER_SIGN_IN=true`; nothing is rendered when `false`). The render fails unless `mcpServer.oauth.enabled`, `mcpServer.chat.enabled` and `mcpServer.metricsUrl` are set. |

The full values surface is validated by `values.schema.json` (enums for
`networking.type`, `auth.mode`, and image pull policies; required service shapes).

## Protecting single-replica services from voluntary eviction

`admin`, `taskStore`, and `chat` all default to `replicas: 1`. On clusters
with an aggressive autoscaler (e.g. GKE Autopilot's cluster autoscaler
scaling down transient NAP nodes), a single-replica pod with no eviction
protection can be rescheduled frequently — each reschedule briefly breaks its
database connection, which shows up as a burst of "can't reach database
server" errors while the new pod starts and reconnects.

Two independent, opt-in knobs address this — set them together for prod
single-replica deployments:

```yaml
admin:
  # Ask the cluster autoscaler not to evict this pod for node-scale-down.
  podAnnotations:
    cluster-autoscaler.kubernetes.io/safe-to-evict: "false"
  # Also block voluntary disruptions (e.g. `kubectl drain`) from evicting the
  # only replica outright.
  podDisruptionBudget:
    enabled: true
    minAvailable: 1

taskStore:
  podAnnotations:
    cluster-autoscaler.kubernetes.io/safe-to-evict: "false"
  podDisruptionBudget:
    enabled: true
    minAvailable: 1

chat:
  podAnnotations:
    cluster-autoscaler.kubernetes.io/safe-to-evict: "false"
  podDisruptionBudget:
    enabled: true
    minAvailable: 1
```

Both are off/empty by default — enabling them is a deliberate operator
choice, not a chart default (a `PodDisruptionBudget` with `minAvailable: 1`
on a single-replica Deployment can otherwise block legitimate node drains
until you scale up or accept the disruption).

## Opting a workload into a label-selecting cluster policy

Plenty of cluster-level machinery picks its targets by pod label: a
`NetworkPolicy`, a scheduling or admission webhook, a service-mesh sidecar
injector, or a CNI feature such as an AWS
[`SecurityGroupPolicy`](../docs/deploy-kubernetes-addons.md#aws-pod-security-groups-eks-optional).
`admin.podLabels`, `taskStore.podLabels`, and `chat.podLabels` add labels to
those workloads' pod templates so a policy can select **exactly** the pods that
need it, rather than the whole release:

```yaml
admin:
  podLabels:
    example.com/peer-datastore: "true"

taskStore:
  podLabels:
    example.com/peer-datastore: "true"

chat:
  podLabels:
    example.com/peer-datastore: "true"
```

Scoping this way matters when the policy is one that can *reject* a pod it
matches — an admission-time failure then costs you only the opted-in
workloads, not every pod in the release.

Notes:

- **Purely additive, and the chart's labels win.** A key that collides with one
  of the chart's `app.kubernetes.io/*` selector labels is dropped, not applied.
  A Deployment's `spec.selector` is immutable after creation, so a value that
  could rewrite it would break upgrades outright.
- **Values render as strings.** Kubernetes label values are strings; `true`
  and `"true"` both produce a valid `"true"` label.
- **Empty by default**, and the default render is unchanged from a chart
  without the hook — nothing is added to `spec.template.metadata.labels`
  unless you set it.
- Only `admin`, `taskStore`, and `chat` expose this. It is the DB-dependent
  set — the workloads a datastore-reachability policy typically targets.

## Cloud-native install (single chart)

For a fully self-contained install with **no pre-existing ingress controller or
cert-manager on the cluster**, bundle all optional subcharts in one release:

```yaml
ingress-nginx:
  enabled: true
cert-manager:
  enabled: true
networking:
  type: ingress
tls:
  certManager:
    enabled: true
    issuer:
      create: true
      type: letsencrypt
```

Swap `ingress-nginx` for `traefik` (and set `networking.ingress.controller:
traefik`) to bundle Traefik instead. See [`docs/deploy-kubernetes-providers.md`](../../docs/deploy-kubernetes-providers.md#cloud-native-any-cluster)
for the full walkthrough and ready-to-use example values files.

> ⚠️ **Do not bundle cert-manager on a cluster that already has it installed.**
> Enabling `cert-manager.enabled=true` when cert-manager is already running
> cluster-wide installs a second copy of its CRDs and controllers, which can
> collide with the existing installation (webhook conflicts, duplicate CRD
> ownership, `helm uninstall` deleting CRDs a different release still needs).
> Leave `cert-manager.enabled=false` and point `tls.certManager.*` at the
> cluster's existing cert-manager instead.

## Dependencies

Besides the [`agent-platform` library](#library-dependency-agent-platform), the chart vendors **four optional subcharts** — each gated by its own
`condition` and off by default except PostgreSQL:

| Subchart | Version | Repository | Condition | Default |
|---|---|---|---|---|
| `postgresql` | `18.11.3` | `oci://ghcr.io/app-vitals/mirror/bitnamicharts` | `postgresql.enabled` | **on** |
| `ingress-nginx` | `4.15.1` | `https://kubernetes.github.io/ingress-nginx` | `ingress-nginx.enabled` | off |
| `traefik` | `41.3.0` | `https://traefik.github.io/charts` | `traefik.enabled` | off |
| `cert-manager` | `v1.21.1` | `https://charts.jetstack.io` | `cert-manager.enabled` | off |

`ingress-nginx` and `traefik` are mutually exclusive — enabling both fails the
render (`templates/_validation.tpl`). See [Cloud-native install](#cloud-native-install-single-chart)
above for bundling `cert-manager` alongside either one.

## Library dependency (`agent-platform`)

The chart also depends on the **`agent-platform` library chart**, published
from `app-vitals/agent` at `https://app-vitals.github.io/agent` and pinned to an
exact version in `Chart.yaml` (see `Chart.lock`). A library chart renders
nothing itself and shares this chart's values context, so it adds no values
keys and no resource of its own.

- **Where templates live.** Platform templates (admin, chat, whisper, agent
  provisioning, and the shared httproute, ingress, health-check, tenant
  network-policy and PostgreSQL bootstrap templates) are named templates in the
  library; the matching files in `templates/` are one-line includes. The shared
  ones are fed Shipwright's extra entries (task-store, metrics, mcp-server) by
  `shipwright.platformExtensions` in `templates/_helpers.tpl`. Task-store,
  metrics and mcp-server templates remain here.
- **Release flow.** A new library version dispatches to this repo, which
  re-pins the dependency and the next publish picks it up — see
  [docs/helm-repo.md](../../docs/helm-repo.md#how-a-library-release-reaches-a-chart-bump).
- **Compatibility contract.** The chart name `shipwright`, the release name and
  the `values.yaml` keys are relied on by downstream wrappers and do not change;
  neither do rendered resource names. Verify with the render-parity check (see
  [CONTRIBUTING.md](./CONTRIBUTING.md#render-parity-check)).

## ⚠️ Upgrading to chart 1.20.58+ — bundled PostgreSQL 17 → 18

Chart `1.20.58` moves the bundled `postgresql` subchart from `16.7.27`
(PostgreSQL **17.6.0**) to `18.11.3` (PostgreSQL **18.6.0**). **This is a
PostgreSQL major-version change.** Fresh installs are unaffected — this is the
tested, intended path.

**Existing installs are not.** `helm upgrade` reuses the release's existing
PersistentVolumeClaim, so the new pod starts PostgreSQL 18 binaries against a
17.x data directory. PostgreSQL refuses to do this and the pod will crash-loop
with an error like `database files are incompatible with server` — there is no
automatic in-place conversion.

Pick one of these **before** upgrading a live release:

1. **Stay on PostgreSQL 17** — keep your data directory as-is by pinning the
   subchart's image back to the last `bitnamilegacy` Postgres 17 build:

   ```yaml
   postgresql:
     image:
       registry: docker.io
       repository: bitnamilegacy/postgresql
       digest: ""
       tag: "17.6.0-debian-12-r4"   # or whatever 17.x tag your mirror provides
   ```

   (Or hold the whole release at chart `1.20.57`.)

2. **Migrate the data** — dump on 17, restore on 18. Scale the app down first so
   nothing writes during the dump:

   ```bash
   kubectl exec -n <ns> <release>-postgresql-0 -- \
     pg_dumpall -U postgres > shipwright-pg17.sql
   # upgrade the release, let the new PVC initialize empty on 18.x, then:
   kubectl exec -i -n <ns> <release>-postgresql-0 -- \
     psql -U postgres < shipwright-pg17.sql
   ```

   A `pg_upgrade` against a copy of the old data directory works too, but
   requires both major versions' binaries in the same container.

3. **Bring your own PostgreSQL** — set `postgresql.enabled: false` and manage
   the major-version upgrade on your own database (see "Bring your own
   PostgreSQL" under the "Bitnami registry risk" section below).

**Take a backup either way.** The chart does not snapshot the PVC for you, and
`helm rollback` restores manifests, not data.

## ⚠️ Bitnami registry risk and image-override / mirror fallback

The bundled PostgreSQL dependency is the **Bitnami `postgresql` subchart**,
pinned to chart version **`18.11.3`** (PostgreSQL app `18.6.0`) via OCI:

```yaml
dependencies:
  - name: postgresql
    version: "18.11.3"
    repository: oci://ghcr.io/app-vitals/mirror/bitnamicharts
    condition: postgresql.enabled
```

**Why this pin, and why digest instead of tag?** In **2025 Bitnami changed
their catalog and registry.** The newest secure/hardened images moved behind
**Bitnami Secure**, and every current `postgresql` chart release — including
this Postgres 18 line — now ships a default `image.tag: latest` that is a
floating target, not a concrete version. The `bitnamilegacy` mirror (a frozen
snapshot of Bitnami's last pre-change public images) **never received a
Postgres 18 build** — it tops out at `17.6.0` — so it cannot back this bump at
all.

With no concrete public tag available for Postgres 18, this chart pins
**`postgresql.image.digest`** instead of a tag — an immutable `sha256:...`
reference to a specific `bitnami/postgresql:latest` build, mirrored by digest to
`ghcr.io/app-vitals/mirror/bitnami/postgresql` (currently
`18.6.0`). The subchart's image helper renders `repository@digest` instead of
`repository:tag` whenever `digest` is set, so the render stays deterministic
even though the tag it was captured from keeps moving:

```yaml
postgresql:
  image:
    registry: ghcr.io
    repository: app-vitals/mirror/bitnami/postgresql
    digest: sha256:b69d1fca390fb131639e86e820f248acfc5d911339dc884796f8009260c598d7
```

**To re-pin after a Postgres patch release**, resolve the new digest for
`bitnami/postgresql:latest` (e.g. `docker buildx imagetools inspect
bitnami/postgresql:latest`) and update `postgresql.image.digest` above.

**If you have Bitnami Secure access or your own mirror with concrete version
tags**, clear the digest and set an explicit tag instead — `tag` only takes
effect when `digest` is unset:

```yaml
postgresql:
  image:
    registry: docker.io              # or your mirror's registry
    repository: bitnami/postgresql
    digest: ""
    tag: "18.6.0-debian-12-rN"   # whatever concrete tag your source provides
```

**For other registry scenarios**, pick one of these alternatives:

1. **Mirror the whole stack** in one place:

   ```yaml
   global:
     imageRegistry: <your-mirror-registry>
   ```

   The bundled PostgreSQL image defaults to the repository
   `app-vitals/mirror/bitnami/postgresql`, so a registry override alone renders
   `<your-mirror-registry>/app-vitals/mirror/bitnami/postgresql@sha256:…`. If
   your mirror holds the image under its upstream path, also set the repository
   (the same applies when you override `postgresql.image.registry`):

   ```yaml
   postgresql:
     image:
       repository: bitnami/postgresql   # or the path your mirror uses
   ```

2. **Bring your own PostgreSQL** — disable the subchart entirely and point the
   admin service at an external database via the `externalDatabase` block:

   ```yaml
   postgresql:
     enabled: false
   externalDatabase:
     existingSecret: my-db-secret        # Secret you create and manage
     adminUrlKey: DATABASE_URL_SHIPWRIGHT_ADMIN   # key within the Secret (default if omitted)
   ```

   For **GCP Cloud SQL**, add the `cloudSqlProxy` sidecar so the instance is
   reachable at `127.0.0.1:5432` from the admin pod:

   ```yaml
   postgresql:
     enabled: false
   externalDatabase:
     existingSecret: my-cloud-sql-secret
   cloudSqlProxy:
     enabled: true
     connectionName: "project:region:instance"   # required
     image: gcr.io/cloud-sql-connectors/cloud-sql-proxy:2
   ```

If `helm dependency build` cannot reach the OCI registry, the classic Bitnami
repo is the documented fallback:

```bash
helm repo add bitnami https://charts.bitnami.com/bitnami
helm repo update
# and set repository: "https://charts.bitnami.com/bitnami" in Chart.yaml
```

`Chart.lock` is the committed artifact that records the resolved dependency.

## Regenerating the dependency lock

```bash
helm dependency build charts/shipwright   # reads Chart.lock, fetches charts/*.tgz
helm dependency update charts/shipwright  # re-resolves and rewrites Chart.lock
```
